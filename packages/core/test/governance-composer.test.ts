import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  StoryContextComposer,
  loadGenreProfile,
  parseStoryRules,
} from "../src/index.ts";

test("built-in genre profiles and Story rules preserve deterministic constraints", async () => {
  const genre = await loadGenreProfile("xuanhuan");
  const rules = parseStoryRules(`# 主角\n\n- 名字: 林砚\n- 性格锁: 冷静、守诺\n\n# 禁止事项\n\n- 不得无铺垫复活\n- 不得配角降智\n`);

  assert.equal(genre.profile.id, "xuanhuan");
  assert.equal(genre.profile.numericalSystem, true);
  assert.match(genre.body, /题材禁忌/);
  assert.equal(rules.rules.protagonist?.name, "林砚");
  assert.deepEqual(rules.rules.prohibitions, ["不得无铺垫复活", "不得配角降智"]);
});

test("StoryContextComposer writes governed runtime artifacts without a model", async () => {
  const root = await mkdtemp(join(tmpdir(), "skoob-composer-"));
  try {
    const storyRoot = join(root, "stories", "demo");
    await mkdir(join(storyRoot, "story", "outline"), { recursive: true });
    await Promise.all([
      writeFile(join(storyRoot, "story", "author_intent.md"), "Keep the mystery character-driven.", "utf8"),
      writeFile(join(storyRoot, "story", "current_focus.md"), "Reveal the archive key.", "utf8"),
      writeFile(join(storyRoot, "story", "story_bible.md"), "The archive opens only at midnight.", "utf8"),
      writeFile(join(storyRoot, "story", "book_rules.md"), "# 禁止事项\n\n- No unexplained resurrection", "utf8"),
      writeFile(join(storyRoot, "story", "current_state.md"), "Lin is at the harbor.", "utf8"),
      writeFile(join(storyRoot, "story", "outline", "volume_map.md"), "Volume one follows the missing ledger.", "utf8"),
    ]);

    const output = await new StoryContextComposer().compose({
      storyRoot,
      chapter: 2,
      intent: { chapter: 2, goal: "Find the archive key", mustKeep: ["Lin is injured"] },
      memo: { chapter: 2, goal: "Find the archive key", body: "Search the harbor office." },
      contextBudgetTokens: 500,
    });

    assert.equal(output.contextPackage.chapter, 2);
    assert.equal(output.contextPackage.selectedContext.some((entry) => entry.source === "story/current_focus.md" && entry.tier === "protected"), true);
    assert.equal(output.ruleStack.layers.at(-1)?.scope, "local");
    assert.match(await readFile(output.contextPath, "utf8"), /Find the archive key/);
    assert.match(await readFile(output.ruleStackPath, "utf8"), /activeOverrides/);
    assert.match(await readFile(output.tracePath, "utf8"), /current_focus/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
