import asyncio
import json
import logging
import os
import random
import re
import subprocess
import time
import uuid
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional
from dotenv import load_dotenv

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field
from starlette.background import BackgroundTask

# ==========================================
# 0. КОНФИГУРАЦИЯ И ЛОГИРОВАНИЕ
# ==========================================

load_dotenv()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    handlers=[logging.StreamHandler()],
)
logger = logging.getLogger("AudioAPI")
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)

AUDIO_EXTENSIONS = (".wav", ".mp3", ".flac", ".ogg")
NOISE_CODEC_ARGS: dict[str, list[str]] = {
    ".wav": ["-c:a", "pcm_s16le"],
    ".mp3": ["-c:a", "libmp3lame", "-q:a", "2"],
    ".flac": ["-c:a", "flac"],
    ".ogg": ["-c:a", "libvorbis", "-q:a", "5"],
}


@dataclass(frozen=True)
class Settings:
    server_exe: str = os.getenv("TTS_SERVER_EXE", r"path")
    config_path: str = os.getenv("TTS_CONFIG_PATH", "server_config.json")
    voice_dir: str = os.getenv("TTS_VOICE_DIR", "voice")
    noise_dir: str = os.getenv("TTS_NOISE_DIR", "noise")
    temp_dir: str = os.getenv("TTS_TEMP_DIR", "temp")
    server_log_path: str = os.getenv("TTS_SERVER_LOG", "server.log")
    server_log_max_bytes: int = int(os.getenv("TTS_SERVER_LOG_MAX_BYTES", 10 * 1024 * 1024))

    queue_maxsize: int = int(os.getenv("TTS_QUEUE_MAXSIZE", 20))
    ffmpeg_concurrency: int = int(os.getenv("TTS_FFMPEG_CONCURRENCY", 2))
    tts_read_timeout: float = float(os.getenv("TTS_READ_TIMEOUT", 120.0))
    ffmpeg_timeout: float = float(os.getenv("TTS_FFMPEG_TIMEOUT", 60.0))

    noise_target_lufs: float = float(os.getenv("TTS_NOISE_TARGET_LUFS", -32.0))
    noise_scan_interval: float = float(os.getenv("TTS_NOISE_SCAN_INTERVAL", 5.0))

    startup_timeout_sec: float = float(os.getenv("TTS_STARTUP_TIMEOUT", 30.0))
    health_check_interval: float = float(os.getenv("TTS_HEALTH_INTERVAL", 5.0))
    health_fail_threshold: int = int(os.getenv("TTS_HEALTH_FAIL_THRESHOLD", 3))


settings = Settings()
os.makedirs(settings.temp_dir, exist_ok=True)
os.makedirs(settings.noise_dir, exist_ok=True)


# ==========================================
# 1. МОДЕЛИ ЗАПРОСОВ И ЗАДАЧ
# ==========================================


class SpeakRequest(BaseModel):
    text: str = Field(..., min_length=1, description="Текст для озвучки")
    voice: str = Field(
        "default", description="Имя файла голоса из папки voice или 'default'"
    )
    processing: bool = Field(
        False, description="Применять ли постобработку (FFmpeg + шумы)"
    )

    # Опциональные параметры генерации TTS
    language: str = Field("en", description="Язык модели")
    temperature: float = Field(0.95, ge=0.0, le=2.0)
    top_p: float = Field(1.0, ge=0.0, le=1.0)
    guidance_scale: float = Field(2.5, ge=0.0, le=20.0)
    num_inference_steps: int = Field(15, ge=1, le=100)
    do_sample: bool = Field(False)
    seed: Optional[int] = Field(None, ge=0, le=2**32 - 1)

    # Опциональные параметры постобработки
    target_lufs: float = Field(
        -16.0, ge=-30.0, le=-8.0, description="Целевая громкость речи в LUFS"
    )
    noise_level_db: float = Field(
        -28.0, ge=-60.0, le=0.0, description="Уровень фонового шума в dB"
    )


@dataclass
class TTSJob:
    request: SpeakRequest
    voice_path: Optional[str]
    future: asyncio.Future = field(
        default_factory=lambda: asyncio.get_running_loop().create_future()
    )


# ==========================================
# 2. ВСПОМОГАТЕЛЬНЫЕ УТИЛИТЫ И КЭШИРОВАНИЕ
# ==========================================


def safe_remove(path: Optional[str]) -> None:
    if not path:
        return
    try:
        if os.path.exists(path):
            os.remove(path)
    except OSError as exc:
        logger.warning(f"Не удалось удалить временный файл {path}: {exc}")


