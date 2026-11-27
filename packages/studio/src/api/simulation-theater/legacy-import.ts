/**
 * 旧剧场存储 → PG 聊天表，一次性导入。
 *
 * 2026-10-01 起剧场只有一条存储路径：自建群 / 私聊 / 导演发言 / 角色回话全在
 * `chat_session` / `chat_message`（见 core/db/chat-store.ts）。此前自建群和留痕写在
 * `books/<id>/story/runtime/theater-groups.json`，而页面加载时从不读它——自建群
 * 一刷新就从界面上消失了。这里把那份文件搬进 PG：
 *
 *   - 只读不删（记忆不删：文件原样留着，可追溯）；
 *   - 幂等：会话 uid 沿用旧群 id，消息带 `sourceRef`，重复导入不会多出一条；
 *   - 挂在自动群（PG 里已有的会话）下的导演发言，接回那个会话；找不到会话的跳过。
 *
 * 每本书每个进程只尝试一次；失败只告警，下次打开再试，不挡剧场。
 */
import { readFile } from "@skoob/core";
import { join } from "node:path";
import {
  ensureChatSession, getChatSession, addChatParticipants, appendChatMessages, setChatShareToken,
  type ChatSenderKind,
} from "@skoob/core/db";
import type { TheaterGroup, TheaterGroupMessage } from "./types.js";

export interface LegacyStoreFile {
  readonly groups?: ReadonlyArray<TheaterGroup>;
  readonly messages?: Readonly<Record<string, ReadonlyArray<TheaterGroupMessage>>>;
  readonly shares?: Readonly<Record<string, string>>;
}

export function legacyTheaterStorePath(root: string, bookId: string): string {
  return join(root, "books", bookId, "story", "runtime", "theater-groups.json");
}

const attempted = new Set<string>();

export async function importLegacyTheaterStore(root: string, bookId: string): Promise<number> {
  if (attempted.has(bookId)) return 0;
  attempted.add(bookId);
  let parsed: LegacyStoreFile;
  try {
    parsed = JSON.parse(await readFile(legacyTheaterStorePath(root, bookId), "utf-8")) as LegacyStoreFile;
  } catch {
    return 0; // 没建过群 / 文件坏了：没有可搬的
  }
  try {
    return await importParsed(bookId, parsed);
  } catch (error) {
    attempted.delete(bookId);
    console.warn(`[theater] ${bookId} 旧剧场存储导入失败（下次打开再试）：${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}

/** 导入已解析的旧存储（读文件之外的全部逻辑；单测直接喂数据）。 */
export async function importParsed(bookId: string, store: LegacyStoreFile): Promise<number> {
  const sessionIds = new Map<string, number>();
  for (const group of Array.isArray(store.groups) ? store.groups : []) {
    const members = (group.memberNames ?? []).filter((name: unknown): name is string => typeof name === "string" && name.trim().length > 0);
    const session = await ensureChatSession({
      bookId,
      uid: group.id,
      kind: members.length <= 1 ? "direct" : "custom",
      title: group.title || (members.length <= 1 ? members[0] ?? "私聊" : `加演（${members.length} 人）`),
      ...(group.stage ? { stage: group.stage } : {}),
      chapter: group.chapter ?? null,
    });
    await addChatParticipants(session.id, members);
    sessionIds.set(group.id, session.id);
  }
  let imported = 0;
  for (const [groupId, list] of Object.entries(store.messages ?? {})) {
    const sessionId = sessionIds.get(groupId) ?? (await getChatSession(bookId, groupId))?.id;
    if (!sessionId || !Array.isArray(list) || list.length === 0) continue;
    const rows = await appendChatMessages(list.filter((m) => m?.content?.trim()).map((m) => {
      const senderKind: ChatSenderKind = m.kind === "agent" ? "agent" : m.kind === "system" ? "system" : "user";
      return {
        sessionId,
        senderKind,
        senderName: m.senderName || (senderKind === "user" ? "导演" : "剧场"),
        ...(senderKind === "agent" ? { senderRef: m.senderId } : {}),
        content: m.content,
        meta: {
          legacyCreatedAt: m.createdAt,
          ...(m.userMode ? { userMode: m.userMode } : {}),
          ...(m.mentions?.length ? { mentions: m.mentions } : {}),
        },
        sourceRef: `theater-json:${bookId}:${m.id}`,
      };
    }));
    imported += rows.length;
  }
  for (const [groupId, token] of Object.entries(store.shares ?? {})) {
    const sessionId = sessionIds.get(groupId) ?? (await getChatSession(bookId, groupId))?.id;
    if (sessionId && typeof token === "string" && token) await setChatShareToken(sessionId, token);
  }
  if (sessionIds.size > 0 || imported > 0) {
    console.log(`[theater] ${bookId} 旧剧场存储已导入 PG：${sessionIds.size} 个群、${imported} 条消息（原文件保留）`);
  }
  return imported;
}
