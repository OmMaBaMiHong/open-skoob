import { describe, expect, it } from "vitest";
import { decodeExecutorSession } from "./executor-session.js";

const entry = (id: string, parentId: string | null, content: string) => ({ type: "message", id, parentId, message: { role: "user", content, timestamp: 1 } });
const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
describe("legacy executor checkpoint projection", () => {
  it("follows the selected tree branch while keeping raw entries and IDs", () => {
    const rows = [{ type: "session", id: "original" }, entry("first", null, "shared"), entry("discarded", "first", "other branch"), entry("active", "first", "active branch")];
    const projected = decodeExecutorSession(jsonl(rows));
    expect(projected.entries).toEqual(rows);
    expect(projected.messages.map(message => message.content)).toEqual(["shared", "active branch"]);
    expect(projected.leafId).toBe("active");
  });
  it("uses the latest compaction summary and retained active messages", () => {
    const rows = [{ type: "session", id: "old" }, entry("one", null, "before compaction"), entry("two", "one", "retained"),
      { type: "compaction", id: "compact", parentId: "two", firstKeptEntryId: "two", summary: "confirmed original requirements" }, entry("three", "compact", "new input")];
    const projected = decodeExecutorSession(jsonl(rows));
    expect(projected.messages.map(message => message.content)).toEqual(["<conversation-summary>\nconfirmed original requirements\n</conversation-summary>", "retained", "new input"]);
    expect(projected.entries).toEqual(rows);
  });
  it("preserves all original evidence when retiring provider-private compaction payloads", () => {
    const rows = [entry("one", null, "original evidence"), entry("two", "one", "recent evidence"),
      { type: "compaction", id: "compact", parentId: "two", firstKeptEntryId: "", summary: "provider-managed history", preserveData: { openaiRemoteCompaction: { replacementHistory: [{ encrypted_content: "opaque" }] } } },
      entry("three", "compact", "continued request")];
    expect(decodeExecutorSession(jsonl(rows)).messages.map(message => message.content)).toEqual(["original evidence", "recent evidence", "continued request"]);
    expect(decodeExecutorSession(jsonl(rows)).entries).toEqual(rows);
  });
  it("honors reset boundaries and removes dangling calls without replaying tools", () => {
    const rows = [entry("one", null, "cleared"), { type: "reset_boundary", id: "reset", parentId: "one" },
      { type: "custom_message", id: "custom", parentId: "reset", content: "current constraint" },
      { type: "message", id: "call", parentId: "custom", message: { role: "assistant", content: [{ type: "text", text: "kept" }, { type: "toolCall", id: "uncommitted", name: "write", arguments: {} }], stopReason: "toolUse" } }];
    const projected = decodeExecutorSession(jsonl(rows));
    expect(projected.messages.map(message => message.content)).toEqual(["current constraint", [{ type: "text", text: "kept" }]]);
  });
  it("rejects broken parents, repeated IDs, invalid compaction and incomplete tails", () => {
    expect(() => decodeExecutorSession(jsonl([entry("x", "missing", "text")]))).toThrow("SESSION_TREE_INVALID");
    expect(() => decodeExecutorSession(jsonl([entry("x", null, "a"), entry("x", "x", "b")]))).toThrow("SESSION_TREE_INVALID");
    expect(() => decodeExecutorSession(jsonl([{ type: "compaction", id: "x", parentId: null, firstKeptEntryId: "missing" }]))).toThrow("SESSION_COMPACTION_INVALID");
    expect(() => decodeExecutorSession("{}" )).toThrow("SESSION_INCOMPLETE_TAIL");
  });
});
