import { expect, it } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createStorageConformance } from "@earendil-works/pi-durable/testing";
import { JournalDurableStorage, type DurableJournalRecord } from "../agent/runtime/journal-storage.js";
const context = BACKGROUND_CONTEXT;
const cases = createStorageConformance({
  assertions: {
    ok: value => { expect(value).toBeTruthy(); },
    strictEqual: (actual, expected) => { expect(actual).toBe(expected); },
    deepEqual: (actual, expected) => { expect(actual).toEqual(expected); },
    partialDeepEqual: (actual, expected) => { expect(actual).toMatchObject(expected as object); },
    greaterThan: (actual, expected) => { expect(actual).toBeGreaterThan(expected); },
    rejects: async (operation, message) => { await expect(operation).rejects.toThrow(message); },
  },
  withStorage: async use => { const storage = new JournalDurableStorage([], async () => {}); try { await use(storage); } finally { await storage.close(context); } },
});
for (const test of cases) it(test.name, test.run);
it("reopens committed native state and preserves unused minted IDs across restart", async () => {
  const records: DurableJournalRecord[] = [];
  const append = async (record: DurableJournalRecord) => { records.push(JSON.parse(JSON.stringify(record))); };
  const first = new JournalDurableStorage(records, append);
  const id = await first.mintId();
  await first.commit([{ type: "conversation", value: { id: id as never } }], context);
  const reserved = await first.mintId();
  await first.close(context);
  const reopened = new JournalDurableStorage(records, append);
  expect(await reopened.conversation(id as never, context)).toEqual({ id });
  expect(await reopened.mintId()).toBeGreaterThan(reserved);
  await reopened.close(context);
});
it("does not publish or continue after its existing host rejects a native commit", async () => {
  const storage = new JournalDurableStorage([], async () => { throw new Error("lease lost"); });
  await expect(storage.commit([{ type: "conversation", value: { id: 2 as never } }], context)).rejects.toThrow("lease lost");
  expect(await storage.conversation(2 as never, context)).toBeUndefined();
  await expect(storage.mintId()).rejects.toThrow("lease lost");
  await storage.close(context);
});
