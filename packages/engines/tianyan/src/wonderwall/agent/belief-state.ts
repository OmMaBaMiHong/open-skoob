/**
 * Agent Belief State — tracks evolving opinions, confidence, and trust across rounds.
 * Translated 1:1 from wonderwall/social_agent/belief_state.py (475 lines)
 *
 * Each agent maintains:
 * - positions: topic → stance (-1.0 to +1.0)
 * - confidence: topic → certainty (0.0 to 1.0)
 * - trust: agent_id → trust level (0.0 to 1.0, default 0.5)
 * - exposure_history: set of argument hashes (prevents re-processing)
 *
 * Beliefs update heuristically after each round based on:
 * - Posts the agent read (weighted by trust in author)
 * - Engagement received on own posts (social reinforcement)
 * - Novel arguments encountered (larger impact than repeated ones)
 */
import { createHash } from 'crypto';

// ── Marker for system message injection (same pattern as cross_platform_digest) ──

const BELIEF_STATE_MARKER = '\n\n# YOUR CURRENT BELIEFS AND STANCE';

// ── Private helpers ─────────────────────────────────────────────

function estimateStance(content: string): number | null {
  /** Quick heuristic stance estimation from post content.
   *
   * Returns a float from -1.0 (strongly negative) to 1.0 (strongly positive),
   * or null only for very short / empty content.  This is intentionally simple
   * — keyword matching with a broad fallback — to avoid extra LLM calls.
   */
  const contentLower = content.toLowerCase();

  if (contentLower.trim().length < 3) {
    return null;
  }

  const positiveSignals = [
    'support', 'agree', 'great', 'excellent', 'beneficial', 'important',
    'necessary', 'progress', 'opportunity', 'innovative', 'promising',
    'approve', 'endorse', 'welcome', 'positive', 'good news',
    'well done', 'proud', 'celebrate', 'achievement',
  ];
  const negativeSignals = [
    'oppose', 'disagree', 'terrible', 'harmful', 'dangerous', 'threat',
    'unacceptable', 'disastrous', 'catastrophe', 'fail', 'wrong',
    'corrupt', 'scandal', 'outrage', 'incompetent', 'reckless',
    'protest', 'condemn', 'reject', 'concerned', 'worried',
  ];

  let posCount = 0;
  let negCount = 0;
  for (const w of positiveSignals) {
    if (contentLower.includes(w)) posCount++;
  }
  for (const w of negativeSignals) {
    if (contentLower.includes(w)) negCount++;
  }

  const total = posCount + negCount;
  if (total > 0) {
    return (posCount - negCount) / total;
  }

  // Broad fallback: expanded sentiment words so most real content
  // gets *some* signal rather than being silently dropped.
  const broadPositive = [
    'love', 'like', 'happy', 'hope', 'excited', 'better', 'best',
    'awesome', 'amazing', 'cool', 'nice', 'interesting', 'helpful',
    'thank', 'thanks', 'appreciate', 'win', 'success', 'improve',
    'trust', 'confident', 'optimis', 'encourage', 'empower',
    'brilliant', 'fantastic', 'incredible', 'wonderful',
    'recommend', 'favor', 'advantage', 'benefit', 'gain',
  ];
  const broadNegative = [
    'hate', 'bad', 'sad', 'fear', 'angry', 'worse', 'worst',
    'awful', 'horrible', 'stupid', 'ugly', 'annoying', 'disappoint',
    'frustrat', 'problem', 'issue', 'risk', 'lose', 'loss', 'damage',
    'distrust', 'pessimis', 'discourage', 'alarm',
    'ridiculous', 'absurd', 'pathetic', 'disaster',
    'blame', 'against', 'unfair', 'disadvantage', 'cost',
  ];

  let bp = 0;
  let bn = 0;
  for (const w of broadPositive) {
    if (contentLower.includes(w)) bp++;
  }
  for (const w of broadNegative) {
    if (contentLower.includes(w)) bn++;
  }
  const broadTotal = bp + bn;

  if (broadTotal > 0) {
    // Attenuate broad signal (less confident than primary keywords)
    return 0.6 * (bp - bn) / broadTotal;
  }

  // Final fallback: return a mild neutral signal so the post still
  // participates in belief updates (weighted near zero).  Returning
  // null would skip the post entirely, which is the root cause of
  // beliefs never changing when content doesn't match keywords.
  return 0.0;
}

