// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ComposerInput } from "./ComposerInput";

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const key = async (options: KeyboardEventInit = {}) => act(async () => {
  host.querySelector('textarea')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options }));
});

it("preserves each entry's Enter mode, menu interception and Chinese composition without double sends", async () => {
  const send = vi.fn();
  const render = (submitOn: "enter" | "mod-enter", intercept = false) => act(async () => root.render(<ComposerInput
    input={{ value: "保留草稿", onChange: vi.fn(), onKeyDown: event => { if (intercept) event.preventDefault(); } }}
    onSend={send} submitOn={submitOn} sendDisabled={false} />));
  await render("enter");
  await key({ shiftKey: true }); await key({ metaKey: true }); await key({ isComposing: true });
  expect(send).not.toHaveBeenCalled();
  await act(async () => host.querySelector('textarea')!.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  await key(); expect(send).not.toHaveBeenCalled();
  await act(async () => host.querySelector('textarea')!.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true })));
  await key(); expect(send).toHaveBeenCalledTimes(1);
  await render("mod-enter"); await key(); expect(send).toHaveBeenCalledTimes(1);
  await key({ ctrlKey: true }); expect(send).toHaveBeenCalledTimes(2);
  await render("mod-enter", true); await key({ metaKey: true }); expect(send).toHaveBeenCalledTimes(2);
});

it("routes picker, paste and drop through the same attachment handler and blocks a frozen draft", async () => {
  const pick = vi.fn(), file = new File(["保留原文件"], "原稿.txt");
  const render = (readOnly = false) => act(async () => root.render(<ComposerInput
    input={{ value: "", onChange: vi.fn(), readOnly }} onSend={vi.fn()} sendDisabled files={{ onPick: pick }} />));
  await render();
  const picker = host.querySelector<HTMLInputElement>('input[type=file]')!;
  Object.defineProperty(picker, "files", { value: [file], configurable: true });
  await act(async () => picker.dispatchEvent(new Event("change", { bubbles: true })));
  const paste = () => { const event = new Event("paste", { bubbles: true, cancelable: true }); Object.defineProperty(event, "clipboardData", { value: { files: [file] } }); return event; };
  await act(async () => host.querySelector('textarea')!.dispatchEvent(paste()));
  const drop = () => { const event = new Event("drop", { bubbles: true, cancelable: true }); Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [file] } }); return event; };
  await act(async () => host.querySelector('.composer-input')!.dispatchEvent(drop()));
  expect(pick).toHaveBeenCalledTimes(3); expect(pick).toHaveBeenLastCalledWith([file]);
  await render(true);
  await act(async () => { host.querySelector('textarea')!.dispatchEvent(paste()); host.querySelector('.composer-input')!.dispatchEvent(drop()); });
  expect(pick).toHaveBeenCalledTimes(3);
  expect(host.querySelector<HTMLButtonElement>('[aria-label="添加附件"]')!.disabled).toBe(true);
});

it("uses the shared model picker lazily and delegates the selected service and model intact", async () => {
  const change = vi.fn(), load = vi.fn(), model = { service: "gateway", serviceLabel: "服务", id: "model", name: "所选模型" };
  await act(async () => root.render(<ComposerInput input={{ value: "草稿", onChange: vi.fn() }}
    onSend={vi.fn()} sendDisabled={false} model={{ models: [model], selected: model, onChange: change, onLoadModels: load }} />));
  expect(load).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="当前模型"]')!.click());
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => host.querySelector<HTMLButtonElement>('[role=option]')!.click());
  expect(change).toHaveBeenCalledWith(model);
});
