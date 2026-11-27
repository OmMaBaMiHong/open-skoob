/**
 * 章卡字段登记表 —— 契约的单一来源。
 *
 * 审计结论（deconstruction-code-audit.md 缺陷 A）：「章卡」这一个形状被手写了
 * 八份——提示词字段说明、示例 JSON、zod schema、物化函数、端口接口、适配器
 * 映射、Cypher SET、Cypher SELECT。同一个「掐料」bug 在四层独立出现过：
 * 每处单看都只是「没传」，合起来是字段静默消失。
 *
 * 从此字段只在这里登记一次，以下四样**生成**出来：
 *
 *   1. 提示词的字段说明（`chapterCardPromptDoc`）
 *   2. 提示词的示例 JSON（`chapterCardExampleJson`）
 *   3. 落库的 SET 子句与参数（`chapterCardPersistence`）
 *   4. 回读的列清单（`chapterCardReadColumns`）
 *
 * zod schema 仍然手写（它带 preprocess 归一器，生成不划算），但有一条
 * 漂移测试钉着：schema 的键必须与登记表一致，少一个多一个都测不过。
 *
 * 加字段的流程从「改八处、漏一处静默丢数据」变成「登记一次 + schema 加一行，
 * 漂移测试兜底」。
 */

/** 一个字段怎么落库。 */
export type CardFieldPersist =
  /** 单列。 */
  | { readonly column: string; readonly cypherDefault: string }
  /** 拆成多列（如 foreshadow → planted/paid 两列）。 */
  | { readonly columns: ReadonlyArray<{ readonly column: string; readonly path: string; readonly cypherDefault: string }> }
  /** 不落列（appearances 走 FEATURES 边；evidenceNodeIds 被证据解析消费）。 */
  | { readonly special: "features-edges" | "consumed-by-evidence" | "scored-later" };

export interface ChapterCardField {
  /** draft/schema 里的键名（camelCase）。 */
  readonly key: string;
  /** 提示词里的字段说明——写给模型看的，务必具体。 */
  readonly zh: string;
  /** 示例 JSON 里的示例值。示例即模板：模型会照抄形状，空数组会教出空数组。 */
  readonly example: unknown;
  readonly persist: CardFieldPersist;
}

/* 与写书侧 CyclePlanOutput.chapters[] 的对齐关系（对齐契约三·五节）：
 *   summary↔summary  events↔core_event  hooks↔ending_hook  rhythmPosition↔role_in_cycle
 *   stateChanges↔state_delta  purpose↔purpose  nextChapterBridge↔next_chapter_bridge  */
