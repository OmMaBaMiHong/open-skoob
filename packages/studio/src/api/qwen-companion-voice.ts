import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "./errors.js";

export const QWEN_VOICE_SERVICE = "local-qwen";
export const QWEN_VOICE_PROTOCOL = "mlx-qwen3-tts";
export const QWEN_VOICE_MODEL = "qwen3-tts-0.6b-customvoice-4bit";
export const QWEN_VOICE_IDS = ["Vivian", "Serena", "Uncle_Fu"] as const;

export function qwenVoiceAvailable() {
  return process.platform === "darwin" && process.arch === "arm64"
    && Boolean(process.env.SKOOB_QWEN_VOICE_PYTHON && process.env.SKOOB_QWEN_VOICE_MODEL_DIR);
}

// The installed model is read offline. Dialogue is supplied through stdin.
const render = `
import json
import sys
import numpy as np
import soundfile
from mlx_audio.tts.utils import load_model

request = json.load(sys.stdin)
model = load_model(sys.argv[1])
pieces = list(model.generate_custom_voice(
    request["text"], request["voice"], language="Chinese", stream=True, streaming_interval=0.5
))
if not pieces:
    raise RuntimeError("Qwen3-TTS returned no audio")
soundfile.write(sys.argv[2], np.concatenate([np.asarray(piece.audio) for piece in pieces]), model.sample_rate, subtype="PCM_16")
`;

export async function speakQwenVoice(voiceId: string, text: string, signal?: AbortSignal) {
  if (!qwenVoiceAvailable()) throw new ApiError(409, "QWEN_VOICE_UNAVAILABLE", "这款音色需要已安装 Qwen3-TTS 的 Apple 芯片 Mac。");
  const dir = await mkdtemp(join(tmpdir(), "skoob-qwen-voice-"));
  const output = join(dir, "speech.wav");
  try {
    await new Promise<void>((resolve, reject) => {
      const child = execFile(process.env.SKOOB_QWEN_VOICE_PYTHON!,
        ["-c", render, process.env.SKOOB_QWEN_VOICE_MODEL_DIR!, output],
        { signal, env: { ...process.env, HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1" } },
        error => error ? reject(error) : resolve());
      child.stdin?.on("error", reject);
      child.stdin?.end(JSON.stringify({ voice: voiceId, text }));
    });
    return await readFile(output);
  } catch (error) {
    signal?.throwIfAborted();
    console.warn("[Qwen3-TTS]", error instanceof Error ? error.message : error);
    throw new ApiError(503, "QWEN_VOICE_FAILED", "本机 Qwen3-TTS 暂时无法合成。");
  } finally { await rm(dir, { recursive: true, force: true }); }
}
