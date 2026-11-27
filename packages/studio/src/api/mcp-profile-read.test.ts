import { expect, it, vi } from "vitest";
import { Hono } from "hono";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
vi.mock("./auth-context.js",()=>({
 identityMiddleware: async (_c:unknown,next:()=>Promise<void>)=>next(),
 identityOf:async()=>({loggedIn:true,userId:"owner"}),
 membershipForRequest:async()=>({stale:false,isMember:true}),
}));
vi.mock("./mcp-task-tools.js",()=>({registerMcpTaskTools:()=>{}}));
import {createMcpRoutes} from "./mcp-routes.js";
it("forwards profile and dossier reads through original HTTP/account ACL with stable UID and readable media",async()=>{
 const requests:Request[]=[];
 const app=new Hono();app.route("/",createMcpRoutes({allowedOrigins:["http://localhost:9002"],request:async request=>{
  requests.push(request);const url=new URL(request.url);
  return Response.json(url.pathname.includes("/kb/") ? {slug:"book",character:{dossier:{name:"新名",agentUid:"a-stable",media:{media:[{id:2,url:"signed-original",isOriginal:true}]}},timeline:[{chapter:1}],relations:[{description:"图事实"}]}}
   : {agent:{uid:"a-stable",name:"新名",media:{media:[{id:2,url:"signed-original",isOriginal:true}]}}});
 }}));
 const call=async(name:string,args:unknown)=>{
  const response=await app.request("/mcp",{method:"POST",headers:{authorization:"Bearer original-token","X-Skoob-User":"owner","Content-Type":"application/json",Accept:"application/json, text/event-stream","MCP-Protocol-Version":LATEST_PROTOCOL_VERSION},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})});
  expect(response.status).toBe(200);return (await response.json()).result;
 };
 const dossier=await call("get_character_dossier",{slug:"book",name:"旧名",agentUid:"a-stable"});
 expect(dossier.structuredContent).toMatchObject({character:{dossier:{agentUid:"a-stable",media:{media:[{id:2,isOriginal:true}]}},timeline:[{chapter:1}],relations:[{description:"图事实"}]}});
 const agent=await call("get_agent_profile",{agentUid:"a-stable"});
 expect(agent.structuredContent).toMatchObject({agent:{uid:"a-stable",name:"新名",media:{media:[{id:2,url:"signed-original"}]}}});
 expect(requests.map(r=>new URL(r.url).pathname+new URL(r.url).search)).toEqual(["/api/v1/tianwang-library/kb/book/character/%E6%97%A7%E5%90%8D?agentUid=a-stable","/api/v1/tianyan/agents/a-stable"]);
 expect(requests.every(r=>r.headers.get("authorization")==="Bearer original-token"&&r.headers.get("X-Skoob-User")==="owner")).toBe(true);
});
it("does not invent a successful dossier when the original endpoint rejects UID access",async()=>{
 const app=createMcpRoutes({allowedOrigins:[],request:async()=>Response.json({error:{code:"RESOURCE_NOT_FOUND"}},{status:404})});
 const response=await app.request("/mcp",{method:"POST",headers:{authorization:"Bearer token","Content-Type":"application/json",Accept:"application/json, text/event-stream","MCP-Protocol-Version":LATEST_PROTOCOL_VERSION},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:"get_agent_profile",arguments:{agentUid:"private"}}})});
 expect((await response.json()).result).toMatchObject({isError:true,content:[{type:"text",text:expect.stringContaining("RESOURCE_NOT_FOUND")}]});
});
