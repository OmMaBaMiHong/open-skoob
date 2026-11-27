/**
 * 拆书受控词表 —— 单一事实源，活在库里。
 *
 * ## 这层解决什么
 *
 * 受控词表有两半，以前分居两处、都是死的：
 *
 *   - **类型集合**（`SUBORDINATE_TO`/`Character`…）写死在 `masters.ts` 的 TS 常量里；
 *   - **归一词表**（哪些写法归到哪一类）写死在 `拆书-归一词表.md` 里。
 *
 * 两者其实是一件事的两面：一个类型 = 一个受控名 + 一串会命中它的写法。
 * 而它是**平台资产**，拆的书越多类型越多（宫斗要「份位」、仙侠要「道侣」、
 * 都市要「带教」），锁在代码里等于加一类发一次版。
 *
 * 所以按仓里既有的路数办：**代码常量降级为种子，启动幂等同步进库，运行时只认库**
 * （跟内置技能、拆书专家团同一套）。
 *
 * ## 为什么是全局快照而不是按调用传
 *
 * Skill 覆盖件是**按用户/项目**取的，所以必须按调用传，否则两本书并发会串。
 * 受控词表不同：它是**平台级的**，全站一份，没有租户维度——
 * 一个进程内一份快照就是对的，也才能让 `normalizeRelationType` 保持同步签名
 * （它在设定师那里是逐条关系调用的热路径）。
 *
 * 快照在启动时刷一次（seedVocabulary 灌种子 → refreshVocabulary 装载），
 * 词表改动后由写入方刷新。**运行时只有库这一个真源**，进程内只是它的缓存。
 *
 * ## 为什么删掉了 MD 词表这一层（2026-09-23）
 *
 * 归一词表原来住在 `拆书-归一词表.md`，还带三层覆盖与 mtime 热加载。它当初解决的是
 * 「加一个词要改代码、发一次版」——而 PG 词表系统（迁移 080~086 + 管理端路由）
 * 把同一个问题解得更彻底：管理端改完即生效，还有审计与权限。
 *
 * 于是 MD 退化成上一代方案的遗留层，同一个概念散在三处（TS 常量定类型、
 * MD 定词条、PG 存运行时），改一处另两处不知道。实测踩过：往 MD 补了词，
 * 线上库里那份仍是旧的，必须 reseed 才生效——这正是"一物多源"的典型代价。
 *
 * 现在：种子只有 `masters-seed.ts` 一处（类型 + 词条写在一起，它本就是一件事的两面），
 * 运行时只有库一处。种子是编译期常量、改它要发版，所以它与库之间不存在"谁先改"的歧义。
 */
import { NOVEL_ENTITY_TYPES, NOVEL_RELATION_TYPES, ENTITY_TYPE_NAMES } from "./masters-seed.js";
import { relationCategory } from "./relation-categories.js";
import { query } from "../db/pool.js";

/** 词条的两类：实体类型与关系类型。同一张表，靠这个鉴别。 */
export type VocabularyKind = "entity" | "relation";

export interface VocabularyType {
  readonly symmetric?: boolean;
  readonly sourceTypes?: readonly string[];
  readonly targetTypes?: readonly string[];
  readonly name: string;
  readonly zh: string;
  readonly description: string;
  /** 会命中本类型的自由写法（子串匹配、不分大小写）。 */
  readonly lexicon: ReadonlyArray<string>;
  /**
   * 抽取时的字段提示（实体类型才有）——喂给 NER 与本体生成的提示词。
   * 从天衍引擎那份重复的本体并过来，详见 `masters-seed.ts` 的说明。
   */
  readonly attributes: ReadonlyArray<string>;
}

export interface DeconstructionVocabulary {
  readonly relations: ReadonlyArray<VocabularyType>;
  readonly entities: ReadonlyArray<VocabularyType>;
  /** 这份快照来自哪里，排障第一个要看的。 */
  readonly source: "db" | "builtin";
}

/**
 * 关系类型名的合法形状 —— **这是安全边界**。
 *
 * 关系类型要拼进 Cypher 的边标签（边标签不支持参数化），所以凡是可能进到
 * 那个拼接位置的名字，都必须先过这一关。库里有同样的 CHECK，这里是第二道：
 * 库约束防的是写进去，这条防的是读出来的脏数据被拼进查询。
 */
