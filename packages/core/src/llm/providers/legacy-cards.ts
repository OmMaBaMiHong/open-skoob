/**
 * 存量服务的模型卡 —— 只供参数查询，不进服务列表。
 *
 * 2026-08-27 的产品决策把内置服务收敛到 GAOTK + CUSTOM 两个入口，其余
 * provider 定义下线；存量用户 skoob.json 里配的 deepseek / moonshot 等
 * 作为「用户级自定义服务」继续可用，温度这类参数由 `service-presets.ts` 提供。
 *
 * 但那次下线**漏掉了模型能力参数**：上下文窗口与最大输出没人再提供，
 * `lookupModel` 查不到卡，`createLLMClient` 就退回 128K 兜底。
 *
 * 代价是实打实的：`deepseek-v4-flash` 真实窗口 100 万 token，却被按 12.8 万
 * 拦下。拆一本 1440 章的书时，归并与资产抽取接连报「超出上下文窗口」，
 * 整条链路卡死几小时 —— 而那个限制根本不存在。
 *
 * 所以这里只补回**模型卡查询**这一件事：
 *   - `getAllEndpoints()` 不变，服务列表里仍然只有 GAOTK 与 CUSTOM；
 *   - `lookupModel` 在两层都 miss 后，回落到这里查参数。
 * 产品决策不受影响，存量配置不再被一个假限制掐住。
 */
import type { SkoobEndpoint } from "./types.js";
import { ANTHROPIC } from "./endpoints/anthropic.js";
import { BAILIAN } from "./endpoints/bailian.js";
import { DEEPSEEK } from "./endpoints/deepseek.js";
import { GOOGLE } from "./endpoints/google.js";
import { KKAIAPI } from "./endpoints/kkaiapi.js";
import { MINIMAX } from "./endpoints/minimax.js";
import { MOONSHOT } from "./endpoints/moonshot.js";
import { OLLAMA } from "./endpoints/ollama.js";
import { OPENAI } from "./endpoints/openai.js";
import { OPENROUTER } from "./endpoints/openrouter.js";
import { PPIO } from "./endpoints/ppio.js";
import { VOLCENGINE } from "./endpoints/volcengine.js";
import { ZHIPU } from "./endpoints/zhipu.js";

/** 与 SERVICE_PRESETS 里的 legacy 服务一一对应（siliconflow 无 endpoint 定义）。 */
export const LEGACY_ENDPOINTS: readonly SkoobEndpoint[] = [
  ANTHROPIC, BAILIAN, DEEPSEEK, GOOGLE, KKAIAPI, MINIMAX,
  MOONSHOT, OLLAMA, OPENAI, OPENROUTER, PPIO, VOLCENGINE, ZHIPU,
];

const BY_ID = new Map(LEGACY_ENDPOINTS.map((endpoint) => [endpoint.id, endpoint]));

/** 按服务 id 取存量 endpoint 定义（仅用于查模型参数）。 */
export function getLegacyEndpoint(id: string): SkoobEndpoint | undefined {
  return BY_ID.get(id);
}
