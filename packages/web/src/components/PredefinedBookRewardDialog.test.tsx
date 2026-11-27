// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
const calls = vi.hoisted(() => ({ start: vi.fn() }));
vi.mock("../lib/api", () => ({ startPredefinedRewardTask: calls.start }));
import { PredefinedBookRewardDialog } from "./PredefinedBookRewardDialog";

it("requires a source file, prevents duplicate startup, shows the real failure and navigates only on success", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); };
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host); const started = vi.fn(); const closed = vi.fn();
  let reject!: (error: Error) => void;
  calls.start.mockReset().mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  try {
    await act(async () => root.render(<PredefinedBookRewardDialog book={{ assetId: "123", title: "测试书", amountYuan: 5 }} onClose={closed} onStarted={started} />));
    const button = host.querySelector<HTMLButtonElement>("button")!;
    expect(button.disabled).toBe(true); expect(host.querySelector("dialog")?.hasAttribute("open")).toBe(true);
    const input = host.querySelector<HTMLInputElement>("input")!;
    const file = new File(["完整原件"], "book.txt");
    Object.defineProperty(input, "files", { value: [file] });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await act(async () => { button.click(); button.click(); });
    expect(calls.start).toHaveBeenCalledExactlyOnceWith("123", file);
    expect(button.disabled).toBe(true); expect(input.disabled).toBe(true);
    await act(async () => reject(new Error("第 50 章正文不一致，请核对原件。")));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("第 50 章正文不一致");
    expect(started).not.toHaveBeenCalled(); expect(closed).not.toHaveBeenCalled();
    calls.start.mockResolvedValueOnce({ deconstruction: { slug: "verified-task" } });
    await act(async () => button.click());
    expect(started).toHaveBeenCalledExactlyOnceWith("verified-task");
  } finally { await act(async () => root.unmount()); host.remove(); }
});
