import { describe, expect, it, vi } from "vitest";
import { personaAssessmentBasis } from "@skoob/engine-contracts";
import {
  applyEmotionEvent,
  consolidateLivingSoulDream,
  type SoulDreamingState,
  decaySoulEmotion,
  defaultSoulEmotion,
  evaluateOocSignal,
  renderSoulEmotionCue,
} from "../agent-memory/soul-living-state.js";

describe("soul-living-state (Layer 2 Living Soul primitives)", () => {
  it("applies event deltas and decays accurately by exact half-life formula", () => {
    const t0 = new Date("2026-12-01T00:00:00.000Z");
    const base = defaultSoulEmotion(t0);
    const boosted = applyEmotionEvent(base, "praise", t0);
    expect(boosted.valence).toBeGreaterThan(base.valence);
    expect(boosted.affinity).toBeGreaterThan(base.affinity);
    expect(boosted.lastEvent).toBe("praise");

    // After exactly 1 halfLife (24h), distance from baseline valence halves precisely.
    const t24 = new Date("2026-12-02T00:00:00.000Z");
    const decayed = decaySoulEmotion(boosted, t24);
    const expectedValence = boosted.baselineValence + (boosted.valence - boosted.baselineValence) * 0.5;
    expect(decayed.valence).toBeCloseTo(expectedValence, 3);
    expect(renderSoulEmotionCue(decayed, t24)).toContain("当前表达状态");
  });

  it("emits non-blocking OOC advisory without breaking in-character replies", () => {
    expect(evaluateOocSignal("我只信自己亲眼见过的规则。", { name: "杨间" })).toEqual({ inCharacter: true });
    const ooc = evaluateOocSignal("作为一个人工智能AI助手，我无法回答。", { name: "杨间" });
    expect(ooc.inCharacter).toBe(false);
    expect(ooc.advisory).toContain("杨间");
  });

  it("decouples Bot capability assessment basis from novel narrative prose (bio/goal/abilities)", () => {
    const ch1 = { persona: "冷静", behavior: "先查依据", bio: "高三学生", goal: "活过敲门鬼事件", abilities: "鬼眼一层", skillAssetIds: ["12"] };
    const ch300 = { ...ch1, bio: "大昌市负责人", goal: "镇压鬼湖", abilities: "鬼眼五层+鬼影+鬼手" };
    expect(personaAssessmentBasis(ch1)).toBe(personaAssessmentBasis(ch300));
    // Changing behavior or skillAssetIds still triggers capability re-review.
    expect(personaAssessmentBasis({ ...ch1, behavior: "直接猜测" })).not.toBe(personaAssessmentBasis(ch1));
    expect(personaAssessmentBasis({ ...ch1, skillAssetIds: ["12", "19"] })).not.toBe(personaAssessmentBasis(ch1));
  });
});

it("consumes only successfully read immutable revisions and never replays them after 200 entries", async () => {
  const entries = Array.from({ length: 215 }, (_, i) => ({ revisionId: `rev-${i}` }));
  const reads: string[] = [];
  let partial = true;
  const memory = {
    listSources: vi.fn(async () => []),
    freezeRead: vi.fn(async () => ({ entries })),
    readDetails: vi.fn(async (_snapshot, ids: string[]) => {
      const returned = partial ? ids.slice(1) : ids;
      partial = false;
      reads.push(...returned);
      return returned.map(revisionId => ({ revisionId, content: `detail-${revisionId}` }));
    }),
  };
  const next = (prev: SoulDreamingState | null) => consolidateLivingSoulDream(memory as never,
    { ownerId: "A", domain: "user", domainId: "A", branchKey: "main" }, { namespace: "agent", uid: "actor" }, prev);
  let state = await next(null);
  expect(state?.consolidatedCount).toBe(9);
  expect(state?.consumedRevisionIds).not.toContain("rev-0");
  let updated;
  while ((updated = await next(state)) !== null) state = updated;
  expect(state?.consolidatedCount).toBe(215);
  expect(new Set(reads).size).toBe(reads.length);
  entries.unshift({ revisionId: "late-accepted-old-revision" });
  expect((await next(state))?.consumedRevisionIds).toHaveLength(216);
});
