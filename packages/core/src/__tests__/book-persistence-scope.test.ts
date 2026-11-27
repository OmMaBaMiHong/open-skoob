import { afterEach, expect, it } from "vitest";
import { __resetBookPersistence, getBookPersistence, withBookPersistence } from "../state/book-persistence.js";

afterEach(__resetBookPersistence);

it("isolates nested and concurrent planning stores without publishing file changes", async () => {
  const real = getBookPersistence();
  const make = (label: string) => ({ ...real, readFile: async () => label });
  const a = make("a"), b = make("b");
  await Promise.all([
    withBookPersistence(a, async () => {
      await Promise.resolve();
      expect(await getBookPersistence().readFile("book", "state")).toBe("a");
      await withBookPersistence(b, async () => expect(await getBookPersistence().readFile("book", "state")).toBe("b"));
      expect(getBookPersistence()).toBe(a);
    }),
    withBookPersistence(b, async () => {
      await Promise.resolve();
      expect(getBookPersistence()).toBe(b);
    }),
  ]);
  expect(getBookPersistence()).toBe(real);
  await expect(withBookPersistence(a, async () => { throw new Error("plan failed"); })).rejects.toThrow("plan failed");
  expect(getBookPersistence()).toBe(real);
});
