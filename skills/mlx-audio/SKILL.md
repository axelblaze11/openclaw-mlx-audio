---
name: mlx-audio
description: "Local TTS on Apple Silicon via mlx-audio. Use when the user asks to generate speech, read text aloud, or manage local TTS settings. Requires the mlx-audio OpenClaw plugin to be installed and enabled."
---

# MLX Audio - Local TTS

Generate speech locally on Apple Silicon using mlx-audio. No API key, no cloud dependency.

## Tool: mlx_audio_tts

### Generate Speech

```json
{
  "action": "generate",
  "text": "Text to synthesize",
  "outputPath": "/optional/path/to/output.mp3",
  "instruct": "Optional per-utterance voice-design line (Qwen3 VoiceDesign)",
  "refInstruct": "Same as instruct; if both are set, refInstruct wins (matches ref_instruct in HTTP API)"
}
```

Returns path to generated audio file. `outputPath` is restricted to `/tmp` or `~/.openclaw/mlx-audio/outputs`, and symbolic-link path segments are rejected.

### Check Status

```json
{
  "action": "status"
}
```

Returns server status, loaded model, server `startedAt` timestamp, and config (including default `instruct` / `refInstruct` when set).
Also includes startup phase and approximate model cache download progress when warming up.

## OpenClaw TTS / OpenAI-compatible `POST /v1/audio/speech`

When the gateway uses this plugin as `OPENAI_TTS_BASE_URL`, each request can carry a **per-sentence** voice design string:

| Body field | Purpose |
|------------|---------|
| `ref_instruct` | Preferred alias for per-request instruct (wins over `instruct` if both are set) |
| `refInstruct` | Same as `ref_instruct` (camelCase; stripped before upstream) |
| `instruct` | Per-request instruct when `ref_instruct` / `refInstruct` are empty |

Plugin defaults (`instruct` / `refInstruct` in config) apply only when the client omits all of the above.

**Qwen3 VoiceDesign** (default model `mlx-community/Qwen3-TTS-12Hz-1.7B-VoiceDesign-4bit`) is **instruct-only**: `ref_audio` / `ref_text` from config or client body are **not** forwarded to mlx-audio, so reference clips are not loaded by mistake. For real reference-audio cloning, set `model` to a **Qwen3 Base** (or other clone-capable) checkpoint and configure `refAudio` / `refText`.

## Streaming

Successful `POST /v1/audio/speech` responses are **forwarded as they arrive** from mlx-audio (chunked transfer). The proxy does not buffer the full MP3 before sending; the first audio bytes flush after the first upstream chunk. Errors still use small JSON bodies.

## Commands

| Command | Description |
|---|---|
| `/mlx-tts status` | Server status, startup phase, and approximate model cache progress |
| `/mlx-tts test <text>` | Run a test generation, returns text with file path and size |
| `/mlx-tts reload` | Reload plugin config without restarting the OpenClaw gateway |

## Models

| Model | Languages | Description |
|---|---|---|
| Qwen3 VoiceDesign 4bit (default) | ZH, EN, JA, KO, and more | Instruct-driven voices; no reference-audio clone path |
| Kokoro-82M | EN, JA, ZH, FR, ES, IT, PT, HI | Lightweight, multilingual, 54 preset voices |
| Qwen3-TTS-0.6B-Base | ZH, EN, JA, KO, and more | Higher Chinese quality; supports short reference audio + transcript for cloning |
| Qwen3-TTS-1.7B-VoiceDesign (bf16) | ZH, EN, JA, KO, and more | Full-precision voice design; heavier than 4bit |
| Chatterbox | 16 languages | Wide language coverage; expressive tags in plain text for Turbo variants |

## Notes

- Audio is generated locally. No data leaves the machine.
- Proxy starts first. The server warms up in the background when `autoStart` is enabled, otherwise it starts on first generation request or `GET /v1/models`.
- Startup readiness requires `/v1/models` to pass health check within about 10 seconds. If not ready, the request returns unavailable and startup is retried on the next request.
- Startup status tracks phase and approximate model cache progress (text bar + percentage). The same status appears in startup timeout error details returned to OpenClaw.
- `pythonEnvMode: managed` (default) bootstraps `uv`, syncs `~/.openclaw/mlx-audio/runtime/` from bundled `pyproject.toml` and `uv.lock`, and launches with `uv run --project ...`.
- `pythonEnvMode: external` uses `pythonExecutable` directly after validating Python 3.11-3.13 and required modules.
- Single-port mode is the default: `port` is the public OpenAI-compatible endpoint, and the server uses an internal derived port.
- `proxyPort` is a legacy compatibility field. When set, the plugin uses legacy dual-port semantics.
- First generation may be slower due to model warmup.
- The server runs as a background subprocess and auto-restarts on crash.
- Proxy injects `model`, `lang_code`, `speed`, `temperature`, `top_p`, `top_k`, `repetition_penalty`, and forces `response_format=mp3` for speech requests.
- `langCode` is Kokoro-specific. Qwen3-TTS auto-detects from text. Other models ignore this field.
- `/v1/audio/speech` request bodies larger than 1 MB are rejected with HTTP 413.
- Proxy requests are canceled upstream when the downstream client disconnects before completion.
- Generated audio is streamed to disk, and payloads larger than 64 MB are rejected to avoid memory spikes.
- Output path safety checks use async filesystem operations and still reject symbolic-link path segments.
- Config is set in `openclaw.json` under `plugins.entries.openclaw-mlx-audio.config`. Changes are auto-applied by background refresh while service is running (about every 2 seconds), and `/mlx-tts reload` or tool action `reload` can force immediate apply.
