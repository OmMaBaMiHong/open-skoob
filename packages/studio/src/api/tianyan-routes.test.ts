import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTianyanEngine, type TianyanEngineOptions } from "@skoob/tianyan";
import { createTianyanRoutes, normalizeGraphData } from "./tianyan-routes.js";
import type { LlmGateway } from "@skoob/tianyan";

let runsRoot: string;
let simDir: string;

beforeEach(() => {
  runsRoot = mkdtempSync(join(tmpdir(), "tianyan-routes-"));
  simDir = join(runsRoot, "sim-1");
  mkdirSync(simDir, { recursive: true });
});

afterEach(() => {
  rmSync(runsRoot, { recursive: true, force: true });
});

function fakeLlm(): LlmGateway {
  return {
    async generateText(opts) {
      const toolName = Object.keys(opts.tools ?? {})[0] ?? "do_nothing";
      return {
        text: JSON.stringify({ tool: toolName }),
        toolCalls: [{ toolName, args: {} }],
        finishReason: "stop",
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
      };
    },
    async chat(prompt) {
      return prompt;
    },
    async chatWithMessages() {
      return "{}";
    },
    async chatJson() {
      return { entities: [], relations: [] };
    },
  };
}

function makeApp() {
  const options: TianyanEngineOptions = {
    neo4j: { uri: "bolt://127.0.0.1:7687", user: "neo4j", password: "x" },
    llm: fakeLlm(),
  };
  const engine = createTianyanEngine(options);
  return { app: createTianyanRoutes({ engine, runsRoot }), engine };
}

describe("tianyan routes", () => {

  describe("normalizeGraphData", () => {
    it("flattens Neo4j records into frontend node/edge shapes", () => {
      const { nodes, edges } = normalizeGraphData({
        nodes: [
          { id: "n1", label: "王平", kind: "角色", type: "protagonist", attributes: "{}", summary: "主角" },
          { id: "n2", label: "黑佛公司", kind: "势力" },
        ],
        edges: [
          { id: "e1", source: "n1", target: "n2", type: "对抗" },
        ],
      });
      expect(nodes).toEqual([
        { id: "n1", label: "王平", kind: "角色", type: "protagonist", attributes: "{}", summary: "主角" },
        { id: "n2", label: "黑佛公司", kind: "势力" },
      ]);
      expect(edges).toEqual([{ id: "e1", source: "n1", target: "n2", type: "对抗" }]);
    });

    it("drops nodes without id and edges without source or target", () => {
      const { nodes, edges } = normalizeGraphData({
        nodes: [{ label: "无 id" }, { id: "n1", label: "有效" }],
        edges: [{ id: "e1", source: "n1", type: "X" }, { id: "e2", source: "n1", target: "n2", type: "Y" }],
      });
      expect(nodes).toEqual([{ id: "n1", label: "有效", kind: "ENTITY" }]);
      expect(edges).toEqual([{ id: "e2", source: "n1", target: "n2", type: "Y" }]);
    });

    it("tolerates empty or missing graph fields", () => {
      expect(normalizeGraphData({})).toEqual({ nodes: [], edges: [] });
      expect(normalizeGraphData({ nodes: [], edges: [] })).toEqual({ nodes: [], edges: [] });
    });
  });
});
