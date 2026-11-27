/**
 * 图谱端口测试。
 *
 * 重点盯**长书抽样**：直接截前 N 条会让主角的"发展过程"停在中途，
 * 而答案读起来完全正常——这是最难发现的一类错。
 */
import { describe, it, expect } from "vitest";
import { createKbGraphPort, sampleTimeline, type KbGraphDriver } from "./kb-qa-graph.js";
import type { TimelineEntry } from "@skoob/core";

function entry(chapter: number, extra: Partial<TimelineEntry> = {}): TimelineEntry {
  return {
    chapter, chapterTitle: `第${chapter}章`, summary: `摘要${chapter}`,
    emotionIntensity: 50, climaxLevel: "none", cycleTitle: null, ...extra,
  };
}

/** 记录所有查询，供断言参数形状。 */
function recordingDriver(rows: unknown[] = []): KbGraphDriver & { calls: Array<{ cypher: string; params: Record<string, unknown> }> } {
  const calls: Array<{ cypher: string; params: Record<string, unknown> }> = [];
  return {
    calls,
    async executeRead<T>(cypher: string, params: Record<string, unknown> = {}): Promise<T[]> {
      calls.push({ cypher, params });
      return rows as T[];
    },
  };
}

describe("长轨迹抽样", () => {
  it("不超限时原样返回", () => {
    const all = [entry(1), entry(2), entry(3)];
    expect(sampleTimeline(all, 10)).toEqual(all);
  });

  it("保住结尾——否则「发展过程」会停在书的中途", () => {
    const all = Array.from({ length: 200 }, (_, i) => entry(i + 1));
    const sampled = sampleTimeline(all, 20);
    expect(sampled).toHaveLength(20);
    expect(sampled[0]!.chapter).toBe(1);
    expect(sampled[sampled.length - 1]!.chapter).toBe(200);
  });

  it("抽完仍按章号升序——顺序错了故事就讲反了", () => {
    const all = Array.from({ length: 300 }, (_, i) =>
      entry(i + 1, { climaxLevel: i % 37 === 0 ? "large" : "none" }));
    const sampled = sampleTimeline(all, 30);
    const chapters = sampled.map((e) => e.chapter);
    expect([...chapters].sort((a, b) => a - b)).toEqual(chapters);
  });

  it("中间段优先保高潮章——角色的转折都在那儿", () => {
    const all = Array.from({ length: 100 }, (_, i) =>
      entry(i + 1, i === 50 ? { climaxLevel: "large" } : {}));
    const sampled = sampleTimeline(all, 12);
    expect(sampled.map((e) => e.chapter)).toContain(51);
  });

  it("limit 为 0 或负数不炸", () => {
    const all = [entry(1), entry(2)];
    expect(sampleTimeline(all, 0)).toEqual(all);
  });

  it("空轨迹不炸", () => {
    expect(sampleTimeline([], 10)).toEqual([]);
  });
});

describe("按书限定", () => {
  it("每一条查询都带 graph_id——串书是查不出来的错", async () => {
    const driver = recordingDriver();
    const port = createKbGraphPort(driver);

    await port.resolveEntities("book-a", ["朱慈"]);
    await port.topEntities("book-a", 3);
    await port.entityDossier("book-a", "朱慈");
    await port.entityTimeline("book-a", "朱慈", 10);
    await port.entityRelations("book-a", "朱慈");
    await port.chapters("book-a", [1]);
    await port.foreshadows("book-a");
    await port.structure("book-a");

    expect(driver.calls.length).toBeGreaterThan(8);
    for (const call of driver.calls) {
      expect(call.params.graphId).toBe("book-a");
      expect(call.cypher).toContain("graph_id: $graphId");
    }
  });
});

describe("实体解析", () => {
  it("空名字列表不查库", async () => {
    const driver = recordingDriver();
    await createKbGraphPort(driver).resolveEntities("g", ["", "  "]);
    expect(driver.calls).toHaveLength(0);
  });

  it("精确名 > 别名 > 包含——两字候选不能把真角色挤掉", async () => {
    const driver = recordingDriver();
    await createKbGraphPort(driver).resolveEntities("g", ["朱慈"]);
    const cypher = driver.calls[0]!.cypher;
    expect(cypher).toContain("aliases");
    expect(cypher).toContain("ORDER BY rank ASC");
  });

  it("Neo4j Integer 要转成真数字——不然会变成 \"87.0\"", async () => {
    const driver = recordingDriver([{
      name: "朱慈", type: "Character", tier: "major",
      plotWeight: { toNumber: () => 95 },
      appearanceCount: { toNumber: () => 87 },
      firstChapter: { toNumber: () => 3 },
      agentUid: "agent-zhuci",
    }]);
    const [entity] = await createKbGraphPort(driver).resolveEntities("g", ["朱慈"]);
    expect(entity!.plotWeight).toBe(95);
    expect(entity!.appearanceCount).toBe(87);
    expect(entity!.firstChapter).toBe(3);
    expect(entity).toMatchObject({ agentUid: "agent-zhuci", mediaRef: { agentUid: "agent-zhuci", href: "/api/v1/agents/agent-zhuci/media" } });
  });

  it("没登场过的实体 firstChapter 是 null，不是 0", async () => {
    const driver = recordingDriver([{
      name: "某某", type: "Character", tier: "minor",
      plotWeight: 0, appearanceCount: 0, firstChapter: null,
    }]);
    const [entity] = await createKbGraphPort(driver).resolveEntities("g", ["某某"]);
    expect(entity!.firstChapter).toBeNull();
  });
});

