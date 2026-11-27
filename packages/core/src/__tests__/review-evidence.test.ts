import { describe, expect, it, vi } from "vitest";
import {
  collectReviewEvidence, createReviewEvidenceSnapshot, ReviewEvidencePayloadJsonSchema,
  ReviewEvidencePayloadSchema, validateReviewEvidencePayload, type ReviewEvidenceSnapshot,
} from "../agents/review-evidence.js";

const snapshot = () => createReviewEvidenceSnapshot({ bookId: "review-book", chapterNumber: 3,
  sources: { draft: "甲😀乙抵达城门。", contextPackage: JSON.stringify({ protected: "长设定。".repeat(2000) + "末尾保护约束" }) },
});
const payload = (source: ReviewEvidenceSnapshot = snapshot()) => ({ observations: [{
  description: "候选时间线疑点", repairScope: "local" as const,
  quotes: [{ sourceId: "draft", sha256: source.sources[0]!.sha256, start: 1, end: 3, quote: "😀" }],
}], missing: ["缺少明确日期"], disagreements: ["尚不能确定是否跨日"] });

describe("review evidence contract", () => {
  it("freezes complete sources and changes the manifest digest when identity or a source changes", () => {
    const current = snapshot();
    expect(current.sources[1]!.content).toContain("末尾保护约束");
    expect(Object.isFrozen(current)).toBe(true);
    expect(Object.isFrozen(current.sources)).toBe(true);
    expect(Object.isFrozen(current.sources[0])).toBe(true);
    expect(snapshot()).toEqual(current);
    const sources = Object.fromEntries(current.sources.map(source => [source.id, source.content]));
    for (const changed of [
      { bookId: "another-book", chapterNumber: 3, sources },
      { bookId: current.bookId, chapterNumber: 4, sources },
      { bookId: current.bookId, chapterNumber: 3, sources: { ...sources, draft: sources.draft + "改变" } },
    ]) expect(createReviewEvidenceSnapshot(changed).id).not.toBe(current.id);
  });

  it("validates UTF-16 quotes and keeps ordinary missing evidence separate from validation errors", () => {
    const current = snapshot();
    const checked = validateReviewEvidencePayload(payload(current), current);
    expect(checked.missing).toEqual([]);
    expect(checked.payload).toEqual(payload(current));
    expect(ReviewEvidencePayloadJsonSchema).toMatchObject({ type: "object", additionalProperties: false });
  });

  it.each([
    { sourceId: "other-book/draft" }, { sha256: "0".repeat(64) },
    { start: 2 }, { end: 100 }, { quote: "臆造引用" },
  ])("excludes observations with invalid quotes: %j", changed => {
    const value = payload();
    Object.assign(value.observations[0]!.quotes[0]!, changed);
    const checked = validateReviewEvidencePayload(value, snapshot());
    expect(checked.payload.observations).toEqual([]);
    expect(checked.missing).toHaveLength(1);
  });

  it.each([{ passed: true }, { score: 100 }])("does not accept child verdicts or scores: %j", verdict => {
    const value = { ...payload(), ...verdict };
    expect(ReviewEvidencePayloadSchema.safeParse(value).success).toBe(false);
    expect(validateReviewEvidencePayload(value, snapshot()).payload.observations).toEqual([]);
  });

  it("preserves a valid independent review while marking an unavailable specialist as failed", async () => {
    const current = snapshot();
    const report = await collectReviewEvidence({ collect: async () => ({ reviews: [
      { specialist: "character-timeline", status: "completed", value: { ...payload(current), missing: [] } },
      { specialist: "hooks-outline", status: "failed", missing: ["模型调用失败"] },
    ] }) }, { snapshot: current, signal: new AbortController().signal });
    expect(report.reviews[0]).toMatchObject({ status: "completed", observations: payload(current).observations });
    expect(report.reviews[1]).toMatchObject({ status: "failed", observations: [], missing: expect.arrayContaining(["模型调用失败"]) });
    expect(report).not.toHaveProperty("passed");
  });

  it("records ordinary collection failure without manufacturing evidence or a passing result", async () => {
    const report = await collectReviewEvidence({ collect: async () => { throw new Error("executor unavailable"); } },
      { snapshot: snapshot(), signal: new AbortController().signal });
    expect(report.reviews).toHaveLength(2);
    for (const review of report.reviews) {
      expect(review.status).toBe("failed");
      expect(review.observations).toEqual([]);
      expect(review.missing.join(" ")).toContain("executor unavailable");
      expect(review).not.toHaveProperty("passed");
    }
  });

  it("aborts before calling the port when the parent was cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const collect = vi.fn();
    await expect(collectReviewEvidence({ collect }, { snapshot: snapshot(), signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(collect).not.toHaveBeenCalled();
  });

  it("propagates child cancellation instead of reducing it to missing evidence", async () => {
    await expect(collectReviewEvidence({ collect: async () => ({ reviews: [{ specialist: "character-timeline", status: "cancelled" }] }) },
      { snapshot: snapshot(), signal: new AbortController().signal })).rejects.toMatchObject({ name: "AbortError" });
  });
});
