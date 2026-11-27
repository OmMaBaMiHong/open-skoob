import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ adapt: vi.fn(), query: vi.fn(), insert: vi.fn(), count: vi.fn() }));
vi.mock("./tianmo-adaptation.js", () => ({ adaptMaterial: mocks.adapt, loadAdaptationEvidence: async () => ({ materials: [], version: "v" }) }));
vi.mock("./tianmo-settings.js", () => ({ getTianmoSettings: async () => ({ brainstormEnabled: true, brainstormDailyCap: 9 }) }));
vi.mock("@skoob/core/db", () => ({
  requirePool: () => ({ connect: async () => ({ query: async () => ({ rows: [{ locked: true }] }), release: () => {} }) }),
  queryStrict: mocks.query, countBrainstormCardsForDate: mocks.count, insertBrainstormCards: mocks.insert,
  listEvictionCandidates: async () => [], markBrainstormCardsExpired: async () => {}, setBrainstormCardImage: async () => {}, invalidateAssetCache: () => {},
}));
import { runDailyBrainstormBatch } from "./tianmo-brainstorm.js";

const run = (id: string, score: number) => ({ input: { source: { id, title: `题${id}` } }, result: { assessments: [{ score: { score }, direction: { pitch: id } }] } });
const plan = (id: string) => ({ sourceId: id, sourceTitle: `题${id}`, bookTitle: `书${id}`, genre: "都市", synopsis: "", coreConflict: "", protagonist: "", premise: "", strategyId: "s" });
beforeEach(() => { vi.clearAllMocks(); mocks.count.mockResolvedValue(0); });

it("当天没有 75 分以上时，按当天最高分往下取，补足 3 张；沿用已存评分，不重新评估", async () => {
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes("count(*)::text")) return [{ n: "30" }];            // 今日评估预算已用完
    if (sql.includes("FROM tianmo_brainstorm_card")) return [];
    if (sql.includes("FROM tianmo_adaptation_run")) return [run("a", 66), run("b", 70), run("c", 68), run("d", 69), run("e", 60)];
    return [];
  });
  mocks.adapt.mockImplementation(async (input: { material: { id: string }; generationMode?: string; previousAssessments?: unknown[] }) => {
    expect(input.generationMode).toBe("member");
    expect(input.previousAssessments).toHaveLength(1);
    // 69 分那条文案审稿不过：换下一个
    if (input.material.id === "d") return { status: "review_failed", plans: [], runId: "rd", assessments: [] };
    return { status: "ready", plans: [plan(input.material.id)], runId: `r${input.material.id}`, assessments: [] };
  });
  const result = await runDailyBrainstormBatch({ buildLLM: vi.fn() });
  expect(mocks.adapt.mock.calls.map(([i]) => i.material.id)).toEqual(["b", "d", "c", "a"]);
  expect(result).toMatchObject({ created: 3, fallback: 3 });
  const cards = mocks.insert.mock.calls.flatMap(([, list]) => list);
  expect(cards.map((c: { topicId: string }) => c.topicId)).toEqual(["b", "c", "a"]);
  expect(cards[0].fullPlan).toMatchObject({ fallback: true, fallbackScore: 70 });
});

it("当天已经有 3 张就不兜底；开关关着要说出原因", async () => {
  mocks.count.mockResolvedValue(3);
  mocks.query.mockImplementation(async (sql: string) => sql.includes("count(*)::text") ? [{ n: "30" }] : []);
  const result = await runDailyBrainstormBatch({ buildLLM: vi.fn() });
  expect(mocks.adapt).not.toHaveBeenCalled();
  expect(result.created).toBe(0);
  expect(result.reason).toBeTruthy();
});