function contentRelatesToTopic(content: string, topic: string): boolean {
  /** Check if content is related to a topic via keyword overlap.
   *
   * Uses a low bar: any single keyword match counts. For short topics
   * (1-2 words), we also check the whole topic as a substring.
   */
  const contentLower = content.toLowerCase();
  const topicLower = topic.toLowerCase();

  // Direct substring match
  if (topicLower.includes(contentLower) || contentLower.includes(topicLower)) {
    return true;
  }

  // Word-level overlap (include short words like "AI" for topics)
  const topicWords = topicLower.split(/\s+/).filter((w) => w.trim().length > 1);
  if (topicWords.length === 0) {
    return true; // If topic is empty, assume everything relates
  }
  const matches = topicWords.filter((w) => contentLower.includes(w)).length;
  return matches >= 1;
}

function stanceLabel(position: number): string {
  if (position > 0.6) return 'strongly supportive';
  if (position > 0.2) return 'leaning supportive';
  if (position > -0.2) return 'neutral / undecided';
  if (position > -0.6) return 'leaning opposed';
  return 'strongly opposed';
}

function confidenceLabel(confidence: number): string {
  if (confidence > 0.8) return 'very high — firmly held view';
  if (confidence > 0.6) return 'moderate — open to strong arguments';
  if (confidence > 0.4) return 'low — genuinely uncertain';
  return 'very low — actively seeking perspective';
}

// Box-Muller transform for Gaussian random numbers
function gaussianRandom(mean: number, stdDev: number): number {
  let u = 0, v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  const z = Math.sqrt(-2.0 * Math.log(u)) * Math.cos(2.0 * Math.PI * v);
  return z * stdDev + mean;
}

// ── BeliefState class ───────────────────────────────────────────

export class BeliefState {
  /** Mutable belief state for a simulation agent. */

  positions: Map<string, number> = new Map();
  confidence: Map<string, number> = new Map();
  trust: Map<number, number> = new Map();
  exposureHistory: Set<string> = new Set();

  // Cap exposure history to prevent unbounded memory growth
  private static readonly MAX_EXPOSURE_HISTORY = 2000;

  private static readonly STANCE_MAP: Record<string, number> = {
    supportive: 0.6,
    strongly_supportive: 0.9,
    opposing: -0.6,
    strongly_opposing: -0.9,
    neutral: 0.0,
    observer: 0.0,
  };

  // ── Initialization ──────────────────────────────────────────

  static fromProfile(
    agentConfig: Record<string, unknown>,
    topics: string[],
  ): BeliefState {
    /** Create initial beliefs from an agent's simulation config.
     *
     * Args:
     *     agentConfig: Dict with optional keys ``stance``, ``sentiment_bias``.
     *     topics: List of topic strings extracted from the simulation requirement.
     */
    const bs = new BeliefState();
    const stanceStr = (agentConfig.stance as string) ?? 'neutral';
    const sentimentBias = (agentConfig.sentiment_bias as number) ?? 0.0;

    const basePosition = BeliefState.STANCE_MAP[stanceStr] ?? 0.0;

    // Confidence starts moderate; sentiment_bias pushes it higher/lower
    const baseConfidence = Math.min(1.0, Math.max(0.1, 0.4 + Math.abs(sentimentBias) * 0.4));

    for (const topic of topics) {
      // Add small noise so agents aren't identical
      const positionNoise = gaussianRandom(0, 0.15);
      const confidenceNoise = gaussianRandom(0, 0.05);
      bs.positions.set(
        topic,
        Math.max(-1.0, Math.min(1.0, basePosition + sentimentBias * 0.2 + positionNoise)),
      );
      bs.confidence.set(
        topic,
        Math.min(1.0, Math.max(0.1, baseConfidence + confidenceNoise)),
      );
    }

    return bs;
  }

