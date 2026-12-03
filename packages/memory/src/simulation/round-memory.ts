/**
 * Round Memory — sliding-window context from all platforms for every agent.
 * Translated from backend/scripts/round_memory.py
 */
import * as fs from 'fs';
import * as path from 'path';

const ACTION_LABELS: Record<string, string> = {
  CREATE_POST: 'posted',
  CREATE_COMMENT: 'commented',
  LIKE_POST: 'liked a post',
  DISLIKE_POST: 'disliked a post',
  LIKE_COMMENT: 'liked a comment',
  DISLIKE_COMMENT: 'disliked a comment',
  REPOST: 'reposted',
  QUOTE_POST: 'quote-posted',
  FOLLOW: 'followed',
  MUTE: 'muted',
  buy_shares: 'bought shares',
  sell_shares: 'sold shares',
  create_market: 'created a market',
  comment_on_market: 'commented on a market',
};

const SKIP_ACTIONS = new Set([
  'DO_NOTHING', 'REFRESH', 'TREND', 'SEARCH_POSTS', 'SEARCH_USER',
  'do_nothing', 'refresh', 'trend', 'search_posts', 'search_user',
  'browse_markets', 'view_portfolio',
]);

const MAX_CONTENT_PREVIEW = 180;

function formatAction(action: Record<string, unknown>): string | null {
  const actionType = String(action.action_type || '');
  if (SKIP_ACTIONS.has(actionType)) return null;

  const agentName = String(action.agent_name || `Agent_${action.agent_id || '?'}`);
  const label = ACTION_LABELS[actionType] || actionType.toLowerCase();
  const args = (action.action_args || {}) as Record<string, unknown>;

  let content = String(
    args.content || args.quote_content || args.post_content || args.comment_content || ''
  );
  if (content) {
    if (content.length > MAX_CONTENT_PREVIEW) {
      content = content.slice(0, MAX_CONTENT_PREVIEW) + '…';
    }
    return `${agentName} ${label}: "${content}"`;
  }

  if (args.market_id) {
    const outcome = args.outcome || '';
    const amount = args.amount_usd || args.num_shares || '';
    if (amount) {
      return `${agentName} ${label} — market #${args.market_id}, ${outcome} ($${amount})`;
    }
    return `${agentName} ${label} — market #${args.market_id}`;
  }

  const target = args.target_user_name || args.post_author_name || args.followee_name;
  if (target) {
    return `${agentName} ${label} ${target}`;
  }

  return `${agentName} ${label}`;
}

function formatActionsFull(platform: string, actions: Array<Record<string, unknown>>): string {
  const lines: string[] = [];
  for (const a of actions) {
    const line = formatAction(a);
    if (line) lines.push(`  - ${line}`);
  }
  if (lines.length === 0) {
    return `  [${platform[0].toUpperCase() + platform.slice(1)}] No notable activity`;
  }
  return `  [${platform[0].toUpperCase() + platform.slice(1)}]\n${lines.join('\n')}`;
}

interface RoundRecord {
  roundNum: number;
  simulatedDay: number;
  simulatedHour: number;
  platformActions: Record<string, Array<Record<string, unknown>>>;
  compactedSummary?: string;
}

export class RoundMemory {
  private llm: any;
  private minutesPerRound: number;
  private compactBatchSize: number;
  private rounds: Map<number, RoundRecord> = new Map();
  private ancientSummary?: string;
  private ancientUpToRound: number = -1;

  constructor(llmClient?: any, minutesPerRound = 60, compactBatchSize = 6) {
    this.llm = llmClient;
    this.minutesPerRound = minutesPerRound;
    this.compactBatchSize = compactBatchSize;
  }

  checkpoint() { return { rounds: structuredClone(this.rounds), ancientSummary: this.ancientSummary, ancientUpToRound: this.ancientUpToRound }; }
  restore(value: ReturnType<RoundMemory['checkpoint']>): void {
    this.rounds = structuredClone(value.rounds); this.ancientSummary = value.ancientSummary; this.ancientUpToRound = value.ancientUpToRound;
  }

  startRound(roundNum: number, simulatedDay: number, simulatedHour: number): void {
    if (!this.rounds.has(roundNum)) {
      this.rounds.set(roundNum, {
        roundNum,
        simulatedDay,
        simulatedHour,
        platformActions: {},
      });
    }
  }

  record(platform: string, roundNum: number, actions: Array<Record<string, unknown>>): void {
    if (!this.rounds.has(roundNum)) {
      this.rounds.set(roundNum, { roundNum, simulatedDay: 1, simulatedHour: 0, platformActions: {} });
    }
    this.rounds.get(roundNum)!.platformActions[platform] = actions;
  }

