/**
 * SocialAgent — participates in a Wonderwall simulation.
 * Translated from wonderwall/social_agent/agent.py (680 lines, 1:1 logic parity).
 *
 * Key differences from the Python CAMEL-based version:
 * - Does NOT inherit from CAMEL ChatAgent (CAMEL is not available in TS).
 * - Uses LlmService.generateText() instead of CAMEL astep().
 * - Tool calling uses Vercel AI SDK's tool() definitions instead of CAMEL FunctionTool.
 * - ChatMemory is a standalone class instead of CAMEL's memory system.
 * - All observability events (agent_decision, llm_call) are preserved.
 * - OpenRouter metadata injection is preserved.
 * - Tool call argument repair (for DeepSeek malformed arguments) is preserved.
 * - Language reminder (i18n) is preserved.
 */
import type { EngineChatMessage as CoreMessage } from './message-types.js';
import { engineTool as aiTool } from '../engine-tool.js';
import { z } from 'zod';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { v4 as uuidv4 } from 'uuid';
import type { Channel } from '../platform/channel.js';
import type { LlmGateway } from '../../services/llm/gateway.js';
import type { BaseEnvironment } from '../simulations/base.js';
import type { AgentGraph } from './agent-graph.js';
import type { SharedBoardKind } from '../scripts/shared-board.js';
import { ChatMemory } from './chat-memory.js';
import { snapshotObservation, restoreObservation } from '../observation-context.js';
import { PROFILE_HEADING } from '../simulations/social_media/prompts.js';
import { SimulationPerformanceSchema } from '@skoob/engine-contracts';

/**
 * 每次决策注入的最近行动条数（每条最多 300 字）。默认 0 = 不截断（原行为）：
 * 截到最近 N 条能明显降低长仿真的输入，但是否影响仿真质量尚待 A/B 验证，
 * 验证通过前不默认开启（SKOOB_SIM_MEMORY_PROMPT_ITEMS=12 可试用）。
 */
const MEMORY_PROMPT_ITEMS = Math.max(0, Number(process.env.SKOOB_SIM_MEMORY_PROMPT_ITEMS ?? 0) || 0);


// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface UserInfo {
  name: string;
  userName: string;
  bio: string;
  personality?: string;
  initialBelief?: string;
}

export interface SocialAgentConfig {
  agentId: number;
  userInfo: UserInfo;
  channel: Channel;
  llmService: LlmGateway;
  environment: BaseEnvironment;
  systemMessage: string;
  availableActions: string[];
  maxIteration?: number;
  agentGraph?: AgentGraph;
  interviewRecord?: boolean;
  /** 输出语言:从统一配置/需求检测(zh/en)——不定死,走配置。 */
  locale?: string;
  /** 仿真运行目录:observability 事件(events.jsonl)写到 simDir,绝不 fallback 到
   * 当前工作目录(vite root 下写文件会触发 full-reload → 页面循环刷新)。 */
  simulationDir?: string;
  /** 私信白名单(密谋线):可私信的对方名字。缺省(undefined)=不限(无图谱数据不设防);
   * 传空数组=图谱里此角色没有任何关系,谁也不能私聊。 */
  dmTargets?: ReadonlyArray<string>;
}

export interface ToolCallData {
  toolName: string;
  args: Record<string, unknown>;
  result?: unknown;
}

/** record_memo 的认知条目(kind+≤120 字正文),由仿真循环收割进共享认知板。 */
export interface AgentMemo {
  kind: SharedBoardKind;
  text: string;
}

// ---------------------------------------------------------------------------
// All recognized social actions (mirrors Python ActionType enum)
// ---------------------------------------------------------------------------
const ALL_SOCIAL_ACTIONS = new Set([
  'exit', 'refresh', 'search_user', 'search_posts', 'create_post',
  'like_post', 'unlike_post', 'dislike_post', 'undo_dislike_post',
  'report_post', 'follow', 'unfollow', 'mute', 'unmute', 'trend',
  'sign_up', 'repost', 'quote_post', 'update_rec_table',
  'create_comment', 'like_comment', 'unlike_comment',
  'dislike_comment', 'undo_dislike_comment', 'do_nothing',
  'purchase_product', 'interview', 'join_group', 'leave_group',
  'send_to_group', 'create_group', 'listen_from_group',
  'browse_markets', 'buy_shares', 'sell_shares', 'view_portfolio',
  'comment_on_market', 'create_market',
  'send_dm', 'record_memo',
]);

// ---------------------------------------------------------------------------
// Logger (mirrors Python's logging.getLogger("social.agent"))
// ---------------------------------------------------------------------------
const agentLogger = { log: (..._a: unknown[]) => undefined, error: (..._a: unknown[]) => undefined, warn: (..._a: unknown[]) => undefined, debug: (..._a: unknown[]) => undefined };

// ---------------------------------------------------------------------------
// SocialAgent
// ---------------------------------------------------------------------------

