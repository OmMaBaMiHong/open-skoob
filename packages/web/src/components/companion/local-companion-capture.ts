import { fetchJson } from "../../lib/api";
import { apiUrl } from "../../lib/api-origin";

const transcription = "/soul/companion/transcriptions";

export function canCaptureLocally() {
  const loopback = (host: string) => ["localhost", "127.0.0.1", "[::1]"].includes(host);
  const api = new URL(apiUrl(`/api/v1${transcription}`), window.location.href);
  return loopback(window.location.hostname) && loopback(api.hostname) && Boolean(
    window.AudioContext && window.AudioWorkletNode && navigator.mediaDevices?.getUserMedia,
  );
}

async function record(signal: AbortSignal, onListening: () => void) {
  signal.throwIfAborted();
  const context = new AudioContext({ sampleRate: 16_000 });
  let stream: MediaStream | undefined;
  try {
    await context.resume();
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, autoGainControl: true, noiseSuppression: true },
    });
    signal.throwIfAborted();
    await context.audioWorklet.addModule("/audio/companion-capture.js");
    signal.throwIfAborted();
    const source = context.createMediaStreamSource(stream);
    const capture = new AudioWorkletNode(context, "companion-capture", { channelCount: 1 });
    return await new Promise<ArrayBuffer>((resolve, reject) => {
      const track = stream?.getAudioTracks()[0];
      const cleanup = () => {
        signal.removeEventListener("abort", abort);
        track?.removeEventListener("ended", ended);
        capture.port.onmessage = capture.onprocessorerror = null;
        capture.port.close();
        capture.disconnect();
        source.disconnect();
      };
      const abort = () => { cleanup(); reject(signal.reason); };
      const ended = () => { cleanup(); reject(new Error("麦克风已断开")); };
      capture.port.onmessage = (event: MessageEvent<ArrayBuffer>) => { cleanup(); resolve(event.data); };
      capture.onprocessorerror = () => { cleanup(); reject(new Error("麦克风音频处理失败")); };
      signal.addEventListener("abort", abort, { once: true });
      track?.addEventListener("ended", ended, { once: true });
      source.connect(capture).connect(context.destination);
      onListening();
    });
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === "NotAllowedError") throw new Error("请允许使用麦克风");
    throw cause;
  } finally {
    stream?.getTracks().forEach(track => track.stop());
    void context.close().catch(() => {});
  }
}

export async function listenWithLocalCapture(signal: AbortSignal, onListening: () => void, onTranscribing?: () => void) {
  const audio = await record(signal, onListening);
  signal.throwIfAborted();
  onTranscribing?.();
  const { text } = await fetchJson<{ text: string }>(transcription, {
    method: "POST", body: audio, headers: { "Content-Type": "application/octet-stream" }, signal,
  });
  return text;
}
