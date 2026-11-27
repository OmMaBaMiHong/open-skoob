/**
 * 气运市场(Fortune Market) — 金融修炼体系仿真层。
 *
 * 借鉴 MiroShark Polymarket 的恒定乘积做市商(x·y=k):气运/运势作为可交易资产,
 * agent 通过金融操作影响气运价格与自身财务。四种交易风格对应不同金融修炼路径:
 *
 * - market_maker 做市商:双边挂单提供流动性(恒定市商),赚价差 → AMM 做市。
 * - speculator   投机者:杠杆买入看好的方向,气运虹吸的发起者 → 杠杆/贷款。
 * - predator     掠食者:金融虹吸(drainFortune),从弱者抽取气运/资金 → 金融虹吸。
 * - investor     投资客:花钱积攒器用(spendForInfluence),现金转化为影响力 → 商道经商。
 *
 * 纯函数 + 显式状态:不依赖 LLM/IO,便于单测与快照。
 */

export type FortuneTradingStyle = "market_maker" | "speculator" | "predator" | "investor";

/**
 * 金融修炼算法配置(气运市场 AMM 参数块)——配置化可调,作用于交易/结算逻辑。
 * 对应平台算法配置(recsysWeights)同层级的第三块算法(做市商金融算法)。
 */
export interface FortuneMarketConfig {
  /** 气运市场是否启用。 */
  readonly enabled: boolean;
  /** AMM 初始池规模(气运总盘子)。 */
  readonly initialPoolSize: number;
  /** 债务利率(每轮)。 */
  readonly interestRate: number;
  /** 均值回归强度(气运价格向 0.5 收敛速度)。 */
  readonly meanReversion: number;
  /** 单笔买入/花钱上限(投机/投资单笔封顶)。 */
  readonly maxPosition: number;
  /** 单次虹吸上限(掠食者抽取封顶)。 */
  readonly drainCap: number;
  /** 做市每轮注入池子预算(做市商流动性)。 */
  readonly spreadBudget: number;
}

export const DEFAULT_FORTUNE_MARKET_CONFIG: FortuneMarketConfig = {
  enabled: true,
  initialPoolSize: 1000,
  interestRate: 0.02,
  meanReversion: 0.01,
  maxPosition: 500,
  drainCap: 300,
  spreadBudget: 100,
};

function resolveConfig(config?: FortuneMarketConfig): FortuneMarketConfig {
  return config ?? DEFAULT_FORTUNE_MARKET_CONFIG;
}

export interface FortuneAgentBehavior {
  readonly agentId: number;
  /** 交易风格(金融修炼路径)。 */
  readonly tradingStyle: FortuneTradingStyle;
  /** 初始资金。 */
  readonly initialFunds: number;
  /** 最大杠杆倍数(贷款放大头寸)。 */
  readonly leverageLimit: number;
  /** 虹吸倾向 0..1(决定每次虹吸目标/力度)。 */
  readonly drainTendency: number;
  /** 花钱积攒器用转化率:1 单位现金 → 多少影响力。 */
  readonly spendPower: number;
  /** 做市预算(仅 market_maker):每轮投入池子的资金。 */
  readonly marketMakerBudget?: number;
  /** 投机偏好 0..1:>0.5 看多气运(买 up),<0.5 看空(买 down)。 */
  readonly marketBias?: number;
}

export interface FortuneAgentFinancial {
  cash: number;
  sharesUp: number;
  sharesDown: number;
  debt: number;
  influence: number;
  /** 从 behavior 复制的金融参数:杠杆上限 / 花钱积攒器用转化率。 */
  readonly leverageLimit: number;
  readonly spendPower: number;
}

export interface FortuneTradeEvent {
  readonly round: number;
  readonly agentId: number;
  readonly type: "buy" | "sell" | "loan" | "drain" | "spend";
  readonly detail: string;
}

export interface FortuneMarketState {
  /** AMM 池储备:x = 气运上升份额, y = 气运下跌份额(恒定乘积 k = x·y)。 */
  reserveUp: number;
  reserveDown: number;
  agents: Record<number, FortuneAgentFinancial>;
  round: number;
  events: FortuneTradeEvent[];
}

const OUTCOME_UP = "up";
type Outcome = typeof OUTCOME_UP | "down";