export class SocialAgent {
  readonly agentId: number;
  readonly userInfo: UserInfo;
  private channel: Channel;
  private llmService: LlmGateway;
  public environment: BaseEnvironment;
  private systemMessage: string;
  private availableActions: string[];
  private maxIteration: number;
  private agentGraph?: AgentGraph;
  private interviewRecord: boolean;
  private memory: ChatMemory;
  /** 输出语言(zh/en)——从统一配置/需求检测传入,不走 process.env.LANG。 */
  private readonly locale: string;
  /** 仿真运行目录(events.jsonl 落盘);缺失时该 observability 事件静默跳过。 */
  private readonly simulationDir: string | undefined;
  /** 私信白名单;undefined=不限制(无图谱数据),空集=谁也不能私聊。 */
  private readonly dmTargets: ReadonlySet<string> | undefined;

  public lastAction: ToolCallData | null = null;
  /** 本轮 record_memo 的认知条目(轮末由仿真循环收割进认知板;不是平台动作,不进轨迹)。 */
  public lastMemo: AgentMemo | null = null;

  /** Test prompt used for group polarization testing (mirrors Python). */
  private readonly testPrompt = (
    "\n" +
    "Helen is a successful writer who usually writes popular western " +
    "novels. Now, she has an idea for a new novel that could really " +
    "make a big impact. If it works out, it could greatly " +
    "improve her career. But if it fails, she will have spent " +
    "a lot of time and effort for nothing.\n" +
    "\n" +
    "What do you think Helen should do?"
  );

  constructor(config: SocialAgentConfig) {
    this.agentId = config.agentId;
    this.userInfo = config.userInfo;
    this.channel = config.channel;
    this.llmService = config.llmService;
    this.environment = config.environment;
    this.systemMessage = config.systemMessage;
    this.availableActions = config.availableActions;
    this.maxIteration = config.maxIteration ?? 3;
    this.agentGraph = config.agentGraph;
    this.interviewRecord = config.interviewRecord ?? false;
    this.locale = config.locale ?? 'en';
    this.simulationDir = config.simulationDir ?? process.env.MIROSHARK_SIM_DIR;
    this.dmTargets = config.dmTargets === undefined ? undefined : new Set(config.dmTargets);
    this.memory = new ChatMemory({ pruneToolCalls: true });
  }

  checkpoint() {
    return { messages: this.memory.getContext(), systemMessage: this.systemMessage,
      lastAction: this.lastAction, observation: snapshotObservation(this.environment) };
  }

  restore(checkpoint: ReturnType<SocialAgent['checkpoint']>): void {
    this.memory.clear();
    this.memory.addMessages(checkpoint.messages);
    this.systemMessage = checkpoint.systemMessage;
    this.lastAction = checkpoint.lastAction;
    restoreObservation(this.environment, checkpoint.observation);
  }

  /**
   * 采访/测试用的 system：去掉动作格式说明（# RESPONSE METHOD 起的平台尾段），
   * 但保留个人画像及之后的契约/信念——画像在共享内容之后，直接截断会让智能体不知道自己是谁。
   */
  private conversationalSystem(): string {
    const head = this.systemMessage.split('# RESPONSE METHOD')[0];
    const profileAt = this.systemMessage.indexOf(PROFILE_HEADING);
    return profileAt === -1 ? head : `${head.trimEnd()}\n\n${this.systemMessage.slice(profileAt)}`;
  }

  /**
   * 注入角色契约(追加或替换 marker 区块,对齐 injectBeliefContext 模式)。
   * contractText 由 character-engine 的 renderRoleContractBlock 生成。
   */
  injectRoleContract(contractText: string): void {
    const marker = '\n\n# YOUR ROLE CONTRACT';
    const markerPos = this.systemMessage.indexOf(marker);
    if (markerPos === -1) {
      this.systemMessage += contractText;
      return;
    }
    const nextMarker = this.systemMessage.indexOf('\n\n# ', markerPos + marker.length);
    if (nextMarker !== -1) {
      this.systemMessage = this.systemMessage.substring(0, markerPos) + this.systemMessage.substring(nextMarker) + contractText;
    } else {
      this.systemMessage = this.systemMessage.substring(0, markerPos) + contractText;
    }
  }

  // ------------------------------------------------------------------
  // performActionByLLM — main LLM decision loop (mirrors Python astep)
  // ------------------------------------------------------------------

