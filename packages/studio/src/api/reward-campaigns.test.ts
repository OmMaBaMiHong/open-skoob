import { Hono } from "hono";
import { beforeEach, expect, it, vi } from "vitest";
import { registerRewardCampaignRoutes, REWARD_CAMPAIGNS_PATH } from "./reward-campaigns.js";

const services = vi.hoisted(() => ({ books: vi.fn(), templates: vi.fn(), configured: vi.fn() }));
vi.mock("./predefined-book-bounty.js", () => ({ predefinedBountyBooks: services.books }));
vi.mock("./template-bounty.js", () => ({ listTemplateBounties: services.templates }));
vi.mock("./runtime-env.js", () => ({ isLocalService: () => false, resolveCloudOrigin: () => null }));
vi.mock("./sub2api-balance.js", () => ({ gatewayBalanceConfigured: services.configured }));

const app = new Hono();
registerRewardCampaignRoutes(app);

beforeEach(() => {
  vi.resetAllMocks();
  services.configured.mockReturnValue(false);
  services.books.mockResolvedValue([{ id: "10", title: "开放悬赏", slug: "open", claimed: false }, { id: "11", claimed: true }]);
  services.templates.mockResolvedValue([
    { type: "genre", asset_id: "31", amount_yuan: "2", winner_resource_id: null },
    { type: "genre", asset_id: "32", amount_yuan: "1", winner_resource_id: null },
    { type: "agent", asset_id: "33", amount_yuan: "9", winner_resource_id: "42", winner_user_id: " private owner " },
  ]);
});

it("keeps the announcement lightweight and returns only open public offers for the selected activity", async () => {
  const overview = await (await app.request(REWARD_CAMPAIGNS_PATH)).json();
  expect(overview).toEqual({ campaigns: [
    { kind: "publication", status: "preparing", amountsYuan: [1] },
    { kind: "book", status: "open", amountsYuan: [5] },
    { kind: "genre", status: "open", amountsYuan: [1, 2] },
    { kind: "agent", status: "closed", amountsYuan: [1] },
  ] });
  const books = await (await app.request(`${REWARD_CAMPAIGNS_PATH}?activity=book`)).json();
  expect(books.offers).toEqual([{ id: "10", title: "开放悬赏", amountYuan: 5 }]);
  const agents = await (await app.request(`${REWARD_CAMPAIGNS_PATH}?activity=agent`)).json();
  expect(agents.offers).toEqual([]);
  expect(JSON.stringify(agents)).not.toContain("private owner");
});

it("keeps the book offers available when the template ledger fails", async () => {
  services.templates.mockRejectedValue(new Error("unavailable"));
  const result = await (await app.request(`${REWARD_CAMPAIGNS_PATH}?activity=book`)).json();
  expect(result.offers).toHaveLength(1);
  expect(result.campaigns).toContainEqual({ kind: "genre", status: "unavailable", amountsYuan: [1] });
});
