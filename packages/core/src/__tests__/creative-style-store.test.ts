import { beforeAll,afterAll,beforeEach,describe,it,expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { readFile } from "node:fs/promises";
import type { Pool } from "pg";
import { __setPoolForTest } from "../db/pool.js";
import { CreativeStyleDefinitionSchema,creativeStyleGuidance,type CreativeStyleDefinition } from "../creative-styles/creative-styles.js";
import { saveCreativeStyle,readCreativeStyle,findCreativeStyleBySlug,listCreativeStyles,listCreativeStyleFacets,setCreativeStyleFavorite,recordCreativeStyleApplied } from "../db/creative-style-store.js";
type Target={query<Row=Record<string,unknown>>(sql:string,params?:unknown[]):Promise<{rows:Row[];affectedRows?:number}>};
let database:PGlite;
function pool(db:PGlite):Pool {
  const direct=db as unknown as Target & {transaction<T>(callback:(tx:Target)=>Promise<T>):Promise<T>};
  return {query:async(sql:string,params?:unknown[])=>direct.query(sql,params),connect:async()=>{
    let target:Target=direct,settle:((commit:boolean)=>void)|undefined,tx:Promise<unknown>|undefined;
    return {query:async(sql:string,params?:unknown[])=>{
      if(sql==="BEGIN") {let started!:()=>void;const ready=new Promise<void>(resolve=>started=resolve);const done=new Promise<boolean>(resolve=>settle=resolve);
        tx=direct.transaction(async handle=>{target=handle;started();if(!await done)throw Error("rollback");});tx.catch(()=>undefined);await ready;return {rows:[]};}
      if(sql==="COMMIT"||sql==="ROLLBACK") {settle?.(sql==="COMMIT");try{await tx;}catch(error){if(sql!=="ROLLBACK")throw error;}return {rows:[]};}
      return target.query(sql,params);
    },release:()=>undefined};
  },on:()=>undefined,end:async()=>undefined} as unknown as Pool;
}
const style:CreativeStyleDefinition={title:"水墨镜头",summary:"水墨构图与运镜",creationDomains:["short_drama","motion_comic"],outputModalities:["text","image","video"],styleDimensions:["visual","camera"],themeIds:["乡村"],visualFamilies:["ink"],applicationScenes:["self_media"],tags:["水墨"],consumption:{text:{guidance:"用景别描述画面"},image:{prompt:"水墨构图"},video:{prompt:"缓慢推进"}},presentation:{samples:[],media:[]},genreRefs:[],provenance:{label:"内置方法"}};
const builtin=(value=style,slug?:string)=>saveCreativeStyle({ownerId:null,source:"builtin",visibility:"public",reviewStatus:"approved",style:value,slug});
beforeAll(async()=>{
 database=await PGlite.create({dataDir:"memory://"});__setPoolForTest(pool(database));
 await database.exec(`CREATE TABLE asset(id BIGSERIAL PRIMARY KEY,type TEXT,subtype TEXT,slug TEXT,title TEXT,summary TEXT,tags TEXT[],creator_user_id TEXT,creator_name TEXT,visibility TEXT,review_status TEXT,version INTEGER DEFAULT 1,source TEXT,cover_key TEXT DEFAULT '',creation_domains TEXT[] DEFAULT '{}',application_scenes TEXT[] DEFAULT '{}',presentation JSONB DEFAULT '{}',updated_at TIMESTAMPTZ DEFAULT now());
 CREATE TABLE asset_content(id BIGSERIAL PRIMARY KEY,asset_id BIGINT,path TEXT,content TEXT,updated_at TIMESTAMPTZ DEFAULT now(),UNIQUE(asset_id,path));
 CREATE TABLE asset_version(id BIGSERIAL PRIMARY KEY,asset_id BIGINT,version INTEGER,content JSONB,changelog TEXT,created_by TEXT,created_at TIMESTAMPTZ DEFAULT now(),UNIQUE(asset_id,version));
 CREATE TABLE user_preference(id BIGSERIAL PRIMARY KEY,user_id TEXT,scope TEXT,value JSONB DEFAULT '{}',updated_at TIMESTAMPTZ DEFAULT now(),UNIQUE(user_id,scope));
 CREATE TABLE asset_usage(id BIGSERIAL PRIMARY KEY,asset_id BIGINT);
 CREATE TABLE production_media(id BIGSERIAL PRIMARY KEY,owner_user_id TEXT,object_key TEXT);
 CREATE TABLE agent(id BIGSERIAL PRIMARY KEY,owner_user_id TEXT);
 CREATE TABLE agent_media(id BIGSERIAL PRIMARY KEY,agent_id BIGINT,object_key TEXT);`);
 await database.exec(await readFile(new URL("../db/migrations/179_creative_style_library.sql",import.meta.url),"utf8"));
},120000);
afterAll(async()=>{__setPoolForTest(null);await database?.close();});
beforeEach(async()=>{await database.exec("TRUNCATE asset,asset_content,asset_version,user_preference,asset_usage,production_media,agent,agent_media RESTART IDENTITY");});
describe("versioned creative style library",()=>{
 it("keeps media previews independent from output applicability and validates declared consumption",()=>{
   const value=CreativeStyleDefinitionSchema.parse({...style,creationDomains:["general"],outputModalities:["text"],consumption:{text:{guidance:"文字风格"}},presentation:{media:[{type:"video",url:"https://example.test/showcase.mp4"}]}});
   expect(value.outputModalities).toEqual(["text"]);
   expect(CreativeStyleDefinitionSchema.safeParse({...style,outputModalities:[]}).success).toBe(false);
   expect(CreativeStyleDefinitionSchema.safeParse({...style,outputModalities:["video"],consumption:{text:{guidance:"文字"}}}).success).toBe(false);
 });
 it("uses the shared asset/content/version tables and fixed references without generation",async()=>{
   const saved=await builtin(style,"ink-built-in");expect(saved.assetId).toMatch(/^\d+$/);expect(saved.source.kind).toBe("builtin");expect(saved.version).toBe(1);
   expect((await database.query("SELECT type,subtype,output_modalities FROM asset")).rows).toEqual([{type:"prompt_template",subtype:"creative_style",output_modalities:["text","image","video"]}]);
   expect((await database.query("SELECT path FROM asset_content")).rows).toEqual([{path:"creative-style.json"}]);
   expect((await findCreativeStyleBySlug("ink-built-in",null))?.assetId).toBe(saved.assetId);
   expect(creativeStyleGuidance(saved,"image")).toContain("水墨构图");expect(creativeStyleGuidance(saved,"image")).not.toContain("缓慢推进");
 });
 it("protects private styles and old public versions when an author edits a private draft",async()=>{
   const saved=await saveCreativeStyle({ownerId:"author",style,visibility:"public",reviewStatus:"approved"});
   const next=await saveCreativeStyle({ownerId:"author",assetId:saved.assetId,baseVersion:1,style:{...style,title:"新私有草稿",themeIds:["四合院"]}});
   expect(next.version).toBe(2);expect(next.visibility).toBe("private");
   expect((await readCreativeStyle(saved.assetId,1,"reader"))?.title).toBe(style.title);
   expect(await readCreativeStyle(saved.assetId,2,"reader")).toBeNull();
   expect((await readCreativeStyle(saved.assetId,undefined,"author"))?.title).toBe("新私有草稿");
   expect((await listCreativeStyles({userId:"reader",category:"乡村"})).items.map(item=>item.title)).toEqual([style.title]);
   expect((await listCreativeStyles({userId:"reader",category:"四合院"})).items).toEqual([]);
   expect((await listCreativeStyles({userId:"author",scope:"mine",category:"四合院"})).items[0]?.version).toBe(2);
   await expect(saveCreativeStyle({ownerId:"other",assetId:saved.assetId,baseVersion:2,style})).rejects.toMatchObject({code:"NOT_FOUND"});
   await expect(saveCreativeStyle({ownerId:"author",assetId:saved.assetId,baseVersion:1,style})).rejects.toMatchObject({code:"VERSION_CONFLICT"});
 });
 it("filters independent fields before pagination, including general domain and complete facets",async()=>{
   const first=await builtin({...style,title:"一",creationDomains:["general"]});
   const second=await builtin({...style,title:"二",themeIds:["科学修仙"],visualFamilies:["realism"]});
   for(let index=0;index<3;index++)await builtin({...style,title:`文本${index}`,outputModalities:["text"],consumption:{text:{guidance:"文字"}}});
   const page=await listCreativeStyles({userId:null,domain:"short_drama",modality:"image",dimension:"visual",limit:1});
   expect(page.items.map(item=>item.assetId)).toEqual([second.assetId]);expect(page.nextCursor).toBe("1");
   expect((await listCreativeStyles({userId:null,domain:"short_drama",modality:"image",limit:1,cursor:page.nextCursor!})).items.map(item=>item.assetId)).toEqual([first.assetId]);
   expect((await listCreativeStyles({userId:null,domain:"novel",modality:"video"})).items.map(item=>item.assetId)).toEqual([first.assetId]);
   expect((await listCreativeStyleFacets({userId:null,modality:"image"})).themes).toEqual(["乡村","科学修仙"]);
 });
 it("atomically persists per-user favorites and recent applications without writing metering events",async()=>{
   const one=await builtin(),two=await builtin({...style,title:"第二条"});
   await Promise.all([setCreativeStyleFavorite("user",one.assetId,true),setCreativeStyleFavorite("user",two.assetId,true)]);
   expect((await listCreativeStyles({userId:"user",scope:"favorites"})).items).toHaveLength(2);
   expect((await listCreativeStyles({userId:"other",scope:"favorites"})).items).toEqual([]);
   const applied=await recordCreativeStyleApplied("user",one.assetId,1,"short_drama");
   expect((await listCreativeStyles({userId:"user",scope:"recent"})).items).toEqual([expect.objectContaining({assetId:one.assetId,lastUsed:applied.lastUsed,isFavorite:true})]);
   await setCreativeStyleFavorite("user",one.assetId,false);
   expect((await listCreativeStyles({userId:"user",scope:"favorites"})).items.map(item=>item.assetId)).toEqual([two.assetId]);
   expect((await database.query("SELECT * FROM asset_usage")).rows).toHaveLength(0);
   const pref=(await database.query<{value:Record<string,unknown>}>("SELECT value FROM user_preference")).rows[0]!.value;
   expect(pref).toHaveProperty(`recentApplied.${one.assetId}`);expect(pref).toHaveProperty(`favorites.${two.assetId}`);
 });
 it("allows owned originals and current asset covers while rejecting another owner's internal media keys",async()=>{
   await database.query("INSERT INTO production_media(owner_user_id,object_key) VALUES('author','own.png'),('other','private.png')");
   const saved=await saveCreativeStyle({ownerId:"author",style:{...style,presentation:{cover:{objectKey:"own.png",url:"https://signed.test/temporary"},samples:[],media:[]}}});
   expect(saved.presentation.cover).toEqual({objectKey:"own.png"});
   await expect(saveCreativeStyle({ownerId:"author",style:{...style,presentation:{cover:{objectKey:"private.png"},samples:[],media:[]}}})).rejects.toMatchObject({code:"INVALID_MEDIA"});
   await database.query("UPDATE asset SET cover_key='uploaded.webp' WHERE id=$1",[saved.assetId]);
   expect((await readCreativeStyle(saved.assetId,1,"author"))?.presentation.cover).toEqual({objectKey:"uploaded.webp"});
 });
 it("keeps recent applications pinned to the exact used version while other scopes use the latest readable version",async()=>{
   const first=await builtin({...style,title:"用过的第一版"});
   await recordCreativeStyleApplied("reader",first.assetId,1,"short_drama");
   await setCreativeStyleFavorite("reader",first.assetId,true);
   await saveCreativeStyle({ownerId:null,source:"builtin",visibility:"public",reviewStatus:"approved",assetId:first.assetId,baseVersion:1,style:{...style,title:"后来发布的第二版"}});
   expect((await listCreativeStyles({userId:"reader",scope:"recent"})).items[0]).toMatchObject({assetId:first.assetId,version:1,title:"用过的第一版"});
   expect((await listCreativeStyles({userId:"reader",scope:"favorites"})).items[0]?.version).toBe(2);
   expect((await listCreativeStyles({userId:"reader",scope:"all"})).items[0]?.version).toBe(2);
   await database.query("UPDATE asset SET visibility='private' WHERE id=$1",[first.assetId]);
   expect((await listCreativeStyles({userId:"reader",scope:"recent"})).items).toEqual([]);
 });
 it("does not infer outputs from preview art or assign text to production workflows during migration",async()=>{
   await database.query("INSERT INTO asset(type,subtype) VALUES('genre',''),('prompt_template','brainstorm-synopsis'),('production_workflow','drama'),('prompt_template','production_media_preset')");
   await database.exec(await readFile(new URL("../db/migrations/179_creative_style_library.sql",import.meta.url),"utf8"));
   expect((await database.query("SELECT output_modalities FROM asset ORDER BY id")).rows.map(row=>row.output_modalities)).toEqual([["text"],["text"],[],[]]);
 });
});
