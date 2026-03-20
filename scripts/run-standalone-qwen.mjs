#!/usr/bin/env node
/**
 * Dev helper: mlx_audio.server + TtsProxy on default ports (19281 / 19280).
 * Uses ~/.openclaw/mlx-audio managed runtime.
 *
 * Default model: Chatterbox Turbo (expressive tags in plain text), e.g.
 *   [chuckle] [laugh] [sigh] [gasp] [cough] [groan] [sniff] [shush] [clear throat]
 * Override: MLX_MODEL=mlx-community/Qwen3-TTS-12Hz-0.6B-Base-bf16 for Qwen clone-only.
 *
 * Lighter VRAM: MLX_MODEL=mlx-community/chatterbox-turbo-mlx-q4
 * 8-bit Turbo (smaller RAM, same tag syntax): MLX_MODEL=mlx-community/Chatterbox-Turbo-TTS-8bit
 *
 * Generation tuning (optional): MLX_TEMPERATURE, MLX_TOP_P, MLX_TOP_K, MLX_SPEED,
 * MLX_REPETITION_PENALTY — numbers only, unset = defaults from openclaw plugin schema.
 *
 * Qwen3 CustomVoice (e.g. …1.7B-CustomVoice-8bit): use MLX_REF_AUDIO= (empty) — no clip clone.
 * Set MLX_INSTRUCT for style. Pass JSON field `voice` on each request; speakers include
 * serena, vivian, uncle_fu, ryan, aiden, ono_anna, sohee, eric, dylan (lowercase).
 *
 * Qwen3 VoiceDesign (e.g. …VoiceDesign-4bit): mlx-audio does NOT use ref_audio — only MLX_INSTRUCT
 * (natural-language voice description). Any reference path is ignored with a warning.
 */
import { execSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.resolve(__dirname, "..");
/** Repo root (parent of `openclaw-mlx-audio/`). */
const PROJECT_ROOT = path.resolve(PROJECT, "..");

/** Legacy dual-port: `port` = mlx_audio.server, `proxyPort` = public OpenAI-compatible URL. */
const SERVER_PORT = Number(process.env.MLX_SERVER_PORT ?? 19281);
const PUBLIC_PORT = Number(process.env.MLX_PUBLIC_PORT ?? 19280);
/**
 * Reference audio: `MLX_REF_AUDIO`, else `~/Desktop/new_ref.wav` if it exists,
 * else `her_prompt.wav` next to the plugin folder.
 * Optional transcript: `MLX_REF_TEXT` or `<basename>.txt` beside the wav.
 */
const MODEL =
  process.env.MLX_MODEL ?? "mlx-community/chatterbox-turbo-fp16";

const isVoiceDesign = /voicedesign/i.test(MODEL);

function defaultRefAudioPath() {
  const desktopRef = path.join(process.env.HOME ?? "", "Desktop", "new_ref.wav");
  const projectRef = path.join(PROJECT_ROOT, "her_prompt.wav");
  if (fs.existsSync(desktopRef)) return desktopRef;
  return projectRef;
}

const REF_AUDIO =
  process.env.MLX_REF_AUDIO !== undefined
    ? process.env.MLX_REF_AUDIO
    : defaultRefAudioPath();

let useRefAudio = REF_AUDIO.trim().length > 0;

let refText = process.env.MLX_REF_TEXT;
if (refText === undefined) {
  const base = path.basename(REF_AUDIO, path.extname(REF_AUDIO));
  const txtPath = path.join(path.dirname(REF_AUDIO), `${base}.txt`);
  if (fs.existsSync(txtPath)) {
    refText = fs.readFileSync(txtPath, "utf8").trim();
  }
}

const dataDir = path.join(process.env.HOME ?? "/tmp", ".openclaw", "mlx-audio");
const logDir = path.join(dataDir, "logs");
fs.mkdirSync(logDir, { recursive: true });

const logger = {
  info: (m) => console.log(m),
  error: (m) => console.error(m),
  warn: (m) => console.warn(m),
};

if (isVoiceDesign && useRefAudio) {
  logger.warn(
    `[mlx-audio] VoiceDesign ignores ref_audio; voice is defined only by instruct. Ignoring: ${REF_AUDIO}`,
  );
  useRefAudio = false;
}

let serverProc = null;

/** Free default TTS ports so this runner can bind (stops e.g. openclaw-gateway + stale mlx_audio). */
const FREE_PORTS = process.env.MLX_FREE_PORTS !== "0";

async function ensurePortsFree(ports) {
  if (process.platform !== "darwin" || !FREE_PORTS) return;
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    for (const port of ports) {
      try {
        const out = execSync(`/usr/sbin/lsof -t -nP -iTCP:${port} -sTCP:LISTEN 2>/dev/null`, {
          encoding: "utf8",
        }).trim();
        for (const line of out.split(/\n/)) {
          const pid = Number(line);
          if (pid > 0 && pid !== process.pid) {
            try {
              process.kill(pid, signal);
            } catch {
              /* ignore */
            }
          }
        }
      } catch {
        /* lsof: no listeners */
      }
    }
    await new Promise((r) => setTimeout(r, signal === "SIGTERM" ? 1200 : 400));
  }
}

