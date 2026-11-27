/**
 * 关系提取分批。
 *
 * 红楼（178 个实体）的真实故障：一次性问全部实体的关系，输出撞上
 * max_tokens，JSON 停在第 9401 个字符 → 解析失败 → catch 返回空数组 →
 * 门禁报「0 条实体间的边」。而实体数没有上界，调大 token 只是把墙往后挪。
 *
 * 这个文件锁住分批之后必须成立的三件事：
 *   1. 跨批的边不能丢（关系是实体**之间**的，切开就丢）；
 *   2. 某一批挂了，其余批的关系照样要留下，不能整关归零；
 *   3. 同一条边被两个批次都问到时按端点去重。
 */
import { describe, it, expect, vi } from "vitest";
import { buildAnalyzer, extractRelationsByWindow, type StartDeconstructionRunInput } from "./deconstruction-run.js";

const CHAPTERS = [{ number: 1, summary: "贾府抄家，朱慈接手。" }];

function entities(n: number) {
  return Array.from({ length: n }, (_, i) => ({ name: `实体${i + 1}`, type: "Character", summary: "" }));
}

function analyzerWith(entityRelations: unknown) {
  return buildAnalyzer(
    {
      slug: "t", bookDir: "/tmp/t",
      analyzerAgent: { entityRelations } as never,
    } as unknown as StartDeconstructionRunInput,
    { chapters: [] } as never,
  );
}