export const RELATION_TYPE_NAME_RE = /^[A-Z][A-Z0-9_]{0,63}$/u;
/** 实体类型名：首字母大写的驼峰，只作属性值用，不进 Cypher 标签。 */
export const ENTITY_TYPE_NAME_RE = /^[A-Z][A-Za-z0-9]{0,63}$/u;

/**
 * 内置种子 —— 类型定义来自 TS 常量，归一写法来自 MD 词表，在这里合成一份。
 *
 * 只取 `ENTITY_TYPE_NAMES` 里那几类实体（而不是 `NOVEL_ENTITY_TYPES` 全量）：
 * 后者比前者多一个 `Concept`，是投影到图谱本体用的，归一从来不认它。
 * 这次搬家不改这个既有差异——要合并是另一件事，得单独验。
 */
let builtinCache: { value: DeconstructionVocabulary } | undefined;

export function builtinVocabulary(): DeconstructionVocabulary {
  // 种子是编译期常量，一个进程里算一次就够。
  if (builtinCache) return builtinCache.value;
  const entMeta = new Map(NOVEL_ENTITY_TYPES.map((t) => [t.name as string, t]));
  const value: DeconstructionVocabulary = {
    relations: NOVEL_RELATION_TYPES.map((t) => ({
      name: t.name, zh: t.zh, description: t.description,
      lexicon: [...t.lexicon],
      attributes: [],   // 关系类型没有字段提示，只有实体类型有。
      symmetric: relationCategory(t.name)?.symmetric === true,
    })),
    entities: ENTITY_TYPE_NAMES.map((name) => ({
      name,
      zh: entMeta.get(name)?.zh ?? "",
      description: entMeta.get(name)?.description ?? "",
      lexicon: [...(entMeta.get(name)?.lexicon ?? [])],
      attributes: [...(entMeta.get(name)?.attributes ?? [])],
    })),
    source: "builtin",
  };
  builtinCache = { value };
  return value;
}

/**
 * 只装「来自库」的那一份快照。
 *
 * 回落内置时**清空**而不是钉死一份：没有库的场景（本地开发、单测）下，
 * MD 词表连同它的三层覆盖和 mtime 热加载仍然是活的，钉死就把那条路掐了。
 */
let snapshot: DeconstructionVocabulary | undefined;

/**
 * 当前受控词表（同步，热路径用）。
 *
 * 没刷过就回落内置种子——调用方不该因为「还没连上库」而拿不到词表。
 */
export function currentVocabulary(): DeconstructionVocabulary {
  return snapshot ?? builtinVocabulary();
}

/** 直接装载一份快照（测试与宿主自定义装配用）；传 undefined 回到内置。 */
export function setVocabulary(next: DeconstructionVocabulary | undefined): void {
  snapshot = next;
}

interface VocabularyRow {
  kind: VocabularyKind; name: string; zh: string; description: string;
  lexicon: string[] | null; attributes: string[] | null;
  is_symmetric?: boolean; source_types?: string[]; target_types?: string[];
}

function toTypes(rows: ReadonlyArray<VocabularyRow>, shape: RegExp): VocabularyType[] {
  return rows
    // 库里混进不合形状的名字就跳过并告警：它要么进不了 Cypher，要么会带着脏数据进。
    .filter((r) => {
      if (shape.test(r.name)) return true;
      console.warn(`[拆书·词表] 跳过形状不合法的类型名：${JSON.stringify(r.name)}`);
      return false;
    })
    .map((r) => ({
      name: r.name, zh: r.zh ?? "", description: r.description ?? "",
      lexicon: (r.lexicon ?? []).map((w) => w.trim()).filter(Boolean),
      attributes: (r.attributes ?? []).map((w) => w.trim()).filter(Boolean),
      symmetric:r.is_symmetric??false,sourceTypes:r.source_types??[],targetTypes:r.target_types??[],
    }));
}

/** 词表表名 —— 一张表，`kind` 区分实体与关系。 */
export const VOCABULARY_TABLE = "deconstruction_vocabulary";

/** 两类词条的名字形状；`kind` 决定用哪条。 */
export const NAME_SHAPE: Readonly<Record<VocabularyKind, RegExp>> = {
  relation: RELATION_TYPE_NAME_RE,
  entity: ENTITY_TYPE_NAME_RE,
};

