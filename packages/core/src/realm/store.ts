/**
 * 境界天梯的落盘与默认来源。权威在书文件 `story/realm-ladder.json`（经书文件门面，
 * story/ 下持久文件同时登记为记忆来源，写作召回能检到）。
 */
import { readFileSync } from "node:fs";
import { getBookPersistence } from "../state/book-persistence.js";
import {
  BOOK_REALM_LADDER_PATH, BookRealmLaddersSchema, applyBreakthrough, detectBreakthroughs, mainLadder,
  parseGenreRealmLadders, parseRealmLadders, readCharacterRealm, type BookRealmLadders,
} from "./ladder.js";

export async function readBookRealmLadders(bookId: string): Promise<BookRealmLadders | null> {
  try {
    const raw = await getBookPersistence().readFile(bookId, BOOK_REALM_LADDER_PATH);
    if (!raw) return null;
    const parsed = BookRealmLaddersSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function writeBookRealmLadders(bookId: string, ladders: BookRealmLadders): Promise<void> {
  await getBookPersistence().putFile(bookId, BOOK_REALM_LADDER_PATH, JSON.stringify(ladders, null, 2));
}

/** 内置流派文件里的默认天梯（随代码发布，读真实文件）。 */
export function builtinGenreRealmLadders(genreId: string | undefined): BookRealmLadders | null {
  if (!genreId || !/^[\w一-龥-]+$/u.test(genreId)) return null;
  try {
    return parseGenreRealmLadders(readFileSync(new URL(`../../genres/${genreId}.md`, import.meta.url), "utf8"));
  } catch {
    return null;
  }
}

/** 世界观步骤的天梯：模型给了就用模型的，没给就用流派默认。 */
export function resolveWorldviewRealmLadders(raw: unknown, genreId: string | undefined): BookRealmLadders | null {
  return parseRealmLadders(raw, "written") ?? builtinGenreRealmLadders(genreId);
}

/**
 * 一章写完：用正文识别角色突破（零 LLM），更新角色卡 profile_extra.realm 与突破记录。
 * 只看主线天梯；角色名必须在正文里出现才判。返回识别到的突破。
 */
export async function recordChapterBreakthroughs(bookId: string, chapterNumber: number, chapterText: string): Promise<ReadonlyArray<{ name: string; tier: string }>> {
  const ladder = mainLadder(await readBookRealmLadders(bookId));
  if (!ladder || !chapterText.trim()) return [];
  const { listBookCast, listAgents, setAgentProfileExtraKey } = await import("../db/agent-store.js");
  const bound = await listBookCast(bookId).catch(() => []);
  const cast = (bound.length ? bound : await listAgents({ origin: `book:${bookId}`, limit: 500 }).catch(() => []))
    .filter((agent) => chapterText.includes(agent.name));
  const found = detectBreakthroughs(chapterText, ladder, cast.map((agent) => ({ name: agent.name, current: readCharacterRealm(agent.profileExtra)?.current })));
  for (const hit of found) {
    const agent = cast.find((candidate) => candidate.name === hit.name);
    if (!agent) continue;
    await setAgentProfileExtraKey(agent.uid, "realm", applyBreakthrough(readCharacterRealm(agent.profileExtra), ladder.name, hit.tier, chapterNumber, hit.evidence));
  }
  return found.map(({ name, tier }) => ({ name, tier }));
}
