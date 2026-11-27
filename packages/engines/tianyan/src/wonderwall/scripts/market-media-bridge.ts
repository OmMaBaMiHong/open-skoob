/**
 * Market-Media Bridge — 连接 Polymarket 价格和社交媒体情绪。
 * 1:1 翻译自 backend/scripts/market_media_bridge.py
 *
 * 所有三个平台协程读写的共享状态对象：
 * - Polymarket 循环在每轮后写入当前市场价格
 * - Twitter/Reddit 循环读取价格并注入到 agent prompt 中
 * - Twitter/Reddit 循环在每轮后写入聚合情绪
 * - Polymarket 循环读取情绪并注入到交易者 prompt 中
 *
 * 由于三个平台循环通过 asyncio.gather() 并发运行（单线程），
 * 不需要锁。数据是最终一致的 —— 这模拟了真实世界中市场和社交媒体
 * 之间的信息延迟。
 */
import Database from 'better-sqlite3';

// ── MarketSnapshot（1:1 翻译自 Python MarketSnapshot dataclass）────

export interface MarketRecord {
  market_id: number;
  question: string;
  price_yes: number;
  price_no: number;
  num_trades: number;
  price_delta: number;
}

export class MarketSnapshot {
  /** 所有预测市场的当前状态。 */
  roundNum: number = 0;
  markets: MarketRecord[] = [];

  constructor(init?: Partial<MarketSnapshot>) {
    if (init) {
      Object.assign(this, init);
    }
  }

  /**
   * 将市场数据格式化为注入 Twitter/Reddit agent prompt 的文本。
   * 1:1 翻译自 Python MarketSnapshot.to_social_media_prompt()。
   */
  toSocialMediaPrompt(): string {
    if (this.markets.length === 0) {
      return '';
    }

    const lines: string[] = ['# PREDICTION MARKET PRICES (Polymarket)'];
    lines.push(
      'These are live prices from the prediction market. ' +
      'You may discuss, agree, or disagree with these prices in your posts.',
    );
    lines.push('');

    for (const m of this.markets) {
      const priceYes = m.price_yes ?? 0.5;
      const question = m.question ?? '';
      const numTrades = m.num_trades ?? 0;
      const delta = m.price_delta ?? 0;

      const pct = `${(priceYes * 100).toFixed(0)}%`;
      lines.push(`  "${question}" → ${pct} YES`);

      const details: string[] = [];
      if (numTrades > 0) {
        details.push(`${numTrades} trades`);
      }
      if (Math.abs(delta) > 0.01) {
        const direction = delta > 0 ? '↑' : '↓';
        details.push(`${direction}${(Math.abs(delta) * 100).toFixed(1)}% this round`);
      }
      if (details.length > 0) {
        lines.push(`    (${details.join(', ')})`);
      }
    }

    lines.push('');
    lines.push(
      'Consider: Do you think the market is overpricing or underpricing this? ' +
      'What information might the market be missing?',
    );
    return lines.join('\n');
  }
}

// ── SentimentSnapshot（1:1 翻译自 Python SentimentSnapshot dataclass）─

export interface TopicSentiment {
  positive_pct: number;
  negative_pct: number;
  neutral_pct: number;
  post_count: number;
  top_argument: string;
}

export interface ViralPost {
  content: string;
  num_likes: number;
  agent_name: string;
}

export class SentimentSnapshot {
  /** 关于市场话题的聚合社交媒体情绪。 */
  roundNum: number = 0;
  platform: string = '';
  topicSentiments: Record<string, TopicSentiment> = {};
  viralPosts: ViralPost[] = [];

  constructor(init?: Partial<SentimentSnapshot>) {
    if (init) {
      Object.assign(this, init);
    }
  }

