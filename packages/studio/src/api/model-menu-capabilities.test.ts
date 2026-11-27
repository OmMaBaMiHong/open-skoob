import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setCustomCapabilityRules } from '@skoob/core';
import { putUserCredential, readUserModelConfig, saveUserModelConfig, syncUserFromSub2api } from '@skoob/core/db';
import { createPgCatalogSchema, type PgCatalogSchema } from './test-helpers/pg-store.js';
import { createStudioServer } from './server.js';

describe('model menus expose the shared effective thinking capability', () => {
  let pg: PgCatalogSchema, root: string, app: ReturnType<typeof createStudioServer>;
  const ids = ['glm-5.3-flash', 'z-ai/glm-5.3-flash', 'glm-5.2', 'opaque-alias'];
  const headers = { Authorization: 'Bearer test', 'X-Skoob-User': 'menu-owner' };
  const request = async (path: string) => {
    const response = await app.request(`/api/v1${path}`, { headers });
    expect(response.status).toBe(200);
    return response.json();
  };
  const expectCapabilities = (models: Array<{ id: string; thinkingAlwaysOn?: boolean }>) => {
    expect(models.find(model => model.id === 'glm-5.3-flash')).toMatchObject({ thinkingAlwaysOn: true });
    expect(models.find(model => model.id === 'z-ai/glm-5.3-flash')).toMatchObject({ thinkingAlwaysOn: true });
    expect(models.find(model => model.id === 'glm-5.2')).toMatchObject({ thinkingAlwaysOn: false });
  };
  beforeAll(async () => {
    pg = await createPgCatalogSchema('menu_capabilities');
    root = await mkdtemp(join(tmpdir(), 'skoob-menu-capabilities-'));
    const config = { version: '0.1.0', name: 'menu-test', language: 'zh', llm: { service: 'gaotk', defaultModel: 'glm-5.3-flash', services: [{ service: 'gaotk' }] } };
    await writeFile(join(root, 'skoob.json'), JSON.stringify(config));
    await syncUserFromSub2api({ id: 'menu-owner' });
    await saveUserModelConfig('menu-owner', { serviceKey: 'gaotk', defaultModel: 'glm-5.3-flash', services: [
      { service: 'gaotk' }, { service: 'custom', name: 'proxy', baseUrl: 'https://custom.example/v1', models: ['glm-5.3-flash'] },
    ] });
    await putUserCredential({ userId: 'menu-owner', serviceKey: 'gaotk', apiKey: 'gateway-test' });
    await putUserCredential({ userId: 'menu-owner', serviceKey: 'custom:proxy', apiKey: 'proxy-test' });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/models')) return Response.json({ data: ids.map(id => ({ id })) });
      throw new Error(`unexpected network request: ${url}`);
    }));
    app = createStudioServer(config as never, root, { authRequired: true,
      tianyanEngine: { graphBuilder: { upsertSkill: async () => undefined }, neo4j: { executeRead: async () => [] } } as never,
    });
  }, 60_000);
  afterAll(async () => {
    setCustomCapabilityRules([]); vi.unstubAllGlobals(); if (pg) await pg.cleanup();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('returns capabilities through grouped, custom and per-service menu routes', async () => {
    const grouped = await request('/services/models');
    expectCapabilities(grouped.groups.find((group: { service: string }) => group.service === 'gaotk').models);
    expectCapabilities(grouped.groups.find((group: { service: string }) => group.service === 'custom:proxy').models);
    const custom = await request('/services/models/custom');
    expectCapabilities(custom.groups[0].models);
    expectCapabilities((await request('/services/gaotk/models')).models);
    expectCapabilities((await request('/services/custom%3Aproxy/models')).models);
    expect(await readUserModelConfig('menu-owner')).toMatchObject({ serviceKey: 'gaotk', defaultModel: 'glm-5.3-flash' });
  });

  it('redecorates cached menu data with current server capability rules', async () => {
    await request('/services/gaotk/models');
    setCustomCapabilityRules([{ id: 'custom-capability', label: 'configured alias', match: { model: '^opaque-alias$' }, capabilities: { thinkingAlwaysOn: true } }]);
    try {
      const specific = await request('/services/gaotk/models');
      expect(specific.models.find((model: { id: string }) => model.id === 'opaque-alias')).toMatchObject({ thinkingAlwaysOn: true });
      const grouped = await request('/services/models');
      for (const group of grouped.groups) expect(group.models.find((model: { id: string }) => model.id === 'opaque-alias')).toMatchObject({ thinkingAlwaysOn: true });
    } finally { setCustomCapabilityRules([]); }
  });

  it('includes the same capabilities in the existing connection-test menu response', async () => {
    const response = await app.request('/api/v1/services/custom%3Aproxy/test', { method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiKey: '', baseUrl: 'https://custom.example/v1', apiFormat: 'chat' }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(true); expectCapabilities(body.models);
  });
});
