import { beforeEach, expect, it, vi } from "vitest";
const mocks=vi.hoisted(()=>({listen:vi.fn(),count:vi.fn(),adapt:vi.fn(),query:vi.fn(),insert:vi.fn(),clientQuery:vi.fn()}));
vi.mock("@skoob/core",()=>({pickSharedSynopsisTemplate:async()=>"共享配方"}));
vi.mock("./tianmo-bus.js",()=>({tianmoBus:{onHotboardCollected:mocks.listen}}));
vi.mock("./tianmo-settings.js",()=>({getTianmoSettings:async()=>({brainstormEnabled:true,brainstormDailyCap:9})}));
vi.mock("./tianmo-adaptation.js",()=>({adaptMaterial:mocks.adapt,loadAdaptationEvidence:async()=>({materials:[{id:"topic",title:"热点",domain:"news",heat:{value:80}}]})}));
vi.mock("@skoob/core/db",()=>({queryStrict:mocks.query,requirePool:()=>({connect:async()=>({query:mocks.clientQuery,release:vi.fn()})}),
  countBrainstormCardsForDate:mocks.count,insertBrainstormCards:mocks.insert,invalidateAssetCache:vi.fn(),
  listEvictionCandidates:async()=>[],markBrainstormCardsExpired:async()=>{},setBrainstormCardImage:vi.fn()}));
import {setupTianmoBrainstormConsumer,todayString} from "./tianmo-brainstorm.js";
beforeEach(()=>{vi.clearAllMocks();mocks.count.mockResolvedValue(8);mocks.query.mockResolvedValue([]);mocks.clientQuery.mockResolvedValue({rows:[{locked:true}]});});
it("uses the Shanghai calendar day for daily quotas",()=>{
  expect(todayString(()=>new Date("2026-09-11T16:30:00Z"))).toBe("2026-09-12");
  expect(todayString(()=>new Date("2026-09-11T15:59:59Z"))).toBe("2026-09-11");
});
it("does not overlap collection events while a quality evaluation is running",async()=>{
  let finish!:(value:unknown)=>void;mocks.adapt.mockImplementation(()=>new Promise(resolve=>{finish=resolve;}));
  setupTianmoBrainstormConsumer({buildLLM:vi.fn()});const run=mocks.listen.mock.calls[0]![0];
  const first=run();await vi.waitFor(()=>expect(mocks.adapt).toHaveBeenCalledOnce());await run();
  expect(mocks.adapt).toHaveBeenCalledOnce();finish({status:"not_suitable",plans:[]});await first;
  mocks.count.mockResolvedValue(9);await run();expect(mocks.adapt).toHaveBeenCalledOnce();
});
it("allows later events after infrastructure failure instead of leaving a stuck consumer",async()=>{
  mocks.adapt.mockRejectedValue(new Error("connection failed"));setupTianmoBrainstormConsumer({buildLLM:vi.fn()});
  const run=mocks.listen.mock.calls[0]![0];await expect(run()).rejects.toThrow("connection failed");
  await expect(run()).rejects.toThrow("connection failed");expect(mocks.adapt).toHaveBeenCalledTimes(2);
});
