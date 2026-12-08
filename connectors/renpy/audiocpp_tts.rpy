# ==============================================================================
# AudioCPP TTS — Universal Drop-in Plugin for Ren'Py (7.x / 8.x)
# ==============================================================================
# Installation:
#   Drop this file (audiocpp_tts.rpy) into the `game/` folder of any Ren'Py game.
#
# Controls:
#   "TTS" button (top-right) — open settings menu
#   F8      — toggle AudioCPP TTS settings menu
#   Shift+T — toggle TTS on/off
#   F9      — stop current line
#   F10     — regenerate current line (new seed)
# ==============================================================================

init -50 python:
    renpy.music.register_channel(
        "audiocpp_tts",
        mixer="voice",
        loop=False,
        stop_on_mute=True,
        tight=False,
    )

init 900 python:
    import collections
    import hashlib
    import json
    import re
    import threading
    import time

    try:
        import builtins as _builtins
        import http.client as _httplib
        from urllib.parse import urlparse as _urlparse
        _text_type = str
    except ImportError:
        import __builtin__ as _builtins
        import httplib as _httplib
        from urlparse import urlparse as _urlparse
        _text_type = unicode

    _DICT_TYPE = _builtins.dict
    _LIST_TYPE = _builtins.list

    def _to_text(val):
        if val is None:
            return u""
        if isinstance(val, _text_type):
            return val
        try:
            return val.decode("utf-8", "replace")
        except Exception:
            try:
                return _text_type(val)
            except Exception:
                return u""


    class AudioCppTTSPlugin(object):
        """Drop-in TTS client for FastAPI AudioCPP with AST prefetch and instant abort."""

        def __init__(self):
            self._lock = threading.Lock()
            self._gen = 0
            self._fetching_gen = -1
            self._active_conn = None
            self._prefetch_conn = None
            self._prefetch_key = None
            self._inflight = {}  # cache_key -> threading.Event
            self._prefetch_lock = threading.Lock()
            self._pending_play = None  # (expected_gen, wav_bytes)
            self.last_error = ""
            self._cache = collections.OrderedDict()  # key -> bytes
            self._cache_bytes = 0
            self._cache_max_bytes = 64 * 1024 * 1024  # 64 MB RAM cache
            self.voices = [{"id": "default", "name": "default"}]
            self.server_status = "Not checked"
            self.server_online = False
            self.seen_characters = []
            self._last_who = None
            self._last_what = None
            self._installed = False
            self._init_persistent()

        def _init_persistent(self):
            defaults = {
                "audiocpp_tts_enabled": True,
                "audiocpp_tts_api_url": "http://127.0.0.1:8000",
                "audiocpp_tts_voice": "default",
                "audiocpp_tts_processing": False,
                "audiocpp_tts_target_lufs": -16.0,
                "audiocpp_tts_noise_db": -28.0,
                "audiocpp_tts_language": "en",
                "audiocpp_tts_prefetch": 2,
                "audiocpp_tts_show_button": True,
                "audiocpp_tts_skip_on_skip": True,
                "audiocpp_tts_skip_rollback": False,
                "audiocpp_tts_speak_name": False,
                "audiocpp_tts_char_voices": {},
            }
            for k, v in defaults.items():
                if getattr(persistent, k, None) is None:
                    setattr(persistent, k, v)
            if not isinstance(persistent.audiocpp_tts_char_voices, _DICT_TYPE):
                persistent.audiocpp_tts_char_voices = {}
            # Restore saved characters so they appear in Settings immediately after restart
            for k in sorted(persistent.audiocpp_tts_char_voices.keys()):
                if k not in self.seen_characters:
                    self.seen_characters.append(k)

        # ------------------------------------------------------------------
        # UI scale helper (adapts cleanly to 720p, 1080p, 1440p, etc.)
        # ------------------------------------------------------------------
        @staticmethod
        def ui_size(base_720):
            try:
                scale = max(1.0, float(config.screen_height) / 720.0)
            except Exception:
                scale = 1.5
            return int(round(base_720 * scale))

        # ------------------------------------------------------------------
        # Ren'Py text tag stripping
        # ------------------------------------------------------------------
        @staticmethod
        def clean_text(raw):
            if not raw:
                return u""
            text = _to_text(raw)
            if not text:
                return u""
            text = text.replace("{{", "\x00L\x00").replace("}}", "\x00R\x00")
            text = re.sub(r"\{[^}]*\}", "", text)
            text = text.replace("\x00L\x00", "{").replace("\x00R\x00", "}")
            text = text.replace("\\n", " ").replace("\n", " ").replace("\r", " ")
            text = re.sub(r"\s+", " ", text).strip()
            if not re.search(r"\w", text, re.UNICODE):
                return ""
            return text

        @staticmethod
        def clean_who(who):
            if not who:
                return ""
            return AudioCppTTSPlugin.clean_text(who)

        # ------------------------------------------------------------------
        # Settings & character voice assignment
        # ------------------------------------------------------------------
        def register_character(self, who_name):
            key = who_name if who_name else "__narrator__"
            if key not in self.seen_characters:
                self.seen_characters.append(key)

        def get_voice_for(self, who_name):
            key = who_name if who_name else "__narrator__"
            char_map = persistent.audiocpp_tts_char_voices or {}
            v = char_map.get(key)
            if v:
                return v
            return persistent.audiocpp_tts_voice or "default"

        @staticmethod
        def _save_persistent():
            try:
                renpy.save_persistent()
            except Exception:
                pass

        def cycle_default_voice(self, step=1):
            ids = [v["id"] for v in self.voices] or ["default"]
            cur = persistent.audiocpp_tts_voice or "default"
            idx = ids.index(cur) if cur in ids else 0
            persistent.audiocpp_tts_voice = ids[(idx + step) % len(ids)]
            self._save_persistent()
            renpy.restart_interaction()

        def cycle_character_voice(self, char_key, step=1):
            ids = [""] + [v["id"] for v in self.voices]
            char_map = dict(persistent.audiocpp_tts_char_voices or {})
            cur = char_map.get(char_key, "")
            idx = ids.index(cur) if cur in ids else 0
            nxt = ids[(idx + step) % len(ids)]
            if nxt:
                char_map[char_key] = nxt
            else:
                char_map.pop(char_key, None)
            persistent.audiocpp_tts_char_voices = char_map
            self._save_persistent()
            renpy.restart_interaction()

        def adjust_lufs(self, delta):
            val = float(persistent.audiocpp_tts_target_lufs) + float(delta)
            persistent.audiocpp_tts_target_lufs = max(-30.0, min(-8.0, round(val, 1)))
            self._save_persistent()
            renpy.restart_interaction()

        def adjust_noise_db(self, delta):
            val = float(persistent.audiocpp_tts_noise_db) + float(delta)
            persistent.audiocpp_tts_noise_db = max(-60.0, min(0.0, round(val, 1)))
            self._save_persistent()
            renpy.restart_interaction()

        def adjust_prefetch(self, delta):
            val = int(persistent.audiocpp_tts_prefetch) + int(delta)
            persistent.audiocpp_tts_prefetch = max(0, min(3, val))
            self._save_persistent()
            renpy.restart_interaction()

        # ------------------------------------------------------------------
        # RAM LRU cache
        # ------------------------------------------------------------------
        def _cache_key(self, text, voice):
            proc = bool(persistent.audiocpp_tts_processing)
            raw_key = u"{}|{}|{}|{}|{}|{}|{}".format(
                persistent.audiocpp_tts_api_url,
                voice,
                int(proc),
                persistent.audiocpp_tts_target_lufs if proc else 0,
                persistent.audiocpp_tts_noise_db if proc else 0,
                persistent.audiocpp_tts_language,
                text,
            )
            return hashlib.sha1(raw_key.encode("utf-8", errors="ignore")).hexdigest()

        def _cache_get(self, key):
            with self._lock:
                data = self._cache.get(key)
                if data is not None:
                    self._cache.move_to_end(key)
                return data

        def _cache_put(self, key, data):
            if not data:
                return
            size = len(data)
            with self._lock:
                if key in self._cache:
                    self._cache_bytes -= len(self._cache[key])
                    self._cache.move_to_end(key)
                self._cache[key] = data
                self._cache_bytes += size
                while self._cache_bytes > self._cache_max_bytes and len(self._cache) > 1:
                    _, evicted = self._cache.popitem(last=False)
                    self._cache_bytes -= len(evicted)

        def cache_info_text(self):
            with self._lock:
                mb = self._cache_bytes / (1024.0 * 1024.0)
                cnt = len(self._cache)
            return "{} items ({:.1f} MB)".format(cnt, mb)

        def _cache_delete(self, key):
            with self._lock:
                old = self._cache.pop(key, None)
                if old is not None:
                    self._cache_bytes = max(0, self._cache_bytes - len(old))

        def clear_cache(self):
            with self._lock:
                self._cache.clear()
                self._cache_bytes = 0
            renpy.notify("AudioCPP TTS: Cache cleared")
            renpy.restart_interaction()

        # ------------------------------------------------------------------
        # HTTP client with instant TCP abort (http.client)
        # ------------------------------------------------------------------
        def _base_url(self):
            return str(persistent.audiocpp_tts_api_url or "http://127.0.0.1:8000").strip().rstrip("/")

        def _open_conn(self, timeout):
            parsed = _urlparse(self._base_url())
            host = parsed.hostname or "127.0.0.1"
            port = parsed.port or (443 if parsed.scheme == "https" else 80)
            base_path = parsed.path.rstrip("/")
            if parsed.scheme == "https":
                conn = _httplib.HTTPSConnection(host, port, timeout=timeout)
            else:
                conn = _httplib.HTTPConnection(host, port, timeout=timeout)
            return conn, base_path

        @staticmethod
        def _close_conn_silent(conn):
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass

        def _abort_active_conn(self):
            with self._lock:
                c1 = self._active_conn
                self._active_conn = None
            self._close_conn_silent(c1)

        def _abort_prefetch_if_other(self, needed_key):
            with self._lock:
                if self._prefetch_conn is not None and self._prefetch_key != needed_key:
                    c2 = self._prefetch_conn
                    self._prefetch_conn = None
                    self._prefetch_key = None
                else:
                    c2 = None
            self._close_conn_silent(c2)

        def _http_get_json(self, path, timeout=4.0):
            conn, base_path = self._open_conn(timeout)
            try:
                conn.request("GET", base_path + path)
                resp = conn.getresponse()
                status = resp.status
                raw = resp.read()
                body = raw.decode("utf-8", "replace").strip() if raw else u""
                parsed = None
                if body:
                    try:
                        parsed = json.loads(body)
                    except Exception:
                        parsed = None
                return status, parsed
            finally:
                self._close_conn_silent(conn)

        def _http_post_speak(self, text, voice, is_prefetch=False, cache_key=None):
            proc = bool(persistent.audiocpp_tts_processing)
            payload = {
                "text": text,
                "voice": voice,
                "processing": proc,
                "language": str(persistent.audiocpp_tts_language or "en"),
            }
            if proc:
                payload["target_lufs"] = float(persistent.audiocpp_tts_target_lufs)
                payload["noise_level_db"] = float(persistent.audiocpp_tts_noise_db)

            body = json.dumps(payload).encode("utf-8")
            conn, base_path = self._open_conn(timeout=120.0)
            with self._lock:
                if is_prefetch:
                    self._prefetch_conn = conn
                    self._prefetch_key = cache_key
                else:
                    self._active_conn = conn
            try:
                conn.request(
                    "POST",
                    base_path + "/speak",
                    body=body,
                    headers={"Content-Type": "application/json"},
                )
                resp = conn.getresponse()
                status = resp.status
                retry_after = resp.getheader("Retry-After")
                data = resp.read()
                return status, data, retry_after
            finally:
                with self._lock:
                    if is_prefetch and self._prefetch_conn is conn:
                        self._prefetch_conn = None
                        self._prefetch_key = None
                    elif not is_prefetch and self._active_conn is conn:
                        self._active_conn = None
                self._close_conn_silent(conn)

        def refresh_server_async(self, notify=False):
            def _worker():
                base = self._base_url()
                status_text = "Offline"
                online = False
                try:
                    st, data = self._http_get_json("/health", timeout=4.0)
                    if st == 200:
                        if isinstance(data, _DICT_TYPE):
                            ready = bool(data.get("backend_ready", True))
                            qsize = data.get("queue_size", 0)
                            qmax = data.get("queue_maxsize", "?")
                            if ready:
                                online = True
                                status_text = "Online (queue: {}/{})".format(qsize, qmax)
                            else:
                                status_text = "Backend starting..."
                        else:
                            online = True
                            status_text = "Online"
                    elif st == 404:
                        online = True
                        status_text = "Online"
                    else:
                        status_text = "HTTP Error {}".format(st)
                except Exception:
                    status_text = "Unreachable ({})".format(base)

                try:
                    st, vdata = self._http_get_json("/voices", timeout=5.0)
                    if st == 200 and vdata is not None:
                        vlist = vdata if isinstance(vdata, _LIST_TYPE) else (vdata.get("voices", []) if isinstance(vdata, _DICT_TYPE) else [])
                        parsed = []
                        for item in vlist:
                            if isinstance(item, _DICT_TYPE):
                                vid = _to_text(item.get("id") or item.get("name")).strip()
                                if vid:
                                    parsed.append({"id": vid, "name": vid})
                            elif item:
                                vid = _to_text(item).strip()
                                if vid:
                                    parsed.append({"id": vid, "name": vid})
                        if parsed:
                            self.voices = parsed
                            if not online and "Unreachable" in status_text:
                                online = True
                                status_text = "Online"
                    elif st != 200:
                        status_text = "{} (voices HTTP {})".format(status_text, st)
                except Exception as exc:
                    status_text = "{} (voices err: {})".format(status_text, type(exc).__name__)

                self.server_online = online
                self.server_status = status_text
                if notify:
                    try:
                        renpy.notify("AudioCPP TTS: " + status_text)
                    except Exception:
                        pass
                try:
                    renpy.restart_interaction()
                except Exception:
                    pass

            t = threading.Thread(target=_worker, name="audiocpp_tts_health")
            t.daemon = True
            t.start()

        # ------------------------------------------------------------------
        # AST prefetching of upcoming Say lines
        # ------------------------------------------------------------------
        def _resolve_ast_say(self, node):
            try:
                char_obj = None
                who_name = u""
                if node.who:
                    who_expr = _to_text(node.who).strip()
                    try:
                        char_obj = eval(who_expr, renpy.store.__dict__)
                    except Exception:
                        # Handle 'e happy' attribute forms
                        first_tok = who_expr.split()[0] if who_expr else ""
                        if first_tok:
                            try:
                                char_obj = eval(first_tok, renpy.store.__dict__)
                            except Exception:
                                char_obj = None
                else:
                    char_obj = renpy.store.__dict__.get("narrator", None)

                if char_obj is not None:
                    raw_name = getattr(char_obj, "name", None)
                    if raw_name:
                        if getattr(char_obj, "dynamic", False):
                            try:
                                raw_name = eval(_to_text(raw_name), renpy.store.__dict__)
                            except Exception:
                                pass
                        who_prefix = _to_text(getattr(char_obj, "who_prefix", u""))
                        who_suffix = _to_text(getattr(char_obj, "who_suffix", u""))
                        who_name = self.clean_who(
                            who_prefix + renpy.substitute(_to_text(raw_name)) + who_suffix
                        )
                    elif isinstance(char_obj, _text_type):
                        who_name = self.clean_who(renpy.substitute(char_obj))

                raw_what = _to_text(getattr(node, "what", u""))
                what_prefix = _to_text(getattr(char_obj, "what_prefix", u"")) if char_obj is not None else u""
                what_suffix = _to_text(getattr(char_obj, "what_suffix", u"")) if char_obj is not None else u""
                full_what = what_prefix + raw_what + what_suffix

                substituted = renpy.substitute(full_what)
                text = self.clean_text(substituted)
                if not text:
                    return None
                voice = self.get_voice_for(who_name)
                if persistent.audiocpp_tts_speak_name and who_name:
                    speak_text = u"{}: {}".format(who_name, text)
                else:
                    speak_text = text
                return (speak_text, voice)
            except Exception:
                return None

        def _iter_ast_say_nodes(self, start_node, max_count):
            """Walks AST forward, handling Say, TranslateSay, and Translate blocks."""
            found = []
            node = start_node
            steps = 0
            say_cls = getattr(renpy.ast, "Say", None)
            translate_cls = getattr(renpy.ast, "Translate", None)
            lang = getattr(_preferences, "language", None)

            while node is not None and len(found) < max_count and steps < 35:
                steps += 1
                cls_name = type(node).__name__
                if cls_name in ("Menu", "If", "Jump", "Call", "Return", "While"):
                    break

                # If a translation is active and this node is a Translate block, look inside its block
                if translate_cls is not None and isinstance(node, translate_cls):
                    t_block = None
                    try:
                        if lang and hasattr(renpy.game.script, "translator"):
                            t_node = renpy.game.script.translator.lookup_translate(node.identifier)
                            if t_node is not None:
                                t_block = getattr(t_node, "block", None)
                    except Exception:
                        t_block = None
                    if not t_block:
                        t_block = getattr(node, "block", None)
                    if t_block:
                        for child in t_block:
                            if say_cls is not None and isinstance(child, say_cls):
                                found.append(child)
                                if len(found) >= max_count:
                                    break
                elif (say_cls is not None and isinstance(node, say_cls)) or cls_name in ("Say", "TranslateSay"):
                    # If active translation exists for a standalone Say, check translator
                    resolved_node = node
                    try:
                        if lang and hasattr(node, "identifier") and hasattr(renpy.game.script, "translator"):
                            t_node = renpy.game.script.translator.lookup_translate(node.identifier)
                            if t_node is not None and getattr(t_node, "block", None):
                                for ch in t_node.block:
                                    if say_cls is not None and isinstance(ch, say_cls):
                                        resolved_node = ch
                                        break
                    except Exception:
                        pass
                    found.append(resolved_node)

                node = getattr(node, "next", None)
            return found

        def _collect_upcoming_lines(self, max_count):
            if max_count <= 0:
                return []
            upcoming = []
            try:
                ctx = renpy.game.context()
                cur_name = getattr(ctx, "current", None)
                if not cur_name:
                    return []
                node = renpy.game.script.lookup(cur_name)
                if node is None:
                    return []
                # If currently inside a Translate block's child, advance past the parent Translate if needed
                next_node = getattr(node, "next", None)
                say_nodes = self._iter_ast_say_nodes(next_node, max_count)
                for snode in say_nodes:
                    resolved = self._resolve_ast_say(snode)
                    if resolved:
                        upcoming.append(resolved)
            except Exception:
                pass
            return upcoming

        def _schedule_prefetch(self, expected_gen, upcoming_items):
            if not upcoming_items:
                return

            def _prefetch_worker():
                with self._prefetch_lock:
                    for speak_text, voice in upcoming_items:
                        with self._lock:
                            if expected_gen != self._gen:
                                return
                            cache_key = self._cache_key(speak_text, voice)
                            if cache_key in self._cache or cache_key in self._inflight:
                                continue
                            ev = threading.Event()
                            self._inflight[cache_key] = ev

                        try:
                            status, wav_bytes, _ = self._http_post_speak(
                                speak_text, voice, is_prefetch=True, cache_key=cache_key
                            )
                            if status == 200 and wav_bytes:
                                self._cache_put(cache_key, wav_bytes)
                        except Exception:
                            pass
                        finally:
                            with self._lock:
                                self._inflight.pop(cache_key, None)
                            ev.set()

            t = threading.Thread(target=_prefetch_worker, name="audiocpp_tts_prefetch")
            t.daemon = True
            t.start()

        # ------------------------------------------------------------------
        # Playback & cancellation
        # ------------------------------------------------------------------
        def is_busy(self):
            with self._lock:
                fetching = (self._fetching_gen == self._gen) or (self._pending_play is not None)
            if fetching:
                return True
            try:
                return bool(renpy.music.get_playing("audiocpp_tts"))
            except Exception:
                return False

        def stop(self, fadeout=0.0):
            with self._lock:
                self._gen += 1
                self._fetching_gen = -1
                self._pending_play = None
            self._abort_active_conn()
            try:
                renpy.music.stop(channel="audiocpp_tts", fadeout=fadeout)
            except Exception:
                pass

        def poll_playback(self):
            """Must run on the Ren'Py main thread (called directly or via overlay timer)."""
            with self._lock:
                item = self._pending_play
                self._pending_play = None
                cur_gen = self._gen
            if item is None:
                return False
            expected_gen, wav_bytes = item
            if expected_gen != cur_gen:
                return False
            try:
                unique_name = "audiocpp_tts_{}.wav".format(expected_gen)
                audio_obj = AudioData(wav_bytes, unique_name)
                renpy.music.play(
                    audio_obj,
                    channel="audiocpp_tts",
                    loop=False,
                    fadeout=0.0,
                    synchro_start=False,
                )
                self.last_error = ""
                return True
            except Exception as exc:
                self.last_error = "Play err: {}".format(exc)
                return False

        def _play_wav_bytes(self, wav_bytes, expected_gen):
            with self._lock:
                if expected_gen != self._gen:
                    return False
                self._pending_play = (expected_gen, wav_bytes)

            is_main = False
            try:
                is_main = (threading.current_thread().name == "MainThread")
            except Exception:
                pass

            if is_main:
                return self.poll_playback()

            # Trigger immediate main-thread playback on Ren'Py 8+; overlay timer handles Ren'Py 7/8 fallback
            try:
                if hasattr(renpy, "invoke_in_main_thread"):
                    renpy.invoke_in_main_thread(self.poll_playback)
            except Exception:
                pass
            return True

        def speak(self, who_raw, what_raw, allow_prefetch=True, force_regen=False, record_last=True):
            if not persistent.audiocpp_tts_enabled and not force_regen:
                return
            if not force_regen:
                if persistent.audiocpp_tts_skip_on_skip and renpy.is_skipping():
                    return
                if persistent.audiocpp_tts_skip_rollback and renpy.in_rollback():
                    return

            who_name = self.clean_who(who_raw)
            text = self.clean_text(what_raw)
            if not text:
                return

            if record_last:
                self._last_who = who_raw
                self._last_what = what_raw

            self.register_character(who_name)
            voice = self.get_voice_for(who_name)

            if persistent.audiocpp_tts_speak_name and who_name:
                speak_text = u"{}: {}".format(who_name, text)
            else:
                speak_text = text

            with self._lock:
                self._gen += 1
                my_gen = self._gen
                self._fetching_gen = my_gen
                self._pending_play = None
            self._abort_active_conn()

            prefetch_n = int(persistent.audiocpp_tts_prefetch or 0) if allow_prefetch else 0
            upcoming = self._collect_upcoming_lines(prefetch_n) if prefetch_n > 0 else []

            cache_key = self._cache_key(speak_text, voice)
            if force_regen:
                self._cache_delete(cache_key)
                cached = None
                inflight_ev = None
                self._abort_prefetch_if_other(None)
            else:
                cached = self._cache_get(cache_key)
                with self._lock:
                    inflight_ev = self._inflight.get(cache_key)
                if cached is None and inflight_ev is None:
                    self._abort_prefetch_if_other(cache_key)

            if cached is not None:
                with self._lock:
                    if self._fetching_gen == my_gen:
                        self._fetching_gen = -1
                self._play_wav_bytes(cached, my_gen)
                if upcoming:
                    self._schedule_prefetch(my_gen, upcoming)
                return

            try:
                renpy.music.stop(channel="audiocpp_tts", fadeout=0.0)
            except Exception:
                pass

            def _fetch_and_play():
                try:
                    # If prefetch is ALREADY generating this exact line, wait for it instead of duplicating!
                    if inflight_ev is not None:
                        while not inflight_ev.is_set():
                            with self._lock:
                                if my_gen != self._gen:
                                    return
                            inflight_ev.wait(0.05)
                        ready_bytes = self._cache_get(cache_key)
                        if ready_bytes is not None:
                            played = self._play_wav_bytes(ready_bytes, my_gen)
                            if played and upcoming:
                                self._schedule_prefetch(my_gen, upcoming)
                            return

                    status, wav_bytes, retry_after = self._http_post_speak(
                        speak_text, voice, is_prefetch=False, cache_key=cache_key
                    )
                    if status == 503:
                        try:
                            wait_s = float(retry_after or 2.0)
                        except Exception:
                            wait_s = 2.0
                        time.sleep(min(max(wait_s, 0.5), 5.0))
                        with self._lock:
                            if my_gen != self._gen:
                                return
                        status, wav_bytes, _ = self._http_post_speak(
                            speak_text, voice, is_prefetch=False, cache_key=cache_key
                        )

                    if status == 200 and wav_bytes:
                        self._cache_put(cache_key, wav_bytes)
                        played = self._play_wav_bytes(wav_bytes, my_gen)
                        if played and upcoming:
                            self._schedule_prefetch(my_gen, upcoming)
                    else:
                        self.last_error = "HTTP {}".format(status)
                except Exception as exc:
                    with self._lock:
                        still_current = (my_gen == self._gen)
                    if still_current:
                        self.last_error = "Net err: {}".format(type(exc).__name__)
                finally:
                    with self._lock:
                        if self._fetching_gen == my_gen:
                            self._fetching_gen = -1

            t = threading.Thread(target=_fetch_and_play, name="audiocpp_tts_speak")
            t.daemon = True
            t.start()

        def regenerate_current(self):
            if not self._last_what:
                renpy.notify("AudioCPP TTS: No line to regenerate")
                return
            renpy.notify("AudioCPP TTS: Regenerating line...")
            self.speak(
                self._last_who,
                self._last_what,
                allow_prefetch=False,
                force_regen=True,
                record_last=False,
            )

        def test_voice(self):
            self.speak(
                None,
                "AudioCPP voice test. This is how dialogue will sound in game.",
                allow_prefetch=False,
                force_regen=True,
                record_last=False,
            )

        def toggle_enabled(self):
            persistent.audiocpp_tts_enabled = not bool(persistent.audiocpp_tts_enabled)
            self._save_persistent()
            if not persistent.audiocpp_tts_enabled:
                self.stop()
            state = "ON" if persistent.audiocpp_tts_enabled else "OFF"
            renpy.notify("AudioCPP TTS: " + state)
            renpy.restart_interaction()

        def toggle_settings_screen(self):
            if renpy.get_screen("audiocpp_tts_settings"):
                renpy.hide_screen("audiocpp_tts_settings")
            else:
                self.refresh_server_async(notify=False)
                renpy.show_screen("audiocpp_tts_settings")
            renpy.restart_interaction()

        # ------------------------------------------------------------------
        # Universal Ren'Py hooks
        # ------------------------------------------------------------------
        def install(self):
            if self._installed:
                return
            self._installed = True

            plugin = self
            _orig_do_display = ADVCharacter.do_display

            def _hooked_do_display(self_char, who, what, **display_args):
                try:
                    if display_args.get("interact", True):
                        plugin.speak(who, what, allow_prefetch=True)
                except Exception:
                    pass
                return _orig_do_display(self_char, who, what, **display_args)

            ADVCharacter.do_display = _hooked_do_display

            if "audiocpp_tts_overlay" not in config.overlay_screens:
                config.overlay_screens.append("audiocpp_tts_overlay")

            # Integrate with Ren'Py built-in Auto-Forward Mode (AFM)
            _orig_afm_cb = getattr(config, "afm_callback", None)

            def _audiocpp_afm_callback():
                if _orig_afm_cb is not None:
                    try:
                        if not _orig_afm_cb():
                            return False
                    except Exception:
                        pass
                if persistent.audiocpp_tts_enabled and plugin.is_busy():
                    return False
                return True

            config.afm_callback = _audiocpp_afm_callback

            if hasattr(config, "after_load_callbacks"):
                config.after_load_callbacks.append(lambda: plugin.stop())

            self.refresh_server_async(notify=False)


    audiocpp_tts = AudioCppTTSPlugin()
    audiocpp_tts.install()