def cleanup_temp_dir(temp_dir: str) -> None:
    """Удаляет оставшиеся после прошлых крашей временные WAV-файлы."""
    if not os.path.isdir(temp_dir):
        return
    removed = 0
    for entry in os.listdir(temp_dir):
        if entry.endswith(".wav"):
            safe_remove(os.path.join(temp_dir, entry))
            removed += 1
    if removed:
        logger.info(f"Очищено {removed} осиротевших временных файлов в '{temp_dir}'.")


class MediaDirectoryCache:
    """Кэширует список аудиофайлов в папке, перечитывая диск только при изменении mtime или TTL."""

    def __init__(self, directory: str, ttl_sec: float = 5.0):
        self.directory = directory
        self.ttl_sec = ttl_sec
        self._last_check: float = 0.0
        self._last_mtime: Optional[float] = None
        self._files: list[dict[str, str]] = []
        self._durations: dict[str, float] = {}

    def invalidate(self, file_path: Optional[str] = None) -> None:
        self._last_mtime = None
        self._last_check = 0.0
        if file_path:
            self._durations.pop(file_path, None)

    def _scan_sync(self) -> list[dict[str, str]]:
        now = time.monotonic()
        if not os.path.isdir(self.directory):
            self._files = []
            self._last_check = now
            return []

        try:
            current_mtime = os.path.getmtime(self.directory)
        except OSError:
            return self._files

        if (
            self._last_mtime == current_mtime
            and (now - self._last_check) < self.ttl_sec
        ):
            return self._files

        found: list[dict[str, str]] = []
        for fname in sorted(os.listdir(self.directory)):
            # Игнорируем скрытые и временные файлы (например .norm_tmp_* и .normalized_index.json)
            if fname.startswith("."):
                continue
            if fname.lower().endswith(AUDIO_EXTENSIONS):
                full_path = os.path.abspath(os.path.join(self.directory, fname))
                if os.path.isfile(full_path):
                    found.append({"id": fname, "name": fname, "path": full_path})

        self._files = found
        self._last_mtime = current_mtime
        self._last_check = now
        return self._files

    async def list_files(self) -> list[dict[str, str]]:
        return await asyncio.to_thread(self._scan_sync)

    def get_duration_sync(self, file_path: str) -> float:
        """Возвращает длительность аудиофайла через ffprobe (с кэшированием)."""
        if file_path in self._durations:
            return self._durations[file_path]

        duration = 0.0
        try:
            res = subprocess.run(
                [
                    "ffprobe",
                    "-v",
                    "error",
                    "-show_entries",
                    "format=duration",
                    "-of",
                    "default=noprint_wrappers=1:nokey=1",
                    file_path,
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=5.0,
            )
            if res.returncode == 0 and res.stdout.strip():
                duration = max(0.0, float(res.stdout.strip()))
        except Exception:
            duration = 0.0

        self._durations[file_path] = duration
        return duration


# ==========================================
# 2.5. АВТОНОРМАЛИЗАЦИЯ ПАПКИ NOISE
# ==========================================


class NoiseNormalizer:
    """
    Отслеживает папку noise/ и автоматически нормализует новые (или заменённые)
    аудиофайлы на месте до target_lufs через двухпроходный loudnorm.
    Состояние сохраняется в noise/.normalized_index.json, чтобы не обрабатывать
    один и тот же файл повторно даже после перезапуска сервера.
    """

    INDEX_FILENAME = ".normalized_index.json"

    def __init__(
        self,
        noise_cache: MediaDirectoryCache,
        target_lufs: float = -32.0,
        scan_interval: float = 5.0,
        ffmpeg_timeout: float = 120.0,
    ):
        self.noise_cache = noise_cache
        self.noise_dir = noise_cache.directory
        self.target_lufs = target_lufs
        self.scan_interval = scan_interval
        self.ffmpeg_timeout = ffmpeg_timeout
        self.index_path = os.path.join(self.noise_dir, self.INDEX_FILENAME)

    def _load_index(self) -> dict[str, dict[str, Any]]:
        if not os.path.exists(self.index_path):
            return {}
        try:
            with open(self.index_path, "r", encoding="utf-8") as f:
                data = json.load(f)
                return data if isinstance(data, dict) else {}
        except Exception as exc:
            logger.warning(f"Не удалось прочитать индекс шумов {self.index_path}: {exc}")
            return {}

    def _save_index(self, index: dict[str, dict[str, Any]]) -> None:
        tmp_index = f"{self.index_path}.tmp"
        try:
            with open(tmp_index, "w", encoding="utf-8") as f:
                json.dump(index, f, ensure_ascii=False, indent=2)
            os.replace(tmp_index, self.index_path)
        except OSError as exc:
            logger.warning(f"Не удалось сохранить индекс шумов {self.index_path}: {exc}")
            safe_remove(tmp_index)

    def _is_already_normalized(
        self, fname: str, stat_res: os.stat_result, index: dict[str, dict[str, Any]]
    ) -> bool:
        entry = index.get(fname)
        if not entry:
            return False
        return (
            entry.get("size") == stat_res.st_size
            and entry.get("mtime_ns") == stat_res.st_mtime_ns
            and entry.get("target_lufs") == self.target_lufs
        )

    def _normalize_file_sync(self, file_path: str) -> str:
        """
        Выполняет двухпроходную нормализацию одного файла шума на месте.
        Возвращает статус: 'normalized', 'skipped' (тихий/битый) или 'busy' (занят на Windows).
        """
        ext = Path(file_path).suffix.lower()
        codec_args = NOISE_CODEC_ARGS.get(ext, ["-c:a", "pcm_s16le"])

        # Проход 1: очистка от суббаса/ВЧ-писка и измерение громкости шума
        noise_pre = "highpass=f=80,lowpass=f=7500"
        measure_cmd = [
            "ffmpeg",
            "-hide_banner",
            "-i",
            file_path,
            "-af",
            f"{noise_pre},loudnorm=I={self.target_lufs}:TP=-2.0:LRA=11:print_format=json",
            "-f",
            "null",
            "-",
        ]
        rc_m, _, stderr_m = _run_ffmpeg_sync(measure_cmd, self.ffmpeg_timeout)
        if rc_m != 0:
            logger.error(f"NoiseNormalizer: ошибка анализа {file_path} (код {rc_m}).")
            return "skipped"

        metrics = _parse_loudnorm_json(stderr_m)
        if not metrics:
            logger.warning(
                f"NoiseNormalizer: файл {os.path.basename(file_path)} слишком тихий или короткий для loudnorm, пропускаем."
            )
            return "skipped"

        # Проход 2: линейная нормализация во временный скрытый файл в той же папке (для атомарного os.replace)
        tmp_name = f".norm_tmp_{uuid.uuid4().hex[:10]}{ext}"
        tmp_path = os.path.join(self.noise_dir, tmp_name)

        loudnorm_filter = (
            f"{noise_pre},"
            f"loudnorm=I={self.target_lufs}:TP=-2.0:LRA=11:"
            f"measured_I={metrics['input_i']}:"
            f"measured_TP={metrics['input_tp']}:"
            f"measured_LRA={metrics['input_lra']}:"
            f"measured_thresh={metrics['input_thresh']}:"
            f"offset={metrics['target_offset']}:"
            f"linear=true,"
            f"aresample=48000,"
            f"alimiter=limit=0.85:attack=5:release=50:level=disabled"
        )

        norm_cmd = [
            "ffmpeg",
            "-hide_banner",
            "-y",
            "-i",
            file_path,
            "-af",
            loudnorm_filter,
            "-ar",
            "48000",
            *codec_args,
            tmp_path,
        ]
        try:
            rc_n, _, stderr_n = _run_ffmpeg_sync(norm_cmd, self.ffmpeg_timeout)
            if rc_n != 0:
                logger.error(
                    f"NoiseNormalizer: ошибка нормализации {file_path} (код {rc_n}):\n{stderr_n}"
                )
                safe_remove(tmp_path)
                return "skipped"

            # Атомарная замена оригинального файла
            os.replace(tmp_path, file_path)
            return "normalized"
        except PermissionError:
            # На Windows файл может быть занят текущим процессом FFmpeg — повторим на следующем тике
            logger.info(
                f"NoiseNormalizer: файл {os.path.basename(file_path)} сейчас занят, отложим нормализацию."
            )
            safe_remove(tmp_path)
            return "busy"
        except Exception as exc:
            logger.error(f"NoiseNormalizer: сбой при замене {file_path}: {exc}", exc_info=True)
            safe_remove(tmp_path)
            return "skipped"

    def scan_and_normalize_sync(self) -> None:
        if not os.path.isdir(self.noise_dir):
            return

        # Удаляем зависшие временные файлы от прошлых падений
        for fname in os.listdir(self.noise_dir):
            if fname.startswith(".norm_tmp_"):
                safe_remove(os.path.join(self.noise_dir, fname))

        index = self._load_index()
        current_files: set[str] = set()
        index_dirty = False

        for fname in sorted(os.listdir(self.noise_dir)):
            if fname.startswith(".") or not fname.lower().endswith(AUDIO_EXTENSIONS):
                continue
            full_path = os.path.abspath(os.path.join(self.noise_dir, fname))
            if not os.path.isfile(full_path):
                continue

            current_files.add(fname)
            try:
                st = os.stat(full_path)
            except OSError:
                continue

            if self._is_already_normalized(fname, st, index):
                continue

            # Если файл модифицирован меньше 1.5 сек назад — возможно, ещё копируется в папку
            if (time.time() - st.st_mtime) < 1.5:
                continue

            logger.info(
                f"NoiseNormalizer: обнаружен новый/изменённый шум '{fname}', запуск нормализации до {self.target_lufs} LUFS..."
            )
            status = self._normalize_file_sync(full_path)
            if status == "busy":
                continue

            try:
                new_st = os.stat(full_path)
            except OSError:
                continue

            index[fname] = {
                "size": new_st.st_size,
                "mtime_ns": new_st.st_mtime_ns,
                "target_lufs": self.target_lufs,
                "status": status,
            }
            index_dirty = True
            self.noise_cache.invalidate(full_path)

            if status == "normalized":
                logger.info(
                    f"NoiseNormalizer: '{fname}' успешно нормализован до {self.target_lufs} LUFS."
                )

        # Чистим из индекса удалённые файлы
        stale_keys = [k for k in index if k not in current_files]
        for k in stale_keys:
            del index[k]
            index_dirty = True

        if index_dirty:
            self._save_index(index)

    async def watch_loop(self) -> None:
        logger.info(
            f"Фоновая автонормализация папки '{self.noise_dir}' запущена (цель: {self.target_lufs} LUFS)."
        )
        while True:
            try:
                await asyncio.to_thread(self.scan_and_normalize_sync)
            except asyncio.CancelledError:
                logger.info("Фоновая автонормализация шумов остановлена.")
                break
            except Exception as exc:
                logger.error(f"Ошибка в NoiseNormalizer: {exc}", exc_info=True)

            await asyncio.sleep(self.scan_interval)


# ==========================================
# 3. УПРАВЛЕНИЕ ПРОЦЕССОМ AUDIOCPP_SERVER
# ==========================================


class AudioCppManager:
    """Управляет запуском, проверкой /health, перезапуском с backoff и остановкой audiocpp_server."""

    def __init__(self, cfg: Settings):
        self.cfg = cfg
        self.process: Optional[subprocess.Popen] = None
        self.log_file: Optional[Any] = None
        self.base_url: str = ""
        self.ready_event = asyncio.Event()
        self._restart_lock = asyncio.Lock()

    def _load_server_config(self) -> dict[str, Any]:
        if not os.path.exists(self.cfg.config_path):
            raise FileNotFoundError(
                f"Конфиг-файл '{self.cfg.config_path}' не найден!"
            )
        with open(self.cfg.config_path, "r", encoding="utf-8") as f:
            return json.load(f)

    def _rotate_log_if_needed(self) -> None:
        log_path = Path(self.cfg.server_log_path)
        if log_path.exists() and log_path.stat().st_size > self.cfg.server_log_max_bytes:
            backup = log_path.with_suffix(".log.old")
            try:
                if backup.exists():
                    backup.unlink()
                log_path.rename(backup)
                logger.info(f"Ротация лога {log_path} -> {backup}")
            except OSError as exc:
                logger.warning(f"Не удалось выполнить ротацию лога: {exc}")

    def _terminate_process_sync(self) -> None:
        if self.process and self.process.poll() is None:
            logger.info("Остановка процесса audiocpp_server...")
            self.process.terminate()
            try:
                self.process.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                logger.warning("Процесс не ответил на terminate, принудительно убиваем (kill)...")
                self.process.kill()
                self.process.wait(timeout=3.0)
        self.process = None

        if self.log_file and not self.log_file.closed:
            self.log_file.close()
        self.log_file = None

    async def _check_health(self, client: httpx.AsyncClient) -> bool:
        if not self.base_url:
            return False
        try:
            resp = await client.get(f"{self.base_url}/health", timeout=2.0)
            return resp.status_code == 200
        except (httpx.RequestError, httpx.TimeoutException):
            return False

    async def start_or_restart(self, client: httpx.AsyncClient) -> bool:
        async with self._restart_lock:
            self.ready_event.clear()
            await asyncio.to_thread(self._terminate_process_sync)

            config = self._load_server_config()
            self.base_url = f"http://{config['host']}:{config['port']}"

            self._rotate_log_if_needed()
            self.log_file = open(self.cfg.server_log_path, "a", encoding="utf-8")

            logger.info(
                f"Запуск процесса: {self.cfg.server_exe} --config {self.cfg.config_path}"
            )
            self.process = subprocess.Popen(
                [self.cfg.server_exe, "--config", self.cfg.config_path],
                stdout=self.log_file,
                stderr=subprocess.STDOUT,
                text=True,
            )

            deadline = time.monotonic() + self.cfg.startup_timeout_sec
            attempt = 0
            while time.monotonic() < deadline:
                if self.process.poll() is not None:
                    logger.error(
                        f"audiocpp_server завершился сразу после старта (код: {self.process.poll()})."
                    )
                    return False

                attempt += 1
                if await self._check_health(client):
                    self.ready_event.set()
                    logger.info(
                        f"audiocpp_server готов к работе ({self.base_url})."
                    )
                    return True

                if attempt % 10 == 0:
                    logger.warning(
                        f"Ожидание готовности audiocpp_server ({attempt} попыток)..."
                    )
                await asyncio.sleep(0.5)

            logger.error(
                f"audiocpp_server не ответил на /health за {self.cfg.startup_timeout_sec}с."
            )
            await asyncio.to_thread(self._terminate_process_sync)
            return False

    async def watchdog_loop(self) -> None:
        backoff = 1.0
        consecutive_failures = 0

        async with httpx.AsyncClient() as client:
            while True:
                try:
                    is_dead = self.process is None or self.process.poll() is not None
                    if is_dead:
                        if self.process is not None:
                            logger.warning(
                                f"Обнаружено падение audiocpp_server (код: {self.process.poll()})."
                            )
                        ok = await self.start_or_restart(client)
                        if ok:
                            backoff = 1.0
                            consecutive_failures = 0
                        else:
                            logger.warning(
                                f"Повторная попытка запуска через {backoff:.1f}с..."
                            )
                            await asyncio.sleep(backoff)
                            backoff = min(backoff * 2.0, 30.0)
                            continue
                    else:
                        healthy = await self._check_health(client)
                        if healthy:
                            consecutive_failures = 0
                            if not self.ready_event.is_set():
                                self.ready_event.set()
                        else:
                            consecutive_failures += 1
                            logger.warning(
                                f"Health-check провален ({consecutive_failures}/{self.cfg.health_fail_threshold})."
                            )
                            if consecutive_failures >= self.cfg.health_fail_threshold:
                                logger.error(
                                    "audiocpp_server завис (не отвечает на /health). Перезапуск..."
                                )
                                consecutive_failures = 0
                                await self.start_or_restart(client)

                    await asyncio.sleep(self.cfg.health_check_interval)

                except asyncio.CancelledError:
                    logger.info("Watchdog остановлен.")
                    break
                except Exception as exc:
                    logger.error(f"Ошибка в Watchdog: {exc}", exc_info=True)
                    await asyncio.sleep(min(backoff, 10.0))

    async def stop(self) -> None:
        self.ready_event.clear()
        await asyncio.to_thread(self._terminate_process_sync)


# ==========================================
# 4. ГЕНЕРАЦИЯ TTS И ПОСТОБРАБОТКА FFMPEG
# ==========================================


def build_tts_payload(
    req: SpeakRequest, reference_audio_path: Optional[str] = None
) -> dict[str, Any]:
    text = req.text.strip()
    if not text.startswith("Speaker 1:"):
        text = f"Speaker 1: {text}"

    payload_options = {
        "temperature": req.temperature,
        "top_p": req.top_p,
        "guidance_scale": req.guidance_scale,
        "num_inference_steps": req.num_inference_steps,
        "language": req.language,
        "do_sample": req.do_sample,
        "seed": req.seed if req.seed is not None else (uuid.uuid4().int & (2**32 - 1)),
    }
    payload: dict[str, Any] = {
        "model": "vibevoice",
        "input": text,
        "response_format": "wav",
        "options": payload_options,
    }
    if reference_audio_path:
        payload["voice_ref"] = {"type": "path", "path": reference_audio_path}
    return payload


def _write_bytes_sync(path: str, data: bytes) -> None:
    with open(path, "wb") as f:
        f.write(data)


async def generate_tts_via_server(
    client: httpx.AsyncClient,
    base_url: str,
    req: SpeakRequest,
    reference_audio_path: Optional[str],
    output_path: str,
) -> str:
    payload = build_tts_payload(req, reference_audio_path)
    logger.info(f"Отправка запроса генерации на {base_url}/v1/audio/speech...")

    response = await client.post(
        f"{base_url}/v1/audio/speech",
        headers={"Content-Type": "application/json"},
        json=payload,
    )
    if response.status_code != 200:
        raise RuntimeError(
            f"Ошибка генерации TTS ({response.status_code}): {response.text}"
        )

    await asyncio.to_thread(_write_bytes_sync, output_path, response.content)
    logger.info(f"Сырое аудио сохранено в {output_path}")
    return output_path


def _run_ffmpeg_sync(cmd: list[str], timeout: float) -> tuple[int, str, str]:
    """Синхронный запуск FFmpeg (корректно работает на Windows внутри asyncio.to_thread)."""
    result = subprocess.run(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=timeout,
    )
    return result.returncode, result.stdout, result.stderr


def _parse_loudnorm_json(stderr: str) -> Optional[dict[str, str]]:
    """Извлекает JSON-метрики loudnorm из вывода stderr FFmpeg."""
    match = re.search(r"\{\s*\"input_i\"[\s\S]*?\}", stderr)
    if not match:
        return None
    try:
        data = json.loads(match.group(0))
        # Если аудио полностью тихое/слишком короткое, loudnorm возвращает -inf
        for key in ("input_i", "input_tp", "input_lra", "input_thresh", "target_offset"):
            val = str(data.get(key, ""))
            if not val or "inf" in val.lower() or "nan" in val.lower():
                return None
        return data
    except (json.JSONDecodeError, ValueError):
        return None


async def run_ffmpeg_processing_async(
    audio_path: str,
    noise_cache: MediaDirectoryCache,
    final_output: str,
    target_lufs: float = -16.0,
    noise_level_db: float = -28.0,
    noise_target_lufs: float = -32.0,
    timeout: float = 60.0,
) -> str:
    """
    Двухпроходная постобработка FFmpeg:
    1) Анализ громкости речи (loudnorm) для ровного линейного усиления без провала в начале.
    2) Мягкая быстрая компрессия + линейный loudnorm + случайный фрагмент шума (normalize=0)
       + деликатные ранние отражения комнаты + прозрачный пик-лимитер (level=disabled).
    """
    noise_files = await noise_cache.list_files()
    if not noise_files:
        raise ValueError(
            f"В папке '{noise_cache.directory}' нет поддерживаемых аудиофайлов шума!"
        )

    selected_noise = random.choice(noise_files)["path"]
    noise_duration = await asyncio.to_thread(noise_cache.get_duration_sync, selected_noise)
    # Случайная точка старта в шуме, чтобы фразы не начинались с одного и того же паттерна
    random_offset = random.uniform(0.0, max(0.0, noise_duration - 2.0)) if noise_duration > 3.0 else 0.0

    # --- Проход 1: измерение реальной громкости речи ---
    speech_pre = (
        "highpass=f=80,"
        "equalizer=f=3000:width_type=q:width=1.5:g=1.2,"
        "acompressor=threshold=-18dB:ratio=2.2:attack=10:release=100:knee=4"
    )
    measure_cmd = [
        "ffmpeg",
        "-hide_banner",
        "-i",
        audio_path,
        "-af",
        f"{speech_pre},loudnorm=I={target_lufs}:TP=-1.5:LRA=11:print_format=json",
        "-f",
        "null",
        "-",
    ]
    rc_m, _, stderr_m = await asyncio.to_thread(_run_ffmpeg_sync, measure_cmd, timeout)
    metrics = _parse_loudnorm_json(stderr_m) if rc_m == 0 else None

    if metrics:
        loudnorm_filter = (
            f"loudnorm=I={target_lufs}:TP=-1.5:LRA=11:"
            f"measured_I={metrics['input_i']}:"
            f"measured_TP={metrics['input_tp']}:"
            f"measured_LRA={metrics['input_lra']}:"
            f"measured_thresh={metrics['input_thresh']}:"
            f"offset={metrics['target_offset']}:"
            f"linear=true"
        )
    else:
        # Fallback для ультракоротких или почти бесшумных записей
        logger.warning("Не удалось измерить loudnorm (проход 1); используется fallback без linear loudnorm.")
        loudnorm_filter = "anull"

    # --- Проход 2: финальный микс ---
    # Шумы нормализованы до noise_target_lufs (по умолчанию -32 LUFS).
    # Чтобы шум был на noise_level_db тише речи (target_lufs), вычисляем точный сдвиг:
    noise_gain_db = (target_lufs + noise_level_db) - noise_target_lufs

    filter_complex = (
        f"[0:a]{speech_pre},{loudnorm_filter},"
        f"aresample=48000,aecho=0.96:0.96:18:0.03,"
        f"aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[speech];"
        f"[1:a]aresample=48000,highpass=f=80,lowpass=f=7500,volume={noise_gain_db:.1f}dB,"
        f"aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[noise];"
        f"[speech][noise]amix=inputs=2:duration=first:normalize=0:dropout_transition=0,"
        f"alimiter=limit=0.85:attack=5:release=50:level=disabled[out]"
    )

    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-y",
        "-i",
        audio_path,
        "-stream_loop",
        "-1",
        "-ss",
        f"{random_offset:.2f}",
        "-i",
        selected_noise,
        "-filter_complex",
        filter_complex,
        "-map",
        "[out]",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-c:a",
        "pcm_s16le",
        final_output,
    ]

    rc, _, stderr = await asyncio.to_thread(_run_ffmpeg_sync, cmd, timeout)
    if rc != 0:
        logger.error(f"Ошибка FFmpeg (код {rc}):\n{stderr}")
        raise RuntimeError(f"Ошибка FFmpeg (код {rc})")

    logger.info(
        f"FFmpeg завершил обработку: {final_output} (шум: {os.path.basename(selected_noise)}, offset={random_offset:.1f}s)"
    )
    return final_output


