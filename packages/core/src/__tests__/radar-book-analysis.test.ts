import { mkdir, mkdtemp, rm, writeFile } from "../state/book-fs.js";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { TrendSnapshot } from "../tianmo/model.js";
import {
  BookMarketProfileBuilder,
  type BookMarketProfileExtractor,
} from "../radar/book-market-profile.js";
import {
  BookMarketRadarAnalyzer,
  type BookMarketRadarAgent,
} from "../radar/analyzer.js";
import { bookFs } from "../state/book-fs.js";

const now = "2026-07-25T02:00:00.000Z";

function snapshot(id: string, title: string, category: string): TrendSnapshot {
  return {
    id,
    scheduledAt: now,
    coverage: 1,
    sourceHealth: [{ sourceId: "fixture", status: "healthy", latencyMs: 1, consecutiveFailures: 0 }],
    items: [{
      id: `${id}-event`,
      sourceId: "fixture",
      sourceUrl: `https://fixture.example/${id}`,
      title,
      summary: `${category}读者热度上升`,
      capturedAt: now,
      rank: 1,
      heat: 9_000,
      contentSha256: createHash("sha256").update(id).digest("hex"),
    }],
  };
}

describe("current-book market radar", () => {
  it("builds the profile from persisted book evidence instead of model knowledge", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-radar-book-"));
    try {
      const bookDir = join(root, "books", "rain-ledger");
      await bookFs.mkdir(join(bookDir, "story", "outline"), { recursive: true });
      await bookFs.mkdir(join(bookDir, "chapters"), { recursive: true });
      await bookFs.writeFile(join(bookDir, "book.json"), JSON.stringify({
        id: "rain-ledger",
        title: "雨城账簿",
        platform: "qidian",
        genre: "weird-mystery",
        status: "active",
        targetChapters: 200,
        chapterWordCount: 3_000,
        createdAt: now,
        updatedAt: now,
      }), "utf-8");
      await bookFs.writeFile(join(bookDir, "story", "synopsis.md"), "# 雨城账簿\n\n失忆记账人追查被城市收走的姓名。", "utf-8");
      await bookFs.writeFile(join(bookDir, "story", "outline", "story_frame.md"), "# 主线\n\n规则怪谈、身份追索、城市秘史。", "utf-8");
      await bookFs.writeFile(join(bookDir, "chapters", "0001-雨夜.md"), "# 第一章 雨夜\n\n主角发现账簿会抹去持有人的姓名。", "utf-8");
      const extract = vi.fn<BookMarketProfileExtractor["extract"]>(async (input) => {
        expect(input.evidence.map((item) => item.sourcePath)).toEqual([
          "db:book",
          "story/synopsis.md",
          "story/outline/story_frame.md",
          "chapters/0001-雨夜.md",
        ]);
        expect(input.evidence.map((item) => item.content).join("\n")).toContain("账簿会抹去持有人的姓名");
        return {
          tags: ["规则怪谈", "身份谜题"],
          audience: ["悬疑升级流读者"],
          premise: "失忆记账人追查被城市收走的姓名。",
          differentiators: ["账簿抹名规则", "城市身份税"],
          recentDirection: "主角刚发现账簿的抹名代价。",
        };
      });

      const profile = await new BookMarketProfileBuilder({ extract }).build(root, "rain-ledger");

      expect(profile).toMatchObject({
        bookId: "rain-ledger",
        title: "雨城账簿",
        platform: "qidian",
        genres: ["weird-mystery"],
        tags: ["规则怪谈", "身份谜题"],
        evidencePaths: [
          "db:book",
          "story/synopsis.md",
          "story/outline/story_frame.md",
          "chapters/0001-雨夜.md",
        ],
      });
      expect(extract).toHaveBeenCalledTimes(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails when the book has no readable synopsis, outline, focus, or chapter evidence", async () => {
    const root = await mkdtemp(join(tmpdir(), "skoob-radar-book-"));
    try {
      const bookDir = join(root, "books", "empty-book");
      await bookFs.mkdir(bookDir, { recursive: true });
      await bookFs.writeFile(join(bookDir, "book.json"), JSON.stringify({
        id: "empty-book",
        title: "空书",
        platform: "other",
        genre: "other",
        status: "incubating",
        targetChapters: 10,
        chapterWordCount: 3_000,
        createdAt: now,
        updatedAt: now,
      }), "utf-8");
      const extractor: BookMarketProfileExtractor = {
        async extract() {
          throw new Error("extractor must not run without evidence");
        },
      };
      await expect(new BookMarketProfileBuilder(extractor).build(root, "empty-book"))
        .rejects.toThrow(/readable story evidence/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("changes the analysis with the snapshot and preserves item-level evidence", async () => {
    const profile = {
      bookId: "rain-ledger",
      title: "雨城账簿",
      platform: "qidian" as const,
      genres: ["weird-mystery"],
      tags: ["规则怪谈"],
      premise: "失忆记账人追查姓名税。",
      audience: ["悬疑读者"],
      differentiators: ["账簿抹名"],
      recentDirection: "身份代价升级。",
      evidencePaths: ["db:book", "story/synopsis.md"],
    };
    const agent: BookMarketRadarAgent = {
      async analyze(input) {
        const trend = input.snapshot.items[0]!;
        const crowded = trend.title.includes("规则怪谈");
        return {
          marketSummary: crowded ? "规则怪谈拥挤，身份机制仍有差异。" : "科幻热潮与本书方向错位。",
          marketFit: crowded ? 0.82 : 0.24,
          saturation: crowded ? 0.91 : 0.18,
          differentiation: ["账簿抹名"],
          risks: crowded ? ["同类供给拥挤"] : ["热点错位"],
          evidenceItemIds: [trend.id],
          recommendations: [{
            platform: "qidian",
            genre: "weird-mystery",
            concept: crowded ? "强化身份税" : "保持主线，不追逐科幻热点",
            confidence: crowded ? 0.82 : 0.65,
            reasoning: `依据 ${trend.title}`,
            benchmarkTitles: [trend.title],
            evidenceItemIds: [trend.id],
          }],
        };
      },
    };
    const analyzer = new BookMarketRadarAnalyzer(agent, { now: () => new Date(now) });

    const crowded = await analyzer.analyze(profile, snapshot("rules", "规则怪谈新书集中爆发", "悬疑"), new AbortController().signal);
    const adjacent = await analyzer.analyze(profile, snapshot("space", "太空歌剧进入热榜", "科幻"), new AbortController().signal);

    expect(crowded).toMatchObject({
      bookId: profile.bookId,
      trendSnapshotId: "rules",
      marketFit: 0.82,
      saturation: 0.91,
      evidenceItemIds: ["rules-event"],
    });
    expect(adjacent).toMatchObject({
      bookId: profile.bookId,
      trendSnapshotId: "space",
      marketFit: 0.24,
      evidenceItemIds: ["space-event"],
    });
    expect(crowded.marketSummary).not.toBe(adjacent.marketSummary);
  });

  it("rejects evidence IDs and benchmark titles that are absent from the snapshot", async () => {
    const current = snapshot("rules", "规则怪谈新书集中爆发", "悬疑");
    const agent: BookMarketRadarAgent = {
      async analyze() {
        return {
          marketSummary: "伪造分析",
          marketFit: 0.8,
          saturation: 0.8,
          differentiation: [],
          risks: [],
          evidenceItemIds: ["invented-event"],
          recommendations: [{
            platform: "qidian",
            genre: "weird-mystery",
            concept: "伪造建议",
            confidence: 0.8,
            reasoning: "没有证据",
            benchmarkTitles: ["不存在的作品"],
            evidenceItemIds: ["invented-event"],
          }],
        };
      },
    };
    const profile = {
      bookId: "rain-ledger", title: "雨城账簿", platform: "qidian" as const,
      genres: ["weird-mystery"], tags: [], premise: "姓名税", audience: [],
      differentiators: ["账簿抹名"], recentDirection: "查账", evidencePaths: ["db:book", "story/synopsis.md"],
    };

    await expect(new BookMarketRadarAnalyzer(agent).analyze(profile, current, new AbortController().signal))
      .rejects.toThrow(/invented-event|不存在的作品/u);
  });
});