/**
 * 从库里刷新快照；库不可用或表是空的就回落内置种子。
 *
 * 一次查询取两类，按 `kind` 分桶——以前是两张表两条查询，加一个字段要改两处，
 * 实测就漏过一次（081 加 attributes 只加在了实体那张表上）。
 */
export async function refreshVocabulary(): Promise<DeconstructionVocabulary> {
  try {
    const rows = await query<VocabularyRow>(
      `SELECT kind, name, zh, description, lexicon, attributes, is_symmetric, source_types, target_types
         FROM ${VOCABULARY_TABLE}
        WHERE status = 'active' ORDER BY kind, sort_order, name`, []);

    /*
     * 两类**各自**回落，不互相牵连。
     *
     * `query` 在库不可用和表为空时都返回 []，都该回落内置：迁移建好表但种子
     * 还没跑的那个窗口里，拆书不能突然一条都归一不了。但关系有数据、实体恰好
     * 是空的（或反过来）时，只该回落空的那一类——让空的那类把另一类作废，
     * 等于运营刚加的关系类型被一批没人动过的实体吞掉。
     *
     * `toTypes` 会滤掉形状不合法的名字，滤空了同样按「这一类没有可用数据」算。
     */
    const builtin = builtinVocabulary();
    const rel = toTypes(rows.filter((r) => r.kind === "relation"), RELATION_TYPE_NAME_RE);
    const ent = toTypes(rows.filter((r) => r.kind === "entity"), ENTITY_TYPE_NAME_RE);
    if (rel.length === 0 && ent.length === 0) {
      snapshot = undefined;
      return builtin;
    }
    /*
     * 关系类别是封闭的、由代码定（relation-categories.ts）：库里的关系行只作管理端展示，
     * 不再参与运行时。上一代让模型往库里提升新类型，3 本书就涨到 248 个。
     */
    void rel;
    snapshot = {
      relations: builtin.relations,
      entities: ent.length > 0 ? ent : builtin.entities,
      source: "db",
    };
    return snapshot;
  } catch (error) {
    console.warn(`[拆书·词表] 读库失败，回落内置种子：${(error as Error).message}`);
    snapshot = undefined;
    return builtinVocabulary();
  }
}

/**
 * 把内置种子幂等同步进库。
 *
 * **只补不覆盖**：`ON CONFLICT DO NOTHING`。种子的职责是「保证内置那几类存在」，
 * 不是「每次启动把人改过的词表推平」——运营加在 `SUBORDINATE_TO` 上的那十几个
 * 新写法，不能因为重启就没了。
 *
 * @returns 本次真正插入的条数（已存在的不算）。
 */
export async function seedVocabulary(): Promise<number> {
  const seed = builtinVocabulary();
  const all: Array<[VocabularyKind, VocabularyType, number]> = [
    ...seed.relations.map((t, i) => ["relation", t, i] as [VocabularyKind, VocabularyType, number]),
    ...seed.entities.map((t, i) => ["entity", t, i] as [VocabularyKind, VocabularyType, number]),
  ];
  let written = 0;
  for (const [kind, t, order] of all) {
    /*
     * 种子行（source='builtin'）**要跟着代码更新**，不能只插不改。
     *
     * 原来是 DO NOTHING：类型已存在就整行跳过，于是往种子里补的归一词条
     * 永远进不了已有的那些类型。实测踩到——给 ALLIED_WITH 补了「合作」，
     * 本地库里那行还是旧的 6 个词，线上同理。发了版、词表没变，查都难查。
     *
     * 但运营在管理端改过的行（source='discovered'）绝不能被种子盖回去：
     * 那是人根据真实拆书结果调出来的，比代码里的出厂值新。
     * 所以 WHERE 限定只更新 builtin 行——两边各自的权威范围写进 SQL 里，
     * 而不是靠"记得别覆盖"。
     */
    const rows = await query<{ name: string }>(
      `INSERT INTO ${VOCABULARY_TABLE}
         (kind, name, zh, description, lexicon, attributes, sort_order, source, is_symmetric)
       VALUES ($1,$2,$3,$4,$5::text[],$6::text[],$7,'builtin',$8)
       ON CONFLICT (kind, name) DO UPDATE SET
         zh = EXCLUDED.zh,
         description = EXCLUDED.description,
         lexicon = EXCLUDED.lexicon,
         attributes = EXCLUDED.attributes,
         sort_order = EXCLUDED.sort_order,
         is_symmetric = EXCLUDED.is_symmetric,
         updated_at = now()
       WHERE ${VOCABULARY_TABLE}.source = 'builtin'
       RETURNING name`,
      [kind, t.name, t.zh, t.description, [...t.lexicon], [...t.attributes], order,t.symmetric??false],
    );
    written += rows?.length ?? 0;
  }
  return written;
}