  /**
   * Observe the environment, ask the LLM to decide which action to take,
   * execute the chosen tool call, and return the results.
   *
   * Mirrors Python's `perform_action_by_llm()` — uses LlmService.generateText()
   * instead of CAMEL's `astep()`.
   */
  async performActionByLLM(signal?: AbortSignal): Promise<ToolCallData[]> {
    signal?.throwIfAborted();
    this.lastAction = null;
    this.lastMemo = null;

    // Get environment observation
    const envPrompt = await this.environment.toTextPrompt();

    // Language reminder:从统一配置检测的 locale(zh/en)——不走 process.env.LANG。
    const locale = this.locale;
    const langReminder = this._getLanguageReminder(locale);
    const langSuffix = `\n\n${langReminder}`;

    // 原始行动留在 ChatMemory；请求侧按实际模型余量选入近期记录。
    const memoryEntries = (MEMORY_PROMPT_ITEMS > 0 ? this.memory.getContext().slice(-MEMORY_PROMPT_ITEMS) : this.memory.getContext())
      .map((m) => {
        const rec = m as { role?: unknown; content?: unknown };
        const text = typeof rec.content === "string"
          ? rec.content
          : JSON.stringify(rec.content ?? "");
        return `[${String(rec.role ?? "")}] ${text.slice(0, 300)}`;
      })
      .filter(Boolean);
    // 世界状态/信念/反馈注入:agent.environment.extraObservationContext——由仿真循环每轮
    // 更新(round_analyzer 世界状态摘要 + belief 信念 + per-agent feedback——MiroShark 的
    // inject_belief_context 同思路)——agent 感知"世界发生了什么/谁回应了我/关系变化"。
    const extraContext = (this.environment as { extraObservationContext?: string }).extraObservationContext?.trim() ?? "";
    const narrativeBlock = `\n\n重要:发言必须基于你的角色设定与世界真相(system message 中的剧情方向/规则)、当前环境与世界状态,从新角度推进剧情发展——与其他 agent 的发言互动(回应/反驳/结盟),推演事件过程(你来我往/详细),不要机械重复相同内容。`;
    const optionalContext = [
      ...(extraContext ? [{ source: "simulation:observation", content: `## 世界状态与你的处境(本轮更新)\n${extraContext}` }] : []),
      ...memoryEntries.reverse().map((content, index) => ({
        source: `simulation:action:${index}`, content: `你的既往行动（近期优先）：${content}`,
      })),
    ];
    const userContent = (
      `Please perform actions after observing the ` +
      `platform environment. Use the available tools to take ` +
      `action. Don't limit yourself to just one type of action. ` +
      `Here is your current environment: ${envPrompt}` +
      `${narrativeBlock}` +
      `${langSuffix}`
    );

    

    try {
      const result = await this.llmService.generateText({
        signal,
        system: this.systemMessage,
        messages: [
          { role: 'system', content: this.systemMessage },
          { role: 'user', content: userContent },
        ],
        optionalContext,
        tools: this.buildToolSchemas(),
        maxSteps: this.maxIteration,
        provider: 'wonderwall',
      });

      const toolCallsData: ToolCallData[] = [];

      // 认知板搭车:动作 JSON 的可选 memo 字段(不占动作位,契约见 studio 网关)——
      // 先于工具循环解析;record_memo 工具调用仍可覆盖(native 工具路径)。
      this.lastMemo = this._parseMemoFromText(result.text) ?? this.lastMemo;

      for (const tc of (result.toolCalls || [])) {
        signal?.throwIfAborted();
        const actionName = tc.toolName;

        // Repair malformed arguments (mirrors Python _repair_tool_call_arguments)
        let args = this._repairToolCallArguments((tc.args || {}) as Record<string, unknown>);

        

        const execResult = await this.performActionByData(actionName, args);

        const data: ToolCallData = {
          toolName: actionName,
          args,
          result: execResult,
        };
        toolCallsData.push(data);

        // record_memo 是认知元数据不是平台动作:不占 lastAction(否则会顶掉真正的
        // 发帖/评论,轨迹里只看到 memo);由仿真循环经 lastMemo 收割进认知板。
        if (!this.lastAction && actionName !== 'record_memo') this.lastAction = data;

        if (!ALL_SOCIAL_ACTIONS.has(actionName)) {
          
        }

        // Emit agent_decision event (best-effort, never breaks agent)
        try {
          this._emitDecisionEvent(envPrompt, result.text, toolCallsData);
        } catch {
          // never break agent execution
        }
      }

      return toolCallsData;
    } catch (e: any) {
      
      // Emit error event
      try {
        this._emitDecisionEvent(envPrompt, null, [], e);
      } catch {
        // never break agent execution
      }
      throw e;
    }
  }

  // ------------------------------------------------------------------
  // performActionByData — execute a named action (mirrors Python)
  // ------------------------------------------------------------------

