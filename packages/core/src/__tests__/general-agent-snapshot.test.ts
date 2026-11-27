import { expect, it } from "vitest";
import { GeneralAttachmentSchema, GeneralSessionSnapshotSchema } from "../agent/general/contracts.js";

const snapshot = () => ({ sessionId: "session", sessionKind: "general", cursor: 0, events: [], runs: [], artifacts: [], attachments: [], messages: [{
  sessionId: "session", messageId: "message", parts: [{ type: "resource", ref: { kind: "attachment", id: "file", revision: 1 } }],
  model: { service: "service", model: "chosen:free" }, selectedSkillAssetIds: [], selectedAgentAssetIds: [], capabilityRefs: [], creationStrategy: "fast", state: "pending",
}] });
it("validates persisted input state without changing the logical message", () => {
  expect(GeneralSessionSnapshotSchema.parse(snapshot())).toEqual(snapshot());
});
it("reports malformed nested input through safeParse instead of throwing from a transform", () => {
  const value = snapshot(); value.messages[0]!.model.service = "";
  const result = GeneralSessionSnapshotSchema.safeParse(value);
  expect(result.success).toBe(false);
  if (!result.success) expect(result.error.issues[0]?.path).toEqual(["messages", 0, "model", "service"]);
});
it("does not allow internal attachment metadata in public snapshots", () => {
  const attachment = { id: "file", revision: 1, filename: "原文.txt", mimeType: "text/plain", byteLength: 6, status: "ready", charCount: 2 };
  expect(GeneralAttachmentSchema.parse(attachment)).toEqual(attachment);
  expect(GeneralAttachmentSchema.safeParse({ ...attachment, storageKey: "/private/file" }).success).toBe(false);
  expect(GeneralAttachmentSchema.safeParse({ ...attachment, error: { code: "FAILED", message: "失败", credential: "private" } }).success).toBe(false);
});