# ==============================================================================
# ALWAYS-ON OVERLAY (Corner "TTS" button + Hotkeys F8 / Shift+T / F9)
# ==============================================================================

screen audiocpp_tts_overlay():
    zorder 9000

    timer 0.04 repeat True action Function(audiocpp_tts.poll_playback)

    key "K_F8" action Function(audiocpp_tts.toggle_settings_screen)
    key "shift_K_t" action Function(audiocpp_tts.toggle_enabled)
    key "K_F9" action Function(audiocpp_tts.stop)
    key "K_F10" action Function(audiocpp_tts.regenerate_current)

    if persistent.audiocpp_tts_show_button and not renpy.get_screen("audiocpp_tts_settings"):
        $ _btn_col = "#4cc38a" if (persistent.audiocpp_tts_enabled and audiocpp_tts.server_online) else ("#f5a524" if persistent.audiocpp_tts_enabled else "#949dad")
        $ _btn_sz = audiocpp_tts.ui_size(16)
        $ _pad_x = audiocpp_tts.ui_size(12)
        $ _pad_y = audiocpp_tts.ui_size(6)
        hbox:
            xalign 0.992
            yalign 0.012
            spacing audiocpp_tts.ui_size(6)
            if audiocpp_tts._last_what:
                textbutton "Regen":
                    background Solid("#161922cc")
                    hover_background Solid("#2b3242ee")
                    padding (_pad_x, _pad_y)
                    text_size _btn_sz
                    text_color "#eef0f4"
                    action Function(audiocpp_tts.regenerate_current)
            textbutton "TTS":
                background Solid("#161922cc")
                hover_background Solid("#2b3242ee")
                padding (_pad_x, _pad_y)
                text_size _btn_sz
                text_bold True
                text_color _btn_col
                action Function(audiocpp_tts.toggle_settings_screen)


