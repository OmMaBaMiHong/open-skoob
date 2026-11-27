import { z } from "zod";

// C1 (v2.0.0 breaking): `maxTokens` 字段已被 providers bank 接管；zod 用 strip mode 静默丢弃老配置里的 `maxTokens`。
const LLMServiceEntrySchema = z.object({
  service: z.string().min(1),
  name: z.string().min(1).optional(),
  baseUrl: z.string().url().optional(),
  temperature: z.number().min(0).max(2).optional(),
  apiFormat: z.enum(["chat", "responses"]).optional(),
  stream: z.boolean().optional(),
  /**
   * 该服务显式声明的可用模型 id 列表（静态兜底）。
   *
   * 网关型服务（custom / newapi 等）的模型菜单默认靠上游 `/models` 探测；探测
   * 被鉴权、限流或网络阻断时就只剩 `defaultModel` 一个可选项。配上这个数组后，
   * 即使探测失败，模型菜单仍能列出该服务真实可用的多个模型。
   *
   * 不替代探测：探测成功时两者取并集，探测结果优先（带 contextWindow 等元数据）。
   * 注意这是**按服务**的配置，不会写进通用 provider bank，因此不会污染其他服务。
   */
  models: z.array(z.string().min(1)).optional(),
});

const LLMCoverConfigSchema = z.object({
  service: z.enum(["kkaiapi", "openai", "google"]),
  model: z.string().min(1),
}).optional();

// C1 (v2.0.0 breaking): 删除 maxTokens / maxTokensCap 字段。
// 每个模型的真实 maxOutput 来自 providers/<name>.ts 的 SkoobModel.maxOutput；
// 老配置里写的 maxTokens / maxTokensCap 会被 zod strip 静默丢弃（不报错）。
export const LLMConfigSchema = z.object({
  provider: z.enum(["anthropic", "openai", "custom"]),
  service: z.string().default("custom"),
  configSource: z.enum(["env", "studio"]).default("env"),
  baseUrl: z.string().url(),
  apiKey: z.string().default(""),
  model: z.string().min(1),
  proxyUrl: z.string().url().optional(),
  temperature: z.number().min(0).max(2).default(0.7),
  thinkingBudget: z.number().int().min(0).default(0),
  extra: z.record(z.unknown()).optional(),
  headers: z.record(z.string()).optional(),
  idempotencyHeader: z.string().regex(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u).optional(),
  apiFormat: z.enum(["chat", "responses"]).default("chat"),
  stream: z.boolean().default(true),
  services: z.array(LLMServiceEntrySchema).optional(),
  defaultModel: z.string().min(1).optional(),
  cover: LLMCoverConfigSchema,
});

export type LLMConfig = z.infer<typeof LLMConfigSchema>;

export const NotifyChannelSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("telegram"),
    botToken: z.string().min(1),
    chatId: z.string().min(1),
    format: z.enum(["markdown", "text"]).default("markdown"),
  }),
  z.object({
    type: z.literal("wechat-work"),
    webhookUrl: z.string().url(),
    format: z.enum(["markdown", "text"]).default("markdown"),
  }),
  z.object({
    type: z.literal("feishu"),
    webhookUrl: z.string().url(),
    format: z.enum(["markdown", "text"]).default("markdown"),
  }),
  z.object({
    type: z.literal("webhook"),
    url: z.string().url(),
    secret: z.string().optional(),
    events: z.array(z.string()).default([]),
    format: z.enum(["markdown", "text"]).default("markdown"),
  }),
]);

export type NotifyChannel = z.infer<typeof NotifyChannelSchema>;

export const DetectionConfigSchema = z.object({
  provider: z.enum(["gptzero", "originality", "custom"]).default("custom"),
  apiUrl: z.string().url(),
  apiKeyEnv: z.string().min(1),
  threshold: z.number().min(0).max(1).default(0.5),
  enabled: z.boolean().default(false),
  autoRewrite: z.boolean().default(false),
  maxRetries: z.number().int().min(1).max(10).default(3),
});

export type DetectionConfig = z.infer<typeof DetectionConfigSchema>;

export const QualityGatesSchema = z.object({
  maxAuditRetries: z.number().int().min(0).max(10).default(2),
  pauseAfterConsecutiveFailures: z.number().int().min(1).default(3),
  retryTemperatureStep: z.number().min(0).max(0.5).default(0.1),
});

export type QualityGates = z.infer<typeof QualityGatesSchema>;

export const FoundationConfigSchema = z.object({
  reviewRetries: z.number().int().min(0).max(10).default(2),
});

export type FoundationConfig = z.infer<typeof FoundationConfigSchema>;

export const WritingConfigSchema = z.object({
  reviewRetries: z.number().int().min(0).max(10).default(1),
  reviewMode: z.enum(["auto", "manual"]).default("auto"),
  revisionGate: z.enum(["strict", "lenient", "always"]).default("strict"),
});

export type WritingConfig = z.infer<typeof WritingConfigSchema>;

