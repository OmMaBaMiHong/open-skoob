import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";

it("does not merge entities across books when Studio starts", async () => {
  const server = await readFile(new URL("./server.ts", import.meta.url), "utf8");
  const engineExports = await readFile(new URL("../../../engines/tianyan/src/index.ts", import.meta.url), "utf8");
  expect(server.includes("mergeDuplicateEntities")).toBe(false);
  expect(engineExports.includes("merge-duplicate-entities")).toBe(false);
});
