import { AsyncLocalStorage } from "node:async_hooks";
import { GeneralAgentError } from "./general-agent-events.js";
import type { SoulSubjectRef } from "@skoob/engine-contracts";
import type { Pool, PoolClient } from "pg";
import { SoulBookBindings } from "./soul-book-bindings.js";

/** Execution-only scope. Ordinary user operations keep their existing access rules. */
interface BotBooks { ids: Set<string>; creator?: { ownerId: string; subjects: readonly SoulSubjectRef[] } }
const bindings = new AsyncLocalStorage<BotBooks>();
export function currentBotBookIds(): string[] | undefined {
  const current = bindings.getStore();
  return current === undefined ? undefined : [...current.ids];
}
export function botCanAccessBook(bookId: string): boolean {
  return bindings.getStore()?.ids.has(bookId) ?? true;
}
export function assertBotBookAccess(bookId: string): void {
  if (!botCanAccessBook(bookId)) throw new GeneralAgentError("SOUL_BOOK_NOT_BOUND", "当前Bot未绑定这本小说，请在Bot设置中绑定后使用。", 403);
}
/** Nested/delegated calls can narrow the caller's books, never acquire its owner's ambient authority. */
export function runWithBotBooks<T>(bookIds: readonly string[], action: () => T, creator?: BotBooks["creator"]): T {
  const parent = bindings.getStore();
  return bindings.run({ ids: new Set(bookIds.filter(id => !parent || parent.ids.has(id))), creator: parent?.creator ?? creator }, action);
}

/** Called only by the original store after it has inserted a genuinely new owned book, in that same transaction. */
export async function bindCreatedBotBook(db: Pool | PoolClient, bookId: string, ownerId: string | null): Promise<void> {
  const current = bindings.getStore();
  if (!current) return;
  if (!current.creator || current.creator.ownerId !== ownerId) throw new GeneralAgentError("SOUL_BOOK_CREATOR_MISMATCH", "新小说归属与创建它的Bot账号不一致", 403);
  const store = new SoulBookBindings(db);
  for (const subject of current.creator.subjects) await store.set(subject, bookId, true);
}
/** Only expose the new binding after its book and relation have committed. */
export function acceptCreatedBotBook(bookId: string): void { bindings.getStore()?.ids.add(bookId); }