export const AgentLLMOverrideSchema = z.object({
  model: z.string().min(1),
  /**
   * 指向「大模型服务配置」里的另一家服务商（key 与 user_credential 一致：`deepseek` /
   * `custom:openrouter`）。给了它，baseUrl / apiKey 就从那条服务配置取，不用手写。
   */
  service: z.string().min(1).optional(),
  provider: z.enum(["anthropic", "openai", "custom"]).optional(),
  baseUrl: z.string().url().optional(),
  apiKeyEnv: z.string().optional(),
  stream: z.boolean().optional(),
});

export type AgentLLMOverride = z.infer<typeof AgentLLMOverrideSchema>;

const ModelOverrideValueSchema = z.union([z.string(), AgentLLMOverrideSchema]);

export const ResearchSearchConfigSchema = z.object({
  enabled: z.boolean().default(false),
  provider: z.enum(["tavily", "custom"]).default("tavily"),
  baseUrl: z.string().url().optional(),
  apiKey: z.string().optional(),
  apiKeyEnv: z.string().optional(),
}).default({
  enabled: false,
  provider: "tavily",
});

export type ResearchSearchConfig = z.infer<typeof ResearchSearchConfigSchema>;

// ── Neo4j 本地图数据库(天衍引擎建图/天王 RAG 依赖) ──────────────
// 配置随项目 skoob.json 提交,启动即完好;环境变量(按优先级)可覆盖。
export const Neo4jConfigSchema = z.object({
  uri: z.string().min(1).default("bolt://127.0.0.1:7687"),
  user: z.string().min(1).default("neo4j"),
  /** 本地开发库密码。 */
  password: z.string().default(""),
});

export type Neo4jConfig = z.infer<typeof Neo4jConfigSchema>;

const TianmoRankingSourceCandidateSchema = z.object({
  id: z.string().min(1),
  type: z.literal("ranking"),
  tier: z.enum(["official-api", "static-html"]),
  platform: z.enum(["fanqie", "qidian"]),
  sourceUrl: z.string().url(),
}).strict();

const TianmoRssSourceCandidateSchema = z.object({
  id: z.string().min(1),
  type: z.literal("rss"),
  tier: z.enum(["official-feed", "rsshub"]),
  url: z.string().url(),
}).strict();

const TianmoCrawleeSourceCandidateSchema = z.object({
  id: z.string().min(1),
  type: z.literal("crawlee"),
  tier: z.literal("crawlee"),
  url: z.string().url(),
  allowedHosts: z.array(z.string().min(1)).min(1),
  minRequestIntervalMs: z.number().int().nonnegative(),
  titleSelector: z.string().min(1).optional(),
  summarySelector: z.string().min(1).optional(),
  linkSelector: z.string().min(1).optional(),
}).strict();

const TianmoHotboardSourceCandidateSchema = z.object({
  id: z.string().min(1),
  type: z.literal("hotboard"),
  tier: z.literal("hotboard"),
  /** 热榜平台注册表里的 board id(如 weibo/zhihu,见 @skoob/tianmo hotboard registry)。 */
  board: z.string().min(1),
}).strict();

export const TianmoSourceCandidateSchema = z.discriminatedUnion("type", [
  TianmoRankingSourceCandidateSchema,
  TianmoRssSourceCandidateSchema,
  TianmoCrawleeSourceCandidateSchema,
  TianmoHotboardSourceCandidateSchema,
]).superRefine((candidate, context) => {
  if (candidate.type !== "crawlee") return;
  const host = new URL(candidate.url).hostname.toLowerCase();
  if (!candidate.allowedHosts.some((allowed) => allowed.toLowerCase() === host)) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["allowedHosts"], message: "Crawlee URL host must be present in allowedHosts allowlist." });
  }
});
export type TianmoSourceCandidateConfig = z.infer<typeof TianmoSourceCandidateSchema>;

export const TianmoSourceConfigSchema = z.object({
  id: z.string().min(1),
  candidates: z.array(TianmoSourceCandidateSchema).min(1),
}).strict().superRefine((source, context) => {
  addDuplicateIssues(source.candidates.map((candidate) => candidate.id), "candidate", context, ["candidates"]);
});
export type TianmoSourceConfig = z.infer<typeof TianmoSourceConfigSchema>;

export const TianmoScheduleConfigSchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean().default(false),
  timezone: z.string().min(1),
  cron: z.string().min(1),
  sourceIds: z.array(z.string().min(1)).min(1),
  maxItemsPerRun: z.number().int().positive().default(10),
  maxSeedsPerRun: z.number().int().positive().default(3),
  genre: z.string().min(1),
  constraints: z.array(z.string().min(1)).default([]),
  protectedTerms: z.array(z.string().min(1)).default([]),
  maxTokens: z.number().int().positive().default(10_000),
  maxDurationMs: z.number().int().positive().default(120_000),
  catchUpPolicy: z.enum(["latest", "all", "none"]).default("latest"),
  overlapPolicy: z.enum(["skip", "allow"]).default("skip"),
  maxAttempts: z.number().int().positive().default(3),
  retryBackoffMs: z.number().int().nonnegative().default(60_000),
  freshnessDeadlineMs: z.number().int().positive().default(172_800_000),
}).strict();
export type TianmoScheduleConfig = z.infer<typeof TianmoScheduleConfigSchema>;

