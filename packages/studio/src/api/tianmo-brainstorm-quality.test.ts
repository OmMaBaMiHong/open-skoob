import { beforeEach,expect,it,vi } from "vitest";
const m=vi.hoisted(()=>({listen:vi.fn(),count:vi.fn(),insert:vi.fn(),adapt:vi.fn(),query:vi.fn(),clientQuery:vi.fn(),release:vi.fn()}));
vi.mock("@skoob/core",()=>({pickSharedSynopsisTemplate:async()=>"共享配方"}));
vi.mock("./tianmo-bus.js",()=>({tianmoBus:{onHotboardCollected:m.listen}}));
vi.mock("./tianmo-settings.js",()=>({getTianmoSettings:async()=>({brainstormEnabled:true,brainstormDailyCap:9})}));
vi.mock("./tianmo-adaptation.js",()=>({adaptMaterial:m.adapt,loadAdaptationEvidence:async()=>({materials:[
  {id:"fiction",domain:"fiction",title:"参考小说",summary:"内容",heat:{value:90}},
  {id:"news",domain:"news",title:"谈判形成新规则",summary:"内容",heat:{value:80}},
],books:[],snapshots:[],version:"v"})}));
vi.mock("@skoob/core/db",()=>({queryStrict:m.query,requirePool:()=>({connect:async()=>({query:m.clientQuery,release:m.release})}),
  listHotTopicsWithoutCard:async()=>[],brainstormBatchExistsForDate:async()=>false,upsertTianmoTopics:async()=>{},
  countBrainstormCardsForDate:m.count,insertBrainstormCards:m.insert,invalidateAssetCache:vi.fn(),
  listEvictionCandidates:async()=>[],markBrainstormCardsExpired:async()=>{},setBrainstormCardImage:vi.fn()}));
import { setupTianmoBrainstormConsumer,runDailyBrainstormBatch } from "./tianmo-brainstorm.js";
beforeEach(()=>{vi.clearAllMocks();m.count.mockResolvedValue(8);m.query.mockResolvedValue([]);m.clientQuery.mockResolvedValue({rows:[{locked:true}]});m.insert.mockResolvedValue(undefined);});
it("treats all rejected candidates as a successful empty batch without producing images",async()=>{
  m.adapt.mockResolvedValue({status:"not_suitable",plans:[]});const image=vi.fn();
  setupTianmoBrainstormConsumer({buildLLM:vi.fn(),generateIllustration:image});
  await expect(m.listen.mock.calls[0]![0]()).resolves.toBeUndefined();
  expect(m.adapt.mock.calls.map(c=>c[0].material.domain)).toContain("fiction");
  expect(m.insert).not.toHaveBeenCalled();expect(image).not.toHaveBeenCalled();
});
it("respects the remaining quota and persists authoritative source ids",async()=>{
  m.adapt.mockResolvedValue({status:"ready",runId:"run-1",plans:[{sourceId:"news",sourceTitle:"谈判形成新规则",sourceUrl:"https://example.com",bookTitle:"新规则",genre:"经营",synopsis:"小说简介",coreConflict:"冲突",protagonist:"主角",premise:"前提",strategyId:"s",score:{score:84},review:{score:90}}]});
  const result=await runDailyBrainstormBatch({buildLLM:vi.fn(),aggregateTopics:async()=>[]});
  expect(result.created).toBe(1);expect(m.insert.mock.calls[0]![1][0]).toMatchObject({topicId:"news",originalUrl:"https://example.com",title:"新规则"});
  expect(m.release).toHaveBeenCalledOnce();
});
it("skips when another process owns the publication lock",async()=>{
  m.clientQuery.mockResolvedValue({rows:[{locked:false}]});
  const result=await runDailyBrainstormBatch({buildLLM:vi.fn(),aggregateTopics:async()=>[]});
  expect(result.skipped).toBe(true);expect(m.adapt).not.toHaveBeenCalled();
});