describe("LIMIT 传参", () => {
  it("一律 toInteger——JS number 直接进 LIMIT 会被 Neo4j 拒", async () => {
    const driver = recordingDriver();
    const port = createKbGraphPort(driver);
    await port.resolveEntities("g", ["x"]);
    await port.topEntities("g", 3);
    await port.entityRelations("g", "x");
    await port.foreshadows("g");
    for (const call of driver.calls) {
      if (call.cypher.includes("LIMIT $")) {
        throw new Error(`裸 LIMIT $ 参数会被 Neo4j 拒绝：${call.cypher}`);
      }
    }
  });
});

describe("章节查询", () => {
  it("没有章号就不查库", async () => {
    const driver = recordingDriver();
    expect(await createKbGraphPort(driver).chapters("g", [])).toEqual([]);
    expect(driver.calls).toHaveLength(0);
  });
});

describe("伏笔", () => {
  it("不点名时不带 name 参数", async () => {
    const driver = recordingDriver();
    await createKbGraphPort(driver).foreshadows("g");
    expect(driver.calls[0]!.params.name).toBeUndefined();
    expect(driver.calls[0]!.cypher).not.toContain("CONTAINS $name");
  });

  it("点名时按名字过滤", async () => {
    const driver = recordingDriver();
    await createKbGraphPort(driver).foreshadows("g", "朱慈");
    expect(driver.calls[0]!.params.name).toBe("朱慈");
    expect(driver.calls[0]!.cypher).toContain("CONTAINS $name");
  });
});

it("joins PG current profile/media by UID while timeline and relations remain anchored to that UID",async()=>{
 const calls:Array<{q:string;p:Record<string,unknown>}>=[];
 const driver={executeRead:async<T>(q:string,p:Record<string,unknown>={})=>{calls.push({q,p});
   if(q.includes("AS agentType"))return [{agentUid:"a_one",name:"同名",type:"Character",tier:"major",plotWeight:90,persona:"旧性格",bio:"旧简介",goal:"图独有目标",flowTags:[],aliases:["旧别名"]}] as T[];
   return [] as T[];
 }};
 const {readCurrentAgentProfile}=await import("@skoob/core");
 const readProfile=async(uid:string,fallback?:Readonly<Record<string,unknown>>)=>readCurrentAgentProfile(uid,{
   authorize:async()=>{},readAgent:async()=>({uid,name:uid==="a_one"?"改名后":"另一个同名人",persona:"PG性格",bio:"PG简介",goal:"",plotWeight:0,profileExtra:{}} as never),
   readMedia:async()=>({agentUid:uid,name:"改名后",primaryMediaId:2,media:[{id:2,url:"fresh-original",isOriginal:true}]} as never),
 },fallback);
 const port=createKbGraphPort(driver,{readProfile});
 const result=await port.entityDossier("book","同名","a_one");
 expect(result).toMatchObject({name:"改名后",agentUid:"a_one",persona:"PG性格",bio:"PG简介",goal:"图独有目标",plotWeight:0,media:{media:[{id:2,url:"fresh-original"}]}});
 await port.entityTimeline("book","同名",20,"a_one");await port.entityRelations("book","同名","a_one");
 expect(calls.every(call=>call.p.agentUid==="a_one")).toBe(true);
 expect(calls.slice(1).every(call=>call.q.includes("agent_uid=$agentUid"))).toBe(true);
});
it("resolves the PG current name to its stable graph UID even before name projection catches up",async()=>{
 const driver=recordingDriver([{agentUid:"a_one",name:"旧名",type:"Character"}]);
 const resolveAgentUids=async()=>["a_one"];
 expect(await createKbGraphPort(driver,{resolveAgentUids}).resolveEntities("book",["新名"])).toMatchObject([{name:"旧名",agentUid:"a_one"}]);
 expect(driver.calls[0]!.params).toMatchObject({agentUids:["a_one"],names:["新名"]});
});
