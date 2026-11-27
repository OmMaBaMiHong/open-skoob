import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeHookHealth,
  arbitrateRuntimeStateDeltaHooks,
  collectStaleHookDebt,
  evaluateHookAdmission,
  promoteEligibleHooks,
  type HookRecord,
} from "../src/index.ts";

const existing: HookRecord = {
  hookId: "jade-pendant",
  startChapter: 1,
  type: "mysterious jade pendant",
  status: "open",
  lastAdvancedChapter: 2,
  expectedPayoff: "reveal the family seal",
  notes: "warms near the archive",
  advancedCount: 2,
};

test("hook admission rejects duplicate families and active-cap overflow", () => {
  assert.deepEqual(evaluateHookAdmission({
    candidate: { type: "jade pendant mystery", expectedPayoff: "family seal", notes: "archive" },
    activeHooks: [existing],
  }), { admit: false, reason: "duplicate_family", matchedHookId: "jade-pendant" });

  assert.equal(evaluateHookAdmission({
    candidate: { type: "missing witness", expectedPayoff: "identify killer", notes: "" },
    activeHooks: [existing],
    maxActiveHooks: 1,
  }).reason, "active_cap");
});

test("hook debt and promotion use real advancement rather than mentions", () => {
  const stale = collectStaleHookDebt({ hooks: [existing], chapterNumber: 12, staleAfterChapters: 6 });
  const promoted = promoteEligibleHooks([existing], { minimumAdvances: 2 });
  const health = analyzeHookHealth({ hooks: [existing], chapterNumber: 12, maxActiveHooks: 12, staleAfterChapters: 6 });

  assert.deepEqual(stale.map((hook) => hook.hookId), ["jade-pendant"]);
  assert.equal(promoted[0]?.promoted, true);
  assert.equal(health.some((issue) => issue.code === "stale_hook"), true);
});

test("hook arbiter maps duplicate candidates and creates canonical IDs for new families", () => {
  const result = arbitrateRuntimeStateDeltaHooks({
    hooks: [existing],
    delta: {
      chapter: 3,
      newHookCandidates: [
        { type: "jade pendant mystery", expectedPayoff: "family seal", notes: "archive" },
        { type: "missing witness", expectedPayoff: "identify the killer", notes: "last seen at station" },
      ],
    },
  });

  assert.equal(result.resolvedDelta.hookOps.mention.includes("jade-pendant"), true);
  assert.equal(result.resolvedDelta.hookOps.upsert.length, 1);
  assert.match(result.resolvedDelta.hookOps.upsert[0]?.hookId ?? "", /missing-witness/);
  assert.deepEqual(result.decisions.map((decision) => decision.action), ["mapped", "created"]);
});
