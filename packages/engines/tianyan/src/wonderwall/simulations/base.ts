// =========== Copyright 2023 @ CAMEL-AI.org. All Rights Reserved. ===========
// 1:1 翻译自 Python wonderwall/simulations/base.py
// 仿真框架的基类：BasePlatform / BaseAction / BaseEnvironment / BasePromptBuilder
// 核心引擎（WonderwallEnv, Channel, AgentGraph）保持通用，仿真特定逻辑委托给这些类。
import Database from "better-sqlite3";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "node:url";
import { engineTool } from "../engine-tool.js";
import { z } from "zod";
import { Clock } from "../clock/clock.js";
import { Channel } from "../platform/channel.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// 辅助函数：snake_case → camelCase 转换（用于消息循环中的动作分派）
// ---------------------------------------------------------------------------
function toCamelCase(s: string): string {
  return s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
}

// ---------------------------------------------------------------------------
// 数据库辅助函数
// ---------------------------------------------------------------------------

/**
 * 创建 SQLite 数据库并执行给定的 schema SQL 文件。
 * 1:1 翻译自 Python create_db_from_schemas。
 */
export function createDbFromSchemas(
  dbPath: string,
  schemaFiles: string[],
  schemaDir: string,
): Database.Database {
  const db = new Database(dbPath);
  for (const schemaFile of schemaFiles) {
    const filePath = path.join(schemaDir, schemaFile);
    if (!fs.existsSync(filePath)) {
      throw new Error(
        `Schema file not found: ${filePath}. Available in ${schemaDir}: ${fs.readdirSync(schemaDir)}`,
      );
    }
    const sqlScript = fs.readFileSync(filePath, "utf-8");
    db.exec(sqlScript);
  }
  return db;
}

// ---------------------------------------------------------------------------
// BasePlatform — 服务端动作分派与数据库生命周期管理
// ---------------------------------------------------------------------------

/**
 * 抽象平台基类，运行消息循环并分派动作。
 *
 * 子类声明 requiredSchemas 并实现动作处理方法。消息循环使用
 * toCamelCase(action_name) 来分派，所以任何 async myAction(agentId, message)
 * 方法都会自动成为可调用的动作。
 *
 * 1:1 翻译自 Python BasePlatform。
 */
export abstract class BasePlatform {
  /** 子类在此声明其 SQL schema 文件名 */
  requiredSchemas: string[] = [];
  /** 每个仿真都会获得的核心 schema（用户注册、trace 记录） */
  coreSchemas: string[] = ["user.sql", "trace.sql"];
  /** 核心共享 schema 所在目录路径 */
  protected coreSchemaDir: string = path.join(
    __dirname,
    "..",
    "social_platform",
    "schema",
  );
  dbPath: string;
  db: Database.Database;
  dbCursor: Database.Database;
  channel: Channel;
  sandboxClock: Clock;
  startTime: Date;

  constructor(
    dbPath: string,
    channel?: Channel | null,
    sandboxClock?: Clock | null,
    startTime?: Date | null,
  ) {
    this.dbPath = dbPath;
    if (sandboxClock === null || sandboxClock === undefined) {
      sandboxClock = new Clock(60);
    }
    if (startTime === null || startTime === undefined) {
      startTime = new Date();
    }
    this.startTime = startTime;
    this.sandboxClock = sandboxClock;
    // 先用核心 schema 创建数据库，再加载仿真特定的 schema
    const { db, dbCursor } = this.initDb();
    this.db = db;
    this.dbCursor = dbCursor;
    this.db.pragma("synchronous = OFF");
    this.channel = channel ?? new Channel();
  }

  /**
   * 此仿真的 schema/ 文件夹路径。
   * 子类应覆盖此属性以指向自己的 schema 目录。
   * 默认返回当前文件同级的 schema/ 目录。
   */
  get schemaDir(): string {
    return path.join(__dirname, "schema");
  }

  /** 创建数据库并加载核心 + 仿真特定的 schema */
  protected initDb(): { db: Database.Database; dbCursor: Database.Database } {
    const db = new Database(this.dbPath);
    // 从共享位置加载核心 schema
    for (const schemaFile of this.coreSchemas) {
      const filePath = path.join(this.coreSchemaDir, schemaFile);
      if (fs.existsSync(filePath)) {
        const sqlScript = fs.readFileSync(filePath, "utf-8");
        db.exec(sqlScript);
      }
    }
    // 加载仿真特定的 schema
    const simSchemaDir = this.schemaDir;
    for (const schemaFile of this.requiredSchemas) {
      const filePath = path.join(simSchemaDir, schemaFile);
      if (!fs.existsSync(filePath)) {
        throw new Error(`Schema file not found: ${filePath}`);
      }
      const sqlScript = fs.readFileSync(filePath, "utf-8");
      db.exec(sqlScript);
    }
    return { db, dbCursor: db };
  }

