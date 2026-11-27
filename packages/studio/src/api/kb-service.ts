import { readCurrentCharacterProfile, resolveCurrentCharacterUids } from "./agent-profile-read.js";
/**
 * 知识库服务 —— HTTP 路由与 Agent 工具共用的一份实现。
 *
 * `kb/:slug/ask` 路由和聊天里的 `ask_knowledge_base` 工具答的是同一个问题，
 * 装配逻辑（图谱端口 + 语义辅路 + 合成模型）必须是同一份——两处各写一遍，
 * 迟早一处修了另一处没修，用户在页面和聊天里得到两种答案。
 */
import { assertGraphAccessInContext, resolveBookGraphReference } from "./resource-access.js";
import { currentIdentity } from "./auth-context.js";
import { resolveCurrentUserLLM } from "./user-llm.js";
import {
  askKnowledgeBase, buildCharacterDossier, buildExpertConsultPrompt, KB_QA_SYSTEM_PROMPT,
  chatCompletion,
  type QaAnswer, type CharacterDossierView, type KbSemanticPort, type ExpertConsultMode,
} from "@skoob/core";
import { createKbGraphPort, type KbGraphDriver } from "./kb-qa-graph.js";
import { listBookCast, listAgents } from "@skoob/core/db";
import { sourceRagCollections, digestFromCard, renderAgentMemoryDigest } from "@skoob/core";

/**
 * 贡献模板的图谱 id 带修订后缀（book_catalog.graph_id），普通书的 slug 就是
 * 图谱 id。资产列表那条路走 contributionGraphId 解析，这里三个读图谱的
 * 方法也必须解析——否则贡献模板的角色档案/问答/专家咨询全部查空。
 */

export interface KbServiceDeps {
  readonly projectRoot: string;
  readonly getNeo4j: () => Promise<KbGraphDriver>;
  readonly sourceGraphIds?: readonly string[];
  /** 按集合（=按书）语义检索。缺省则只走图谱主路。 */
  readonly searchCollection?: (
    collectionKey: string, query: string, limit?: number,
  ) => Promise<ReadonlyArray<{
    readonly id: string; readonly score: number;
    readonly title?: string; readonly text?: string;
  }>>;
}

export interface KbService {
  ask(input: { readonly slug: string; readonly question: string }): Promise<QaAnswer>;
  characterDossier(input: { readonly slug: string; readonly name: string; readonly agentUid?: string }): Promise<CharacterDossierView | null>;
  /** 召唤专家：roleplay 第一人称扮演 / advice 专家分身创作咨询。 */
  consultExpert(input: {
    readonly slug: string; readonly name: string;
    readonly question: string; readonly mode: ExpertConsultMode;
  }): Promise<{ readonly found: boolean; readonly name?: string; readonly reply?: string }>;
}

export function createKbService(deps: KbServiceDeps): KbService {
  const graphIdOf = (slug: string) => resolveBookGraphReference(slug, currentIdentity().userId, deps.sourceGraphIds);
  const semanticOf = (): KbSemanticPort | undefined => {
    const searchCollection = deps.searchCollection;
    if (!searchCollection) return undefined;
    return {
      async search(input) {
        const hits = await searchCollection(sourceRagCollections(input.graphId).chapters, input.query, input.limit);
        // title/text 透传：丢了它们，问答里的「原文佐证」就是一条空引用。
        return hits.map((hit) => ({
          id: hit.id, title: hit.title ?? "", text: hit.text ?? "", score: hit.score,
        }));
      },
    };
  };

  return {
    async ask({ slug, question }) {
      const graphId = await graphIdOf(slug);
      await assertGraphAccessInContext(graphId, true);
      const graph = createKbGraphPort(await deps.getNeo4j(), { readProfile: readCurrentCharacterProfile, resolveAgentUids: resolveCurrentCharacterUids });
      const semantic = semanticOf();
      // 用户触发：用触发用户自己的模型与 Key（谁触发谁付费）。
      const userLlm = await resolveCurrentUserLLM(deps.projectRoot);
      return askKnowledgeBase({
        question,
        graphId,
        ports: {
          graph,
          ...(semantic ? { semantic } : {}),
          llm: {
            async synthesize(input) {
              if (!userLlm) {
                // 模型没配也别吞掉检索到的事实——原样返回，总比「未配置」有用。
                return input.context;
              }
              const answer = await chatCompletion(userLlm.client, userLlm.model, [
                { role: "system", content: `${KB_QA_SYSTEM_PROMPT}\n\n资料：\n${input.context}` },
                { role: "user", content: input.question },
              ], { temperature: 0.2 });
              return typeof answer === "string"
                ? answer
                : (answer as { content?: string }).content ?? String(answer);
            },
          },
        },
      });
    },

    async characterDossier({ slug, name, agentUid }) {
      const graphId = await graphIdOf(slug);
      await assertGraphAccessInContext(graphId, true);
      const graph = createKbGraphPort(await deps.getNeo4j(), { readProfile: readCurrentCharacterProfile, resolveAgentUids: resolveCurrentCharacterUids });
      return buildCharacterDossier({ graphId, name, agentUid, graph });
    },

    async consultExpert({ slug, name, question, mode }) {
      const graphId = await graphIdOf(slug);
      await assertGraphAccessInContext(graphId, true);
      const graph = createKbGraphPort(await deps.getNeo4j(), { readProfile: readCurrentCharacterProfile, resolveAgentUids: resolveCurrentCharacterUids });
      const view = await buildCharacterDossier({ graphId, name, graph });
      if (!view) return { found: false };
      const userLlm = await resolveCurrentUserLLM(deps.projectRoot);
      if (!userLlm) {
        // 模型没配时给档案本体——比「未配置」有用，也不冒充角色说话。
        return {
          found: true, name: view.dossier.name,
          reply: `（模型未配置，只能给档案）${view.dossier.persona}｜目标：${view.dossier.goal}｜成长：${view.dossier.growth}`,
        };
      }
      // 档案来自图谱；角色在历次推演里沉淀的记忆与手段挂在智能体库的卡上，一并带上。
      const memory = await agentMemoryFor(graphId, view.dossier.name);
      const system = [buildExpertConsultPrompt(view, mode), memory].filter(Boolean).join("\n\n");
      const answer = await chatCompletion(userLlm.client, userLlm.model, [
        { role: "system", content: system },
        { role: "user", content: question },
      ], {
        // roleplay 要人味，温度放开一点；advice 是咨询，稳一点。
        temperature: mode === "roleplay" ? 0.8 : 0.4,
      });
      const reply = typeof answer === "string"
        ? answer
        : (answer as { content?: string }).content ?? String(answer);
      return { found: true, name: view.dossier.name, reply };
    },
  };
}

/** 按书 + 角色名在智能体库里找卡，渲染它的来历与手段；找不到就不带（母本角色没跑过仿真是常态）。 */
async function agentMemoryFor(bookId: string, name: string): Promise<string> {
  try {
    const bound = await listBookCast(bookId);
    const cast = bound.length > 0 ? bound : await listAgents({ origin: `book:${bookId}`, limit: 500 });
    const card = cast.find((agent) => agent.name === name);
    return card ? renderAgentMemoryDigest(digestFromCard(card), 1200) : "";
  } catch {
    return "";
  }
}
