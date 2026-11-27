import { FanqieRadarSource, QidianRadarSource } from "@skoob/core";
import type { TianmoSourceCandidateConfig, TianmoSourceConfig } from "@skoob/core";
import { TianmoSourceConfigSchema } from "@skoob/core";
import { PrioritizedTrendSource, type TrendSourceCandidate } from "./source-policy.js";
import type { TrendSource } from "./source.js";
import { CrawleeTrendSource } from "./sources/crawlee.js";
import { RankingTrendSource } from "./sources/ranking-compat.js";
import { RssHubTrendSource } from "./sources/rsshub.js";
import { HotboardTrendSource } from "./hotboard/trend-source.js";
import type { HotboardService } from "./hotboard/service.js";

export interface ConfiguredTrendSourceDependencies {
  readonly fetchImpl?: typeof globalThis.fetch;
  /** hotboard 源共享的服务实例(复用 TTL 缓存);缺省时每个源自建。 */
  readonly hotboardService?: HotboardService;
}

export function assembleConfiguredTrendSources(
  configuredSources: ReadonlyArray<TianmoSourceConfig>,
  dependencies: ConfiguredTrendSourceDependencies = {},
): ReadonlyMap<string, TrendSource> {
  const sources = new Map<string, TrendSource>();
  for (const unparsed of configuredSources) {
    const configured = TianmoSourceConfigSchema.parse(unparsed);
    if (sources.has(configured.id)) throw new Error(`Duplicate Tianmo source id ${configured.id}.`);
    const candidates = configured.candidates.map((candidate) => ({
      id: candidate.id,
      tier: candidate.tier,
      source: createCandidate(candidate, dependencies),
    })) satisfies TrendSourceCandidate[];
    sources.set(configured.id, new PrioritizedTrendSource({ sourceId: configured.id, candidates }));
  }
  return sources;
}

function createCandidate(
  candidate: TianmoSourceCandidateConfig,
  dependencies: ConfiguredTrendSourceDependencies,
): TrendSource {
  if (candidate.type === "rss") {
    return new RssHubTrendSource({ sourceId: candidate.id, url: candidate.url, fetchImpl: dependencies.fetchImpl });
  }
  if (candidate.type === "hotboard") {
    return new HotboardTrendSource({
      sourceId: candidate.id,
      boardId: candidate.board,
      ...(dependencies.hotboardService ? { service: dependencies.hotboardService } : {}),
    });
  }
  if (candidate.type === "crawlee") {
    return new CrawleeTrendSource({
      sourceId: candidate.id,
      url: candidate.url,
      allowedHosts: candidate.allowedHosts,
      minRequestIntervalMs: candidate.minRequestIntervalMs,
      titleSelector: candidate.titleSelector,
      summarySelector: candidate.summarySelector,
      linkSelector: candidate.linkSelector,
    });
  }
  const source = candidate.platform === "fanqie"
    ? new FanqieRadarSource(dependencies.fetchImpl)
    : new QidianRadarSource(dependencies.fetchImpl);
  return new RankingTrendSource({ sourceId: candidate.id, sourceUrl: candidate.sourceUrl, source });
}
