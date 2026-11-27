import { expect, it, vi } from "vitest";
import { createSimulationTheaterOperations } from "./operations.js";
const saved = vi.hoisted(() => vi.fn(async input => ({ id: 1, seq: 1, ...input })));
vi.mock("@skoob/core/db", async original => ({ ...await original<object>(), getChatSession: async () => ({ id: 1, uid: "group", bookId: "book", kind: "custom" }), appendChatMessage: saved }));
it("retains the old chat sender/relay contract and accepts General identity anchors only from the trusted host", async () => {
  const operations = createSimulationTheaterOperations({ root: "/unused", loadCurrentProjectConfig: async () => ({ llm: { model: "unused" } }) as never, broadcast: () => {} });
  await operations.chat("book", "group", { content: "原导演发言", meta: { userMode: "guide", generalMessageId: "forged-assistant-id" } }, { ownerId: "owner" });
  expect(saved).toHaveBeenLastCalledWith(expect.objectContaining({ senderKind: "user", senderRef: "owner", senderName: "导演", meta: { userMode: "guide" } }));
  await operations.chat("book", "group", { content: "原创作链回执", relay: "agent-reply", meta: { generalMessageId: "forged" } }, { ownerId: "owner", generalMessageId: "original-persisted-assistant", sourceRef: "stable-general-receipt" });
  expect(saved).toHaveBeenLastCalledWith(expect.objectContaining({ senderKind: "system", senderName: "剧场", senderRef: "owner", sourceRef: "stable-general-receipt", meta: { relay: "agent-reply", generalMessageId: "original-persisted-assistant" } }));
});
