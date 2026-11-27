import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { NOOP_MODEL_ID } from "@skoob/core";
import { GeneralAgentError } from "@skoob/core/db";

// 治理 P2-2：resolveCreationLLM 物理迁至模型调度器，结构测试从新模块抠函数体。
const source = ts.createSourceFile("model-resolver.ts", await readFile(new URL("./llm/model-resolver.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
function find(node: ts.Node): ts.FunctionDeclaration | undefined {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "resolveCreationLLM") return node;
  return ts.forEachChild(node, find);
}
const script = ts.transpileModule(`(${find(source)!.getText(source).replace(/^export\s+/u, "")})`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
function fixture(userId = "owner", selection?: { service: string; model: string }) {
  const config = { llm: { service: "project", model: "project-model" } };
  const mine = { serviceKey: "gaotk", defaultModel: "current-default" };
  const readUserModelConfig = vi.fn(async () => mine);
  const resolveAgentLLM = vi.fn(async (_root, _config, service, model) => ({ client: { service }, model: { id: model } }));
  const load = runInNewContext(script, { root: "/fixture", currentIdentity: () => ({ userId }),
    loadCurrentProjectConfig: async () => config, readUserModelConfig, resolveAgentLLM, GeneralAgentError, NOOP_MODEL_ID, executionModel: () => selection });
  return { load: () => load("/fixture", config), mine, config, readUserModelConfig, resolveAgentLLM };
}
describe("creation uses the user global default", () => {
  it("rereads the owner's current default at each stage", async () => {
    const f = fixture();
    await f.load();
    expect(f.resolveAgentLLM).toHaveBeenLastCalledWith("/fixture", f.config, "gaotk", "current-default", true);
    f.mine.defaultModel = "changed-model";
    await f.load();
    expect(f.resolveAgentLLM).toHaveBeenLastCalledWith("/fixture", f.config, "gaotk", "changed-model", true);
    expect(f.readUserModelConfig).toHaveBeenCalledWith("owner");
  });
  it("does not substitute project defaults when the user deletes their default", async () => {
    const f = fixture(); f.mine.serviceKey = "";
    await expect(f.load()).rejects.toMatchObject({ code: "MODEL_SELECTION_MISSING" });
    expect(f.resolveAgentLLM).not.toHaveBeenCalled();
  });
  it("does not substitute project defaults when the user's configuration row is missing", async () => {
    const f = fixture(); f.readUserModelConfig.mockResolvedValueOnce(null as never);
    await expect(f.load()).rejects.toMatchObject({ code: "MODEL_SELECTION_MISSING" });
    expect(f.resolveAgentLLM).not.toHaveBeenCalled();
  });
  it("propagates the current default's real error without substitution", async () => {
    const f = fixture(); const error = new Error("余额不足。");
    f.resolveAgentLLM.mockRejectedValueOnce(error);
    await expect(f.load()).rejects.toBe(error);
    expect(f.resolveAgentLLM).toHaveBeenCalledTimes(1);
  });
});

it("uses a window override for the next stage without overwriting the user default", async () => {
  const f = fixture("owner", { service: "deepseek", model: "deepseek-flash" });
  await f.load();
  expect(f.resolveAgentLLM).toHaveBeenLastCalledWith("/fixture", f.config, "deepseek", "deepseek-flash", true);
  expect(f.mine.defaultModel).toBe("current-default");
});
