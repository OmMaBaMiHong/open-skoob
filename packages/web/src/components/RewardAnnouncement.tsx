import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { REWARD_CAMPAIGN_ORDER, REWARD_CAMPAIGNS, rewardAmount, useRewardCampaigns } from "../lib/reward-campaigns";
import "../styles/reward-campaigns.css";

export function RewardAnnouncement() {
  const { campaigns } = useRewardCampaigns();
  const featured = REWARD_CAMPAIGN_ORDER.flatMap(kind => {
    const campaign = campaigns.find(item => item.kind === kind && item.status === "open");
    return campaign ? [campaign] : [];
  }).slice(0, 2);
  const bookPolicy = !featured.length ? campaigns.find(item => item.kind === "book" && item.status === "unavailable") : undefined;
  return <aside className="announce-bar reward-announcement" aria-label="创作奖励公告">
    <strong className="reward-announcement-title">创作奖励</strong>
    {(featured.length > 0 || bookPolicy) && <p className="reward-announcement-copy">
      {featured.map(({ kind, amountsYuan }) => <span key={kind}>
        {kind === "book" ? "指定书首完公开" : REWARD_CAMPAIGNS[kind].title}可获 <strong>{rewardAmount(amountsYuan)}</strong>
      </span>)}
      {bookPolicy && <span>指定书首完奖励 <strong>{rewardAmount(bookPolicy.amountsYuan)}</strong></span>}
    </p>}
    <Link className="announce-bar-cta" to="/tasks">查看活动 <ArrowRight size={15} aria-hidden /></Link>
  </aside>;
}
