/**
 * 二创里的母本角色 = 分身模型：主身（母本卡）不动，每本二创书在它下面长一个分身。
 * 同人 / 续作建书即分身进名册（带原作记忆）；魔改 / 融合按 prototype 挂到原型下；原创只参考。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const agents = new Map<string, Record<string, unknown>>();
const parents = new Map<string, string>();
const extras = new Map<string, Record<string, unknown>>();
const readBookRealmLadders = vi.fn(async () => null);
const writeBookRealmLadders = vi.fn(async () => {});
const sourceLadders = { ladders: [{ name: "巫师", ranks: [] }], source: "extracted" };
const record = (uid: string, name: string, extra: Record<string, unknown> = {}) => ({
  uid, name, agentType: "protagonist", kind: "character", tier: "major", plotWeight: 90,
  persona: `${name}的人设`, bio: "", appearance: "", goal: "", conflict: "", abilities: "", relationships: "与师兄不和",
  growth: "", flowTags: [], profileExtra: extra, origin: "book:mother",
});

vi.mock("@skoob/core/db", () => ({
  listBookCast: async (graphId: string) => graphId === "mother" ? [
    { ...record("concept", "高权重功法"), kind: "concept", plotWeight: 100 },
    record("m1", "林凡", { memoryDigest: { version: 1, runIds: ["r1"], stats: { runs: 1 } } }),
    { ...record("m2", "路人"), tier: "minor", plotWeight: 10 },
  ] : [],
  listAgents: async () => [],
  agentUid: (origin: string, name: string) => `${origin}:${name}`,
  getAgent: async (uid: string) => agents.has(uid) ? { ...agents.get(uid), profileExtra: { ...(extras.get(uid) ?? {}) } } : null,
  setAgentParent: async (uid: string, parentUid: string) => { parents.set(uid, parentUid); },
  setAgentProfileExtraKey: async (uid: string, key: string, value: unknown) => { extras.set(uid, { ...(extras.get(uid) ?? {}), [key]: value }); },
}));
vi.mock("@skoob/core", () => ({
  readBookRealmLadders: (...args: unknown[]) => readBookRealmLadders(...args as []),
  writeBookRealmLadders: (...args: unknown[]) => writeBookRealmLadders(...args as []),
  readAgentMemoryDigest: (extra: Record<string, unknown> | undefined) => (extra?.memoryDigest as Record<string, unknown> | undefined) ?? null,
}));
vi.mock("./novel-source-service.js", () => ({
  readNovelSourceRealmLadders: async () => sourceLadders,
  novelSkillService: () => ({ locate: async () => ({ skill: { name: "斗破 Skill" }, locator: { graphId: "mother" } }) }),
}));
vi.mock("./book-source-template.js", () => ({
  readBookSourceTemplates: async () => [{ templateSlug: "novel-source-mother-abc", mode: "remold-policy" }],
}));

import { branchSourceCastIntoBook, inheritSourceRealmLadder, inheritsCast, linkPrototype, remixModeOf, renderSourceCast, readSourceCasts } from "./remix-branches.js";

beforeEach(() => { agents.clear(); parents.clear(); extras.clear(); readBookRealmLadders.mockReset().mockResolvedValue(null); writeBookRealmLadders.mockClear(); });

describe("二创模式", () => {
  it("魔改默认继承母本天梯，与是否继承角色无关；已有目标天梯不覆盖", async () => {
    expect(await inheritSourceRealmLadder("new", ["novel-source-mother-abc", "remold-policy"])).toBe(true);
    expect(writeBookRealmLadders).toHaveBeenCalledWith("new", expect.objectContaining({ ladders: sourceLadders.ladders, source: "inherited" }));
    readBookRealmLadders.mockResolvedValueOnce(sourceLadders as never);
    writeBookRealmLadders.mockClear();
    expect(await inheritSourceRealmLadder("new", ["novel-source-mother-abc", "remold-policy"])).toBe(false);
    expect(writeBookRealmLadders).not.toHaveBeenCalled();
    expect(await inheritSourceRealmLadder("new", ["novel-source-mother-abc", "mixed-policy"])).toBe(false);
  });
  it("从 templateIds 读模式；同人与续作继承原作角色", () => {
    expect(remixModeOf(["novel-source-x", "fanfic-policy"])).toBe("fanfic");
    expect(remixModeOf(["novel-source-x"])).toBeNull();
    expect(inheritsCast("sequel")).toBe(true);
    expect(inheritsCast("remold")).toBe(false);
  });
});

describe("同人 / 续作：建书即分身进名册", () => {
  it("只取主要角色；分身挂到主身下、记录来源、继承原作记忆；重复调用幂等", async () => {
    const upserted: string[] = [];
    const upsertAgents = vi.fn(async (bookId: string, cards: ReadonlyArray<{ name: string }>) => {
      for (const card of cards) { agents.set(`book:${bookId}:${card.name}`, record(`book:${bookId}:${card.name}`, card.name)); upserted.push(card.name); }
    });
    expect(await branchSourceCastIntoBook("new", ["novel-source-mother-abc", "fanfic-policy"], upsertAgents)).toBe(1);
    expect(upserted).toEqual(["林凡"]);
    expect(parents.get("book:new:林凡")).toBe("m1");
    expect(extras.get("book:new:林凡")?.branch).toMatchObject({ fromUid: "m1", fromBook: "mother", fromTitle: "斗破", mode: "fanfic" });
    expect(extras.get("book:new:林凡")?.memoryDigest).toMatchObject({ runIds: ["r1"] });
    expect(await branchSourceCastIntoBook("new", ["novel-source-mother-abc", "fanfic-policy"], upsertAgents)).toBe(0);
  });

  it("魔改不在建书时复制", async () => {
    const upsertAgents = vi.fn();
    expect(await branchSourceCastIntoBook("new", ["novel-source-mother-abc", "remold-policy"], upsertAgents)).toBe(0);
    expect(upsertAgents).not.toHaveBeenCalled();
  });
});

describe("魔改 / 融合：按 prototype 挂到原型下", () => {
  it("写了原型名的新卡成为原型的分身；魔改不继承原作记忆", async () => {
    agents.set("book:new:萧炎", record("book:new:萧炎", "萧炎"));
    expect(await linkPrototype("new", "book:new:萧炎", "林凡")).toBe(true);
    expect(parents.get("book:new:萧炎")).toBe("m1");
    expect(extras.get("book:new:萧炎")?.branch).toMatchObject({ mode: "remold", fromName: "林凡" });
    expect(extras.get("book:new:萧炎")?.memoryDigest).toBeUndefined();
    expect(await linkPrototype("new", "book:new:萧炎", "不存在的人")).toBe(false);
  });
});

describe("母本角色名册（进世界观 / 角色步骤）", () => {
  it("按模式给不同说法；魔改要求写 prototype", async () => {
    const casts = await readSourceCasts(["novel-source-mother-abc"]);
    expect(renderSourceCast(casts, "fanfic")).toContain("已作为分身进入本书名册");
    const remold = renderSourceCast(casts, "remold");
    expect(remold).toContain("prototype");
    expect(remold).toContain("林凡（protagonist，权重 90）");
    expect(remold).not.toContain("路人");
    expect(renderSourceCast(casts, null)).toBe("");
  });
});
