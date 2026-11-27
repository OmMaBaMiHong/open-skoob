import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { Hono } from "hono";
import { beforeAll, afterAll, expect, it } from "vitest";
import { SkillLoader, queryStrict } from "@skoob/core/db";
import { createPgCatalogSchema, type PgCatalogSchema } from "./test-helpers/pg-store.js";

const source = ts.createSourceFile("server.ts", await readFile(new URL("./server.ts", import.meta.url), "utf8"), ts.ScriptTarget.ES2022, true);
const routes: string[] = [];
let detailRoute: string;
function visit(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(source) === "app.post" && ts.isStringLiteral(node.arguments[0]!)
    && ["/api/v1/skills/:skillId/install", "/api/v1/skills/:skillId/uninstall"].includes(node.arguments[0].text)) routes.push(node.getText(source));
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'app.get' && ts.isStringLiteral(node.arguments[0]!)
    && node.arguments[0].text === '/api/v1/skills/:skillId') detailRoute = node.getText(source);
  ts.forEachChild(node, visit);
}
visit(source);
let pg: PgCatalogSchema;
beforeAll(async () => { pg = await createPgCatalogSchema("skill_loader_routes"); }, 60000);
afterAll(async () => { await pg?.cleanup(); });

it("installs and uninstalls numeric asset IDs through the real route bodies without deleting platform assets", async () => {
  expect(routes).toHaveLength(2);
  const owner = randomUUID(), slug = `method-${randomUUID()}`, ids: string[] = [];
  for (const creator of [randomUUID(), randomUUID()]) ids.push(String((await pg.pool.query("INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status) VALUES('skill',$1,'同名技能',$2,'public','approved') RETURNING id", [slug, creator])).rows[0].id));
  const app = new Hono(), loader = new SkillLoader(pg.pool);
  class ApiError extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message); } }
  runInNewContext(ts.transpileModule(routes.join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
    app, ApiError, generalAgentService: { skills: loader }, identityOf: async () => ({ userId: owner }),
    normalizeStudioSkillId: (id: string) => { if (!/^[a-z][a-z0-9-]*$/.test(id)) throw new Error("numeric IDs must bypass slug normalization"); return id; },
    getTianyanEngine: async () => { throw new Error("Numeric assets must not use graph lookup"); },
  });
  for (const id of ids) expect((await app.request(`/api/v1/skills/${id}/install`, { method: "POST" })).status).toBe(200);
  expect((await app.request(`/api/v1/skills/${ids[1]}/uninstall`, { method: "POST" })).status).toBe(200);
  expect((await app.request(`/api/v1/skills/${ids[1]}/uninstall`, { method: "POST" })).status).toBe(200);
  expect((await pg.pool.query("SELECT asset_id::text FROM user_asset_subscription WHERE user_id=$1", [owner])).rows).toEqual([{ asset_id: ids[0] }]);
  expect((await pg.pool.query("SELECT id FROM asset WHERE id=ANY($1::bigint[])", [ids])).rows).toHaveLength(2);
  for (const reference of ['中文 方法', 'missing_method', '99999999999999999999']) {
    for (const action of ['install', 'uninstall']) {
      const response = await app.request(`/api/v1/skills/${encodeURIComponent(reference)}/${action}`, { method: 'POST' });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, changed: false, message: expect.any(String) });
    }
  }
});

it('keeps a public old-version detail link readable after unbinding, using the shared loader', async () => {
  const owner = randomUUID(), loader = new SkillLoader(pg.pool), app = new Hono();
  const id = String((await pg.pool.query("INSERT INTO asset(type,slug,title,creator_user_id,visibility,review_status,version) VALUES('skill',$1,'旧方法',$2,'public','approved',2) RETURNING id", [randomUUID(), randomUUID()])).rows[0].id);
  await pg.pool.query("INSERT INTO asset_version(asset_id,version,content) VALUES($1,1,$2)", [id, { format: 'skoob-skill-package-v1', files: [{ path: 'SKILL.md', content: '旧版本规则，保留原件。' }] }]);
  runInNewContext(ts.transpileModule(detailRoute!, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
    app, root: '/tmp', generalAgentService: { skills: loader }, identityOf: async () => ({ userId: owner }),
    assetAccessGate: async () => null, queryStrict, toStudioSkill: (skill: unknown) => skill,
    ApiError: class extends Error {},
  });
  const response = await app.request(`/api/v1/skills/${id}?version=1`);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ skill: { assetId: id, version: 1, body: '旧版本规则，保留原件。' } });
});

it("normalizes the real book-chat skill input without rejecting stale names or malformed optional references", async () => {
  const statements: string[] = [];
  function collect(node: ts.Node) {
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'app.post' && ts.isStringLiteral(node.arguments[0]!)
      && node.arguments[0].text === '/api/v1/agent') {
      const callback = node.arguments[1] as ts.ArrowFunction;
      for (const statement of (callback.body as ts.Block).statements) {
        if (ts.isVariableStatement(statement) && statement.declarationList.declarations.some(declaration =>
          ['skillIds', '{ requestedSkills, disabledSkills, requiredSources }', 'selectedSkillAssetIds', 'selectedSkillVersions'].includes(declaration.name.getText(source)))) statements.push(statement.getText(source));
      }
    }
    ts.forEachChild(node, collect);
  }
  collect(source);
  expect(statements).toHaveLength(4);
  const script = `(async()=>{${statements.join('\n')}return {requestedSkills,selectedSkillAssetIds,selectedSkillVersions};})()`;
  const normalized = await runInNewContext(ts.transpileModule(script, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
    sourceBookId: null, reqRequestedSkills: ['中文 方法', 'old_method'], reqDisabledSkills: undefined,
    reqSelectedSkillAssetIds: ['14', '旧名字', '99999999999999999999'], reqSelectedSkillVersions: { '14': 2, '旧名字': 0 },
    resolveBookChatSources: async (_book: unknown, requestedSkills: string[]) => ({ requestedSkills }),
  });
  expect(normalized).toEqual({ requestedSkills: ['中文 方法', 'old_method'], selectedSkillAssetIds: ['14'], selectedSkillVersions: { '14': 2 } });
});
