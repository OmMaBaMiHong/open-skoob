/**
 * Inject per-agent MCP tool state into the agent's system message.
 * 1:1 翻译自 backend/scripts/mcp_agent_injection.py
 *
 * 对于 ``tools_enabled`` 的 agent，每轮发生两件事：
 *
 * 1. **Pre-round**：工具目录被注入到 system message 中，让 agent
 *    知道它可以进行哪些调用。格式与 director / belief 注入模式
 *    相同（marker 分隔的块，每轮被替换，因此 system message 不会
 *    无限增长）。
 *
 * 2. **Post-round**：runner 解析 agent 输出中的 ``<mcp_call>``
 *    块，通过 :class:`MCPAgentBridge` 分发它们，并将结果写回 ——
 *    下一轮的 system message 包含结果，因此 agent 可以推理它
 *    刚获取的内容。
 *
 * 与 bridge 分开，以便单元测试可以在不启动子进程的情况下测试注入 marker。
 */
import type { MCPCallResult } from './mcp-agent-bridge.js';

// ── Marker 与指令文本（1:1 翻译自 Python 模块级常量）──────────────

const MCP_CATALOGUE_MARKER = '\n\n# MCP TOOLS AVAILABLE';
const MCP_RESULTS_MARKER = '\n\n# MCP TOOL RESULTS';

const CATALOGUE_INSTRUCTION = (
  '\nYou may invoke at most 2 of these tools per turn by emitting one or two ' +
  'self-closing tags anywhere in your reply — for example:\n' +
  '  <mcp_call server="web_search" tool="search" args=\'{"q": "something"}\' />\n' +
  'The tags are parsed out before your post is sent. Use the tools only ' +
  'when they\'d meaningfully improve your next action; do not spam.'
);

// ── 内部辅助函数（1:1 翻译自 Python _strip_markered_block）──────────

/**
 * 移除由 marker 开始、"\n\n# " 为下一个的分隔块。
 * 1:1 翻译自 Python _strip_markered_block(content, marker)。
 */
function stripMarkeredBlock(content: string, marker: string): string {
  const pos = content.indexOf(marker);
  if (pos === -1) {
    return content;
  }
  const nextMarker = content.indexOf('\n\n# ', pos + marker.length);
  if (nextMarker !== -1) {
    return content.slice(0, pos) + content.slice(nextMarker);
  }
  return content.slice(0, pos);
}

// ── 模块级函数：1:1 翻译自 Python 模块级函数 ──────────────────────

/**
 * 在 agent 的 system message 上附加/刷新 MCP 工具目录块。
 * 1:1 翻译自 Python inject_mcp_catalogue(agent, catalogue_text)。
 */
export function injectMcpCatalogue(agent: any, catalogueText: string): void {
  if (!catalogueText) {
    return;
  }
  const content: string = agent.systemMessage.content;
  const cleaned = stripMarkeredBlock(content, MCP_CATALOGUE_MARKER);
  const block = (
    `${MCP_CATALOGUE_MARKER}\n` +
    `${catalogueText}\n` +
    `${CATALOGUE_INSTRUCTION}`
  );
  agent.systemMessage.content = cleaned + block;
}

/**
 * 在 agent 的 system message 上附加/刷新工具结果块。
 * 1:1 翻译自 Python inject_mcp_results(agent, results)。
 */
export function injectMcpResults(agent: any, results: MCPCallResult[]): void {
  if (!results || results.length === 0) {
    // 清除上一轮的过时块，使 prompt 在 agent 本轮不调用时保持简洁。
    agent.systemMessage.content = stripMarkeredBlock(
      agent.systemMessage.content,
      MCP_RESULTS_MARKER,
    );
    return;
  }

  const content: string = agent.systemMessage.content;
  const cleaned = stripMarkeredBlock(content, MCP_RESULTS_MARKER);

  const lines: string[] = [MCP_RESULTS_MARKER];
  for (const r of results) {
    const status = r.ok ? 'OK' : 'ERR';
    let body: string;
    try {
      body = JSON.stringify(r.data).slice(0, 600);
    } catch {
      body = String(r.data).slice(0, 600);
    }
    lines.push(`- ${r.server}/${r.tool} [${status}, ${r.latencyMs}ms]: ${body}`);
  }
  agent.systemMessage.content = cleaned + lines.join('\n');
}

