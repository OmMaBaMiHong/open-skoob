import { mkdtemp, rm } from "node:fs/promises";
import { bookFs } from "@skoob/core";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  STYLE_EXAMPLES_MARKER, SOURCE_STYLE_GUIDE_MARKER, mountSourceInheritance,
} from "./source-style-guide.js";
import {
  detectRecitation, distillStyleAsset, generateDeconstructionStyleAsset, pickStyleSamples,
} from "./style-asset.js";
import type { AuditGraphPort } from "./deconstruction-audit.js";

vi.mock("@skoob/core", async (importOriginal) => ({ ...(await importOriginal<object>()), chatCompletion: vi.fn() }));
vi.mock("@skoob/core/db", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  upsertCapability: vi.fn(),
  subscribeCapability: vi.fn(),
  readSourceRow: vi.fn(),
  query: vi.fn(),
}));
vi.mock("./deconstruction-record.js", () => ({ findPublishedSkillId: vi.fn(async () => "novel-source-doupo-abcdef123456") }));
vi.mock("./novel-source-service.js", () => ({
  novelSkillService: vi.fn(() => ({
    readEvidence: vi.fn(async (_req: { offset: number; maxCharacters: number }) =>
      ({ found: true, totalCharacters: 5_000, text: "「等着，我会一步步站回去。」他压低声音，指节抵在桌沿。" })),
  })),
}));

import { chatCompletion } from "@skoob/core";
import { upsertCapability, subscribeCapability, readSourceRow } from "@skoob/core/db";
import { findPublishedSkillId } from "./deconstruction-record.js";

const chatMock = vi.mocked(chatCompletion);
const upsertMock = vi.mocked(upsertCapability);
const subscribeMock = vi.mocked(subscribeCapability);
const readSourceRowMock = vi.mocked(readSourceRow);
const findPublishedMock = vi.mocked(findPublishedSkillId);

const graph: AuditGraphPort = {
  async executeRead<T>(cypher: string): Promise<T[]> {
    if (cypher.includes("coalesce(g.style")) {
      return [{ style: JSON.stringify({ perspective: "第三人称限知", proseRhythm: "短句快切" }) }] as T[];
    }
    if (cypher.includes("GoldenThree")) {
      return [{ report: JSON.stringify({ openingApproach: "废柴开局", observations: [{ dimension: "金手指", finding: "第一章就出声", chapter: 1 }], cautions: [] }) }] as T[];
    }
    if (cypher.includes("count(c)")) return [{ n: 3 }] as T[];
    return [] as T[];
  },
};

const sampleText = "斗之力，三段！".repeat(400) + "\n" + "三十年河东，三十年河西，莫欺少年穷！".repeat(300);

const cleanGuide = [
  "## 风格概述",
  "短句快切、宣言式爽点推进的热血男频文风。",
  "## 核心特点",
  "- 叙事视角：第三人称限知",
  "- 语言风格：短句快切",
  "- 对话特点：宣言与口号式对白",
  "- 描写手法：白描推进",
  "## 特色表达",
  "- 宣言句式",
  "- 规则外显",
  "## 写作示例",
  "### 推荐写法",
  "「等着，我会一步步站回去。」",
  "### 避免写法",
  "长句缠绕的抒情段落。",
  "## 注意事项",
  "- 每章至少一个爽点。",
].join("\n");

