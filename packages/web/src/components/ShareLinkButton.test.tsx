import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ShareLinkButton } from "./ShareLinkButton";
import { knowledgeGraphLink } from "../lib/knowledge-graph-link";

let root: Root;
let host: HTMLDivElement;
const copy = vi.fn();
const url = knowledgeGraphLink("wuxian_kongbu");
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  copy.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText: copy } });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
async function render() {
  await act(async () => root.render(<ShareLinkButton url={url} title="无限恐怖" label="分享图谱"/>));
  return host.querySelector("button")!;
}

it("copies a canonical cloud URL without a dialog when native sharing is unavailable", async () => {
  const button = await render();
  await act(async () => button.click());
  expect(copy).toHaveBeenCalledWith("https://skoob.cc/knowledge-graph?graphId=wuxian_kongbu");
  expect(button.textContent).toBe("已复制");
  expect(host.querySelector("dialog")).toBeNull();
  expect(new URL(knowledgeGraphLink("书?&/#")).searchParams.get("graphId")).toBe("书?&/#");
});

it("passes the same URL to native sharing and prevents duplicate clicks while it opens", async () => {
  let finish!: () => void;
  const share = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  Object.assign(navigator, { share });
  const button = await render();
  await act(async () => button.click());
  expect(button.disabled).toBe(true);
  expect(share).toHaveBeenCalledWith({ title: "无限恐怖", url });
  await act(async () => button.click());
  expect(share).toHaveBeenCalledOnce();
  await act(async () => finish());
  expect(button.disabled).toBe(false);
  expect(copy).not.toHaveBeenCalled();
});

it("does nothing when the user cancels native sharing", async () => {
  Object.assign(navigator, { share: vi.fn().mockRejectedValue(new DOMException("cancelled", "AbortError")) });
  const button = await render();
  await act(async () => button.click());
  expect(copy).not.toHaveBeenCalled();
  expect(host.querySelector("[role='alert']")).toBeNull();
});

it("copies the URL when the device cannot share it", async () => {
  const share = vi.fn();
  Object.assign(navigator, { share, canShare: () => false });
  const button = await render();
  await act(async () => button.click());
  expect(share).not.toHaveBeenCalled();
  expect(copy).toHaveBeenCalledWith(url);
});

it("falls back to copying when native sharing cannot start", async () => {
  Object.assign(navigator, { share: vi.fn().mockRejectedValue(new DOMException("blocked", "NotAllowedError")) });
  const button = await render();
  await act(async () => button.click());
  expect(copy).toHaveBeenCalledWith(url);
  expect(host.textContent).toContain("已复制");
});

it("allows retry after a clipboard failure", async () => {
  copy.mockRejectedValueOnce(new Error("clipboard unavailable"));
  const button = await render();
  await act(async () => button.click());
  expect(host.querySelector("[role='alert']")?.textContent).toContain("请重试");
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(button.textContent).toBe("已复制");
  expect(host.querySelector("[role='alert']")).toBeNull();
});
