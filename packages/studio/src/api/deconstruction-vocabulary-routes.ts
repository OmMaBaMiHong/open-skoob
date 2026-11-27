/**
 * 拆书受控词表的管理接口。
 *
 * 词表是平台资产：拆的书越多，关系类型越多（宫斗要「份位」、仙侠要「道侣」、
 * 都市要「带教」）。以前它锁在 `masters.ts` 的 TS 常量里，加一类要发一次版；
 * 现在活在库里，这组接口就是改它的地方。
 *
 * 读接口对所有登录用户开放（前端要拿中文展示名），写接口只给管理员——
 * 词表决定图谱里的边类型，写错一条会影响全站已拆和将拆的书。
 */
import { Hono } from "hono";
import { z } from "zod";
import {
  currentVocabulary, refreshVocabulary,
  VOCABULARY_TABLE, NAME_SHAPE, type VocabularyKind,
} from "@skoob/core";
import { queryStrict } from "@skoob/core/db";
import { identityOf, isAdminRequest } from "./auth-context.js";

/**
 * 关系类别是封闭的固定表（core/tianwang/relation-categories.ts），运行时不读库里的关系行。
 * 后台再写关系类型只会造出「看着生效、其实不生效」的条目，所以直接拒，并说清楚去哪改。
 */
const RELATION_FIXED_MESSAGE = "关系类别是固定表，由产品评审后在代码里调整（relation-categories.ts）；原词与近义写法走关系词库，不需要在这里加类型。";

/**
 * 词条的可写字段。
 *
 * `name` 的形状校验是**安全边界**：关系类型要拼进 Cypher 的边标签
 * （边标签不支持参数化），所以这里、库里的 CHECK、以及读出来之后
 * 各有一道，三道都不能省。
 */
const UpsertSchema = z.object({
  zh: z.string().trim().max(32).optional(),
  description: z.string().trim().max(200).optional(),
  lexicon: z.array(z.string().trim().min(1).max(32)).max(500).optional(),
  /** 抽取字段提示，只有实体类型用得上；关系类型传了也存，但没人读。 */
  attributes: z.array(z.string().trim().min(1).max(64)).max(64).optional(),
  sortOrder: z.number().int().min(0).max(100000).optional(),
  status: z.enum(["active", "disabled"]).optional(),
});

/** 实体与关系同住一张表，`kind` 区分——不再是「选哪张表」。 */
const isKind = (value: string): value is VocabularyKind =>
  value === "entity" || value === "relation";

interface Row {
  id: string; kind: VocabularyKind; name: string | null; raw: string | null; zh: string; description: string;
  lexicon: string[] | null; attributes: string[] | null;
  source: "builtin" | "discovered"; status: "raw" | "active" | "disabled";
  discovered_from: string | null; sort_order: number;
}

const COLUMNS = "id, kind, name, raw, zh, description, lexicon, attributes, source, status, discovered_from, sort_order";

const toJson = (r: Row) => ({
  id: r.id, kind: r.kind, name: r.name, raw: r.raw, zh: r.zh, description: r.description,
  lexicon: r.lexicon ?? [], attributes: r.attributes ?? [],
  source: r.source, status: r.status, discoveredFrom: r.discovered_from,
  sortOrder: r.sort_order,
});

