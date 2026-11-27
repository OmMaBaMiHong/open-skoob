/**
 * 分享 —— 只读快照 + token（剧场群聊 / 影游路线共用一套）。
 *
 * 为什么单独存一份快照，而不是让分享页回头去读书里的数据：
 *   1. 分享页是**公开**的（不需要登录）。让它去读书目录等于给了一条绕过登录
 *      读别人书的路子——快照里只有这一个群的消息，没有书 id、没有其他会话；
 *   2. 分享出去的是「这场戏当时的样子」。之后群里再说什么，拿到链接的人看不到。
 *
 * 存在 `.skoob/theater-shares/<token>.json`，与书目录分开——按 token 直接定位，
 * 不用扫全部书。
 */
import { mkdir, readFile, writeFile } from "@skoob/core";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { ShareSnapshot } from "./types.js";

/**
 * 分享快照目录。走数据目录而不是代码目录——容器里后者可能是只读的，
 * 详见 runtime-env.ts。
 */
const DIR = (root: string): string =>
  join(root, "theater-shares");

/** token 用 URL 安全字符，长度够随机（16 字节 = 32 hex）——链接不可猜。 */
function newToken(): string {
  return randomBytes(16).toString("hex");
}

function snapshotPath(root: string, token: string): string {
  return join(DIR(root), `${token}.json`);
}

/** token 只能是我们生成的那种形状——挡掉 `../` 之类的路径穿越。 */
export function isSafeToken(token: unknown): token is string {
  return typeof token === "string" && /^[0-9a-f]{32}$/.test(token);
}

export async function writeShare(
  root: string,
  snapshot: ShareSnapshot,
): Promise<void> {
  await mkdir(DIR(root), { recursive: true });
  await writeFile(snapshotPath(root, snapshot.token), JSON.stringify(snapshot, null, 2), "utf-8");
}

export async function readShare(
  root: string,
  token: string,
): Promise<ShareSnapshot | null> {
  if (!isSafeToken(token)) return null;
  try {
    const raw = JSON.parse(await readFile(snapshotPath(root, token), "utf-8")) as ShareSnapshot;
    // 老快照没有 kind 字段（那时只有剧场一种分享）——按剧场兜底，不丢历史链接。
    return raw.kind ? raw : { ...raw, kind: "theater" } as ShareSnapshot;
  } catch {
    return null;
  }
}

export { newToken };