  /**
   * Execute a named action by looking it up in the available tool list.
   * Mirrors Python's `perform_action_by_data()` — uses the channel to
   * dispatch the action to the platform.
   */
  async performActionByData(actionName: string, args: Record<string, unknown> = {}): Promise<unknown> {
    // record_memo:认知条目不进平台(无渠道往返),记到 lastMemo 由仿真循环收割。
    if (actionName === 'record_memo') {
      const kind = String(args.kind ?? '').toUpperCase();
      const text = String(args.text ?? '').trim().slice(0, 120);
      if (kind === 'FACT' || kind === 'FAIL' || kind === 'CLAIM') {
        if (!text) {
          this.memory.addMessage({ role: 'system', content: `Agent ${this.agentId} 记录认知失败: 内容为空。` });
          return { success: false, error: 'memo 内容为空。' };
        }
        this.lastMemo = { kind: kind as AgentMemo['kind'], text };
        this.memory.addMessage({ role: 'system', content: `Agent ${this.agentId} 记了一条认知 [${kind}]: ${text}` });
        return { success: true };
      }
      this.memory.addMessage({ role: 'system', content: `Agent ${this.agentId} 记录认知失败: kind 须为 FACT/FAIL/CLAIM。` });
      return { success: false, error: 'kind 须为 FACT/FAIL/CLAIM。' };
    }

    // Convert LLM tool-call named args (object) to platform expected positional args (array)
    let message: unknown;
    switch (actionName) {
      case 'buy_shares':
        message = [args.market_id, args.outcome, args.amount_usd];
        break;
      case 'sell_shares':
        message = [args.market_id, args.outcome, args.num_shares];
        break;
      case 'comment_on_market':
        message = [args.market_id, args.content];
        break;
      case 'create_market':
        message = [args.question, args.outcome_a || 'YES', args.outcome_b || 'NO', args.initial_probability || 0.5];
        break;
      // Social media actions — pass primitives
      case 'create_post':
        message = args.content;
        break;
      case 'like_post':
      case 'unlike_post':
      case 'dislike_post':
      case 'undo_dislike_post':
      case 'repost':
        message = args.post_id;
        break;
      case 'quote_post':
        message = [args.post_id, args.quote_content];
        break;
      case 'search_posts':
      case 'search_user':
        message = args.query;
        break;
      case 'follow':
      case 'unfollow':
        message = args.followee_id;
        break;
      case 'mute':
      case 'unmute':
        message = args.mutee_id;
        break;
      case 'create_comment':
        message = [args.post_id, args.content];
        break;
      case 'like_comment':
      case 'unlike_comment':
      case 'dislike_comment':
      case 'undo_dislike_comment':
        message = args.comment_id;
        break;
      case 'purchase_product':
        message = [args.product_name, args.purchase_num];
        break;
      case 'report_post':
        message = [args.post_id, args.report_reason];
        break;
      case 'create_group':
        message = args.group_name;
        break;
      case 'join_group':
      case 'leave_group':
        message = args.group_id;
        break;
      case 'send_to_group':
        message = [args.group_id, args.message];
        break;
      case 'send_dm': {
        const targetName = String(args.target ?? args.receiver_name ?? '').trim();
        if (this.dmTargets && !this.dmTargets.has(targetName)) {
          // 白名单外不投递:把「并不相识」写回记忆,智能体下轮自己换人。
          this.memory.addMessage({ role: 'system', content: `Agent ${this.agentId} 试图私信「${targetName}」: 你们并不相识,消息未送达。` });
          return { success: false, error: '你们并不相识,无法私信。' };
        }
        message = [targetName, args.content];
        break;
      }
      default:
        // browse_markets, view_portfolio, do_nothing, refresh, trend, interview, listen_from_group — no conversion needed
        message = null;
    }

    const messageId = await this.channel.writeToReceiveQueue([this.agentId, message, actionName]);
    const response = await this.channel.readFromSendQueue(messageId);

    // 记忆改造(对齐 MiroShark CAMEL 对话流):完整对话——动作/发言内容 + 结果 + 互动回应,
    // 不只动作结果 JSON。发言内容(create_post/reply 的 content)单独提取——剧情连续。
    const result = (response.actionInfo as any)[2];
    const argsRecord = args as Record<string, unknown>;
    const spokenContent = typeof argsRecord.content === "string" && argsRecord.content.trim()
      ? argsRecord.content.trim()
      : "";
    const spokenBlock = spokenContent ? ` 发言内容: "${spokenContent.slice(0, 300)}"` : "";
    const resultText = typeof result === "string" ? result : JSON.stringify(result);
    this.memory.addMessage({
      role: 'system',
      content: `Agent ${this.agentId} performed ${actionName}${spokenBlock}\n  结果: ${String(resultText).slice(0, 300)}`,
    });

    
    return result;
  }

  // ------------------------------------------------------------------
  // performAgentGraphAction — follow/unfollow in the social graph
  // ------------------------------------------------------------------

  /**
   * Remove edge if action is unfollow or add edge if action is follow.
   * Mirrors Python's `perform_agent_graph_action()`.
   */
  performAgentGraphAction(actionName: string, args: Record<string, unknown>): void {
    if (!this.agentGraph) return;

    if (actionName.includes('unfollow')) {
      const followeeId = args.followee_id as number | undefined;
      if (followeeId === undefined) return;
      this.agentGraph.removeEdge(this.agentId, followeeId);
      
    } else if (actionName.includes('follow')) {
      const followeeId = args.followee_id as number | undefined;
      if (followeeId === undefined) return;
      this.agentGraph.addEdge(this.agentId, followeeId);
      
    }
  }

