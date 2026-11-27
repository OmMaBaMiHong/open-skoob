// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentDossier } from "./AgentDossier";
import { AgentHoverCard } from "./AgentHoverCard";
import { AgentProfileModal } from "../simulation/AgentProfileModal";
import type { GraphAgent } from "../../lib/api";
import type { ProductionAgentMediaLibrary } from "../../lib/production-api";

const api = vi.hoisted(() => ({ profile: vi.fn(), media: vi.fn(), generate: vi.fn() }));
vi.mock("../../lib/api", () => ({ fetchAgentProfile: api.profile, generateCover: api.generate }));
vi.mock("../../lib/production-api", () => ({ getAgentProductionMedia: api.media }));
vi.mock("../production/ProductionAgentLibrary", () => ({ ProductionMediaLibraryPreview: ({ entry, label }: { entry: { mediaType: string; url?: string | null }; label: string }) => entry.mediaType === "audio" ? <audio aria-label={label} src={entry.url ?? undefined} controls preload="none" /> : <img alt={label} src={entry.url ?? undefined} /> }));
let root: Root, host: HTMLDivElement;
const profile: GraphAgent = { uid: "luo", name: "洛仙", graphId: "book-one", tier: "major", agentType: "protagonist", plotWeight: 80, flowTags: ["剑仙"], persona: "冷静而坚定", bio: "小说中的剑仙", appearance: "白衣长发", goal: "查明来历", conflict: "陌生世界", abilities: "御剑", relationships: "江凡的同伴", growth: "逐渐信任", behavior: "先观察再行动", journey: { runs: 1, activeRuns: 1, skillSource: "llm", skills: [{ situation: "遇到冲突", tactic: "先核实", evidence: "第一次推演" }], fails: [], facts: ["江凡是作者"], experiences: ["来到出租屋"], relations: ["认识江凡"], evolutions: [], updatedAt: "2026-11-02" } };
const media: ProductionAgentMediaLibrary = { agentUid: "luo", name: "洛仙", primaryMediaId: 1, media: [
  { id: 1, agentUid: "luo", mediaType: "image", url: "/luo.png", voiceRef: null, view: "正面", purpose: "定妆", source: "upload", fileName: "luo.png", contentType: "image/png", byteSize: 12, isPrimary: true, isOriginal: true },
  { id: 2, agentUid: "luo", mediaType: "audio", url: "/luo.wav", voiceRef: null, view: "清冷女声", purpose: "参考录音", source: "upload", fileName: "luo.wav", contentType: "audio/wav", byteSize: 12, isPrimary: false, isOriginal: true },
] };
async function settle() { await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); }); }
async function click(label: string) { const button = [...document.querySelectorAll("button")].find(item => item.textContent?.trim() === label); expect(button).toBeDefined(); await act(async () => button!.click()); }
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); host = document.createElement("div"); document.body.append(host); root = createRoot(host); vi.clearAllMocks(); api.profile.mockResolvedValue(profile); api.media.mockResolvedValue(media); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.restoreAllMocks(); });

