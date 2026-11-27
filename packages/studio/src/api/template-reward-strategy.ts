/**
 * 模板悬赏策略 —— 按模板类型走不同策略（老板 2026-10-09 定案：对标拆书悬赏
 * 机制，按策略模式分类型实现）。
 *
 * 三类模板各一个策略对象，金额与发放通道定死在这张表里；审核机制老板尚未
 * 拍板，reviewPolicy() 先留固定方法（当前一律人工审核），拍板后在此按类型
 * 扩展，调用方不用改。
 *
 * 拆书的发放链路（中转站余额入账、原子抢占、回执核验）见
 * predefined-book-bounty；金额的唯一事实源是本文件，bountyState 引用本表，
 * 不再各处硬编码。
 */
export type TemplateType = "book" | "agent" | "genre";

export interface ReviewPolicy {
  /** manual=管理员人工过；老板拍板"先自动后抽检"后在此扩展 auto。 */
  readonly mode: "manual";
}

export interface TemplateRewardStrategy {
  readonly type: TemplateType;
  /** 投稿被采纳后的悬赏金额（元）。 */
  readonly bountyYuan: number;
  /** 发放通道：与拆书同一条中转站余额入账链路。 */
  readonly channel: "balance";
  /** 审核机制口子：机制未定，拍板前固定人工，按类型可换。 */
  reviewPolicy(): ReviewPolicy;
}

const STRATEGIES: Readonly<Record<TemplateType, TemplateRewardStrategy>> = {
  // 拆书：成本高（整本核对）定 ¥5，沿用现行金额。
  book: { type: "book", bountyYuan: 5, channel: "balance", reviewPolicy: () => ({ mode: "manual" }) },
  // 分身投稿（空壳设定类征稿）：老板定价 ¥1——投稿内容轻，金额相应小。
  agent: { type: "agent", bountyYuan: 1, channel: "balance", reviewPolicy: () => ({ mode: "manual" }) },
  // 流派征稿：定稿公开后一次性奖励，与分身同价。
  genre: { type: "genre", bountyYuan: 1, channel: "balance", reviewPolicy: () => ({ mode: "manual" }) },
};

export function rewardStrategyOf(type: TemplateType): TemplateRewardStrategy {
  return STRATEGIES[type];
}