export function createDeconstructionVocabularyRoutes(): Hono {
  const app = new Hono();

  /**
   * 当前生效的词表（含来源）。
   *
   * 前端的关系类型中文名从这里取，不再在 tsx 里硬编码一张对照表——
   * 硬编码的那张表新增类型时不会更新，用户会看到 `CONTRACTED_WITH` 这种原文。
   */
  app.get("/api/v1/deconstruction/vocabulary", async (c) => {
    if (!(await identityOf(c)).loggedIn) return c.json({ error: "LOGIN_REQUIRED" }, 401);
    const v = currentVocabulary();
    c.header("Cache-Control", "no-store");
    return c.json({
      source: v.source,
      relations: v.relations.map((t) => ({ name: t.name, zh: t.zh, description: t.description })),
      entities: v.entities.map((t) => ({ name: t.name, zh: t.zh, description: t.description })),
    });
  });

  app.use("/api/v1/admin/deconstruction/vocabulary/*", async (c, next) => {
    if (!await isAdminRequest(c)) return c.json({ error: "ADMIN_REQUIRED" }, 403);
    await next();
  });

  /** 管理端看全量（含停用项和归一词表）。 */
  app.get("/api/v1/admin/deconstruction/vocabulary/:kind", async (c) => {
    const kind = c.req.param("kind");
    if (!isKind(kind)) return c.json({ error: "UNKNOWN_KIND" }, 400);
    const rows = await queryStrict<Row>(
      `SELECT ${COLUMNS} FROM ${VOCABULARY_TABLE}
        WHERE kind = $1 AND ($2::text IS NULL OR status = $2::text)
        ORDER BY sort_order, name`, [kind, c.req.query("status") ?? null]);
    c.header("Cache-Control", "no-store");
    return c.json({ items: rows.map(toJson) });
  });

  /**
   * 新增或改一条。
   *
   * 改完立刻刷新进程内快照——不刷的话这次改动要等重启才生效，
   * 而「改完马上拆一本看看」正是运营维护词表的方式。
   */
  app.put("/api/v1/admin/deconstruction/vocabulary/:kind/:name", async (c) => {
    const kind = c.req.param("kind");
    if (!isKind(kind)) return c.json({ error: "UNKNOWN_KIND" }, 400);
    if (kind === "relation") return c.json({ error: "RELATION_CATEGORIES_FIXED", message: RELATION_FIXED_MESSAGE }, 409);
    const name = c.req.param("name");
    if (!NAME_SHAPE[kind].test(name)) {
      return c.json({
        error: "INVALID_NAME",
        message: "实体类型名只能是首字母大写的字母数字（如 Character）。",
      }, 400);
    }
    const parsed = UpsertSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!parsed.success) return c.json({ error: "INVALID_BODY", message: parsed.error.message }, 400);
    const p = parsed.data;
    const rows = await queryStrict<Row>(
      // 参数一律显式转型：`coalesce($4,'{}')` 里的字面量会被当成 text，
      // 撞上 text[] 的列直接报「is of type text[] but expression is of type text」。
      `INSERT INTO ${VOCABULARY_TABLE}
         (kind, name, zh, description, lexicon, attributes, sort_order, status, source)
       VALUES ($1::text, $2::text, coalesce($3::text,''), coalesce($4::text,''),
               coalesce($5::text[],'{}'::text[]), coalesce($6::text[],'{}'::text[]),
               coalesce($7::integer,1000), coalesce($8::text,'active'), 'discovered')
       ON CONFLICT (kind, name) DO UPDATE SET
         zh          = coalesce($3::text, ${VOCABULARY_TABLE}.zh),
         description = coalesce($4::text, ${VOCABULARY_TABLE}.description),
         lexicon     = coalesce($5::text[], ${VOCABULARY_TABLE}.lexicon),
         attributes  = coalesce($6::text[], ${VOCABULARY_TABLE}.attributes),
         sort_order  = coalesce($7::integer, ${VOCABULARY_TABLE}.sort_order),
         status      = coalesce($8::text, ${VOCABULARY_TABLE}.status),
         updated_at  = now()
       RETURNING ${COLUMNS}`,
      [kind, name, p.zh ?? null, p.description ?? null,
       p.lexicon ?? null, p.attributes ?? null, p.sortOrder ?? null, p.status ?? null],
    );
    const v = await refreshVocabulary();
    return c.json({ item: rows[0] ? toJson(rows[0]) : null, source: v.source });
  });

  /**
   * 停用一条（内置项不删，只停用）。
   *
   * 不做物理删除：图里已经有边指着这个类型，删掉词条只会让那些边失去解释，
   * 不会让它们消失。停用之后模型不再被建议使用它，老边照常可查。
   */
  app.delete("/api/v1/admin/deconstruction/vocabulary/:kind/:name", async (c) => {
    const kind = c.req.param("kind");
    if (!isKind(kind)) return c.json({ error: "UNKNOWN_KIND" }, 400);
    if (kind === "relation") return c.json({ error: "RELATION_CATEGORIES_FIXED", message: RELATION_FIXED_MESSAGE }, 409);
    const name = c.req.param("name");
    if (!NAME_SHAPE[kind].test(name)) return c.json({ error: "INVALID_NAME" }, 400);
    const rows = await queryStrict<Row>(
      `UPDATE ${VOCABULARY_TABLE} SET status = 'disabled', updated_at = now()
        WHERE kind = $1 AND name = $2 RETURNING ${COLUMNS}`, [kind, name]);
    if (rows.length === 0) return c.json({ error: "NOT_FOUND" }, 404);
    await refreshVocabulary();
    return c.json({ item: toJson(rows[0]!) });
  });

  return app;
}
