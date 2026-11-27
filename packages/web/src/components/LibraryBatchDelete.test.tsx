// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LibraryBatchDelete } from "./LibraryBatchDelete";
const remove = vi.fn();
let root: Root, host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  remove.mockReset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find(el => el.textContent === label);
  expect(button, label).toBeDefined(); await act(async () => button!.click());
}
async function render(permanent = true) {
  function Fixture() {
    const [selected, setSelected] = useState(new Set(["a", "b", "c"]));
    return <LibraryBatchDelete items={[{ id: "a", title: "甲" }, { id: "b", title: "乙" }, { id: "c", title: "丙" }]} selected={selected} onSelect={setSelected} onExit={() => {}} remove={remove} permanent={permanent} />;
  }
  await act(async () => root.render(<Fixture />)); await click("批量删除");
}
it("confirms safely, reports mixed outcomes and retries only failures", async () => {
  remove.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("private DB details")).mockResolvedValueOnce("等待共创确认").mockResolvedValueOnce(undefined);
  await render(); expect(document.activeElement?.textContent).toBe("取消");
  await click("永久删除");
  expect(remove.mock.calls.map(([id]) => id)).toEqual(["a", "b", "c"]);
  expect(document.body.textContent).toContain("已删除 1 项 · 待确认 1 项 · 失败 1 项");
  expect(document.body.textContent).not.toContain("private DB");
  await click("仅重试失败项");
  expect(remove.mock.calls.map(([id]) => id)).toEqual(["a", "b", "c", "b"]);
  await click("完成"); expect(document.querySelector("dialog")).toBeNull();
  expect(document.activeElement?.textContent).toBe("退出批量管理");
});
it("keeps a busy dialog open and prevents repeat submission", async () => {
  let finish!: (value: undefined) => void;
  remove.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })).mockResolvedValue(undefined);
  await render(); await click("永久删除");
  expect(document.querySelector('dialog [role="status"]')?.textContent).toBe("正在处理：0 / 3");
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("dialog button")];
  expect(buttons.every(button => button.disabled)).toBe(true);
  await act(async () => { buttons[1].click(); document.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })); });
  expect(remove).toHaveBeenCalledTimes(1); expect(document.querySelector("dialog")).not.toBeNull();
  await act(async () => finish(undefined)); expect(remove).toHaveBeenCalledTimes(3);
});
it("uses recoverable deconstruction copy and cancel makes no requests", async () => {
  await render(false); expect(document.body.textContent).toContain("母本原文、已保存进度、平台成果和报告公开状态均保留");
  await click("取消"); expect(remove).not.toHaveBeenCalled();
});
