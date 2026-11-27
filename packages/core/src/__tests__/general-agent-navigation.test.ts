import { describe, expect, it } from "vitest";
import { AgentMessageInputSchema, destinationFromTool, PublicEventSchema } from "../agent/general/contracts.js";

describe("professional page destinations", () => {
  it("opens the existing book only from its confirmed start receipt", () => {
    const receipt = { details: { destination: { kind: "creation", bookId: "real-book", mode: "conversation", messageId: "confirmed", instruction: "已确认方向" } } };
    expect(destinationFromTool("start_novel_creation", receipt)).toEqual(receipt.details.destination);
    expect(destinationFromTool("propose_novel_creation", receipt)).toBeUndefined();
  });
  it("opens a deconstruction only from its successful dispatch receipt", () => {
    const receipt = { details: { status: "waiting_external", sourceId: "general-upload-one" } };
    expect(destinationFromTool("tianwang_deconstruct_source", receipt)).toEqual({ kind: "deconstruction", sourceId: "general-upload-one" });
    expect(destinationFromTool("read_attachment", receipt)).toBeUndefined();
    expect(destinationFromTool("tianwang_deconstruct_source", { details: { status: "failed", sourceId: "general-upload-one" } })).toBeUndefined();
    expect(destinationFromTool("tianwang_deconstruct_source", { details: { status: "waiting_external", sourceId: "../../workbench" } })).toBeUndefined();
  });
  it("does not infer a navigation from assistant prose or arbitrary tool output", () => {
    expect(destinationFromTool("web_search", { details: { destination: { kind: "creation", mode: "guided", messageId: "m", instruction: "写书" } } })).toBeUndefined();
    expect(destinationFromTool("open_novel_creation", { content: [{ type: "text", text: "/workbench" }] })).toBeUndefined();
  });
  it.each(["guided", "conversation", "film"])("keeps the selected %s mode through a durable event", mode => {
    const destination = destinationFromTool("open_novel_creation", { details: { destination: { kind: "creation", mode, messageId: "message", instruction: "写一本都市小说" } } });
    expect(PublicEventSchema.parse({ eventId: "event", sessionId: "session", runId: "run", seq: 1, createdAt: new Date().toISOString(), type: "tool",
      payload: { callId: "call", name: "open_novel_creation", label: "创作", status: "succeeded", destination } }).payload).toMatchObject({ destination: { mode } });
  });
  it("keeps old message contracts compatible while preserving new UI preference", () => {
    const input = { messageId: "m", sessionId: "s", parts: [{ type: "text", text: "你好" }], model: { service: "deepseek", model: "deepseek-flash" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast" };
    expect(AgentMessageInputSchema.parse(input)).not.toHaveProperty("creationMode");
    expect(AgentMessageInputSchema.parse({ ...input, creationMode: "film" })).toHaveProperty("creationMode", "film");
  });
});