describe("关系提取分批", () => {
  it("一个窗口一次问完，不再按实体分批重扫全书", async () => {
    const seen: Array<{ entities: string[]; chapters: number[] }> = [];
    const agent = vi.fn(async (input: never) => {
      const i = input as unknown as { entities: Array<{ name: string }>; chapters: Array<{ number: number }> };
      seen.push({ entities: i.entities.map((e) => e.name), chapters: i.chapters.map((c) => c.number) });
      return { value: { relations: [{ source: i.entities[0]!.name, target: "实体50", kind: "关联", summary: "" }] } };
    });

    const relations = await analyzerWith(agent).entityRelations!({ entities: entities(50), chapters: CHAPTERS });

    /* 旧实现在这里会切成 3 批（50 / 24），每批都把全书章纲重扫一遍。
       现在一个窗口就是一次调用：窗口的规模由调用方按叙事结构定，
       不由实体数决定。 */
    expect(seen).toHaveLength(1);
    expect(seen[0]!.entities).toHaveLength(50);
    expect(relations).toEqual([{ source: "实体1", target: "实体50", kind: "关联", summary: "", evidenceRanges:[{start:1,end:1}] }]);
  });

  it("输出被截断时对半重问，关系一条不少", async () => {
    /* 真实故障:红楼 178 个实体一次问完,JSON 停在第 9401 个字符。
       窗口的出场名单没有硬上界（群像戏一卷能挤进上百人）,
       所以「减半收敛」必须留着——只是它现在是兜底，不是主路。 */
    const sizes: number[] = [];
    const agent = vi.fn(async (input: never) => {
      const i = input as unknown as { entities: Array<{ name: string }> };
      sizes.push(i.entities.length);
      if (i.entities.length > 12) throw new Error("Unterminated string in JSON at position 9469");
      return { value: { relations: i.entities.map((e) => ({ source: e.name, target: "实体1", kind: "关联", summary: "" })) } };
    });

    const relations = await analyzerWith(agent).entityRelations!({ entities: entities(50), chapters: CHAPTERS });

    // 从整窗开始减半收敛，不预设某个「正确的批大小」——那个数定成多少都是猜。
    expect(sizes[0]).toBe(50);
    expect(sizes.every((n) => n <= 50)).toBe(true);
    expect(sizes.filter((n) => n <= 12).length).toBeGreaterThan(1);
    // 关系一条没少：50 个实体各一条（「实体1 → 实体1」的自环由入图阶段处理）。
    expect(relations).toHaveLength(50);
  });

  it("供应商失败不伪装为无关系，也不盲目二分重试", async () => {
    const agent=vi.fn(async()=>{throw new Error("503 temporarily unavailable");});
    await expect(analyzerWith(agent).entityRelations!({entities:entities(30),chapters:CHAPTERS})).rejects.toThrow("待续跑");
    expect(agent).toHaveBeenCalledTimes(1);
  });

  it("返回不合规同样触发对半重问", async () => {
    const agent = vi.fn(async (input: never) => {
      const i = input as unknown as { entities: Array<{ name: string }> };
      if (i.entities.length > 6) return { value: { relations: "不是数组" } };
      return { value: { relations: [{ source: i.entities[0]!.name, target: "实体1", kind: "关联", summary: "" }] } };
    });

    const relations = await analyzerWith(agent).entityRelations!({ entities: entities(24), chapters: CHAPTERS });
    // 24 → 12+12 → 各自 6+6:四个 6 人批,每批出一条;
    // 第一批那条是「实体1 → 实体1」,自环被滤掉。
    expect(relations.map((r) => r.source)).toEqual(["实体1", "实体7", "实体13", "实体19"]);
  });

  it("两个批次问出同一条边只保留一条", async () => {
    const agent = vi.fn(async () => ({
      value: { relations: [{ source: "实体1", target: "实体2", kind: "主仆", summary: "同一条" }] },
    }));
    const relations = await analyzerWith(agent).entityRelations!({ entities: entities(50), chapters: CHAPTERS });
    expect(relations).toEqual([{ source: "实体1", target: "实体2", kind: "主仆", summary: "同一条", evidenceRanges:[{start:1,end:1}] }]);
  });

  it("未知端点保留观察，交由入图阶段核实", async () => {
    const agent = vi.fn(async () => ({
      value: { relations: [{ source: "实体1", target: "不存在的人", kind: "亲属", summary: "" }] },
    }));
    const relations = await analyzerWith(agent).entityRelations!({ entities: entities(30), chapters: CHAPTERS });
    expect(relations).toEqual([{source:"实体1",target:"不存在的人",kind:"亲属",summary:"",evidenceRanges:[{start:1,end:1}]}]);
  });

  it("全部不同关系保留，不以每个 source 12 条截断", async () => {
    /* 红楼实测:「巧姐」一个实体 4 万字符、几百条关系,把 16k token 顶穿。
       提示词里的上限是软的,代码这边必须兜住。 */
    const agent = vi.fn(async (input: never) => {
      const i = input as unknown as { entities: Array<{ name: string }> };
      return {
        value: {
          relations: i.entities.flatMap((e) =>
            Array.from({ length: 200 }, (_, k) => ({
              source: e.name, target: `实体${(k % 29) + 1}`, kind: `关系${k}`, summary: "",
            }))),
        },
      };
    });
    const relations = await analyzerWith(agent).entityRelations!({ entities: entities(30), chapters: CHAPTERS });
    const bySource = new Map<string, number>();
    for (const r of relations) bySource.set(r.source, (bySource.get(r.source) ?? 0) + 1);
    expect([...bySource.values()].every((n) => n > 12)).toBe(true);
    expect(relations.length).toBeGreaterThan(30 * 12);
  });

  it("自指关系保留原始观察", async () => {
    const agent = vi.fn(async () => ({
      value: { relations: [{ source: "实体1", target: "实体1", kind: "自己", summary: "" }] },
    }));
    expect(await analyzerWith(agent).entityRelations!({ entities: entities(5), chapters: CHAPTERS })).toHaveLength(1);
  });

  it("全部章摘要进入分段处理，不按实体名字过滤代称事实", async () => {
    /* 全书摘要一起发,提示词上万 token,模型会退化重复:实测单个「贾宝玉」
       被写出 3 万 9 千字符的关系,把 16k token 顶穿。 */
    const chapters = [
      { number: 1, summary: "实体1 与 实体2 初见。" },
      { number: 2, summary: "实体30 独自北上。" },
      { number: 3, summary: "无人出场的过场。" },
    ];
    const seen: Array<Array<{ number: number }>> = [];
    const agent = vi.fn(async (input: never) => {
      seen.push((input as unknown as { chapters: Array<{ number: number }> }).chapters);
      return { value: { relations: [] } };
    });
    await analyzerWith(agent).entityRelations!({ entities: entities(2), chapters });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.map((c) => c.number)).toEqual([1,2,3]);
  });

  it("一章都没提到本批实体：退回前若干章,而不是发空的上下文", async () => {
    const chapters = [{ number: 1, summary: "谁都没出场。" }];
    const seen: Array<Array<{ number: number }>> = [];
    const agent = vi.fn(async (input: never) => {
      seen.push((input as unknown as { chapters: Array<{ number: number }> }).chapters);
      return { value: { relations: [] } };
    });
    await analyzerWith(agent).entityRelations!({ entities: entities(2), chapters });
    expect(seen[0]).toHaveLength(1);
  });

  it("少于两个实体：一次都不问", async () => {
    const agent = vi.fn();
    expect(await analyzerWith(agent).entityRelations!({ entities: entities(1), chapters: CHAPTERS })).toEqual([]);
    expect(agent).not.toHaveBeenCalled();
  });
});

