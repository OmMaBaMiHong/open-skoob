// @vitest-environment jsdom
/**
 * 意图卡的书名入口：三个候选之外，作者必须能自己写一个。
 *
 * 原来只有候选按钮——作者心里已经有书名时无处可填，只能先建书再改。
 * 输入框与选中项共用同一个 title：点候选即填入，改字即脱选。
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi, beforeEach, afterEach } from "vitest";

import { BookTitleField } from "./BookTitleField";

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

const input = () => host.querySelector<HTMLInputElement>('input[aria-label="书名"]')!;
const type = async (value: string) => act(async () => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  setter.call(input(), value);
  input().dispatchEvent(new Event("input", { bubbles: true }));
});

it("picks a candidate, then lets the author overwrite it by hand", async () => {
  const onChange = vi.fn();
  await act(async () => root.render(
    <BookTitleField candidates={["甲书", "乙书", "丙书"]} title="甲书" onChange={onChange} disabled={false} variant="idraft" />,
  ));

  expect(host.querySelectorAll("button")).toHaveLength(3);
  expect(input().value).toBe("甲书");

  // 点第二个候选 → 回填输入框
  await act(async () => Array.from(host.querySelectorAll("button")).find(b => b.textContent === "乙书")!.click());
  expect(onChange).toHaveBeenLastCalledWith("乙书");

  // 手写 → 候选全部脱选
  await type("我自己起的名字");
  expect(onChange).toHaveBeenLastCalledWith("我自己起的名字");
});

it("marks no candidate as selected once the title is hand-written", async () => {
  await act(async () => root.render(
    <BookTitleField candidates={["甲书", "乙书"]} title="我自己起的名字" onChange={vi.fn()} disabled={false} variant="idraft" />,
  ));
  expect(host.querySelectorAll("button.is-on")).toHaveLength(0);
});
