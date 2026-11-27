import { beforeEach, expect,it,vi } from "vitest";
const m=vi.hoisted(()=>({claim:vi.fn(),complete:vi.fn(),progress:vi.fn(),fail:vi.fn(),pipeline:vi.fn(),snapshots:vi.fn(),query:vi.fn(),synopsis:vi.fn()}));
vi.mock("./tianmo-adaptation-store.js",()=>({claimAdaptationRun:m.claim,completeAdaptationRun:m.complete,recordAdaptationProgress:m.progress,failAdaptationRun:m.fail,readAdaptationSnapshots:m.snapshots}));
vi.mock("@skoob/core",async()=>({...await vi.importActual<object>("@skoob/core"),pickSharedSynopsisTemplate:m.synopsis}));
vi.mock("@skoob/core/db",()=>({queryStrict:m.query}));
vi.mock("./brainstorm-strategies.js",()=>({loadStrategies:async()=>[{id:"s",label:"经营",focus:"工作",hook:"经营",synopsisStyle:"清楚"}]}));
vi.mock("@skoob/tianmo",async()=>{const actual=await vi.importActual<object>("@skoob/tianmo");return {...actual,runAdaptationPipeline:m.pipeline};});
import { adaptMaterial, resolveAdaptationMaterial } from "./tianmo-adaptation.js";
const material={id:"id",itemId:"item",boardId:"board",domain:"news" as const,title:"题目",summary:"摘要",url:"https://example.com",meta:{},sourceHash:"hash",capturedAt:"date",firstSeenAt:"date",heat:{value:50,low:50,high:50,missing:[]},sourceIds:[]};
const evidence={materials:[material],books:[],snapshots:[],asOf:"date",version:"v"};
beforeEach(()=>{vi.clearAllMocks();m.synopsis.mockResolvedValue("已确认模板");m.query.mockResolvedValue([]);});
it("reuses a persisted rejection without invoking or building an LLM",async()=>{
  m.claim.mockResolvedValue({kind:"cached",result:{status:"not_suitable",plans:[]}});
  const buildLLM=vi.fn();
  const result=await adaptMaterial({material,evidence,scope:"user:a",buildLLM});
  expect(result.status).toBe("not_suitable");expect(buildLLM).not.toHaveBeenCalled();
});
it("persists failures and preserves scoped ownership",async()=>{
  m.claim.mockResolvedValue({kind:"claimed",token:"token"});
  const buildLLM=vi.fn().mockRejectedValue(new Error("connection failed"));
  await expect(adaptMaterial({material,evidence,scope:"user:a",buildLLM})).rejects.toThrow("connection failed");
  expect(m.claim.mock.calls[0]![1]).toBe("user:a");expect(m.fail).toHaveBeenCalled();
});
it("resolves any captured occurrence after a news event is aggregated",()=>{
  const merged={...material,sourceIds:["board","other"],sourceRefs:[{boardId:"other",itemId:"other-item",url:"https://other.example/story"}]};
  expect(resolveAdaptationMaterial({...evidence,materials:[merged]},{boardId:"other",itemId:"other-item",url:"https://other.example/story"})?.id).toBe("id");
});

it("isolates member generation from automatic rejection cache and builds an LLM for title-only requests",async()=>{
  m.claim.mockResolvedValue({kind:"claimed",token:"token"});m.pipeline.mockResolvedValue({status:"ready",plans:[]});
  const buildLLM=vi.fn().mockResolvedValue({complete:vi.fn()});
  const input={material:{...material,summary:""},evidence,scope:"user:a",buildLLM};
  await adaptMaterial(input);const autoId=m.claim.mock.calls[0]![0];
  await adaptMaterial({...input,generationMode:"member"});
  expect(m.claim.mock.calls[1]![0]).not.toBe(autoId);expect(buildLLM).toHaveBeenCalledOnce();
  expect(m.pipeline.mock.calls[1]![0].generationMode).toBe("member");
});

it.each(["member","automatic"] as const)("restores cached reviews only for %s requests within the same user scope",async generationMode=>{
  const result={status:"review_failed",assessments:[{direction:{strategyId:"s"},score:{score:65}}],plans:[]};
  m.claim.mockResolvedValue({kind:"cached",result});
  const plan={bookTitle:"草稿",titleCandidates:["草稿"],genre:"都市",synopsis:"原始简介",coreConflict:"冲突",protagonist:"主角",premise:"前提"};
  m.query.mockResolvedValue([{trace:[{stage:"reviewed",data:{payload:{plan,review:{grades:{causality:3,consistency:3,mechanism:3,genre:3,difference:3,clarity:3},issues:["建议"],criticalIssues:[],evidence:"依据"},score:75,attempt:1}}}]}]);
  const buildLLM=vi.fn();
  const output=await adaptMaterial({material,evidence,scope:"user:a",generationMode,maxPlans:1,buildLLM});
  expect(output.status).toBe(generationMode==="member"?"ready":"review_failed");expect(buildLLM).not.toHaveBeenCalled();
  if(generationMode==="member") expect(m.query.mock.calls[0]![1][1]).toBe("user:a");
  else expect(m.query).not.toHaveBeenCalled();
});

it("binds generation and cache identity to the managed synopsis template",async()=>{
  m.claim.mockResolvedValue({kind:"claimed",token:"token"});m.pipeline.mockResolvedValue({status:"ready",plans:[]});
  const input={material,evidence,scope:"user:a",buildLLM:async()=>({complete:vi.fn()})};
  await adaptMaterial(input);
  m.synopsis.mockResolvedValue("运营修改后的模板");
  await adaptMaterial(input);
  expect(m.claim.mock.calls[0]![0]).not.toBe(m.claim.mock.calls[1]![0]);
  expect(m.claim.mock.calls[1]![2].synopsisTemplate).toBe("运营修改后的模板");
  expect(m.pipeline.mock.calls[1]![0].synopsisTemplate).toBe("运营修改后的模板");
});