export const TianmoConfigSchema = z.object({
  enabled: z.boolean().default(false),
  sources: z.array(TianmoSourceConfigSchema).default([]),
  schedules: z.array(TianmoScheduleConfigSchema).default([]),
  worker: z.object({
    pollIntervalMs: z.number().int().positive().default(30_000),
    leaseMs: z.number().int().positive().default(120_000),
  }).strict().default({
    pollIntervalMs: 30_000,
    leaseMs: 120_000,
  }),
}).strict().superRefine((config, context) => {
  addDuplicateIssues(config.sources.map((source) => source.id), "source", context, ["sources"]);
  addDuplicateIssues(config.schedules.map((schedule) => schedule.id), "schedule", context, ["schedules"]);
  const sourceIds = new Set(config.sources.map((source) => source.id));
  for (const [scheduleIndex, schedule] of config.schedules.entries()) {
    for (const [sourceIndex, sourceId] of schedule.sourceIds.entries()) {
      // 保留字 hotboard:热榜订阅源(平台清单/启停在 Postgres 的 hotboard_board_subscription,由 UI 管理),
      // JSON 不存平台清单,因此允许 schedule 引用它而不在 sources 里声明。
      if (sourceIds.has(sourceId) || sourceId === "hotboard") continue;
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["schedules", scheduleIndex, "sourceIds", sourceIndex],
        message: `Schedule ${schedule.id} references unknown source ${sourceId}.`,
      });
    }
  }
  if (config.enabled && config.sources.length === 0) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["sources"], message: "Enabled Tianmo requires at least one source." });
  }
});
export type TianmoConfig = z.infer<typeof TianmoConfigSchema>;

export const ProjectConfigSchema = z.object({
  name: z.string().min(1),
  version: z.literal("0.1.0"),
  language: z.enum(["zh", "en"]).default("zh"),
  llm: LLMConfigSchema,
  notify: z.array(NotifyChannelSchema).default([]),
  detection: DetectionConfigSchema.optional(),
  foundation: FoundationConfigSchema.default({
    reviewRetries: 2,
  }),
  writing: WritingConfigSchema.default({
    reviewRetries: 1,
  }),
  researchSearch: ResearchSearchConfigSchema,
  neo4j: Neo4jConfigSchema.default({
    uri: "bolt://127.0.0.1:7687",
    user: "neo4j",
    password: "",
  }),
  tianmo: TianmoConfigSchema.default({
    enabled: false,
    sources: [],
    schedules: [],
    worker: { pollIntervalMs: 30_000, leaseMs: 120_000 },
  }),
  modelOverrides: z.record(z.string(), ModelOverrideValueSchema).optional(),
  /** 官网账号对接(用户/会员/签到/积分——数据在官网 server)。 */
  account: z.object({
    /** 官网(sub2api)中转站地址——登录/注册/授权/会员状态查询走这里。 */
    sub2apiUrl: z.string().default("http://127.0.0.1:8382"),
    /** OAuth 授权登录的 client 标识(官网侧登记,默认 skoob)。 */
    oauthClientId: z.string().default("skoob"),
    /** OAuth client 密钥(与官网 oauth_server_clients 配置一致)。 */
    oauthClientSecret: z.string().default(""),
  }).default({ sub2apiUrl: "http://127.0.0.1:8382", oauthClientId: "skoob", oauthClientSecret: "" }),
  daemon: z.object({
    schedule: z.object({
      radarCron: z.string().default("0 */6 * * *"),
      writeCron: z.string().default("*/15 * * * *"),
    }),
    maxConcurrentBooks: z.number().int().min(1).default(3),
    chaptersPerCycle: z.number().int().min(1).max(20).default(1),
    retryDelayMs: z.number().int().min(0).default(30_000),
    cooldownAfterChapterMs: z.number().int().min(0).default(10_000),
    maxChaptersPerDay: z.number().int().min(1).default(50),
    qualityGates: QualityGatesSchema.default({
      maxAuditRetries: 2,
      pauseAfterConsecutiveFailures: 3,
      retryTemperatureStep: 0.1,
    }),
  }).default({
    schedule: {
      radarCron: "0 */6 * * *",
      writeCron: "*/15 * * * *",
    },
    maxConcurrentBooks: 3,
    chaptersPerCycle: 1,
    retryDelayMs: 30_000,
    cooldownAfterChapterMs: 10_000,
    maxChaptersPerDay: 50,
    qualityGates: {
      maxAuditRetries: 2,
      pauseAfterConsecutiveFailures: 3,
      retryTemperatureStep: 0.1,
    },
  }),
});

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

function addDuplicateIssues(
  values: ReadonlyArray<string>,
  kind: string,
  context: z.RefinementCtx,
  path: ReadonlyArray<string>,
): void {
  const seen = new Set<string>();
  for (const [index, value] of values.entries()) {
    if (seen.has(value)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [...path, index], message: `Duplicate Tianmo ${kind} id ${value}.` });
    }
    seen.add(value);
  }
}