# ==============================================================================
# SETTINGS MODAL (Responsive sizing for 720p / 1080p / 1440p, pure English UI)
# ==============================================================================

screen audiocpp_tts_settings():
    modal True
    zorder 9999

    key "K_ESCAPE" action Hide("audiocpp_tts_settings")
    key "K_F8" action Hide("audiocpp_tts_settings")

    $ _sz_title = audiocpp_tts.ui_size(26)
    $ _sz_text = audiocpp_tts.ui_size(19)
    $ _sz_small = audiocpp_tts.ui_size(16)
    $ _pad_frame = audiocpp_tts.ui_size(24)
    $ _pad_btn_x = audiocpp_tts.ui_size(14)
    $ _pad_btn_y = audiocpp_tts.ui_size(8)
    $ _sp = audiocpp_tts.ui_size(14)
    $ _vp_h = int(config.screen_height * 0.62)

    add Solid("#000000aa")

    frame:
        xalign 0.5
        yalign 0.5
        xsize 0.76
        ysize 0.86
        padding (_pad_frame, _pad_frame)
        background Solid("#161922f5")

        vbox:
            spacing _sp
            xfill True
            yfill True

            # Header
            hbox:
                xfill True
                text "AudioCPP TTS Settings" size _sz_title bold True color "#eef0f4" yalign 0.5
                textbutton "Close (Esc)":
                    xalign 1.0
                    background Solid("#3a2328")
                    hover_background Solid("#59323a")
                    padding (_pad_btn_x, _pad_btn_y)
                    text_size _sz_text
                    text_color "#ff9b9e"
                    text_hover_color "#ffffff"
                    action Hide("audiocpp_tts_settings")

            hbox:
                spacing audiocpp_tts.ui_size(24)
                text ("Server: " + audiocpp_tts.server_status) size _sz_text color ("#4cc38a" if audiocpp_tts.server_online else "#f5a524")
                text ("Voices: " + str(len(audiocpp_tts.voices))) size _sz_text color "#949dad"
                text ("RAM Cache: " + audiocpp_tts.cache_info_text()) size _sz_text color "#949dad"
            if audiocpp_tts.last_error:
                text ("Last error: " + audiocpp_tts.last_error) size _sz_small color "#ff9b9e"

            viewport:
                xfill True
                ymaximum _vp_h
                scrollbars "vertical"
                mousewheel True
                draggable True

                vbox:
                    spacing _sp
                    xfill True

                    # Main actions
                    hbox:
                        spacing _sp
                        textbutton ("TTS: ON" if persistent.audiocpp_tts_enabled else "TTS: OFF"):
                            background (Solid("#2eab70") if persistent.audiocpp_tts_enabled else Solid("#3a3f4b"))
                            padding (_pad_btn_x, _pad_btn_y)
                            text_size _sz_text
                            text_bold True
                            text_color "#ffffff"
                            action Function(audiocpp_tts.toggle_enabled)

                        textbutton "Refresh Server & Voices":
                            background Solid("#2b3242")
                            hover_background Solid("#3b4459")
                            padding (_pad_btn_x, _pad_btn_y)
                            text_size _sz_text
                            text_color "#eef0f4"
                            action Function(audiocpp_tts.refresh_server_async, True)

                        textbutton "Test Voice":
                            background Solid("#2b3242")
                            hover_background Solid("#3b4459")
                            padding (_pad_btn_x, _pad_btn_y)
                            text_size _sz_text
                            text_color "#eef0f4"
                            action Function(audiocpp_tts.test_voice)

                        textbutton "Regen Line (F10)":
                            background Solid("#2b3242")
                            hover_background Solid("#3b4459")
                            padding (_pad_btn_x, _pad_btn_y)
                            text_size _sz_text
                            text_color "#eef0f4"
                            action Function(audiocpp_tts.regenerate_current)

                    # API URL
                    hbox:
                        spacing _sp
                        text "API URL:" size _sz_text color "#949dad" yalign 0.5
                        frame:
                            background Solid("#0e1016")
                            padding (audiocpp_tts.ui_size(12), audiocpp_tts.ui_size(8))
                            xsize audiocpp_tts.ui_size(420)
                            input:
                                value FieldInputValue(persistent, "audiocpp_tts_api_url", returnable=True)
                                size _sz_text
                                color "#eef0f4"

                    # Default voice
                    hbox:
                        spacing _sp
                        text "Default Voice:" size _sz_text color "#949dad" yalign 0.5
                        textbutton "<":
                            background Solid("#2b3242")
                            hover_background Solid("#3b4459")
                            padding (_pad_btn_x, audiocpp_tts.ui_size(6))
                            text_size _sz_text
                            text_color "#ffffff"
                            action Function(audiocpp_tts.cycle_default_voice, -1)
                        text "[persistent.audiocpp_tts_voice]" size _sz_text color "#4cc38a" yalign 0.5
                        textbutton ">":
                            background Solid("#2b3242")
                            hover_background Solid("#3b4459")
                            padding (_pad_btn_x, audiocpp_tts.ui_size(6))
                            text_size _sz_text
                            text_color "#ffffff"
                            action Function(audiocpp_tts.cycle_default_voice, 1)

                    # Prefetch count
                    hbox:
                        spacing _sp
                        text "Prefetch Next Lines:" size _sz_text color "#949dad" yalign 0.5
                        textbutton "-":
                            background Solid("#2b3242")
                            hover_background Solid("#3b4459")
                            padding (_pad_btn_x, audiocpp_tts.ui_size(6))
                            text_size _sz_text
                            text_color "#ffffff"
                            action Function(audiocpp_tts.adjust_prefetch, -1)
                        text "[persistent.audiocpp_tts_prefetch]" size _sz_text color "#4cc38a" yalign 0.5
                        textbutton "+":
                            background Solid("#2b3242")
                            hover_background Solid("#3b4459")
                            padding (_pad_btn_x, audiocpp_tts.ui_size(6))
                            text_size _sz_text
                            text_color "#ffffff"
                            action Function(audiocpp_tts.adjust_prefetch, 1)

                    # TTS Language
                    hbox:
                        spacing _sp
                        text "TTS Language:" size _sz_text color "#949dad" yalign 0.5
                        for _lang in ("en", "ru"):
                            textbutton _lang.upper():
                                background (Solid("#2eab70") if persistent.audiocpp_tts_language == _lang else Solid("#2b3242"))
                                padding (_pad_btn_x, audiocpp_tts.ui_size(6))
                                text_size _sz_text
                                text_color "#ffffff"
                                action SetField(persistent, "audiocpp_tts_language", _lang)

                    # FFmpeg Post-processing
                    hbox:
                        spacing _sp
                        textbutton ("Post-Processing (FFmpeg + Noise): ON" if persistent.audiocpp_tts_processing else "Post-Processing (FFmpeg + Noise): OFF"):
                            background (Solid("#2eab70") if persistent.audiocpp_tts_processing else Solid("#2b3242"))
                            padding (_pad_btn_x, _pad_btn_y)
                            text_size _sz_text
                            text_color "#ffffff"
                            action ToggleField(persistent, "audiocpp_tts_processing")

                    if persistent.audiocpp_tts_processing:
                        hbox:
                            spacing _sp
                            text "Speech Loudness:" size _sz_text color "#949dad" xminimum audiocpp_tts.ui_size(220) yalign 0.5
                            textbutton "-1":
                                background Solid("#2b3242")
                                hover_background Solid("#3b4459")
                                padding (_pad_btn_x, audiocpp_tts.ui_size(6))
                                text_size _sz_text
                                text_color "#ffffff"
                                action Function(audiocpp_tts.adjust_lufs, -1)
                            text "[persistent.audiocpp_tts_target_lufs:.0f] LUFS" size _sz_text color "#eef0f4" xminimum audiocpp_tts.ui_size(110) yalign 0.5
                            textbutton "+1":
                                background Solid("#2b3242")
                                hover_background Solid("#3b4459")
                                padding (_pad_btn_x, audiocpp_tts.ui_size(6))
                                text_size _sz_text
                                text_color "#ffffff"
                                action Function(audiocpp_tts.adjust_lufs, 1)

                        hbox:
                            spacing _sp
                            text "Room Noise Level:" size _sz_text color "#949dad" xminimum audiocpp_tts.ui_size(220) yalign 0.5
                            textbutton "-2":
                                background Solid("#2b3242")
                                hover_background Solid("#3b4459")
                                padding (_pad_btn_x, audiocpp_tts.ui_size(6))
                                text_size _sz_text
                                text_color "#ffffff"
                                action Function(audiocpp_tts.adjust_noise_db, -2)
                            text "[persistent.audiocpp_tts_noise_db:.0f] dB" size _sz_text color "#eef0f4" xminimum audiocpp_tts.ui_size(110) yalign 0.5
                            textbutton "+2":
                                background Solid("#2b3242")
                                hover_background Solid("#3b4459")
                                padding (_pad_btn_x, audiocpp_tts.ui_size(6))
                                text_size _sz_text
                                text_color "#ffffff"
                                action Function(audiocpp_tts.adjust_noise_db, 2)

                    # Behavior toggles
                    hbox:
                        spacing _sp
                        textbutton ("Corner TTS Button: " + ("ON" if persistent.audiocpp_tts_show_button else "OFF")):
                            background Solid("#2b3242")
                            hover_background Solid("#3b4459")
                            padding (_pad_btn_x, _pad_btn_y)
                            text_size _sz_text
                            text_color "#eef0f4"
                            action ToggleField(persistent, "audiocpp_tts_show_button")

                        textbutton ("Mute on Fast-Skip: " + ("ON" if persistent.audiocpp_tts_skip_on_skip else "OFF")):
                            background Solid("#2b3242")
                            hover_background Solid("#3b4459")
                            padding (_pad_btn_x, _pad_btn_y)
                            text_size _sz_text
                            text_color "#eef0f4"
                            action ToggleField(persistent, "audiocpp_tts_skip_on_skip")

                    hbox:
                        spacing _sp
                        textbutton ("Speak Character Name: " + ("ON" if persistent.audiocpp_tts_speak_name else "OFF")):
                            background Solid("#2b3242")
                            hover_background Solid("#3b4459")
                            padding (_pad_btn_x, _pad_btn_y)
                            text_size _sz_text
                            text_color "#eef0f4"
                            action ToggleField(persistent, "audiocpp_tts_speak_name")

                        textbutton "Clear RAM Cache":
                            background Solid("#4a252a")
                            hover_background Solid("#633037")
                            padding (_pad_btn_x, _pad_btn_y)
                            text_size _sz_text
                            text_color "#ff9b9e"
                            action Function(audiocpp_tts.clear_cache)

                    # Character voices
                    if audiocpp_tts.seen_characters:
                        text "Character Voices:" size _sz_title bold True color "#eef0f4"
                        for _ckey in audiocpp_tts.seen_characters:
                            $ _label = "Narrator" if _ckey == "__narrator__" else _ckey
                            $ _assigned = (persistent.audiocpp_tts_char_voices or {}).get(_ckey, "")
                            $ _vtext = _assigned if _assigned else "(default)"
                            hbox:
                                spacing _sp
                                text (_label + ":") size _sz_text color "#c7ccd6" xminimum audiocpp_tts.ui_size(220) yalign 0.5
                                textbutton "<":
                                    background Solid("#2b3242")
                                    hover_background Solid("#3b4459")
                                    padding (_pad_btn_x, audiocpp_tts.ui_size(5))
                                    text_size _sz_text
                                    text_color "#ffffff"
                                    action Function(audiocpp_tts.cycle_character_voice, _ckey, -1)
                                text "[_vtext]" size _sz_text color ("#4cc38a" if _assigned else "#949dad") xminimum audiocpp_tts.ui_size(220) yalign 0.5
                                textbutton ">":
                                    background Solid("#2b3242")
                                    hover_background Solid("#3b4459")
                                    padding (_pad_btn_x, audiocpp_tts.ui_size(5))
                                    text_size _sz_text
                                    text_color "#ffffff"
                                    action Function(audiocpp_tts.cycle_character_voice, _ckey, 1)

            text "Hotkeys: F8 - Settings | Shift+T - Toggle | F9 - Stop | F10 - Regenerate Line" size _sz_small color "#949dad"
