import { beforeEach, expect, it, vi } from "vitest";
const state=vi.hoisted(()=>({reader:vi.fn(),gate:vi.fn(),relations:vi.fn(),events:vi.fn(),chapters:vi.fn()}));
vi.mock("./agent-profile-read.js",()=>({readCurrentCharacterProfile:state.reader,readCurrentCharacterProfileForGraph:state.reader}));
vi.mock("./auth-context.js",async original=>({...await original<typeof import("./auth-context.js")>(),identityOf:async()=>({userId:"owner",loggedIn:true})}));
vi.mock("./resource-access.js",async original=>({...await original<typeof import("./resource-access.js")>(),agentAccessGate:state.gate,graphAccessGate:async()=>null}));
vi.mock("./asset-gate.js",()=>({platformSampleGate:async()=>null}));
vi.mock("./template-contributions.js",()=>({contributionGraphId:async(id:string)=>id}));
vi.mock("@skoob/core/db",async original=>({...await original<typeof import("@skoob/core/db")>(),queryStrict:vi.fn(async()=>[]),listAgentBranches:vi.fn(async()=>[]),coverUrl:async()=>"signed-legacy-cover"}));
import {createTianyanRoutes,normalizeGraphData} from "./tianyan-routes.js";
const current={agentUid:"a-stable",current:{uid:"a-stable",ownerUserId:"owner",name:"新名",kind:"character",origin:"book:book",coverKey:"legacy",profileExtra:{},flowTags:[],plotWeight:0,persona:"PG性格",bio:"PG简介",goal:"PG目标"},
 profile:{uid:"a-stable",name:"新名",persona:"PG性格",bio:"PG简介",goal:"PG目标",plot_weight:0},media:{media:[{id:1,isOriginal:false,isPrimary:true},{id:2,isOriginal:true}]},mediaRef:{agentUid:"a-stable",href:"/api/v1/agents/a-stable/media"}};
beforeEach(()=>{vi.clearAllMocks();state.reader.mockResolvedValue(current);state.gate.mockResolvedValue(null);state.relations.mockResolvedValue([{other:"同伴"}]);state.events.mockResolvedValue([{summary:"图事件"}]);state.chapters.mockResolvedValue([{number:1}]);});
const app=()=>createTianyanRoutes({engine:{graphBuilder:{getNodeByName:async()=>({name:"旧名",agent_uid:"a-stable",type:"Character",persona:"旧性格",bio:"旧简介"}),getNodeRelations:state.relations,getNodeEvents:state.events,getNodeChapters:state.chapters}} as never,runsRoot:"/unused"});
it("single-Agent HTTP detail exposes the same current profile and media after original UID gate",async()=>{
 const response=await app().request("/api/v1/tianyan/agents/a-stable");expect(response.status).toBe(200);
 expect(await response.json()).toMatchObject({agent:{uid:"a-stable",name:"新名",profile:{persona:"PG性格"},media:{media:[{id:1,isOriginal:false},{id:2,isOriginal:true}]},mediaRef:{href:"/api/v1/agents/a-stable/media"}}});
 expect(state.gate).toHaveBeenCalled();expect(state.reader).toHaveBeenCalledWith("a-stable",undefined,"owner");
});
it("graph popup displays PG current fields while querying original graph facts by original node name",async()=>{
 const response=await app().request("/api/v1/tianyan/graph/node/book/%E6%97%A7%E5%90%8D");expect(response.status).toBe(200);
 const body=await response.json();expect(body).toMatchObject({agentUid:"a-stable",card:{name:"新名",agentUid:"a-stable",summary:"PG简介"},media:{media:[{id:1,isOriginal:false},{id:2,isOriginal:true}]},relations:[{other:"同伴"}],events:[{summary:"图事件"}],chapters:[{number:1}]});
 expect(JSON.parse(body.card.payload)).toMatchObject({persona:"PG性格",goal:"PG目标"});expect(state.relations).toHaveBeenCalledWith("book","旧名");expect(state.events).toHaveBeenCalledWith("book","旧名");
});
it("does not read private current fields after the original Agent gate rejects access",async()=>{
 state.gate.mockResolvedValue(Response.json({error:"denied"},{status:404}));expect((await app().request("/api/v1/tianyan/agents/private")).status).toBe(404);expect(state.reader).not.toHaveBeenCalled();
});

it("graph nodes keep their Agent UID and same-media read reference without storing signed URLs",()=>{
 expect(normalizeGraphData({nodes:[{id:"entity",label:"旧图名",kind:"Character",agentUid:"a-stable"}]}).nodes[0]).toMatchObject({id:"entity",agentUid:"a-stable",mediaRef:{agentUid:"a-stable",href:"/api/v1/agents/a-stable/media"}});
});