/* ── 拆书发现的新设定，自动入库 ── */

/**
 * 把模型给的 `code` 变成受控名。
 *
 * 拆书提示词要求模型给新类别附 `displayLabels`，其中 `code` 是稳定英文编码
 * （形如 `DreamLinked`）。两类的形状要求不一样：
 *   - 实体类型只作属性值用 → 保持 `DreamLinked`；
 *   - 关系类型要拼进 Cypher 的边标签 → 必须是 `DREAM_LINKED`。
 *
 * 形状不合法就返回 undefined，调用方跳过——**这条不能放宽**：
 * 这张表现在会被拆书自动写入，而边标签是拼进 Cypher 的，
 * 一个带反引号的名字就是注入。
 */
export function controlledNameFromCode(kind: VocabularyKind, code: string): string | undefined {
  const trimmed = code?.trim();
  if (!trimmed) return undefined;
  const name = kind === "relation"
    // DreamLinked → DREAM_LINKED；已经是 SCREAMING_SNAKE 的原样保留。
    ? trimmed.replace(/([a-z0-9])([A-Z])/gu, "$1_$2").replace(/[\s-]+/gu, "_").toUpperCase()
    : trimmed.replace(/[\s_-]+/gu, "");
  return NAME_SHAPE[kind].test(name) ? name : undefined;
}

/**
 * 拆书发现设定一律保留。关系词先作为 raw 候选，清洗后才能进入正式词表。
 *
 * 这是设定库能随拆书长大的那一环，而且是**先落后洗**：进门不拦，拦的是「生效」。
 *   - 模型给了可用的 `code` → 直接 `active`，这本书后面的关系立刻能归一到它；
 *   - 没给、或 code 形状不合法 → 落 `status='raw'`，原词完整保留，等清洗。
 *
 * 为什么「生效」这一关不能省：关系类型名会被字符串拼进 Cypher 的边标签
 * （Cypher 不支持参数化边标签），带反引号的名字进到那个位置就是注入执行。
 * 所以 raw 行不参与归一、不进提示词、不当边标签——但它**在库里**，
 * 扫得到、洗得动，而不是只躺在某条边的属性上没人知道。
 *
 * 失败不抛：这是增益不是事实源。落不进去顶多少一个词，
 * 不该让跑了几小时的拆书因此中断。
 *
 * @returns 立刻可用的受控名；落成 raw 或失败时返回 undefined。
 */
/**
 * 吞掉写入异常，但**出声**。
 *
 * 学词表失败不该中断拆书（这是增益不是事实源），但「吞掉」不等于「隐身」：
 * 这里的 `.catch(() => [])` 曾经藏过一个真的 schema bug——084 建表用 `_v2`
 * 再改名，约束名跟着留了 `_v2` 前缀，085 想换掉它时名字对不上、
 * `DROP CONSTRAINT IF EXISTS` 静默没生效，于是所有 raw 行写入全失败，
 * 而日志里一个字都没有，发现的新设定悄悄全丢。
 */
const swallow = (context: string) => (error: unknown): never[] => {
  console.warn(`[拆书·词表] ${context}（不影响拆书继续）：${(error as Error).message}`);
  return [];
};

