// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PosterData, PosterTemplateId, WorkShareGraph } from "./api";
import { buildPosterDocument, buildBookPosterDocument, eligibleTemplates, eligibleBookTemplates, pickRandomTemplate, posterLandingTemplate, posterQrSvg } from "./share-poster";
import { posterGraphSvg } from "./share-poster-graph";

const data: PosterData = { title: "长明灯：我靠道侣共享寿元", author: null, creatorName: "分享者", summary: "", tags: [], reuseCount: 0, totalEntities: 12, stats: [{ value: "12", label: "张 · 智能体卡" }, { value: "12345", label: "tokens · 全本深读" }], characters: [], lead: null };
const graph: WorkShareGraph = { nodes: [{ id: "a", name: "主角", kind: "character" }, { id: "b", name: "师父", kind: "character" }, { id: "c", name: "未关联", kind: "location" }], edges: [{ source: "a", target: "b", label: "师徒" }], capturedAt: "2026-09-27" };
const rich: PosterData = { ...data, lead: { name: "一个很长的人物名字", metaLine: "角色", fields: [{ label: "性格", value: "温和但有主见" }, { label: "目标", value: "找到故乡" }, { label: "冲突", value: "旧事与新生" }], relations: [] } };
const shareUrl = "https://example.com/share/decon/abc123?template=a&from=poster";
beforeEach(() => vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "rgb(33, 27, 22)" })));
afterEach(() => vi.unstubAllGlobals());

it("only selects templates supported by actual content, never the retired pool", () => {
  expect(eligibleTemplates(data)).toEqual(["editorial", "premiere"]);
  expect(eligibleTemplates({ ...data, lead: { name: "角色", metaLine: "", fields: ["权重", "类型", "性别", "年龄"].map(label => ({ label, value: "存在" })), relations: [{ name: "A", category: "" }, { name: "B", category: "" }] } })).not.toContain("character");
  expect(eligibleTemplates(rich, graph)).toEqual(["editorial", "premiere", "world-map", "character"]);
  expect(eligibleBookTemplates()).toEqual(["editorial", "premiere"]);
  expect(eligibleBookTemplates(graph)).toContain("world-map");
  expect(pickRandomTemplate(rich, graph, () => 0.99)).toBe("character");
});

it.each(["editorial", "world-map", "character", "premiere"] as PosterTemplateId[])("keeps complete long titles and embeds a QR in %s", id => {
  const title = "回归验收星海旧案纪事长篇全卷终章后记终审";
  const host = document.createElement("div");
  host.innerHTML = buildPosterDocument({ ...rich, title }, id, { shareUrl, graph });
  expect(host.querySelector("[data-poster-title]")?.textContent).toBe(title);
  expect(host.querySelectorAll("[data-share-qr]")).toHaveLength(1);
  expect(host.textContent).toContain("焚诀");
  expect(host.textContent).not.toMatch(/BURN ART|焚决|TOKENS|分账/);
  expect(posterLandingTemplate[id]).toMatch(/^[abc]$/);
});

it("escapes user content and rejects unsupported templates or non-web links", () => {
  const html = buildPosterDocument({ ...data, title: "<script>alert(1)</script>" }, "editorial", { shareUrl });
  expect(html).toContain("&lt;script&gt;");
  expect(() => buildPosterDocument(data, "world-map", { shareUrl })).toThrow();
  expect(() => posterQrSvg("javascript:alert(1)")).toThrow();
  expect(posterQrSvg(shareUrl)).not.toEqual(posterQrSvg(shareUrl.replace("template=a", "template=b")));
});

it("renders all graph nodes without creating connections for isolates or mutating input", () => {
  const before = JSON.stringify(graph);
  const host = document.createElement("div"); host.innerHTML = posterGraphSvg(graph);
  expect(host.querySelectorAll("[data-entity]")).toHaveLength(3);
  expect(host.querySelectorAll("path")).toHaveLength(1);
  expect(host.textContent).toContain("未关联实体 · 1");
  expect(JSON.stringify(graph)).toBe(before);
});

it("shows true zero progress and the complete original title without inventing an excerpt", () => {
  const html = buildBookPosterDocument({ title: data.title, genre: "", chaptersWritten: 0, targetChapters: 100, totalWords: 0, agentCount: 0, creatorName: "" }, "premiere", { shareUrl });
  const host = document.createElement("div"); host.innerHTML = html;
  expect(host.querySelector("[data-poster-title]")?.textContent).toBe(data.title);
  expect(host.textContent).toContain("0已写章节");
  expect(host.textContent).not.toContain("精彩片段");
});
