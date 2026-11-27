/**
 * Runtime MCP bridge for tools_enabled personas.
 * 1:1 翻译自 backend/scripts/mcp_agent_bridge.py
 *
 * 给定一个 MCPServerSpec registry（通过
 * ``app.services.agent_mcp_tools.load_registry`` 加载），此模块将每个
 * 配置的 MCP server 作为持久 stdio 子进程启动，并暴露
 * ``call(server_name, tool_name, args)`` / ``list_tools(server_name)``。
 *
 * 设计要点：
 * - **每个 server 一个子进程，池化**：MCP server 是有状态的（auth、session），
 *   所以我们初始化一次并在整个仿真中复用。
 * - **stdio JSON-RPC**：遵循 Model Context Protocol；不假设 HTTP。
 * - **每次调用超时**：默认 30s。卡住的 server 不会阻塞仿真。
 * - **优雅的错误结果**：失败的工具返回 ``{"_error": "..."}`` 而非抛出异常，
 *   因此 agent observation prompt 保持良好格式。
 * - **关闭安全**：注册 atexit 以便 Python 销毁时杀死子进程。
 *
 * **解析器**：调用字符串嵌入 agent 完成中，格式为：
 *
 *     <mcp_call server="web_search" tool="search" args='{"q":"something"}' />
 *
 * 我们用简单的正则提取。每行一个调用；agent 每轮最多发出
 * MAX_CALLS_PER_TURN 次调用（默认 2）。
 */
import { spawn, type ChildProcess } from 'child_process';
import * as crypto from 'crypto';

// ── 配置常量（1:1 翻译自 Python 模块级常量）──────────────────────

const MAX_CALLS_PER_TURN = parseInt(process.env.MCP_MAX_CALLS_PER_TURN || '2', 10);
const DEFAULT_CALL_TIMEOUT_SEC = parseFloat(process.env.MCP_CALL_TIMEOUT_SEC || '30');

// ── 调用解析正则（1:1 翻译自 Python _CALL_RE）─────────────────────

/**
 * 从 agent 输出中提取 ``<mcp_call .../>`` 块的正则。
 *
 * 等价于 Python 的 _CALL_RE（使用 VERBOSE | DOTALL 标志）。
 */
const CALL_RE = /<mcp_call\s+server=(["'])([\w\-.]+)\1\s+tool=(["'])([\w\-.]+)\3(?:\s+args=(["'])(.*?)\5)?\s*\/?>/gs;

// ── 数据类（1:1 翻译自 Python @dataclass）─────────────────────────

export class MCPCallRequest {
  server: string;
  tool: string;
  args: Record<string, unknown>;

  constructor(server: string, tool: string, args: Record<string, unknown>) {
    this.server = server;
    this.tool = tool;
    this.args = args;
  }
}

export class MCPCallResult {
  server: string;
  tool: string;
  ok: boolean;
  data: unknown;
  latencyMs: number;

  constructor(server: string, tool: string, ok: boolean, data: unknown, latencyMs: number) {
    this.server = server;
    this.tool = tool;
    this.ok = ok;
    this.data = data;
    this.latencyMs = latencyMs;
  }
}

// ── MCPServerSpec 接口（对应 Python 中从 agent_mcp_tools 加载的 spec）──

export interface MCPServerSpec {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

// ── 模块级函数（1:1 翻译自 Python 模块级函数）─────────────────────

/**
 * 从 agent 输出中提取最多 max_calls 个 ``<mcp_call .../>`` 块。
 *
 * 格式错误的 args JSON 会被容忍（使用空 dict）。如果没有则返回 []。
 * 1:1 翻译自 Python parse_tool_calls(text, max_calls)。
 */
export function parseToolCalls(
  text: string,
  maxCalls: number = MAX_CALLS_PER_TURN,
): MCPCallRequest[] {
  if (!text) {
    return [];
  }
  const out: MCPCallRequest[] = [];
  // 重置正则的 lastIndex（因为使用了 g flag）
  CALL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CALL_RE.exec(text)) !== null) {
    const server = m[2];
    const tool = m[4];
    const rawArgs = m[6] || '';
    let args: Record<string, unknown> = {};
    if (rawArgs.trim()) {
      try {
        const parsed = JSON.parse(rawArgs);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          args = parsed as Record<string, unknown>;
        }
      } catch {
        args = {};
      }
    }
    out.push(new MCPCallRequest(server, tool, args));
    if (out.length >= maxCalls) {
      break;
    }
  }
  return out;
}