  // ── Update rules (heuristic, no LLM calls) ─────────────────

  updateFromRound(
    postsSeen: Array<Record<string, unknown>>,
    ownEngagement: Record<string, unknown>,
    _roundNum: number,
  ): Record<string, number> {
    /** Update beliefs based on what happened in a round.
     *
     * Args:
     *     postsSeen: List of posts the agent was shown, each with keys:
     *         ``content``, ``author_id``, ``num_likes``, ``num_dislikes``.
     *     ownEngagement: Dict with keys ``likes_received``, ``dislikes_received``
     *         for posts the agent created this round.
     *     roundNum: Current round number (used for decay).
     *
     * Returns:
     *     Dict mapping topic → position delta for this round.
     */
    const deltas: Record<string, number> = {};

    // --- Process posts the agent read ---
    for (const post of postsSeen) {
      const content = (post.content as string) ?? '';
      const authorId = post.author_id as number | undefined;
      if (!content) continue;

      const contentHash = createHash('md5').update(content).digest('hex').substring(0, 12);
      const isNovel = !this.exposureHistory.has(contentHash);
      this.exposureHistory.add(contentHash);

      // Evict oldest entries if over cap (set is unordered, but hash
      // collisions make this a rough FIFO — good enough for dedup)
      if (this.exposureHistory.size > BeliefState.MAX_EXPOSURE_HISTORY) {
        const toRemove = Array.from(this.exposureHistory).slice(0, 500);
        for (const h of toRemove) {
          this.exposureHistory.delete(h);
        }
      }

      // Estimate post stance from simple sentiment heuristic
      const postStance = estimateStance(content);
      if (postStance === null) continue;

      // Trust weight for author (default 0.5 for unknown)
      const authorTrust = authorId !== undefined ? (this.trust.get(authorId) ?? 0.5) : 0.5;

      // Social proof: posts with more likes carry more weight
      const likes = (post.num_likes as number) ?? 0;
      const socialWeight = Math.min(1.0, 0.3 + likes * 0.07);

      // Novelty amplifier: first time seeing an argument has 2x impact
      const noveltyMult = isNovel ? 1.5 : 0.5;

      for (const [topic, currentPos] of this.positions) {
        // Only update if the post seems related to the topic
        if (!contentRelatesToTopic(content, topic)) continue;

        const currentConf = this.confidence.get(topic) ?? 0.5;

        // Nudge = direction * trust * social_proof * novelty / confidence
        // High-confidence agents resist change; low-confidence agents are swayed
        const resistance = 0.3 + currentConf * 0.7; // 0.3 to 1.0
        const nudge =
          ((postStance - currentPos) *
            authorTrust *
            socialWeight *
            noveltyMult *
            0.08) / // base learning rate
          resistance;

        this.positions.set(topic, Math.max(-1.0, Math.min(1.0, currentPos + nudge)));
        deltas[topic] = (deltas[topic] ?? 0.0) + nudge;
      }
    }

    // --- Process engagement on own posts ---
    const likesReceived = (ownEngagement.likes_received as number) ?? 0;
    const dislikesReceived = (ownEngagement.dislikes_received as number) ?? 0;

    if (likesReceived > 0 || dislikesReceived > 0) {
      for (const [topic] of this.positions) {
        const currentConf = this.confidence.get(topic) ?? 0.5;
        if (likesReceived > dislikesReceived) {
          // Social reinforcement: increase confidence
          const boost = Math.min(0.15, (likesReceived - dislikesReceived) * 0.03);
          this.confidence.set(topic, Math.min(1.0, currentConf + boost));
        } else if (dislikesReceived > likesReceived) {
          // Social pushback: decrease confidence (not position)
          const drop = Math.min(0.15, (dislikesReceived - likesReceived) * 0.03);
          this.confidence.set(topic, Math.max(0.1, currentConf - drop));
        }
      }
    }

    return deltas;
  }