# ==========================================
# 5. ФОНОВЫЙ ВОРКЕР ОЧЕРЕДИ TTS (ТОЛЬКО GPU/SERVER)
# ==========================================


async def tts_queue_worker(
    queue: asyncio.Queue[TTSJob],
    manager: AudioCppManager,
    cfg: Settings,
) -> None:
    """Обрабатывает очередь генерации речи строго FIFO, не блокируясь на FFmpeg."""
    logger.info("Фоновый воркер очереди TTS запущен.")
    timeout = httpx.Timeout(
        connect=5.0,
        read=cfg.tts_read_timeout,
        write=10.0,
        pool=5.0,
    )
    async with httpx.AsyncClient(timeout=timeout) as client:
        while True:
            try:
                job = await queue.get()
            except asyncio.CancelledError:
                logger.info("Фоновый воркер очереди TTS остановлен.")
                break

            task_id = uuid.uuid4().hex[:12]
            raw_speech = os.path.join(cfg.temp_dir, f"raw_{task_id}.wav")

            try:
                if job.future.cancelled():
                    logger.info(f"[{task_id}] Задача отменена клиентом до начала генерации.")
                    continue

                if not manager.ready_event.is_set():
                    raise RuntimeError("Внутренний TTS-сервер временно недоступен.")

                logger.info(
                    f"[{task_id}] Старт TTS. Текст: {job.request.text[:50]!r}..., голос: {job.request.voice}"
                )
                await generate_tts_via_server(
                    client=client,
                    base_url=manager.base_url,
                    req=job.request,
                    reference_audio_path=job.voice_path,
                    output_path=raw_speech,
                )

                if job.future.cancelled():
                    logger.info(f"[{task_id}] Клиент отключился во время TTS; удаляем {raw_speech}.")
                    safe_remove(raw_speech)
                elif not job.future.done():
                    job.future.set_result(raw_speech)
                else:
                    safe_remove(raw_speech)

            except asyncio.CancelledError:
                safe_remove(raw_speech)
                if not job.future.done():
                    job.future.set_exception(RuntimeError("Сервер останавливается."))
                break
            except Exception as exc:
                logger.error(f"[{task_id}] Ошибка TTS: {exc}", exc_info=True)
                safe_remove(raw_speech)
                if not job.future.done():
                    job.future.set_exception(exc)
            finally:
                queue.task_done()


