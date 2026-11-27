/**
 * 从一句前提生成一张可玩的分支图。
 *
 * ⚠️ prompt 里那几条「必须」不是装饰：实测第一版只写了「condition/effects 可省略」，
 * 模型就把 condition 与 weight **全部省略**（37 个选项里 0 个带条件、0 个标不可逆），
 * 于是播放器里的「门槛选项显示解锁条件」「不可逆标记」两条设计全成了死代码。
 * 生成侧不产出的字段，播放侧做得再好也看不见。
 */
import { chatCompletion, type LLMClient } from "../llm/provider.js";
import { StoryGraphSchema, type StoryGraph } from "./graph-schema.js";
import { parseModelJson } from "../utils/model-json.js";

const GRAPH_JSON_SHAPE = `{"schemaVersion":1,"projectId":"","title":"","variables":[{"name":"","type":"flag|counter|relationship|item","default":0,"desc":""}],"nodes":[{"id":"","title":"","type":"start|normal|branch|ending","sceneDesc":"","dialogue":[{"speaker":"","text":"","emotion":""}],"choices":[{"id":"","text":"","targetNodeId":"","weight":"light|heavy|critical","condition":{"var":"","op":">=","value":0},"effects":[{"var":"","op":"add","value":1}]}]}],"endings":[{"id":"","nodeId":"","title":"","type":"good|bad|neutral|secret","description":""}]}`;

const SYSTEM_PROMPT_ZH = `你是互动影游编剧。根据用户的故事前提，生成一个小而完整的可玩分支图。
严格只输出 JSON，结构如下：
${GRAPH_JSON_SHAPE}
要求：
1. 恰好 1 个 type=start 节点；至少 2 个 branch 节点；至少 2 个差异化 ending；每条路径都能到达某个 ending。
2. **变量必须真的被用起来**：声明的每个变量都要有选项通过 effects 改动它。声明了却没人读写的变量等于没有。
3. **至少 2 个选项带 condition**（门槛选项），且门槛引用的变量必须能在**更早的路径上**被 effects 抬上去 —— 否则那条路永远走不到，玩家只会觉得是 bug。
4. **不可逆的关键抉择要标 "weight":"critical"**；影响较大的标 "heavy"，其余可省略或 "light"。玩家需要在做决定前知道哪一步回不了头。
5. 不要输出 JSON 以外的任何文字。`;

const SYSTEM_PROMPT_EN = `You are an interactive film scriptwriter. From the user's story premise, generate a small but complete playable branching graph.
Output strictly JSON, with this structure:
${GRAPH_JSON_SHAPE}
Requirements:
1. Exactly 1 node with type=start; at least 2 branch nodes; at least 2 clearly differentiated endings; every path must reach some ending.
2. **Variables must actually be used**: every declared variable needs at least one choice whose effects change it. A variable nobody reads or writes is dead weight.
3. **At least 2 choices must carry a condition** (gated choices), and the gating variable must be raisable by effects on an *earlier* path — otherwise that branch is unreachable and reads as a bug.
4. **Mark irreversible turning points with "weight":"critical"**; large-impact ones "heavy"; the rest may be omitted or "light". Players need to know which step they cannot walk back.
5. Output nothing besides the JSON.`;

export function extractJson(text: string): unknown {
  // 统一的模型 JSON 解析：思考块、围栏、前后说明文字、窄修复都在里面。
  if (!/[{]/u.test(text)) {
    throw new Error("LLM did not return a parseable JSON object / LLM 未返回可解析的 JSON 对象");
  }
  return parseModelJson(text);
}

export function buildStoryGraphFromLLMText(text: string, projectId: string): StoryGraph {
  const parsed = extractJson(text) as Record<string, unknown>;
  const graph = StoryGraphSchema.parse({ ...parsed, projectId });
  if (graph.nodes.length === 0) {
    throw new Error("Invalid story graph: nodes array must not be empty");
  }
  return graph;
}

export interface GenerateStoryGraphInput {
  readonly projectId: string;
  readonly title: string;
  readonly premise: string;
}

export async function generateStoryGraph(
  client: LLMClient,
  model: string,
  input: GenerateStoryGraphInput,
  options?: { readonly maxTokens?: number; readonly language?: "zh" | "en" },
): Promise<StoryGraph> {
  const language = options?.language ?? "zh";
  const systemPrompt = language === "en" ? SYSTEM_PROMPT_EN : SYSTEM_PROMPT_ZH;
  const userPrompt = language === "en"
    ? `Title: ${input.title}\nPremise: ${input.premise}`
    : `标题：${input.title}\n前提：${input.premise}`;
  const res = await chatCompletion(client, model, [
    { role: "system", content: systemPrompt },
    { role: "user", content: userPrompt },
  ], { temperature: 0.5, ...(options?.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }) });
  return buildStoryGraphFromLLMText(res.content, input.projectId);
}
