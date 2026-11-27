/**
 * 拆书流派挂载测试。
 *
 * 锁的是「书 → 流派」这条边的建立规则——它是流派专家团集群的地基：
 * 没有 HAS_GENRE 边，「流派能查到分类下所有书」就是一句前端文案。
 *
 * 之前断在哪：开卷师把流派判定写成 Graph 的文本属性就完了，不落 genre_id、
 * 不建边；启动期的 linkKnowledgeGraph 第 5 步只做精确文本匹配补漏，
 * 「都市高武」对上「urban-hero」这种英文 id 永远匹配不上。
 */
import { describe, it, expect } from "vitest";
import { linkDeconstructedBookGenre } from "./deconstruction-run.js";
import type { GraphWritePort } from "./deconstruction-masters.js";

interface FakeGraphState {
  /** Graph 节点的文本属性（开卷师写的）。 */
  readonly genre: string;
  readonly subGenre?: string;
  /** 图谱里已有的 Genre 节点（启动期从流派文件镜像进来）。 */
  readonly genres: ReadonlyArray<{ name: string; zhName: string }>;
}

function fakeGraph(state: FakeGraphState) {
  const writes: Array<{ cypher: string; params: Record<string, unknown> }> = [];
  const port: GraphWritePort = {
    executeWrite: async (cypher, params = {}) => { writes.push({ cypher, params }); return null; },
    executeRead: async <T,>(cypher: string, params?: Record<string, unknown>): Promise<T[]> => {
      if (cypher.includes("RETURN g.genre AS genre")) {
        return [{ genre: state.genre, subGenre: state.subGenre ?? "" }] as unknown as T[];
      }
      if (cypher.includes("MATCH (ge:Genre)")) {
        const text = String(params?.text ?? "").toLowerCase();
        const hit = state.genres.find((g) =>
          g.name.toLowerCase() === text || g.zhName.toLowerCase() === text
          || g.name.toLowerCase().includes(text) || g.zhName.toLowerCase().includes(text)
          || (g.zhName && text.includes(g.zhName.toLowerCase())));
        return (hit ? [{ name: hit.name }] : []) as unknown as T[];
      }
      return [] as unknown as T[];
    },
  };
  return { port, writes };
}

describe("拆书流派挂载", () => {
  it("中文判定文本命中 zh_name → 建 HAS_GENRE 边并落 genre_id", async () => {
    const g = fakeGraph({
      genre: "废土",
      genres: [{ name: "apocalypse-survival", zhName: "废土生存" }],
    });

    await linkDeconstructedBookGenre(g.port, "my-book");

    expect(g.writes).toHaveLength(1);
    expect(g.writes[0]!.cypher).toContain("HAS_GENRE");
    expect(g.writes[0]!.params).toMatchObject({ graphId: "my-book", name: "apocalypse-survival" });
  });

  it("genre 落空时回落 subGenre——副题材也是流派线索", async () => {
    const g = fakeGraph({
      genre: "查无此派",
      subGenre: "退婚流",
      genres: [{ name: "broken-engagement", zhName: "退婚流" }],
    });

    await linkDeconstructedBookGenre(g.port, "my-book");

    expect(g.writes[0]!.params).toMatchObject({ name: "broken-engagement" });
  });

  it("判定文本与流派库完全对不上时静默跳过——不乱挂边", async () => {
    const g = fakeGraph({
      genre: "实验文体",
      genres: [{ name: "xianxia", zhName: "仙侠" }],
    });

    await linkDeconstructedBookGenre(g.port, "my-book");

    expect(g.writes).toHaveLength(0);
  });
});
