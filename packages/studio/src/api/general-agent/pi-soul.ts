import { SoulEngine, withoutUnscopedDream, createSoulSequenceProvider, type AgentMessageInput, type SoulHost } from "@skoob/core";
import { AgentMemoryStore, bookOwnerId, bookRole, botCanAccessBook, getAgent, readUserAvatar, GeneralAgentError, SoulBookBindings, runWithBotBooks,
  type DatabasePool, type GeneralAgentStore, type GeneralRunLease, type SkillLoader } from "@skoob/core/db";
import { readAgentSkillAssetIds, SOUL_AUTOMATIC_BOT_WEIGHT, type SoulMemoryContextRef, type SoulSubjectRef } from "@skoob/engine-contracts";
import { assertAgentAccessForUser } from "../resource-access.js";
import { freezePiPersonaGrowth, recordPiPersonaGrowth, type PiPersonaGrowthTarget } from "./pi-persona-growth.js";

interface FrozenBot {
  subject: SoulSubjectRef;
  contextRef?: SoulMemoryContextRef;
  name: string;
  systemPrompt: string;
  scopedDreams?: true;
  experienceRevisions: readonly string[];
  growth?: PiPersonaGrowthTarget;
}

function directed(input: AgentMessageInput): boolean {
  return Boolean(input.workTeam || input.theater || input.binding || input.bookContext
    || input.officialPersonaId || input.selectedAgentAssetIds.length
    || input.capabilityRefs.some(ref => ["persona", "user-agent", "book-agent", "book-team", "template", "template-resource"].includes(ref.kind)));
}

export class PiSoulRuntime {
  readonly engine: SoulEngine;
  private readonly bindings: SoulBookBindings;
  private promotionCursor = "0";
  private nextPromotionScan = 0;

  constructor(readonly pool: DatabasePool, root: string, private readonly store: GeneralAgentStore,
    private readonly skills: SkillLoader, private readonly notify: () => void) {
    this.bindings = new SoulBookBindings(pool);
    const host: SoulHost = {
      automaticPromotion: true,
      identity: (ownerId, subject) => this.identity(ownerId, subject),
      inspect: async () => {
        const [tasks, feedback] = await Promise.all([
          pool.query<{ available: boolean }>("SELECT to_regclass('agent_run') IS NOT NULL AND to_regclass('agent_input') IS NOT NULL AS available"),
          AgentMemoryStore.hasRevisionStorage(pool),
        ]);
        return { engine: "pi", scheduler: "super-agent", host: "studio/general-agent",
          tools: ["read_attachment", "load_skill"], durableTasks: tasks.rows[0]?.available === true, feedback };
      },
      bookBindings: (ownerId, subject) => this.allowedBooks(ownerId, subject),
      memoryScope: async (ownerId, subject, contextRef) => {
        if (!contextRef) return { ownerId, domain: "user", domainId: ownerId, branchKey: "main" };
        if (contextRef.kind === "book") {
          if (!(await this.allowedBooks(ownerId, subject)).includes(contextRef.bookId)) {
            throw new GeneralAgentError("SOUL_BOOK_NOT_BOUND", "当前 Bot 未绑定这本小说。", 403);
          }
          const role = await bookRole(contextRef.bookId, ownerId);
          const bookOwner = role && await bookOwnerId(contextRef.bookId);
          if (bookOwner && (role === "owner" || role === "co_creator")) return { ownerId: bookOwner, domain: "book", domainId: contextRef.bookId, branchKey: "main" };
        }
        if (contextRef.kind === "work-team-task") {
          return { ownerId, domain: "task", domainId: `work-team:${contextRef.taskId}`, branchKey: "main" };
        }
        if (contextRef.kind === "general-run") {
          return { ownerId, domain: "task", domainId: `general-run:${contextRef.runId}`, branchKey: "main" };
        }
        throw new GeneralAgentError("SOUL_SCOPE_UNAVAILABLE", "原范围的灵魂记忆不可读取。", 403);
      },
    };
    this.engine = new SoulEngine(pool, createSoulSequenceProvider(root), host);
  }

