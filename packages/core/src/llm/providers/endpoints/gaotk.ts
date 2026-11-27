/**
 * OpenSkoob 中转站 — skoob 官方模型服务(gaotk.com)
 *
 * - 网关:https://lai.gaotk.com/v1(OpenAI-compatible /chat/completions + GET /models)
 * - 用户在设置里填自己在 OpenSkoob 领取的 API key 即可;模型列表走 live /models probe,
 *   按用户所在分组返回(free 分组可见「焚决-Free·公益池」的全部免费模型)。
 * - models 数组仅作无 key/probe 失败时的静态兜底(free 分组的公益池清单,
 *   2026-10-29 与中转站组 16/35 的白名单对齐),权威列表始终以中转站 /models 实时返回为准。
 */
import type { SkoobEndpoint, SkoobModel } from "../types.js";

const free = (id: string, context: number, output: number): SkoobModel => ({
  id,
  maxOutput: output,
  contextWindowTokens: context,
});

export const GAOTK: SkoobEndpoint = {
  id: "gaotk",
  label: "OpenSkoob 中转站",
  group: "aggregator",
  api: "openai-completions",
  get baseUrl() {
    return (typeof process !== "undefined" ? process.env.SKOOB_GAOTK_LLM_BASE?.trim() : undefined) || "https://lai.gaotk.com/v1";
  },
  checkModel: "conatus-free",
  temperatureRange: [0, 1],
  defaultTemperature: 0.7,
  writingTemperature: 1,
  // 免费档静态兜底;付费分组(deepseek 五折等)的模型以 live /models 为准。
  // 名单＝中转站「焚决-Free·公益池」白名单(组 16/35);上游名与七牛/kilo 一致,别加 openskoob- 前缀的旧名。
  models: [
    free("qiniu-nemotron-3-ultra-free", 1_000_000, 128_000),
    free("conatus-free", 128_000, 32_000),
    free("nvidia/nemotron-3-ultra-550b-a55b:free", 1_000_000, 128_000),
    free("nvidia/nemotron-3.5-lightning:free", 1_000_000, 128_000),
    free("nvidia/nemotron-3-super-120b-a12b:free", 1_000_000, 128_000),
    free("stepfun/step-3.7-flash:free", 128_000, 32_000),
    free("nex-agi/nex-n2.5-mini:free", 128_000, 32_000),
    free("thinkingmachines/inkling:free", 128_000, 32_000),
    free("poolside/laguna-s-2.1:free", 128_000, 32_000),
    free("liquid/lfm-2.5-2.6b:free", 128_000, 32_000),
  ],
};
