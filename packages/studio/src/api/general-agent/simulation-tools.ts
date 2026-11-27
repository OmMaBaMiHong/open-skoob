import { createHash } from "node:crypto";
import { Type } from "@earendil-works/pi-ai";
import { generalTextResult, type AgentMessageInput, type GeneralCapability } from "@skoob/core";
import type { GeneralRunLease } from "@skoob/core/db";
import { withExecutionModel } from "../execution-model.js";

export interface GeneralSimulationInput {
  bookId: string;
  direction: string;
  rounds?: number;
}

export function createGeneralSimulationCapability(lease: GeneralRunLease, model: AgentMessageInput["model"], ports: {
  authorize: (ownerId: string, bookId: string) => Promise<void>;
  simulate: (input: GeneralSimulationInput & { runId: string; signal?: AbortSignal }) => Promise<string>;
}): GeneralCapability {
  return { available: true, effect: "private_write", preflight: async args => {
    await ports.authorize(lease.ownerId, (args as GeneralSimulationInput).bookId);
  }, tool: {
    name: "novel_simulate", label: "天衍仿真推演",
    description: "对用户有编辑权限的已有作品执行天衍仿真，使用书内角色、关系和世界设定。不会创建新书；模型和仿真权益沿用当前账号与已选服务，返回实际推演摘要。",
    parameters: Type.Object({ bookId: Type.String({ minLength: 1, maxLength: 256 }),
      direction: Type.String({ minLength: 1, maxLength: 4000 }), rounds: Type.Optional(Type.Integer({ minimum: 1, maximum: 18 })) }, { additionalProperties: false }),
    execute: async (callId, args, signal) => {
      signal?.throwIfAborted();
      const input = args as GeneralSimulationInput;
      await ports.authorize(lease.ownerId, input.bookId);
      signal?.throwIfAborted();
      const runId = `agent-sim-${createHash("sha256").update(JSON.stringify([lease.id, callId])).digest("hex").slice(0, 40)}`;
      const summary = await withExecutionModel(lease.ownerId, model, () => ports.simulate({ ...input, runId, signal }));
      signal?.throwIfAborted();
      if (!summary.trim()) throw new Error("SIMULATION_RESULT_UNAVAILABLE");
      return generalTextResult({ status: "completed", bookId: input.bookId, runId, summary });
    },
  } };
}
