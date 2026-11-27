/**
 * 服务商 API key 的取用口。
 *
 * 从前这里读写 `.skoob/secrets.json`——一个明文文件，装着这台机器上
 * **所有人**的 key。单机自用没问题，做平台就是：A 配的 key，B 登录后
 * 照样拿去烧，而那是 A 的钱。文件已删，读写函数一并删。
 *
 * 现在只有两档，顺序固定：
 *   1. 当前调用者自己的 key —— 走 credential-port，由宿主查 user_credential；
 *   2. 环境变量 —— 部署/CI/离线脚本用。它是**机器级**的（平台自己的 key），
 *      因此只在**压根没有调用者**时才该命中：服务启动、后台工厂、定时任务，
 *      这些本来就是平台在跑。有具体调用者却没配 key 时返回 null 让上层报错——
 *      回落等于让张三白用平台的 key，账还记不到他头上。
 *
 * 「没配 key」和「没有身份」必须分开，混成一个 null 服务会在启动时起不来。
 *
 * 没有第三档。别再加「读个文件兜底」——那就是把删掉的洞原样挖回来。
 */
import { resolveUserApiKey, callerHasIdentity } from "./credential-port.js";

/** 服务商 key → 环境变量名：`custom:Env LLM` → `CUSTOM_ENV_LLM_API_KEY`。 */
export function envVarNameForService(service: string): string {
  return `${service.replace(/[^a-zA-Z0-9]/gu, "_").toUpperCase()}_API_KEY`;
}

/**
 * 取 key。`projectRoot` 已不再使用，保留形参只为不惊动几十个调用点；
 * 新代码不必传（它在签名上是可选的）。
 */
export async function getServiceApiKey(
  _projectRoot: string | undefined,
  service: string,
): Promise<string | null> {
  const own = await resolveUserApiKey(service);
  if (own) return own;

  /*
   * 有具体调用者却没查到他的 key 时不回落环境变量：那把 key 是平台的，
   * 用了就是平台替他付钱，而且账还记不到人头上。让上层报「你还没配 key」，
   * 比悄悄花平台的钱正确。
   *
   * 注意判的是 callerHasIdentity 而不是「装没装解析器」——服务启动时解析器
   * 已经装上了，但那一刻没有任何请求，属于平台自己在跑，该走环境变量。
   */
  if (callerHasIdentity()) return null;

  // 空串当没配：?? 只挡 undefined，会把 `KEY=` 这种当成一把空 key 发出去，
  // 换来一个 401 和一段没法排查的日志。
  const fromEnv = process.env[envVarNameForService(service)]?.trim();
  return fromEnv ? fromEnv : null;
}
