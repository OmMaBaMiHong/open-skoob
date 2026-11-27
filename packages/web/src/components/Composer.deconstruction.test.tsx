// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { Composer } from "./Composer";
import { EMPTY_SUMMON } from "../types/composer";

it("keeps model errors in the picker instead of showing an input-area alert", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"), root = createRoot(host), load = vi.fn();
  try {
    await act(async () => root.render(<Composer value="故事草稿" onChange={vi.fn()} onSend={vi.fn()}
      summoned={EMPTY_SUMMON} onSummonedChange={vi.fn()} skills={[]} agents={[]} genres={[]} templates={[]}
      files={[]} onFilesChange={vi.fn()} models={[]} selected={{ service: "old", serviceLabel: "旧服务", id: "old-model", name: "旧模型" }}
      modelNotice="所选模型暂不可用，请检查模型配置。" onLoadModels={load} />));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).not.toContain("所选模型暂不可用，请检查模型配置。");
    const picker = host.querySelector<HTMLButtonElement>('[aria-label="当前模型"]')!;
    expect(picker.textContent).toContain("不可用");
    await act(async () => picker.click());
    expect(host.querySelector('[role="listbox"]')?.textContent).toContain("所选模型暂不可用，请检查模型配置。");
    expect(host.querySelector("textarea")?.value).toBe("故事草稿");
    expect(load).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); }
});

it("submits a long book without text or a prompt-writing hint in deconstruction mode", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); const onSend = vi.fn();
  try {
    await act(async () => root.render(<Composer
      value="" onChange={vi.fn()} onSend={onSend}
      summoned={EMPTY_SUMMON} onSummonedChange={vi.fn()}
      skills={[]} agents={[]} genres={[]} templates={[]}
      files={[{ id: "book", filename: "小说.txt", size: 60_000, mediaType: "text/plain", dataUrl: "data:text/plain,book", deconstructable: true }]}
      onFilesChange={vi.fn()} allowEmpty showSourceHint={false} sendLabel="开始拆书"
      placeholder="补充拆书要求（可选），留空即可直接拆书。"
    />));
    expect(host.querySelector(".cp-hint")).toBeNull();
    expect(host.querySelector("textarea")!.value).toBe("");
    const send = [...host.querySelectorAll("button")].find(button => button.textContent === "开始拆书")!;
    expect(send.disabled).toBe(false);
    await act(async () => send.click());
    expect(onSend).toHaveBeenCalledOnce();
  } finally { await act(async () => root.unmount()); host.remove(); }
});
