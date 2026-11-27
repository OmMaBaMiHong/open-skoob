import { expect, it, vi } from "vitest";
import type { AgentMessageInput, GeneralArtifactService } from "@skoob/core";
import type { GeneralRunLease } from "@skoob/core/db";
import { createExpertReportTools } from "./expert-report-tools.js";
it("stages an owned report with original references and commits it through the existing tool artifact hook", async () => {
  const lease = { id: "run", ownerId: "author", sessionId: "child" } as GeneralRunLease;
  const input = { workTeam: { teamId: "team", taskId: "task", agentUid: "original-agent" }, binding: { kind: "book", id: "4" },
    parts: [{ type: "resource", ref: { kind: "attachment", id: "script", revision: 3 } }] } as AgentMessageInput;
  const artifact = { id: "artifact", revision: 1, kind: "report", title: "前两镜审阅" }, stage = vi.fn(async () => artifact);
  const [capability] = createExpertReportTools(lease, input, { stage } as unknown as GeneralArtifactService);
  expect(await capability!.artifacts!("save")).toEqual([]);
  await capability!.tool.execute("save", { title: "前两镜审阅", markdown: "# 审阅\n第1镜已有原片，当前7/16镜。" });
  expect(stage).toHaveBeenCalledWith(lease, "save", expect.objectContaining({ kind: "report", mimeType: "text/markdown", filename: "前两镜审阅.md",
    sourceRefs: [{ kind: "attachment", id: "script", revision: 3 }], metadata: expect.objectContaining({ workTeam: input.workTeam, binding: input.binding }) }));
  expect(await capability!.artifacts!("save")).toEqual([artifact]);
  expect(createExpertReportTools(lease, { ...input, workTeam: undefined }, { stage } as unknown as GeneralArtifactService)).toEqual([]);
});