export const CHAPTER_CARD_FIELDS: ReadonlyArray<ChapterCardField> = [
  {
    key: "summary",
    zh: "summary：本章讲了什么，2-4 句，具体到人和事。",
    example: "朱慈入宫面圣，史湘云等被安排进荣国府。",
    persist: { column: "summary", cypherDefault: "''" },
  },
  {
    key: "events",
    zh: "events：本章的关键事件，逐条列，每条一句。未发现明确事件时填 []，不要为凑数量编造。",
    example: ["朱慈入宫", "众人迁入荣国府"],
    persist: { column: "events", cypherDefault: "[]" },
  },
  {
    key: "stateChanges",
    zh: "stateChanges：本章前后**世界状态的变化**（谁掌了权、谁死了、什么东西易手）。没有实质变化就留空数组——过渡章确实存在。",
    example: ["荣国府易主"],
    persist: { column: "state_changes", cypherDefault: "[]" },
  },
  {
    key: "purpose",
    zh: "purpose：这一章为什么存在——它为剧情推进了什么。原文没有依据时留空，不补造目的。",
    example: "把主角送进权力中心，铺开朝堂线",
    persist: { column: "purpose", cypherDefault: "''" },
  },
  {
    key: "nextChapterBridge",
    zh: "nextChapterBridge：本章结尾如何引出下一章（钩子指向什么、悬而未决的是什么）。",
    example: "皇帝召见的用意未明",
    persist: { column: "next_bridge", cypherDefault: "''" },
  },
  {
    key: "hooks",
    zh: "hooks：章末钩子的**内容**——结尾抛出的悬念/反转本身，有多少记录多少，没有则留空。实测教训：只填 hookType 不填 hooks，钩子就丢了。",
    example: ["皇帝深夜单独召见，用意成谜"],
    persist: { column: "hooks", cypherDefault: "[]" },
  },
  {
    key: "readerRewards",
    zh: "readerRewards：本章给读者的爽点/情绪回报（打脸、揭秘、感情推进），没有就留空数组。",
    example: ["当众驳倒刁难的管事"],
    persist: { column: "reader_rewards", cypherDefault: "[]" },
  },
  {
    key: "signatureLines",
    zh: "signatureLines：本章**真正干活的关键句**原文摘录，每条写成「原句｜作用」。作用用开放标签，例如 规则外显（把世界规则说成一句能被记住的话，如「斗之力，三段！」）/ 宣言（主角立誓、翻身句，如「莫欺少年穷」）/ 威名（借旁人之口立人物分量，如「我儿王腾有大帝之姿」）/ 金句锚点（前文埋下、后文回响的句子）。只摘原文、不改写；一章 0–3 条，没有就留空数组，不凑数。",
    example: ["斗之力，三段！｜规则外显"],
    persist: { column: "signature_lines", cypherDefault: "[]" },
  },
  {
    key: "rhythmPosition",
    zh: "rhythmPosition：本章在情节节奏里的位置，使用原书实际的节奏标签，setup/escalation/reversal/climax/payoff/transition 只是示例，新标签原样保留。",
    example: "escalation",
    persist: { column: "rhythm", cypherDefault: "''" },
  },
  {
    key: "appearances",
    zh: "appearances：本章**出场**的实体，类型开放，以下只是示例——Character 角色（人物）；Organization 势力（门派/宗族/国家/组织等由人组成的集体——注意：门派名字同时是地名时（如「初圣宗」），作为集体算势力、作为场地算地点，拿不准就两条都记）；Location 地点（纯地理空间：山峰、宫殿、岛屿）；Artifact 器物（法宝/兵器/典籍/丹药）；Rule 规则（功法/术法/制度/世界法则）；Resource 资源（灵石/货币/材料/兵马/人脉等可消耗、可交易的东西）。只记真正出场或被实质提及的，一笔带过的地名不算。firstAppearance 标记它是不是第一次登场。",
    example: [{ name: "朱慈", type: "Character", firstAppearance: false }, { name: "荣国府", type: "Organization", firstAppearance: true }, { name: "宁荣街", type: "Location", firstAppearance: true }],
    persist: { special: "features-edges" },
  },
  {
    key: "hookType",
    zh: "hookType：钩子的开放分类，例如悬念式 / 反转式 / 情绪炸弹式 / 信息投放式；作品有新的写法就使用贴切的新标签，不局限于示例。确实没有钩子时 hooks 留空、这里填「无」。",
    example: "悬念式",
    persist: { column: "hook_type", cypherDefault: "''" },
  },
  {
    key: "climaxLevel",
    zh: "climaxLevel：本章爽点的量级。small=角色妙语/小反转/技能解锁；medium=完整打脸/关系突破/实力跃升；large=Boss 战逆转/身份曝光/伏笔集中回收。没有填 none。也可以使用作品特有的新标签；无法判定则留空，不等同于 none。",
    example: "none",
    persist: { column: "climax_level", cypherDefault: "''" },
  },
  {
    key: "place",
    zh: "place：本章主要场景。",
    example: "皇城",
    persist: { column: "place", cypherDefault: "''" },
  },
  {
    key: "timeJump",
    zh: "timeJump：本章相对上一章是否发生叙事时间跳跃（闪回、跨月跨年）。",
    example: false,
    persist: { column: "time_jump", cypherDefault: "false" },
  },
  {
    key: "foreshadow",
    zh: "foreshadow.planted / paidOff：本章埋下或回收的伏笔，写标题即可。没有就留空数组。",
    example: { planted: ["御赐玉佩的来历"], paidOff: [] },
    persist: {
      columns: [
        { column: "foreshadow_planted", path: "planted", cypherDefault: "[]" },
        { column: "foreshadow_paid", path: "paidOff", cypherDefault: "[]" },
      ],
    },
  },
  {
    key: "emotion",
    zh: "emotion 留默认值不要填——情绪强度在后续统一打分，这里打会因为分批而基准不一致。",
    example: { intensity: 0, valence: 0 },
    persist: { special: "scored-later" },
  },
  {
    key: "evidenceNodeIds",
    zh: "evidenceNodeIds：只能引用该章 evidenceNodes 中的 id，至少一个。",
    example: ["chapter-evidence-id"],
    persist: { special: "consumed-by-evidence" },
  },
];