it("无显式名称匹配时也覆盖全部章节，包括第 21 章以后的事实", async () => {
  const chapters=Array.from({length:45},(_,i)=>({number:i+1,summary:`他在第${i+1}章结识了新的伙伴。`}));
  const seen:number[]=[];
  const agent=vi.fn(async (input:any)=>{seen.push(...input.chapters.map((c:any)=>c.number));return {value:{relations:[]}};});
  await analyzerWith(agent).entityRelations!({entities:entities(2),chapters});
  expect(new Set(seen)).toEqual(new Set(chapters.map(c=>c.number)));
});

it("已保存的关系批次在续跑时复用，供应商失败不清掉成功批次", async () => {
  const saved=new Map<string,string>();
  const graph={executeRead:async (_q:string,p:any)=>saved.has(p.id)?[{payload:saved.get(p.id)}]:[],
    executeWrite:async (_q:string,p:any)=>{saved.set(p.id,p.payload);}};
  const chapters=Array.from({length:4},(_,i)=>({number:i+1,summary:`第 ${i+1} 章：实体1 与 实体2 有往来。`}));
  let failed=false;
  // 整窗先因截断减半，后半段第一次调用遇到供应商 503——前半段的成功批次必须留下。
  const call=vi.fn(async ({chapters:c}:any)=>{
    if(c.length>2) throw new Error("Unterminated string in JSON at position 9469");
    if(c[0].number===3 && !failed){failed=true;throw new Error("503 unavailable");}
    return {value:{relations:[{source:"实体1",target:"实体2",kind:"往来",summary:`第${c[0].number}批`}]}};
  });
  const build=()=>buildAnalyzer({slug:"book",bookDir:"/tmp/book",sourceRevision:"rev",graph,
    analyzerAgent:{entityRelations:call}} as unknown as StartDeconstructionRunInput,{chapters:[]} as never);
  await expect(build().entityRelations!({entities:entities(4),chapters})).rejects.toThrow("待续跑");
  // 成功的那一批已经落了检查点，失败不能把它一起抹掉。
  expect(saved.size).toBe(1);
  const before=call.mock.calls.length;
  const result=await build().entityRelations!({entities:entities(4),chapters});
  // 续跑时复用的那一批不再发请求。
  expect(call.mock.calls.length-before).toBeLessThan(before);
  expect(result.length).toBeGreaterThan(0);
});

/*
 * 这一组盯的是把 1605 章的书拆成 1380 次关系调用的那个回归。
 *
 * 旧实现是两层循环：每 24 个实体一组 × 全书章纲分块，
 * 1647 个实体 = 69 组、229,672 字符摘要 = 20 块 → 69×20 = 1380 次调用，
 * 全书章纲被重复发送 69 遍。实测这一关 43 个批次就烧掉 $7.06。
 * 错的是建模：关系是**局部**事实，只有那一段剧情能作证。
 */
