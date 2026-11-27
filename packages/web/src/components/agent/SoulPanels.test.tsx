// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import type { SoulBlock, SoulBlocksView } from "../../../../engine-contracts/src/soul-blocks";
import { SoulBookBindingsPanel } from "./SoulBookBindingsPanel";
import { SoulBlocksPanel } from "./SoulBlocksPanel";

const api = vi.hoisted(() => ({
  books: vi.fn(), fetchBindings: vi.fn(), saveBinding: vi.fn(), fetchBlocks: vi.fn(), saveNotes: vi.fn(),
}));
vi.mock("../../lib/api", () => ({ fetchBooks: api.books }));
vi.mock("../../lib/soul-api", () => ({
  fetchSoulBookBindings: api.fetchBindings, saveSoulBookBinding: api.saveBinding,
  fetchSoulBlocks: api.fetchBlocks, saveSoulWorkingNotes: api.saveNotes,
  restoreSoulWorkingNotes: vi.fn(), fetchSoulNoteHistory: vi.fn(),
}));

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.resetAllMocks();
});

async function mount(element: ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(element));
  return { host, close: async () => { await act(async () => root.unmount()); host.remove(); } };
}

it("only offers workbench novels and saves one binding against the selected Bot ID", async () => {
  api.books.mockResolvedValue([
    { id: "local", title: "本地小说", role: "owner" },
    { id: "other", title: "共创小说", role: "co_creator" },
    { id: "foreign", title: "围观小说", role: "viewer" },
    { id: "cloud", title: "仅云端小说", resourceOrigin: "cloud" },
    { id: "short", title: "短篇小说", kind: "short" },
  ]);
  api.fetchBindings.mockResolvedValue({ bookIds: ["local"] });
  api.saveBinding.mockResolvedValue({ bound: true });
  const { host, close } = await mount(<SoulBookBindingsPanel subjectId="2" />);
  try {
    expect(host.querySelector(".bot-book-list")?.textContent).toContain("本地小说");
    await act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === "绑定小说")!.click());
    const picker = document.querySelector('[role="dialog"]')!;
    expect([...picker.querySelectorAll("li")].map(item => item.querySelector("span")?.textContent)).toEqual(["共创小说"]);
    await act(async () => picker.querySelector<HTMLButtonElement>('[aria-label="绑定 共创小说"]')!.click());
    expect(api.saveBinding).toHaveBeenCalledWith("2", "other", true, expect.any(AbortSignal));
    expect(host.querySelector(".bot-book-list")?.textContent).toContain("共创小说");
  } finally { await close(); }
});

it("can reload a newer note revision without losing edits after a server conflict", async () => {
  const subject = { namespace: "agent" as const, uid: "member" };
  const scope = { ownerId: "owner", domain: "user" as const, domainId: "owner", branchKey: "main" };
  const note: SoulBlock = {
    id: "working-notes", label: "备注", description: "", storage: "memory-note", editable: true, selfEditable: true,
    subject, scope, content: "原稿", revisionId: "v1", status: "ready",
    source: { kind: "memory-note", logicalKey: "notes", evidence: [] },
  };
  const blocks: SoulBlocksView = { subject, name: "写作伙伴", scope, identityRevision: "identity", blocks: [note] };
  api.fetchBlocks.mockResolvedValueOnce(blocks).mockResolvedValueOnce({ ...blocks, blocks: [{ ...note, revisionId: "v2", content: "其他窗口的修订" }] });
  api.saveNotes.mockRejectedValueOnce(new Error("工作备注已有更新")).mockResolvedValueOnce({ ...note, revisionId: "v3", content: "我的未保存草稿" });
  const { host, close } = await mount(<SoulBlocksPanel subject={subject} />);
  const click = (text: string) => act(async () => [...host.querySelectorAll("button")].find(button => button.textContent === text)!.click());
  try {
    const area = host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "我的未保存草稿");
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("保存备注");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("已有更新");
    expect(area.value).toBe("我的未保存草稿");
    await click("回读最新，保留草稿");
    expect(area.value).toBe("我的未保存草稿");
    await click("保存备注");
    expect(api.saveNotes).toHaveBeenLastCalledWith(subject, { content: "我的未保存草稿", expectedRevision: "v2" }, expect.any(AbortSignal));
    expect(host.querySelector(".tadm-notice")?.textContent).toContain("已保存");
  } finally { await close(); }
});