/** 提示词的字段说明——逐条生成，与登记表永不漂移。 */
export function chapterCardPromptDoc(): ReadonlyArray<string> {
  return CHAPTER_CARD_FIELDS.map((field) => field.zh);
}

/** 提示词的示例 JSON。示例即模板，示例值来自登记表。 */
export function chapterCardExampleJson(): string {
  const example: Record<string, unknown> = { chapterNodeId: "chapter-id" };
  for (const field of CHAPTER_CARD_FIELDS) example[field.key] = field.example;
  return JSON.stringify({ cards: [example] });
}

/** 登记表里的全部键——漂移测试拿它对 zod schema。 */
export function chapterCardFieldKeys(): ReadonlyArray<string> {
  return CHAPTER_CARD_FIELDS.map((field) => field.key);
}

/**
 * 落库的 SET 子句与参数装配。
 *
 * 用法（studio 纪事师）：
 *   const { setClause, params } = chapterCardPersistence("c");
 *   graph.executeWrite(`MATCH … SET ${setClause}, c.card_at = datetime()`,
 *                      { graphId, number, ...params(card) });
 */
export function chapterCardPersistence(alias = "c"): {
  readonly setClause: string;
  params(card: Readonly<Record<string, unknown>>): Record<string, unknown>;
} {
  type Slot = { column: string; param: string; read(card: Readonly<Record<string, unknown>>): unknown };
  const slots: Slot[] = [];
  for (const field of CHAPTER_CARD_FIELDS) {
    const persist = field.persist;
    if ("column" in persist) {
      slots.push({
        column: persist.column,
        param: field.key,
        read: (card) => card[field.key] ?? defaultOf(persist.cypherDefault),
      });
    } else if ("columns" in persist) {
      for (const sub of persist.columns) {
        slots.push({
          column: sub.column,
          param: `${field.key}_${sub.path}`,
          read: (card) => {
            const parent = card[field.key];
            const value = parent && typeof parent === "object"
              ? (parent as Record<string, unknown>)[sub.path]
              : undefined;
            return value ?? defaultOf(sub.cypherDefault);
          },
        });
      }
    }
    // special 字段不落列
  }
  return {
    setClause: [...slots.map((slot) => `${alias}.${slot.column} = $${slot.param}`), `${alias}.card_payload_json = $cardPayloadJson`].join(", "),
    params(card) {
      const out: Record<string, unknown> = { cardPayloadJson: JSON.stringify(card) };
      for (const slot of slots) {
        const value = slot.read(card);
        // Neo4j 参数不吃 readonly 数组的类型，浅拷贝一份可变的。
        out[slot.param] = Array.isArray(value) ? [...value] : value;
      }
      return out;
    },
  };
}

/** 回读列清单：`coalesce(c.hooks, []) AS hooks, …`。别名与登记表键一致。 */
export function chapterCardReadColumns(alias = "c"): string {
  const parts: string[] = [`${alias}.card_payload_json AS cardPayloadJson`];
  for (const field of CHAPTER_CARD_FIELDS) {
    const persist = field.persist;
    if ("column" in persist) {
      parts.push(`coalesce(${alias}.${persist.column}, ${persist.cypherDefault}) AS ${field.key}`);
    } else if ("columns" in persist) {
      for (const sub of persist.columns) {
        parts.push(`coalesce(${alias}.${sub.column}, ${sub.cypherDefault}) AS ${field.key}_${sub.path}`);
      }
    }
  }
  return parts.join(",\n              ");
}

function defaultOf(cypherDefault: string): unknown {
  if (cypherDefault === "[]") return [];
  if (cypherDefault === "false") return false;
  if (cypherDefault === "''") return "";
  return cypherDefault.replaceAll("'", "");
}
