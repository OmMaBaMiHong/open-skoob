/**
 * 钉住一个隐性依赖：`SELECT *, slug AS id` 里重名列的取值规则。
 *
 * ── 背景 ──
 *
 * 迁移 096 之后，库里的 `id` 是 bigint 代理主键，业务身份是 `slug`。
 * 但应用层（以及它上面的所有代码）说的 `row.id` 一直指业务 id。
 *
 * `general-agent-store.ts` 里有 18 处 `SELECT *`，而 `.id` 的消费点有 59 处，
 * 其中不少 `.id` 根本不是数据库行。逐个改成 `.slug` 又啰嗦又容易改错，
 * 所以那里补了一列同名别名（`const ALL = "*, slug AS id"`），靠
 * **重名列后者覆盖前者**让 `row.id` 仍是业务 id。
 *
 * ── 这条用例存在的理由 ──
 *
 * 那是 node-pg 的行为，不是 SQL 标准承诺的东西：Postgres 允许结果集里出现
 * 两个同名列，至于驱动把哪个放进 row 对象，取决于驱动怎么建对象。
 * 一旦升级 pg 或换驱动后这个顺序变了，症状会非常难查——不是报错，而是
 * 各处 `row.id` 悄悄变成 7、13 这样的数字，然后 `WHERE slug='7'` 查不到，
 * 表现成「任务执行权已变更」「会话不存在」这类风马牛不相及的错。
 *
 * 所以把它钉在这里：**它一旦变了，先红的是这条用例，不是线上。**
 */
import { expect, it } from "vitest";
import { Pool } from "pg";

const URL = process.env.SKOOB_DATABASE_URL?.trim();

it.skipIf(!URL)("重名列取后者：SELECT *, slug AS id 的 row.id 是业务 id", async () => {
  const pool = new Pool({ connectionString: URL, max: 1 });
  try {
    // 不建表，直接用子查询摆出和真实查询一样的形状：
    // 一个 bigint 的 id（代理主键）+ 一个 text 的 slug（业务键）。
    const result = await pool.query(
      `SELECT *, slug AS id FROM (SELECT 7::bigint AS id, 'run-abc'::text AS slug) t`,
    );

    // 驱动确实吐了三列，且有两列都叫 id——这是前提，先断言它成立。
    expect(result.fields.map((f) => f.name)).toEqual(["id", "slug", "id"]);
    // 关键：row 对象里取到的是**后面那个**（别名），也就是业务 id。
    expect(result.rows[0]!.id).toBe("run-abc");
    expect(result.rows[0]!.slug).toBe("run-abc");
  } finally {
    await pool.end();
  }
});

it.skipIf(!URL)("RETURNING 同样适用——lease 拿到的必须是业务 id", async () => {
  const pool = new Pool({ connectionString: URL, max: 1 });
  try {
    // 真实场景：UPDATE ... RETURNING *, slug AS id。
    // 不带别名时 lease.id 会变成数字，随后 `WHERE slug=<数字>` 查不到，
    // 报出来的是「任务执行权已变更」——和真实原因毫无关系的错。
    await pool.query("CREATE TEMP TABLE id_alias_probe (id BIGINT GENERATED ALWAYS AS IDENTITY, slug TEXT NOT NULL)");
    const returned = await pool.query(
      "INSERT INTO id_alias_probe (slug) VALUES ($1) RETURNING *, slug AS id", ["run-xyz"]);
    expect(returned.rows[0]!.id).toBe("run-xyz");
  } finally {
    await pool.end();
  }
});
