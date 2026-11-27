/**
 * 字段登记表测试 —— 重点是**漂移门**。
 *
 * 登记表是契约的单一来源，但 zod schema 仍是手写的。这条测试钉住两者：
 * schema 多一个键、少一个键、或键名对不上，这里当场红。
 * 没有这道门，登记表就只是第九份手抄。
 */
import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  CHAPTER_CARD_FIELDS, chapterCardPromptDoc, chapterCardExampleJson,
  chapterCardFieldKeys, chapterCardPersistence, chapterCardReadColumns,
} from "../tianwang/card-contract.js";
import { TianwangChapterCardDraftSchema, TianwangChapterCardBatchDraftSchema } from "../tianwang/deconstructor.js";

describe("漂移门：登记表 ↔ zod schema", () => {
  it("键集合一致——schema 加了字段没登记、或登记了没进 schema，都在这里红", () => {
    const schemaKeys = Object.keys(
      (TianwangChapterCardDraftSchema as z.ZodObject<z.ZodRawShape>).shape,
    ).sort();
    const registryKeys = [...chapterCardFieldKeys()].sort();
    expect(schemaKeys).toEqual(registryKeys);
  });
});

describe("提示词生成", () => {
  it("每个字段都有说明——模型没被告知的字段就是不会填的字段（hooks 案）", () => {
    const doc = chapterCardPromptDoc();
    for (const field of CHAPTER_CARD_FIELDS) {
      expect(doc.some((line) => line.startsWith(`${field.key}`) || line.includes(`${field.key}：`) || line.includes(`${field.key}.`)))
        .toBe(true);
    }
  });

  it("示例 JSON 合法，且 hooks 示例非空——示例即模板，空数组会教出空数组", () => {
    const parsed = JSON.parse(chapterCardExampleJson()) as { cards: Array<Record<string, unknown>> };
    const card = parsed.cards[0]!;
    expect(Array.isArray(card.hooks) && (card.hooks as unknown[]).length > 0).toBe(true);
    expect(card.chapterNodeId).toBe("chapter-id");
    // 示例本身必须过 schema（Batch 变体，含 chapterNodeId）——
    // 不合法的示例会教模型产出不合法的输出
    const check = TianwangChapterCardBatchDraftSchema.safeParse(card);
    expect(check.success).toBe(true);
  });
});

describe("落库生成", () => {
  it("SET 子句覆盖全部持久化列，foreshadow 拆成两列", () => {
    const { setClause } = chapterCardPersistence("c");
    for (const column of [
      "summary", "events", "state_changes", "purpose", "next_bridge", "hooks",
      "reader_rewards", "rhythm", "hook_type", "climax_level", "place",
      "time_jump", "foreshadow_planted", "foreshadow_paid",
    ]) {
      expect(setClause).toContain(`c.${column} = $`);
    }
    // 特殊字段不落列
    expect(setClause).not.toContain("appearances");
    expect(setClause).not.toContain("evidence");
  });

  it("参数装配：嵌套字段取到路径值，缺省字段落默认值", () => {
    const { params } = chapterCardPersistence();
    const out = params({
      summary: "摘要", hooks: ["钩子"],
      foreshadow: { planted: ["玉佩"], paidOff: [] },
    });
    expect(out.summary).toBe("摘要");
    expect(out.hooks).toEqual(["钩子"]);
    expect(out.foreshadow_planted).toEqual(["玉佩"]);
    expect(out.foreshadow_paidOff).toEqual([]);
    // 没给的字段有默认值，不是 undefined——undefined 会让 Neo4j 抛参数错误
    expect(out.purpose).toBe("");
    expect(out.timeJump).toBe(false);
    expect(out.events).toEqual([]);
  });

  it("回读列与登记表同名——weaver 直接 spread 行对象即可", () => {
    const cols = chapterCardReadColumns("c");
    expect(cols).toContain("AS summary");
    expect(cols).toContain("AS hooks");
    expect(cols).toContain("AS purpose");
    expect(cols).toContain("AS foreshadow_planted");
  });
});
