/**
 * 「这次调用该用哪个模型」——按人，不按文件。
 *
 * ── 之前是什么样 ──
 *
 * 模型配置全在 `skoob.json`：`llm.services` / `llm.defaultModel` /
 * `llm.cover` / `modelOverrides`。全局一份，A 改一次默认模型，B 正在跑的
 * 创作跟着换；A 配的生图服务，B 也在用。
 *
 * user_model_config 表和 /account/models 接口早先就建好了，**但没有任何
 * 代码去读它**——表 0 行，配置实际还是从文件走。这个模块就是把消费端接上。
 *
 * ── 顺序：自己的 → 平台默认 ──
 *
 * 库里有就用库里的；没有回落 `skoob.json`（平台默认，也是新用户还没配时
 * 该看到的东西）。回落到文件是**只读**的：写一律进库，不再往 json 里写。
 */
import { resolveUserModels, type UserModelSelection } from "./credential-port.js";

/**
 * 模型路由的取值：只换模型 id（字符串），或连服务商一起换（对象）。
 *
 * 对象形态里 `model` 必填 —— 与 pipeline 的 AgentLLMOverride 同一口径。
 * 「只换服务商不换模型」没有意义：换了家服务商，原来的模型 id 多半不存在。
 */
export type ModelOverrideValue = string | { readonly model: string; readonly service?: string };

export interface EffectiveModelConfig {
  /** 默认服务商 key（与 user_credential.service_key 一致）。 */
  readonly serviceKey: string | null;
  readonly defaultModel: string | null;
  /** 批量档（章节正文这类高频调用）。 */
  readonly bulkModel: string | null;
  /** 按用途路由：agent 名 / 'image' / 'deai-scorer' → 模型或完整覆盖。 */
  readonly overrides: Readonly<Record<string, ModelOverrideValue>>;
  /**
   * 用户自己加的服务端点（baseUrl / apiFormat / temperature…）。
   * 平台预置的那几家不进这里，只有他自己加的 custom:* 才进。
   */
  readonly services: ReadonlyArray<UserModelSelection["services"][number]>;
  /** 这份配置是不是这个人自己的（false 表示落到了平台默认）。 */
  readonly fromUser: boolean;
}

const EMPTY: EffectiveModelConfig = {
  serviceKey: null, defaultModel: null, bulkModel: null, overrides: {},
  services: [], fromUser: false,
};

function fromSelection(selection: UserModelSelection): EffectiveModelConfig {
  return {
    serviceKey: selection.serviceKey,
    defaultModel: selection.defaultModel,
    bulkModel: selection.bulkModel,
    overrides: selection.overrides as Readonly<Record<string, ModelOverrideValue>>,
    services: selection.services,
    fromUser: true,
  };
}

/**
 * 当前调用者的模型配置。
 *
 * 拿不到（没登录、没配过、没装解析器）时返回 `fromUser: false` 的空配置，
 * 调用方据此回落到 `skoob.json`。**不在这里读文件**——core 的这一层不该
 * 知道项目目录长什么样，回落由已经在读配置的那些地方做。
 */
export async function effectiveModelConfig(): Promise<EffectiveModelConfig> {
  const selection = await resolveUserModels();
  return selection ? fromSelection(selection) : EMPTY;
}

/**
 * 某个用途该用哪个模型。
 *
 * `image` / `deai-scorer` 这类用途和 agent 名走同一张表——它们本来就是
 * 同一个问题（"这一步用哪个模型"），分两套配置只会让人配了一处以为全配了。
 */
export async function resolveModelForPurpose(
  purpose: string,
): Promise<{ readonly model: string; readonly service?: string } | undefined> {
  const config = await effectiveModelConfig();
  const value = config.overrides[purpose];
  if (!value) return undefined;
  if (typeof value === "string") return value.trim() ? { model: value.trim() } : undefined;
  const model = value.model?.trim();
  const service = value.service?.trim();
  if (!model) return undefined;
  return { model, ...(service ? { service } : {}) };
}