  // ------------------------------------------------------------------
  // 消息循环 — 通用，适用于任何仿真
  // ------------------------------------------------------------------

  /**
   * 主消息循环。通过 toCamelCase 转换后分派动作。
   * 1:1 翻译自 Python running()。
   */
  async running(): Promise<void> {
    while (true) {
      const received = await this.channel.receiveFrom();
      const messageId = received.messageId;
      const [agentId, message, action] = received.actionInfo as unknown[];
      // 同时支持 ActionType 枚举和普通字符串
      const actionName = action as string;
      if (actionName === "exit") {
        if (this.dbPath === ":memory:") {
          const dst = new Database("mock.db");
          this.db.backup(dst as unknown as string);
          dst.close();
        }
        this.db.close();
        break;
      }
      // 将 snake_case 动作名转为 camelCase 查找方法
      const camelName = toCamelCase(actionName);
      const method = this[camelName as keyof this];
      if (method) {
        const result = await (method as (...args: unknown[]) => Promise<unknown>).call(
          this,
          agentId,
          message,
        );
        // actionInfo 保持 3 元素 [agentId, message, result] 结构，
        // 与 Python (message_id, agent_id, result) 3 元组语义对齐，
        // 也与 social-action.spec.ts 的 mock 一致。
        // performAction 取 actionInfo[2] 即返回 result。
        await this.channel.sendTo({ messageId, actionInfo: [agentId, null, result] });
      } else {
        throw new Error(`Action ${actionName} is not supported`);
      }
    }
  }

  // ------------------------------------------------------------------
  // 所有仿真共享的核心动作
  // ------------------------------------------------------------------

  /** 执行单条 SQL 命令 */
  executeDbCommand(command: string, args: unknown[] = []): Database.RunResult {
    return this.dbCursor.prepare(command).run(...args);
  }

  /** 批量执行 SQL 命令 */
  executeManyDbCommand(command: string, argsList: unknown[][]): void {
    const stmt = this.dbCursor.prepare(command);
    const tx = this.dbCursor.transaction((rows: unknown[][]) => {
      for (const row of rows) {
        stmt.run(...row);
      }
    });
    tx(argsList);
  }

  /** 在 trace 表中记录一个动作 */
  recordTrace(userId: number, action: string, info: unknown, timestamp: string | number): void {
    const traceQuery = "INSERT INTO trace (user_id, action, info, created_at) VALUES (?, ?, ?, ?)";
    this.executeDbCommand(traceQuery, [userId, action, JSON.stringify(info), timestamp]);
  }

  /** 获取当前仿真时间 */
  getCurrentTime(): string {
    return this.sandboxClock.timeTransfer(new Date(), this.startTime).toISOString();
  }

  /** 注册一个新 agent 到平台 */
  async signUp(agentId: number, userMessage: unknown): Promise<Record<string, unknown>> {
    const [userName, name, bio] = userMessage as string[];
    const currentTime = this.getCurrentTime();
    try {
      const userInsertQuery =
        "INSERT INTO user (user_id, agent_id, user_name, name, bio, created_at, num_followings, num_followers) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
      this.executeDbCommand(userInsertQuery, [
        agentId,
        agentId,
        userName,
        name,
        bio,
        currentTime,
        0,
        0,
      ]);
      const userId = agentId;
      const actionInfo = { name, user_name: userName, bio };
      this.recordTrace(userId, "sign_up", actionInfo, currentTime);
      return { success: true, user_id: userId };
    } catch (e) {
      return { success: false, error: String(e) };
    }
  }

  /** 不执行任何动作 */
  async doNothing(agentId: number, _message?: unknown): Promise<Record<string, unknown>> {
    return { success: true };
  }

  /** 子类可覆盖以实现内容推荐 */
  async updateRecTable(): Promise<void> {
    // 默认空实现
  }
}

// ---------------------------------------------------------------------------
// BaseAction — 客户端动作接口（LLM 工具调用）
// ---------------------------------------------------------------------------

/**
 * Agent 侧动作接口。
 *
 * 每个公开的 async 方法（performAction、signUp、doNothing、getToolList 除外）
 * 都成为 LLM 可调用的工具。子类添加领域特定的方法。
 *
 * 1:1 翻译自 Python BaseAction。
 */
export abstract class BaseAction {
  /** 排除在自动发现之外的方法名 */
  protected excludedMethods: Set<string> = new Set([
    "performAction",
    "signUp",
    "doNothing",
    "getToolList",
  ]);
  agentId: number;
  channel: Channel;

  constructor(agentId: number, channel: Channel) {
    this.agentId = agentId;
    this.channel = channel;
  }

