import { expect, it, vi } from "vitest";
import { normalizeGeneralInput, upgradeLegacyInput } from "../agent/general/input.js";
import { PublicEventSchema, SourceSpanSchema } from "../agent/general/contracts.js";
import { SessionKindSchema } from "../interaction/session.js";

const input = () => ({
  messageId: "m1", sessionId: "s1",
  parts: [
    { type: "text" as const, text: "拆书" },
    { type: "resource" as const, ref: { kind: "attachment" as const, id: "a1", revision: 1 } },
  ],
  model: { service: "test-provider", model: "vendor/model:free" },
  selectedSkillAssetIds: ["17"], selectedAgentAssetIds: ["23"],
  capabilityRefs: [{ kind: "genre", id: "fantasy" }], creationStrategy: "fast" as const,
});

it("preserves the novel, raw model, explicit skills, agents and strategy on every retry", () => {
  expect(normalizeGeneralInput(input())).toEqual(input());
  expect(normalizeGeneralInput(normalizeGeneralInput(input()))).toEqual(input());
});

it("preserves explicitly selected Skill versions without changing older message hashes", () => {
  const selected = { ...input(), selectedSkillVersions: { "17": 2 } };
  expect(normalizeGeneralInput(selected)).toEqual(selected);
  expect(normalizeGeneralInput(input())).not.toHaveProperty("selectedSkillVersions");
  expect(() => normalizeGeneralInput({ ...input(), selectedSkillVersions: { "99": 1 } })).toThrow();
  expect(() => normalizeGeneralInput({ ...input(), selectedSkillVersions: { "17": 0 } })).toThrow();
});

it("allows attachment-only messages without silently creating a book", () => {
  const message = input();
  message.parts.splice(0, 1);
  expect(normalizeGeneralInput(message).parts).toEqual(message.parts);
  expect(SessionKindSchema.parse("general")).toBe("general");
  expect(SessionKindSchema.parse("book-create")).toBe("book-create");
});

it.each([[], [{ type: "text", text: "  \n " }]])("rejects empty logical messages", parts => {
  expect(() => normalizeGeneralInput({ ...input(), parts })).toThrow();
});

it.each([
  { parts: [{ type: "resource", ref: { kind: "attachment", id: "a1" } }] },
  { parts: [{ type: "resource", ref: { kind: "attachment", id: "a1", revision: 0 } }] },
  { parts: [{ type: "text", text: "test", dataUrl: "hidden" }] },
  { ownerId: "another-user" },
  { model: { service: "provider", model: "" } },
])("rejects unversioned resources, invalid selection and client ownership fields", patch => {
  expect(() => normalizeGeneralInput({ ...input(), ...patch })).toThrow();
});

it("upgrades legacy attachments only after storage and preserves their order", async () => {
  const storeAttachment = vi.fn(async (file: { id: string }) => ({
    kind: "attachment" as const, id: `stored-${file.id}`, revision: 1,
  }));
  const { parts: _parts, ...base } = input();
  const upgraded = await upgradeLegacyInput({
    ...base, selectedSkillVersions: { "17": 2 }, instruction: "分析第二本",
    attachments: [
      { id: "old-a", filename: "小说.txt", mediaType: "text/plain", dataUrl: "data:text/plain;base64,QQ==" },
      { id: "old-b", filename: "小说.txt", mediaType: "text/plain", dataUrl: "data:text/plain;base64,Qg==" },
    ],
  }, storeAttachment);
  expect(storeAttachment).toHaveBeenCalledTimes(2);
  expect(upgraded.parts).toEqual([
    { type: "text", text: "分析第二本" },
    { type: "resource", ref: { kind: "attachment", id: "stored-old-a", revision: 1 } },
    { type: "resource", ref: { kind: "attachment", id: "stored-old-b", revision: 1 } },
  ]);
  expect(upgraded.model).toEqual(base.model);
  expect(upgraded.selectedSkillVersions).toEqual({ "17": 2 });
});

it("does not silently submit text if storing a legacy attachment fails", async () => {
  const { parts: _parts, ...base } = input();
  await expect(upgradeLegacyInput({
    ...base, instruction: "拆书",
    attachments: [{ id: "a", filename: "a.txt", mediaType: "text/plain", dataUrl: "data:text/plain;base64,QQ==" }],
  }, async () => { throw new Error("storage unavailable"); })).rejects.toThrow("storage unavailable");
});

it("keeps source spans ordered and public events free of internal reasoning or arguments", () => {
  expect(() => SourceSpanSchema.parse({ attachmentId: "a", revision: 1, start: 5, end: 2 })).toThrow();
  const event = { eventId: "e", sessionId: "s", runId: "r", seq: 1, type: "status", createdAt: "2026-09-10T00:00:00Z" };
  expect(PublicEventSchema.parse({ ...event, payload: { status: "queued", summary: "已排队" } })).toBeTruthy();
  expect(() => PublicEventSchema.parse({ ...event, payload: { status: "queued", thinking: "private", args: { secret: "x" } } })).toThrow();
});