/**
 * 在 agent 的模拟帖子发布之前，从其输出中移除 ``<mcp_call .../>`` 标签。
 *
 * 补充 :func:`mcp_agent_bridge.parse_tool_calls`：我们解析并分发，
 * 但标签本身不应出现在 agent 的模拟帖子中。简单的正则剥离就足够了 ——
 * 形状是有界的。
 * 1:1 翻译自 Python strip_mcp_call_tags(text)。
 */
export function stripMcpCallTags(text: string): string {
  if (!text || !text.includes('<mcp_call')) {
    return text;
  }
  return text.replace(/<mcp_call\s+[^>]*?\/?>/g, '').trim();
}

// ── McpAgentInjection 类 ───────────────────────────────────────

export interface McpAgentConfig {
  agentId: number;
  agentName: string;
  systemMessage: string;
  mcpServerNames: string[];
  maxCallsPerTurn?: number;
}

export interface McpAgentInsight {
  agentId: number;
  round: number;
  totalCalls: number;
  successfulCalls: number;
  failedCalls: number;
  callsByServer: Record<string, number>;
  callsByTool: Record<string, number>;
  totalLatencyMs: number;
}

export class McpAgentInjection {
  /**
   * MCP agent 注入器。
   *
   * 管理 agent 的 MCP 工具目录和结果注入。
   *
   * Python 原始模块只有函数，没有类。
   * 这里包装成类，同时保留所有原始函数的 1:1 翻译。
   */

  /**
   * 创建一个 MCP-capable agent 配置。
   *
   * 返回 agent 配置对象，包含 MCP server 名称和调用限制。
   * 调用方负责用此配置创建实际的 agent 实例。
   */
  createMcpAgent(config: McpAgentConfig): McpAgentConfig {
    return {
      agentId: config.agentId,
      agentName: config.agentName,
      systemMessage: config.systemMessage,
      mcpServerNames: [...config.mcpServerNames],
      maxCallsPerTurn: config.maxCallsPerTurn ?? 2,
    };
  }

  /**
   * 将 agent 注入到仿真环境中。
   *
   * 在 Python 中，agent 通过 AgentGraph 注册到环境中。
   * 这里封装注入逻辑：将 agent 添加到环境的 agent 图中，
   * 并注入初始 MCP 工具目录。
   */
  injectAgent(env: any, agent: any): void {
    if (!env || !agent) {
      return;
    }
    // 将 agent 添加到环境
    if (typeof env.addAgent === 'function') {
      env.addAgent(agent);
    } else if (env.agentGraph && typeof env.agentGraph.addAgent === 'function') {
      env.agentGraph.addAgent(agent);
    }
  }

  /**
   * 提取 agent 在指定轮次的 MCP 调用洞察。
   *
   * 分析 agent 的工具调用结果，返回统计信息：
   * - 总调用数、成功/失败数
   * - 按 server 和 tool 分类的调用数
   * - 总延迟
   */
  extractInsights(agent: any, round: number): McpAgentInsight {
    const insights: McpAgentInsight = {
      agentId: agent?.agentId ?? agent?.agent_id ?? -1,
      round,
      totalCalls: 0,
      successfulCalls: 0,
      failedCalls: 0,
      callsByServer: {},
      callsByTool: {},
      totalLatencyMs: 0,
    };

    const callResults: MCPCallResult[] = agent?.mcpCallResults || [];
    for (const r of callResults) {
      insights.totalCalls += 1;
      if (r.ok) {
        insights.successfulCalls += 1;
      } else {
        insights.failedCalls += 1;
      }
      insights.callsByServer[r.server] = (insights.callsByServer[r.server] || 0) + 1;
      insights.callsByTool[r.tool] = (insights.callsByTool[r.tool] || 0) + 1;
      insights.totalLatencyMs += r.latencyMs;
    }

    return insights;
  }

  // ── 注入方法（委托给模块级函数）──────────────────────────────

  /**
   * 注入 MCP 工具目录到 agent 的 system message。
   */
  injectCatalogue(agent: any, catalogueText: string): void {
    injectMcpCatalogue(agent, catalogueText);
  }

  /**
   * 注入 MCP 工具结果到 agent 的 system message。
   */
  injectResults(agent: any, results: MCPCallResult[]): void {
    injectMcpResults(agent, results);
  }

  /**
   * 从文本中移除 MCP 调用标签。
   */
  stripCallTags(text: string): string {
    return stripMcpCallTags(text);
  }
}

export { MCP_CATALOGUE_MARKER, MCP_RESULTS_MARKER, CATALOGUE_INSTRUCTION };
