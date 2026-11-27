import { Hono } from "hono";
import { beforeEach,describe,it,expect,vi } from "vitest";
const mocks=vi.hoisted(()=>({identity:vi.fn(),list:vi.fn(),read:vi.fn(),save:vi.fn(),facets:vi.fn(),favorite:vi.fn(),applied:vi.fn(),cover:vi.fn()}));
vi.mock("@skoob/core",async()=>await import("../../../core/src/creative-styles/creative-styles.js"));
vi.mock("./auth-context.js",()=>({currentIdentity:mocks.identity}));
vi.mock("@skoob/core/db",()=>({CreativeStyleError:class extends Error{},listCreativeStyles:mocks.list,readCreativeStyle:mocks.read,saveCreativeStyle:mocks.save,listCreativeStyleFacets:mocks.facets,setCreativeStyleFavorite:mocks.favorite,recordCreativeStyleApplied:mocks.applied,coverUrl:mocks.cover}));
import { registerCreativeStyleRoutes } from "./creative-style-routes.js";
const value={title:"电影构图",summary:"镜头方法",creationDomains:["short_drama"],outputModalities:["text","image","video"],styleDimensions:["camera"],themeIds:["乡村"],visualFamilies:["realism"],applicationScenes:[],tags:[],consumption:{text:{guidance:"使用景别"},image:{prompt:"电影构图"},video:{prompt:"缓慢推进"}},presentation:{cover:{objectKey:"owned/cover.webp"},samples:[],media:[{type:"video",url:"https://public.test/sample.mp4"}]},genreRefs:[],provenance:{label:"自有方法"}};
const style={...value,assetId:"42",version:2,ownerId:"owner",creatorName:"Author",source:{kind:"user"},visibility:"private",reviewStatus:"pending",isOwner:true,isFavorite:false,lastUsed:null};
function app(){const app=new Hono();registerCreativeStyleRoutes(app);return app;}
beforeEach(()=>{vi.resetAllMocks();mocks.identity.mockReturnValue({userId:"owner",loggedIn:true,user:{displayName:"Author"}});mocks.cover.mockResolvedValue("https://storage.test/read-time");mocks.read.mockResolvedValue(style);mocks.save.mockResolvedValue(style);mocks.list.mockResolvedValue({items:[style],nextCursor:"40"});mocks.facets.mockResolvedValue({themes:["乡村"],visualFamilies:["realism"],dimensions:["camera"]});mocks.favorite.mockResolvedValue({isFavorite:true});mocks.applied.mockResolvedValue({lastUsed:"2026-10-26T00:00:00Z"});});
describe("creative style catalog API",()=>{
 it("passes independent DB filters and projects owned object references to usable read-time media",async()=>{
   const response=await app().request("/api/v1/creative-styles?scope=favorites&domain=short_drama&modality=video&dimension=camera&category=乡村&family=realism&q=电影&limit=1");
   expect(response.status).toBe(200);const body=await response.json();expect(body.nextCursor).toBe("40");
   expect(body.items[0].presentation.cover).toEqual({objectKey:"owned/cover.webp",url:"https://storage.test/read-time"});
   expect(body.items[0].presentation.media[0].url).toBe("https://public.test/sample.mp4");
   expect(mocks.list).toHaveBeenCalledWith({scope:"favorites",userId:"owner",domain:"short_drama",modality:"video",dimension:"camera",category:"乡村",family:"realism",q:"电影",limit:1});
 });
 it("gets full-authorized-directory facets on the static route rather than interpreting facets as an id",async()=>{
   const response=await app().request("/api/v1/creative-styles/facets?domain=motion_comic&modality=image");
   expect(response.status).toBe(200);expect((await response.json()).themes).toEqual(["乡村"]);expect(mocks.read).not.toHaveBeenCalled();
   expect(mocks.facets).toHaveBeenCalledWith({scope:"all",userId:"owner",domain:"motion_comic",modality:"image"});
 });
 it("requires login for user scopes and mutations while allowing published catalog and fixed reads",async()=>{
   mocks.identity.mockReturnValue({userId:null,loggedIn:false});
   expect((await app().request("/api/v1/creative-styles")).status).toBe(200);
   expect((await app().request("/api/v1/creative-styles?scope=mine")).status).toBe(401);
   expect((await app().request("/api/v1/creative-styles/42?version=1")).status).toBe(200);expect(mocks.read).toHaveBeenCalledWith("42",1,null);
   expect((await app().request("/api/v1/creative-styles/42/favorite",{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({isFavorite:true})})).status).toBe(401);
 });
 it("creates and versions private user definitions through the shared store without accepting fake ownership/publication",async()=>{
   const headers={"content-type":"application/json"};
   expect((await app().request("/api/v1/creative-styles",{method:"POST",headers,body:JSON.stringify({style:value})})).status).toBe(201);
   expect(mocks.save).toHaveBeenCalledWith({style:value,ownerId:"owner",creatorName:"Author"});
   expect((await app().request("/api/v1/creative-styles",{method:"POST",headers,body:JSON.stringify({style:value,ownerId:null,source:"builtin",visibility:"public"})})).status).toBe(400);
   expect((await app().request("/api/v1/creative-styles/42",{method:"PUT",headers,body:JSON.stringify({style:value,baseVersion:2})})).status).toBe(200);
   expect(mocks.save).toHaveBeenLastCalledWith({style:value,baseVersion:2,ownerId:"owner",assetId:"42"});
 });
 it("records an exact applied version separately from favorite state",async()=>{
   const headers={"content-type":"application/json"};
   expect((await app().request("/api/v1/creative-styles/42/favorite",{method:"PUT",headers,body:JSON.stringify({isFavorite:true})})).status).toBe(200);
   expect(mocks.favorite).toHaveBeenCalledWith("owner","42",true);
   const response=await app().request("/api/v1/creative-styles/42/applied",{method:"POST",headers,body:JSON.stringify({version:2,creationDomain:"short_drama"})});
   expect(response.status).toBe(200);expect(mocks.applied).toHaveBeenCalledWith("owner","42",2,"short_drama");
 });
});
