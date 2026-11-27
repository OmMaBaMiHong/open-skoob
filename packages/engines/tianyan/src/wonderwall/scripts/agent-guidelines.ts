/**
 * Universal agent guidelines — 适用于仿真中每个 agent 的通用行为指南。
 * 1:1 翻译自 backend/scripts/agent_guidelines.py
 *
 * runner 在 setup 阶段将这些规则注入到每个 agent 的 system message 中（仅一次）。
 * 规则在 agent 生命周期内持续存在（system message 不会每轮重建），
 * 与每轮注入的内容（belief state、director events、counterfactuals）共存，
 * 因为使用独立的 marker，所以各注入器的 marker-replace 逻辑不会互相覆盖。
 */

// ── Marker 与默认规则文本（1:1 翻译自 Python 模块级常量）────────────

const POSTING_RULES_MARKER = '\n\n# POSTING RULES';

// LLM 在其 system prompt 末尾会看到的简洁英文规则。
// 保持简短且命令式 —— 模型对简洁规则比对解释性规则更可靠。
const POSTING_RULES_TEXT = (
  'When creating posts, comments, quotes, or replies:\n' +
  '- Never use hashtags (no \'#topic\' style tags). Write naturally, as a ' +
  'real person would in conversation.\n'
);

// ── AgentGuidelines 类 ──────────────────────────────────────────

export class AgentGuidelines {
  /**
   * 通用 agent 行为指南加载器。
   *
   * Python 原始模块只有函数和模块级常量，没有类。
   * 这里包装成类以便于在 TS/NestJS 中使用，同时保留所有原始函数的 1:1 翻译。
   */

  /**
   * 获取指定平台和语言的指南文本。
   *
   * Python 原始实现没有 platform/locale 区分（只有一份 POSTING_RULES_TEXT），
   * 这里 1:1 保留：无论 platform/locale 如何，都返回同一份默认规则文本。
   */
  getGuidelines(_platform: string, _locale: string): string {
    return POSTING_RULES_TEXT;
  }

  /**
   * 将指南注入到 system prompt 字符串中。
   *
   * 与 Python 的 inject_posting_rules 不同：Python 直接修改 agent 对象的
   * system_message.content；这里接受 systemPrompt 字符串并返回修改后的字符串，
   * 便于调用方灵活使用。底层 marker-replace 逻辑 1:1 翻译自 Python。
   */
  injectGuidelines(systemPrompt: string, _platform: string): string {
    return AgentGuidelines.injectPostingRulesIntoPrompt(systemPrompt, POSTING_RULES_TEXT);
  }

  // ── 静态方法：1:1 翻译自 Python 模块级函数 ──────────────────

  /**
   * 在 agent 的 system message 末尾追加（或刷新）通用 posting 规则。
   *
   * 使用与 inject_director_event_context 相同的 marker-replace 模式，
   * 因此重复调用不会在 prompt 中堆积多个规则块。
   *
   * 1:1 翻译自 Python inject_posting_rules(agent, rules_text)。
   */
  static injectPostingRules(agent: any, rulesText: string = POSTING_RULES_TEXT): void {
    const content: string = agent.systemMessage.content;

    const markerPos = content.indexOf(POSTING_RULES_MARKER);
    let cleaned = content;
    if (markerPos !== -1) {
      const nextMarker = content.indexOf('\n\n# ', markerPos + POSTING_RULES_MARKER.length);
      if (nextMarker !== -1) {
        cleaned = content.slice(0, markerPos) + content.slice(nextMarker);
      } else {
        cleaned = content.slice(0, markerPos);
      }
    }

    agent.systemMessage.content = cleaned + POSTING_RULES_MARKER + '\n' + rulesText;
  }

  /**
   * 对 prompt 字符串执行 marker-replace 注入（不依赖 agent 对象）。
   *
   * 这是 injectPostingRules 的纯函数版本，供 injectGuidelines 使用。
   */
  static injectPostingRulesIntoPrompt(systemPrompt: string, rulesText: string = POSTING_RULES_TEXT): string {
    const markerPos = systemPrompt.indexOf(POSTING_RULES_MARKER);
    let cleaned = systemPrompt;
    if (markerPos !== -1) {
      const nextMarker = systemPrompt.indexOf('\n\n# ', markerPos + POSTING_RULES_MARKER.length);
      if (nextMarker !== -1) {
        cleaned = systemPrompt.slice(0, markerPos) + systemPrompt.slice(nextMarker);
      } else {
        cleaned = systemPrompt.slice(0, markerPos);
      }
    }
    return cleaned + POSTING_RULES_MARKER + '\n' + rulesText;
  }

  /**
   * 将 injectPostingRules 应用到 agent_graph 中的每个 agent。
   *
   * 返回更新的 agent 数量。best-effort —— 无法修改的单个 agent
   * （缺少 system_message）会被静默跳过。
   *
   * 1:1 翻译自 Python inject_posting_rules_into_graph(agent_graph, rules_text)。
   */
  static injectPostingRulesIntoGraph(agentGraph: any, rulesText: string = POSTING_RULES_TEXT): number {
    if (agentGraph === null || agentGraph === undefined) {
      return 0;
    }
    let count = 0;
    for (const [, agent] of agentGraph.getAgents()) {
      try {
        AgentGuidelines.injectPostingRules(agent, rulesText);
        count += 1;
      } catch {
        continue;
      }
    }
    return count;
  }
}

// ── 模块级导出：1:1 翻译自 Python 模块级函数 ──────────────────────

/**
 * 在 agent 的 system message 末尾追加（或刷新）通用 posting 规则。
 * 1:1 翻译自 Python inject_posting_rules(agent, rules_text)。
 */
export function injectPostingRules(agent: any, rulesText: string = POSTING_RULES_TEXT): void {
  AgentGuidelines.injectPostingRules(agent, rulesText);
}

/**
 * 将 injectPostingRules 应用到 agent_graph 中的每个 agent。
 * 1:1 翻译自 Python inject_posting_rules_into_graph(agent_graph, rules_text)。
 */
export function injectPostingRulesIntoGraph(agentGraph: any, rulesText: string = POSTING_RULES_TEXT): number {
  return AgentGuidelines.injectPostingRulesIntoGraph(agentGraph, rulesText);
}

export { POSTING_RULES_MARKER, POSTING_RULES_TEXT };
