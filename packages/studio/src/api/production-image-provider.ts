import { readFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import {
  generateImageFromPrompt, resolveCoverGenerationRequest, resolveCoverProviderPreset, resolveModelForPurpose,
  resolveServiceBaseUrl, resolveServiceModelsBaseUrl, resolveUserCredentialConnection, resolveUserApiKey,
  type ShortFictionCoverRequest, type ProductionImageCreateInput,
} from "@skoob/core";
import type { ProductionExecutionConnection } from "@skoob/core/db";

export interface ProductionImageConnection extends ProductionExecutionConnection {
  readonly protocol: "images" | "responses" | "gemini";
}
export class ProductionImageProviderError extends Error {
  constructor(message:string,readonly status?:number,readonly definitive=false,readonly notDispatched=false){super(message);}
}
/** Agnes returned an explicit rejection with no generation handle. */
export function isRejectedAgnesImageRequest(message: string): boolean {
  return /HTTP 429\s+\{[^\n]*"type"\s*:\s*"AgnesAI_error"[^\n]*"code"\s*:\s*"rate_limit_exceeded"/u.test(message);
}
export interface ProductionImageProvider {
  connection(input:Pick<ProductionImageCreateInput,"service"|"model"|"location">):Promise<ProductionImageConnection>;
  /** Current adapter returns the original synchronously; it has no recoverable provider handle. */
  submit(connection:ProductionImageConnection,input:ProductionImageCreateInput,reference?:{body:Uint8Array;contentType:string}):Promise<{body:Uint8Array;contentType:string}>;
  dimensions(body:Uint8Array):Promise<{width:number;height:number}>;
}
const redact=(error:unknown,secret?:string)=>{
  const value=error instanceof Error?error.message:String(error);
  return secret?value.split(secret).join("[redacted]"):value;
};
async function configuredCoverService(root:string):Promise<string|undefined>{
  const image=await resolveModelForPurpose("image");
  if(image?.service)return image.service;
  try{const config=JSON.parse(await readFile(join(root,"skoob.json"),"utf8")) as {llm?:{cover?:{service?:unknown}}};
    return typeof config.llm?.cover?.service==="string"?config.llm.cover.service:undefined;
  }catch{return undefined;}
}
async function capture(service:string,expectedKey?:string){
  // Cover's separately configured key takes precedence, just as in the original resolver.
  for(const key of [`cover:${service}`,service]){
    const snapshot=await resolveUserCredentialConnection(key);
    if(!snapshot)continue;
    const apiKey=await resolveUserApiKey(key,snapshot.reference);
    if(!apiKey)continue;
    if(expectedKey&&apiKey!==expectedKey)continue;
    return {snapshot,apiKey};
  }
  throw new ProductionImageProviderError("所选生图服务没有可保存的当前用户凭据版本；请在模型配置中保存该服务的生图凭据。",400,true,true);
}

/** Reuses the existing image adapter, with only the credential version rehydrated at execution. */
export function createProductionImageProvider(root:string):ProductionImageProvider{
  return {
    async connection(input){
      if(input.location==="local")throw new ProductionImageProviderError("本机图片执行需使用 ComfyUI 工作流；当前图片接口走用户已配置的云端生图服务。",400,true,true);
      if(!input.service){
        const resolved=await resolveCoverGenerationRequest({root});
        const service=await configuredCoverService(root);
        if(!service)throw new ProductionImageProviderError("请为图片用途选择服务，才能保存本次模型和凭据版本。",400,true,true);
        const {snapshot}=await capture(service,resolved.apiKey);
        return {service,model:input.model??resolved.model,protocol:resolved.api,baseUrl:resolved.baseUrl,
          ...(resolved.endpoint?{endpoint:resolved.endpoint}:{}),credentialReference:snapshot.reference};
      }
      const service=input.service;
      const {snapshot}=await capture(service);
      const preset=resolveCoverProviderPreset(service);
      const current=await resolveModelForPurpose("image");
      const model=input.model??(current?.service===service?current.model:undefined)??preset?.defaultModel;
      if(!model)throw new ProductionImageProviderError("请为所选图片服务选择真实生图模型。",400,true,true);
      const baseUrl=resolveServiceBaseUrl(service,snapshot.configuredBaseUrl||preset?.baseUrl||resolveServiceModelsBaseUrl(service)).replace(/\/+$/u,"");
      if(!baseUrl)throw new ProductionImageProviderError("所选生图服务缺少接口地址。",400,true,true);
      const protocol=preset?.api??"images";
      return {service,model,protocol,baseUrl,credentialReference:snapshot.reference};
    },
    async submit(connection,input,reference){
      if(reference&&connection.protocol!=="images")throw new ProductionImageProviderError("当前图片协议没有已接入的参考图参数，原图未被忽略；可选择支持参考图的图片服务。",400,true,true);
      if(!connection.credentialReference)throw new ProductionImageProviderError("本任务没有提交时的凭据引用，未改用当前配置重新生成。",400,true,true);
      let apiKey:string|null;
      try{apiKey=await resolveUserApiKey(connection.credentialReference.serviceKey,connection.credentialReference);}
      catch{throw new ProductionImageProviderError("提交时的凭据暂时无法读取；原任务尚未发送，可从同一任务恢复。",503,false,true);}
      if(!apiKey)throw new ProductionImageProviderError("提交时的凭据版本已不可用；原任务保留，未切换其他凭据。",400,true,true);
      const request:ShortFictionCoverRequest={api:connection.protocol,baseUrl:connection.baseUrl,model:connection.model,apiKey,
        ...(connection.endpoint?{endpoint:connection.endpoint}:{})};
      try{
        const image=await generateImageFromPrompt(request,input.prompt,input.size,undefined,{
          ...input.parameters,...(reference?{referenceImage:{data:reference.body,contentType:reference.contentType}}:{}),
        });
        return {body:new Uint8Array(image.buffer),contentType:image.extension==="jpg"?"image/jpeg":"image/png"};
      }catch(error){
        const message=redact(error,apiKey);
        // Only an actual rejecting response establishes rejection. Transport errors
        // after POST retain uncertainty and are never converted into automatic retries.
        throw new ProductionImageProviderError(message,undefined,/HTTP (400|401|403|404|422)\b/u.test(message) || isRejectedAgnesImageRequest(message));
      }
    },
    async dimensions(body){
      const actual=await sharp(Buffer.from(body)).metadata();
      if(!actual.width||!actual.height)throw new Error("图片原件尚未读到真实尺寸。");
      return {width:actual.width,height:actual.height};
    },
  };
}
export const productionImageProvider=createProductionImageProvider(process.cwd());
