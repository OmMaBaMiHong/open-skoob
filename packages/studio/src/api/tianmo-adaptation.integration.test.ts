import {beforeAll,beforeEach,afterAll,expect,it,vi} from "vitest";
import {createPgCatalogSchema,type PgCatalogSchema} from "./test-helpers/pg-store.js";
import {invalidateAssetCache} from "@skoob/core/db";
import {buildAdaptationEvidence} from "@skoob/tianmo";
import {loadStrategies} from "./brainstorm-strategies.js";
import {adaptMaterial,assessMaterial} from "./tianmo-adaptation.js";
import {claimAdaptationRun,completeAdaptationRun} from "./tianmo-adaptation-store.js";
let pg:PgCatalogSchema;
beforeAll(async()=>{pg=await createPgCatalogSchema("adaptation_quality");},60000);
beforeEach(async()=>{await pg.truncateAll();invalidateAssetCache();});
afterAll(async()=>{if(pg)await pg.cleanup();});
const now=new Date("2026-09-13T00:00:00Z");
const evidence=buildAdaptationEvidence(Array.from({length:5},(_,b)=>({boardId:`news-${b}`,domain:"news",capturedAt:now.toISOString(),status:"success",items:Array.from({length:20},(_,i)=>({id:`${b}-${i}`,title:`计费规则变化${i}`,summary:"团队必须重新组织工作才能守住经营收入，队长必须在效率与伙伴关系之间作出选择。",url:`https://source${b}.example/${i}`,publishedAt:now.toISOString()}))})),now);
const material=evidence.materials[0]!;
const draft={bookTitle:"最后一单",titleCandidates:["最后一单"],genre:"都市经营",synopsis:"计费规则变化，工作室的队长必须在效率和伙伴关系之间作出选择。",coreConflict:"工作室的规则与收入冲突",protagonist:"工作室队长",premise:"计费规则改变",factions:[],locations:[],rules:[],triggers:[]};
const review={grades:{causality:4,consistency:4,mechanism:4,genre:4,difference:4,clarity:4},criticalIssues:[],issues:[],evidence:"同一个主角的目标与选择贯穿方案"};
async function assessment() {
  const strategies=await loadStrategies();
  return {status:"eligible",reason:"有具体人物困境",directions:[{strategyId:strategies[0]!.id,category:"都市",platform:"fanqie",mode:"long",pitch:"工作室队长组织合作，重新应对计费规则",materialEvidence:2,tags:["经营"],rubric:Object.fromEntries(["conflict","agency","progression","emotion","mapping","expectation","length","platform","difference","hook"].map(k=>[k,{grade:4,evidence:"团队收入受影响，队长必须选择新的合作方式"}]))}]};
}
it("persists the full evaluated workflow and reuses it without extra provider calls",async()=>{
  const complete=vi.fn().mockResolvedValueOnce(JSON.stringify(await assessment())).mockResolvedValueOnce(JSON.stringify(draft)).mockResolvedValueOnce(JSON.stringify(review));
  const buildLLM=vi.fn().mockResolvedValue({model:"isolated-fixture",complete});
  const input={material,evidence,scope:"user:fixture",buildLLM,maxPlans:1};
  const result=await adaptMaterial(input);
  expect(result.status).toBe("ready");expect(result.plans[0]!.score.low).toBeGreaterThanOrEqual(75);
  expect((await adaptMaterial(input)).cached).toBe(true);expect(complete).toHaveBeenCalledTimes(3);
  const row=(await pg.pool.query("SELECT state,scope,stage,trace FROM tianmo_adaptation_run WHERE slug=$1",[result.runId])).rows[0];
  expect(row).toMatchObject({state:"completed",scope:"user:fixture",stage:"completed"});expect(row.trace.some((t:{stage:string})=>t.stage==="reviewed")).toBe(true);
});
it("enforces lease ownership in PostgreSQL and never returns another scope's result",async()=>{
  const claims=await Promise.all([claimAdaptationRun("same","user:a",{},"v1"),claimAdaptationRun("same","user:a",{},"v1")]);
  expect(claims.filter(c=>c.kind==="claimed")).toHaveLength(1);expect(claims.filter(c=>c.kind==="busy")).toHaveLength(1);
  await expect(completeAdaptationRun("same","wrong",{} as never)).rejects.toThrow("所有权");
  expect(await claimAdaptationRun("same","user:b",{},"v1")).toEqual({kind:"busy"});
});
it("resumes at the failed review without regenerating the accepted assessment and draft",async()=>{
  const first=vi.fn().mockResolvedValueOnce(JSON.stringify(await assessment())).mockResolvedValueOnce(JSON.stringify(draft)).mockRejectedValueOnce(new Error("review connection failed"));
  await expect(adaptMaterial({material,evidence,scope:"user:resume",buildLLM:async()=>({complete:first}),maxPlans:1})).rejects.toThrow("review connection failed");
  const retry=vi.fn().mockResolvedValue(JSON.stringify(review));
  // The same evidence revision may have a slightly older freshness score on retry.
  const laterMaterial={...material,heat:{...material.heat,value:material.heat.value-.01,low:material.heat.low-.01}};
  const result=await adaptMaterial({material:laterMaterial,evidence:{...evidence,asOf:"2026-09-13T00:00:01Z"},scope:"user:resume",buildLLM:async()=>({complete:retry}),maxPlans:1});
  expect(result.status).toBe("ready");expect(retry).toHaveBeenCalledOnce();expect(retry.mock.calls[0]![0]).toContain("独立评审");
  expect(result.plans[0]!.score.dimensions.H.value).toBe(material.heat.value);
});

it("persists a low public score and generates its member plan without entering automatic cards",async()=>{
  const data=await assessment();
  for(const value of Object.values(data.directions[0]!.rubric)) value.grade=1;
  const publicCall=vi.fn().mockResolvedValue(JSON.stringify(data));
  const scored=await assessMaterial({material,evidence,buildLLM:async()=>({complete:publicCall})});
  expect(scored.status).toBe("assessed");expect(scored.assessments[0]!.score.score).toBeLessThan(75);expect(scored.plans).toEqual([]);
  const memberCall=vi.fn().mockResolvedValueOnce(JSON.stringify(draft)).mockResolvedValueOnce(JSON.stringify(review));
  const result=await adaptMaterial({material,evidence,scope:"user:interested",generationMode:"member",maxPlans:1,previousAssessments:scored.assessments,buildLLM:async()=>({complete:memberCall})});
  expect(result.status).toBe("ready");expect(result.plans[0]!.score).toEqual(scored.assessments[0]!.score);expect(memberCall).toHaveBeenCalledTimes(2);
  expect((await pg.pool.query("SELECT count(*) FROM tianmo_brainstorm_card")).rows[0].count).toBe("0");
});
