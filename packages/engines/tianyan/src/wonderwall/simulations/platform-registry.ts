/**
 * 平台注册表（P1-10 平台扩展）。
 *
 * 除 Twitter/Reddit 通用舆论场外,新增小说场景平台:
 * - weibo 微博:社会舆论/事件发酵(网文最常见"全网热议")
 * - qidian 起点书评区:读者舆论/成绩反馈/催更
 * - tieba 贴吧:粉丝社区/圈子冲突
 * - douyin 抖音:流量舆论/网红剧情
 * 注册表配置化:新增平台 = 在此加一条(wonderwall 按注册表创建平台/工具集)。
 */
export interface PlatformConfig {
  readonly name: string;
  readonly zhLabel: string;
  readonly tools: ReadonlyArray<string>;
  readonly recsys: "twhin" | "reddit" | "generic";
  readonly showScore: boolean;
  /** 每平台推荐算法权重(时效/热度/相关/病毒阈值/回音室)——写入模拟配置并用于推荐。 */
  readonly recsysWeights: { recency: number; popularity: number; relevance: number; viral_threshold: number; echo_chamber_strength: number };
}

export const PLATFORM_CONFIGS: ReadonlyArray<PlatformConfig> = [
  { name: "twitter", zhLabel: "推特", tools: ["create_post", "like_post", "repost", "follow", "do_nothing", "quote_post"], recsys: "twhin", showScore: false, recsysWeights: { recency: 0.4, popularity: 0.3, relevance: 0.3, viral_threshold: 10, echo_chamber_strength: 0.5 } },
  { name: "reddit", zhLabel: "Reddit", tools: ["like_post", "dislike_post", "create_post", "create_comment", "like_comment", "dislike_comment", "search_posts", "search_user", "trend", "refresh", "do_nothing", "follow", "mute"], recsys: "reddit", showScore: true, recsysWeights: { recency: 0.3, popularity: 0.4, relevance: 0.3, viral_threshold: 15, echo_chamber_strength: 0.6 } },
  { name: "weibo", zhLabel: "微博", tools: ["create_post", "like_post", "repost", "follow", "comment", "hot_search", "topic", "do_nothing"], recsys: "generic", showScore: false, recsysWeights: { recency: 0.4, popularity: 0.4, relevance: 0.2, viral_threshold: 10, echo_chamber_strength: 0.5 } },
  { name: "qidian", zhLabel: "起点书评区", tools: ["create_post", "like_post", "create_comment", "vote_ticket", "reward", "urge_update", "do_nothing"], recsys: "generic", showScore: false, recsysWeights: { recency: 0.2, popularity: 0.3, relevance: 0.5, viral_threshold: 15, echo_chamber_strength: 0.6 } },
  { name: "fanqie", zhLabel: "番茄书评区", tools: ["create_post", "like_post", "create_comment", "vote_ticket", "reward", "urge_update", "do_nothing"], recsys: "generic", showScore: false, recsysWeights: { recency: 0.2, popularity: 0.3, relevance: 0.5, viral_threshold: 15, echo_chamber_strength: 0.6 } },
  { name: "tieba", zhLabel: "贴吧", tools: ["create_post", "like_post", "create_comment", "follow", "search_posts", "do_nothing"], recsys: "generic", showScore: false, recsysWeights: { recency: 0.3, popularity: 0.4, relevance: 0.3, viral_threshold: 12, echo_chamber_strength: 0.6 } },
  { name: "douyin", zhLabel: "抖音", tools: ["create_post", "like_post", "create_comment", "follow", "live_stream", "reward", "do_nothing"], recsys: "generic", showScore: false, recsysWeights: { recency: 0.5, popularity: 0.4, relevance: 0.1, viral_threshold: 8, echo_chamber_strength: 0.4 } },
];

export function getPlatformConfig(name: string): PlatformConfig | undefined {
  return PLATFORM_CONFIGS.find((p) => p.name === name);
}
