import type {AdaptationLLM} from "./tianmo-adaptation.js";
import {resolveCallerLLM} from "./llm/model-resolver.js";

/** Public scoring uses the same service owner as background cards, never a visiting user's key. */
export async function buildAdaptationLLM(root:string,options:{public?:boolean;signal?:AbortSignal}={}):Promise<AdaptationLLM> {
  const resolved = await resolveCallerLLM({
    projectRoot: root,
    identity: options.public ? "owner" : "current",
    selectionRequired: true,
    missingConfigMessage: "尚未配置可用的改写模型服务，请检查模型设置。",
    signal: options.signal,
  });
  return {model:resolved.model,provider:resolved.service,usage:()=>resolved.usages,complete:resolved.complete};
}