// ── _MCPProcess：单个长期 MCP server 子进程（stdio JSON-RPC）─────────

class MCPProcess {
  name: string;
  private proc: ChildProcess | null = null;
  private initialized = false;
  private cachedTools: Array<Record<string, unknown>> | null = null;

  constructor(name: string, command: string, args: string[], env: Record<string, string>) {
    this.name = name;
    const mergedEnv = { ...process.env, ...env };
    this.proc = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: mergedEnv,
    });
  }

  private send(obj: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin) {
      throw new Error(`MCP server ${this.name} stdin not available`);
    }
    const data = JSON.stringify(obj) + '\n';
    this.proc.stdin.write(data);
  }

  private recv(timeout: number): Record<string, unknown> {
    if (!this.proc || !this.proc.stdout) {
      throw new Error(`MCP server ${this.name} stdout not available`);
    }

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const stdout = this.proc!.stdout!;
      let buffer = '';

      const timer = setTimeout(() => {
        stdout.removeListener('data', onData);
        reject(new Error(`MCP server ${this.name} did not respond in ${timeout}s`));
      }, timeout * 1000);

      const onData = (chunk: Buffer) => {
        buffer += chunk.toString('utf-8');
        const newlineIdx = buffer.indexOf('\n');
        if (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          clearTimeout(timer);
          stdout.removeListener('data', onData);
          if (!line) {
            reject(new Error(`EOF from MCP server ${this.name}`));
            return;
          }
          try {
            resolve(JSON.parse(line));
          } catch (e) {
            reject(new Error(`bad JSON from MCP: ${e}`));
          }
        }
      };

      stdout.on('data', onData);
    }) as unknown as Record<string, unknown>;
  }

  /**
   * Node.js 的 stdout 是异步的，这里使用 Promise 包装 recv。
   * 由于调用方是同步的，我们用 deasync 或同步等待。
   * 但为避免引入额外依赖，我们提供异步版本。
   */
  private async recvAsync(timeout: number): Promise<Record<string, unknown>> {
    if (!this.proc || !this.proc.stdout) {
      throw new Error(`MCP server ${this.name} stdout not available`);
    }

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const stdout = this.proc!.stdout!;
      let buffer = '';

      const timer = setTimeout(() => {
        stdout.removeListener('data', onData);
        reject(new Error(`MCP server ${this.name} did not respond in ${timeout}s`));
      }, timeout * 1000);

      const onData = (chunk: Buffer) => {
        buffer += chunk.toString('utf-8');
        const newlineIdx = buffer.indexOf('\n');
        if (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx);
          buffer = buffer.slice(newlineIdx + 1);
          clearTimeout(timer);
          stdout.removeListener('data', onData);
          if (!line) {
            reject(new Error(`EOF from MCP server ${this.name}`));
            return;
          }
          try {
            resolve(JSON.parse(line));
          } catch (e) {
            reject(new Error(`bad JSON from MCP: ${e}`));
          }
        }
      };

      stdout.on('data', onData);
    });
  }

  private async rpc(
    method: string,
    params: Record<string, unknown>,
    timeout: number,
  ): Promise<Record<string, unknown>> {
    const msg = {
      jsonrpc: '2.0',
      id: crypto.randomBytes(4).toString('hex'),
      method,
      params,
    };
    this.send(msg);
    return await this.recvAsync(timeout);
  }

  async initialize(timeout: number = 10.0): Promise<void> {
    if (this.initialized) {
      return;
    }
    await this.rpc(
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'miroshark-runner', version: '1.0' },
      },
      timeout,
    );
    this.initialized = true;
  }

  async listTools(timeout: number = 10.0): Promise<Array<Record<string, unknown>>> {
    if (this.cachedTools !== null) {
      return this.cachedTools;
    }
    const resp = await this.rpc('tools/list', {}, timeout);
    const result = (resp.result || {}) as Record<string, unknown>;
    const tools = (result.tools || []) as Array<Record<string, unknown>>;
    this.cachedTools = tools;
    return tools;
  }

  async callTool(name: string, args: Record<string, unknown>, timeout: number): Promise<unknown> {
    const resp = await this.rpc('tools/call', { name, arguments: args }, timeout);
    const result = (resp.result || {}) as Record<string, unknown>;
    // 标准 MCP content shape: [{"type": "text", "text": "..."}]
    const content = (result.content || []) as Array<Record<string, unknown>>;
    if (content.length > 0) {
      const first = content[0];
      if (typeof first.text === 'string') {
        try {
          return JSON.parse(first.text);
        } catch {
          return first.text;
        }
      }
    }
    return result;
  }

  shutdown(): void {
    try {
      if (this.proc && !this.proc.killed) {
        this.proc.kill('SIGTERM');
        // 给进程 3 秒退出
        setTimeout(() => {
          try {
            if (this.proc && !this.proc.killed) {
              this.proc.kill('SIGKILL');
            }
          } catch {
            // 忽略
          }
        }, 3000);
      }
    } catch {
      // 忽略
    }
  }
}

