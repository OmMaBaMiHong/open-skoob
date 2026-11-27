import { describe, expect, it } from "vitest";
import * as core from "@skoob/core";

const relation=(kind:string,summary=kind)=>({source:"杨间",target:"张伟",kind,summary});
it("symmetric concepts merge reverse descriptions; one-off help is an event on that edge, not a type",()=>{
  const result=(core as any).governRelationObservations([relation("同盟"),{...relation("结盟"),source:"张伟",target:"杨间"},relation("帮助"),{...relation("帮助"),source:"张伟",target:"杨间"}]);
  expect(result.relations).toHaveLength(1);
  expect(result.relations[0].kind).toBe("ALLIED_WITH");
  expect(result.events).toBe(2);
  expect(result.relations[0].facts.filter((f:any)=>f.nature==="event")).toHaveLength(1);
});
it("keeps distinct events and intervals underneath the aggregated edge",()=>{
  const first={...relation("同盟","达成盟约"),validFromChapter:10,validToChapter:20,evidenceRanges:[{start:10,end:10}]};
  const again={...relation("结盟","重新结盟"),validFromChapter:40,validToChapter:50,evidenceRanges:[{start:40,end:40}]};
  const result=(core as any).governRelationObservations([first,again,first]);
  expect(result.relations).toHaveLength(1);
  expect(result.relations[0].facts).toHaveLength(2);
  expect(result.relations[0].facts.map((f:any)=>[f.validFromChapter,f.validToChapter])).toEqual([[10,20],[40,50]]);
});
it("negated and uncertain observations never become affirmed graph edges",()=>{
  const result=(core as any).governRelationObservations([{...relation("结盟","并未结盟"),assertion:"negated"},{...relation("同盟","传闻结盟"),assertion:"uncertain"}]);
  expect(result.relations).toHaveLength(0);
  expect(result.unasserted).toHaveLength(2);
});
describe("共享关系归一",()=>{
  it("同义词聚合为一个概念，保留独立证据",()=>{
    const govern=(core as any).governRelationObservations;
    expect(govern).toBeTypeOf("function");
    const result=govern([relation("结盟","一章结盟"),relation("同盟","二章同行"),relation("结盟","一章结盟")]);
    expect(result.relations).toHaveLength(1);
    expect(result.relations[0]).toMatchObject({kind:"ALLIED_WITH",rawKinds:["结盟","同盟"],evidenceSummaries:["一章结盟","二章同行"]});
  });
  it("帮助不是结盟，未知词不靠摘要猜类型、不丢观察",()=>{
    const govern=(core as any).governRelationObservations;
    expect(govern).toBeTypeOf("function");
    const result=govern([relation("帮助"),relation("结盟"),relation("共振印记","和敌人不是同盟")]);
    // 帮助是事件：挂在两人的同盟边上，不单独成类型，更不并成同盟。
    expect(result.relations.map((r:any)=>r.kind)).toEqual(["ALLIED_WITH"]);
    expect(result.relations[0].rawKinds).toEqual(["结盟"]);
    expect(result.pending).toEqual([relation("共振印记","和敌人不是同盟")]);
  });
  it("方向和不同阶段的敌友事实均保留，重复提交幂等",()=>{
    const govern=(core as any).governRelationObservations;
    expect(govern).toBeTypeOf("function");
    const input=[relation("结盟","早期盟友"),relation("敌对","后期敌对"),{...relation("帮助"),source:"张伟",target:"杨间"}];
    const first=govern(input);
    // 同盟与敌对是两条类别边；帮助作为事件挂在其中一条上，事实不丢。
    expect(first.relations.map((r:any)=>r.kind).sort()).toEqual(["ALLIED_WITH","HOSTILE_TO"]);
    expect(first.relations.flatMap((r:any)=>r.facts).some((f:any)=>f.nature==="event")).toBe(true);
    expect(govern([...input,...input]).relations).toEqual(first.relations);
  });
});


it("时间跨度使用关系自身的章节证据，不把整段窗口伪造成每章都出现",()=>{
  const result=(core as any).governRelationObservations([{...relation("结盟"),evidenceRanges:[{start:1,end:10},{start:990,end:1000}]}]);
  expect(result.relations[0].firstEvidenceChapter).toBe(10);
  expect(result.relations[0].lastEvidenceChapter).toBe(990);
  expect(result.relations[0].evidenceRanges).toEqual([{start:1,end:10},{start:990,end:1000}]);
});

it("explicit retrospective influence intervals contribute to the hidden actor's own timespan",()=>{
  const result=core.governRelationObservations([{...relation("操控"),kind:"EXPLOITS",summary:"第100章揭示从第1章布局",validFromChapter:1,validToChapter:100,evidenceRanges:[{start:100,end:100}]}]);
  expect(result.relations[0]).toMatchObject({firstEvidenceChapter:1,lastEvidenceChapter:100});
});

it("recovery order cannot change downstream profile input",()=>{
  const first=relation("结盟","第1章成立"),second=relation("同盟","第2章共同对敌");
  expect(core.governRelationObservations([first,second]).relations[0]!.summary)
    .toBe(core.governRelationObservations([second,first]).relations[0]!.summary);
});
