import type { AgentTool } from "@earendil-works/pi-agent-core";
export function resolveCreationStrategy(requested: unknown, persisted: unknown): "fast" | "simulate" {
  if (requested === "fast" || requested === "simulate") return requested;
  return persisted === "simulate" ? "simulate" : "fast";
}
const SIMULATION_TOOLS = new Set(["novel_simulate", "tianyan_director_event"]);
const WORKFLOW_MUTATIONS = new Set([
  "novel_pipeline_advance", "novel_pipeline_confirm",
  "novel_pipeline_regenerate", "novel_simulate", "tianyan_director_event",
]);
export function guardSimulationTools(tools: readonly AgentTool[], strategy: "fast" | "simulate", authorize: () => Promise<void>): AgentTool[] {
  return tools.filter(tool => strategy === "simulate" || !SIMULATION_TOOLS.has(tool.name)).map(tool => {
    if (!SIMULATION_TOOLS.has(tool.name) && !(strategy === "simulate" && WORKFLOW_MUTATIONS.has(tool.name))) return tool;
    return { ...tool, execute: async (...args: Parameters<AgentTool["execute"]>) => {
      await authorize();
      return tool.execute(...args);
    } };
  });
}
export function isSimulationMutation(path: string, method: string): boolean {
  if (method !== "POST" && method !== "PUT" && method !== "PATCH") return false;
  return /^\/api\/v1\/creation-loops(?:\/[^/]+)?(?:\/(?:start|advance|review|resume|regenerate))?$/.test(path)
    || /^\/api\/v1\/books\/[^/]+\/creation-loops$/.test(path)
    || /^\/api\/v1\/tianmo\/seeds\/[^/]+\/create-book$/.test(path)
    || /^\/api\/v1\/books\/[^/]+\/creation-loop\/(?:resume|regenerate)$/.test(path)
    || /^\/api\/v1\/books\/[^/]+\/theater\/groups\/[^/]+\/reply$/.test(path);
}