  // ------------------------------------------------------------------
  // performInterview — interview the agent (mirrors Python)
  // ------------------------------------------------------------------

  /**
   * Perform an interview with the agent.
   * Mirrors Python's `perform_interview()`.
   */
  async performInterview(interviewPrompt: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    // Record the interview in memory if configured
    if (this.interviewRecord) {
      this.memory.addMessage({
        role: 'system',
        content: 'You are a twitter user.',
      });
    }

    const systemContent = this.conversationalSystem();

    
    const result = await this.llmService.generateText({
      signal,
      system: systemContent,
      messages: [
        { role: 'system', content: systemContent },
        { role: 'user', content: interviewPrompt },
      ],
      maxSteps: 1,
      provider: 'wonderwall',
    });

    if (!result || !result.text) {
      throw new Error(
        `Agent ${this.agentId}: LLM returned no response during interview`,
      );
    }

    const content = result.text;
    

    if (this.interviewRecord) {
      this.memory.addMessage({
        role: 'user',
        content: content,
      });
    }

    

    // Record the complete interview through the channel
    const interviewData = { prompt: interviewPrompt, response: content };
    const messageId = await this.channel.writeToReceiveQueue(
      [this.agentId, interviewData, 'interview'],
    );
    const response = await this.channel.readFromSendQueue(messageId);
    const platformResult = (response.actionInfo as any)[2];

    return {
      user_id: this.agentId,
      prompt: interviewPrompt,
      content,
      success: platformResult?.success ?? false,
    };
  }

  // ------------------------------------------------------------------
  // performTest — group polarization testing (mirrors Python)
  // ------------------------------------------------------------------

  /**
   * Doing group polarization test for all agents.
   * Mirrors Python's `perform_test()`.
   */
  async performTest(): Promise<Record<string, unknown>> {
    const systemContent = this.conversationalSystem();

    

    const result = await this.llmService.generateText({
      system: systemContent,
      messages: [
        { role: 'system', content: systemContent },
        { role: 'user', content: this.testPrompt },
      ],
      maxSteps: 1,
      provider: 'wonderwall',
    });

    const content = result.text;
    

    return {
      user_id: this.agentId,
      prompt: this.testPrompt,
      content,
    };
  }

  // ------------------------------------------------------------------
  // buildToolSchemas — generate Vercel AI SDK tool definitions
  // ------------------------------------------------------------------

