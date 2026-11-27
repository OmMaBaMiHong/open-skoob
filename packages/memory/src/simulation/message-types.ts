/**
 * Engine-local chat message types (replaces ai SDK CoreMessage/ToolCallPart
 * to avoid depending on a specific ai SDK version).
 */
export interface EngineChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | Array<Record<string, unknown>>;
}
