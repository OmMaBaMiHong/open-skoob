import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { expect, it, vi } from "vitest";

const source = ts.createSourceFile("server.ts", await readFile(new URL("./server.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);

function find(node: ts.Node, predicate: (node: ts.Node) => boolean): ts.Node | undefined {
  if (predicate(node)) return node;
  return ts.forEachChild(node, child => find(child, predicate));
}

function callback(name: "generateTitleCandidates" | "setIntentReviser") {
  const node = find(source, node => name === "generateTitleCandidates"
    ? ts.isVariableDeclaration(node) && node.name.getText(source) === name
    : ts.isCallExpression(node) && node.expression.getText(source) === name)!;
  return ts.isVariableDeclaration(node) ? node.initializer! : (node as ts.CallExpression).arguments[0]!;
}

it.each(["generateTitleCandidates", "setIntentReviser"] as const)("%s leaves output size to the selected model", async name => {
  const instruction = "完整保留作者意见".repeat(1000);
  const response = name === "generateTitleCandidates" ? ["铜牌", "夜航", "归城", "未被裁掉的合法候选"] : { title: "铜牌", instruction };
  const chatCompletion = vi.fn(async (_client: unknown, _model: string, _messages: unknown, _options: Record<string, unknown>) => ({ content: JSON.stringify(response) }));
  const invoke = runInNewContext(ts.transpileModule(`(${callback(name).getText(source)})`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, {
    creationGateway: async () => ({ client: {}, model: "selected" }), chatCompletion,
    renderWritingAgentPrompt: () => "Use the author's requested length.", pickSharedSynopsisTemplate: async () => "", TITLE_CANDIDATE_COUNT: 3,
    parseModelJson: JSON.parse, console,
  });
  const result = name === "generateTitleCandidates" ? await invoke("作者的完整灵感", "悬疑")
    : await invoke({ previous: { title: "旧标题", instruction: "旧意图" }, feedback: "保留完整改写", genreId: "悬疑" });
  expect(result).toEqual(response);
  expect(chatCompletion).toHaveBeenCalledTimes(1);
  expect(chatCompletion.mock.calls[0]![3]).not.toHaveProperty("maxTokens");
});

it.each([
  "llm/model-resolver.ts", "brainstorm-cover.ts", "kb-service.ts", "deai-routes.ts", "simulation-theater/coordinator.ts", "tianwang-library.ts",
])("%s does not inject a business output cap", async file => {
  const fileSource = ts.createSourceFile(file, await readFile(new URL(`./${file}`, import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
  const cappedCalls: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(fileSource) === "chatCompletion") {
      const options = node.arguments[3];
      if (options && ts.isObjectLiteralExpression(options) && options.properties.some(property => property.name?.getText(fileSource) === "maxTokens")) {
        cappedCalls.push(node.getText(fileSource));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(fileSource);
  expect(cappedCalls).toEqual([]);
});