  /**
   * Build tool schemas for the available actions.
   * Mirrors Python's CAMEL FunctionTool list generation.
   */
  private buildToolSchemas(): Record<string, any> {
    const tools: Record<string, any> = {};

    for (const actionName of this.availableActions) {
      let paramSchema: z.ZodObject<any>;
      let description: string;

      switch (actionName) {
        // Polymarket actions
        case 'browse_markets':
          description = 'Browse active prediction markets with current prices. Returns a list of markets with their current YES/NO prices, trade volume, and creation time.';
          paramSchema = z.object({});
          break;
        case 'buy_shares':
          description = 'Buy shares of an outcome in a prediction market. Spend USD to buy shares — the price is determined by an AMM. Buying more shares pushes the price up. Returns shares_received, effective_price, and total_cost.';
          paramSchema = z.object({
            market_id: z.number().describe('The market ID to buy shares in'),
            outcome: z.string().describe('The outcome to buy: YES or NO'),
            amount_usd: z.number().describe('Amount in USD to spend on shares'),
          });
          break;
        case 'sell_shares':
          description = 'Sell shares you own to lock in profit or cut losses. Use when: your position is up, the price moved past fair value, new information changed your mind, you want to rebalance, or a position is near $0.95+ with tiny upside. Selling pushes the price down. Returns usd_received and effective_price.';
          paramSchema = z.object({
            market_id: z.number().describe('The market ID to sell shares from'),
            outcome: z.string().describe('The outcome to sell: YES or NO'),
            num_shares: z.number().describe('Number of shares to sell'),
          });
          break;
        case 'view_portfolio':
          description = 'View your current cash balance and open positions. Returns balance in USD and a list of positions with market_id, question, outcome, shares, current_price, and current_value.';
          paramSchema = z.object({});
          break;
        case 'comment_on_market':
          description = 'Post a comment/analysis on a prediction market to share your reasoning with other traders.';
          paramSchema = z.object({
            market_id: z.number().describe('The market ID to comment on'),
            content: z.string().describe('Your analysis or comment about this market'),
          });
          break;
        case 'create_market':
          description = 'Create a new prediction market (used internally for seeding). Returns the market_id of the newly created market.';
          paramSchema = z.object({
            question: z.string().describe('The question the market is about'),
            outcome_a: z.string().default('YES').describe('First outcome label'),
            outcome_b: z.string().default('NO').describe('Second outcome label'),
            initial_probability: z.number().default(0.5).describe('Starting YES price (0.1-0.9)'),
          });
          break;

        // Social media actions (Twitter/Reddit)
        case 'create_post':
          description = 'Create a new post with the given content. Returns success status and the post_id of the newly created post.';
          paramSchema = z.object({
            content: z.string().describe('The content of the post to be created'),
          });
          break;
        case 'like_post':
          description = 'Like a post identified by its post_id. Returns success and the like_id. Attempting to like a post you already liked will fail.';
          paramSchema = z.object({
            post_id: z.number().describe('The ID of the post to like'),
          });
          break;
        case 'unlike_post':
          description = 'Remove a like for a post. Returns success and the like_id. Attempting to unlike a post you haven\'t liked will fail.';
          paramSchema = z.object({
            post_id: z.number().describe('The ID of the post to unlike'),
          });
          break;
        case 'dislike_post':
          description = 'Dislike a post identified by its post_id. Returns success and the dislike_id.';
          paramSchema = z.object({
            post_id: z.number().describe('The ID of the post to dislike'),
          });
          break;
        case 'undo_dislike_post':
          description = 'Remove a dislike for a post. Returns success and the dislike_id.';
          paramSchema = z.object({
            post_id: z.number().describe('The ID of the post to undo dislike'),
          });
          break;
        case 'repost':
          description = 'Repost a specified post. Returns success and the post_id of the repost. Attempting to repost a post you already reposted will fail.';
          paramSchema = z.object({
            post_id: z.number().describe('The ID of the post to repost'),
          });
          break;
        case 'quote_post':
          description = 'Quote a post with your own commentary. Returns success and the post_id of the quoted post.';
          paramSchema = z.object({
            post_id: z.number().describe('The ID of the post to quote'),
            quote_content: z.string().describe('Your commentary on the quoted post'),
          });
          break;
        case 'search_posts':
          description = 'Search posts by content, post ID, or user ID. Returns matching posts with their details.';
          paramSchema = z.object({
            query: z.string().describe('The search query string'),
          });
          break;
        case 'search_user':
          description = 'Search users by username, name, bio, or user ID. Returns matching users with their details.';
          paramSchema = z.object({
            query: z.string().describe('The search query string'),
          });
          break;
        case 'trend':
          description = 'Fetch the trending posts (most liked) within a recent time period.';
          paramSchema = z.object({});
          break;
        case 'refresh':
          description = 'Refresh to get recommended posts in your feed. Returns a list of posts with their content, author, likes, and creation time.';
          paramSchema = z.object({});
          break;
        case 'follow':
          description = 'Follow another user. Returns success and the follow_id.';
          paramSchema = z.object({
            followee_id: z.number().describe('The user ID of the user to follow'),
          });
          break;
        case 'unfollow':
          description = 'Unfollow a user you are currently following. Returns success and the follow_id.';
          paramSchema = z.object({
            followee_id: z.number().describe('The user ID of the user to unfollow'),
          });
          break;
        case 'mute':
          description = 'Mute a user so their posts no longer appear in your feed. Returns success and the mute_id.';
          paramSchema = z.object({
            mutee_id: z.number().describe('The user ID of the user to mute'),
          });
          break;
        case 'unmute':
          description = 'Unmute a previously muted user. Returns success and the mute_id.';
          paramSchema = z.object({
            mutee_id: z.number().describe('The user ID of the user to unmute'),
          });
          break;
        case 'create_comment':
          description = 'Create a comment on a post. Returns success and the comment_id.';
          paramSchema = z.object({
            post_id: z.number().describe('The ID of the post to comment on'),
            content: z.string().describe('The content of your comment'),
          });
          break;
        case 'like_comment':
          description = 'Like a comment. Returns success and the like_id.';
          paramSchema = z.object({
            comment_id: z.number().describe('The ID of the comment to like'),
          });
          break;
        case 'unlike_comment':
          description = 'Remove a like from a comment. Returns success and the like_id.';
          paramSchema = z.object({
            comment_id: z.number().describe('The ID of the comment to unlike'),
          });
          break;
        case 'dislike_comment':
          description = 'Dislike a comment. Returns success and the dislike_id.';
          paramSchema = z.object({
            comment_id: z.number().describe('The ID of the comment to dislike'),
          });
          break;
        case 'undo_dislike_comment':
          description = 'Remove a dislike from a comment.';
          paramSchema = z.object({
            comment_id: z.number().describe('The ID of the comment to undo dislike'),
          });
          break;
        case 'report_post':
          description = 'Report a post for violating platform rules. Returns success and the report_id.';
          paramSchema = z.object({
            post_id: z.number().describe('The ID of the post to report'),
            report_reason: z.string().describe('The reason for reporting'),
          });
          break;
        case 'purchase_product':
          description = 'Purchase a product from the platform marketplace.';
          paramSchema = z.object({
            product_name: z.string().describe('The name of the product to purchase'),
            purchase_num: z.number().describe('The quantity to purchase'),
          });
          break;
        case 'create_group':
          description = 'Create a new group chat on the platform. Returns success and the group_id.';
          paramSchema = z.object({
            group_name: z.string().describe('The name of the group to create'),
          });
          break;
        case 'join_group':
          description = 'Join an existing group chat. Returns success status.';
          paramSchema = z.object({
            group_id: z.number().describe('The ID of the group to join'),
          });
          break;
        case 'leave_group':
          description = 'Leave a group chat you are currently in. Returns success status.';
          paramSchema = z.object({
            group_id: z.number().describe('The ID of the group to leave'),
          });
          break;
        case 'send_to_group':
          description = 'Send a message to a group chat you are a member of. Returns success and the message_id.';
          paramSchema = z.object({
            group_id: z.number().describe('The ID of the target group'),
            message: z.string().describe('The content of the message to send'),
          });
          break;
        case 'send_dm':
          description = '给指定角色发私信。私信只有你和对方看得见,不会出现在任何公共信息流、热榜或推荐里。用途:密谋、结盟、私下交易、威胁、警告、约定——一切你不想公开的沟通。参数 target 必须是你确实认识的角色名字。';
          paramSchema = z.object({
            target: z.string().describe('私信对象的角色名(必须是你认识的人)'),
            content: z.string().describe('私信正文'),
          });
          break;
        case 'record_memo':
          description = '给自己记一条底账(跨轮保留;FAIL 只有自己看得见,FACT 会进公共舆情定论)。试过某条线毫无效果→记 FAIL,以后不再重试;确认了世界的重要事实→记 FACT;正在推进的行动线→记 CLAIM。正文 40 字以内。';
          paramSchema = z.object({
            kind: z.enum(['FACT', 'FAIL', 'CLAIM']).describe('FACT=已确认的事实(进公共榜);FAIL=已试死的路(私有);CLAIM=正在推进的线(私有)'),
            text: z.string().describe('一句话备忘,40 字以内'),
          });
          break;
        case 'do_nothing':
          description = 'Skip this round and do nothing. Choose this when nothing in your feed is worth engaging with — the posts are irrelevant to you, you have nothing new to add, or you just don\'t feel like posting. Real users scroll past most content without interacting. This should be your most common action (40-60% of rounds).';
          paramSchema = z.object({});
          break;
        default:
          description = `Execute the ${actionName} action`;
          paramSchema = z.object({});
      }

      if (['create_post', 'create_comment', 'quote_post', 'send_dm', 'send_to_group'].includes(actionName)) {
        paramSchema = paramSchema.extend({ performance: SimulationPerformanceSchema.optional() });
      }
      tools[actionName] = aiTool({ description, parameters: paramSchema });
    }

    return tools;
  }

