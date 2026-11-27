import { beforeEach, expect, it, vi } from "vitest";
import { mayEarnWorkPublicationReward, reserveWorkPublicationReward, settleWorkPublicationReward } from "./work-publication-reward.js";

const mocked = vi.hoisted(() => ({ query: vi.fn(), local: vi.fn(), quote: vi.fn(), pay: vi.fn() }));
vi.mock("@skoob/core/db", () => ({ queryStrict: mocked.query }));
vi.mock("./runtime-env.js", () => ({ isLocalService: mocked.local }));
vi.mock("./sub2api-balance.js", () => ({ quotePredefinedReward: mocked.quote, payPredefinedReward: mocked.pay }));

beforeEach(() => vi.resetAllMocks());

it("requires a platform-owned publication and a gateway account before reserving a reward", async () => {
  mocked.local.mockReturnValue(true);
  expect(mayEarnWorkPublicationReward("12")).toBe(false);
  mocked.local.mockReturnValue(false);
  expect(mayEarnWorkPublicationReward("not-a-gateway-account")).toBe(false);
  expect(mayEarnWorkPublicationReward("12")).toBe(true);
  const db = { query: vi.fn() };
  await reserveWorkPublicationReward(db, "short", "2", "12");
  expect(db.query).toHaveBeenCalledWith(expect.stringContaining("ON CONFLICT (kind,publication_id) DO NOTHING"), ["short", "2", "12", 1]);
});

it("retries an uncertain transfer with the same fixed amount and receipt code", async () => {
  const unpaid = { id: "73", receipt_code: "18685a5b-c408-4b45-8d87-85fabe0e7272", amount_yuan: 1, gateway_origin: null, credit_amount: null, paid_at: null };
  const priced = { ...unpaid, gateway_origin: "https://gateway.test", credit_amount: "1.50" };
  mocked.query.mockResolvedValueOnce([unpaid]).mockResolvedValueOnce([]).mockResolvedValueOnce([priced])
    .mockResolvedValueOnce([priced]).mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...priced, paid_at: new Date() }]);
  mocked.quote.mockResolvedValue({ origin: priced.gateway_origin, amount: 1.5 });
  mocked.pay.mockRejectedValueOnce(new Error("receipt interrupted")).mockResolvedValueOnce(undefined);
  await expect(settleWorkPublicationReward("long", "8", "12")).resolves.toEqual({ status: "pending", amountYuan: 1 });
  await expect(settleWorkPublicationReward("long", "8", "12")).resolves.toEqual({ status: "paid", amountYuan: 1 });
  await expect(settleWorkPublicationReward("long", "8", "12")).resolves.toEqual({ status: "paid", amountYuan: 1 });
  expect(mocked.quote).toHaveBeenCalledExactlyOnceWith(1);
  expect(mocked.pay.mock.calls).toEqual(Array(2).fill([{ userId: "12", amount: 1.5, origin: priced.gateway_origin,
    code: `skoob-work-publication-${unpaid.receipt_code}`, notes: "Skoob 完结作品公开奖励 ¥1" }]));
});
