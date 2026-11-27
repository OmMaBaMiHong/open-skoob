import { join } from "node:path";
import { createRequire } from "node:module";
import { provisionLocalVoiceModel } from "./local-voice-model.js";
import { ApiError } from "./errors.js";

export const LOCAL_VOICE_SERVICE = "local-kokoro";
export const LOCAL_VOICE_PROTOCOL = "kokoro-onnx";
export const LOCAL_VOICE_MODEL = "kokoro-int8-zh-v1.1";
export const LOCAL_VOICES = [{ id: "zf_001", label: "清亮女声", sid: 3 }, { id: "zf_002", label: "普通话女声", sid: 4 },
  { id: "zm_010", label: "普通话男声", sid: 59 }] as const;
const archiveName = "kokoro-int8-multi-lang-v1_1";
const archiveUrl = `https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/${archiveName}.tar.bz2`;
const archiveHash = "259c9c8bc906d6078e4e0570421885dabb68b539c2f970fcbb890a58eeaf3e9c";

export function localVoiceAvailable() {
  return process.env.SKOOB_RUNTIME === "local" || Boolean(process.env.SKOOB_KOKORO_MODEL_DIR);
}

interface OfflineTts {
  generateAsync(input: { text: string; sid: number; speed: number; onProgress?: () => boolean }): Promise<{ samples: Float32Array; sampleRate: number }>;
}
let engine: Promise<OfflineTts> | undefined;
async function createEngine() {
  const { OfflineTts } = createRequire(import.meta.url)("sherpa-onnx-node") as {
    OfflineTts: { createAsync(config: unknown): Promise<OfflineTts> };
  };
  const dir = process.env.SKOOB_KOKORO_MODEL_DIR ?? await provisionLocalVoiceModel({ name: archiveName, url: archiveUrl, sha256: archiveHash });
  const file = (name: string) => join(dir, name);
  return OfflineTts.createAsync({
    model: { kokoro: {
      model: file("model.int8.onnx"), voices: file("voices.bin"), tokens: file("tokens.txt"),
      lexicon: [file("lexicon-us-en.txt"), file("lexicon-zh.txt")].join(","),
    }, numThreads: 2, provider: "cpu" },
    ruleFsts: [file("date-zh.fst"), file("number-zh.fst"), file("phone-zh.fst")].join(","),
    maxNumSentences: 1,
  });
}

function wav(samples: Float32Array, sampleRate: number) {
  const byteLength = samples.length * 2;
  const bytes = Buffer.allocUnsafe(44 + byteLength);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(36 + byteLength, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24); bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write("data", 36); bytes.writeUInt32LE(byteLength, 40);
  for (let i = 0; i < samples.length; i++) bytes.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i]!)) * 32767), 44 + i * 2);
  return bytes;
}

export async function speakLocalVoice(voiceId: string, text: string, signal?: AbortSignal) {
  if (!localVoiceAvailable()) throw new ApiError(409, "LOCAL_VOICE_UNAVAILABLE", "此音色在本地客户端合成。");
  const voice = LOCAL_VOICES.find(item => item.id === voiceId);
  if (!voice) throw new ApiError(400, "LOCAL_VOICE_UNKNOWN", "未找到该本机音色。");
  engine ??= createEngine().catch(error => { engine = undefined; throw error; });
  try {
    const tts = await engine;
    signal?.throwIfAborted();
    const result = await tts.generateAsync({ text, sid: voice.sid, speed: 1, onProgress: () => !signal?.aborted });
    signal?.throwIfAborted();
    if (!result.samples.length || !result.sampleRate) throw new Error("本机合成没有返回音频");
    return wav(result.samples, result.sampleRate);
  } catch (error) {
    signal?.throwIfAborted();
    throw new ApiError(503, "LOCAL_VOICE_FAILED", error instanceof Error ? error.message : "本机音色暂不可用。");
  }
}
