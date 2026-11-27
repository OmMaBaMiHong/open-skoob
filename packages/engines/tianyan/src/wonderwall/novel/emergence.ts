import { z } from 'zod';

// ---------------------------------------------------------------------------
// 移植自 core/src/tianyan/emergence.ts（4 规则 + review 流程）。
// 天衍侧独立类型（不依赖 core），Phase 3 默认仅启用 character 规则。
// ---------------------------------------------------------------------------

const ThresholdEvidenceSchema = z
  .object({
    metric: z.string().min(1),
    operator: z.literal('>='),
    threshold: z.number().finite(),
    observed: z.number().finite(),
  })
  .strict();

const CandidateBaseSchema = z
  .object({
    id: z.string().min(1),
    runId: z.string().min(1),
    round: z.number().int().min(0),
    status: z.literal('proposed'),
    metricSnapshotId: z.string().min(1),
    evidenceEventIds: z.array(z.string().min(1)).min(1),
    thresholds: z.array(ThresholdEvidenceSchema).min(1),
    confidence: z.number().min(0).max(1),
    title: z.string().min(1),
    rationale: z.string().min(1),
    risk: z.string().min(1),
  });

const CharacterCandidateSchema = CandidateBaseSchema.extend({
  type: z.literal('character'),
  rule: z.literal('bridge_broker'),
  subjectAgentIds: z.array(z.string().min(1)).min(1),
  suggestedRole: z.enum(['broker', 'informant']),
}).strict();

const FactionCandidateSchema = CandidateBaseSchema.extend({
  type: z.literal('faction'),
  rule: z.literal('cohesive_community'),
  communityId: z.string().min(1),
  memberIds: z.array(z.string().min(1)).min(2),
}).strict();

const PlotCandidateSchema = CandidateBaseSchema.extend({
  type: z.literal('plot'),
  rule: z.enum(['polarization_conflict', 'suppression_pressure']),
  pressure: z.enum(['polarization', 'suppression']),
  subjectAgentIds: z.array(z.string().min(1)),
}).strict();

export const EmergenceCandidateSchema = z.discriminatedUnion('type', [
  CharacterCandidateSchema,
  FactionCandidateSchema,
  PlotCandidateSchema,
]);
export type EmergenceCandidate = z.infer<typeof EmergenceCandidateSchema>;

export const EmergenceReviewSchema = z
  .object({
    id: z.string().min(1),
    runId: z.string().min(1),
    round: z.number().int().min(0),
    candidateId: z.string().min(1),
    decision: z.enum(['accepted', 'rejected']),
    reviewerId: z.string().min(1),
    reason: z.string().min(1),
    occurredAt: z.string().datetime(),
  })
  .strict();
export type EmergenceReview = z.infer<typeof EmergenceReviewSchema>;

export const EmergencePublicationSchema = z
  .object({
    artifactRefs: z.array(z.string().min(1)).min(1),
  })
  .strict();
export type EmergencePublication = z.infer<typeof EmergencePublicationSchema>;

export interface EmergenceAcceptanceAdapter {
  applyAcceptedCandidate(
    candidate: EmergenceCandidate,
    review: EmergenceReview,
  ): Promise<unknown>;
}

export interface EmergenceReviewResult {
  readonly candidate: EmergenceCandidate;
  readonly review: EmergenceReview;
  readonly publication: EmergencePublication | null;
}

export type EmergenceRule =
  | 'bridge_broker'
  | 'cohesive_community'
  | 'polarization_conflict'
  | 'suppression_pressure';

export const CHARACTER_ONLY_RULES: readonly EmergenceRule[] = ['bridge_broker'];

// ---------------------------------------------------------------------------
// 天衍侧轻量状态/指标形态（与 core social-model 字段对齐）
// ---------------------------------------------------------------------------

export interface EmergenceAgent {
  id: string;
  factionId?: string | null;
}

export interface EmergenceCommunity {
  id: string;
  name: string;
  memberIds: string[];
}

export interface EmergencePost {
  id: string;
  authorId: string;
  communityId?: string | null;
}

export interface EmergenceEvent {
  id: string;
  action: string;
  actorId: string;
  targetType: string;
  targetId: string | null;
  visibility: { scope: string; communityId?: string | null };
}

export interface SocialSimulationState {
  runId: string;
  round: number;
  agents: EmergenceAgent[];
  communities: EmergenceCommunity[];
  posts: EmergencePost[];
  events: EmergenceEvent[];
}

export interface SocialMetricsSnapshot {
  runId: string;
  round: number;
  bridgeCentrality: Array<{ agentId: string; score: number }>;
  communityCohesion: Array<{ communityId: string; cohesion: number; memberCount: number }>;
  polarization: { status: 'available' | 'unavailable'; score: number };
  suppression: Array<{ agentId: string; score: number; uniqueSuppressorCount: number }>;
}

export const BRIDGE_THRESHOLD = 0.5;
export const COHESION_THRESHOLD = 0.7;
export const COMMUNITY_MEMBER_THRESHOLD = 3;
export const POLARIZATION_THRESHOLD = 0.6;
export const SUPPRESSION_THRESHOLD = 0.6;