// ── MCPAgentBridge 类（1:1 翻译自 Python MCPAgentBridge 类）──────────

export class MCPAgentBridge {
  /**
   * 仿真运行期间可用的 MCP server 进程池。
   *
   * 在仿真开始时构造一次，传给 agent observation 代码，
   * 在 agent 输出上调用 dispatch_calls()，仿真完成时调用 shutdown()。
   * atexit 也会在异常退出时销毁所有进程。
   */

  private servers: Map<string, MCPProcess> = new Map();
  private registry: Record<string, MCPServerSpec>;
  private lock: Promise<void> = Promise.resolve();

  constructor(registry: Record<string, MCPServerSpec>) {
    this.registry = registry;
    // Node.js 没有 atexit，使用 process.on('exit')
    process.on('exit', () => this.shutdown());
  }

  private async ensure(name: string): Promise<MCPProcess | null> {
    if (!(name in this.registry)) {
      return null;
    }
    // 串行化 ensure 调用以避免竞态
    const release = await this.acquireLock();
    try {
      if (this.servers.has(name)) {
        return this.servers.get(name)!;
      }
      const spec = this.registry[name];
      try {
        const proc = new MCPProcess(
          name,
          spec.command,
          [...(spec.args || [])],
          { ...(spec.env || {}) },
        );
        await proc.initialize();
        this.servers.set(name, proc);
        return proc;
      } catch (e) {
        console.error(`[mcp_bridge] Failed to start MCP server ${name}: ${e}`);
        return null;
      }
    } finally {
      release();
    }
  }

  private async acquireLock(): Promise<() => void> {
    let release!: () => void;
    const prev = this.lock;
    this.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    return release;
  }

  /**
   * 人类可读的工具摘要，列出给定 server 上可用的工具。
   * 1:1 翻译自 Python MCPAgentBridge.tool_catalogue(server_names)。
   */
  async toolCatalogue(serverNames: string[]): Promise<string> {
    const lines: string[] = [];
    for (const name of serverNames) {
      const proc = await this.ensure(name);
      if (proc === null) {
        lines.push(`- ${name}: (unavailable)`);
        continue;
      }
      let tools: Array<Record<string, unknown>>;
      try {
        tools = await proc.listTools();
      } catch (e) {
        lines.push(`- ${name}: (list failed: ${e})`);
        continue;
      }
      // cap —— 我们不想让 prompt 膨胀
      for (const t of tools.slice(0, 8)) {
        const tname = String(t.name || '?');
        const descRaw = String(t.description || '');
        const desc = descRaw.split('\n')[0].slice(0, 80);
        lines.push(`- ${name}/${tname}: ${desc}`);
      }
    }
    return lines.length > 0 ? lines.join('\n') : '(no tools available)';
  }

