/**
 * 把 core 的凭证端口接到「当前请求是谁」上。
 *
 * core 只问一句「这次调用该用谁的 key」；答案要从请求身份来，而请求身份
 * 在 AsyncLocalStorage 里（见 auth-context）。这个适配器就是那两者之间
 * 唯一的一根线——放在 studio 而不是 core，是因为 core 不该认识 HTTP，
 * 也不该把 pg 拖进主 barrel。
 *
 * 没有登录身份时返回 null：core 那边会回落到环境变量（CLI / 单测 / 离线
 * 脚本走这条），而**有身份却查不到 key 时不回落**——理由见 llm/secrets.ts。
 */
import { setCredentialResolver, type CredentialResolver, type UserModelSelection } from "@skoob/core";
import {
  resolveApiKey, readUserModelConfig, resolveAllApiKeys, captureUserCredentialReference, captureUserCredentialConnection,
  putUserCredential, revokeUserCredential, listUserCredentials,
} from "@skoob/core/db";
import { currentIdentity } from "./auth-context.js";

const resolver: CredentialResolver = {
  /* 有没有人在说话。服务启动 / 后台工厂 / 定时任务时没有——那是平台自己在跑。 */
  hasIdentity: () => currentIdentity().userId !== null,
  /* 谁在说话。core 里按人过滤的地方（会话列表等）要用它。 */
  userId: () => currentIdentity().userId,
  async apiKey(serviceKey, reference): Promise<string | null> {
    const { userId } = currentIdentity();
    if (!userId) return null;
    return reference ? resolveApiKey(userId, serviceKey, reference) : resolveApiKey(userId, serviceKey);
  },
  async captureReference(serviceKey) {
    const {userId}=currentIdentity();
    return userId ? captureUserCredentialReference(userId,serviceKey) : null;
  },
  async captureConnection(serviceKey) {
    const {userId}=currentIdentity();
    return userId ? captureUserCredentialConnection(userId,serviceKey) : null;
  },
  async baseUrl(serviceKey: string): Promise<string | null> {
    const { userId } = currentIdentity();
    if (!userId) return null;
    const credentials = await listUserCredentials(userId);
    return credentials.find((entry) => entry.serviceKey === serviceKey)?.baseUrl || null;
  },
  async models(): Promise<UserModelSelection | null> {
    const { userId } = currentIdentity();
    if (!userId) return null;
    const cfg = await readUserModelConfig(userId);
    // 一行都没配过时别返回一个「全 null 的选择」——那会盖掉平台默认。
    const empty = !cfg.serviceKey && !cfg.defaultModel && !cfg.bulkModel
      && Object.keys(cfg.overrides).length === 0 && cfg.services.length === 0;
    if (empty) return null;
    return {
      serviceKey: cfg.serviceKey, defaultModel: cfg.defaultModel,
      bulkModel: cfg.bulkModel, overrides: cfg.overrides, services: cfg.services,
    };
  },
};

/** 服务启动时调一次。 */
export function installCredentialResolver(): void {
  setCredentialResolver(resolver);
}

/*
 * ── 给老调用点的替身 ──
 *
 * server.ts 里有十来处 `loadSecrets(root)` / `saveSecrets(root, …)`，
 * 都在「模型发现」「模型路由」「服务商密钥设置」这几条线上。它们要的
 * 从来就是「当前这个人的 key」，只是从前没有「人」这个概念，才退化成
 * 了读一个全局文件。
 *
 * 下面两个函数保持同样的形状（`{ services: { [k]: { apiKey } } }`），
 * 但数据来自 user_credential + 当前请求身份。没登录就是空表——
 * 不回落环境变量，理由见 llm/secrets.ts。
 */
export interface SecretsView {
  readonly services: Record<string, { readonly apiKey: string }>;
}

/** 当前请求这个人的全部 key。未登录 → 空表。 */
export async function currentUserSecrets(): Promise<SecretsView> {
  const { userId } = currentIdentity();
  if (!userId) return { services: {} };
  const keys = await resolveAllApiKeys(userId);
  const services: Record<string, { apiKey: string }> = {};
  for (const [service, apiKey] of Object.entries(keys)) services[service] = { apiKey };
  return { services };
}

/**
 * 当前这个人配了哪些 key —— 只带后四位，**不解密**。
 * 详情页展示走这条：展示一个尾号不需要把明文解出来。
 */
export async function currentUserCredentialSummaries() {
  const { userId } = currentIdentity();
  return userId ? listUserCredentials(userId) : [];
}

/** 模型路由要的 serviceKey → apiKey 平表。 */
export async function currentUserServiceKeys(): Promise<Record<string, string>> {
  const { userId } = currentIdentity();
  return userId ? resolveAllApiKeys(userId) : {};
}

/** 存一把 key 到当前这个人名下。未登录抛——不给匿名写入留口子。 */
export async function saveCurrentUserSecret(
  serviceKey: string,
  apiKey: string,
  extra: { readonly label?: string; readonly baseUrl?: string } = {},
): Promise<void> {
  const { userId } = currentIdentity();
  if (!userId) throw new Error("未登录：API Key 按用户存储，请先登录。");
  await putUserCredential({
    userId, serviceKey, apiKey,
    ...(extra.label ? { label: extra.label } : {}),
    ...(extra.baseUrl ? { baseUrl: extra.baseUrl } : {}),
    source: "byok",
  });
}

/** 删当前这个人在某家服务商下的 key。 */
export async function deleteCurrentUserSecret(serviceKey: string): Promise<void> {
  const { userId } = currentIdentity();
  if (!userId) throw new Error("未登录：API Key 按用户存储，请先登录。");
  await revokeUserCredential(userId, serviceKey);
}