async function waitModelsOk(port, deadlineMs) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/v1/models`);
      if (res.ok) return;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error(`Upstream /v1/models did not become healthy within ${deadlineMs}ms`);
}

function shutdown() {
  if (serverProc && !serverProc.killed) {
    try {
      serverProc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
}

process.on("SIGINT", () => {
  shutdown();
  process.exit(0);
});
process.on("SIGTERM", () => {
  shutdown();
  process.exit(0);
});

const venvMod = await import(path.join(PROJECT, "dist/src/venv-manager.js"));
const proxyMod = await import(path.join(PROJECT, "dist/src/proxy.js"));
const configMod = await import(path.join(PROJECT, "dist/src/config.js"));

if (useRefAudio && !fs.existsSync(REF_AUDIO)) {
  logger.error(`Reference audio not found: ${REF_AUDIO}`);
  process.exit(1);
}

const venv = new venvMod.VenvManager(dataDir, logger);
const runtime = await venv.ensure();
logger.info(`Python runtime: ${runtime.pythonBin}`);

await ensurePortsFree([PUBLIC_PORT, SERVER_PORT]);
logger.info(`Freed listeners on ${PUBLIC_PORT} and ${SERVER_PORT} (set MLX_FREE_PORTS=0 to skip).`);

const serverArgs = [
  "-m",
  "mlx_audio.server",
  "--port",
  String(SERVER_PORT),
  "--workers",
  "1",
  "--log-dir",
  logDir,
];
const args = [...runtime.launchArgsPrefix, ...serverArgs];
logger.info(`Starting: ${runtime.uvBin} ${args.join(" ")}`);

serverProc = spawn(runtime.uvBin, args, {
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env },
  cwd: dataDir,
});
serverProc.stdout?.on("data", (d) => process.stdout.write(`[server] ${d}`));
serverProc.stderr?.on("data", (d) => process.stderr.write(`[server] ${d}`));
serverProc.on("exit", (code, sig) => {
  logger.warn(`mlx_audio.server exited code=${code} signal=${sig}`);
});

const warmupMs = Number(process.env.MLX_STARTUP_TIMEOUT_MS ?? 900_000);
logger.info(
  `Waiting for upstream health (up to ${Math.round(warmupMs / 1000)}s, first run may download model weights)...`,
);
await waitModelsOk(SERVER_PORT, warmupMs);
logger.info("Upstream healthy.");

/** Optional numeric tuning via env (omit to use plugin defaults). */
function envNumber(name) {
  const v = process.env[name];
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

const pluginCfg = {
  model: MODEL,
  port: SERVER_PORT,
  proxyPort: PUBLIC_PORT,
  workers: 1,
};
const t = envNumber("MLX_TEMPERATURE");
if (t !== undefined) pluginCfg.temperature = t;
const tp = envNumber("MLX_TOP_P");
if (tp !== undefined) pluginCfg.topP = tp;
const tk = envNumber("MLX_TOP_K");
if (tk !== undefined) pluginCfg.topK = Math.round(tk);
const sp = envNumber("MLX_SPEED");
if (sp !== undefined) pluginCfg.speed = sp;
const rp = envNumber("MLX_REPETITION_PENALTY");
if (rp !== undefined) pluginCfg.repetitionPenalty = rp;
const mlxInstruct = process.env.MLX_INSTRUCT;
if (mlxInstruct !== undefined && mlxInstruct !== "") pluginCfg.instruct = mlxInstruct;
if (isVoiceDesign && !pluginCfg.instruct) {
  pluginCfg.instruct =
    "Microsoft Server Speech Text to Speech Voice (en-US, Eva). Clear, warm female AI assistant, American English.";
  logger.info("VoiceDesign: MLX_INSTRUCT unset, using default Eva-style instruct.");
}
if (useRefAudio) pluginCfg.refAudio = REF_AUDIO;
if (refText) pluginCfg.refText = refText;
const cfg = configMod.resolveConfig(pluginCfg);
logger.info(`Model: ${MODEL}`);
if (pluginCfg.instruct) {
  const ins = pluginCfg.instruct;
  logger.info(`Instruct: ${ins.slice(0, 120)}${ins.length > 120 ? "…" : ""}`);
}
logger.info(
  useRefAudio
    ? `Reference audio: ${REF_AUDIO}${refText ? ` (refText: ${refText.slice(0, 60)}${refText.length > 60 ? "…" : ""})` : " (no refText — optional; Qwen clones benefit from a transcript)"}`
    : isVoiceDesign
      ? "VoiceDesign: no ref_audio sent (use instruct for voice; Qwen3 Base + ref if you need cloning)."
      : "No reference audio (MLX_REF_AUDIO= empty): built-in voice",
);

const proxy = new proxyMod.TtsProxy(cfg, logger);
await proxy.start();
logger.info(`Proxy listening on http://127.0.0.1:${PUBLIC_PORT}`);
