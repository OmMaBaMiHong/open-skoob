import { describe, expect, it, vi } from "vitest";
import { createRunnerLspCommand } from "./runner-client.js";
import { GeneralWorkspaceService } from "./workspace-service.js";

describe("workspace LSP runner integration", () => {
  it("encodes a fixed runner command and rejects model-provided commands and invalid application", () => {
    const command = createRunnerLspCommand({ action: "hover", path: "a'$(bad).ts", line: 0, character: 1 });
    expect(command).toMatch(/^node \/opt\/runner\/lsp-command\.mjs '[A-Za-z0-9+/=]+'$/);
    expect(JSON.parse(Buffer.from(command.split("'")[1], "base64").toString())).toMatchObject({ path: "a'$(bad).ts" });
    expect(() => createRunnerLspCommand({ action: "status", command: "evil" })).toThrow();
    expect(() => createRunnerLspCommand({ action: "rename", path: "main.ts", line: 0, character: 1 })).toThrow();
    expect(() => createRunnerLspCommand({ action: "code_actions", path: "main.ts", line: 0, character: 1, apply: true })).toThrow();
  });
  it("records LSP with existing workspace execution identity, incarnation and revision before dispatch", async () => {
    const runner = { identity: "runner", workspace: vi.fn() };
    const pool = { query: vi.fn() };
    const service = new GeneralWorkspaceService(pool as never, "/tmp/unused-lsp-test", runner as never, async () => {});
    const lease = { id: "run", ownerId: "owner", sessionId: "session" } as never;
    const id = service.workspaceId(lease);
    pool.query.mockResolvedValue({ rows: [{ runner_id: "runner", status: "ready", manifest_ref: { runnerIncarnation: "instance" } }] });
    runner.workspace.mockResolvedValue({ id, revision: 3, incarnation: "instance", activeJobId: null });
    vi.spyOn(service.store, "readRun").mockResolvedValue({} as never);
    const record = vi.spyOn(service.store, "recordExternalTask").mockResolvedValue({} as never);
    const tool = service.capabilities(lease).find(capability => capability.tool.name === "workspace_lsp")!;
    expect(tool.effect).toBe("workspace_exec");
    const input = { workspaceId: id, expectedRevision: 3, action: "hover", path: "main.ts", line: 0, character: 6 };
    const result = await tool.tool.execute("call", input);
    expect(result.details).toMatchObject({ status: "waiting_external", workspaceId: id });
    expect(record).toHaveBeenCalledWith(lease, expect.objectContaining({ kind: "workspace_exec", resourceId: id,
      metadata: expect.objectContaining({ tool: "workspace_lsp", request: expect.objectContaining({ expectedRevision: 3, expectedIncarnation: "instance", command: expect.stringContaining("/opt/runner/lsp-command.mjs") }) }) }));
    const first = record.mock.calls[0][1].externalId;
    await tool.tool.execute("call", input);
    expect(record.mock.calls[1][1].externalId).toBe(first);
  });
});
