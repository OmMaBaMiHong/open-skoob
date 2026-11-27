import { expect, it } from "vitest";
import { finishCopilotMessage, restoreCopilotMessages, workbenchMessageParams } from "./workbench-chat";
import { chapterBodyKey } from "./api";
import { writeThinkingChoice } from "./model-choice";

it.each([false, true, null])("sends visible thinking=%s in workbench requests", thinking => {
  writeThinkingChoice(thinking);
  const request = workbenchMessageParams({ text: "继续", files: [], model: null, summoned: { agents: [], caps: [], skills: [] } });
  expect(request.thinking).toBe(thinking !== false);
  writeThinkingChoice(null);
});

it.each([false, true])("retains a handed-off thinking=%s choice over a different window default", thinking => {
  writeThinkingChoice(!thinking);
  const request = workbenchMessageParams({ text: "继续", files: [], model: null, thinking, summoned: { agents: [], caps: [], skills: [] } });
  expect(request.thinking).toBe(thinking);
  writeThinkingChoice(null);
});

it("preserves distinct selected method assets and versions in workbench requests", () => {
  const request = workbenchMessageParams({ text: "改写", files: [], model: null, summoned: { agents: [], caps: [], skills: [
    { id: "deslop-zh", assetId: "41", version: 2, name: "用户方法" },
    { id: "deslop-zh", assetId: "42", version: 5, name: "另一个方法" },
    { id: "novel-source-book", assetId: "43", version: 1, name: "母本", sourceGraphId: "graph-book" },
  ] } });
  expect(request.selectedSkillAssetIds).toEqual(["41", "42"]);
  expect(request.selectedSkillVersions).toEqual({ "41": 2, "42": 5 });
  expect(request.requestedSkills).toContain("novel-source-book");
});

it("settles tool cards when the request finished without a final reply", () => {
  const message = { id: "a1", role: "agent" as const, content: "", toolExecutions: [{ id: "t1", tool: "sub_agent", status: "running" as const }] };
  const done = finishCopilotMessage(message, { response: "第 1 章已修订（rework），改后 2543 字，已进入待审阅。" } as never);
  expect(done.toolExecutions?.[0]?.status).toBe("completed");
  expect(done.content).toContain("第 1 章已修订");
});

it("takes the server's tool result over the live running card", () => {
  const message = { id: "a1", role: "agent" as const, content: "", toolExecutions: [{ id: "t1", tool: "sub_agent", status: "running" as const }] };
  const done = finishCopilotMessage(message, { response: "", details: { toolExecutions: [{ id: "t1", tool: "sub_agent", status: "error", error: "boom" }] } } as never);
  expect(done.toolExecutions?.[0]).toMatchObject({ status: "error", error: "boom" });
});

it("compares chapter bodies ignoring the heading and whitespace", () => {
  expect(chapterBodyKey("# 第1章 两枚铭牌\n\n白炽灯 闪。\n\n沈砚")).toBe(chapterBodyKey("白炽灯 闪。\n沈砚"));
  expect(chapterBodyKey("# 第1章 新名\n\n改过的开头")).not.toBe(chapterBodyKey("# 第1章 两枚铭牌\n\n原来的开头"));
});


it("preserves another author's identity and the durable message id in six-master history", () => {
  expect(restoreCopilotMessages([{ id: "durable-1", role: "user", senderId: "coauthor", senderName: "合作者", content: "修改方向" }])[0])
    .toMatchObject({ id: "durable-1", senderId: "coauthor", author: "合作者" });
});
