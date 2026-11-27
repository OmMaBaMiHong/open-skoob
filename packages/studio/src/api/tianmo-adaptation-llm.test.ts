import {expect,it,vi} from "vitest";
const m=vi.hoisted(()=>({chat:vi.fn(),client:vi.fn()}));
vi.mock("@skoob/core",()=>({loadProjectConfig:async()=>({llm:{service:"old",model:"old"}}),resolveUserModels:async()=>({serviceKey:"selected",defaultModel:"selected-model"}),resolveUserApiKey:async()=>"fixture",createLLMClient:m.client,chatCompletion:m.chat}));
vi.mock("@skoob/core/db",()=>({queryStrict:async()=>[{id:"owner"}]}));
vi.mock("./auth-context.js",()=>({runAsUser:(_id:string,fn:()=>unknown)=>fn()}));
vi.mock("./platform-identity.js",()=>({platformOwnerId:async()=>"owner"}));
import {buildAdaptationLLM} from "./tianmo-adaptation-llm.js";
it("requests structured JSON using the configured model for assessment and generation",async()=>{
  m.chat.mockResolvedValue({content:'{"status":"not_suitable"}',usage:{totalTokens:12}});
  const llm=await buildAdaptationLLM("/fixture",{public:true});
  await llm.complete("JSON output","{}");
  expect(m.chat.mock.calls[0]![1]).toBe("selected-model");
  expect(m.chat.mock.calls[0]![3]).toMatchObject({responseFormat:{type:"json_object"}});
  expect(m.chat.mock.calls[0]![3]).not.toHaveProperty("maxTokens");
  expect(llm.usage?.()).toEqual([{totalTokens:12}]);
});
it("returns the complete generated answer beyond the former caller allowance",async()=>{
  const content=JSON.stringify({synopsis:"完整保存的故事".repeat(1000)});
  m.chat.mockResolvedValue({content,usage:{totalTokens:8001}});
  const llm=await buildAdaptationLLM("/fixture",{public:true});
  expect(await llm.complete("JSON output","{}")).toBe(content);
  expect(m.chat.mock.lastCall![3]).not.toHaveProperty("maxTokens");
});
