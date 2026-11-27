import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getBookPersistence, setBookPersistence, __resetBookPersistence } from "@skoob/core";
import { __setS3ForTest, saveBook } from "@skoob/core/db";
import { fakeS3 } from "../../../core/src/__tests__/helpers/fake-s3.js";
import { createBookPersistence } from "./book-persistence-adapter.js";
import { writeConfirmedOutputsToStory } from "./creation-loop-routes.js";

let bookId: string;
beforeEach(async () => {
  bookId = `volume-persistence-${crypto.randomUUID()}`;
  __setS3ForTest(fakeS3() as never);
  setBookPersistence(createBookPersistence());
  await saveBook({ id: bookId, title: "目录保存测试" } as never, "test-owner");
});
afterEach(() => { __setS3ForTest(null); __resetBookPersistence(); });

it("saves every small cycle's chapter directory in the current volume and retains complete agent seeds", async () => {
  const first = { cycle: { title: "渡河" }, chapters: [{ chapter_num: 1, title: "过渡口", summary: "交换地图后出发" }] };
  const second = { cycle: { title: "入城" }, chapters: [{ chapter_num: 2, title: "下城", summary: "凭地图找到入口" }] };
  const seedChapterPlan = vi.fn(async () => undefined);
  const upsertAgents = vi.fn(async () => undefined);
  const role = { name: "林川", tier: "major", content: "完整档案", goal: "寻找亲人", abilities: "辨识地图", relationships: "与城主对立" };
  await writeConfirmedOutputsToStory("/tmp/creation-volume-test", bookId, { steps: [
    { type: "outline", status: "confirmed", output: { roles: [role] } },
    { type: "chapter_plan", status: "confirmed", output: { ...first, volumePlan: { volumeId: "B1", cycles: [first, second] } } },
  ] } as never, { seedChapterPlan, upsertAgents, loadBookConfig: async () => null, getTianyanEngine: vi.fn() } as never);
  expect(seedChapterPlan).toHaveBeenCalledWith(bookId, [
    { number: 1, title: "过渡口", summary: "交换地图后出发", hook: "" },
    { number: 2, title: "下城", summary: "凭地图找到入口", hook: "" },
  ]);
  expect(upsertAgents).toHaveBeenCalledWith(bookId, expect.arrayContaining([expect.objectContaining(role)]), "creation-steps");
  const saved = await getBookPersistence().readFile(bookId, "story/outline/cycle_plan.md");
  expect(saved).toContain("下城");
  expect(saved).toContain("凭地图找到入口");
});