function readNum(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function createFortuneMarket(
  behaviors: ReadonlyArray<FortuneAgentBehavior>,
  config?: FortuneMarketConfig,
): FortuneMarketState {
  const poolSize = resolveConfig(config).initialPoolSize;
  const agents: Record<number, FortuneAgentFinancial> = {};
  for (const b of behaviors) {
    agents[b.agentId] = {
      cash: readNum(b.initialFunds, 1000),
      sharesUp: 0,
      sharesDown: 0,
      debt: 0,
      influence: 0,
      leverageLimit: readNum(b.leverageLimit, 2),
      spendPower: readNum(b.spendPower, 0.1),
    };
  }
  return {
    reserveUp: poolSize,
    reserveDown: poolSize,
    agents,
    round: 0,
    events: [],
  };
}

/** 当前气运价格(恒定乘积):up = reserveDown / (reserveUp + reserveDown)。 */
export function fortunePrice(state: FortuneMarketState): { readonly up: number; readonly down: number } {
  const total = state.reserveUp + state.reserveDown;
  if (total <= 0) return { up: 0.5, down: 0.5 };
  return { up: state.reserveDown / total, down: state.reserveUp / total };
}

function agent(state: FortuneMarketState, agentId: number): FortuneAgentFinancial {
  const a = state.agents[agentId];
  if (!a) throw new Error(`unknown fortune agent ${agentId}`);
  return a;
}

/** 买入气运份额(mint-and-swap,恒定乘积)。leverage>1 时先贷款放大买入额。 */
export function buyShares(
  state: FortuneMarketState,
  agentId: number,
  amount: number,
  outcome: Outcome,
  leverage = 1,
): void {
  if (amount <= 0) return;
  const a = agent(state, agentId);
  const effective = Math.min(amount, a.cash);
  if (effective <= 0) return;

  const lev = Math.max(1, Math.min(leverage, a.leverageLimit));
  const spend = effective * lev;
  const loaned = spend - effective;
  if (loaned > 0) a.debt += loaned;

  const k = state.reserveUp * state.reserveDown;
  let shares: number;
  if (outcome === OUTCOME_UP) {
    const newReserveDown = state.reserveDown + spend;
    const newReserveUp = k / newReserveDown;
    shares = (state.reserveUp - newReserveUp) + spend; // mint + swap out
    state.reserveUp = newReserveUp;
    state.reserveDown = newReserveDown;
    a.sharesUp += shares;
  } else {
    const newReserveUp = state.reserveUp + spend;
    const newReserveDown = k / newReserveUp;
    shares = (state.reserveDown - newReserveDown) + spend;
    state.reserveUp = newReserveUp;
    state.reserveDown = newReserveDown;
    a.sharesDown += shares;
  }
  a.cash -= effective;
  state.events.push({ round: state.round, agentId, type: "buy", detail: `${outcome} ${spend.toFixed(1)} (lev ${lev})` });
}

/** 卖出气运份额(split-swap-and-burn,恒定乘积),回收现金。 */
export function sellShares(
  state: FortuneMarketState,
  agentId: number,
  shares: number,
  outcome: Outcome,
): void {
  if (shares <= 0) return;
  const a = agent(state, agentId);
  const held = outcome === OUTCOME_UP ? a.sharesUp : a.sharesDown;
  const sellAmt = Math.min(shares, held);
  if (sellAmt <= 0) return;

  const k = state.reserveUp * state.reserveDown;
  const sideReserve = outcome === OUTCOME_UP ? state.reserveUp : state.reserveDown;
  const otherReserve = outcome === OUTCOME_UP ? state.reserveDown : state.reserveUp;
  const newSideReserve = sideReserve + sellAmt;
  const newOtherReserve = k / newSideReserve;
  const usdOut = otherReserve - newOtherReserve;

  if (outcome === OUTCOME_UP) {
    state.reserveUp = newSideReserve;
    state.reserveDown = newOtherReserve;
    a.sharesUp -= sellAmt;
  } else {
    state.reserveDown = newSideReserve;
    state.reserveUp = newOtherReserve;
    a.sharesDown -= sellAmt;
  }
  a.cash += usdOut;
  state.events.push({ round: state.round, agentId, type: "sell", detail: `${outcome} ${sellAmt.toFixed(1)}` });
}

/** 贷款:现金增加 + 债务增加(付息由 settleRound 结算)。 */
export function takeLoan(state: FortuneMarketState, agentId: number, amount: number): void {
  if (amount <= 0) return;
  const a = agent(state, agentId);
  a.cash += amount;
  a.debt += amount;
  state.events.push({ round: state.round, agentId, type: "loan", detail: `${amount.toFixed(1)}` });
}

/** 金融虹吸:从目标抽取现金到自身(代价:自身债务利息上浮,见 settleRound)。 */
export function drainFortune(
  state: FortuneMarketState,
  agentId: number,
  targetId: number,
  amount: number,
): void {
  if (amount <= 0 || agentId === targetId) return;
  const a = agent(state, agentId);
  const t = agent(state, targetId);
  const drained = Math.min(amount, Math.max(0, t.cash));
  if (drained <= 0) return;
  t.cash -= drained;
  a.cash += drained;
  state.events.push({ round: state.round, agentId, type: "drain", detail: `from ${targetId} ${drained.toFixed(1)}` });
}

/** 花钱积攒器用:现金 → 影响力(商道经商)。 */
export function spendForInfluence(state: FortuneMarketState, agentId: number, amount: number): void {
  if (amount <= 0) return;
  const a = agent(state, agentId);
  const spent = Math.min(amount, a.cash);
  if (spent <= 0) return;
  a.cash -= spent;
  a.influence += spent * a.spendPower;
  state.events.push({ round: state.round, agentId, type: "spend", detail: `${spent.toFixed(1)}` });
}

/** 每轮金融结算:杠杆债务利息 + 爆仓清算 + 价格漂移(往 majority 方向微移)。 */
export function settleRound(state: FortuneMarketState, config?: FortuneMarketConfig): void {
  const cfg = resolveConfig(config);
  const interestRate = cfg.interestRate;
  for (const a of Object.values(state.agents)) {
    if (a.debt > 0) {
      const interest = a.debt * interestRate;
      a.cash -= interest;
      // 爆仓:现金不足抵债 → 清算持仓。
      if (a.cash < 0) {
        let shortfall = -a.cash;
        const sellUp = Math.min(a.sharesUp, shortfall);
        a.sharesUp -= sellUp;
        shortfall -= sellUp;
        const sellDown = Math.min(a.sharesDown, shortfall);
        a.sharesDown -= sellDown;
        a.cash = 0;
      }
    }
  }
  // 价格漂移:气运市场随舆情演化,up 价格向 0.5 回归(市场回归均值,强度可配)。
  const p = fortunePrice(state);
  const drift = (0.5 - p.up) * cfg.meanReversion;
  const k = state.reserveUp * state.reserveDown;
  const targetRatio = (p.up + drift) / (1 - p.up - drift);
  // 调整 reserveDown 使 up 价格 = 目标(保持 k 恒定)。
  state.reserveDown = Math.sqrt(k * targetRatio);
  state.reserveUp = k / state.reserveDown;
  state.round += 1;
}

function mockRandom(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

/**
 * 每轮金融决策(规则驱动):按 agent 交易风格执行对应金融操作。
 * behaviors 只包含本平台参与的金融 agent;未列入的 agent 不操作。
 */
export function simulateFinancialRound(
  state: FortuneMarketState,
  behaviors: ReadonlyArray<FortuneAgentBehavior>,
  config?: FortuneMarketConfig,
  seed = 1,
): void {
  const cfg = resolveConfig(config);
  const rand = mockRandom(seed);
  for (const b of behaviors) {
    const a = state.agents[b.agentId];
    if (!a) continue;
    switch (b.tradingStyle) {
      case "market_maker": {
        // 做市:往池子两侧注入流动性(恒定市商),预算可配。
        const budget = readNum(b.marketMakerBudget, cfg.spreadBudget);
        state.reserveUp += budget;
        state.reserveDown += budget;
        state.events.push({ round: state.round, agentId: b.agentId, type: "buy", detail: `liquidity ±${budget}` });
        break;
      }
      case "speculator": {
        // 投机:杠杆买入偏好方向(气运虹吸的发起者),单笔封顶可配。
        if (a.cash < 50) break;
        const bias = readNum(b.marketBias, 0.5);
        const outcome: Outcome = bias >= 0.5 ? OUTCOME_UP : "down";
        const amount = Math.min(a.cash * (0.3 + rand() * 0.3), cfg.maxPosition);
        buyShares(state, b.agentId, amount, outcome, Math.max(1, Math.floor(rand() * b.leverageLimit)));
        break;
      }
      case "predator": {
        // 掠食者:金融虹吸最弱的其他 agent,单次封顶可配。
        if (rand() > b.drainTendency) break;
        let weakestId = -1;
        let weakestCash = Number.POSITIVE_INFINITY;
        for (const [id, other] of Object.entries(state.agents)) {
          if (Number(id) === b.agentId) continue;
          if (other.cash < weakestCash) {
            weakestCash = other.cash;
            weakestId = Number(id);
          }
        }
        if (weakestId >= 0 && weakestCash > 20) {
          drainFortune(state, b.agentId, weakestId, Math.min(weakestCash * 0.3, cfg.drainCap));
        }
        break;
      }
      case "investor": {
        // 投资客:花钱积攒器用,现金 → 影响力,单笔封顶可配。
        if (a.cash < 100) break;
        const spend = Math.min(a.cash * (0.2 + rand() * 0.3), cfg.maxPosition);
        spendForInfluence(state, b.agentId, spend);
        break;
      }
    }
  }
  settleRound(state, cfg);
}
