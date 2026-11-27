import { beforeEach, expect, it, vi } from "vitest";
import { createSourceInteraction } from "./source-interaction.js";
import { requestThinkingOverride, withRequestThinkingOverride } from "@skoob/core";

const fixture = vi.hoisted(() => ({ executing: true, paused: false,
  state: { slug: "book", stage: "failed", hasCompleted: false, paused: false, masterName: "纪事师" } }));
vi.mock("@skoob/core/db", async original => ({ ...await original<object>(),
  readSourceRow: async () => ({ ownerUserId: "owner" }),
  readDeconstructionRecordLifecycle: async () => null,
  assertDeconstructionRecordActive: async () => undefined,
  readDeconstructionInteractionState: async () => ({ state: fixture.state, revision: 1 }),
  isDeconstructionExecuting: async () => fixture.executing,
  isDeconstructionPaused: async () => fixture.paused,
}));
vi.mock("../deconstruction-access.js", () => ({ assertDeconstructionMutation: async () => {},
  readDeconstructionControl: async () => ({ owned: true, templateOnly: false }) }));

beforeEach(() => { fixture.executing = true; fixture.paused = false; });

it.each(["failed", "ready"])("projects active repair over the saved %s book status without changing that fact", async stage => {
  fixture.state = { slug: "book", stage, hasCompleted: stage === "ready", paused: false, masterName: "纪事师" };
  const port = createSourceInteraction({} as never, {} as never);
  const binding = { kind: "source" as const, id: "book" };
  expect(await port.read("owner", binding)).toMatchObject({ status: "running", running: true, actions: [expect.objectContaining({ kind: "pause" })] });
  fixture.paused = true;
  expect(await port.read("owner", binding)).toMatchObject({ status: "stopping", running: true, actions: [] });
  fixture.executing = false;
  expect(await port.read("owner", binding)).toMatchObject({ status: stage === "ready" ? "succeeded" : "failed", running: false });
  expect(fixture.state.stage).toBe(stage);
});

it.each([false, true])("resumes the same source with saved thinking=%s and inherited scope", async thinking => {
  const resumeDeconstruction = vi.fn(async () => true);
  const port = createSourceInteraction({ readExternalExecutionTask: vi.fn(async () => ({ externalId: "workflow", metadata: { thinking, promptRefs: [] } })) } as never,
    { pauseDeconstruction: vi.fn(), resumeDeconstruction } as never);
  await port.execute("owner", { kind: "resume", binding: { kind: "source", id: "book" }, target: { workflowId: "book", version: 1, stepId: "outlining" } });
  expect(resumeDeconstruction).toHaveBeenCalledWith("book", { workflowId: "workflow", promptRefs: [], thinking });
});

it.each([false, true])("prefers command thinking=%s over inherited source metadata and ALS", async thinking => {
  const resumeDeconstruction = vi.fn(async () => { expect(requestThinkingOverride()).toBe(thinking); return true; });
  const port = createSourceInteraction({ readExternalExecutionTask: vi.fn(async () => ({ externalId: "workflow", metadata: { thinking: !thinking, promptRefs: [] } })) } as never,
    { pauseDeconstruction: vi.fn(), resumeDeconstruction } as never);
  await withRequestThinkingOverride(!thinking, () => port.execute("owner", { requestId: "new-action", kind: "resume", thinking,
    binding: { kind: "source", id: "book" }, target: { workflowId: "book", version: 1, stepId: "outlining" } }));
  expect(resumeDeconstruction).toHaveBeenCalledWith("book", { workflowId: "workflow", promptRefs: [], thinking });
});
