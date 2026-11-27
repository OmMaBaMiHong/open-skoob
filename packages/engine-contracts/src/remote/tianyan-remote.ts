import type {
  TianyanEnhanceGraphInput,
  TianyanInitialPipelineInput,
  TianyanInitialPipelineResult,
  TianyanPipelinePort,
  TianyanPlanCycleInput,
  TianyanPlanCycleResult,
} from "../tianyan.js";
import type { EngineFetch } from "./http.js";

interface RemoteTianyanOptions {
  readonly fetch: EngineFetch;
}

/** 远端天衍流水线。runInitialPipeline 是长任务,服务端应实现为异步作业轮询;骨架先同步透传。 */
export function createRemoteTianyanPipeline(options: RemoteTianyanOptions): TianyanPipelinePort {
  const engineFetch = options.fetch;
  return {
    runInitialPipeline(input: TianyanInitialPipelineInput): Promise<TianyanInitialPipelineResult> {
      return engineFetch<TianyanInitialPipelineResult>("/api/v1/tianyan/pipeline/initial", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    planCycle(input: TianyanPlanCycleInput): Promise<TianyanPlanCycleResult> {
      return engineFetch<TianyanPlanCycleResult>("/api/v1/tianyan/pipeline/plan-cycle", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
    async enhanceGraph(input: TianyanEnhanceGraphInput): Promise<void> {
      await engineFetch<unknown>("/api/v1/tianyan/graph/enhance", {
        method: "POST",
        body: JSON.stringify(input),
      });
    },
  };
}