// ---------------------------------------------------------------------------
// 候选生成
// ---------------------------------------------------------------------------

export function generateEmergenceCandidates(input: {
  readonly metricSnapshotId: string;
  readonly metrics: SocialMetricsSnapshot;
  readonly socialState: SocialSimulationState;
  readonly enabledRules?: readonly EmergenceRule[];
}): EmergenceCandidate[] {
  const { metricSnapshotId, metrics, socialState } = input;
  const enabled = new Set(input.enabledRules ?? CHARACTER_ONLY_RULES);
  if (metrics.runId !== socialState.runId) {
    throw new Error(`Metric run ${metrics.runId} does not match social run ${socialState.runId}.`);
  }
  if (metrics.round !== socialState.round) {
    throw new Error(`Metric round ${metrics.round} does not match social round ${socialState.round}.`);
  }
  const candidates: EmergenceCandidate[] = [];

  if (enabled.has('bridge_broker')) {
    for (const bridge of metrics.bridgeCentrality.filter(
      (entry) => entry.score >= BRIDGE_THRESHOLD,
    )) {
      assertAgent(socialState, bridge.agentId, 'bridge centrality');
      const evidenceEventIds = socialState.events
        .filter(
          (event) =>
            event.actorId === bridge.agentId ||
            (event.targetType === 'agent' && event.targetId === bridge.agentId),
        )
        .map((event) => event.id);
      requireEvidence('bridge_broker', bridge.agentId, evidenceEventIds);
      candidates.push(
        EmergenceCandidateSchema.parse({
          id: `emergence-${metricSnapshotId}-character-${bridge.agentId}`,
          runId: metrics.runId,
          round: metrics.round,
          status: 'proposed',
          type: 'character',
          rule: 'bridge_broker',
          metricSnapshotId,
          subjectAgentIds: [bridge.agentId],
          suggestedRole: 'broker',
          evidenceEventIds,
          thresholds: [
            { metric: 'bridge_centrality', operator: '>=', threshold: BRIDGE_THRESHOLD, observed: bridge.score },
          ],
          confidence: bridge.score,
          title: `${bridge.agentId} intermediary candidate`,
          rationale: `Normalized Brandes bridge centrality ${bridge.score} crossed ${BRIDGE_THRESHOLD}.`,
          risk: 'High bridge centrality can also reflect a temporary routing artifact; author review is required.',
        }),
      );
    }
  }

  if (enabled.has('cohesive_community')) {
    for (const cohesion of metrics.communityCohesion.filter(
      (entry) =>
        entry.cohesion >= COHESION_THRESHOLD && entry.memberCount >= COMMUNITY_MEMBER_THRESHOLD,
    )) {
      const community = socialState.communities.find((c) => c.id === cohesion.communityId);
      if (!community) {
        throw new Error(`Cohesion metric cites unknown community ${cohesion.communityId}.`);
      }
      if (community.memberIds.length !== cohesion.memberCount) {
        throw new Error(`Cohesion member count for ${community.id} does not match social state.`);
      }
      const evidenceEventIds = socialState.events
        .filter((event) => eventReferencesCommunity(socialState, event, community.id))
        .map((event) => event.id);
      requireEvidence('cohesive_community', community.id, evidenceEventIds);
      candidates.push(
        EmergenceCandidateSchema.parse({
          id: `emergence-${metricSnapshotId}-faction-${community.id}`,
          runId: metrics.runId,
          round: metrics.round,
          status: 'proposed',
          type: 'faction',
          rule: 'cohesive_community',
          metricSnapshotId,
          communityId: community.id,
          memberIds: community.memberIds,
          evidenceEventIds,
          thresholds: [
            { metric: 'community_cohesion', operator: '>=', threshold: COHESION_THRESHOLD, observed: cohesion.cohesion },
            { metric: 'community_member_count', operator: '>=', threshold: COMMUNITY_MEMBER_THRESHOLD, observed: cohesion.memberCount },
          ],
          confidence: cohesion.cohesion,
          title: `${community.name} faction candidate`,
          rationale: `Community cohesion ${cohesion.cohesion} with ${cohesion.memberCount} members crossed both faction thresholds.`,
          risk: 'Online cohesion may be situational and does not prove a durable in-world organization.',
        }),
      );
    }
  }

  if (
    enabled.has('polarization_conflict') &&
    metrics.polarization.status === 'available' &&
    metrics.polarization.score >= POLARIZATION_THRESHOLD
  ) {
    const evidence = eventsWithFactionPosts(socialState);
    requireEvidence('polarization_conflict', 'network', evidence.eventIds);
    candidates.push(
      EmergenceCandidateSchema.parse({
        id: `emergence-${metricSnapshotId}-plot-polarization`,
        runId: metrics.runId,
        round: metrics.round,
        status: 'proposed',
        type: 'plot',
        rule: 'polarization_conflict',
        pressure: 'polarization',
        metricSnapshotId,
        subjectAgentIds: evidence.agentIds,
        evidenceEventIds: evidence.eventIds,
        thresholds: [
          { metric: 'polarization', operator: '>=', threshold: POLARIZATION_THRESHOLD, observed: metrics.polarization.score },
        ],
        confidence: metrics.polarization.score,
        title: 'Faction split or conflict candidate',
        rationale: `Faction sentiment distance ${metrics.polarization.score} crossed ${POLARIZATION_THRESHOLD}.`,
        risk: 'Polarized language may not become physical conflict without a world-level trigger.',
      }),
    );
  }

  if (enabled.has('suppression_pressure')) {
    for (const suppression of metrics.suppression.filter(
      (entry) => entry.score >= SUPPRESSION_THRESHOLD,
    )) {
      assertAgent(socialState, suppression.agentId, 'suppression');
      const evidenceEventIds = socialState.events
        .filter((event) => eventSuppressesAgent(socialState, event, suppression.agentId))
        .map((event) => event.id);
      requireEvidence('suppression_pressure', suppression.agentId, evidenceEventIds);
      candidates.push(
        EmergenceCandidateSchema.parse({
          id: `emergence-${metricSnapshotId}-plot-suppression-${suppression.agentId}`,
          runId: metrics.runId,
          round: metrics.round,
          status: 'proposed',
          type: 'plot',
          rule: 'suppression_pressure',
          pressure: 'suppression',
          metricSnapshotId,
          subjectAgentIds: [suppression.agentId],
          evidenceEventIds,
          thresholds: [
            { metric: 'suppression', operator: '>=', threshold: SUPPRESSION_THRESHOLD, observed: suppression.score },
          ],
          confidence: suppression.score,
          title: `${suppression.agentId} censorship pressure candidate`,
          rationale: `${suppression.uniqueSuppressorCount} unique suppressors produced score ${suppression.score}.`,
          risk: 'Reports and mutes can be moderation noise; author review must establish narrative causality.',
        }),
      );
    }
  }

  return candidates;
}

