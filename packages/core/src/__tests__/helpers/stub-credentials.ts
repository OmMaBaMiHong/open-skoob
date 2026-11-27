/**
 * 测试里「这个人配了哪些 key」的替身。
 *
 * 从前用例往 `.skoob/secrets.json` 写一个文件就算配好了 key。那个文件已经
 * 删了——key 现在按用户存库，由宿主通过 credential-port 注入。用例不该为此
 * 起一个 Postgres，所以这里给一个内存实现，走的仍是**真实的那条解析路径**
 * （getServiceApiKey → credential-port），只是端口后面换成了一张 Map。
 */
import { setCredentialResolver, type UserModelSelection } from "../../llm/credential-port.js";

/**
 * 装上一组 key。返回卸载函数——用例结束必须调，否则会漏到下一个用例，
 * 表现为「明明没配 key 却能跑通」这种最难查的串味。
 */
export function stubCredentials(
  services: Record<string, string>,
  models?: UserModelSelection,
): () => void {
  setCredentialResolver({
    // 装了替身就等于「有个人在说话」——这正是要测的那种情形。
    hasIdentity: () => true,
    apiKey: async (serviceKey: string) => services[serviceKey] ?? null,
    ...(models ? { models: async () => models } : {}),
  });
  return () => setCredentialResolver(null);
}

/** 卸载解析器：回到「没有身份」的状态，getServiceApiKey 会读环境变量。 */
export function clearCredentials(): void {
  setCredentialResolver(null);
}