  /**
   * 将情绪数据格式化为注入 Polymarket agent prompt 的文本。
   * 1:1 翻译自 Python SentimentSnapshot.to_trading_prompt()。
   */
  toTradingPrompt(): string {
    if (Object.keys(this.topicSentiments).length === 0 && this.viralPosts.length === 0) {
      return '';
    }

    const lines: string[] = ['# SOCIAL MEDIA SENTIMENT'];
    lines.push(
      'This is what people on Twitter and Reddit are saying about the markets. ' +
      'Social media sentiment can signal information the market hasn\'t priced in yet, ' +
      'but it can also be noise. Use your judgment.',
    );
    lines.push('');

    for (const [topic, data] of Object.entries(this.topicSentiments)) {
      const pos = data.positive_pct ?? 0;
      const neg = data.negative_pct ?? 0;
      const count = data.post_count ?? 0;
      const topArg = data.top_argument ?? '';

      if (count === 0) {
        continue;
      }

      // 判断主导情绪
      let mood: string;
      if (pos > neg + 15) {
        mood = 'strongly bullish';
      } else if (pos > neg) {
        mood = 'leaning bullish';
      } else if (neg > pos + 15) {
        mood = 'strongly bearish';
      } else if (neg > pos) {
        mood = 'leaning bearish';
      } else {
        mood = 'divided';
      }

      lines.push(`  On "${topic}": ${mood} (${count} posts)`);
      lines.push(`    Positive: ${pos.toFixed(0)}% | Negative: ${neg.toFixed(0)}% | Neutral: ${(100 - pos - neg).toFixed(0)}%`);
      if (topArg) {
        lines.push(`    Key argument: "${topArg.slice(0, 150)}"`);
      }
      lines.push('');
    }

    if (this.viralPosts.length > 0) {
      lines.push('  Most discussed posts:');
      for (const vp of this.viralPosts.slice(0, 3)) {
        const content = (vp.content || '').slice(0, 120);
        const likes = vp.num_likes ?? 0;
        lines.push(`    - "${content}" (${likes} likes)`);
      }
      lines.push('');
    }

    return lines.join('\n');
  }
}

// ── MarketMediaBridge 类（1:1 翻译自 Python MarketMediaBridge 类）────

export class MarketMediaBridge {
  /**
   * 启用预测市场和社交媒体之间反馈的共享状态。
   *
   * 使用方式：
   *   bridge = new MarketMediaBridge();
   *
   *   // 在 Polymarket 循环中，每轮后：
   *   bridge.updatePrices(polymarketDbPath, roundNum);
   *
   *   // 在 Twitter/Reddit 循环中，agent 动作前：
   *   prompt = bridge.getMarketPrompt();
   *   injectMarketContext(agent, prompt);
   *
   *   // 在 Twitter/Reddit 循环中，每轮后：
   *   bridge.updateSentiment(beliefStates, actualActions, roundNum, "twitter");
   *
   *   // 在 Polymarket 循环中，agent 动作前：
   *   prompt = bridge.getSentimentPrompt();
   *   injectSentimentContext(agent, prompt);
   */

  latestPrices: MarketSnapshot | null = null;
  latestSentiment: SentimentSnapshot | null = null;
  private priceHistory: MarketSnapshot[] = [];

  // ── Polymarket → Social Media ──────────────────────────────

  /**
   * 由 Polymarket 循环在每轮后调用，发布当前价格。
   * 1:1 翻译自 Python MarketMediaBridge.update_prices(polymarket_db_path, round_num)。
   */
  updatePrices(polymarketDbPath: string, roundNum: number): void {
    try {
      const db = new Database(polymarketDbPath, { readonly: true });
      const rows = db.prepare(
        'SELECT market_id, question, reserve_a, reserve_b, resolved ' +
        'FROM market WHERE resolved = 0',
      ).all() as Array<{ market_id: number; question: string; reserve_a: number; reserve_b: number; resolved: number }>;

      const markets: MarketRecord[] = [];
      for (const row of rows) {
        const ra = row.reserve_a;
        const rb = row.reserve_b;
        const total = ra + rb;
        const priceYes = total > 0 ? rb / total : 0.5;

        // 统计交易数
        const tradeRow = db.prepare(
          'SELECT COUNT(*) as cnt FROM trade WHERE market_id = ?',
        ).get(row.market_id) as { cnt: number };
        const numTrades = tradeRow.cnt;

        // 从上一个快照计算价格变动
        let prevPrice = 0.5;
        if (this.latestPrices) {
          for (const pm of this.latestPrices.markets) {
            if (pm.market_id === row.market_id) {
              prevPrice = pm.price_yes ?? 0.5;
              break;
            }
          }
        }

        markets.push({
          market_id: row.market_id,
          question: row.question,
          price_yes: priceYes,
          price_no: 1 - priceYes,
          num_trades: numTrades,
          price_delta: priceYes - prevPrice,
        });
      }

      db.close();

      const snapshot = new MarketSnapshot({ roundNum, markets });
      this.priceHistory.push(snapshot);
      this.latestPrices = snapshot;
    } catch {
      // 非关键 —— 仿真在没有价格广播的情况下继续
    }
  }

  /**
   * 由 Twitter/Reddit 循环调用，获取当前市场价格用于 agent 注入。
   * 1:1 翻译自 Python MarketMediaBridge.get_market_prompt()。
   */
  getMarketPrompt(): string {
    if (!this.latestPrices || this.latestPrices.markets.length === 0) {
      return '';
    }
    return this.latestPrices.toSocialMediaPrompt();
  }