describe("关系抽取按叙事窗口，复杂度是 O(章数) 不是 O(实体×章数)", () => {
  const graphWith = (chapters: number, cycles: Array<[number, number]>) => ({
    executeRead: async <T,>(cypher: string): Promise<T[]> => {
      if (cypher.includes("HAS_CHAPTER")) {
        return Array.from({ length: chapters }, (_, i) => ({
          number: i + 1, summary: `第 ${i + 1} 章摘要`,
          cast: [`实体${(i % 5) + 1}`, `实体${(i % 7) + 3}`],
        })) as T[];
      }
      if (cypher.includes("HAS_CYCLE")) return cycles.map(([start, end]) => ({ start, end })) as T[];
      return [] as T[];
    },
    executeWrite: async () => null,
  });

  it("调用次数等于窗口数，与实体数无关", async () => {
    const calls: Array<{ entities: number; chapters: number[] }> = [];
    const analyzer = {
      entityRelations: async (input: { entities: readonly unknown[]; chapters: readonly { number: number }[] }) => {
        calls.push({ entities: input.entities.length, chapters: input.chapters.map(c => c.number) });
        return [];
      },
    };
    await extractRelationsByWindow({
      graph: graphWith(100, [[1, 50], [51, 100]]) as never,
      graphId: "g", slug: "s", analyzer: analyzer as never,
      entities: entities(600).map((e, i) => ({ ...e, id: `e${i}` })),
      concurrency: 4,
    });
    // 600 个实体：旧实现是 25 组 × N 块；现在就是 2 个窗口。
    expect(calls).toHaveLength(2);
    expect(calls.map(c => c.chapters.length)).toEqual([50, 50]);
  });

  it("全书章纲只过一遍，不按实体组重复发送", async () => {
    const sent: number[] = [];
    const analyzer = {
      entityRelations: async (input: { chapters: readonly { number: number }[] }) => {
        sent.push(...input.chapters.map(c => c.number));
        return [];
      },
    };
    await extractRelationsByWindow({
      graph: graphWith(120, [[1, 40], [41, 80], [81, 120]]) as never,
      graphId: "g", slug: "s", analyzer: analyzer as never,
      entities: entities(300).map((e, i) => ({ ...e, id: `e${i}` })),
      concurrency: 4,
    });
    expect(sent).toHaveLength(120);
    expect(new Set(sent).size).toBe(120);
  });

  it("每个窗口只问这一段真正出过场的人", async () => {
    const casts: string[][] = [];
    const analyzer = {
      entityRelations: async (input: { entities: readonly { name: string }[] }) => {
        casts.push(input.entities.map(e => e.name));
        return [];
      },
    };
    await extractRelationsByWindow({
      graph: graphWith(20, [[1, 10], [11, 20]]) as never,
      graphId: "g", slug: "s", analyzer: analyzer as never,
      entities: entities(600).map((e, i) => ({ ...e, id: `e${i}` })),
      concurrency: 2,
    });
    // 名单来自 FEATURES 出场边，不是全书 600 个实体一股脑塞进去。
    for (const cast of casts) expect(cast.length).toBeLessThan(20);
  });

  it("跨窗口的同一对端点合并成一条，不重复落库", async () => {
    const analyzer = {
      entityRelations: async () => [{ source: "实体1", target: "实体2", kind: "主仆", summary: "同一条" }],
    };
    const relations = await extractRelationsByWindow({
      graph: graphWith(60, [[1, 20], [21, 40], [41, 60]]) as never,
      graphId: "g", slug: "s", analyzer: analyzer as never,
      entities: entities(10).map((e, i) => ({ ...e, id: `e${i}` })),
      concurrency: 3,
    });
    expect(relations).toEqual([{ source: "实体1", target: "实体2", kind: "主仆", summary: "同一条", evidenceRanges:[{start:1,end:20},{start:21,end:40},{start:41,end:60}] }]);
  });

  it("没有循环时按随书长自适应的章窗兜底，仍然覆盖全书", async () => {
    const sent: number[] = [];
    const analyzer = {
      entityRelations: async (input: { chapters: readonly { number: number }[] }) => {
        sent.push(...input.chapters.map(c => c.number));
        return [];
      },
    };
    await extractRelationsByWindow({
      graph: graphWith(90, []) as never,
      graphId: "g", slug: "s", analyzer: analyzer as never,
      entities: entities(50).map((e, i) => ({ ...e, id: `e${i}` })),
      concurrency: 2,
    });
    expect(new Set(sent).size).toBe(90);
  });
});


it("生产档案端口阻止低于 80 的实体绕过统一准入", async () => {
  const factory = vi.fn(async () => ({ok:true,card:{name:"路人",plot_weight:79},usage:{tokens:10,costUsd:0}}));
  const adapter = buildAnalyzer({slug:"book", bookDir:"/tmp/book", analyzerAgent:{}, agentCardFactory:factory} as never, {chapters:[]} as never);
  await expect(adapter.agentProfiles({entities:[{id:"low",name:"路人",type:"Character",summary:"材料".repeat(500),plotWeight:79}]})).rejects.toThrow(/80/);
  expect(factory).not.toHaveBeenCalled();
});

it("生产 adapter 接通词表清洗并返回实际输出", async () => {
  const cleanup = vi.fn(async () => ({value:[{raw:"同盟",action:"merge",into:"ALLIED_WITH"}]}));
  const adapter = buildAnalyzer({slug:"book",bookDir:"/tmp/book",analyzerAgent:{vocabularyCleanup:cleanup}} as never,{chapters:[]} as never);
  expect(adapter.vocabularyCleanup).toBeTypeOf("function");
  const output = await adapter.vocabularyCleanup!({controlled:[],discovered:[]});
  expect(output.output).toEqual([{raw:"同盟",action:"merge",into:"ALLIED_WITH"}]);
  expect(cleanup).toHaveBeenCalledTimes(1);
});
