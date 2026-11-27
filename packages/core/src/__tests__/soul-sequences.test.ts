import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SOUL_SEQUENCE } from "@skoob/engine-contracts";
import { expect, it } from "vitest";
import { createSoulSequenceProvider } from "../agent-memory/soul-sequences.js";

it("saves concurrent edits as distinct versions without replacing an installed or selected version", async () => {
  const root = await mkdtemp(join(tmpdir(), "skoob-soul-sequences-"));
  try {
    const first = createSoulSequenceProvider(root);
    const second = createSoulSequenceProvider(root);
    const baseline = DEFAULT_SOUL_SEQUENCE;
    const results = await Promise.all([
      first.saveVersion!({ ...baseline, goal: "核对资料" }),
      second.saveVersion!({ ...baseline, goal: "整理分镜" }),
    ]);
    expect(results.map(result => result?.version).sort()).toEqual([2, 3]);
    const reread = createSoulSequenceProvider(root);
    expect(await reread.resolve!(baseline.id)).toEqual(baseline);
    expect(await reread.resolve!(baseline.id, 1)).toEqual(baseline);
    for (const version of results) expect(await reread.resolve!(baseline.id, version!.version)).toEqual(version);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
