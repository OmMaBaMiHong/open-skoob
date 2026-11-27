/**
 * 用户触发的模型调用一律用**触发用户自己**在设置里选的服务、模型与 Key（谁触发谁付费，
 * 2026-09-24 决定）。平台付费的只有天魔脑洞批次（含配图），见 platform-identity；天工检测、封面都按触发的用户解析（2026-10-06 核对）。
 *
 * 此前知识库问答、藏书问答、天工改写读的是项目级配置（loadProjectConfig），线上项目配置
 * 只有占位地址，既不按用户计费也可能根本连不上。
 *
 * 治理 P2-2（2026-10-05）：本文件收编为模型调度器的用户档转发别名，解析逻辑唯一住在
 * `llm/model-resolver.ts`；保留签名供既有调用方（KB 问答/扫榜/记忆决策口）零改动。
 */
import type { LLMClient } from "@skoob/core";
import { resolveCallerLLM } from "./llm/model-resolver.js";

export interface UserLLM {
  readonly client: LLMClient;
  readonly service: string;
  readonly model: string;
}

/** 解析当前请求身份的模型；没有可用配置时返回 null（调用方给出「请先配置模型」）。 */
export async function resolveCurrentUserLLM(projectRoot: string): Promise<UserLLM | null> {
  const resolved = await resolveCallerLLM({ projectRoot, identity: "current", tolerant: true });
  return resolved ? { client: resolved.client, service: resolved.service, model: resolved.model } : null;
}
