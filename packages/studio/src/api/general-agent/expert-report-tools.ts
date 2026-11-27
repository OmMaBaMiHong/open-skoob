import { Type } from "@earendil-works/pi-ai";
import { generalTextResult, type AgentMessageInput, type GeneralArtifactService, type GeneralCapability } from "@skoob/core";
import type { GeneralRunLease, StoredGeneralArtifact } from "@skoob/core/db";

/** Professional reviews are real, reusable files in the original artifact ledger. */
export function createExpertReportTools(lease: GeneralRunLease, input: AgentMessageInput, artifacts: GeneralArtifactService): GeneralCapability[] {
  if (!input.workTeam) return [];
  const staged = new Map<string, StoredGeneralArtifact>();
  return [{ available: true, effect: "private_write", artifacts: async callId => staged.has(callId) ? [staged.get(callId)!] : [],
    tool: { name: "save_expert_report", label: "保存专家交稿", description: "把本次分析、审阅等文字交付保存为可读取的Markdown文件，连同原任务和资料引用进入真实产物账本。角色或媒体的修改仍使用对应原领域保存工具，本工具只保存报告。",
      parameters: Type.Object({ title: Type.String({ minLength: 1 }), markdown: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
      execute: async (callId, args, signal) => {
        signal?.throwIfAborted();
        const { title, markdown } = args as { title: string; markdown: string };
        const artifact = await artifacts.stage(lease, callId, { kind: "report", title,
          filename: `${title.replace(/[\r\n\0/\\]/g, "_")}.md`, mimeType: "text/markdown", bytes: new TextEncoder().encode(markdown),
          sourceRefs: input.parts.flatMap(part => part.type === "resource" ? [part.ref] : []),
          metadata: { workTeam: input.workTeam, binding: input.binding ?? null } });
        staged.set(callId, artifact);
        return generalTextResult({ status: "succeeded", summary: "专家交稿已保存，下一成员可引用该任务的固定产物。",
          artifacts: [{ id: artifact.id, revision: artifact.revision, kind: artifact.kind, title: artifact.title }], citations: [] });
      },
    },
  }];
}
