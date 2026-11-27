import { Hono } from "hono";
import { beforeEach,expect,it,vi } from "vitest";
const m=vi.hoisted(()=>({access:vi.fn(),load:vi.fn(),adapt:vi.fn(),assess:vi.fn(),resolve:vi.fn()}));
vi.mock("./auth-context.js",()=>({requireFeature:m.access,identityOf:async()=>({userId:"alice"})}));
vi.mock("./tianmo-adaptation.js",()=>({loadAdaptationEvidence:m.load,adaptMaterial:m.adapt,assessMaterial:m.assess,resolveAdaptationMaterial:m.resolve}));
vi.mock("./brainstorm-strategies.js",()=>({loadStrategies:async()=>[{id:"urban",label:"都市经营"}]}));
import { registerAdaptationRoutes } from "./tianmo-adaptation-routes.js";
beforeEach(()=>{vi.clearAllMocks();m.access.mockResolvedValue(null);m.load.mockResolvedValue({snapshots:[],books:[]});m.resolve.mockReturnValue({id:"fiction-1",title:"原书",domain:"fiction",sourceIds:["fanqie"],meta:{},heat:{value:50,missing:[]}});m.assess.mockResolvedValue({status:"assessed",assessments:[],reason:"适配",plans:[]});});
const app=()=>{const a=new Hono();registerAdaptationRoutes(a,{buildLLM:vi.fn()});return a;};
it("checks the configured feature before reading cached results or source data",async()=>{
  m.access.mockResolvedValue(new Response("denied",{status:403}));
  expect((await app().request("/api/v1/tianmo/inspiration/plan",{method:"POST",body:JSON.stringify({title:"原书"})})).status).toBe(403);
  expect(m.load).not.toHaveBeenCalled();
});
it("returns a normal non-generation result for unsuitable fiction and isolates it to its user",async()=>{
  m.adapt.mockResolvedValue({version:"v1",status:"material_only",reason:"更适合作素材",assessments:[],plans:[],runId:"run"});
  const response=await app().request("/api/v1/tianmo/inspiration/plan",{method:"POST",body:JSON.stringify({title:"原书",itemId:"1",boardId:"fanqie",domain:"fiction"})});
  expect(response.status).toBe(200);expect(await response.json()).toMatchObject({status:"material_only",plans:[],reason:"更适合作素材"});
  expect(m.adapt.mock.calls[0]![0].scope).toBe("user:alice");
});
it("does not accept browser-submitted scores or replace authoritative source text",async()=>{
  m.adapt.mockResolvedValue({version:"v1",status:"not_suitable",reason:"跳过",assessments:[],plans:[]});
  await app().request("/api/v1/tianmo/inspiration/plan",{method:"POST",body:JSON.stringify({title:"伪造",summary:"改写",score:100,itemId:"1",boardId:"fanqie"})});
  expect(m.adapt.mock.calls[0]![0].material.title).toBe("原书");
});
it("serves signed-in scoring without exposing private plans and never includes the member plan",async()=>{
  m.assess.mockResolvedValue({status:"assessed",reason:"原素材存在具体利益冲突",plans:[{bookTitle:"私有方案",synopsis:"秘密简介"}],
    assessments:[{direction:{category:"都市",platform:"fanqie",mode:"long",pitch:"不应公开的构想",strategyId:"urban"},score:{score:84,contributions:{D:27,M:16,X:17,H:12,O:8,E:4},missing:[],reasons:[]}}]});
  const response=await app().request("/api/v1/tianmo/inspiration/assessment",{method:"POST",body:JSON.stringify({itemId:"1",boardId:"fanqie"})});
  expect(response.status).toBe(200);
  const data=await response.json();expect(data.reason).toContain("利益冲突");expect(data.directions[0].score.score).toBe(84);expect(data.directions[0].strategyLabel).toBe("都市经营");
  expect(JSON.stringify(data)).not.toMatch(/私有方案|秘密简介|不应公开的构想|bookTitle|synopsis|pitch/);
  expect(m.access).toHaveBeenCalled();expect(m.adapt).not.toHaveBeenCalled();
});
it("keeps public source metrics available if the model assessment fails",async()=>{
  m.assess.mockRejectedValue(new Error("invalid JSON"));
  const response=await app().request("/api/v1/tianmo/inspiration/assessment",{method:"POST",body:JSON.stringify({itemId:"1",boardId:"fanqie"})});
  expect(response.status).toBe(200);expect(await response.json()).toMatchObject({status:"unavailable",source:{title:"原书"}});
});

it("generates low-score member selections instead of returning the public assessment",async()=>{
  const assessments=[{direction:{category:"都市",platform:"fanqie",mode:"long",strategyId:"urban"},score:{score:20}}];
  m.assess.mockResolvedValue({status:"material_only",assessments,plans:[]});
  m.adapt.mockResolvedValue({status:"ready",assessments,plans:[{bookTitle:"低分也可创作",genre:"都市"}]});
  const response=await app().request("/api/v1/tianmo/inspiration/plan",{method:"POST",body:JSON.stringify({itemId:"1"})});
  expect((await response.json()).status).toBe("ready");
  expect(m.adapt.mock.calls[0]![0]).toMatchObject({generationMode:"member",maxPlans:1,previousAssessments:assessments});
});
it("binds a selected public direction and rejects stale or invented direction ids",async()=>{
  const assessments=["都市","仙侠"].map(category=>({direction:{category,platform:"fanqie",mode:"long",strategyId:"urban"},score:{score:20,reasons:[],missing:[]}}));
  m.assess.mockResolvedValue({status:"assessed",assessments,plans:[]});
  m.adapt.mockResolvedValue({status:"ready",assessments,plans:[{genre:"仙侠"}]});
  const a=app();const pub=await (await a.request("/api/v1/tianmo/inspiration/assessment",{method:"POST",body:JSON.stringify({itemId:"1"})})).json();
  expect(pub.directions[1].id).toBeTruthy();
  await a.request("/api/v1/tianmo/inspiration/plan",{method:"POST",body:JSON.stringify({itemId:"1",directionId:pub.directions[1].id})});
  expect(m.adapt.mock.calls[0]![0].previousAssessments).toEqual([assessments[1]]);
  expect((await a.request("/api/v1/tianmo/inspiration/plan",{method:"POST",body:JSON.stringify({itemId:"1",directionId:"forged"})})).status).toBe(409);
  expect(m.adapt).toHaveBeenCalledOnce();
});
