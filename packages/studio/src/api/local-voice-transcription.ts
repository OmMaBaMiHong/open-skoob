import { createRequire } from "node:module";
import { join } from "node:path";
import { GeneralAgentError } from "@skoob/core/db";
import { provisionLocalVoiceModel } from "./local-voice-model.js";

const name = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17";
const model = {
  name,
  url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${name}.tar.bz2`,
  sha256: "7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e",
};

interface RecognitionStream {
  acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void;
}
interface Recognizer {
  createStream(): RecognitionStream;
  decodeAsync(stream: RecognitionStream): Promise<{ text: string }>;
}

let recognizer: Promise<Recognizer> | undefined;
async function loadRecognizer() {
  const { OfflineRecognizer } = createRequire(import.meta.url)("sherpa-onnx-node") as {
    OfflineRecognizer: { createAsync(config: unknown): Promise<Recognizer> };
  };
  const directory = await provisionLocalVoiceModel(model);
  return OfflineRecognizer.createAsync({
    featConfig: { sampleRate: 16_000, featureDim: 80 },
    modelConfig: {
      senseVoice: { model: join(directory, "model.int8.onnx"), language: "auto", useInverseTextNormalization: 1 },
      tokens: join(directory, "tokens.txt"), numThreads: 2, provider: "cpu",
    },
  });
}

export async function transcribeLocalVoice(audio: ArrayBuffer, signal: AbortSignal) {
  if (!audio.byteLength || audio.byteLength % 2) {
    throw new GeneralAgentError("VOICE_INVALID_AUDIO", "未收到有效的语音音频", 400);
  }
  try {
    recognizer ??= loadRecognizer().catch(error => { recognizer = undefined; throw error; });
    const engine = await recognizer;
    signal.throwIfAborted();
    const pcm = new DataView(audio);
    const samples = new Float32Array(audio.byteLength / 2);
    for (let index = 0; index < samples.length; index++) samples[index] = pcm.getInt16(index * 2, true) / 32_768;
    const stream = engine.createStream();
    stream.acceptWaveform({ samples, sampleRate: 16_000 });
    const { text } = await engine.decodeAsync(stream);
    signal.throwIfAborted();
    return text.trim();
  } catch (cause) {
    signal.throwIfAborted();
    throw new GeneralAgentError("VOICE_TRANSCRIPTION_FAILED", cause instanceof Error ? cause.message : "本机语音识别失败", 503);
  }
}
