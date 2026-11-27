import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll, expect, it } from 'vitest';
import { SkillLoader } from '@skoob/core/db';
import { syncAuthUser } from './user-routes.js';
import { createPgCatalogSchema, type PgCatalogSchema } from './test-helpers/pg-store.js';

let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema('user_skill_defaults'); }, 60000);
afterAll(async () => { await pg?.cleanup(); });

it('does not reinstall removed default skills when an existing user logs in with an empty catalogue', async () => {
  const owner = randomUUID(), loader = new SkillLoader(pg.pool);
  const id = String((await pg.pool.query(`INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status,source,subtype)
    VALUES('skill',$1,'内置方法',NULL,'public','approved','builtin','builtin') RETURNING id`, [randomUUID()])).rows[0].id);
  await syncAuthUser({ id: owner });
  expect((await loader.catalog(owner)).some(skill => skill.assetId === id)).toBe(true);
  for (const skill of await loader.catalog(owner)) await loader.uninstall(owner, skill.assetId);
  await syncAuthUser({ id: owner });
  expect(await loader.catalog(owner)).toEqual([]);
});
