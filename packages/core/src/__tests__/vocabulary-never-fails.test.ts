/**
 * 校验只挡「不能进 Cypher 的字符串」，**永远不因此让拆书失败或丢数据**。
 *
 * 这是条产品底线：拆一本书要跑几小时，用户不会接受「模型说了个新词，所以你这本书废了」。
 * 校验的职责是安全边界（关系类型要拼进 Cypher 边标签，Cypher 不支持参数化边标签），
 * 不是替业务决定这条边该不该存在。不认识就降级，不是拒绝。
 *
 * 2026-09-21 实测踩过一次反面教材：`graph-builder` 对不在受控词表内的类型
 * 直接 `continue` 跳过，而 `DISCOVERED_RELATION` 本身就不在词表里（它是兜底
 * 类型，不是一个「类型」）——于是一本书导出成模板再导回来，所有兜底边全没了，
 * 只留一行 warn。
 */
import { describe, it, expect, afterEach } from "vitest";
import {
  learnVocabularyType, controlledNameFromCode, displayLabelFor, setVocabulary,
  RELATION_TYPE_NAME_RE,
} from "../tianwang/vocabulary.js";
import { normalizeRelationType } from "../tianwang/masters.js";
import { __setPoolForTest } from "../db/pool.js";

afterEach(() => { setVocabulary(undefined); __setPoolForTest(null); });

describe("学不会也不能出事", () => {
  it("模型没给 code —— 静默跳过，不抛", async () => {
    await expect(learnVocabularyType({ kind: "relation", raw: "某说法" })).resolves.toBeUndefined();
  });

  it("code 形状不合法 —— 返回 undefined，不抛", async () => {
    for (const bad of ["a`]->() DETACH DELETE n //", "1Start", "", "   ", "带空格 的"]) {
      await expect(learnVocabularyType({ kind: "relation", raw: "x", code: bad }), bad)
        .resolves.toBeUndefined();
    }
  });

  it("数据库不可用 —— 返回 undefined，不抛（拆书继续，只是少学一个词）", async () => {
    __setPoolForTest({ query: async () => { throw new Error("db down"); } } as never);
    await expect(learnVocabularyType({ kind: "relation", raw: "共享梦境", code: "DreamLinked" }))
      .resolves.toBeUndefined();
  });

  it("库里写入撞约束 —— 同样吞掉，不让它冒到拆书链路上", async () => {
    __setPoolForTest({
      query: async () => { throw new Error('violates check constraint "..._name_shape"'); },
    } as never);
    await expect(learnVocabularyType({ kind: "relation", raw: "x", code: "DreamLinked" }))
      .resolves.toBeUndefined();
  });
});

describe("学不会时的兜底路径仍然可用", () => {
  it("DISCOVERED_RELATION 的形状本身是合法的 —— 降级后照样能进 Cypher", () => {
    // 降级目标自己过不了校验的话，兜底路径就是死路。
    expect(RELATION_TYPE_NAME_RE.test("DISCOVERED_RELATION")).toBe(true);
  });

  it("归一认不出来返回 undefined，而不是抛 —— 调用方才有机会兜底", () => {
    expect(normalizeRelationType("共享梦境")).toBeUndefined();
    expect(normalizeRelationType("", "")).toBeUndefined();
    expect(normalizeRelationType(undefined as never)).toBeUndefined();
  });
});

describe("code → 受控名的转换", () => {
  it("关系名转成 Cypher 能用的形状", () => {
    expect(controlledNameFromCode("relation", "DreamLinked")).toBe("DREAM_LINKED");
    expect(controlledNameFromCode("relation", "ALLIED_WITH")).toBe("ALLIED_WITH");
    expect(controlledNameFromCode("relation", "Dream Linked")).toBe("DREAM_LINKED");
  });

  it("实体名保持驼峰", () => {
    expect(controlledNameFromCode("entity", "DreamEcho")).toBe("DreamEcho");
    expect(controlledNameFromCode("entity", "Dream Echo")).toBe("DreamEcho");
  });

  it("转换不出合法形状就返回 undefined，绝不硬塞进 Cypher", () => {
    for (const bad of ["", "   ", "1Start", "`backtick`", "-dash"]) {
      expect(controlledNameFromCode("relation", bad), bad).toBeUndefined();
    }
  });
});

describe("displayLabels 解析容错", () => {
  const raw = "共享梦境";
  it("各种畸形输入都只返回 undefined，不抛", () => {
    for (const bad of [null, undefined, {}, { displayLabels: null }, { displayLabels: "x" },
                       { displayLabels: [null, 1, "x"] },
                       { displayLabels: [{ dimension: "relationship" }] },          // 没有 code
                       { displayLabels: [{ dimension: "genre", code: "X", zh: raw }] }]) {
      expect(displayLabelFor(bad, ["relationship"], raw)).toBeUndefined();
    }
  });

  it("code / zh / en 任一对得上就能关联 —— 提示词就是这么要求的", () => {
    for (const key of ["code", "zh", "en"] as const) {
      const entry = { dimension: "relationship", code: "X", zh: "y", en: "z", [key]: raw };
      expect(displayLabelFor({ displayLabels: [entry] }, ["relationship"], raw)?.dimension)
        .toBe("relationship");
    }
  });
});
