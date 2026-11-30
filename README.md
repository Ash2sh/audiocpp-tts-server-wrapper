# AudioCPP TTS Server

Just a small FastAPI server I threw together for myself to use `audiocpp\_server` (VibeVoice) comfortably for reading web novels and playing Ren'Py games with voice acting.

Not a serious production project—mostly built for my own daily use and experimenting. Feel free to grab it, tweak it, or break it however you want.

Don't expect active maintenance.

## What's in here

* **`server.py`** — a simple FastAPI wrapper around `audiocpp\_server`. It launches the backend automatically, restarts it if it crashes or hangs, queues TTS requests so the GPU doesn't choke, and cleans up temp files.
* **Optional FFmpeg post-processing** — makes TTS voices sound a bit more natural by normalizing loudness (two-pass `loudnorm`, no quiet starts or sudden blasts), adding subtle room tone from the `noise/` folder, and keeping peaks clean at 48 kHz.
* **Auto-normalizing `noise/` folder** — drop any room-noise audio files into `noise/` and the server will automatically normalize them once in place (tracked in `.normalized\_index.json` so it won't touch them again).
* **`connectors/`** — two clients I made to actually use the server:

  * **Browser Userscript** — turns web pages into a mini audiobook player.
  * **Ren'Py Mod** — drop-in TTS for pretty much any Ren'Py game.

## Quick Start

You'll need Python 3.10+, `ffmpeg`/`ffprobe` in your `PATH`, and your `audiocpp\_server` binary + `server\_config.json`.

```bash
pip install fastapi uvicorn httpx pydantic
```

1. Drop reference voice samples (`.wav`, `.mp3`, `.flac`, `.ogg`) into `voice/`.
2. *(Optional)* Drop room-tone recordings into `noise/` if you want background noise.
3. Set `TTS\_SERVER\_EXE` (or just edit `server\_exe` directly in `server.py`).
4. Run it:

```bash
uvicorn server:app --host 127.0.0.1 --port 8000
```

### Endpoints

* `GET /health` — checks if the backend is ready and shows queue size.
* `GET /voices` — lists voices from `voice/`.
* `POST /speak` — generates speech and returns a WAV file. Example body:

```json
{
  "text": "Hello, world!",
  "voice": "default",
  "processing": true,
  "language": "en",
  "target\_lufs": -16.0,
  "noise\_level\_db": -28.0
}
```

## Connectors (`connectors/`)

### Browser Userscript (`connectors/userscript/dist`)

A Violentmonkey / Tampermonkey script (`audiocpp-reader.user.js`) for listening to articles and web novels straight in the browser.

* Handles chunking, caching (IndexedDB), chapter progress, pronunciation fixes, and tweaking loudness/noise right from the UI.
* Just install `audiocpp-reader.user.js` in Violentmonkey/Tampermonkey (or edit `src/` and run `node build.js` if you want to mess with the code).
* Handy keys: `Alt+R` play/pause, `Alt+N` / `Alt+B` next/prev paragraph, `Alt+G` regenerate, `Alt+S` stop.

### Ren'Py Mod (`connectors/renpy/audiocpp\_tts.rpy`)

A single-file drop-in mod that adds TTS to Ren'Py 7 and 8 games without touching the game's scripts.

* **Install:** literally just drop `audiocpp\_tts.rpy` into the game's `game/` folder and start the game.
* Prefetches upcoming lines in the background so clicking through dialogue feels snappy, lets you assign different voices to different characters (saved automatically), and works with Ren'Py's built-in Auto-Forward mode.
* **In-game controls:**

  * **`TTS`** button (top-right) or **`F8`** — settings menu
  * **`Regen`** button or **`F10`** — re-roll the current line with a new seed
  * **`Shift+T`** — toggle TTS on/off
  * **`F9`** — stop current line