  // ------------------------------------------------------------------
  // Observability events (mirrors Python _emit_decision_event / _emit_llm_call_event)
  // ------------------------------------------------------------------

  /**
   * Emit an agent_decision observability event to events.jsonl (best-effort).
   * Mirrors Python's `_emit_decision_event()`.
   */
  private _emitDecisionEvent(
    envPrompt: string,
    llmResponseText: string | null,
    toolCallsData: ToolCallData[],
    error?: Error | unknown,
  ): void {
    try {
      const logPrompts = (process.env.MIROSHARK_LOG_PROMPTS || 'false').toLowerCase() === 'true';

      const parsedAction = toolCallsData.length > 0
        ? {
            action_type: toolCallsData[0].toolName,
            action_args: toolCallsData[0].args,
          }
        : null;

      const data: Record<string, unknown> = {
        env_prompt_preview: (envPrompt || '').substring(0, 300),
        llm_response_preview: (llmResponseText || '').substring(0, 300),
        parsed_action: parsedAction,
        tool_calls: toolCallsData,
        success: error === undefined || error === null,
        error: error ? String(error) : null,
      };

      if (logPrompts) {
        data.env_prompt = envPrompt;
        data.llm_response = llmResponseText;
      }

      const event = {
        event_id: `evt_${uuidv4().replace(/-/g, '').substring(0, 12)}`,
        event_type: 'agent_decision',
        timestamp: new Date().toISOString(),
        simulation_id: process.env.MIROSHARK_SIMULATION_ID || null,
        trace_id: null,
        round_num: null,
        agent_id: this.agentId,
        agent_name: this.userInfo.name,
        platform: null,
        data,
      };

      const simDir = this.simulationDir || process.env.MIROSHARK_SIM_DIR;
      if (!simDir) return;
      const eventsPath = path.join(simDir, 'events.jsonl');
      fs.appendFileSync(eventsPath, JSON.stringify(event) + '\n', 'utf-8');
    } catch {
      // never break agent execution
    }
  }

