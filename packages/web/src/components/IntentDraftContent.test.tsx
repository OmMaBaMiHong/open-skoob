import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IntentDraftContent } from "./IntentDraftContent";

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
const render = (props: ComponentProps<typeof IntentDraftContent>) => act(async () => {
  root.render(<MemoryRouter><IntentDraftContent {...props} /></MemoryRouter>);
});

it("shows the conversation state before presenting the proposal for confirmation", async () => {
  const children = <button>确认当前方案</button>;
  await render({ phase: "idle", children });
  expect(host.textContent).toContain("先聊聊你想写的故事");
  expect(host.querySelector("button")).toBeNull();
  await render({ phase: "drafting", text: "正在整理故事", author: "编剧助手", children });
  expect(host.textContent).toContain("编剧助手 · 正在处理你的请求");
  expect(host.textContent).toContain("正在整理故事");
  expect(host.querySelector("button")).toBeNull();
  await render({ phase: "ready", children });
  expect(host.querySelector("button")?.textContent).toBe("确认当前方案");
});

it("sends the selected proposal choice through the supplied conversation action and disables it during generation", async () => {
  const options = [{ label: "开篇小循环", text: "先写开篇" }, { label: "新人物支线", text: "保留世界观" }];
  const onChooseOption = vi.fn();
  await render({ phase: "clarifying", text: "请选一个方向", options, onChooseOption });
  await act(async () => host.querySelectorAll("button")[1]!.click());
  expect(onChooseOption).toHaveBeenCalledExactlyOnceWith(options[1]);
  expect(host.querySelectorAll("button")[1]!.getAttribute("aria-pressed")).toBe("true");
  await render({ phase: "drafting", options, onChooseOption });
  await act(async () => host.querySelectorAll("button")[0]!.click());
  expect(onChooseOption).toHaveBeenCalledTimes(1);
  expect([...host.querySelectorAll("button")].every(button => button.disabled)).toBe(true);
});

it("preserves the existing proposal on a recoverable error and shows error recovery when none exists", async () => {
  await render({ phase: "error", error: "工具需要补充参数", supplemental: <p>已选参考作品</p> });
  expect(host.textContent).toContain("本次请求未完成");
  expect(host.textContent).toContain("工具需要补充参数");
  expect(host.textContent).toContain("已选参考作品");
  await render({ phase: "error", error: "确认失败", children: <article>原意图卡及确认错误</article> });
  expect(host.textContent).toBe("原意图卡及确认错误");
});
