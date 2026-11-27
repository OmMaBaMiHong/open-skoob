import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, type SystemMessage } from "@earendil-works/pi-ai";

/** Keep replayable rules and tool declarations outside lossy history projection. */
export function preserveSystemMessages(source: readonly AgentMessage[], projected: AgentMessage[]): AgentMessage[] {
  const system = source.filter((message): message is SystemMessage => message.role === "system");
  if (!system.length || system.every(message => projected.includes(message))) return projected;
  // A preceding projector may already have collapsed the original deltas. Treat
  // that replay (and JSON-restored copies) as the same baseline, not new instructions.
  const signature = (message: SystemMessage) => JSON.stringify({ ...message, timestamp: 0 });
  const baseline = getCurrentSystemMessage(system)!;
  const existing = new Set([...system, baseline].map(signature));
  const added = projected.filter((message): message is SystemMessage => message.role === "system" && !existing.has(signature(message)));
  const current = getCurrentSystemMessage([...system, ...added]);
  return current ? [current, ...projected.filter(message => message.role !== "system")] : projected;
}
