import { useEffect, useState } from "react";
import { fetchJson } from "./api";

export type RewardTaskKind = "book" | "genre" | "agent";
export type RewardCampaignKind = "publication" | RewardTaskKind;
export type RewardCampaign = { kind: RewardCampaignKind; status: "open" | "closed" | "preparing" | "unavailable"; amountsYuan: number[] };
export type RewardOffer = { id: string; amountYuan: number; title?: string };
export type RewardCampaigns = { campaigns: RewardCampaign[]; offers?: RewardOffer[]; publicationHref?: string };

export const REWARD_CAMPAIGNS = {
  publication: { title: "完结作品公开", art: "publication", action: "去我的书库", rule: "平台核验完结后公开，每部奖励一次。公开版本会锁定。" },
  book: { title: "天王模板首完", art: "deconstruction", action: "选一本悬赏书", rule: "先核验原文。首个全书拆完并公开的人获得奖励。" },
  genre: { title: "流派征稿", art: "genre", action: "查看流派任务", rule: "按指定流派完成定稿，公开并通过任务核验后领奖。" },
  agent: { title: "分身征稿", art: "avatar", action: "查看分身任务", rule: "完成指定分身的模板，公开并通过任务核验后领奖。" },
} as const;

export const REWARD_CAMPAIGN_ORDER = ["publication", "book", "genre", "agent"] as const;

export function rewardAmount(amounts: readonly number[]): string {
  return amounts.length < 2 ? (amounts.length ? `¥${amounts[0]}` : "") : `¥${amounts[0]}–${amounts.at(-1)}`;
}

export function fetchRewardCampaigns(activity?: RewardTaskKind, signal?: AbortSignal) {
  return fetchJson<RewardCampaigns>(`/platform/reward-campaigns${activity ? `?activity=${activity}` : ""}`, { signal, cache: "no-store" });
}

export function useRewardCampaigns() {
  const [data, setData] = useState<RewardCampaigns>({ campaigns: [] });
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    void fetchRewardCampaigns(undefined, controller.signal)
      .then(value => { if (!controller.signal.aborted && Array.isArray(value?.campaigns)) setData(value); })
      .catch(() => {})
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, []);
  return { ...data, loading };
}
