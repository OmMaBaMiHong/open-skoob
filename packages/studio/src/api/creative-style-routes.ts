import { Hono } from "hono";
import { z } from "zod";
import { CreativeStyleDefinitionSchema, CREATIVE_STYLE_DIMENSIONS, CREATIVE_STYLE_OUTPUT_MODALITIES, SKILL_CREATION_DOMAINS,
  type CreativeStyleDetail, type CreativeStyleSummary, type CreativeStylePresentation } from "@skoob/core";
import { CreativeStyleError, listCreativeStyles, readCreativeStyle, saveCreativeStyle, listCreativeStyleFacets,
  setCreativeStyleFavorite, recordCreativeStyleApplied, coverUrl } from "@skoob/core/db";
import { currentIdentity } from "./auth-context.js";
import { ApiError } from "./errors.js";

const positive=z.number().int().positive();
const IdSchema=z.string().regex(/^[1-9]\d{0,18}$/u).refine(value=>BigInt(value)<=9223372036854775807n,"资源编号不合法");
const QuerySchema=z.object({scope:z.enum(["all","mine","favorites","recent"]).default("all"),domain:z.enum(SKILL_CREATION_DOMAINS).optional(),
  modality:z.enum(CREATIVE_STYLE_OUTPUT_MODALITIES).optional(),dimension:z.enum(CREATIVE_STYLE_DIMENSIONS).optional(),
  category:z.string().optional(),family:z.string().optional(),q:z.string().optional(),cursor:z.string().regex(/^\d+$/u).optional(),limit:z.coerce.number().int().positive().optional()});
const SaveSchema=z.object({style:CreativeStyleDefinitionSchema,assetId:IdSchema.optional(),baseVersion:positive.optional(),changelog:z.string().optional()}).strict();
function parse<S extends z.ZodTypeAny>(schema:S,raw:unknown):z.output<S> { const result=schema.safeParse(raw);if(!result.success)throw new ApiError(400,"INVALID_CREATIVE_STYLE",result.error.issues[0]?.message ?? "风格输入不合法");return result.data; }
function owner() { const identity=currentIdentity();if(!identity.userId || !identity.loggedIn)throw new ApiError(401,"LOGIN_REQUIRED","请先登录。");return identity.userId; }
async function presentation(value:CreativeStylePresentation):Promise<CreativeStylePresentation> {
  const media=async<T extends {objectKey?:string;url?:string;posterKey?:string;posterUrl?:string}>(item:T):Promise<T>=>({ ...item,
    ...(item.objectKey ? {url:await coverUrl(item.objectKey) ?? undefined} : {}),...(item.posterKey ? {posterUrl:await coverUrl(item.posterKey) ?? undefined} : {}) });
  return {...value,...(value.cover ? {cover:await media(value.cover)} : {}),samples:await Promise.all(value.samples.map(media)),media:await Promise.all(value.media.map(media))};
}
async function view<T extends CreativeStyleSummary|CreativeStyleDetail>(style:T):Promise<T> { return {...style,presentation:await presentation(style.presentation)}; }
export function registerCreativeStyleRoutes(parent:Hono) {
  const app=new Hono();
  app.onError((error,c)=>{if(error instanceof ApiError)return c.json({error:{code:error.code,message:error.message}},error.status as 400);
    if(error instanceof CreativeStyleError)return c.json({error:{code:error.code,message:error.message}},error.code==="NOT_FOUND"?404:error.code==="VERSION_CONFLICT"?409:400);throw error;});
  app.get("/api/v1/creative-styles",async c=>{
    const query=parse(QuerySchema,c.req.query()),userId=query.scope==="all"?currentIdentity().userId ?? null:owner();
    const result=await listCreativeStyles({...query,userId});return c.json({...result,items:await Promise.all(result.items.map(view))});
  });
  app.get("/api/v1/creative-styles/facets",async c=>{
    const query=parse(QuerySchema,c.req.query()),userId=query.scope==="all"?currentIdentity().userId ?? null:owner();
    return c.json(await listCreativeStyleFacets({...query,userId}));
  });
  app.get("/api/v1/creative-styles/:id",async c=>{
    const style=await readCreativeStyle(parse(IdSchema,c.req.param("id")),c.req.query("version")===undefined?undefined:parse(z.coerce.number().int().positive(),c.req.query("version")),currentIdentity().userId ?? null);
    if(!style)throw new ApiError(404,"CREATIVE_STYLE_NOT_FOUND","风格不存在或无权访问。");return c.json({style:await view(style)});
  });
  app.post("/api/v1/creative-styles",async c=>{
    const userId=owner(),body=parse(SaveSchema,await c.req.json());
    if(body.assetId && !body.baseVersion)throw new ApiError(400,"INVALID_CREATIVE_STYLE","修改风格需要已有版本号。");
    return c.json({style:await view(await saveCreativeStyle({...body,ownerId:userId,creatorName:currentIdentity().user?.displayName || currentIdentity().user?.username || undefined}))},201);
  });
  app.put("/api/v1/creative-styles/:id",async c=>{
    const userId=owner(),body=parse(SaveSchema.omit({assetId:true}).extend({baseVersion:positive}),await c.req.json());
    return c.json({style:await view(await saveCreativeStyle({...body,assetId:parse(IdSchema,c.req.param("id")),ownerId:userId}))});
  });
  app.put("/api/v1/creative-styles/:id/favorite",async c=>{
    const userId=owner(),body=parse(z.object({isFavorite:z.boolean()}).strict(),await c.req.json());return c.json(await setCreativeStyleFavorite(userId,parse(IdSchema,c.req.param("id")),body.isFavorite));
  });
  app.post("/api/v1/creative-styles/:id/applied",async c=>{
    const userId=owner(),body=parse(z.object({version:positive,creationDomain:z.enum(SKILL_CREATION_DOMAINS).optional()}).strict(),await c.req.json());
    return c.json(await recordCreativeStyleApplied(userId,parse(IdSchema,c.req.param("id")),body.version,body.creationDomain));
  });
  parent.route("/",app);
}
