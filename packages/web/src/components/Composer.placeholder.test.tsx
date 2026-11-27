// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Composer } from "./Composer";
import { EMPTY_SUMMON } from "../types/composer";

const examples = ["第一条建议", "第二条建议"];
let root: Root, host: HTMLDivElement;
let preference: EventTarget & { matches: boolean };
const input = () => host.querySelector("textarea")!;
const render = async (value = "") => act(async () => root.render(<Composer
  value={value} onChange={vi.fn()} onSend={vi.fn()} placeholder="写下你的故事"
  placeholderExamples={examples} summoned={EMPTY_SUMMON} onSummonedChange={vi.fn()}
  skills={[]} agents={[]} genres={[]} templates={[]} files={[]} onFilesChange={vi.fn()} />));
const tick = async (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  preference = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", vi.fn().mockReturnValue(preference));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals();
});

it("erases the idle example, types the next one and continues cycling", async () => {
  await render(); expect(input().placeholder).toBe("第一条建议");
  await tick(1900); expect(input().placeholder).toBe("第一条建");
  await tick(104); expect(input().placeholder).toBe("");
  await tick(322); expect(input().placeholder).toBe("第二条建议");
  await tick(2004); expect(input().placeholder).toBe("");
  await tick(322); expect(input().placeholder).toBe("第一条建议");
});

it("pauses on focus and while a draft exists, then restarts only after the empty input loses focus", async () => {
  await render(); await tick(1900);
  await act(async () => input().focus());
  await tick(10_000); expect(input().placeholder).toBe("写下你的故事");
  await render("我的故事草稿"); await act(async () => input().blur());
  await tick(10_000); expect(input().value).toBe("我的故事草稿");
  expect(input().placeholder).toBe("写下你的故事");
  await render(); expect(input().placeholder).toBe("第一条建议");
  await tick(1900); expect(input().placeholder).toBe("第一条建");
});

it("uses a static example with reduced motion and follows preference changes", async () => {
  preference.matches = true;
  await render(); await tick(10_000); expect(input().placeholder).toBe("第一条建议");
  await act(async () => { preference.matches = false; preference.dispatchEvent(new Event("change")); });
  await tick(1900); expect(input().placeholder).toBe("第一条建");
  await act(async () => { preference.matches = true; preference.dispatchEvent(new Event("change")); });
  await tick(10_000); expect(input().placeholder).toBe("第一条建议");
});


it("remeasures after focus and the minimum-height transition without losing a long draft", async () => {
  await render("保留的长草稿");
  let measuredHeight = 80;
  Object.defineProperty(input(), "scrollHeight", { configurable: true, get: () => measuredHeight });
  await act(async () => input().focus());
  expect(input().style.height).toBe("80px");
  measuredHeight = 240;
  await act(async () => input().blur());
  expect(input().style.height).toBe("200px");
  measuredHeight = 30;
  await act(async () => {
    const event = new Event("transitionend");
    Object.defineProperty(event, "propertyName", { value: "min-height" });
    input().dispatchEvent(event);
  });
  expect(input().style.height).toBe("30px");
  expect(input().value).toBe("保留的长草稿");
});