  private async identity(ownerId: string, subject: SoulSubjectRef) {
    if (subject.namespace === "user_assistant") {
      const avatar = await readUserAvatar(ownerId);
      if (!avatar || avatar.uid !== subject.uid) throw new GeneralAgentError("SOUL_NOT_FOUND", "原化身不存在或不可读取", 404);
      const anchors = { name: avatar.name, persona: avatar.persona, bio: avatar.bio, behavior: avatar.style };
      return { name: avatar.name, persona: avatar.persona, kind: "user" as const, sourceRef: `user_assistant:${avatar.uid}`,
        revision: avatar.updatedAt, protectedAnchors: anchors, profile: { ...avatar.profileExtra, ...anchors } };
    }
    const agent = await getAgent(subject.uid);
    if (!agent) throw new GeneralAgentError("SOUL_NOT_FOUND", "原智能体不存在", 404);
    if (agent.ownerUserId !== ownerId) await assertAgentAccessForUser(subject.uid, ownerId);
    const anchors = { name: agent.name, persona: agent.persona, goal: agent.goal, bio: agent.bio, appearance: agent.appearance,
      behavior: agent.behavior, abilities: agent.abilities, relationships: agent.relationships };
    const isBuiltinExpert = agent.ownerUserId === ownerId && agent.origin.startsWith("builtin:") && agent.origin.endsWith("-experts") && agent.kind === "advisor" && agent.status !== "archived";
    const isOwnedCharacter = agent.ownerUserId === ownerId && agent.kind === "character" && agent.status !== "archived"
      && (agent.origin.startsWith("book:") || agent.origin.startsWith("screenplay:") || agent.origin.startsWith("production:") || agent.origin.startsWith("custom:"));
    return { name: agent.name, persona: agent.persona, goal: agent.goal, kind: agent.kind === "setting" ? "setting" as const : "role" as const,
      sourceRef: `agent:${agent.uid}`, revision: agent.updatedAt, protectedAnchors: anchors, profile: { ...agent.profileExtra, ...anchors },
      ...(isBuiltinExpert ? { builtinExpert: true } : {}),
      ...(isOwnedCharacter ? { novelPlotWeight: agent.plotWeight } : {}) };
  }

  async reconcilePromotions(): Promise<void> {
    if (Date.now() < this.nextPromotionScan) return;
    const { rows: agents } = await this.pool.query<{
      id: string; uid: string; owner_user_id: string; plot_weight: number; updated_at: Date | string; assessed: boolean; origin: string;
    }>(`SELECT id::text,uid,owner_user_id,plot_weight,updated_at,origin,profile_extra ? 'capabilityAssessment' AS assessed
      FROM agent WHERE id>$1::bigint AND owner_user_id IS NOT NULL AND status<>'archived'
        AND ((kind='character' AND (origin LIKE 'book:%' OR origin LIKE 'screenplay:%' OR origin LIKE 'production:%' OR origin LIKE 'custom:%'))
          OR (origin LIKE 'builtin:%-experts' AND kind='advisor'))
      ORDER BY id LIMIT 100`, [this.promotionCursor]);
    if (!agents.length) {
      this.promotionCursor = "0";
      this.nextPromotionScan = Date.now() + 30_000;
      return;
    }
    const { rows: subjects } = await this.pool.query<{
      owner_id: string; subject_uid: string; source_revision: string | null; source: string | null; bot_status: string;
    }>(`SELECT owner_id,subject_uid,configuration->'promotion'->>'sourceRevision' AS source_revision,
      configuration->'promotion'->>'source' AS source,bot_status
      FROM soul_subject WHERE subject_namespace='agent' AND subject_uid=ANY($1::text[])`, [agents.map(agent => agent.uid)]);
    const states = new Map(subjects.map(subject => [JSON.stringify([subject.owner_id, subject.subject_uid]), subject]));
    for (const agent of agents) {
      const state = states.get(JSON.stringify([agent.owner_user_id, agent.uid]));
      const builtinExpert = agent.origin.startsWith("builtin:") && agent.origin.endsWith("-experts");
      if (!state && !builtinExpert && !agent.assessed && agent.plot_weight < SOUL_AUTOMATIC_BOT_WEIGHT) continue;
      if (state?.source_revision === new Date(agent.updated_at).toISOString()
        && (state.bot_status === "ready" || (!builtinExpert && state.source === "evidence"))) continue;
      try {
        await this.engine.refreshGrowth(agent.owner_user_id, { namespace: "agent", uid: agent.uid });
      } catch (error) {
        if (!(error instanceof GeneralAgentError && error.code === "SOUL_REVISION_CONFLICT")) {
          console.warn("[soul] 自动复评暂未完成", agent.uid, error instanceof Error ? error.message : String(error));
        }
      }
    }
    this.promotionCursor = agents.at(-1)!.id;
  }

