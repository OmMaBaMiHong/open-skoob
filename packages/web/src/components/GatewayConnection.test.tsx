// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { GatewayConnection } from "./GatewayConnection";
import { fetchGatewayKeys, type GatewayKeyInfo } from "../lib/api";
vi.mock("../lib/api", () => ({ fetchGatewayKeys: vi.fn() }));
let host: HTMLDivElement, root: Root;
const onSelected = vi.fn();
const keyDefaults = { groupId: null, quota: 0, quotaUsed: 0, lastUsedAt: null };
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); vi.resetAllMocks();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  vi.mocked(fetchGatewayKeys).mockResolvedValue([{ ...keyDefaults, id: "free-key", name: "免费通道", last4: "1234", groupName: "焚诀·启笔·月卡", status: "active", expiresAt: null }]);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
function Harness({ activeKeyId }: { activeKeyId?: string }) {
  const [selected, setSelected] = useState<GatewayKeyInfo | null>(null);
  return <GatewayConnection selected={selected} activeKeyId={activeKeyId} onSelected={key => { setSelected(key); onSelected(key); }} />;
}
const mount = async (activeKeyId?: string) => { await act(async () => root.render(<Harness activeKeyId={activeKeyId} />)); };
it("shows key metadata and routes saving to the bottom button without plaintext or a second save", async () => {
  await mount();
  expect(host.textContent).toContain("焚诀·启笔·月卡");
  expect(host.textContent).toContain("尾号 1234");
  expect(host.querySelector("input")).toBeNull();
  expect(host.textContent).not.toContain("保存所选");
  expect(host.textContent).toContain("下方「保存并设为默认」");
});
it("requires an explicit first choice, permits another Key and excludes expired keys", async () => {
  vi.mocked(fetchGatewayKeys).mockResolvedValue([
    { ...keyDefaults, id: "a", name: "免费", last4: "1111", status: "active", expiresAt: null },
    { ...keyDefaults, id: "b", name: "付费", last4: "2222", status: "active", expiresAt: null },
    { ...keyDefaults, id: "expired", name: "已过期", last4: "3333", status: "active", expiresAt: "2020-01-01T00:00:00Z" },
  ]);
  await mount();
  expect(host.querySelector("select")?.value).toBe("");
  expect(host.textContent).not.toContain("已过期");
  const select = host.querySelector("select")!;
  await act(async () => { select.value = "b"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(onSelected).toHaveBeenLastCalledWith(expect.objectContaining({ id: "b" }));
  expect(host.textContent).toContain("尚未保存");
});
it("keeps the dropdown and retry available after a list failure", async () => {
  vi.mocked(fetchGatewayKeys).mockRejectedValueOnce(new Error("中转站暂不可用"));
  await mount();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("中转站暂不可用");
  expect(host.querySelector("select")).not.toBeNull();
  const refresh = host.querySelector<HTMLButtonElement>('[aria-label="刷新授权列表"]')!;
  expect(refresh.disabled).toBe(false);
  await act(async () => refresh.click());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector("select")?.options.length).toBe(2);
});
it("keeps the dropdown and refresh available when empty, then loads keys on refresh", async () => {
  vi.mocked(fetchGatewayKeys).mockResolvedValueOnce([]);
  await mount();
  expect(host.textContent).toContain("不会自动领取或配置");
  expect(host.textContent).toContain("配置入口");
  expect(host.textContent).toContain("新增自定义服务");
  expect(host.querySelector("select")).not.toBeNull();
  const refresh = host.querySelector<HTMLButtonElement>('[aria-label="刷新授权列表"]')!;
  expect(refresh.disabled).toBe(false);
  await act(async () => refresh.click());
  expect(host.querySelector("select")?.options.length).toBe(2);
  expect(host.textContent).toContain("尾号 1234");
  expect(onSelected).toHaveBeenLastCalledWith(null);
});
it("marks the in-use key by ID even when two keys have the same tail", async () => {
  vi.mocked(fetchGatewayKeys).mockResolvedValue([
    { ...keyDefaults, id: "a", name: "免费", last4: "1111", status: "active", expiresAt: null },
    { ...keyDefaults, id: "b", name: "月卡", last4: "1111", status: "active", expiresAt: null, selected: true },
  ]);
  await mount("b");
  const select = host.querySelector("select")!;
  expect(select.value).toBe("b");
  expect(select.selectedOptions[0].textContent).toContain("当前在用");
  expect(select.options[1].textContent).not.toContain("当前在用");
});
