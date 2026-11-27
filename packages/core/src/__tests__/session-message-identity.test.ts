import { expect, it } from "vitest";
import { messageEventToInteractionMessage } from "../interaction/session-transcript-restore.js";
import type { MessageEvent } from "../interaction/session-transcript-schema.js";

it("restores a stable message id and the persisted speaker without consulting the current workflow", () => {
  const event: MessageEvent = { type: "message", version: 1, sessionId: "s", requestId: "r", uuid: "message-1", parentUuid: null, seq: 1, timestamp: 10, role: "user", message: { role: "user", content: "合作者要求", senderId: "coauthor", senderName: "合作者" } };
  expect(messageEventToInteractionMessage(event)).toMatchObject({ id: "message-1", senderId: "coauthor", senderName: "合作者" });
  expect(messageEventToInteractionMessage({ ...event, role: "assistant", message: { content: [{ type: "text", text: "已审校" }], senderId: "auditor", senderName: "审校师" } })).toMatchObject({ senderId: "auditor", senderName: "审校师" });
});