  // ── Social Media → Polymarket ──────────────────────────────

  /**
   * 由 Twitter/Reddit 循环在每轮后调用，发布情绪。
   * 1:1 翻译自 Python MarketMediaBridge.update_sentiment(...)。
   */
  updateSentiment(
    beliefStates: Record<number, { positions?: Map<string, number> | Record<string, number> }>,
    actualActions: Array<Record<string, unknown>>,
    roundNum: number,
    platform: string,
  ): void {
    const topicSentiments: Record<string, TopicSentiment> = {};

    // 聚合所有 agent 的 belief positions
    if (beliefStates) {
      const topicCounts: Record<string, number[]> = {};
      for (const bs of Object.values(beliefStates)) {
        if (!bs || !bs.positions) continue;
        const positions = bs.positions instanceof Map
          ? Object.fromEntries(bs.positions)
          : bs.positions;
        for (const [topic, pos] of Object.entries(positions)) {
          if (!topicCounts[topic]) topicCounts[topic] = [];
          topicCounts[topic].push(pos);
        }
      }

      for (const [topic, positions] of Object.entries(topicCounts)) {
        if (positions.length === 0) continue;
        const positive = positions.filter((p) => p > 0.2).length;
        const negative = positions.filter((p) => p < -0.2).length;
        const neutral = positions.length - positive - negative;
        const total = positions.length;

        topicSentiments[topic] = {
          positive_pct: (positive / total) * 100,
          negative_pct: (negative / total) * 100,
          neutral_pct: (neutral / total) * 100,
          post_count: total,
          top_argument: '',
        };
      }
    }

    // 从实际动作中提取 top argument（最多点赞的帖子内容）
    if (actualActions && actualActions.length > 0) {
      const posts = actualActions.filter((a) => {
        const actionType = String(a.action_type || '');
        const args = (a.action_args || {}) as Record<string, unknown>;
        return (actionType === 'CREATE_POST' || actionType === 'CREATE_COMMENT') && args.content;
      });
      if (posts.length > 0) {
        const topContent = String(((posts[0].action_args || {}) as Record<string, unknown>).content || '');
        // 分配给第一个匹配的 topic
        for (const topic of Object.keys(topicSentiments)) {
          if (!topicSentiments[topic].top_argument) {
            topicSentiments[topic].top_argument = topContent;
            break;
          }
        }
      }
    }

    // 从动作中查找病毒式帖子
    const viralPosts: ViralPost[] = [];
    for (const a of (actualActions || [])) {
      if (String(a.action_type || '') === 'CREATE_POST') {
        viralPosts.push({
          content: String(((a.action_args || {}) as Record<string, unknown>).content || ''),
          num_likes: 0, // 我们还没有本轮帖子的点赞数
          agent_name: String(a.agent_name || ''),
        });
      }
    }

    this.latestSentiment = new SentimentSnapshot({
      roundNum,
      platform,
      topicSentiments,
      viralPosts: viralPosts.slice(0, 5),
    });
  }

  /**
   * 由 Polymarket 循环调用，获取社交媒体情绪用于交易者注入。
   * 1:1 翻译自 Python MarketMediaBridge.get_sentiment_prompt()。
   */
  getSentimentPrompt(): string {
    if (!this.latestSentiment) {
      return '';
    }
    return this.latestSentiment.toTradingPrompt();
  }

  // ── 桥接便捷方法（封装 Python 中 runner 的调用模式）──────────

  /**
   * 将市场事件传播到社交媒体。
   *
   * 这是 updatePrices 的便捷封装：接受一个市场事件对象
   * （包含 dbPath 或直接的市场列表），更新最新价格快照，
   * 然后返回社交媒体 prompt。
   */
  propagateMarketEvent(
    marketEvent: { dbPath?: string; markets?: MarketRecord[]; roundNum: number },
    _platform: string,
  ): string {
    if (marketEvent.dbPath) {
      this.updatePrices(marketEvent.dbPath, marketEvent.roundNum);
    } else if (marketEvent.markets) {
      const snapshot = new MarketSnapshot({
        roundNum: marketEvent.roundNum,
        markets: marketEvent.markets,
      });
      this.latestPrices = snapshot;
    }
    return this.getMarketPrompt();
  }