  async allowedBooks(ownerId: string, subject: SoulSubjectRef): Promise<string[]> {
    const ids = (await this.bindings.list(subject, ownerId)).filter(botCanAccessBook);
    const roles = await Promise.all(ids.map(async id => await bookRole(id, ownerId) ? id : null));
    return roles.filter(id => id !== null);
  }

  async setBook(ownerId: string, subjectId: string, bookId: string, bound: boolean): Promise<void> {
    const { subject } = await this.engine.read(ownerId, subjectId);
    if (subject.namespace === "agent" && (await getAgent(subject.uid))?.ownerUserId !== ownerId) {
      throw new GeneralAgentError("FORBIDDEN_RESOURCE", "只能调整自己智能体的小说关联", 403);
    }
    if (bound && !await bookRole(bookId, ownerId)) throw new GeneralAgentError("BOOK_NOT_FOUND", "小说不存在或不可访问", 404);
    await this.bindings.set(subject, bookId, bound, ownerId);
    if (!bound) {
      // Capture lossy past-life impression upon book unbind without retaining protected plot details.
      const row = (await this.pool.query<{ title: string | null; owner_user_id: string | null }>(
        "SELECT title, owner_user_id FROM book WHERE slug=$1",
        [bookId],
      ).catch(() => ({ rows: [] }))).rows[0];
      const memoryOwnerId = row?.owner_user_id ?? ownerId;
      await this.engine.pastLives.capture(ownerId, subject, {
        id: bookId,
        title: row?.title || bookId,
        memoryOwnerId,
      }).catch(error => {
        console.warn("[soul] 捕获前世印象失败（解绑仍生效）：", error instanceof Error ? error.message : String(error));
      });
    }
  }

