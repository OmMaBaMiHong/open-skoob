import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";

/** Read the visible increments of one assistant response, including a final block if needed. */
export function createVisibleThinkingReader() {
  const offsets = new Map<number, number>();
  const readBlock = (message: AssistantMessage, index: number, delta = "") => {
    const part = message.content[index];
    if (part?.type !== "thinking" || part.redacted) return;
    const offset = offsets.get(index) ?? 0;
    const text = part.thinking.slice(offset) || delta;
    if (!text) return;
    offsets.set(index, offset + text.length);
    return { index, text };
  };
  return {
    read(event: AssistantMessageEvent) {
      if (event.type === "thinking_delta" || event.type === "thinking_end") {
        return readBlock(event.partial, event.contentIndex, event.type === "thinking_delta" ? event.delta : "");
      }
    },
    complete(message: AssistantMessage) {
      return message.content.flatMap((_, index) => readBlock(message, index) ?? []);
    },
  };
}
