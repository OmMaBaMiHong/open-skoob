import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SimulationSeedSchema, createTianmoEntityAnalysis, bookFs } from "@skoob/core";
import { applyTianmoSeedToBook, buildTianmoStoryBrief } from "./tianmo-seed-application.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Tianmo seed application", () => {
  it("builds a readable closed-loop story brief", () => {
    const brief = buildTianmoStoryBrief(seed(), [{ title: "资格规则突变", sourceUrl: "https://news.example/event" }]);

    expect(brief).toContain("故事前提");
    expect(brief).toContain("公开目标：送达密函");
    expect(brief).toContain("隐藏目标：寻找失踪亲人");
    expect(brief).toContain("势力：守夜司");
    expect(brief).toContain("世界规则：午夜换证");
    expect(brief).toContain("升级触发器：钟声响起");
    expect(brief).toContain("[资格规则突变](https://news.example/event)");
  });

  it("persists provenance and appends one idempotent author-input section", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-seed-application-"));
    roots.push(root);
    // applyTianmoSeedToBook 走门面（books/ 段 → 持久层），种子必须经同一扇门写入。
    const storyDir = join(root, "books", "在写作品", "story");
    // 门面下「书存在」= 持久层里有 book.json。
    await bookFs.writeFile(join(root, "books", "在写作品", "book.json"), JSON.stringify({ id: "在写作品", title: "在写作品" }));
    await bookFs.writeFile(join(storyDir, "current_focus.md"), "# 当前聚焦\n\n推进主线。\n");
    const input = {
      projectRoot: root,
      bookId: "在写作品",
      seed: seed(),
      evidence: [{ title: "资格规则突变", sourceUrl: "https://news.example/event" }],
    };

    const first = await applyTianmoSeedToBook(input);
    const second = await applyTianmoSeedToBook(input);
    const focus = await bookFs.readFile(join(storyDir, "current_focus.md"), "utf-8");
    const artifact = await bookFs.readFile(first.artifactPath, "utf-8");

    expect(first.applied).toBe(true);
    expect(second.applied).toBe(false);
    expect(focus.match(/TIANMO-SEED seed:night-rule START/g)).toHaveLength(1);
    expect(focus).toContain("完整灵感资产：story/inspirations/seed-night-rule.md");
    expect(artifact).toContain("隐藏目标：寻找失踪亲人");
    expect(artifact).toContain("https://news.example/event");
  });
});

function seed() {
  return SimulationSeedSchema.parse({
    id: "seed:night-rule",
    sourceClusterId: "signal:night-rule",
    trendSnapshotIds: ["snapshot:one"],
    status: "approved",
    genre: "诡异悬疑",
    premise: "旧城的夜间通行规则突然反转。",
    incitingIncident: "全城凭证在午夜失效。",
    actors: [
      { id: "runner", role: "送信人", publicGoal: "送达密函", hiddenGoal: "寻找失踪亲人", resources: ["旧地图"], constraints: ["天亮前抵达"] },
      { id: "warden", role: "守夜人", publicGoal: "封锁街区", hiddenGoal: "掩盖旧案", resources: ["巡夜队"], constraints: ["不能公开真相"] },
    ],
    factions: ["守夜司"],
    locations: ["旧城", "钟楼"],
    rules: ["午夜换证"],
    triggers: ["钟声响起"],
    sourceEventIds: ["trend:one"],
    entityAnalysis: createTianmoEntityAnalysis("signal:night-rule", []),
    transformationReport: {
      quotesRemoved: 0,
      protectedTermHashes: [],
      industryShift: "夜行秩序",
      locationShift: "架空旧城",
      timeShift: "无名纪年",
      similarityScore: 0.01,
      similarityRisk: "low",
    },
    usageTokens: 40,
  });
}
