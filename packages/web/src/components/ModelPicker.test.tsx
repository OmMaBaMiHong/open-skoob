// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ModelPicker } from "./ModelPicker";
import { MODEL_CONFIG_CHANGED, readThinkingChoice, writeThinkingChoice } from "../lib/model-choice";

it("keeps an unavailable selection visible and opens repair actions with an empty catalog", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host), manage = vi.fn(), change = vi.fn(), reload = vi.fn(), load = vi.fn();
  window.addEventListener(MODEL_CONFIG_CHANGED, reload);
  try {
    await act(async () => root.render(<ModelPicker models={[]} selected={{ service: "old", serviceLabel: "旧服务", id: "retired", name: "旧模型" }} notice="所选模型暂不可用" onChange={change} onManage={manage} onLoadModels={load} />));
    const trigger = host.querySelector('[aria-label="当前模型"]') as HTMLButtonElement;
    expect(trigger.disabled).toBe(false); expect(trigger.textContent).toContain("旧模型");
    expect(trigger.textContent).toContain("不可用");
    expect(host.textContent).not.toContain("所选模型暂不可用"); expect(load).not.toHaveBeenCalled();
    await act(async () => trigger.click());
    expect(load).toHaveBeenCalledWith();
    expect(host.querySelector('[role="listbox"]')?.textContent).toContain("所选模型暂不可用");
    const option = host.querySelector('[role="option"]') as HTMLButtonElement;
    expect(option.textContent).toContain("不可用"); expect(option.disabled).toBe(true);
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "重新加载模型")!.click());
    expect(load).toHaveBeenLastCalledWith(true); expect(reload).not.toHaveBeenCalled();
    await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "模型设置 ↗")!.click());
    expect(manage).toHaveBeenCalledTimes(1); expect(change).not.toHaveBeenCalled();
  } finally { window.removeEventListener(MODEL_CONFIG_CHANGED, reload); await act(async () => root.unmount()); host.remove(); }
});

it("lets the user explicitly select an available replacement and closes the menu", async () => {
  const host = document.createElement("div"), root = createRoot(host), change = vi.fn();
  const replacement = { service: "new", serviceLabel: "已配置服务", id: "available", name: "可用模型" };
  try {
    await act(async () => root.render(<ModelPicker models={[replacement]} selected={{ service: "old", serviceLabel: "旧服务", id: "retired", name: "旧模型" }} onChange={change} />));
    await act(async () => (host.querySelector('[aria-label="当前模型"]') as HTMLButtonElement).click());
    await act(async () => [...host.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(b => !b.disabled)!.click());
    expect(change).toHaveBeenCalledWith(replacement); expect(host.querySelector('[role="listbox"]')).toBeNull();
  } finally { await act(async () => root.unmount()); }
});

it("keeps the shared thinking switch usable when a composer clips its model menu", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"), root = createRoot(host);
  host.style.overflowY = "hidden";
  document.body.append(host);
  host.getBoundingClientRect = () => new DOMRect(0, 200, 420, 200);
  const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("cp-model-menu") ? new DOMRect(0, 100, 220, 250) : new DOMRect(220, 380, 140, 20);
  });
  const previous = readThinkingChoice();
  try {
    await act(async () => root.render(<ModelPicker models={[]} selected={null} onChange={vi.fn()} />));
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="当前模型"]')!;
    await act(async () => trigger.click());
    const menu = document.querySelector<HTMLElement>('.cp-model-menu')!;
    const toggle = menu.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(menu.parentElement).toBe(document.body);
    expect(toggle.closest(".cp-model-options")).toBeNull();
    await act(async () => {
      toggle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      toggle.click();
    });
    expect(readThinkingChoice()).toBe(previous === false);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
    expect(document.querySelector('.cp-model-menu')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally {
    await act(async () => root.unmount());
    writeThinkingChoice(previous);
    bounds.mockRestore();
    host.remove();
  }
});

