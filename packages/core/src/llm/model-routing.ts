/**
 * 模型决定路由 —— 「选了哪个模型，就请求到这个模型所属的那家」。
 *
 * ── 为什么需要这个模块 ──
 *
 * 模型和服务商曾经是**两个各自独立的字段**（`service_key` + `default_model`），
 * 于是它们会飘：在「Env LLM」的模型列表里点了 agnes-2.5-pro，存下来却配着
 * 默认服务商 deepseek。请求打到 api.deepseek.com，人家回一句「支持的模型是
 * deepseek-v4-*，你传的是 agnes-2.5-pro」——而这句话用户看不到，表现就是
 * 「角色不说话 / 生成没反应」。
 *
 * 治本是让选择**自带路由**（存的时候模型和服务商一起存，见设置页与
 * user_model_config）。这个模块是第二道：**保存那一刻**拿上游真实的模型清单
 * 校验一次，配不通的组合根本存不进去。
 *
 * ── 为什么用 live /models 而不是静态清单 ──
 *
 * 静态 bank 覆盖不全：deepseek 这类只在 legacy preset 里的服务，
 * `getEndpoint()` 返回 undefined，于是原来那道 `modelBelongsToService`
 * 直接放行——对它是个空操作，什么也拦不住。上游自己报的清单才是真相。
 *
 * ── 拒绝的尺度 ──
 *
 * **只在能证伪时拒绝**。探测成功且清单里没有这个模型 → 拒。探测失败、超时、
 * 没配 key、清单为空 → 放行：那说明我们不知道，而「不知道」不该变成「不行」。
 */
import { listModelsForService } from "./service-presets.js";

export interface ModelRouteCheck {
  /** 这个组合能不能用。无法判断时也是 true —— 只在能证伪时才拦。 */
  readonly ok: boolean;
  /** 不 ok 时给用户看的话：说清楚是哪对组合、该怎么办。 */
  readonly message?: string;
  /** 上游报出来的可用模型（截断后的），给前端做「你是不是想选这个」。 */
  readonly available?: ReadonlyArray<string>;
}

/** 报错里列几个可用模型就够了——列几十个反而没人看。 */
const SHOWN = 8;

/**
 * 这个模型能不能走这家服务商。
 *
 * @param service 服务商 key（`deepseek` / `custom:Env LLM` 这种）
 * @param model   模型 id
 * @param probe   探上游模型清单。默认走 live /models；测试里注入假的。
 */
export async function checkModelRoute(
  service: string,
  model: string,
  probe: (service: string) => Promise<ReadonlyArray<{ readonly id: string }>> = defaultProbe,
): Promise<ModelRouteCheck> {
  const wanted = model.trim();
  if (!service.trim() || !wanted) return { ok: true };

  let models: ReadonlyArray<{ readonly id: string }>;
  try {
    models = await probe(service);
  } catch {
    // 探不到就不拦：可能只是网络抖了一下，不该因此不让人保存配置。
    return { ok: true };
  }
  // 空清单同理——没配 key、上游不支持 /models，都会是空的。
  if (models.length === 0) return { ok: true };

  const has = models.some((m) => m.id.toLowerCase() === wanted.toLowerCase());
  if (has) return { ok: true };

  const available = models.slice(0, SHOWN).map((m) => m.id);
  return {
    ok: false,
    available,
    message: `${service} 上没有 ${wanted} 这个模型。`
      + `它能用的是：${available.join("、")}${models.length > SHOWN ? " 等" : ""}。`
      + "在这个模型所属的那家服务商下重新点一次，服务商会跟着一起切过去。",
  };
}

/**
 * 真实探测：拿这个人自己的 key 去问上游要模型清单。
 *
 * **没 key 就不探**，直接返回空（= 放行）。理由有两条：拿不到清单本来就不该
 * 拦；以及不这么做的话，每次保存都要为一个注定失败的请求等上十秒。
 */
async function defaultProbe(service: string): Promise<ReadonlyArray<{ readonly id: string }>> {
  const { getServiceApiKey } = await import("./secrets.js");
  const key = await getServiceApiKey(undefined, service);
  if (!key) return [];
  return await listModelsForService(service, key);
}