  /** 通过 channel 向平台发送动作 */
  async performAction(message: unknown, actionType: string): Promise<unknown> {
    const messageId = await this.channel.writeToReceiveQueue([
      this.agentId,
      message,
      actionType,
    ]);
    const response = await this.channel.readFromSendQueue(messageId);
    return (response.actionInfo as unknown[])[2];
  }

  /** 在平台上注册此 agent */
  async signUp(userName: string, name: string, bio: string): Promise<unknown> {
    const userMessage = [userName, name, bio];
    return await this.performAction(userMessage, "sign_up");
  }

  /**
   * 跳过本轮，不采取任何动作。当市场状态已反映你的信念、没有新信息出现、
   * 或你想保留资本等待更好机会时选择此动作。好的交易者和用户是有耐心的——
   * 不是每轮都需要行动。这应该是你最常见的选择（30-50% 的轮次）。
   */
  async doNothing(): Promise<Record<string, unknown>> {
    return (await this.performAction(null, "do_nothing")) as Record<string, unknown>;
  }

  /**
   * 自动发现所有公开 async 方法为 LLM 可调用工具。
   * 返回 Vercel AI SDK 的 tool() 定义字典。
   * 1:1 翻译自 Python get_openai_function_list()。
   */
  getToolList(): Record<string, ReturnType<typeof engineTool>> {
    const tools: Record<string, ReturnType<typeof engineTool>> = {};
    // 收集原型链上的所有属性名
    const names = new Set<string>();
    let current = Object.getPrototypeOf(this) as object | null;
    while (current && current !== Object.prototype) {
      for (const name of Object.getOwnPropertyNames(current)) {
        names.add(name);
      }
      current = Object.getPrototypeOf(current) as object | null;
    }
    for (const name of [...names].sort()) {
      if (name.startsWith("_")) continue;
      if (this.excludedMethods.has(name)) continue;
      const method = (this as unknown as Record<string, unknown>)[name];
      if (typeof method !== "function") continue;
      // 检查是否为 async 方法
      const isAsync = (method as { constructor?: { name?: string } }).constructor?.name === "AsyncFunction";
      if (!isAsync) continue;
      tools[name] = engineTool({
        description: `Execute the ${name} action`,
        parameters: z.object({}),
      });
    }
    return tools;
  }
}

// ---------------------------------------------------------------------------
// BaseEnvironment — agent 每轮观察到的内容
// ---------------------------------------------------------------------------

/**
 * 将平台状态转换为 agent LLM 的文本提示。
 * 1:1 翻译自 Python BaseEnvironment。
 */
export abstract class BaseEnvironment {
  action: BaseAction;
  /** 每轮注入的可选额外上下文（如社交媒体摘要） */
  extraObservationContext: string;

  constructor(action: BaseAction) {
    this.extraObservationContext = "";
    this.action = action;
  }

  /** 返回 agent 当前观察到的内容的文本描述 */
  abstract toTextPrompt(): Promise<string>;
}

// ---------------------------------------------------------------------------
// BasePromptBuilder — 生成 agent 的系统提示
// ---------------------------------------------------------------------------

/**
 * 生成定义 agent 人格的系统提示。
 * 1:1 翻译自 Python BasePromptBuilder。
 */
export abstract class BasePromptBuilder {
  /** 根据用户信息为 agent 构建系统提示 */
  abstract buildSystemPrompt(userInfo: unknown): string;
  /** 智能体专属画像区块（以 PROFILE_HEADING 开头），追加在所有共享内容之后。 */
  abstract buildProfileBlock(userInfo: unknown): string;
}

// ---------------------------------------------------------------------------
// SimulationConfig — 仿真类型的声明式注册
// ---------------------------------------------------------------------------

/**
 * 仿真类型的声明式定义。
 *
 * 将定义一个仿真的平台、动作、环境和提示类捆绑在一起。
 * 1:1 翻译自 Python SimulationConfig（@dataclass）。
 */
export class SimulationConfig {
  name: string;
  platformCls: new (...args: unknown[]) => BasePlatform;
  actionCls: new (agentId: number, channel: Channel) => BaseAction;
  environmentCls: new (action: BaseAction) => BaseEnvironment;
  promptBuilder: BasePromptBuilder;
  defaultActions: string[];
  platformKwargs?: Record<string, unknown>;

  constructor(config: {
    name: string;
    platformCls: new (...args: unknown[]) => BasePlatform;
    actionCls: new (agentId: number, channel: Channel) => BaseAction;
    environmentCls: new (action: BaseAction) => BaseEnvironment;
    promptBuilder: BasePromptBuilder;
    defaultActions: string[];
    platformKwargs?: Record<string, unknown>;
  }) {
    this.name = config.name;
    this.platformCls = config.platformCls;
    this.actionCls = config.actionCls;
    this.environmentCls = config.environmentCls;
    this.promptBuilder = config.promptBuilder;
    this.defaultActions = config.defaultActions;
    this.platformKwargs = config.platformKwargs;
  }
}