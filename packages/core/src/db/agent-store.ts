import { normalizeAgentKind, normalizeAgentClassification, agentEditableProfileExtra, assessPersonaEvolution } from "@skoob/engine-contracts";
import { clampPlotWeight } from "../tianwang/plot-weight.js";
import { observeExecutionSpan } from '../utils/execution-span.js';
import { profileReadCache, profileDataSourceNamespace, invalidateProfileReads } from '../agents/profile-read-cache.js';
/**
 * 智能体名册 —— 收敛后的唯一真相源。
 *
 * 此前同一个智能体散在四处（全局 SQLite / 每本书的 agent_cards.json / 图谱节点 /
 * user-agent.json），谁是准的说不清；前端只能按名字硬对画像。这里统一。
 *
 * 边界：
 *   - 本模块管**名册与档案**（谁、什么人设、归谁、用在哪些书）——名册型查询；
 *   - **关系仍在 Neo4j**（谁和谁什么关系、在哪个事件同框）——图查询才需要图库；
 *   - 正文、分支图这类大块内容仍在文件/对象存储。
 *
 * 读写一律走 `queryStrict`：Postgres 现在是硬依赖，静默降级成空数组会让
 * 「智能体列表是空的」看起来像业务状态，实际是数据库没连上。
 */
import { createHash } from "node:crypto";
import { queryStrict, requirePool } from "./pool.js";

/* ── 类型 ── */

export type AgentKind = string;
export type AgentStatus = "draft" | "active" | "archived";
export type AgentBookRole = "cast" | "user-agent" | "template";

