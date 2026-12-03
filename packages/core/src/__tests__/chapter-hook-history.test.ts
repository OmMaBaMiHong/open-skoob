import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { memoryHookVersions, recordMemoryHookVersions } from "../db/memory-store.js";
import { requirePool } from "../db/pool.js";

it("freezes open, updated and resolved notes at the selected novel chapter", async () => {
  const book = randomUUID();
  const hook = { hookId: "letter", startChapter: 2, type: "mystery", status: "open", expectedPayoff: "", notes: "wax seal" };
  const write = (chapter: number, hooks: typeof hook[]) => recordMemoryHookVersions("book", book, chapter, hooks);
  try {
    await write(2, [hook]);
    await write(3, [hook]);
    const revealed = { ...hook, notes: "the queen sent it" };
    await write(12, [revealed]);
    await write(12, [revealed]);
    await write(15, [{ ...revealed, status: "resolved" }]);
    const activeHooks = await memoryHookVersions("book", book, 1, 20);
    expect(activeHooks).toHaveLength(2);
    const at = (chapter: number) => memoryHookVersions("book", book, chapter, chapter);
    expect(await at(1)).toEqual([]);
    expect((await at(3)).map(h => h.notes)).toEqual(["wax seal"]);
    expect((await at(13)).map(h => h.notes)).toEqual(["the queen sent it"]);
    expect(await at(18)).toEqual([]);
  } finally {
    await requirePool().query("DELETE FROM memory_hook_version WHERE domain='book' AND domain_id=$1", [book]);
  }
});