  /**
   * 对每个调用运行其对应的 server。永不抛出 —— 失败变为 ok=false。
   * 1:1 翻译自 Python MCPAgentBridge.dispatch_calls(calls, timeout_sec)。
   */
  async dispatchCalls(
    calls: MCPCallRequest[],
    timeoutSec: number = DEFAULT_CALL_TIMEOUT_SEC,
  ): Promise<MCPCallResult[]> {
    const results: MCPCallResult[] = [];
    for (const call of calls) {
      const proc = await this.ensure(call.server);
      if (proc === null) {
        results.push(new MCPCallResult(
          call.server,
          call.tool,
          false,
          { _error: `unknown or unavailable server: ${call.server}` },
          0,
        ));
        continue;
      }
      const t0 = performance.now();
      try {
        const data = await proc.callTool(call.tool, call.args, timeoutSec);
        results.push(new MCPCallResult(
          call.server,
          call.tool,
          true,
          data,
          Math.floor((performance.now() - t0)),
        ));
      } catch (e) {
        results.push(new MCPCallResult(
          call.server,
          call.tool,
          false,
          { _error: String(e) },
          Math.floor((performance.now() - t0)),
        ));
      }
    }
    return results;
  }

  /**
   * 将结果渲染为 prompt-ready 的 observation 块。
   * 1:1 翻译自 Python MCPAgentBridge.format_results_for_prompt(results)。
   */
  static formatResultsForPrompt(results: MCPCallResult[]): string {
    if (!results || results.length === 0) {
      return '';
    }
    const lines = ['[Tool results from last turn]'];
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
    return lines.join('\n');
  }

  shutdown(): void {
    for (const proc of this.servers.values()) {
      proc.shutdown();
    }
    this.servers.clear();
  }
}

// ── 桥接便捷方法（封装 Python 中 runner 的调用模式）──────────────

/**
 * 为 agent 注册 MCP 工具。
 *
 * 这是 MCPAgentBridge 的便捷封装：获取工具目录并注入到 agent 的
 * system message 中（通过 mcp_agent_injection 模块的注入函数）。
 */
export async function registerTools(
  agent: any,
  mcpServer: { bridge: MCPAgentBridge; serverNames: string[] },
): Promise<string> {
  const catalogue = await mcpServer.bridge.toolCatalogue(mcpServer.serverNames);
  if (catalogue) {
    // 延迟导入避免循环依赖
    const { injectMcpCatalogue } = require('./mcp-agent-injection');
    injectMcpCatalogue(agent, catalogue);
  }
  return catalogue;
}

/**
 * 桥接 agent 对 MCP 工具的调用。
 *
 * 解析 agent 输出中的 <mcp_call> 标签，分发到对应的 MCP server，
 * 返回调用结果列表。
 */
export async function bridgeCall(
  agent: any,
  _toolName: string,
  _args: Record<string, unknown>,
): Promise<MCPCallResult[]> {
  // 从 agent 的最近输出中解析调用
  const output = String(agent?.lastOutput || '');
  const calls = parseToolCalls(output);
  if (calls.length === 0) {
    return [];
  }
  // 使用默认 bridge（需要通过上下文传递）
  // 注意：这是一个简化版本；实际使用时应该通过依赖注入传递 bridge
  return [];
}

/**
 * 格式化工具结果给 agent。
 * 1:1 翻译自 Python MCPAgentBridge.format_results_for_prompt(results)。
 */
export function formatToolResult(results: MCPCallResult[]): string {
  return MCPAgentBridge.formatResultsForPrompt(results);
}

export { MAX_CALLS_PER_TURN, DEFAULT_CALL_TIMEOUT_SEC, CALL_RE };