  buildContext(currentRound: number): string {
    const sections: string[] = [];

    if (this.ancientSummary) {
      sections.push(
        `[Simulation history through round ${this.ancientUpToRound + 1}]\n${this.ancientSummary}`
      );
    }

    const compactedRounds: string[] = [];
    const sortedRounds = Array.from(this.rounds.keys()).sort((a, b) => a - b);
    for (const rnum of sortedRounds) {
      if (rnum > this.ancientUpToRound && rnum < currentRound - 1) {
        const rec = this.rounds.get(rnum)!;
        if (rec.compactedSummary) {
          compactedRounds.push(
            `Day ${rec.simulatedDay}, ${String(rec.simulatedHour).padStart(2, '0')}:00 (round ${rnum + 1}): ${rec.compactedSummary}`
          );
        } else {
          const count = this.actionCount(rec);
          compactedRounds.push(
            `Day ${rec.simulatedDay}, ${String(rec.simulatedHour).padStart(2, '0')}:00 (round ${rnum + 1}): ${count} actions across platforms`
          );
        }
      }
    }
    if (compactedRounds.length > 0) {
      sections.push('[Recent history]\n' + compactedRounds.join('\n'));
    }

    const prevRound = currentRound - 1;
    if (prevRound >= 0 && this.rounds.has(prevRound)) {
      const rec = this.rounds.get(prevRound)!;
      sections.push('[Previous round — full detail]\n' + this.fullText(rec));
    }

    if (this.rounds.has(currentRound)) {
      const rec = this.rounds.get(currentRound)!;
      if (Object.keys(rec.platformActions).length > 0) {
        const parts = [
          `[Current round — Day ${rec.simulatedDay}, ${String(rec.simulatedHour).padStart(2, '0')}:00 (round ${currentRound + 1})]`,
        ];
        for (const platform of ['twitter', 'reddit', 'polymarket']) {
          const actions = rec.platformActions[platform] || [];
          if (actions.length > 0) {
            parts.push(formatActionsFull(platform, actions));
          }
        }
        if (parts.length > 1) sections.push(parts.join('\n'));
      }
    }

    if (sections.length === 0) return '';

    const header = '# SIMULATION MEMORY — WHAT HAS HAPPENED';
    const footer = 'Use this history to inform your decisions. React to trends, arguments, and market movements you observe.';
    return `${header}\n\n${sections.join('\n\n')}\n\n${footer}`;
  }

  async compactPreviousRound(currentRound: number): Promise<void> {
    const target = currentRound - 2;
    if (target < 0) return;
    const rec = this.rounds.get(target);
    if (!rec || rec.compactedSummary) return;
    if (this.actionCount(rec) === 0) {
      rec.compactedSummary = 'No notable activity.';
      return;
    }
    if (!this.llm) {
      rec.compactedSummary = this.fallbackSummary(rec);
      await this.maybeBatchCompact(currentRound);
      return;
    }

    const fullText = this.fullText(rec);
    try {
      const messages = [
        {
          role: 'system',
          content: 'You are a simulation historian. Summarize the following simulation round into 2-3 concise sentences. Focus on: key posts/arguments made, significant trades or market movements, notable opinion shifts, and any emerging conflicts or alliances. Be specific — name agents and quote key phrases when important.',
        },
        { role: 'user', content: `Summarize this simulation round:\n\n${fullText}` },
      ];
      const summary = await this.llm.chat({ messages, temperature: 0.3 });
      rec.compactedSummary = summary.trim();
    } catch {
      rec.compactedSummary = this.fallbackSummary(rec);
    }

    await this.maybeBatchCompact(currentRound);
  }

  private actionCount(rec: RoundRecord): number {
    let count = 0;
    for (const actions of Object.values(rec.platformActions)) {
      count += actions.length;
    }
    return count;
  }

  private fullText(rec: RoundRecord): string {
    const header = `Day ${rec.simulatedDay}, ${String(rec.simulatedHour).padStart(2, '0')}:00 (round ${rec.roundNum + 1})`;
    const parts = [header];
    for (const platform of ['twitter', 'reddit', 'polymarket']) {
      const actions = rec.platformActions[platform] || [];
      if (actions.length > 0) {
        parts.push(formatActionsFull(platform, actions));
      }
    }
    if (parts.length === 1) parts.push('  No activity across any platform');
    return parts.join('\n');
  }

  private fallbackSummary(rec: RoundRecord): string {
    const parts: string[] = [];
    for (const [platform, actions] of Object.entries(rec.platformActions)) {
      const meaningful = actions.filter(
        (a) => !SKIP_ACTIONS.has(String(a.action_type || ''))
      );
      if (meaningful.length > 0) {
        const excerpts = meaningful.map(formatAction).filter(Boolean).slice(-6);
        parts.push(`${platform}: ${excerpts.join('; ')}`);
      }
    }
    return parts.length > 0 ? parts.join('; ') : 'Minor activity.';
  }

  private async maybeBatchCompact(currentRound: number): Promise<void> {
    const compactedRounds = Array.from(this.rounds.keys())
      .sort((a, b) => a - b)
      .filter(
        (rnum) =>
          rnum > this.ancientUpToRound &&
          rnum < currentRound - 2 &&
          this.rounds.get(rnum)!.compactedSummary
      );

    if (compactedRounds.length < this.compactBatchSize) return;

    const toBatch = compactedRounds.slice(0, -2);
    if (toBatch.length === 0) return;

    const individualSummaries = toBatch.map((rnum) => {
      const rec = this.rounds.get(rnum)!;
      return `Round ${rnum + 1} (Day ${rec.simulatedDay}, ${String(rec.simulatedHour).padStart(2, '0')}:00): ${rec.compactedSummary}`;
    });

    const combinedText = [this.ancientSummary, ...individualSummaries].filter(Boolean).join('\n');

    if (this.llm) {
      try {
        const messages = [
          {
            role: 'system',
            content: 'Merge these round summaries into a single coherent narrative paragraph (4-6 sentences). Highlight the main story arcs: how opinions evolved, key arguments that gained traction, market movements, and any turning points. Preserve specific agent names and key quotes.',
          },
          { role: 'user', content: `Merge these summaries:\n\n${combinedText}` },
        ];
        const result: string = await this.llm.chat({ messages, temperature: 0.3 });
        this.ancientSummary = result.trim();
      } catch {
        this.ancientSummary = combinedText.length > 4000 ? combinedText.slice(-4000) : combinedText;
      }
    } else {
      this.ancientSummary = combinedText.length > 4000 ? combinedText.slice(-4000) : combinedText;
    }

    this.ancientUpToRound = toBatch[toBatch.length - 1];
    for (const rnum of toBatch) {
      this.rounds.delete(rnum);
    }
  }
}