  updateTrust(otherAgentId: number, action: string): void {
    /** Update trust toward another agent based on an interaction.
     *
     * Args:
     *     otherAgentId: The agent being interacted with.
     *     action: One of ``like``, ``dislike``, ``follow``, ``unfollow``, ``mute``.
     */
    const current = this.trust.get(otherAgentId) ?? 0.5;
    const adjustments: Record<string, number> = {
      like: 0.05,
      dislike: -0.05,
      follow: 0.10,
      unfollow: -0.10,
      mute: -0.20,
    };
    const delta = adjustments[action] ?? 0.0;
    this.trust.set(otherAgentId, Math.max(0.0, Math.min(1.0, current + delta)));
  }

  // ── Prompt generation ───────────────────────────────────────

  toPromptText(): string {
    /** Convert belief state to natural language for LLM prompt injection. */
    if (this.positions.size === 0) {
      return '';
    }

    const lines: string[] = [];
    lines.push('# YOUR CURRENT BELIEFS AND STANCE');
    lines.push(
      'These reflect your evolving understanding based on what you\'ve ' +
      'observed and experienced. Let them guide (but not rigidly dictate) ' +
      'your actions.',
    );
    lines.push('');

    for (const [topic, position] of this.positions) {
      const conf = this.confidence.get(topic) ?? 0.5;
      const sLabel = stanceLabel(position);
      const cLabel = confidenceLabel(conf);
      lines.push(
        `- On **${topic}**: You are ${sLabel} ` +
        `(confidence: ${cLabel})`,
      );
    }

    // Add trusted/distrusted agents if any non-default
    const trusted = Array.from(this.trust.entries())
      .filter(([, t]) => t > 0.7)
      .slice(0, 5);
    const distrusted = Array.from(this.trust.entries())
      .filter(([, t]) => t < 0.3)
      .slice(0, 5);

    if (trusted.length > 0) {
      lines.push('');
      lines.push(
        'You tend to trust these users\' perspectives: ' +
        trusted.map(([aid]) => `Agent_${aid}`).join(', '),
      );
    }
    if (distrusted.length > 0) {
      lines.push(
        'You tend to be skeptical of these users: ' +
        distrusted.map(([aid]) => `Agent_${aid}`).join(', '),
      );
    }

    return lines.join('\n');
  }

  // ── Serialization ───────────────────────────────────────────

  toDict(): Record<string, unknown> {
    return {
      positions: Object.fromEntries(this.positions),
      confidence: Object.fromEntries(this.confidence),
      trust: Object.fromEntries(
        Array.from(this.trust.entries()).map(([k, v]) => [String(k), v]),
      ),
      exposure_count: this.exposureHistory.size,
    };
  }

  static fromDict(data: Record<string, unknown>): BeliefState {
    const bs = new BeliefState();
    const positions = data.positions as Record<string, number> | undefined;
    if (positions) {
      for (const [k, v] of Object.entries(positions)) {
        bs.positions.set(k, v);
      }
    }
    const confidence = data.confidence as Record<string, number> | undefined;
    if (confidence) {
      for (const [k, v] of Object.entries(confidence)) {
        bs.confidence.set(k, v);
      }
    }
    const trust = data.trust as Record<string, number> | undefined;
    if (trust) {
      for (const [k, v] of Object.entries(trust)) {
        bs.trust.set(Number(k), v);
      }
    }
    // exposure_history is not persisted for size
    return bs;
  }
}

// ── Marker-based system message injection ──────────────────────

