import { parseModelJson } from "../utils/model-json.js";
import { z } from "zod";
import type { AgentContext } from "../agents/base.js";
import { chatCompletion } from "../llm/provider.js";
import { GenreSchema, PlatformSchema } from "../models/book.js";
import { TrendSnapshotSchema, type TrendSnapshot } from "../models/trend-snapshot.js";
import { BookMarketProfileSchema, type BookMarketProfile } from "./book-market-profile.js";

const BookMarketRecommendationSchema = z.object({
  platform: PlatformSchema,
  genre: GenreSchema,
  concept: z.string().min(1),
  confidence: z.number().min(0).max(1),
  reasoning: z.string().min(1),
  benchmarkTitles: z.array(z.string().min(1)),
  evidenceItemIds: z.array(z.string().min(1)).min(1),
}).strict();
export type BookMarketRecommendation = z.infer<typeof BookMarketRecommendationSchema>;

const BookMarketRadarDraftSchema = z.object({
  marketSummary: z.string().min(1),
  marketFit: z.number().min(0).max(1),
  saturation: z.number().min(0).max(1),
  differentiation: z.array(z.string().min(1)),
  risks: z.array(z.string().min(1)),
  evidenceItemIds: z.array(z.string().min(1)).min(1),
  recommendations: z.array(BookMarketRecommendationSchema).min(1).max(5),
}).strict();
export type BookMarketRadarDraft = z.infer<typeof BookMarketRadarDraftSchema>;

export const BookMarketRadarResultSchema = BookMarketRadarDraftSchema.extend({
  bookId: z.string().min(1),
  trendSnapshotId: z.string().min(1),
  timestamp: z.string().datetime(),
}).strict();
export type BookMarketRadarResult = z.infer<typeof BookMarketRadarResultSchema>;

export interface BookMarketRadarAgent {
  analyze(input: {
    readonly profile: BookMarketProfile;
    readonly snapshot: TrendSnapshot;
    readonly signal: AbortSignal;
  }): Promise<BookMarketRadarDraft>;
}

export type BookMarketRadarLLMAgentContext = Omit<AgentContext, "signal">;

export class BookMarketRadarLLMAgent implements BookMarketRadarAgent {
  private readonly context: BookMarketRadarLLMAgentContext;

  constructor(context: BookMarketRadarLLMAgentContext) {
    this.context = context;
  }

  async analyze(input: Parameters<BookMarketRadarAgent["analyze"]>[0]): Promise<BookMarketRadarDraft> {
    const response = await chatCompletion(this.context.client, this.context.model, [
      {
        role: "system",
        content: [
          "你是当前小说作品的市场雷达。只能比较给出的作品画像和天魔 TrendSnapshot，不得联网，不得引用快照外作品。",
          "输出匹配度、同类拥挤度、差异化、风险和针对本书的行动建议。每项判断必须引用真实 item id；benchmarkTitles 只能使用快照 item title。",
          "只返回严格 JSON，不增加字段。",
          '{"marketSummary":"...","marketFit":0.0,"saturation":0.0,"differentiation":[],"risks":[],"evidenceItemIds":["..."],"recommendations":[{"platform":"other","genre":"...","concept":"...","confidence":0.0,"reasoning":"...","benchmarkTitles":["..."],"evidenceItemIds":["..."]}]}',
        ].join("\n"),
      },
      { role: "user", content: JSON.stringify({ profile: input.profile, snapshot: input.snapshot }) },
    ], { temperature: 0.2, signal: input.signal });
    return parseRadarDraft(response.content);
  }
}

export class BookMarketRadarAnalyzer {
  private readonly agent: BookMarketRadarAgent;
  private readonly now: () => Date;

  constructor(agent: BookMarketRadarAgent, options: { readonly now?: () => Date } = {}) {
    this.agent = agent;
    this.now = options.now ?? (() => new Date());
  }

  async analyze(profileInput: BookMarketProfile, snapshotInput: TrendSnapshot, signal: AbortSignal): Promise<BookMarketRadarResult> {
    const profile = BookMarketProfileSchema.parse(profileInput);
    const snapshot = TrendSnapshotSchema.parse(snapshotInput);
    signal.throwIfAborted();
    const draft = BookMarketRadarDraftSchema.parse(await this.agent.analyze({ profile, snapshot, signal }));
    const itemIds = new Set(snapshot.items.map((item) => item.id));
    const titles = new Set(snapshot.items.map((item) => item.title));
    const citedIds = [...draft.evidenceItemIds, ...draft.recommendations.flatMap((item) => item.evidenceItemIds)];
    const unknownId = citedIds.find((id) => !itemIds.has(id));
    if (unknownId) throw new Error(`Market radar cited snapshot evidence item ${unknownId} that does not exist.`);
    const unknownTitle = draft.recommendations.flatMap((item) => item.benchmarkTitles).find((title) => !titles.has(title));
    if (unknownTitle) throw new Error(`Market radar cited benchmark title ${unknownTitle} that does not exist in the snapshot.`);
    return BookMarketRadarResultSchema.parse({
      ...draft,
      bookId: profile.bookId,
      trendSnapshotId: snapshot.id,
      timestamp: this.now().toISOString(),
    });
  }
}

function parseRadarDraft(content: string): BookMarketRadarDraft {
  let parsed: unknown;
  try {
    parsed = parseModelJson(content);
  } catch (error) {
    throw new Error(`Book market radar output is not valid JSON: ${String(error)}`);
  }
  const result = BookMarketRadarDraftSchema.safeParse(parsed);
  if (!result.success) throw new Error(`Book market radar output failed schema validation: ${result.error.message}`);
  return result.data;
}
