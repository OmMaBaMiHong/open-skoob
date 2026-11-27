/**
 * Cross-platform digest for multi-platform simulations.
 * Translated from backend/scripts/cross_platform_digest.py
 */

const SKIP_ACTIONS = new Set([
  'DO_NOTHING', 'REFRESH', 'TREND', 'SEARCH_POSTS', 'SEARCH_USER',
  'do_nothing', 'refresh', 'trend', 'search_posts', 'search_user',
]);

const ACTION_LABELS: Record<string, string> = {
  CREATE_POST: 'posted',
  LIKE_POST: 'liked a post',
  DISLIKE_POST: 'disliked a post',
  REPOST: 'reposted',
  QUOTE_POST: 'quote-posted',
  FOLLOW: 'followed someone',
  MUTE: 'muted someone',
  CREATE_COMMENT: 'commented',
  LIKE_COMMENT: 'liked a comment',
  DISLIKE_COMMENT: 'disliked a comment',
  buy_shares: 'bought shares',
  sell_shares: 'sold shares',
  create_market: 'created a prediction market',
  comment_on_market: 'commented on a market',
  browse_markets: 'browsed markets',
  view_portfolio: 'checked portfolio',
};

const MAX_CONTENT_LEN = 200;

interface ActionEntry {
  action_type: string;
  args: Record<string, unknown>;
}

export class CrossPlatformLog {
  private log: Record<string, Record<number, ActionEntry[]>> = {};
  private maxActionsPerAgent: number;

  constructor(maxActionsPerAgent = 15) {
    this.maxActionsPerAgent = maxActionsPerAgent;
  }

  checkpoint() { return this.log; }
  restore(value: ReturnType<CrossPlatformLog['checkpoint']>): void { this.log = value; }

  record(platform: string, actions: Array<Record<string, unknown>>): void {
    if (!this.log[platform]) {
      this.log[platform] = {};
    }
    for (const action of actions) {
      const agentId = action.agent_id as number;
      const actionType = String(action.action_type || '');
      if (agentId === undefined || agentId === null) continue;
      if (SKIP_ACTIONS.has(actionType)) continue;

      const entry: ActionEntry = {
        action_type: actionType,
        args: (action.action_args || {}) as Record<string, unknown>,
      };

      if (!this.log[platform][agentId]) {
        this.log[platform][agentId] = [];
      }
      const bucket = this.log[platform][agentId];
      bucket.push(entry);

      if (bucket.length > this.maxActionsPerAgent) {
        bucket.splice(0, bucket.length - this.maxActionsPerAgent);
      }
    }
  }

  buildDigest(agentId: number, excludePlatform: string, maxItems = 5): string | null {
    const sections: string[] = [];

    for (const [platform, agents] of Object.entries(this.log)) {
      if (platform === excludePlatform) continue;
      const agentActions = agents[agentId];
      if (!agentActions || agentActions.length === 0) continue;

      const lines: string[] = [];
      for (const entry of agentActions.slice(-maxItems)) {
        const line = this.formatAction(entry);
        if (line) lines.push(`  - ${line}`);
      }

      if (lines.length > 0) {
        sections.push(`On ${platform[0].toUpperCase() + platform.slice(1)}:\n${lines.join('\n')}`);
      }
    }

    if (sections.length === 0) return null;

    const header = '# YOUR RECENT ACTIVITY ON OTHER PLATFORMS';
    const body = sections.join('\n');
    const footer = 'Consider how your activity elsewhere might relate to what you do on this platform.';
    return `${header}\n${body}\n${footer}`;
  }

  private formatAction(entry: ActionEntry): string | null {
    const actionType = entry.action_type;
    const args = entry.args;
    const label = ACTION_LABELS[actionType] || actionType.toLowerCase();

    let content = String(
      args.content || args.quote_content || args.post_content || args.comment_content || ''
    );
    if (content) {
      if (content.length > MAX_CONTENT_LEN) {
        content = content.slice(0, MAX_CONTENT_LEN) + '...';
      }
      return `${label}: "${content}"`;
    }

    const target = args.target_user_name || args.post_author_name || args.comment_author_name;
    if (target) {
      return `${label} by ${target}`;
    }

    if (args.market_id) {
      const outcome = args.outcome || '';
      const amount = args.amount_usd || args.num_shares || '';
      if (amount) {
        return `${label} — market #${args.market_id}, ${outcome} ($${amount})`;
      }
      return `${label} — market #${args.market_id}`;
    }

    return label;
  }

  clear(): void {
    this.log = {};
  }
}

// ── Injection helpers (from cross_platform_digest.py lines 196-231) ──

const CROSS_PLATFORM_MARKER = '\n\n# YOUR RECENT ACTIVITY ON OTHER PLATFORMS';

export function injectCrossPlatformContext(agent: any, digest: string): void {
  const content: string = agent.systemMessage.content;

  // Remove previous cross-platform section if present
  const markerPos = content.indexOf(CROSS_PLATFORM_MARKER);
  if (markerPos !== -1) {
    agent.systemMessage.content = content.slice(0, markerPos);
  }

  // Append new digest
  agent.systemMessage.content = content + '\n\n' + digest;
}

export function clearCrossPlatformContext(agent: any): void {
  const content: string = agent.systemMessage.content;
  const markerPos = content.indexOf(CROSS_PLATFORM_MARKER);
  if (markerPos !== -1) {
    agent.systemMessage.content = content.slice(0, markerPos);
  }
}
