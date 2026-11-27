import { expect, it, vi } from "vitest";
import { buildCreationLoopPlan } from "../creation-loop/model.js";
import { createCreationLoopExecutors } from "../creation-loop/service.js";
import { requestThinkingOverride, withRequestThinkingOverride } from "../llm/thinking-policy.js";

const input = { loopId: "thinking-loop", bookId: "", platform: "qidian" as const, language: "zh" as const,
  inspiration: "雨城", genreId: "mystery", style: "具象", templateIds: [], targetChapters: 1, chapterWordCount: 2000, approvalPolicy: "review" as const };

it.each([false, true])("persists request thinking=%s in every generative workflow step", thinking => {
  const plan = withRequestThinkingOverride(thinking, () => buildCreationLoopPlan(input));
  const restored = JSON.parse(JSON.stringify(plan));
  expect(restored.steps.filter((step: any) => step.type !== "anchor").every((step: any) => step.input.thinking === thinking)).toBe(true);
});

it.each([false, true])("restores saved thinking=%s for a resumed step while a fresh explicit request takes precedence", async thinking => {
  const plan = buildCreationLoopPlan({ ...input, thinking } as never);
  const events = [{ id: "created", workflowId: plan.id, version: 1, type: "workflow.created", data: { plan }, at: new Date().toISOString() }];
  const handler = vi.fn(async () => ({ output: { thinking: requestThinkingOverride() }, artifacts: [] }));
  const handlers = Object.fromEntries(["intent", "worldview", "title_synopsis", "outline", "chapter_plan", "chapter_write"].map(type => [type, handler]));
  const executor = createCreationLoopExecutors({ read: async () => events } as never, handlers as never).find(item => item.type === "worldview")!;
  const step = plan.steps.find(item => item.type === "worldview")!;
  await executor.execute({ workflowId: plan.id, stepId: step.id } as never, step.input);
  await expect(handler.mock.results[0]!.value).resolves.toMatchObject({ output: { thinking } });
  await withRequestThinkingOverride(!thinking, () => executor.execute({ workflowId: plan.id, stepId: step.id } as never, step.input));
  await expect(handler.mock.results[1]!.value).resolves.toMatchObject({ output: { thinking: !thinking } });
});
