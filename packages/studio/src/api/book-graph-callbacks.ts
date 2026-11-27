import { normalizeSimulationMaterial, type SimulationMaterial } from "@skoob/engine-contracts";
import type { TianyanEngine } from "@skoob/tianyan";

type GraphBuilder = TianyanEngine["graphBuilder"];
type Participant = Readonly<Record<string, unknown>>;
export interface BookGraphCallbackOptions {
  readonly signal?: AbortSignal;
  readonly assertActive?: () => void | Promise<void>;
  readonly participants?: readonly Participant[] | (() => readonly Participant[]);
  readonly runId?: string | (() => string);
}
interface BookGraphCallbackDeps {
  readonly readGraphId: () => Promise<string>;
  readonly getGraphBuilder: () => Promise<GraphBuilder>;
}

const participantUid = (record: Participant) => typeof record.agent_uid === "string" ? record.agent_uid : typeof record.uid === "string" ? record.uid : undefined;

/** One book and one simulation share a round read; graph IDs from runtime actions are never authority. */
export function createBookGraphCallbacks(deps: BookGraphCallbackDeps, options: BookGraphCallbackOptions = {}) {
  const participants = () => typeof options.participants === "function" ? options.participants() : options.participants ?? [];
  const runId = () => typeof options.runId === "function" ? options.runId() : options.runId;
  const active = async () => { options.signal?.throwIfAborted(); await options.assertActive?.(); options.signal?.throwIfAborted(); };
  let graphContext: Promise<{ graphId: string; graph: GraphBuilder }> | undefined;
  const context = async () => {
    if (!graphContext) {
      const pending = Promise.all([deps.readGraphId(), deps.getGraphBuilder()]).then(([graphId, graph]) => ({ graphId, graph }));
      graphContext = pending;
      void pending.catch(() => { if (graphContext === pending) graphContext = undefined; });
    }
    return graphContext;
  };
  let cachedRound = "";
  let roundRead: Promise<{ relations: Awaited<ReturnType<GraphBuilder["getAgentRelations"]>>; events: Awaited<ReturnType<GraphBuilder["getAgentEvents"]>> }> | undefined;
  const resolve = async (graph: GraphBuilder, graphId: string, name: string, uid?: string) => {
    const candidates = participants().filter(record => uid ? participantUid(record) === uid : record.name === name);
    if (candidates.length === 1 && participantUid(candidates[0]!)) return { uid: participantUid(candidates[0]!)!, name: String(candidates[0]!.name ?? name) };
    if (candidates.length > 1 && !uid) throw new Error(`本轮同名实体「${name}」需要 UID 才能定位`);
    const profiles = await graph.readAgentProfiles({ graphId, ...(uid ? { agentUids: [uid] } : { names: [name] }) });
    await active();
    if (profiles.length > 1) throw new Error(`本书同名实体「${name}」需要确认身份`);
    const profile = profiles[0];
    return profile ? { uid: profile.uid, name: profile.name } : { uid, name };
  };

  return {
    readGraphId: deps.readGraphId,
    graphRecorder: async (input: {
      graphId: string; agentName: string; agentUid?: string; actionType: string; content?: string;
      targets?: readonly string[]; targetUids?: readonly string[]; round: number;
      entityState?: Record<string, unknown>; material?: SimulationMaterial;
    }): Promise<void> => {
      await active();
      const { graphId, graph } = await context();
      await active();
      if (!graphId) return;
      const actor = await resolve(graph, graphId, input.agentName, input.agentUid ?? input.material?.character.uid);
      const targetUids = new Set(input.targetUids ?? []);
      const unresolvedTargets: string[] = [];
      if (!input.targetUids) for (const target of input.targets ?? []) {
        // Simulation target_ids refer to participants, not arbitrary global graph names.
        const candidate = participants().find(record => String(record.agent_id ?? "") === target || participantUid(record) === target);
        const identity = await resolve(graph, graphId, candidate ? String(candidate.name ?? target) : target, candidate ? participantUid(candidate) : undefined);
        if (identity.uid) targetUids.add(identity.uid); else unresolvedTargets.push(identity.name);
      }
      await active();
      await graph.recordAgentActivity({ ...input, graphId, agentUid: actor.uid,
        targets: unresolvedTargets, targetUids: [...targetUids],
        material: normalizeSimulationMaterial({ ...input.material,
          character: { ...input.material?.character, name: actor.name, ...(actor.uid ? { uid: actor.uid } : {}) },
          source: { ...input.material?.source, graphId, ...(runId() ? { runId: runId() } : {}) },
        }, {
          dialogue: input.content, character: { name: actor.name, ...(actor.uid ? { uid: actor.uid } : {}) },
          source: { graphId, ...(runId() ? { runId: runId() } : {}), round: input.round, actionType: input.actionType },
        }), signal: options.signal, assertActive: options.assertActive });
      // An already-sent write may finish while pausing; later writes must not begin.
      await active();
      roundRead = undefined;
      if (input.content?.trim()) {
        await graph.enhanceAgentProfile(graphId, { uid: actor.uid, name: actor.name,
          event: `R${input.round}:${input.actionType} ${input.content.slice(0, 60)}`,
          signal: options.signal, assertActive: options.assertActive });
        await active();
      }
      if (input.content?.trim() || input.targets?.length || targetUids.size) {
        await graph.appendAgentMemory(graphId, { uid: actor.uid, name: actor.name,
          memory: input.content?.trim() ? `R${input.round} ${input.actionType}: ${input.content.slice(0, 120)}` : `R${input.round} 与 ${input.targets?.join("、") ?? [...targetUids].join("、")} 互动(${input.actionType})`,
          signal: options.signal, assertActive: options.assertActive });
      }
    },
    graphReader: async (_runtimeGraphId: string, agentName: string, round: number, agentUid?: string): Promise<string> => {
      await active();
      const { graphId, graph } = await context();
      await active();
      if (!graphId) return "";
      const actor = await resolve(graph, graphId, agentName, agentUid);
      await active();
      const uids = [...new Set([...participants().map(participantUid).filter((value): value is string => Boolean(value)), ...(actor.uid ? [actor.uid] : [])])];
      let relations: Awaited<ReturnType<GraphBuilder["getAgentRelations"]>> = [];
      let events: Awaited<ReturnType<GraphBuilder["getAgentEvents"]>> = [];
      if (uids.length) {
        const key = JSON.stringify([graphId, round, runId(), uids]);
        if (key !== cachedRound || !roundRead) {
          cachedRound = key;
          roundRead = Promise.all([
            graph.getAgentRelations({ graphId, agentUids: uids }),
            graph.getAgentEvents({ graphId, agentUids: uids, ...(runId() ? { runId: runId() } : {}), round }),
          ]).then(([relations, events]) => ({ relations, events }));
        }
        const currentRead = roundRead;
        try { ({ relations, events } = await currentRead); }
        catch (error) { if (roundRead === currentRead) roundRead = undefined; throw error; }
      }
      await active();
      const relationLines = relations.filter(relation => relation.uid === actor.uid).map(relation => `- 与 ${relation.target}: ${relation.relation}`);
      const eventLines = events.map(event => `[轮${event.round}]${event.name} ${event.action}: ${event.content}`);
      // Legacy graph-only identities stay book-local until a roster UID has been reconciled.
      if (!actor.uid) {
        const [legacyRelations, legacyEvents] = await Promise.all([graph.getNodeRelations(graphId, actor.name), graph.getNodeEvents(graphId, actor.name)]);
        await active();
        relationLines.push(...legacyRelations.map(relation => `- 与 ${relation.target}: ${relation.relation}`));
        eventLines.push(...legacyEvents.map(event => `[轮${event.round}]${actor.name} ${event.action}: ${event.content}`));
      }
      if (!relationLines.length && !eventLines.length) return "";
      return ["## 图谱世界(动态)", ...(relationLines.length ? ["你的关系(图谱):", ...relationLines] : []),
        ...(eventLines.length ? ["最近事件(图谱时间线):", ...eventLines] : [])].join("\n");
    },
  };
}