export async function learnVocabularyType(input: {
  readonly kind: VocabularyKind;
  /** 模型用的原词，如「共享梦境」。一律保留。 */
  readonly raw: string;
  /** 模型给的稳定英文编码，如 `DreamLinked`。没有就先落 raw。 */
  readonly code?: string;
  readonly zh?: string;
  readonly description?: string;
  /** 哪本书带进来的，排查「这个类型哪来的」用。 */
  readonly book?: string;
}): Promise<string | undefined> {
  const raw = input.raw?.trim();
  if (!raw) return undefined;
  // 关系类别是固定表：拆书冒出来的关系说法走关系词库与边上的原词，不进词表。
  if (input.kind === "relation") return undefined;
  const name = input.code ? controlledNameFromCode(input.kind, input.code) : undefined;

  if (!name) {
    // 定不了名：先落 raw，原词留着，等清洗。不拦、不丢。
    await query(
      `INSERT INTO ${VOCABULARY_TABLE} (kind, name, raw, zh, description, source, status, discovered_from)
       SELECT $1, NULL, $2, coalesce($3,''), coalesce($4,''), 'discovered', 'raw', $5
        WHERE NOT EXISTS (SELECT 1 FROM ${VOCABULARY_TABLE} WHERE kind=$1 AND raw=$2)
       ON CONFLICT (kind, raw) WHERE name IS NULL DO UPDATE SET updated_at = now()`,
      [input.kind, raw, input.zh ?? null, input.description ?? null, input.book ?? null],
    ).catch(swallow(`落 raw 失败：${input.kind}/${raw}`));
    return undefined;
  }

  const rows = await query<{ name: string }>(
    `INSERT INTO ${VOCABULARY_TABLE}
       (kind, name, raw, zh, description, lexicon, source, status, discovered_from)
     VALUES ($1, $2, $3, coalesce($4,''), coalesce($5,''), ARRAY[$3::text], 'discovered', 'active', $6)
     ON CONFLICT (kind, name) DO UPDATE SET
       -- 已有的类型：只追加说法，不动它的中文名与描述（可能是人工改过的）。
       lexicon = CASE WHEN $3::text = ANY(${VOCABULARY_TABLE}.lexicon)
                      THEN ${VOCABULARY_TABLE}.lexicon
                      ELSE ${VOCABULARY_TABLE}.lexicon || $3::text END,
       updated_at = now()
     RETURNING name`,
    [input.kind, name, raw, input.zh ?? null, input.description ?? null, input.book ?? null],
  ).catch(swallow(`入库失败：${input.kind}/${name}`));
  if (rows.length === 0) return undefined;

  // 当场生效：这本书后面的章节、以及下一本书，立刻就能归一到它。
  await refreshVocabulary().catch(() => undefined);
  return name;
}

/** 模型给新类别附的展示标签。 */
export interface DisplayLabel {
  readonly dimension: string;
  readonly code: string;
  readonly zh: string;
  readonly en: string;
}

/**
 * 从模型输出里挑出某个原词对应的 `displayLabels` 条目。
 *
 * 拆书提示词要求模型把新类别的标签放在承载结果的对象上：
 * `{"dimension":"relationship","code":"DreamLinked","zh":"共享梦境","en":"Dream linked"}`。
 * 关联靠「code、zh、en 至少一项与原有分类标签一致」——所以三个字段都要比。
 *
 * 各种畸形输入（null、不是数组、条目缺字段）一律返回 undefined，不抛：
 * 这在拆书热路径上，为一个畸形字段抛异常等于废掉整本书。
 */
export function displayLabelFor(
  source: unknown, dimensions: ReadonlyArray<string>, raw: string,
): DisplayLabel | undefined {
  const labels = (source as { displayLabels?: unknown } | null)?.displayLabels;
  if (!Array.isArray(labels)) return undefined;
  const needle = String(raw ?? "").trim().toLowerCase();
  if (!needle) return undefined;
  for (const entry of labels) {
    if (!entry || typeof entry !== "object") continue;
    const l = entry as Partial<DisplayLabel>;
    if (!dimensions.includes(String(l.dimension ?? ""))) continue;
    const matches = [l.code, l.zh, l.en]
      .some((v) => typeof v === "string" && v.trim().toLowerCase() === needle);
    if (!matches) continue;
    const code = String(l.code ?? "").trim();
    if (!code) continue;
    return { dimension: String(l.dimension), code, zh: String(l.zh ?? "").trim(), en: String(l.en ?? "").trim() };
  }
  return undefined;
}

/* ── 清洗：正式关系投影之前决定候选归宿 ── */

/** 这本书新冒出来的说法。`name` 为空说明还没定名（status='raw'）。 */
export interface VocabularyDiscovery {
  readonly kind: VocabularyKind;
  readonly raw: string;
  readonly name: string | null;
  readonly zh: string;
}

/** 模型给每条发现的归宿。 */
export type CleanupDecision =
  | { readonly raw: string; readonly action: "merge"; readonly into: string }
  | { readonly raw: string; readonly action: "promote"; readonly code: string; readonly zh?: string }
  | { readonly raw: string; readonly action: "drop" };