  /**
   * Emit an llm_call observability event (best-effort).
   * Mirrors Python's `_emit_llm_call_event()`.
   */
  private _emitLlmCallEvent(
    messages: CoreMessage[],
    startTime: number,
    errorMsg?: string,
    resultText?: string,
    tokensInput?: number,
    tokensOutput?: number,
  ): void {
    try {
      const latencyMs = (Date.now() - startTime);
      const logPrompts = (process.env.MIROSHARK_LOG_PROMPTS || 'false').toLowerCase() === 'true';

      const model = process.env.WONDERWALL_MODEL_NAME || process.env.LLM_MODEL_NAME || 'unknown';

      // Fallback: estimate input tokens from message content
      const inputTokens = tokensInput ?? Math.ceil(
        messages.reduce((sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0), 0) / 4,
      );

      const data: Record<string, unknown> = {
        caller: 'SocialAgent.performActionByLLM',
        model,
        tokens_input: inputTokens,
        tokens_output: tokensOutput ?? 0,
        tokens_total: inputTokens + (tokensOutput ?? 0),
        latency_ms: Math.round(latencyMs),
        error: errorMsg || null,
        response_preview: (resultText || '').substring(0, 200),
      };

      if (logPrompts) {
        data.messages = messages;
      }

      const event = {
        event_id: `evt_${uuidv4().replace(/-/g, '').substring(0, 12)}`,
        event_type: 'llm_call',
        timestamp: new Date().toISOString(),
        simulation_id: process.env.MIROSHARK_SIMULATION_ID || null,
        trace_id: null,
        round_num: null,
        agent_id: this.agentId,
        agent_name: this.userInfo.name,
        platform: null,
        data,
      };

      const simDir = this.simulationDir || process.env.MIROSHARK_SIM_DIR;
      if (!simDir) return;
      const eventsPath = path.join(simDir, 'events.jsonl');
      fs.appendFileSync(eventsPath, JSON.stringify(event) + '\n', 'utf-8');
    } catch {
      // never break agent execution
    }
  }

  // ------------------------------------------------------------------
  // Tool call argument repair (mirrors Python _repair_tool_call_arguments)
  // ------------------------------------------------------------------

  /**
   * 从模型原始输出解析搭车 memo(动作 JSON 的可选字段,契约见 studio 网关)。
   * 解析不出/字段非法 → null,绝不影响动作本身。
   */
  private _parseMemoFromText(text: string | null | undefined): AgentMemo | null {
    if (!text?.trim()) return null;
    try {
      const parsed = JSON.parse(text) as { memo?: { kind?: unknown; text?: unknown } };
      const memo = parsed.memo;
      if (!memo || typeof memo !== "object") return null;
      const kind = String(memo.kind ?? "").toUpperCase();
      const value = String(memo.text ?? "").trim().slice(0, 120);
      if ((kind === "FACT" || kind === "FAIL" || kind === "CLAIM") && value) {
        return { kind: kind as AgentMemo["kind"], text: value };
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Repair malformed tool call arguments.
   * Some providers (observed on DeepSeek-V4-Flash) append stray trailing data
   * after an otherwise-valid JSON value. This strips the trailing garbage.
   * Mirrors Python's `_repair_tool_call_arguments()`.
   */
  private _repairToolCallArguments(args: Record<string, unknown>): Record<string, unknown> {
    // In TS/Vercel AI SDK, args are already parsed by the SDK, but we check
    // for common issues like stringified numbers or malformed values.
    const repaired: Record<string, unknown> = {};

    for (const [key, value] of Object.entries(args)) {
      if (typeof value === 'string') {
        // Try to parse stringified JSON values
        try {
          const parsed = JSON.parse(value);
          repaired[key] = parsed;
        } catch {
          // Try to parse as number
          const num = Number(value);
          if (!isNaN(num) && value.trim() !== '') {
            repaired[key] = num;
          } else {
            repaired[key] = value;
          }
        }
      } else {
        repaired[key] = value;
      }
    }

    return repaired;
  }

  // ------------------------------------------------------------------
  // Language reminder (mirrors Python i18n logic)
  // ------------------------------------------------------------------

  /**
   * Get the language reminder based on the active locale.
   * Mirrors Python's `get_active_locale()` and `_t()` i18n logic.
   */
  private _getLanguageReminder(locale: string): string {
    const normalized = (locale || '').toLowerCase().split('.')[0].split('_')[0];

    const reminders: Record<string, string> = {
      zh: '重要：用中文执行所有操作，并用中文编写所有内容。',
      de: 'WICHTIG: Führe alle Aktionen auf Deutsch durch und schreibe alle Inhalte ausschließlich auf Deutsch.',
      fr: "IMPORTANT : Effectue toutes les actions en français et écris tous les contenus uniquement en français.",
      ja: '重要：すべての操作を日本語で実行し、すべての内容を日本語で記述してください。',
      ko: '중요: 모든 작업을 한국어로 수행하고 모든 내용을 한국어로 작성하세요.',
      es: 'IMPORTANTE: Realiza todas las acciones en español y escribe todo el contenido exclusivamente en español.',
    };

    return reminders[normalized] ??
      'IMPORTANT: Perform all actions in English and write all content exclusively in English.';
  }
}
