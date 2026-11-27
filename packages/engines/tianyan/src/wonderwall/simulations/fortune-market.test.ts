import { describe, expect, it } from "vitest";
import {
  buyShares,
  createFortuneMarket,
  drainFortune,
  fortunePrice,
  simulateFinancialRound,
  settleRound,
  spendForInfluence,
  takeLoan,
  DEFAULT_FORTUNE_MARKET_CONFIG,
  type FortuneAgentBehavior,
  type FortuneMarketConfig,
} from "./fortune-market.js";

function behavior(overrides: Partial<FortuneAgentBehavior> & { agentId: number }): FortuneAgentBehavior {
  return { tradingStyle: "speculator", initialFunds: 1000, leverageLimit: 2, drainTendency: 0, spendPower: 0.1, ...overrides };
}

describe("fortune-market AMM (恒定乘积做市)", () => {
  it("prices both outcomes to 0.5 on a balanced pool", () => {
    const state = createFortuneMarket([behavior({ agentId: 0 }), behavior({ agentId: 1 })]);
    expect(fortunePrice(state)).toEqual({ up: 0.5, down: 0.5 });
  });

  it("buying up shares moves the up price higher (constant product)", () => {
    const state = createFortuneMarket([behavior({ agentId: 0 }), behavior({ agentId: 1 })]);
    const before = fortunePrice(state);
    buyShares(state, 0, 200, "up", 1);
    const after = fortunePrice(state);
    expect(after.up).toBeGreaterThan(before.up);
    expect(after.up + after.down).toBeCloseTo(1, 5);
    expect(state.agents[0]!.sharesUp).toBeGreaterThan(0);
    expect(state.agents[0]!.cash).toBeLessThan(1000);
  });

  it("leverage borrows to amplify the position and records debt", () => {
    const state = createFortuneMarket([behavior({ agentId: 0 }), behavior({ agentId: 1 })]);
    buyShares(state, 0, 100, "up", 3);
    expect(state.agents[0]!.debt).toBeGreaterThan(0);
    expect(state.agents[0]!.sharesUp).toBeGreaterThan(300); // 100 * 3 放大
  });

  it("takes a loan and repays later", () => {
    const state = createFortuneMarket([behavior({ agentId: 0 }), behavior({ agentId: 1 })]);
    const cashBefore = state.agents[0]!.cash;
    takeLoan(state, 0, 500);
    expect(state.agents[0]!.cash).toBeCloseTo(cashBefore + 500, 5);
    expect(state.agents[0]!.debt).toBe(500);
  });

  it("drains fortune from another agent (金融虹吸)", () => {
    const state = createFortuneMarket([behavior({ agentId: 0 }), behavior({ agentId: 1 })]);
    const victimBefore = state.agents[1]!.cash;
    drainFortune(state, 0, 1, 200);
    expect(state.agents[1]!.cash).toBeCloseTo(victimBefore - 200, 5);
    expect(state.agents[0]!.cash).toBeGreaterThan(1000); // 虹吸者获益
  });

  it("spending converts cash into influence (花钱积攒器用)", () => {
    const state = createFortuneMarket([behavior({ agentId: 0, spendPower: 0.5 }), behavior({ agentId: 1 })]);
    spendForInfluence(state, 0, 400);
    expect(state.agents[0]!.influence).toBe(200); // 400 * 0.5
    expect(state.agents[0]!.cash).toBeLessThan(1000);
  });
});

describe("simulateFinancialRound (每轮金融决策)", () => {
  it("market makers add liquidity to both sides", () => {
    const state = createFortuneMarket([
      behavior({ agentId: 0, tradingStyle: "market_maker" }),
      behavior({ agentId: 1 }),
    ]);
    const reserveUpBefore = state.reserveUp;
    simulateFinancialRound(state, [
      { ...behavior({ agentId: 0, tradingStyle: "market_maker" }), marketMakerBudget: 300 },
    ], undefined, 42);
    expect(state.reserveUp).toBeGreaterThan(reserveUpBefore);
  });

  it("speculators leverage-buy their biased outcome", () => {
    const state = createFortuneMarket([
      behavior({ agentId: 0, tradingStyle: "speculator", marketBias: 0.8 }),
      behavior({ agentId: 1 }),
    ]);
    simulateFinancialRound(state, [behavior({ agentId: 0, tradingStyle: "speculator", marketBias: 0.8, leverageLimit: 3 })], undefined, 7);
    expect(state.agents[0]!.sharesUp + state.agents[0]!.sharesDown).toBeGreaterThan(0);
  });

  it("predators drain weaker agents when drainTendency is high", () => {
    const state = createFortuneMarket([
      behavior({ agentId: 0, tradingStyle: "predator", drainTendency: 1 }),
      behavior({ agentId: 1 }),
    ]);
    simulateFinancialRound(state, [behavior({ agentId: 0, tradingStyle: "predator", drainTendency: 1 })], undefined, 1);
    expect(state.agents[1]!.cash).toBeLessThan(1000);
  });

  it("investors accumulate influence through spending", () => {
    const state = createFortuneMarket([
      behavior({ agentId: 0, tradingStyle: "investor", spendPower: 0.4 }),
      behavior({ agentId: 1 }),
    ]);
    simulateFinancialRound(state, [behavior({ agentId: 0, tradingStyle: "investor", spendPower: 0.4 })], undefined, 3);
    expect(state.agents[0]!.influence).toBeGreaterThan(0);
  });

  it("金融修炼算法配置生效:单笔封顶与利率真正改变行为", () => {
    // 封顶 0 → 投机者无法买入(单笔封顶可配)。
    const capped: FortuneMarketConfig = { ...DEFAULT_FORTUNE_MARKET_CONFIG, maxPosition: 0 };
    const state = createFortuneMarket([behavior({ agentId: 0 })], capped);
    const sharesBefore = state.agents[0]!.sharesUp + state.agents[0]!.sharesDown;
    simulateFinancialRound(state, [behavior({ agentId: 0, tradingStyle: "speculator", marketBias: 0.9 })], capped, 1);
    expect(state.agents[0]!.sharesUp + state.agents[0]!.sharesDown).toBe(sharesBefore);

    // 高利率 → 借债者现金被利息更快抽走。
    const highInterest: FortuneMarketConfig = { ...DEFAULT_FORTUNE_MARKET_CONFIG, interestRate: 0.5 };
    const debtState = createFortuneMarket([behavior({ agentId: 0 })], highInterest);
    takeLoan(debtState, 0, 100);
    settleRound(debtState, highInterest);
    expect(debtState.agents[0]!.debt).toBeGreaterThan(0);
    // 利息已扣(0.5 × 100 = 50)。
    expect(debtState.agents[0]!.cash).toBe(1000 + 100 - 50);
  });
});