export function injectBeliefContext(agent: any, beliefText: string): void {
  /** Inject belief state into an agent's system message.
   *
   * Follows the same pattern as ``inject_cross_platform_context``: appends
   * (or replaces) a marked section at the end of ``agent.systemMessage``.
   */
  let content: string = agent.systemMessage ?? '';

  // Remove previous belief section if present
  const markerPos = content.indexOf(BELIEF_STATE_MARKER);
  if (markerPos !== -1) {
    // Find the next section marker (cross-platform or end)
    const nextMarker = content.indexOf('\n\n# ', markerPos + BELIEF_STATE_MARKER.length);
    if (nextMarker !== -1) {
      content = content.substring(0, markerPos) + content.substring(nextMarker);
    } else {
      content = content.substring(0, markerPos);
    }
  }

  agent.systemMessage = content + '\n\n' + beliefText;
}

export function clearBeliefContext(agent: any): void {
  /** Remove the belief state section from an agent's system message. */
  let content: string = agent.systemMessage ?? '';
  const markerPos = content.indexOf(BELIEF_STATE_MARKER);
  if (markerPos !== -1) {
    const nextMarker = content.indexOf('\n\n# ', markerPos + BELIEF_STATE_MARKER.length);
    if (nextMarker !== -1) {
      agent.systemMessage = content.substring(0, markerPos) + content.substring(nextMarker);
    } else {
      agent.systemMessage = content.substring(0, markerPos);
    }
  }
}

// ── Topic extraction ───────────────────────────────────────────

export async function extractTopicsFromRequirement(
  simulationRequirement: string,
  llmChat?: (opts: { messages: Array<{ role: string; content: string }>; temperature: number; maxTokens?: number }) => Promise<string>,
): Promise<string[]> {
  /** Extract key debate topics from a simulation requirement.
   *
   * Tries LLM extraction first (precise, deduplicated), falls back to
   * simple keyword extraction if the LLM is unavailable.
   *
   * Returns 2-4 topic strings that agents can hold positions on.
   */

  // Try LLM extraction
  if (llmChat) {
    try {
      const result = await llmChat({
        messages: [
          {
            role: 'system',
            content:
              'Extract 2-4 key DEBATE TOPICS from a simulation requirement. ' +
              'Each topic should be a short phrase (2-5 words) that people ' +
              'can have a stance on (supportive, neutral, opposed). ' +
              'Return ONLY a JSON array of strings, nothing else. ' +
              'Example: ["AI regulation", "tech industry self-governance", "data privacy"]',
          },
          { role: 'user', content: simulationRequirement },
        ],
        temperature: 0.1,
      });

      // Parse JSON array from response (might have markdown wrapping)
      const match = result.match(/\[.*\]/s);
      if (match) {
        const topics = JSON.parse(match[0]);
        if (Array.isArray(topics) && topics.length >= 2) {
          // Deduplicate and clean
          const seen = new Set<string>();
          const clean: string[] = [];
          for (const t of topics) {
            const s = String(t).trim();
            if (!seen.has(s.toLowerCase()) && s.length > 3) {
              seen.add(s.toLowerCase());
              clean.push(s);
            }
          }
          if (clean.length > 0) {
            return clean;
          }
        }
      }
    } catch {
      // Fall through to fallback
    }
  }

  // Fallback: simple extraction
  const stopwords = new Set([
    'the', 'a', 'an', 'is', 'are', 'of', 'to', 'in', 'for', 'and', 'or',
    'on', 'at', 'by', 'how', 'what', 'will', 'this', 'that', 'with',
    'simulate', 'simulation', 'predict', 'reaction', 'focus', 'public',
  ]);
  const words = simulationRequirement.split(/\s+/);
  const contentWords = words
    .map((w) => w.replace(/[.,;:!?"'()\[\]{}]/g, ''))
    .filter((w) => !stopwords.has(w.toLowerCase()) && w.length > 3);

  // Take first 3 unique content words as topic proxies
  const seen = new Set<string>();
  const topics: string[] = [];
  for (const w of contentWords) {
    if (!seen.has(w.toLowerCase())) {
      seen.add(w.toLowerCase());
      topics.push(w);
    }
  }
  return topics.length > 0 ? topics.slice(0, 4) : [simulationRequirement.substring(0, 50)];
}