/** 读出某本书在这次拆解里贡献的所有新说法。 */
export async function listBookDiscoveries(book: string): Promise<VocabularyDiscovery[]> {
  const rows = await query<{ kind: VocabularyKind; raw: string | null; name: string | null; zh: string }>(
    `SELECT kind, raw, name, zh FROM ${VOCABULARY_TABLE}
      WHERE source = 'discovered' AND discovered_from = $1 AND status <> 'disabled'
      ORDER BY kind, coalesce(raw, name)`, [book]);
  return rows
    .filter((r) => (r.raw ?? "").trim())
    .map((r) => ({ kind: r.kind, raw: r.raw!.trim(), name: r.name, zh: r.zh ?? "" }));
}

/**
 * 执行一条清洗决策。
 *
 * 三种归宿：
 *   - `merge`   并进已有类型的说法表；这条发现自己停用（它不该是独立一类）。
 *   - `promote` 定名生效；原词进它自己的说法表。
 *   - `drop`    停用；**不删**——留着记录，免得同一个词下次拆书再被收一遍。
 *
 * 失败不抛：清洗是增益。某一条没洗成，它仍是 raw/active，下次还能洗。
 */
export async function applyCleanupDecision(
  kind: VocabularyKind, decision: CleanupDecision,
): Promise<"merged" | "promoted" | "dropped" | "skipped"> {
  const raw = decision.raw.trim();
  if (!raw) return "skipped";
  // 关系类别是固定表：不再把拆书冒出来的说法并进或提升成关系类型。
  if (kind === "relation") return "skipped";

  if (decision.action === "merge") {
    const into = decision.into.trim();
    // 只能并进**已经生效**的受控类型，不能并到一个 raw 行上。
    const ok = await query<{ name: string }>(
      `UPDATE ${VOCABULARY_TABLE}
          SET lexicon = CASE WHEN $3::text = ANY(lexicon) THEN lexicon ELSE lexicon || $3::text END,
              updated_at = now()
        WHERE kind = $1 AND name = $2 AND status = 'active' RETURNING name`,
      [kind, into, raw]).catch(swallow(`并入 ${into} 失败`));
    if (ok.length === 0) return "skipped";
    // 这条发现本身不该独立存在了。
    await query(
      `UPDATE ${VOCABULARY_TABLE} SET status = 'disabled', updated_at = now()
        WHERE kind = $1 AND raw = $2 AND source = 'discovered' AND coalesce(name,'') <> $3`,
      [kind, raw, into]).catch(swallow(`停用被合并的发现 ${raw} 失败`));
    return "merged";
  }

  if (decision.action === "promote") {
    const name = controlledNameFromCode(kind, decision.code);
    // 定名仍然要过形状校验：它马上就要成为 Cypher 的边标签。
    if (!name) return "skipped";
    const ok = await query<{ name: string }>(
      `WITH promoted AS (
         INSERT INTO ${VOCABULARY_TABLE} (kind,name,raw,zh,description,lexicon,source,status,discovered_from)
         SELECT kind,$3,$2,coalesce(nullif($4::text,''),zh),description,ARRAY[$2::text],source,'active',discovered_from
          FROM ${VOCABULARY_TABLE} WHERE kind=$1 AND raw=$2 AND source='discovered' LIMIT 1
         ON CONFLICT (kind,name) DO UPDATE SET status='active',updated_at=now(),
           lexicon=CASE WHEN $2::text=ANY(${VOCABULARY_TABLE}.lexicon) THEN ${VOCABULARY_TABLE}.lexicon ELSE ${VOCABULARY_TABLE}.lexicon || $2::text END
         RETURNING id,name
       ), retired AS (
         UPDATE ${VOCABULARY_TABLE} SET status='disabled',updated_at=now()
          WHERE kind=$1 AND raw=$2 AND source='discovered' AND id NOT IN (SELECT id FROM promoted)
          AND EXISTS(SELECT 1 FROM promoted)
       ) SELECT name FROM promoted`,
      [kind, raw, name, decision.zh ?? null]).catch(swallow(`定名 ${name} 失败`));
    return ok.length > 0 ? "promoted" : "skipped";
  }

  const dropped = await query(
    `UPDATE ${VOCABULARY_TABLE} SET status = 'disabled', updated_at = now()
      WHERE kind = $1 AND raw = $2 AND source = 'discovered' RETURNING id`,
    [kind, raw]).catch(swallow(`停用 ${raw} 失败`));
  return dropped.length ? "dropped" : "skipped";
}