it("lets a running General task change thinking while its model stays frozen", async () => {
  const host = document.createElement("div"), root = createRoot(host), change = vi.fn();
  const model = { service: "gateway", serviceLabel: "服务", id: "model", name: "所选模型" };
  try {
    await act(async () => root.render(<ModelPicker models={[model]} selected={model} onChange={change} disabled allowThinkingWhileDisabled />));
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="当前模型"]')!;
    expect(trigger.disabled).toBe(false);
    await act(async () => trigger.click());
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.disabled).toBe(false);
    const initial = toggle.getAttribute("aria-checked");
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-checked")).not.toBe(initial);
    await act(async () => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe(initial);
    const option = host.querySelector<HTMLButtonElement>('[role="option"]')!;
    expect(option.disabled).toBe(true);
    await act(async () => option.click());
    expect(change).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); }
});

it("shows the server's always-on capability as minimum depth without changing the user's choice", async () => {
  const host = document.createElement("div"), root = createRoot(host), change = vi.fn();
  const model = { service: "gateway", serviceLabel: "服务", id: "opaque-alias", name: "所选模型", thinkingAlwaysOn: true };
  writeThinkingChoice(false);
  try {
    await act(async () => root.render(<ModelPicker models={[model]} selected={{ service: model.service, serviceLabel: model.serviceLabel, id: model.id, name: model.name }} onChange={change} />));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="当前模型"]')!.click());
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(toggle.title).toContain("最低思考深度");
    expect(toggle.title).not.toContain("已关闭");
    expect(host.textContent).toContain("思考深度");
    expect(readThinkingChoice()).toBe(false);
    await act(async () => toggle.click());
    expect(readThinkingChoice()).toBe(true);
    expect(toggle.title).toContain("默认思考深度");
    expect(change).not.toHaveBeenCalled();
  } finally { await act(async () => root.unmount()); writeThinkingChoice(null); }
});

it("selects novel writing and illustration models without closing the menu", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host), change = vi.fn(), changeImage = vi.fn();
  const textModel = { service: "deepseek", serviceLabel: "DeepSeek", id: "deepseek-v4", name: "deepseek-v4" };
  const altModel = { service: "deepseek", serviceLabel: "DeepSeek", id: "deepseek-r1", name: "deepseek-r1" };
  const imgModel = { service: "custom:Agnes", serviceLabel: "Agnes 生图", id: "agnes-image-2.5", name: "agnes-image-2.5" };
  try {
    await act(async () => root.render(
      <ModelPicker
        models={[textModel, altModel]}
        selected={textModel}
        onChange={change}
        imageModels={[imgModel]}
        selectedImage={imgModel}
        onImageChange={changeImage}
      />,
    ));
    const trigger = host.querySelector<HTMLButtonElement>('[aria-label="当前模型"]')!;
    expect(trigger.querySelector(".cp-model-badge--text")?.textContent).toContain("deepseek-v4");
    expect(trigger.querySelector(".cp-model-badge--image")?.textContent).toContain("agnes-image-2.5");
    await act(async () => trigger.querySelector<HTMLElement>(".cp-model-badge--image")!.click());
    const menu = host.querySelector('[role="listbox"]')!;
    const tabs = [...menu.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs).toHaveLength(2);
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(menu.textContent).toContain("小说封面与插图");
    const imgOption = [...menu.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(b => b.textContent?.includes("agnes-image-2.5"))!;
    await act(async () => imgOption.click());
    expect(changeImage).toHaveBeenCalledWith(imgModel);
    expect(host.querySelector('[role="listbox"]')).not.toBeNull();

    // Switching to 文本 tab selects a text model without closing prematurely.
    await act(async () => tabs[0]!.click());
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    expect(menu.textContent).toContain("Agent 对话与小说写作");
    const altOption = [...menu.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(b => b.textContent?.includes("deepseek-r1"))!;
    await act(async () => altOption.click());
    expect(change).toHaveBeenCalledWith(altModel);
    expect(host.querySelector('[role="listbox"]')).not.toBeNull();

    // Clicking 完成 closes the multi-modal dropdown.
    const doneBtn = [...menu.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "完成")!;
    await act(async () => doneBtn.click());
    expect(host.querySelector('[role="listbox"]')).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});
