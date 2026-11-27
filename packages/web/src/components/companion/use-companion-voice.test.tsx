import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CompanionVoiceTransport } from "./companion-voice-transport";
import { useCompanionVoice } from "./use-companion-voice";

const fixtures = vi.hoisted(() => ({
  model: vi.fn(), setText: vi.fn(), send: vi.fn(), submit: vi.fn(),
  snapshot: vi.fn(), state: null as unknown,
}));
vi.mock("../../lib/api", () => ({ fetchRequestModel: fixtures.model }));
vi.mock("../../lib/general-agent-api", () => ({ sendGeneralMessage: fixtures.submit }));
vi.mock("../../hooks/use-general-agent", () => ({
  useGeneralAgent: () => ({ state: fixtures.state, connection: "connected" }),
}));
vi.mock("../../hooks/use-general-draft", () => {
  const draft = { getSnapshot: fixtures.snapshot, setText: fixtures.setText, send: fixtures.send };
  return { useGeneralDraft: (_: unknown, transport: { submit: (value: unknown) => Promise<unknown> }) => {
    fixtures.send.mockImplementation(async value => {
      const turn = fixtures.send.mock.calls.length;
      await transport.submit(value);
      return { runId: `run-${turn}`, sessionId: "session" };
    });
    return { draft, state: { sessionId: "session" } };
  } };
});
vi.mock("../../lib/production-voice-templates-api", () => ({ playProductionVoice: vi.fn() }));
vi.mock("../../lib/model-choice", () => ({ readThinkingChoice: () => false }));

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.resetAllMocks();
  fixtures.state = null;
  fixtures.model.mockResolvedValue({ service: "configured", id: "model" });
  fixtures.submit.mockResolvedValue({ messageId: "user-message" });
  fixtures.snapshot.mockReturnValue({ text: "", pending: null });
  host = document.createElement("section");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

function TestPet({ transport, tick }: { transport: CompanionVoiceTransport; tick: number }) {
  const voice = useCompanionVoice(transport, "bot-A");
  return <section data-tick={tick}>
    <button onClick={voice.activate}>桌宠</button>
    <button onClick={voice.end}>结束</button>
    <output>{voice.phase}</output>
  </section>;
}

function setup() {
  const heard: ((text: string) => void)[] = [];
  const signals: AbortSignal[] = [];
  const transport = {
    listen: vi.fn((signal: AbortSignal, onListening: () => void) => {
      signals.push(signal);
      onListening();
      return new Promise<string>(resolve => { heard.push(resolve); });
    }),
    speak: vi.fn(async (_text: string, _signal: AbortSignal) => {}),
  };
  const render = (tick = 0) => act(async () => root.render(<TestPet transport={transport} tick={tick} />));
  const click = (index = 0) => act(async () => host.querySelectorAll("button")[index]!.click());
  return { transport, signals, heard, render, click };
}
const phase = () => host.querySelector("output")?.textContent;

function assistantReply(status: string, text: string) {
  return { sessionId: "session", runs: { "run-1": { status } }, messages: [
    { role: "user", messageId: "user-message", order: 1 },
    { role: "assistant", runId: "run-1", messageId: "reply", order: 2, parts: [{ type: "text", text }] },
  ] };
}

it("starts at the avatar, sends each utterance to the same Bot and resumes after streamed playback", async () => {
  const { transport, signals, heard, render, click } = setup();
  await render();
  await click();
  expect(phase()).toBe("listening");
  await act(async () => heard[0]!("在吗？"));
  expect(fixtures.setText).toHaveBeenCalledWith("在吗？");
  expect(fixtures.send.mock.lastCall?.[0]).toMatchObject({ capabilityRefs: [{ kind: "soul-bot", id: "bot-A" }] });
  fixtures.state = assistantReply("running", "我在。提");
  await render(1);
  expect(transport.speak.mock.calls.map(([text]) => text)).toEqual(["我在。"]);
  fixtures.state = assistantReply("succeeded", "我在。提问吧！");
  await render(2);
  expect(transport.speak.mock.calls.map(([text]) => text)).toEqual(["我在。", "提问吧！"]);
  expect(transport.listen).toHaveBeenCalledTimes(2);
  expect(phase()).toBe("listening");
  await act(async () => heard[1]!("第二句话"));
  expect(fixtures.setText).toHaveBeenLastCalledWith("第二句话");
  expect(fixtures.send).toHaveBeenCalledTimes(2);
  await click(1);
  expect(phase()).toBe("idle");
  expect(signals).toHaveLength(2);
});

it("ignores a late transcript after the user closes the microphone", async () => {
  const { signals, heard, render, click } = setup();
  await render();
  await click();
  await click(1);
  expect(signals[0]?.aborted).toBe(true);
  await act(async () => heard[0]!("结束以后返回的转录"));
  expect(fixtures.send).not.toHaveBeenCalled();
  expect(phase()).toBe("idle");
});

it("keeps listening when room noise is transcribed as punctuation", async () => {
  const { transport, heard, render, click } = setup();
  await render();
  await click();
  await act(async () => heard[0]!("…"));
  expect(fixtures.send).not.toHaveBeenCalled();
  expect(transport.listen).toHaveBeenCalledTimes(2);
  expect(phase()).toBe("listening");
  await act(async () => heard[1]!("你好。"));
  expect(fixtures.setText).toHaveBeenCalledWith("你好。");
  expect(fixtures.send).toHaveBeenCalledOnce();
});

it("lets the avatar interrupt playback and reopen the microphone", async () => {
  const { transport, heard, render, click } = setup();
  transport.speak.mockImplementation((_text, signal) => new Promise(resolve => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  }));
  await render();
  await click();
  await act(async () => heard[0]!("问个问题"));
  fixtures.state = assistantReply("running", "这是正在播报的第一句。");
  await render(1);
  expect(phase()).toBe("speaking");
  const output = transport.speak.mock.lastCall![1];
  await click();
  expect(output.aborted).toBe(true);
  expect(phase()).toBe("listening");
  expect(fixtures.send).toHaveBeenCalledTimes(1);
});
