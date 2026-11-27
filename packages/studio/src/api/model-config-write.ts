/**
 * 写模型配置的唯一入口 —— 校验在这里，不在调用方。
 *
 * ── 为什么要收口 ──
 *
 * 能写 user_model_config 的地方有六处：设置页保存、导入环境变量、模型路由、
 * 默认模型、封面配置、删服务商。校验挂在其中一条上时，另外五条照样能存进
 * 「deepseek + agnes-2.5-pro」这种打不通的组合——而这类组合的表现是「角色
 * 不说话 / 生成没反应」，从现象根本查不到配置上去。
 *
 * 分散到各个路由迟早漏一条，而漏掉的那条就是入口。所以和封面的大小/类型限制
 * 同一个道理：约束写在这一层。
 *
 * ── 校验的尺度 ──
 *
 * 只在**能证伪**时拒绝（见 core 的 checkModelRoute）：上游清单里明确没有这个
 * 模型才拦；探不到、没配 key、清单为空一律放行——「不知道」不该变成「不行」。
 */
import {
  readUserModelConfig, saveUserModelConfig, saveUserCredentialAndModelConfig,
  type UserModelConfig, type SaveModelConfigInput, type ModelRouteValue, type PutCredentialInput,
} from "@skoob/core/db";
import { checkModelRoute } from "@skoob/core";

export class ModelRouteRejected extends Error {
  constructor(readonly available: ReadonlyArray<string>, message: string) {
    super(message);
    this.name = "ModelRouteRejected";
  }
}

/** 从路由取值里拆出「模型」和「它要走哪家」。 */
function pairOf(
  value: ModelRouteValue,
  fallbackService: string | null,
): { readonly service: string | null; readonly model: string } {
  if (typeof value === "string") return { service: fallbackService, model: value };
  return { service: value.service ?? fallbackService, model: value.model };
}

export interface CheckedSaveResult {
  readonly config: UserModelConfig;
  /**
   * 被顺手清掉的字段。
   *
   * 换服务商时旧的默认模型多半不属于新那家。这时**清掉**比拒绝合理：
   * 「先切服务商、再挑模型」是正常操作顺序，拒绝会把人卡在第一步；而留着
   * 不管就是一个指向别家模型的值，下次调用打不通还看不出为什么。
   */
  readonly cleared: ReadonlyArray<string>;
}

/** 探某家服务商有哪些模型。 */
export type ModelProbe = (service: string) => Promise<ReadonlyArray<{ readonly id: string }>>;

/**
 * 「这里查不到清单」—— 显式表态不校验。
 *
 * 有这个常量是因为 probe **必传**：可选参数会静默回落到实时 /models，
 * 那在交互路径上是最长十秒的卡顿，在测试里是一条谁也没想到的网络依赖。
 * 不能校验就明写出来，别让它偷偷发生。
 */
export const NO_MODEL_PROBE: ModelProbe = async () => [];

/**
 * 校验后保存。
 *
 * @param probe 怎么知道一家服务商有哪些模型。查不到就放行——只在能证伪时拦。
 */
export async function saveModelConfigChecked(
  userId: string,
  patch: SaveModelConfigInput,
  probe: ModelProbe,
  credential?: PutCredentialInput,
): Promise<CheckedSaveResult> {
  const current = await readUserModelConfig(userId);
  // 这次写完之后生效的默认服务商——没带就沿用原来的。
  const service = ("serviceKey" in patch ? patch.serviceKey : current.serviceKey) ?? null;

  const check = async (candidateService: string | null, model: string): Promise<void> => {
    if (!candidateService || !model.trim()) return;
    const verdict = await checkModelRoute(candidateService, model, probe);
    if (!verdict.ok) throw new ModelRouteRejected(verdict.available ?? [], verdict.message ?? "模型与服务商对不上。");
  };

  // 1. 显式写进来的模型：对不上就拒绝——这是用户刚做的选择，得让他知道。
  if ("defaultModel" in patch && patch.defaultModel) await check(service, patch.defaultModel);
  if ("bulkModel" in patch && patch.bulkModel) await check(service, patch.bulkModel);
  if ("overrides" in patch && patch.overrides) {
    for (const value of Object.values(patch.overrides)) {
      const pair = pairOf(value, service);
      await check(pair.service, pair.model);
    }
  }

  /*
   * 2. 只换了服务商时，回头看**已经存着**的那些模型还成不成立。
   *
   * 这是漂移真正发生的地方：换了家服务商，原来的默认模型留在那儿，
   * 两个字段各说各的。对不上就清掉，并在返回里说清楚清了什么。
   */
  const cleared: string[] = [];
  const effective: SaveModelConfigInput = { ...patch };
  if ("serviceKey" in patch && patch.serviceKey && patch.serviceKey !== current.serviceKey) {
    if (!("defaultModel" in patch) && current.defaultModel) {
      if (!(await checkModelRoute(patch.serviceKey, current.defaultModel, probe)).ok) {
        (effective as { defaultModel?: string | null }).defaultModel = null;
        cleared.push("defaultModel");
      }
    }
    if (!("bulkModel" in patch) && current.bulkModel) {
      if (!(await checkModelRoute(patch.serviceKey, current.bulkModel, probe)).ok) {
        (effective as { bulkModel?: string | null }).bulkModel = null;
        cleared.push("bulkModel");
      }
    }
  }

  return { config: credential
    ? await saveUserCredentialAndModelConfig({ ...credential, userId }, effective)
    : await saveUserModelConfig(userId, effective), cleared };
}