  async submit(ownerId: string, input: AgentMessageInput) {
    const explicit = input.capabilityRefs.find(ref => ref.kind === "soul-bot")?.id;
    let selection = explicit;
    if (!selection && !directed(input)) {
      const previous = (await this.pool.query<{ subject_id: string | null }>(`SELECT checkpoint->'soulBot'->>'subjectId' AS subject_id
        FROM agent_run WHERE owner_id=$1 AND session_id=$2 ORDER BY id DESC LIMIT 1`, [ownerId, input.sessionId])).rows[0];
      selection = (previous ? previous.subject_id : await this.engine.subjects.defaultSubjectId(ownerId)) ?? undefined;
    }
    if (!selection) return this.enqueue(ownerId, { ...input, soulBot: undefined });

    const state = await this.engine.read(ownerId, selection);
    const bookId = input.binding?.kind === "book" ? input.binding.id : input.theater?.bookId;
    if (bookId && !(await this.allowedBooks(ownerId, state.subject)).includes(bookId)) {
      throw new GeneralAgentError("SOUL_BOOK_NOT_BOUND", "当前 Bot 未绑定这本小说。", 403);
    }
    const role = bookId ? await bookRole(bookId, ownerId) : null;
    const contextRef = bookId && (role === "owner" || role === "co_creator") ? { kind: "book" as const, bookId } : undefined;
    const query = input.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
    const methods = readAgentSkillAssetIds(state.configuration.identity.profile);
    const selected = new Set(input.selectedSkillAssetIds);
    let relationship = false;
    const versions = { ...input.selectedSkillVersions };
    for (const id of new Set([...selected,...methods])) {
      try {
        const skill = await this.skills.describe(ownerId, id, versions[id]);
        selected.add(id);
        relationship ||= ["strategist-romance", "goutoujunshi"].includes(skill.manifest.id);
        versions[id] ??= skill.version;
      } catch (error) {
        if (!(error instanceof GeneralAgentError && ["SKILL_NOT_FOUND", "SKILL_DISABLED", "SKILL_VERSION_NOT_FOUND"].includes(error.code))) throw error;
      }
    }
    const context = await this.engine.context(ownerId, state.id, query, { contextRef, includeLongTermMemory: !relationship });
    if (context.silent) {
      if (!explicit) return this.enqueue(ownerId, { ...input, soulBot: undefined });
      throw new GeneralAgentError("SOUL_INACTIVE", "这个 Bot 仍处于静默状态，请在个人智能体设置启用。", 409);
    }
    const { state: bot, persona } = context;
    const soulBot = { subjectId: bot.id, name: persona.name, sequenceId: bot.sequenceId, sequenceVersion: bot.sequenceVersion,
      stageLabel: bot.configuration.sequence.stages.find(stage => stage.stage === bot.stage)?.label ?? "终结者（Bot）" };
    const frozen: FrozenBot = { subject: bot.subject, contextRef, ...persona, scopedDreams: true, experienceRevisions: context.experienceRevisions,
      ...(relationship ? {} : { growth: await freezePiPersonaGrowth(this.pool, ownerId, bot.subject) }) };
    const next = { ...input, soulBot, officialPersonaId: undefined, selectedAgentAssetIds: [],
      capabilityRefs: input.capabilityRefs.filter(ref => ref.kind !== "soul-bot"), selectedSkillAssetIds: [...selected], selectedSkillVersions: versions };
    return this.enqueue(ownerId, next, { soulBot, soulAssembly: frozen, soulExperienceState: relationship ? "excluded" : "pending" });
  }

  private async enqueue(ownerId: string, input: AgentMessageInput, checkpoint?: Record<string, unknown>) {
    const receipt = await this.store.submitMessage(ownerId, input, checkpoint);
    this.notify();
    return receipt;
  }

  persona(lease: GeneralRunLease) {
    const frozen = lease.checkpoint.soulAssembly as FrozenBot | undefined;
    return frozen ? { name: frozen.name, systemPrompt: frozen.scopedDreams ? frozen.systemPrompt : withoutUnscopedDream(frozen.systemPrompt) } : undefined;
  }

  async inScope<T>(lease: GeneralRunLease, action: () => Promise<T>): Promise<T> {
    const frozen = lease.checkpoint.soulAssembly as FrozenBot | undefined;
    if (!frozen) return action();
    const allowed = await this.allowedBooks(lease.ownerId, frozen.subject);
    if (frozen.contextRef?.kind === "book" && !allowed.includes(frozen.contextRef.bookId)) {
      throw new GeneralAgentError("SOUL_BOOK_NOT_BOUND", "任务所用小说已解除绑定，请重新绑定后继续。", 403);
    }
    return runWithBotBooks(allowed, action, { ownerId: lease.ownerId, subjects: [frozen.subject] });
  }

  /** Attach growth & experience tracking to an active expert/director Bot run when not already frozen. */
  async attachBotGrowth(lease: GeneralRunLease, subject: SoulSubjectRef): Promise<void> {
    if (lease.checkpoint.soulAssembly || lease.checkpoint.personaGrowth) return;
    const growth = await freezePiPersonaGrowth(this.pool, lease.ownerId, subject).catch(() => undefined);
    if (!growth) return;
    await this.pool.query(
      `UPDATE agent_run SET checkpoint=checkpoint || jsonb_build_object('personaGrowth',$3::jsonb,'personaGrowthState','pending')
        WHERE owner_id=$1 AND slug=$2 AND NOT (checkpoint ? 'soulAssembly') AND NOT (checkpoint ? 'personaGrowth')`,
      [lease.ownerId, lease.id, JSON.stringify({ subject, growth })],
    ).catch(() => undefined);
  }