export interface AgentRecord {
  readonly uid: string;
  readonly ownerUserId: string | null;
  readonly name: string;
  readonly kind: AgentKind;
  /** AGENT_TYPE_DEFS 的 typeId；未分类时是空串。 */
  readonly agentType: string;
  readonly tier: string;
  readonly plotWeight: number;
  readonly persona: string;
  readonly bio: string;
  readonly appearance: string;
  readonly goal: string;
  readonly conflict: string;
  readonly abilities: string;
  readonly relationships: string;
  readonly growth: string;
  readonly behavior: string;
  readonly flowTags: ReadonlyArray<string>;
  readonly profileExtra?: Readonly<Record<string, unknown>>;
  readonly fieldStates?: Readonly<Record<string, unknown>>;
  readonly sourceAssetRefs?: ReadonlyArray<unknown>;
  readonly sourceRevision?: string;
  readonly origin: string;
  readonly parentUid: string | null;
  readonly status: AgentStatus;
  readonly graphId: string | null;
  readonly fromTemplate: string | null;
  /** 画像在对象存储的键；空串表示没生成过，前端用 SVG 兜底。 */
  readonly coverKey: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** 写入用。除 name/origin 外都可省，缺的字段不会覆盖已有值（见 upsertAgent）。 */
export interface AgentUpsertInput {
  /** 稳定实体引用。拆书必须从图谱传入；旧导入调用保留兼容。 */
  readonly uid?: string;
  readonly name: string;
  readonly origin: string;
  readonly ownerUserId?: string | null;
  readonly kind?: AgentKind;
  readonly agentType?: string;
  readonly tier?: string;
  readonly plotWeight?: number;
  readonly persona?: string;
  readonly bio?: string;
  readonly appearance?: string;
  readonly goal?: string;
  readonly conflict?: string;
  readonly abilities?: string;
  readonly relationships?: string;
  readonly growth?: string;
  readonly behavior?: string;
  readonly flowTags?: ReadonlyArray<string>;
  readonly profileExtra?: Readonly<Record<string, unknown>>;
  readonly fieldStates?: Readonly<Record<string, unknown>>;
  readonly sourceAssetRefs?: ReadonlyArray<unknown>;
  readonly sourceRevision?: string;
  readonly status?: AgentStatus;
  readonly graphId?: string | null;
  readonly fromTemplate?: string | null;
  readonly parentUid?: string | null;
}

export interface AgentListFilter {
  /** 名册卡只选择短字段；完整画像留给 getAgent/详情查询。 */
  readonly card?: boolean;
  readonly ownerUserId?: string | null;
  readonly origin?: string;
  readonly uids?: ReadonlyArray<string>;
  readonly bookOriginOnly?: boolean;
  readonly excludeArchived?: boolean;
  /** 多个 origin 一次查（`book:<id>` 批量），替代逐个 origin 的 N+1。 */
  readonly origins?: ReadonlyArray<string>;
  /**
   * 名册可见性一次查齐：**本人名下的 OR 挂在这些 origin 上的**（并集，不是
   * 交集）。跨书名册用——角色的 owner 可能是空的，只能靠 origin 归书。
   */
  readonly ownedOrOrigins?: { readonly ownerUserId: string; readonly origins: ReadonlyArray<string> };
  readonly bookId?: string;
  readonly kind?: AgentKind;
  readonly agentType?: string;
  readonly status?: AgentStatus;
  /** 名字、档案或标签的搜索词。 */
  readonly q?: string;
  /** 目录将同一个搜索词解析为剧情身份后，额外匹配的类型。 */
  readonly qAgentTypes?: ReadonlyArray<string>;
  readonly limit?: number;
  readonly offset?: number;
}

/* ── uid ── */

/**
 * 由 (origin, name) 确定性派生 uid。
 *
 * 用确定性而不是随机 id，是为了让**导入脚本天然幂等**：同一张卡重跑几次导入
 * 都是同一个 uid，不会造出两份。也让前端/图谱可以直接拼出引用，不必先查一次。
 */
/*
 * 分隔符用转义 `\x00` 而不是把裸 NUL 字符写进源码 —— 两者运行时等价，
 * 但裸 NUL 会让整个文件被当成二进制：`file` 判 data，**grep 直接静默跳过**。
 * 排查名册同步那个约束报错时就是这样，在这个文件里搜 `plot_weight`
 * 一无所获，绕了十分钟才想起要加 `-a`。
 */
export function agentUid(origin: string, name: string): string {
  const h = createHash("sha256").update(`${origin}\x00${name}`).digest("hex");
  return `a_${h.slice(0, 20)}`;
}

/* ── 行 → 记录 ── */

interface AgentRow {
  uid: string;
  owner_user_id: string | null;
  name: string;
  kind: AgentKind;
  agent_type: string;
  tier: string;
  plot_weight: number;
  persona: string; bio: string; appearance: string; goal: string; conflict: string;
  abilities: string; relationships: string; growth: string; behavior: string;
  flow_tags: string[];
  profile_extra?: Record<string, unknown>;
  field_states?: Record<string, unknown>;
  source_asset_refs?: unknown[];
  source_revision?: string;
  origin: string;
  parent_uid: string | null;
  status: AgentStatus;
  graph_id: string | null;
  from_template: string | null;
  cover_key?: string;
  created_at: Date | string;
  updated_at: Date | string;
}

const iso = (v: Date | string): string => (v instanceof Date ? v.toISOString() : String(v));

function toRecord(r: AgentRow): AgentRecord {
  const { productionDefaultVoice: _voice, ...profileExtra } = r.profile_extra ?? {};
  return {
    uid: r.uid,
    ownerUserId: r.owner_user_id,
    name: r.name,
    kind: r.kind,
    agentType: r.agent_type,
    tier: r.tier,
    plotWeight: r.plot_weight,
    persona: r.persona, bio: r.bio, appearance: r.appearance, goal: r.goal,
    conflict: r.conflict, abilities: r.abilities, relationships: r.relationships,
    growth: r.growth, behavior: r.behavior,
    flowTags: r.flow_tags ?? [],
    profileExtra: { ...profileExtra, evolution:
      assessPersonaEvolution({ ...r.profile_extra, ...r, skillAssetIds: r.profile_extra?.skillAssetIds }, {
        kind: r.kind === "setting" ? "setting" : "role",
        assessment: r.profile_extra?.capabilityAssessment,
      }) },
    fieldStates: r.field_states ?? {},
    sourceAssetRefs: r.source_asset_refs ?? [],
    sourceRevision: r.source_revision ?? "",
    origin: r.origin,
    parentUid: r.parent_uid,
    status: r.status,
    graphId: r.graph_id,
    coverKey: r.cover_key ?? "",
    fromTemplate: r.from_template,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

/** 查询里统一带上 parent 的 uid（外键存的是内部 id，对外只暴露 uid）。 */
const SELECT = `
  SELECT a.uid, a.owner_user_id, a.name, a.kind, a.agent_type, a.tier, a.plot_weight,
         a.persona, a.bio, a.appearance, a.goal, a.conflict, a.abilities,
         a.relationships, a.growth, a.behavior, a.flow_tags, a.origin,
         p.uid AS parent_uid, a.status, a.graph_id, a.from_template, a.cover_key,
         a.profile_extra, a.field_states, a.source_asset_refs, a.source_revision,
         a.created_at, a.updated_at
    FROM agent a
    LEFT JOIN agent p ON p.id = a.parent_id`;

const CARD_SELECT = `SELECT a.uid, a.owner_user_id, a.name, a.kind, a.agent_type, a.tier, a.plot_weight,
    left(a.persona,200) AS persona, left(a.bio,300) AS bio, a.flow_tags, a.origin,
    a.status, a.graph_id, a.from_template, a.cover_key, a.created_at, a.updated_at
  FROM agent a`;

/* ── 写 ── */

/**
 * 新增或增强一张卡。
 *
 * 「增强」而不是「覆盖」：画像是逐步生成的（先有名字，世界观出来补人设，大纲出来
 * 补目标与冲突）。传空字符串的字段**不会**把已有内容抹掉——否则后一步的部分画像
 * 会把前一步生成的好内容清空，这在旧的 upsertAgents 里就是靠「谁更长留谁」处理的，
 * 这里用 COALESCE + NULLIF 让数据库来保证。
 */
/**
 * 把剧情权重夹回库约束的范围（`agent_plot_weight_check`：0..100）。
 *
 * 图谱那边**没有**这个约束，而拆书链路把「出场次数」直接当权重初值
 * （`deconstruction-run.ts` 里按出场次数排序决定谁先出档案）。长篇里
 * 出场 100 次以上的配角很常见——《诡律禁区》实测「柳颜」出场 124 次、
 * 权重就是 124。同步名册时 PG 拒收，整批 33 位专家一条都写不进去，
 * `experts_state` 落成 pending，最后一关验收判死：几小时的拆解全废。
 *
 * 夹在这里而不是只改调用方：这是**唯一的写库入口**，夹住了就再没有
 * 哪条路径能把越界值送进去。排序也不受影响——上游的 ORDER BY 用的是
 * appearance_count，权重只是展示与粗排。
 */
export { clampPlotWeight } from "../tianwang/plot-weight.js";

export async function upsertAgent(input: AgentUpsertInput): Promise<AgentRecord> {
  const record=await upsertAgentWithQuery(input, queryStrict);
  invalidateRecord(record);return record;
}
function invalidateRecord(record:{uid:string;origin:string}):void {
  invalidateProfileReads({uid:record.uid,bookId:record.origin.startsWith('book:')?record.origin.slice(5):undefined,projection:'pg'});
}

async function upsertAgentWithQuery(input: AgentUpsertInput, execute: typeof queryStrict): Promise<AgentRecord> {
  if (input.origin === "user-avatar") throw new Error("个人助手请使用用户助手存储");
  const uid = input.uid?.trim() || agentUid(input.origin, input.name);
  const classification = normalizeAgentClassification(input);
  const rows = await execute<AgentRow>(
    `
    WITH parent AS (SELECT id FROM agent WHERE uid = $22)
    INSERT INTO agent (
      uid, owner_user_id, name, kind, agent_type, tier, plot_weight,
      persona, bio, appearance, goal, conflict, abilities, relationships, growth, behavior,
      flow_tags, origin, status, graph_id, from_template, parent_id,
      profile_extra, field_states, source_asset_refs, source_revision
    ) VALUES (
      $1, $2, $3, COALESCE($4,'character'), COALESCE($5,''), COALESCE($6,''), COALESCE($7,50),
      COALESCE($8,''), COALESCE($9,''), COALESCE($10,''), COALESCE($11,''), COALESCE($12,''),
      COALESCE($13,''), COALESCE($14,''), COALESCE($15,''), COALESCE($16,''),
      COALESCE($17::text[], '{}'::text[]), $18, COALESCE($19,'active'), $20, $21,
      (SELECT id FROM parent), COALESCE($23::jsonb, '{}'::jsonb), COALESCE($24::jsonb, '{}'::jsonb),
      COALESCE($25::jsonb, '[]'::jsonb), COALESCE($26, '')
    )
    ON CONFLICT (uid) DO UPDATE SET
      name = EXCLUDED.name,
      owner_user_id = COALESCE(EXCLUDED.owner_user_id, agent.owner_user_id),
      kind          = CASE WHEN $4 IS NULL THEN agent.kind ELSE EXCLUDED.kind END,
      agent_type    = COALESCE(NULLIF(EXCLUDED.agent_type,''), agent.agent_type),
      tier          = COALESCE(NULLIF(EXCLUDED.tier,''), agent.tier),
      plot_weight   = CASE WHEN $7 IS NULL THEN agent.plot_weight ELSE EXCLUDED.plot_weight END,
      persona       = COALESCE(NULLIF(EXCLUDED.persona,''), agent.persona),
      bio           = COALESCE(NULLIF(EXCLUDED.bio,''), agent.bio),
      appearance    = COALESCE(NULLIF(EXCLUDED.appearance,''), agent.appearance),
      goal          = COALESCE(NULLIF(EXCLUDED.goal,''), agent.goal),
      conflict      = COALESCE(NULLIF(EXCLUDED.conflict,''), agent.conflict),
      abilities     = COALESCE(NULLIF(EXCLUDED.abilities,''), agent.abilities),
      relationships = COALESCE(NULLIF(EXCLUDED.relationships,''), agent.relationships),
      growth        = COALESCE(NULLIF(EXCLUDED.growth,''), agent.growth),
      behavior      = COALESCE(NULLIF(EXCLUDED.behavior,''), agent.behavior),
      flow_tags     = CASE WHEN cardinality(EXCLUDED.flow_tags) = 0
                           THEN agent.flow_tags ELSE EXCLUDED.flow_tags END,
      status        = COALESCE(EXCLUDED.status, agent.status),
      graph_id      = COALESCE(EXCLUDED.graph_id, agent.graph_id),
      from_template = COALESCE(EXCLUDED.from_template, agent.from_template),
      parent_id     = COALESCE(EXCLUDED.parent_id, agent.parent_id),
      -- 私人记忆和技能绑定由专用保存入口维护。
      profile_extra = agent.profile_extra || EXCLUDED.profile_extra,
      field_states = agent.field_states || EXCLUDED.field_states,
      source_asset_refs = (SELECT COALESCE(jsonb_agg(DISTINCT value), '[]'::jsonb) FROM jsonb_array_elements(agent.source_asset_refs || EXCLUDED.source_asset_refs)),
      source_revision = COALESCE(NULLIF(EXCLUDED.source_revision, ''), agent.source_revision),
      updated_at    = now()
    WHERE agent.origin = EXCLUDED.origin
    RETURNING id`,
    [
      uid, input.ownerUserId ?? null, input.name, Boolean(input.kind?.trim()) || classification.kind !== "character" ? classification.kind : null, input.agentType !== undefined ? classification.agentType : null,
      input.tier ?? null, clampPlotWeight(input.plotWeight),
      input.persona ?? null, input.bio ?? null, input.appearance ?? null, input.goal ?? null,
      input.conflict ?? null, input.abilities ?? null, input.relationships ?? null,
      input.growth ?? null, input.behavior ?? null,
      input.flowTags ? [...input.flowTags] : null,
      input.origin, input.status ?? null, input.graphId ?? null, input.fromTemplate ?? null,
      input.parentUid ?? null,
      input.profileExtra ? JSON.stringify(agentEditableProfileExtra(input.profileExtra)) : null,
      input.fieldStates ? JSON.stringify(input.fieldStates) : null,
      input.sourceAssetRefs ? JSON.stringify(input.sourceAssetRefs) : null,
      input.sourceRevision ?? null,
    ],
  );
  if (rows.length === 0) throw new Error(`智能体写入失败：${input.origin}/${input.name}`);
  const got = await getAgentWithQuery(uid, execute);
  if (!got) throw new Error(`智能体写入后读不回来：${uid}`);
  return got;
}

/** A book profile and its cast binding share one connection and one commit. */
export async function upsertAndBindBookProfile(input: AgentUpsertInput & { readonly bookId: string; readonly role?: AgentBookRole; readonly assertActive?: () => Promise<void> }): Promise<AgentRecord> {
  await input.assertActive?.();
  const client = await requirePool().connect();
  const execute: typeof queryStrict = async <T>(sql: string, params: ReadonlyArray<unknown>) => (await client.query(sql, [...params])).rows as T[];
  let committed = false;
  try {
    await client.query("BEGIN");
    await input.assertActive?.();
    const profile = await observeExecutionSpan('profile.pg-query',{bookId:input.bookId,uid:input.uid},()=>upsertAgentWithQuery(input,execute));
    await input.assertActive?.();
    await observeExecutionSpan('profile.binding-query',{bookId:input.bookId,uid:profile.uid},()=>bindAgentToBookWithQuery({uid:profile.uid,bookId:input.bookId,role:input.role},execute));
    await input.assertActive?.();
    await client.query("COMMIT");
    committed = true;
    invalidateRecord(profile);invalidateProfileReads({bookId:input.bookId,uid:profile.uid,projection:'pg'});
    // The caller records the committed fact before checking cancellation again.
    return profile;
  } catch (error) {
    if (!committed) await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally { client.release(); }
}

/** 批量写（导入与画像落盘用）。逐条走 upsert：一条坏数据不该拖垮整批。 */
export async function upsertAgents(
  inputs: ReadonlyArray<AgentUpsertInput>,
): Promise<{ readonly ok: number; readonly failed: ReadonlyArray<string> }> {
  let ok = 0;
  const failed: string[] = [];
  for (const input of inputs) {
    try {
      await upsertAgent(input);
      ok += 1;
    } catch {
      failed.push(input.name);
    }
  }
  return { ok, failed };
}

/**
 * 魔改派生：原卡保留，改写出的是**新卡**，parent 指回来源。
 * 覆盖原卡会让「这本书从哪张卡改来的」这条线断掉。
 */
export async function deriveAgent(
  parentUid: string,
  changes: Omit<AgentUpsertInput, "parentUid">,
): Promise<AgentRecord> {
  return upsertAgent({ ...changes, parentUid });
}

/* ── 读 ── */

export async function getAgent(uid: string): Promise<AgentRecord | null> {
  return getAgentWithQuery(uid, queryStrict);
}
async function getAgentWithQuery(uid: string, execute: typeof queryStrict): Promise<AgentRecord | null> {
  const rows = await execute<AgentRow>(`${SELECT} WHERE a.uid = $1`, [uid]);
  return rows[0] ? toRecord(rows[0]) : null;
}

/** Exact current-book lookups. UID and legacy-name predicates never form an OR. */
export async function readBookAgentProfiles(bookId: string, targets: { readonly uids?: ReadonlyArray<string>; readonly names?: ReadonlyArray<string>; readonly boundOnly?: boolean; readonly fresh?:boolean }): Promise<AgentRecord[]> {
  const keys=[...(targets.uids??[]).map(uid=>JSON.stringify(['uid',uid])),...(targets.names??[]).map(name=>JSON.stringify(['name',name]))];
  const groups=await profileReadCache.readMany({namespace:profileDataSourceNamespace(),bookId,projection:'pg',graphId:targets.boundOnly?'bound':'registered'},keys,async missing=>{
    const decoded=missing.map(key=>JSON.parse(key) as [string,string]);
    const rows=await readBookAgentProfilesUncached(bookId,{...targets,uids:decoded.filter(([kind])=>kind==='uid').map(([,value])=>value),names:decoded.filter(([kind])=>kind==='name').map(([,value])=>value)});
    return new Map(missing.map(key=>{const [kind,value]=JSON.parse(key) as [string,string];return [key,rows.filter(row=>(kind==='uid'?row.uid:row.name)===value)];}));
  },{fresh:targets.fresh});
  return [...new Map(groups.flat().map(record=>[record.uid,record])).values()];
}
async function readBookAgentProfilesUncached(bookId: string, targets: { readonly uids?: ReadonlyArray<string>; readonly names?: ReadonlyArray<string>; readonly boundOnly?: boolean }): Promise<AgentRecord[]> {
  const found = new Map<string, AgentRecord>();
  const binding = targets.boundOnly ? " AND EXISTS (SELECT 1 FROM agent_book b WHERE b.agent_id=a.id AND b.book_id=$3)" : "";
  const params = (values: ReadonlyArray<string>) => [`book:${bookId}`, [...values], ...(targets.boundOnly ? [bookId] : [])];
  if (targets.uids?.length) {
    const rows = await queryStrict<AgentRow>(`${SELECT} WHERE a.origin=$1 AND a.uid=ANY($2::text[])${binding}`, params(targets.uids));
    for (const row of rows) { const record = toRecord(row); found.set(record.uid, record); }
  }
  if (targets.names?.length) {
    const rows = await queryStrict<AgentRow>(`${SELECT} WHERE a.origin=$1 AND a.name=ANY($2::text[])${binding}`, params(targets.names));
    for (const row of rows) { const record = toRecord(row); found.set(record.uid, record); }
  }
  return [...found.values()];
}

function agentListWhere(filter: AgentListFilter) {
  const where: string[] = [];
  const params: unknown[] = [];
  /** 追加一个条件；`?` 按出现顺序替换成 $n，同一个值被引用几次就传几次。 */
  const add = (clause: string, ...values: ReadonlyArray<unknown>): void => {
    let out = "";
    let rest = clause;
    let i = 0;
    for (;;) {
      const at = rest.indexOf("?");
      if (at < 0) break;
      params.push(values[i]);
      i += 1;
      out += `${rest.slice(0, at)}$${params.length}`;
      rest = rest.slice(at + 1);
    }
    where.push(out + rest);
  };

  if (filter.ownerUserId !== undefined) {
    if (filter.ownerUserId === null) where.push("a.owner_user_id IS NULL");
    else add("a.owner_user_id = ?", filter.ownerUserId);
  }
  if (filter.origin) add("a.origin = ?", filter.origin);
  if (filter.uids) add("a.uid = ANY(?::text[])", [...filter.uids]);
  if (filter.bookOriginOnly) where.push("a.origin LIKE 'book:%'");
  if (filter.excludeArchived) where.push("a.status <> 'archived'");
  if (filter.origins && filter.origins.length > 0) add("a.origin = ANY(?)", [...filter.origins]);
  if (filter.ownedOrOrigins) {
    add("(a.owner_user_id = ? OR a.origin = ANY(?))",
      filter.ownedOrOrigins.ownerUserId, [...filter.ownedOrOrigins.origins]);
  }
  if (filter.kind) add("a.kind = ?", normalizeAgentKind(filter.kind));
  if (filter.agentType) add("a.agent_type = ?", filter.agentType);
  if (filter.status) add("a.status = ?", filter.status);
  if (filter.q?.trim()) {
    const query = `%${filter.q.trim()}%`;
    const textMatch = "a.name ILIKE ? OR a.bio ILIKE ? OR a.persona ILIKE ? OR a.origin ILIKE ? OR array_to_string(a.flow_tags, ' ') ILIKE ?";
    const terms = [query, query, query, query, query];
    if (filter.qAgentTypes?.length) {
      add(`(${textMatch} OR a.agent_type = ANY(?::text[]))`, ...terms, filter.qAgentTypes);
    } else {
      add(`(${textMatch})`, ...terms);
    }
  }
  if (filter.bookId) {
    add("EXISTS (SELECT 1 FROM agent_book ab WHERE ab.agent_id = a.id AND ab.book_id = ?)", filter.bookId);
  }

  const sqlWhere = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  return { sqlWhere, params };
}

export async function countAgents(filter: AgentListFilter = {}): Promise<number> {
  const { sqlWhere, params } = agentListWhere(filter);
  const [row] = await queryStrict<{ count: string }>(`SELECT count(*)::text AS count FROM agent a ${sqlWhere}`, params);
  return Number(row?.count ?? 0);
}

export async function listAgents(filter: AgentListFilter = {}): Promise<ReadonlyArray<AgentRecord>> {
  const { sqlWhere, params } = agentListWhere(filter);
  const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1000);
  const offset = Math.max(filter.offset ?? 0, 0);

  const order = "ORDER BY a.plot_weight DESC, a.name ASC, a.uid ASC";
  const page = `${sqlWhere} ${order} LIMIT ${limit} OFFSET ${offset}`;
  const rows = await queryStrict<AgentRow>(
    filter.card
      ? `WITH page AS MATERIALIZED (SELECT a.uid FROM agent a ${page}) ${CARD_SELECT} JOIN page ON page.uid=a.uid ${order}`
      : `${SELECT} ${page}`,
    params,
  );
  return rows.map(toRecord);
}

/**
 * 一本书的在场角色 —— 替代「读 agent_cards.json」。
 * `weight_override` 生效时优先于卡上的 plot_weight（同一个人在不同书里戏份可以不同）。
 */
export async function listBookCast(
  bookId: string,
  role?: AgentBookRole,
  card = false,
  page?: Pick<AgentListFilter, "q" | "qAgentTypes" | "kind"> & { readonly limit: number; readonly offset: number },
): Promise<ReadonlyArray<AgentRecord>> {
  const params: unknown[] = role ? [bookId, role] : [bookId];
  const filters: string[] = [];
  if (page?.q?.trim()) {
    params.push(`%${page.q.trim()}%`);
    const term = `$${params.length}`;
    let match = `a.name ILIKE ${term} OR a.bio ILIKE ${term} OR a.persona ILIKE ${term} OR array_to_string(a.flow_tags, ' ') ILIKE ${term}`;
    if (page.qAgentTypes?.length) {
      params.push(page.qAgentTypes);
      match += ` OR a.agent_type = ANY($${params.length}::text[])`;
    }
    filters.push(`AND (${match})`);
  }
  if (page?.kind) { params.push(normalizeAgentKind(page.kind)); filters.push(`AND a.kind=$${params.length}`); }
  const rows = await queryStrict<AgentRow>(
    `${card ? CARD_SELECT : SELECT}
       JOIN agent_book ab ON ab.agent_id = a.id AND ab.book_id = $1
      WHERE a.status <> 'archived' ${role ? "AND ab.role = $2" : ""} ${filters.join(" ")}
      ORDER BY COALESCE(ab.weight_override, a.plot_weight) DESC, a.name ASC${page ? `, a.uid ASC LIMIT ${page.limit} OFFSET ${page.offset}` : ""}`,
    params,
  );
  return rows.map(toRecord);
}

/* ── 绑定 ── */

/** 把智能体挂到一本书上。「用户的智能体参与这本书」就是这一行。 */
export async function bindAgentToBook(params: {
  readonly uid: string;
  readonly bookId: string;
  readonly role?: AgentBookRole;
  readonly weightOverride?: number | null;
}): Promise<void> {
  await bindAgentToBookWithQuery(params, queryStrict);
  invalidateProfileReads({bookId:params.bookId,uid:params.uid,projection:'pg'});
}
async function bindAgentToBookWithQuery(params: { readonly uid: string; readonly bookId: string; readonly role?: AgentBookRole; readonly weightOverride?: number | null }, execute: typeof queryStrict): Promise<void> {
  await execute(
    `INSERT INTO agent_book (agent_id, book_id, role, weight_override)
     SELECT id, $2, COALESCE($3,'cast'), $4 FROM agent WHERE uid = $1
     ON CONFLICT (agent_id, book_id) DO UPDATE SET
       role = EXCLUDED.role,
       weight_override = COALESCE(EXCLUDED.weight_override, agent_book.weight_override)`,
    [params.uid, params.bookId, params.role ?? null, params.weightOverride ?? null],
  );
}

export async function unbindAgentFromBook(uid: string, bookId: string): Promise<void> {
  await queryStrict(
    "DELETE FROM agent_book WHERE book_id = $2 AND agent_id = (SELECT id FROM agent WHERE uid = $1)",
    [uid, bookId],
  );
  invalidateProfileReads({bookId,uid,projection:'pg'});
}

/**
 * 补设派生父卡。
 *
 * 单独一个原语是给**导入**用的：父卡和子卡在同一批里，导入时父卡不一定先入库，
 * 所以先全部导进去、最后再把链接上。
 */
export async function setAgentParent(uid: string, parentUid: string): Promise<void> {
  const rows=await queryStrict<{uid:string;origin:string}>(
    `UPDATE agent SET parent_id = (SELECT id FROM agent WHERE uid = $2), updated_at = now()
      WHERE uid = $1 RETURNING uid,origin`,
    [uid, parentUid],
  );
  for(const row of rows)invalidateRecord(row);
}

/**
 * 只改 profile_extra 里的一个键（仿真沉淀的记忆摘要走这里）。
 * 不经 upsertAgent：那条路按整卡合并，拿旧快照写回会把新摘要盖掉。
 */
export async function setAgentProfileExtraKey(uid: string, key: string, value: unknown): Promise<void> {
  const rows=await queryStrict<{uid:string;origin:string}>(
    `UPDATE agent SET profile_extra = jsonb_set(COALESCE(profile_extra, '{}'::jsonb), ARRAY[$2::text], $3::jsonb, true),
            updated_at = now()
      WHERE uid = $1 RETURNING uid,origin`,
    [uid, key, JSON.stringify(value)],
  );
  for(const row of rows)invalidateRecord(row);
}

/** 这张卡的全部分身（二创书里挂在它下面的卡）。 */
export async function listAgentBranches(uid: string, limit = 50): Promise<ReadonlyArray<AgentRecord>> {
  const rows = await queryStrict<AgentRow>(
    `${SELECT}
      WHERE a.parent_id = (SELECT id FROM agent WHERE uid = $1)
      ORDER BY a.created_at DESC LIMIT $2`,
    [uid, limit],
  );
  return rows.map(toRecord);
}

/** 这个智能体参与过哪些书（跨书复用的证据）。 */
export async function agentBooks(uid: string): Promise<ReadonlyArray<{ bookId: string; role: AgentBookRole }>> {
  const rows = await queryStrict<{ book_id: string; role: AgentBookRole }>(
    `SELECT ab.book_id, ab.role FROM agent_book ab
       JOIN agent a ON a.id = ab.agent_id
      WHERE a.uid = $1 ORDER BY ab.created_at`,
    [uid],
  );
  return rows.map((r) => ({ bookId: r.book_id, role: r.role }));
}