it("uses the same supplied UID profile and library, and exposes twelve real capability sections without starting generation", async () => {
  act(() => root.render(<AgentDossier uid="luo" name="洛仙" profile={profile} media={media} onClose={() => {}} />)); await settle();
  expect(document.querySelectorAll("nav[aria-label='智能体档案能力'] button")).toHaveLength(12);
  expect(document.body.textContent).toContain("冷静而坚定"); expect(api.profile).not.toHaveBeenCalled(); expect(api.media).not.toHaveBeenCalled(); expect(api.generate).not.toHaveBeenCalled();
  await click("独立记忆"); expect(document.body.textContent).toContain("来到出租屋"); expect(document.body.textContent).toContain("江凡是作者");
  await click("2D / 3D 化身"); expect(document.body.textContent).toContain("待接入"); expect(document.body.textContent).toContain("当前头像和导演台预演不等于数字人化身");
});
it("routes explicit image and voice actions to the existing parent flow and never auto plays recordings", async () => {
  const openMedia = vi.fn(), generate = vi.fn(), voice = vi.fn();
  act(() => root.render(<AgentDossier uid="luo" name="洛仙" profile={profile} media={media} onClose={() => {}} onOpenMedia={openMedia} onGenerateImage={generate} onCreateVoice={voice} />)); await settle();
  await click("形象图库"); await click("生成画像"); expect(generate).toHaveBeenCalledTimes(1); expect(api.generate).not.toHaveBeenCalled();
  await click("声音与音色"); expect(document.querySelector("audio")?.getAttribute("src")).toBe("/luo.wav"); expect(document.querySelector("audio")?.autoplay).toBe(false);
  await click("打开声音库"); expect(openMedia).toHaveBeenCalledWith("voice"); await click("生成／录制音色"); expect(voice).toHaveBeenCalledTimes(1);
});
it("focuses the close action, closes on Escape, and restores the original focus", async () => {
  const opener = document.createElement("button"), close = vi.fn(); document.body.append(opener); opener.focus();
  act(() => root.render(<AgentDossier uid="luo" name="洛仙" profile={profile} media={media} onClose={close} />)); await settle();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("关闭智能体档案");
  act(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))); expect(close).toHaveBeenCalledTimes(1);
  act(() => root.render(null)); expect(document.activeElement).toBe(opener); opener.remove();
});
it("keeps failed profile and empty voice states honest while allowing a retry", async () => {
  api.profile.mockRejectedValue(new Error("档案服务暂不可读")); api.media.mockResolvedValue({ ...media, media: [] });
  act(() => root.render(<AgentDossier uid="luo" name="洛仙" onClose={() => {}} />)); await settle();
  expect(document.querySelector("[role=alert]")?.textContent).toContain("档案服务暂不可读");
  await click("声音与音色"); expect(document.body.textContent).toContain("尚无声音资料"); expect(document.querySelector("audio")).toBeNull();
  api.profile.mockResolvedValue(profile); await click("重试"); await settle(); expect(api.profile).toHaveBeenCalledTimes(2);
});
it("does not fetch list-item hover data until hover, permits moving into the card and closes after leaving", async () => {
  vi.useFakeTimers(); const open = vi.fn();
  act(() => root.render(<AgentHoverCard uid="luo" name="洛仙" onOpenProfile={open} />));
  expect(api.profile).not.toHaveBeenCalled(); expect(api.media).not.toHaveBeenCalled();
  const anchor = document.querySelector(".agent-hover-anchor")!;
  act(() => anchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))); await settle();
  expect(api.profile).toHaveBeenCalledWith("luo"); expect(api.media).toHaveBeenCalledTimes(1); expect(document.querySelector("audio")?.autoplay).toBe(false);
  const card = document.querySelector(".agent-hover-card")!;
  act(() => { anchor.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: card })); card.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); vi.advanceTimersByTime(150); });
  expect(document.querySelector(".agent-hover-card")).not.toBeNull();
  act(() => { card.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })); vi.advanceTimersByTime(150); }); expect(document.querySelector(".agent-hover-card")).toBeNull(); expect(open).not.toHaveBeenCalled();
});
it("reuses supplied hover data, supports keyboard focus/Escape and opens the full dossier on click", async () => {
  const open = vi.fn(); act(() => root.render(<AgentHoverCard uid="luo" name="洛仙" profile={profile} media={media} onOpenProfile={open}><button>洛仙档案</button></AgentHoverCard>));
  act(() => (host.querySelector("button") as HTMLButtonElement).focus()); await settle(); expect(document.querySelector(".agent-hover-card")).not.toBeNull(); expect(api.profile).not.toHaveBeenCalled(); expect(api.media).not.toHaveBeenCalled();
  act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))); expect(document.querySelector(".agent-hover-card")).toBeNull();
  await click("洛仙档案"); expect(open).toHaveBeenCalledTimes(1); expect(host.querySelector("button button")).toBeNull();
});
it("replaces a focused hover with the full dossier and keeps restored opener focus from reopening the hover", async () => {
  function Handoff() {
    const [open, setOpen] = useState(false);
    return <><button className="outside-role">其他入口</button><AgentHoverCard uid="luo" name="洛仙" profile={profile} media={media} onOpenProfile={() => setOpen(true)} />{open && <AgentDossier uid="luo" name="洛仙" profile={profile} media={media} onClose={() => setOpen(false)} />}</>;
  }
  act(() => root.render(<Handoff />));
  const trigger = host.querySelector<HTMLButtonElement>(".agent-hover-trigger")!;
  act(() => trigger.focus()); await settle();
  expect(document.querySelector(".agent-hover-card")).not.toBeNull();
  act(() => trigger.click()); await settle();
  expect(document.querySelector(".agent-dossier")).not.toBeNull();
  expect(document.querySelector(".agent-hover-card")).toBeNull();
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  act(() => host.querySelector<HTMLButtonElement>('[aria-label="关闭智能体档案"]')!.click()); await settle();
  expect(document.activeElement).toBe(trigger);
  expect(document.querySelector(".agent-hover-card")).toBeNull();
  act(() => host.querySelector<HTMLButtonElement>(".outside-role")!.focus());
  act(() => trigger.focus()); await settle();
  expect(document.querySelector(".agent-hover-card")).not.toBeNull();
});
it("closes the hover for a media handoff and only opens it again on a fresh pointer entry", async () => {
  const openMedia = vi.fn();
  act(() => root.render(<AgentHoverCard uid="luo" name="洛仙" profile={profile} media={media} onOpenProfile={() => {}} onOpenMedia={openMedia} />));
  const anchor = host.querySelector(".agent-hover-anchor")!;
  act(() => anchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))); await settle();
  await click("声音库");
  expect(openMedia).toHaveBeenCalledExactlyOnceWith("voice");
  expect(document.querySelector(".agent-hover-card")).toBeNull();
  act(() => host.querySelector<HTMLButtonElement>(".agent-hover-trigger")!.focus()); await settle();
  expect(document.querySelector(".agent-hover-card")).toBeNull();
  act(() => anchor.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })));
  act(() => anchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }))); await settle();
  expect(document.querySelector(".agent-hover-card")).not.toBeNull();
});
it("keeps the existing user-avatar dialog behavior", async () => {
  act(() => root.render(<AgentProfileModal target={{ kind: "user", card: null }} onClose={() => {}} />)); await settle();
  expect(document.body.textContent).toContain("这是你在故事世界里的化身"); expect(document.querySelector(".agent-dossier")).toBeNull(); expect(api.profile).not.toHaveBeenCalled();
});
it("does not reuse a previous UID's private profile or media when a delayed read completes", async () => {
  let finish!: (value: GraphAgent) => void;
  api.profile.mockImplementation((uid: string) => uid === "old" ? new Promise<GraphAgent>(resolve => { finish = resolve; }) : Promise.resolve({ ...profile, uid: "new", name: "新角色", persona: "新角色的人设" }));
  api.media.mockImplementation((uid: string) => Promise.resolve({ ...media, agentUid: uid, media: [] }));
  act(() => root.render(<AgentDossier uid="old" name="旧角色" onClose={() => {}} />));
  act(() => root.render(<AgentDossier uid="new" name="新角色" onClose={() => {}} />)); await settle();
  await act(async () => finish({ ...profile, uid: "old", persona: "旧角色的私有记忆" })); await settle();
  expect(document.body.textContent).toContain("新角色的人设"); expect(document.body.textContent).not.toContain("旧角色的私有记忆");
  await click("声音与音色"); expect(document.querySelector("audio")).toBeNull();
});
it("reopens the same successful hover read without another request", async () => {
  vi.useFakeTimers(); act(() => root.render(<AgentHoverCard uid="luo" name="洛仙" onOpenProfile={() => {}} />));
  const anchor = document.querySelector(".agent-hover-anchor")!;
  act(() => anchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))); await settle();
  act(() => { anchor.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body })); vi.advanceTimersByTime(150); });
  expect(document.querySelector(".agent-hover-card")).toBeNull();
  act(() => anchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))); await settle();
  expect(document.querySelector(".agent-hover-card")?.textContent).toContain("冷静而坚定"); expect(api.profile).toHaveBeenCalledTimes(1); expect(api.media).toHaveBeenCalledTimes(1);
});
it("refreshes the same UID on explicit retry and preserves the user-to-agent-to-user modal routing", async () => {
  act(() => root.render(<AgentProfileModal target={{ kind: "user", card: null }} onClose={() => {}} />));
  act(() => root.render(<AgentProfileModal target={{ kind: "agent", name: "洛仙", profile }} onClose={() => {}} />)); await settle();
  expect(document.querySelector(".agent-dossier")).not.toBeNull();
  act(() => root.render(<AgentProfileModal target={{ kind: "user", card: null }} onClose={() => {}} />));
  expect(document.body.textContent).toContain("这是你在故事世界里的化身"); expect(document.querySelector(".agent-dossier")).toBeNull();
  // A previously failed lazy read can be explicitly retried, without waiting for another hover.
  api.profile.mockRejectedValueOnce(new Error("暂不可读"));
  act(() => root.render(<AgentHoverCard uid="luo" name="洛仙" onOpenProfile={() => {}} />));
  act(() => document.querySelector(".agent-hover-anchor")!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))); await settle();
  expect(document.querySelector(".agent-hover-card [role=alert]")).not.toBeNull();
  await click("重试"); await settle(); expect(document.querySelector(".agent-hover-persona")?.textContent).toBe("冷静而坚定"); expect(api.profile).toHaveBeenCalledTimes(2);
});
it("shows an existing valid image when the gallery has no primary without changing the library", async () => {
  const library = { ...media, primaryMediaId: null, media: [{ ...media.media[0], id: 8, url: null, isPrimary: false }, ...media.media.map(item => ({ ...item, isPrimary: false }))] };
  act(() => root.render(<AgentDossier uid="luo" name="洛仙" profile={profile} media={library} onClose={() => {}} />)); await settle();
  expect(document.querySelector(".agent-dossier-head img")?.getAttribute("src")).toBe("/luo.png");
  expect(library.primaryMediaId).toBeNull(); expect(library.media.some(item => item.isPrimary)).toBe(false); expect(api.generate).not.toHaveBeenCalled();
});