# ==========================================
# 6. LIFESPAN И ИНИЦИАЛИЗАЦИЯ FASTAPI
# ==========================================


@asynccontextmanager
async def lifespan(app: FastAPI):
    logger.info("Инициализация FastAPI TTS сервера...")
    cleanup_temp_dir(settings.temp_dir)

    manager = AudioCppManager(settings)
    task_queue: asyncio.Queue[TTSJob] = asyncio.Queue(maxsize=settings.queue_maxsize)
    ffmpeg_semaphore = asyncio.Semaphore(settings.ffmpeg_concurrency)
    voice_cache = MediaDirectoryCache(settings.voice_dir)
    noise_cache = MediaDirectoryCache(settings.noise_dir)
    noise_normalizer = NoiseNormalizer(
        noise_cache=noise_cache,
        target_lufs=settings.noise_target_lufs,
        scan_interval=settings.noise_scan_interval,
        ffmpeg_timeout=max(settings.ffmpeg_timeout, 120.0),
    )

    app.state.manager = manager
    app.state.task_queue = task_queue
    app.state.ffmpeg_semaphore = ffmpeg_semaphore
    app.state.voice_cache = voice_cache
    app.state.noise_cache = noise_cache
    app.state.noise_normalizer = noise_normalizer

    # Запускаем первичный старт бэкенда до открытия трафика (не дольше startup_timeout_sec)
    async with httpx.AsyncClient() as init_client:
        await manager.start_or_restart(init_client)

    watchdog_task = asyncio.create_task(manager.watchdog_loop(), name="audiocpp_watchdog")
    worker_task = asyncio.create_task(
        tts_queue_worker(task_queue, manager, settings), name="tts_worker"
    )
    noise_task = asyncio.create_task(
        noise_normalizer.watch_loop(), name="noise_normalizer"
    )

    try:
        yield
    finally:
        logger.info("Остановка приложения, завершение фоновых задач...")
        watchdog_task.cancel()
        worker_task.cancel()
        noise_task.cancel()

        # Разбудим ожидающие в очереди запросы
        while not task_queue.empty():
            try:
                pending_job = task_queue.get_nowait()
                if not pending_job.future.done():
                    pending_job.future.set_exception(
                        RuntimeError("Сервер останавливается.")
                    )
                task_queue.task_done()
            except asyncio.QueueEmpty:
                break

        await asyncio.gather(
            watchdog_task, worker_task, noise_task, return_exceptions=True
        )
        await manager.stop()
        logger.info("Приложение полностью остановлено.")


