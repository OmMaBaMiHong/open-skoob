import { describe, expect, it, vi } from "vitest";
import { Type } from "@earendil-works/pi-ai";
import type { GeneralCapability } from "@skoob/core";

vi.mock("@skoob/core", async () => await import("../../../../core/src/agent/general/policy.js"));
const signal = new AbortController().signal;
function capability(name = "read_evidence"): GeneralCapability {
  return { available: true, effect: "read", tool: {
    name, label: name, description: "Read scoped evidence",
    parameters: Type.Object({ bookId: Type.String(), mode: Type.Union([Type.Literal("full"), Type.Literal("summary")]),
      sourceId: Type.Optional(Type.String()), nested: Type.Optional(Type.Object({ bookId: Type.String() }, { additionalProperties: false })),
    }, { additionalProperties: false }),
    execute: vi.fn(async () => ({ content: [{ type: "text" as const, text: "evidence" }], details: { revision: 1 } })),
  } };
}
const scope = () => ({ ownerId: "owner", bookId: "book", allowedToolNames: ["read_evidence"], assertActive: vi.fn(async () => {}) });
const args = { bookId: "book", mode: "summary" };
async function factory() {
  return (await import("./tool-host.js")).createReadToolHost;
}

describe("delegated read tool host", () => {
  it("exposes only explicitly allowed reads, excluding delegation and native tool names", async () => {
    const create = await factory();
    const write = { ...capability("write_book"), effect: "private_write" as const };
    const host = create([capability(), write, capability("unlisted"), capability("delegate_task"), capability("task"), capability("read"),
      { ...capability("offline"), available: false }], { ...scope(), allowedToolNames: ["read_evidence", "write_book", "delegate_task", "task", "read", "offline"] });
    expect(host.tools.map(tool => tool.name)).toEqual(["skoob_read_evidence"]);
    expect(host.tools[0].parameters).toMatchObject({ required: ["bookId", "mode"], additionalProperties: false });
    await expect(host.invoke("call", "skoob_write_book", args, signal)).rejects.toThrow("SUBTASK_TOOL_NOT_ALLOWED");
    expect(write.tool.execute).not.toHaveBeenCalled();
  });

  it("reuses the original schema, resource policy, preflight and execute with the original call ID", async () => {
    const create = await factory();
    const read = capability();
    const order: string[] = [];
    read.resources = async () => { order.push("resources"); return [{ id: "book", accessible: true }]; };
    read.preflight = async () => { order.push("preflight"); };
    read.tool.execute = vi.fn(async () => { order.push("execute"); return { content: [], details: { retained: true } }; });
    const host = create([read], { ...scope(), assertActive: async () => { order.push("active"); } });
    expect(await host.invoke("original-call", "skoob_read_evidence", args, signal)).toEqual({ content: [], details: { retained: true } });
    expect(read.tool.execute).toHaveBeenCalledExactlyOnceWith("original-call", args, signal);
    expect(order).toEqual(["active", "resources", "preflight", "active", "execute"]);
  });

  it.each([{ bookId: "book" }, { ...args, mode: "other" }, { ...args, secret: true }])("rejects invalid schema before execution: %j", async input => {
    const create = await factory();
    const read = capability();
    read.preflight = vi.fn(async () => {});
    const host = create([read], scope());
    await expect(host.invoke("call", "skoob_read_evidence", input, signal)).rejects.toThrow();
    expect(read.preflight).not.toHaveBeenCalled();
    expect(read.tool.execute).not.toHaveBeenCalled();
  });

  it.each([{ ...args, bookId: "other" }, { ...args, sourceId: "ungranted-source" }, { ...args, nested: { bookId: "other" } }])("blocks mismatched scope %j", async input => {
    const create = await factory();
    const read = capability();
    const host = create([read], scope());
    await expect(host.invoke("call", "skoob_read_evidence", input, signal)).rejects.toThrow("SUBTASK_RESOURCE_SCOPE_MISMATCH");
    expect(read.tool.execute).not.toHaveBeenCalled();
  });

  it("allows an explicitly selected source but denies inaccessible or out-of-manifest resources", async () => {
    const create = await factory();
    const read = capability();
    read.resources = async () => [{ id: "source", accessible: false }];
    const host = create([read], { ...scope(), allowedResourceIds: ["source"] });
    await expect(host.invoke("denied", "skoob_read_evidence", { ...args, sourceId: "source" }, signal)).rejects.toThrow("FORBIDDEN_RESOURCE");
    read.resources = async () => [{ id: "other", accessible: true }];
    await expect(host.invoke("out-of-scope", "skoob_read_evidence", args, signal)).rejects.toThrow("SUBTASK_RESOURCE_SCOPE_MISMATCH");
    expect(read.tool.execute).not.toHaveBeenCalled();
    read.resources = async () => [{ id: "source", accessible: true }];
    await host.invoke("allowed", "skoob_read_evidence", { ...args, sourceId: "source" }, signal);
    expect(read.tool.execute).toHaveBeenCalledTimes(1);
  });

  it("rechecks revocation after preflight and aborts before any execute", async () => {
    const create = await factory();
    const read = capability();
    let revoked = false;
    read.preflight = async () => { revoked = true; };
    const host = create([read], { ...scope(), assertActive: async () => { if (revoked) throw new Error("revoked"); } });
    await expect(host.invoke("call", "skoob_read_evidence", args, signal)).rejects.toThrow("revoked");
    expect(read.tool.execute).not.toHaveBeenCalled();
    const controller = new AbortController(); controller.abort();
    await expect(host.invoke("abort", "skoob_read_evidence", args, controller.signal)).rejects.toThrow();
    expect(read.tool.execute).not.toHaveBeenCalled();
  });

  it("preserves original preflight denial and rejects a capability withdrawn since preparation", async () => {
    const create = await factory();
    const read = capability();
    read.preflight = vi.fn(async () => { throw new Error("original policy denied"); });
    const host = create([read], scope());
    await expect(host.invoke("denied", "skoob_read_evidence", args, signal)).rejects.toThrow("original policy denied");
    read.available = false;
    await expect(host.invoke("withdrawn", "skoob_read_evidence", args, signal)).rejects.toThrow("SUBTASK_TOOL_NOT_ALLOWED");
    expect(read.preflight).toHaveBeenCalledTimes(1);
    expect(read.tool.execute).not.toHaveBeenCalled();
  });
});