  async retain(lease: GeneralRunLease, report?: string): Promise<boolean> {
    const frozen = lease.checkpoint.soulAssembly as FrozenBot | undefined;
    if (!frozen) {
      if (lease.checkpoint.personaGrowthState === "pending") await this.retainPersonaWork(lease.ownerId, lease.id, report);
      return false;
    }
    if (lease.checkpoint.soulExperienceState === "pending") await this.retainCompleted(lease.ownerId, lease.id, frozen, report);
    return true;
  }

  private async retainCompleted(ownerId: string, runId: string, frozen: FrozenBot, report?: string) {
    if (report?.trim()) await this.engine.retainSubject(ownerId, frozen.subject, runId, report, runId, false, frozen.contextRef);
    const grown = await recordPiPersonaGrowth(this.pool, ownerId, runId);
    if (grown) await this.engine.refreshGrowth(ownerId, grown);
    await this.pool.query(`UPDATE agent_run SET checkpoint=checkpoint || '{"soulExperienceState":"recorded"}'::jsonb
      WHERE owner_id=$1 AND slug=$2 AND status='succeeded' AND checkpoint->>'soulExperienceState'='pending'`,
    [ownerId, runId]);
  }

  private async retainPersonaWork(ownerId: string, runId: string, report?: string) {
    const subject = await recordPiPersonaGrowth(this.pool, ownerId, runId);
    let target = subject;
    if (!target) {
      const row = (await this.pool.query<{ subject: SoulSubjectRef | null }>(
        "SELECT checkpoint->'personaGrowth'->'subject' AS subject FROM agent_run WHERE owner_id=$1 AND slug=$2 AND status='succeeded'",
        [ownerId, runId],
      )).rows[0];
      if (row?.subject?.namespace && row.subject.uid) target = row.subject;
    }
    if (target && report?.trim()) {
      await this.engine.retainSubject(ownerId, target, runId, report, runId, false).catch(() => undefined);
    }
    if (target) await this.engine.refreshGrowth(ownerId, target).catch(() => undefined);
    await this.pool.query(`UPDATE agent_run SET checkpoint=checkpoint||'{"personaGrowthState":"recorded"}'::jsonb
      WHERE owner_id=$1 AND slug=$2 AND status='succeeded' AND checkpoint->>'personaGrowthState'='pending'`, [ownerId, runId]);
  }

  async reconcileFeedback(): Promise<void> {
    const { rows } = await this.pool.query<{ owner_id: string; slug: string; assembly: FrozenBot; report: string | null }>(`SELECT owner_id,slug,
      checkpoint->'soulAssembly' AS assembly, checkpoint->'publicResponse'->>'text' AS report FROM agent_run
      WHERE status='succeeded' AND checkpoint ? 'soulBot' AND coalesce(checkpoint->>'soulExperienceState','pending') <> 'recorded'
        AND checkpoint->>'soulExperienceState'='pending' AND checkpoint->'soulAssembly' ? 'systemPrompt' ORDER BY id`);
    await Promise.allSettled(rows.map(row => this.retainCompleted(row.owner_id, row.slug, row.assembly, row.report ?? undefined)));
    const pending = await this.pool.query<{ owner_id: string; slug: string; report: string | null }>(`SELECT owner_id,slug,
      checkpoint->'publicResponse'->>'text' AS report FROM agent_run
      WHERE status='succeeded' AND checkpoint->>'personaGrowthState'='pending' ORDER BY id`);
    await Promise.allSettled(pending.rows.map(row => this.retainPersonaWork(row.owner_id, row.slug, row.report ?? undefined)));
  }
}