describe("style asset", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
    vi.clearAllMocks();
    // 真实现返回 Promise；裸 vi.fn() 返回 undefined 会让代码里的 .catch() 炸掉。
    subscribeMock.mockResolvedValue(undefined);
    readSourceRowMock.mockResolvedValue(null);
    findPublishedMock.mockResolvedValue("novel-source-doupo-abcdef123456");
  });

  it("samples long text into three segments and keeps short text whole", () => {
    expect(pickStyleSamples("太短了")).toEqual(["太短了"]);
    const long = "字".repeat(10_000);
    const samples = pickStyleSamples(long);
    expect(samples).toHaveLength(3);
    expect(samples.every(s => s.length <= 2_400 + 1)).toBe(true);
  });

  it("flags recitation only for long verbatim overlap, not shared short phrases", () => {
    const samples = [sampleText];
    expect(detectRecitation(cleanGuide, samples)).toBeNull();
    // 「斗之力，三段！」7 字 ×8 = 56 字连续照抄，远超 30 字窗口。
    expect(detectRecitation(`分析：作者善用排比。原文如：${"斗之力，三段！".repeat(8)}这就是典型的……`, samples)).toBeTruthy();
    expect(detectRecitation("「等着，我会一步步站回去。」", samples)).toBeNull();
  });

  it("distills a style asset and retries once on recitation before surfacing failure", async () => {
    upsertMock.mockResolvedValue("42");
    const client = {} as Parameters<typeof chatCompletion>[0];
    chatMock.mockResolvedValueOnce({ content: cleanGuide });
    const ok = await distillStyleAsset({ userId: "u1", name: "热血快切", text: sampleText, client, model: "test-model" });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.retries).toBe(0);
    expect(upsertMock).toHaveBeenCalledOnce();
    const input = upsertMock.mock.calls[0]![0] as { subtype: string; files: Array<{ path: string; content: string }> };
    expect(input.subtype).toBe("style");
    expect(input.files[0]!.path).toBe("SKILL.md");
    expect(input.files[0]!.content).toContain("## 风格概述");
    expect(input.files[0]!.content).not.toContain("斗之力，三段！斗之力");
    expect(subscribeMock).toHaveBeenCalledWith(expect.objectContaining({ userId: "u1", assetId: "42" }));

    // 复述一次 → 纠偏重试成功
    chatMock.mockReset();
    const recited = `${"斗之力，三段！".repeat(50)}\n## 风格概述\n短句文风。\n## 核心特点\n- 叙事视角：限知`;
    chatMock.mockResolvedValueOnce({ content: recited }).mockResolvedValueOnce({ content: cleanGuide });
    const retried = await distillStyleAsset({ userId: "u1", name: "热血快切", text: sampleText, client, model: "m" });
    expect(retried.ok).toBe(true);
    if (retried.ok) expect(retried.retries).toBe(1);
    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(chatMock.mock.calls[1]![2][1]!.content).toContain("复述或转写了原文");

    // 两次都复述 → 如实失败，不无限重试
    chatMock.mockReset();
    chatMock.mockResolvedValue({ content: recited });
    const failed = await distillStyleAsset({ userId: "u1", name: "热血快切", text: sampleText, client, model: "m" });
    expect(failed.ok).toBe(false);
    expect(chatMock).toHaveBeenCalledTimes(2);
  });

  it("generates a style asset from a deconstruction profile and records the owner", async () => {
    upsertMock.mockResolvedValue("7");
    readSourceRowMock.mockResolvedValue({ ownerUserId: "owner-1" } as never);
    const result = await generateDeconstructionStyleAsset({ graph, root: "/tmp/x", slug: "doupo", title: "斗破苍穹", sourceId: "src-1" });
    expect(result.assetId).toBe("7");
    expect(result.slug).toBe("style-doupo");
    const input = upsertMock.mock.calls[0]![0] as { creatorUserId: string | null; visibility: string; files: Array<{ path: string }> };
    expect(input.creatorUserId).toBe("owner-1");
    expect(input.visibility).toBe("private");
    expect(input.files.map(f => f.path)).toContain("references/examples.md");
    expect(subscribeMock).toHaveBeenCalledWith(expect.objectContaining({ userId: "owner-1" }));
  });

  it("mounts explicitly selected style assets into style_guide.md even without a mother book", async () => {
    const dir = await mkdtemp(join(tmpdir(), "style-mount-"));
    dirs.push(dir);
    const bookId = "book-1";
    const styleAssets = [{ slug: "style-rexue", title: "热血快切", body: "## 核心特点\n- 叙事视角：第三人称限知", examples: "> 「等着。」" }];
    const report = await mountSourceInheritance(bookId, [], { projectRoot: dir, graph, styleAssets });
    expect(report.styleGuide.status).toBe("written");
    const guide = await bookFs.readFile(join(dir, "books", bookId, "story", "style_guide.md"), "utf-8");
    expect(guide.startsWith(SOURCE_STYLE_GUIDE_MARKER)).toBe(true);
    expect(guide).toContain("## 风格资产：《热血快切》");
    expect(guide).toContain("第三人称限知");
    const examples = await bookFs.readFile(join(dir, "books", bookId, "story", "style_guide.examples.md"), "utf-8");
    expect(examples.startsWith(STYLE_EXAMPLES_MARKER)).toBe(true);
    expect(examples).toContain("《热血快切》表达例证");

    // 作者手写指南后不再覆盖
    const guidePath = join(dir, "books", bookId, "story", "style_guide.md");
    await bookFs.writeFile(guidePath, "我自己写的指南", "utf-8");
    const again = await mountSourceInheritance(bookId, [], { projectRoot: dir, graph, styleAssets });
    expect(again.styleGuide.status).toBe("skipped");
  });
});
