import { expect, it, vi } from "vitest";
import type { AgentMessageInput } from "@skoob/core";
import { creationNavigationCapability } from "./navigation-tools.js";

const input: AgentMessageInput = {
  sessionId: "session", messageId: "message", parts: [{ type: "text", text: "用已拆资料魔改" }],
  model: { service: "fixture", model: "fixture" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [],
  capabilityRefs: [{ kind: "book-team", id: "partial-graph" }], creationStrategy: "fast", creationMode: "guided",
};
const mother = { skillId: "novel-source-published", graphId: "published-graph", sourceBookId: "published", title: "母本", revision: "a".repeat(64) };

it("keeps a selected partial graph as a reference instead of resolving it as a published mother", async () => {
  const resolve = vi.fn(async () => []);
  const result = await creationNavigationCapability(input, resolve).tool.execute("navigate", { instruction: "继续魔改" });
  expect(resolve).toHaveBeenCalledWith([]);
  expect(result.details).toMatchObject({ status: "succeeded", destination: { kind: "creation", messageId: input.messageId } });
  expect(result.details).not.toHaveProperty("destination.novelSources");
});

it("still resolves selected published skills when no explicit mother IDs are supplied", async () => {
  const resolve = vi.fn(async () => [mother]);
  const result = await creationNavigationCapability({ ...input, selectedSkillAssetIds: ["43"] }, resolve).tool.execute("navigate", { instruction: "继续魔改" });
  expect(resolve).toHaveBeenCalledWith([]);
  expect(result.details).toMatchObject({ destination: { novelSources: [{ graphId: mother.graphId, skillId: mother.skillId }] } });
});

it("passes explicit mother IDs to the existing resolver and retains its failures", async () => {
  const error = new Error("母本不可访问");
  const resolve = vi.fn(async () => { throw error; });
  await expect(creationNavigationCapability(input, resolve).tool.execute("navigate", { instruction: "继续魔改", sourceBookIds: ["explicit-graph"] })).rejects.toBe(error);
  expect(resolve).toHaveBeenCalledWith(["explicit-graph"]);
});