export async function applyEmergenceReview(input: {
  readonly candidate: EmergenceCandidate;
  readonly review: EmergenceReview;
  readonly adapter?: EmergenceAcceptanceAdapter;
}): Promise<EmergenceReviewResult> {
  const candidate = EmergenceCandidateSchema.parse(input.candidate);
  const review = EmergenceReviewSchema.parse(input.review);
  if (review.runId !== candidate.runId || review.round !== candidate.round) {
    throw new Error(`Review ${review.id} does not match candidate run and round.`);
  }
  if (review.candidateId !== candidate.id) {
    throw new Error(`Review ${review.id} targets ${review.candidateId}, not ${candidate.id}.`);
  }
  if (review.decision === 'rejected') {
    return { candidate, review, publication: null };
  }
  if (!input.adapter) {
    throw new Error('An emergence acceptance adapter is required for accepted reviews.');
  }
  const publication = EmergencePublicationSchema.parse(
    await input.adapter.applyAcceptedCandidate(candidate, review),
  );
  return { candidate, review, publication };
}

// ---------------------------------------------------------------------------
// 内部辅助（与 core 移植语义一致）
// ---------------------------------------------------------------------------

function assertAgent(state: SocialSimulationState, agentId: string, metric: string): void {
  if (!state.agents.some((agent) => agent.id === agentId)) {
    throw new Error(`${metric} cites unknown agent ${agentId}.`);
  }
}

function requireEvidence(rule: string, subject: string, eventIds: readonly string[]): void {
  if (eventIds.length === 0) {
    throw new Error(`${rule} candidate ${subject} has no social event evidence.`);
  }
}

function eventReferencesCommunity(
  state: SocialSimulationState,
  event: EmergenceEvent,
  communityId: string,
): boolean {
  if (event.targetType === 'community' && event.targetId === communityId) return true;
  if (event.visibility.scope === 'community' && event.visibility.communityId === communityId) {
    return true;
  }
  if (event.targetType !== 'post' || event.targetId === null) return false;
  return state.posts.some((post) => post.id === event.targetId && post.communityId === communityId);
}

function eventsWithFactionPosts(
  state: SocialSimulationState,
): { eventIds: string[]; agentIds: string[] } {
  const agents = new Map(state.agents.map((agent) => [agent.id, agent]));
  const posts = new Map(state.posts.map((post) => [post.id, post]));
  const eventIds: string[] = [];
  const agentIds = new Set<string>();
  for (const event of state.events) {
    if (event.targetType !== 'post' || event.targetId === null) continue;
    const post = posts.get(event.targetId);
    if (!post || !agents.get(post.authorId)?.factionId) continue;
    eventIds.push(event.id);
    agentIds.add(post.authorId);
  }
  return { eventIds, agentIds: [...agentIds] };
}

function eventSuppressesAgent(
  state: SocialSimulationState,
  event: EmergenceEvent,
  agentId: string,
): boolean {
  if (event.action === 'mute' && event.targetType === 'agent' && event.targetId === agentId) {
    return true;
  }
  if (event.action !== 'report_post' || event.targetType !== 'post' || event.targetId === null) {
    return false;
  }
  return state.posts.some((post) => post.id === event.targetId && post.authorId === agentId);
}
