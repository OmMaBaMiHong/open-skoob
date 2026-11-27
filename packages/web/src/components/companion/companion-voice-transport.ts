import { canCaptureLocally, listenWithLocalCapture } from "./local-companion-capture";

type NativeVoice = (action: "continuous" | "listen-start" | "listen-result" | "listen-cancel" | "speak" | "stop",
  id: string, value: string) => Promise<string>;

export interface CompanionVoiceTransport {
  listen(signal: AbortSignal, onListening: () => void, onTranscribing?: () => void): Promise<string>;
  speak(text: string, signal: AbortSignal): Promise<void>;
}

function nativeVoice(invoke: NativeVoice): CompanionVoiceTransport {
  return {
    async listen(signal, onListening) {
      const id = crypto.randomUUID();
      const cancel = () => { void invoke("listen-cancel", id, "").catch(() => {}); };
      signal.throwIfAborted();
      signal.addEventListener("abort", cancel, { once: true });
      try {
        if (await invoke("continuous", "", "") !== "true") throw new Error("此 Mac 暂不支持本机语音对话");
        signal.throwIfAborted();
        await invoke("listen-start", id, "");
        signal.throwIfAborted();
        onListening();
        return await invoke("listen-result", id, "");
      } finally {
        signal.removeEventListener("abort", cancel);
        if (signal.aborted) cancel();
      }
    },
    async speak(text, signal) {
      const id = crypto.randomUUID();
      const stop = () => { void invoke("stop", id, "").catch(() => {}); };
      signal.throwIfAborted();
      signal.addEventListener("abort", stop, { once: true });
      try { await invoke("speak", id, text); }
      finally { signal.removeEventListener("abort", stop); }
    },
  };
}

type LocalSpeechOptions = { langs: string[]; processLocally: boolean };
interface BrowserRecognition {
  lang: string;
  processLocally: boolean;
  continuous: boolean;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onresult: ((event: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  start(): void;
  abort(): void;
}
interface BrowserRecognizer {
  new(): BrowserRecognition;
  available?(options: LocalSpeechOptions): Promise<"unavailable" | "downloadable" | "downloading" | "available">;
  install?(options: LocalSpeechOptions): Promise<boolean>;
}

function browserRecognition(Recognition: BrowserRecognizer): CompanionVoiceTransport["listen"] {
  const options = { langs: ["zh-CN"], processLocally: true };
  let prepared = false;
  return async (signal, onListening) => {
    if (!prepared) {
      const status = await Recognition.available?.(options);
      signal.throwIfAborted();
      if (status !== "available" && !((status === "downloadable" || status === "downloading") && await Recognition.install?.(options))) {
        throw new Error("此浏览器尚无普通话本机识别，请使用 macOS 客户端");
      }
      prepared = true;
    }
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const recognizer = new Recognition();
      recognizer.lang = options.langs[0];
      recognizer.processLocally = true;
      recognizer.continuous = false;
      let text = "";
      const dispose = () => {
        signal.removeEventListener("abort", abort);
        recognizer.onstart = recognizer.onend = recognizer.onresult = recognizer.onerror = null;
      };
      const abort = () => { dispose(); recognizer.abort(); reject(signal.reason); };
      recognizer.onstart = onListening;
      recognizer.onresult = event => {
        text = Array.from(event.results).filter(result => result.isFinal).map(result => result[0].transcript).join("");
      };
      recognizer.onend = () => { dispose(); resolve(text); };
      recognizer.onerror = ({ error }) => {
        if (error === "no-speech") return;
        dispose();
        reject(new Error(error === "not-allowed" ? "请允许使用麦克风" : `语音识别失败（${error}）`));
      };
      signal.addEventListener("abort", abort, { once: true });
      try { recognizer.start(); }
      catch (cause) { dispose(); reject(cause); }
    });
  };
}

function speakWithBrowser(text: string, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const synth = window.speechSynthesis;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "zh-CN";
    const localVoice = synth.getVoices().find(voice => voice.localService && /^zh[-_]CN$/i.test(voice.lang));
    if (localVoice) utterance.voice = localVoice;
    const finish = (error?: unknown) => {
      signal.removeEventListener("abort", abort);
      utterance.onend = utterance.onerror = null;
      if (error) reject(error);
      else resolve();
    };
    const abort = () => { finish(signal.reason); synth.cancel(); };
    signal.addEventListener("abort", abort, { once: true });
    utterance.onend = () => finish();
    utterance.onerror = event => finish(new Error(`朗读失败（${event.error}）`));
    synth.speak(utterance);
  });
}

export function getCompanionVoiceTransport(): CompanionVoiceTransport | undefined {
  if (typeof window === "undefined") return;
  const host = window as Window & {
    __skoobCompanionVoice?: NativeVoice;
    SpeechRecognition?: BrowserRecognizer;
    webkitSpeechRecognition?: BrowserRecognizer;
  };
  if (host.__skoobCompanionVoice) return nativeVoice(host.__skoobCompanionVoice);
  if (!host.speechSynthesis) return;
  if (canCaptureLocally()) return { listen: listenWithLocalCapture, speak: speakWithBrowser };
  const Recognition = host.SpeechRecognition ?? host.webkitSpeechRecognition;
  if (Recognition?.available) return { listen: browserRecognition(Recognition), speak: speakWithBrowser };
}