  /**
   * 将社交媒体热点传播到市场。
   *
   * 这是 updateSentiment 的便捷封装：接受一个媒体事件对象
   * （包含 beliefStates 和 actualActions），更新最新情绪快照，
   * 然后返回交易 prompt。
   */
  propagateMediaEvent(
    mediaEvent: {
      beliefStates: Record<number, { positions?: Map<string, number> | Record<string, number> }>;
      actualActions: Array<Record<string, unknown>>;
      roundNum: number;
      platform: string;
    },
    _market: unknown,
  ): string {
    this.updateSentiment(
      mediaEvent.beliefStates,
      mediaEvent.actualActions,
      mediaEvent.roundNum,
      mediaEvent.platform,
    );
    return this.getSentimentPrompt();
  }

  /**
   * 每轮桥接 tick。
   *
   * 封装 Python runner 中每轮执行的桥接逻辑：
   * 1. 从 Polymarket 读取价格并更新快照
   * 2. 从社交媒体读取情绪并更新快照
   *
   * 注意：在 Python 中，这两个步骤分别在各自的平台循环中执行。
   * 这里封装为单一方法便于在统一循环中调用。
   */
  bridgeTick(
    round: number,
    polymarketPlatform: { dbPath?: string } | null,
    socialPlatform: {
      beliefStates: Record<number, { positions?: Map<string, number> | Record<string, number> }>;
      actualActions: Array<Record<string, unknown>>;
      platform: string;
    } | null,
  ): { marketPrompt: string; sentimentPrompt: string } {
    let marketPrompt = '';
    let sentimentPrompt = '';

    if (polymarketPlatform && polymarketPlatform.dbPath) {
      this.updatePrices(polymarketPlatform.dbPath, round);
      marketPrompt = this.getMarketPrompt();
    }

    if (socialPlatform) {
      this.updateSentiment(
        socialPlatform.beliefStates,
        socialPlatform.actualActions,
        round,
        socialPlatform.platform,
      );
      sentimentPrompt = this.getSentimentPrompt();
    }

    return { marketPrompt, sentimentPrompt };
  }
}

// ── Injection helpers（1:1 翻译自 Python 模块级函数）──────────────

const MARKET_MARKER = '\n\n# PREDICTION MARKET PRICES';
const SENTIMENT_MARKER = '\n\n# SOCIAL MEDIA SENTIMENT';

/**
 * 将市场价格注入到社交媒体 agent 的 system message 中。
 * 1:1 翻译自 Python inject_market_context(agent, market_text)。
 *
 * 注意：TS 版 SocialAgent.systemMessage 是纯字符串（非 Python BaseMessage 对象），
 * 直接在字符串上操作，不通过 .content 属性。
 */
export function injectMarketContext(agent: any, marketText: string): void {
  if (!marketText) {
    return;
  }
  const content: string = typeof agent.systemMessage === 'string'
    ? agent.systemMessage
    : agent.systemMessage?.content ?? '';
  const markerPos = content.indexOf(MARKET_MARKER);
  let cleaned = content;
  if (markerPos !== -1) {
    const nextMarker = content.indexOf('\n\n# ', markerPos + MARKET_MARKER.length);
    if (nextMarker !== -1) {
      cleaned = content.slice(0, markerPos) + content.slice(nextMarker);
    } else {
      cleaned = content.slice(0, markerPos);
    }
  }
  const updated = cleaned + '\n\n' + marketText;
  if (typeof agent.systemMessage === 'string') {
    agent.systemMessage = updated;
  } else if (agent.systemMessage) {
    agent.systemMessage.content = updated;
  }
}

/**
 * 将社交媒体情绪注入到 Polymarket agent 的 system message 中。
 * 1:1 翻译自 Python inject_sentiment_context(agent, sentiment_text)。
 *
 * 注意：TS 版 SocialAgent.systemMessage 是纯字符串（非 Python BaseMessage 对象），
 * 直接在字符串上操作，不通过 .content 属性。
 */
export function injectSentimentContext(agent: any, sentimentText: string): void {
  if (!sentimentText) {
    return;
  }
  const content: string = typeof agent.systemMessage === 'string'
    ? agent.systemMessage
    : agent.systemMessage?.content ?? '';
  const markerPos = content.indexOf(SENTIMENT_MARKER);
  let cleaned = content;
  if (markerPos !== -1) {
    const nextMarker = content.indexOf('\n\n# ', markerPos + SENTIMENT_MARKER.length);
    if (nextMarker !== -1) {
      cleaned = content.slice(0, markerPos) + content.slice(nextMarker);
    } else {
      cleaned = content.slice(0, markerPos);
    }
  }
  const updated = cleaned + '\n\n' + sentimentText;
  if (typeof agent.systemMessage === 'string') {
    agent.systemMessage = updated;
  } else if (agent.systemMessage) {
    agent.systemMessage.content = updated;
  }
}

export { MARKET_MARKER, SENTIMENT_MARKER };
