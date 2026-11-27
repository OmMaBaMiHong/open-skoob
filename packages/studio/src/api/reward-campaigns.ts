import type { Hono } from "hono";
import { cloudLedgerRequest } from "./ledger-cloud.js";
import { predefinedBountyBooks } from "./predefined-book-bounty.js";
import { isLocalService, resolveCloudOrigin } from "./runtime-env.js";
import { gatewayBalanceConfigured } from "./sub2api-balance.js";
import { listTemplateBounties } from "./template-bounty.js";
import { rewardStrategyOf } from "./template-reward-strategy.js";
import { WORK_PUBLICATION_REWARD_YUAN } from "./work-publication-reward.js";

type TaskKind = "book" | "genre" | "agent";
type Offer = { id: string; amountYuan: number; title?: string };
type Campaign = { kind: "publication" | TaskKind; status: "open" | "closed" | "preparing" | "unavailable"; amountsYuan: number[] };

export const REWARD_CAMPAIGNS_PATH = "/api/v1/platform/reward-campaigns";

function campaign(kind: TaskKind, offers: Offer[] | undefined): Campaign {
  return { kind, status: offers ? offers.length ? "open" : "closed" : "unavailable",
    amountsYuan: offers?.length ? [...new Set(offers.map(task => task.amountYuan))].sort((a, b) => a - b) : [rewardStrategyOf(kind).bountyYuan] };
}

export function registerRewardCampaignRoutes(app: Hono) {
  app.get(REWARD_CAMPAIGNS_PATH, async c => {
    const requested = c.req.query("activity");
    const activity = requested === "book" || requested === "genre" || requested === "agent" ? requested : undefined;
    c.header("Cache-Control", "private, no-store");
    const local = isLocalService();
    const cloudOrigin = local ? resolveCloudOrigin() : null;
    if (cloudOrigin) {
      const path = activity ? `${REWARD_CAMPAIGNS_PATH}?activity=${activity}` : REWARD_CAMPAIGNS_PATH;
      const remote = await cloudLedgerRequest(path, { signal: AbortSignal.timeout(2500) }).catch(() => undefined);
      if (remote?.status === 200 && Array.isArray(remote.body?.campaigns)) return c.json({ campaigns: remote.body.campaigns,
        ...(activity && Array.isArray(remote.body.offers) ? { offers: remote.body.offers } : {}), publicationHref: new URL("/library", cloudOrigin).href });
    }
    // Older cloud deployments still expose the two existing ledgers to authenticated clients.
    const signal = AbortSignal.timeout(3200);
    const [bookRows, templateRows] = await Promise.all([
      predefinedBountyBooks(signal).catch(() => undefined), listTemplateBounties(signal).catch(() => undefined),
    ]);
    const bookAmount = rewardStrategyOf("book").bountyYuan;
    const books = bookRows?.filter(row => !row.claimed).map(({ id, title }) => ({ id, title, amountYuan: bookAmount }));
    const templateOffers = (kind: "genre" | "agent") => templateRows?.filter(row => row.type === kind && !row.winner_resource_id)
      .map(row => ({ id: row.asset_id, amountYuan: Number(row.amount_yuan) }));
    const offers = { book: books, genre: templateOffers("genre"), agent: templateOffers("agent") };
    const publication: Campaign = { kind: "publication", amountsYuan: [WORK_PUBLICATION_REWARD_YUAN],
      status: !local && process.env.SKOOB_DECON_DRYRUN !== "1" && gatewayBalanceConfigured() ? "open" : "preparing" };
    return c.json({ campaigns: [publication, campaign("book", books), campaign("genre", offers.genre), campaign("agent", offers.agent)],
      ...(activity && offers[activity] ? { offers: offers[activity] } : {}) });
  });
}
