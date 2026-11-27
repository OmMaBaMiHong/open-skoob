import { ProductionImageCreateSchema, type ProductionExecutionStatus, type ProductionExecutionCancelReceipt } from "../production/image-contracts.js";
import type { AgentMediaView } from "./read.js";

/** Same image request capabilities, with ownership supplied by the original Agent UID. */
export const AgentImageCreateSchema = ProductionImageCreateSchema.omit({
  kind: true, episodeId: true, nodeId: true, shotId: true, documentRevision: true, dependencyContext: true,
});
export type AgentImageCreateInput = import("zod").infer<typeof AgentImageCreateSchema>;
export interface AgentImageJobView {
  readonly id: string; readonly jobId: string; readonly agentUid: string;
  readonly status: ProductionExecutionStatus; readonly prompt: string; readonly size: string;
  readonly service: string; readonly model: string; readonly protocol: string;
  readonly location: "cloud" | "local"; readonly media?: AgentMediaView; readonly error?: string;
  readonly cancelRequestedAt: string | null; readonly cancelReceipt: ProductionExecutionCancelReceipt | null;
  readonly createdAt: string; readonly updatedAt: string;
}
