import { beforeAll,afterAll,expect,it } from "vitest";
import { readFile } from "node:fs/promises";
import { createPgCatalogSchema,hasCatalogDatabase,type PgCatalogSchema } from "./helpers/pg-catalog-schema.js";
import { SYNOPSIS_STYLE } from "../creation-loop/platform-templates.js";
let db:PgCatalogSchema;
/*
 * 072 是历史迁移，这条用例把它**拿到今天的 schema 上重放**。
 *
 * 迁移 096 把 tianmo_copy_cleanup_archive 的 text 主键 id 改名成了 slug
 * （id 腾给 bigint 代理主键）。真实迁移链里 072 跑在 096 之前，那时列还叫 id，
 * 所以 072 本身不用改，也不该改——改已应用的迁移只会让新库跑不起来。
 * 需要翻译的是这条**重放**：把 072 里对这张表的 id 写成今天的列名。
 */
const migration=(await readFile(new URL('../db/migrations/072_tianmo_approved_copy.sql',import.meta.url),'utf8'))
  .replace(/tianmo_copy_cleanup_archive\(id,/g, 'tianmo_copy_cleanup_archive(slug,')
  .replace(/FROM tianmo_copy_cleanup_archive WHERE id=/g, 'FROM tianmo_copy_cleanup_archive WHERE slug=')
  .replace(/SELECT array_agg\(id\) INTO old_cards FROM tianmo_brainstorm_card/g,
           'SELECT array_agg(slug) INTO old_cards FROM tianmo_brainstorm_card')
  .replace(/FROM tianmo_brainstorm_card c WHERE id=ANY\(old_cards\)/g,
           'FROM tianmo_brainstorm_card c WHERE c.slug=ANY(old_cards)')
  .replace(/DELETE FROM tianmo_brainstorm_card WHERE id=ANY\(old_cards\)/g,
           'DELETE FROM tianmo_brainstorm_card WHERE slug=ANY(old_cards)')
  .replace(/WHERE used_count=0 AND id IN \(/g, 'WHERE used_count=0 AND slug IN (');
beforeAll(async()=>{if(hasCatalogDatabase){db=await createPgCatalogSchema('approved_copy');await db.truncateAll();}});
afterAll(async()=>{await db?.cleanup();});
it.skipIf(!hasCatalogDatabase)("archives old cards and templates, preserves all matching historical samples, and never resets later operator edits",async()=>{
  const oldSlugs=['synopsis-awaken-system','synopsis-possession-revenge','synopsis-generic-hook','synopsis-trigger-payoff','synopsis-daily-choice'];
  const ids:number[]=[];
  for(const slug of [...oldSlugs,'operator-added']){
    const {rows}=await db.pool.query("INSERT INTO asset(type,slug,title,subtype,source) VALUES('prompt_template',$1,$1,'brainstorm-synopsis','builtin') RETURNING id",[slug]);
    ids.push(Number(rows[0].id));
    await db.pool.query("INSERT INTO asset_content(asset_id,path,content) VALUES($1,'template.md','old copy')",[rows[0].id]);
  }
  const keep=['bs-2026-09-09-1-250', 'bs-2026-09-09-1-78', 'bs-2026-09-09-2-250', 'bs-2026-09-09-3-250', 'bs-2026-09-12-2-124', 'bs-2026-09-12-2-265', 'bs-2026-09-12-2-946', 'bs-2026-09-12-3-124', 'bs-2026-09-12-3-265', 'bs-2026-09-12-3-946'];
  for(const id of [...keep,'bs-2026-09-14-1-552','bs-2026-09-15-1-999']){
    await db.pool.query("INSERT INTO tianmo_brainstorm_card(slug,topic_id,batch_date,original_title,title,genre,core_conflict,protagonist,premise,full_plan) VALUES($1,'topic','2026-09-14','source','sample','fantasy','conflict','hero','premise','{}')",[id]);
  }
  const library={version:1,agents:[],routes:[],templates:[{id:'writing-synopsis-style',business:'writing',step:'synopsis-style',content:'old',isDefault:true},...ids.slice(0,5).map(id=>({id:`synopsis-${id}`,step:'synopsis-style',content:'old'})),{id:'writing-outline',step:'outline',content:'preserve'}]};
  await db.pool.query("INSERT INTO platform_config(key,value) VALUES('prompt.library.v1',$1)",[JSON.stringify(library)]);
  await db.pool.query(migration);
  expect((await db.pool.query('SELECT slug AS id FROM tianmo_brainstorm_card ORDER BY slug')).rows.map(r=>r.id)).toEqual([...keep,'bs-2026-09-15-1-999'].sort());
  const archive=(await db.pool.query('SELECT snapshot FROM tianmo_copy_cleanup_archive')).rows[0].snapshot;
  expect(archive.cards).toHaveLength(1);expect(archive.assets).toHaveLength(5);expect(archive.content).toHaveLength(5);
  expect((await db.pool.query('SELECT slug FROM asset ORDER BY slug')).rows.map(r=>r.slug)).toEqual(['operator-added','synopsis-awaken-system']);
  expect((await db.pool.query("SELECT content FROM asset_content WHERE asset_id=$1",[ids[0]])).rows[0].content).toBe(SYNOPSIS_STYLE);
  const next=JSON.parse((await db.pool.query("SELECT value FROM platform_config WHERE key='prompt.library.v1'")).rows[0].value);
  expect(next.templates).toHaveLength(2);expect(next.templates[0].content).toBe(SYNOPSIS_STYLE);expect(next.templates[1].content).toBe('preserve');
  await db.pool.query("UPDATE platform_config SET value='operator edit' WHERE key='brainstorm.synopsis_recipe'");
  await db.pool.query(migration);
  expect((await db.pool.query("SELECT value FROM platform_config WHERE key='brainstorm.synopsis_recipe'")).rows[0].value).toBe('operator edit');
  expect((await db.pool.query('SELECT count(*)::int AS n FROM tianmo_brainstorm_card')).rows[0].n).toBe(11);
});