app = FastAPI(title="AudioCPP TTS API", lifespan=lifespan)


# ==========================================
# 7. ЭНДПОИНТЫ API
# ==========================================


@app.get("/health", summary="Состояние FastAPI и внутреннего TTS-сервера")
async def health_endpoint(request: Request):
    manager: AudioCppManager = request.app.state.manager
    queue: asyncio.Queue = request.app.state.task_queue
    ready = manager.ready_event.is_set()
    return {
        "status": "ok" if ready else "degraded",
        "backend_ready": ready,
        "queue_size": queue.qsize(),
        "queue_maxsize": queue.maxsize,
    }


@app.get("/voices", summary="Получить список доступных голосов")
async def get_voices_endpoint(request: Request):
    voice_cache: MediaDirectoryCache = request.app.state.voice_cache
    files = await voice_cache.list_files()
    # Не раскрываем внутренние пути файловой системы клиентам
    voices = [{"id": "default", "name": "[Default] Стандартный голос модели"}]
    voices.extend({"id": v["id"], "name": v["name"]} for v in files)
    return {"voices": voices}


@app.post("/speak", summary="Сгенерировать речь через очередь")
async def speak(body: SpeakRequest, request: Request):
    manager: AudioCppManager = request.app.state.manager
    task_queue: asyncio.Queue[TTSJob] = request.app.state.task_queue
    ffmpeg_semaphore: asyncio.Semaphore = request.app.state.ffmpeg_semaphore
    voice_cache: MediaDirectoryCache = request.app.state.voice_cache
    noise_cache: MediaDirectoryCache = request.app.state.noise_cache

    if not manager.ready_event.is_set():
        raise HTTPException(
            status_code=503,
            detail="Внутренний TTS-сервер запускается или временно недоступен.",
            headers={"Retry-After": "3"},
        )

    # Проверяем голос ДО постановки в очередь
    selected_voice_path: Optional[str] = None
    if body.voice != "default":
        voices = await voice_cache.list_files()
        found = next((v for v in voices if v["id"] == body.voice), None)
        if not found:
            raise HTTPException(
                status_code=400, detail=f"Голос '{body.voice}' не найден."
            )
        selected_voice_path = found["path"]

    job = TTSJob(request=body, voice_path=selected_voice_path)
    try:
        task_queue.put_nowait(job)
    except asyncio.QueueFull:
        raise HTTPException(
            status_code=503,
            detail="Очередь генерации переполнена, попробуйте позже.",
            headers={"Retry-After": "5"},
        )

    raw_speech_path: Optional[str] = None
    final_output_path: Optional[str] = None

    try:
        # Шаг 1: ждём генерацию речи из очереди
        raw_speech_path = await job.future

        # Если клиент уже отключился — не тратим CPU на FFmpeg
        if await request.is_disconnected():
            safe_remove(raw_speech_path)
            raise HTTPException(status_code=499, detail="Client Closed Request")

        target_file = raw_speech_path

        # Шаг 2: постобработка FFmpeg выполняется параллельно с работой TTS-воркера
        if body.processing:
            final_output_path = os.path.join(
                settings.temp_dir, f"final_{uuid.uuid4().hex[:12]}.wav"
            )
            async with ffmpeg_semaphore:
                await run_ffmpeg_processing_async(
                    audio_path=raw_speech_path,
                    noise_cache=noise_cache,
                    final_output=final_output_path,
                    target_lufs=body.target_lufs,
                    noise_level_db=body.noise_level_db,
                    noise_target_lufs=settings.noise_target_lufs,
                    timeout=settings.ffmpeg_timeout,
                )
            safe_remove(raw_speech_path)
            raw_speech_path = None
            target_file = final_output_path

        return FileResponse(
            path=target_file,
            media_type="audio/wav",
            filename="speech.wav",
            background=BackgroundTask(safe_remove, target_file),
        )

    except asyncio.CancelledError:
        logger.warning("Клиент разорвал соединение (/speak).")
        job.future.cancel()
        safe_remove(raw_speech_path)
        safe_remove(final_output_path)
        raise HTTPException(status_code=499, detail="Client Closed Request")
    except HTTPException:
        safe_remove(raw_speech_path)
        safe_remove(final_output_path)
        raise
    except Exception as exc:
        logger.error(f"Ошибка в эндпоинте /speak: {exc}", exc_info=True)
        safe_remove(raw_speech_path)
        safe_remove(final_output_path)
        raise HTTPException(status_code=500, detail=str(exc))