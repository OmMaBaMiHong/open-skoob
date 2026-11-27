import { afterEach, expect, it, vi } from 'vitest';
import { fetchServiceModels } from './api';
import { apiUrl } from './api-origin';
import { cachedApiRequest, resetApiCacheIdentity } from './api-cache';
import { clearAuth, writeAuth } from './auth-storage';

afterEach(() => { vi.unstubAllGlobals(); clearAuth(); resetApiCacheIdentity(); });

it('refreshes the old model catalog shape once and permanently caches its server capabilities', async () => {
  writeAuth({ userId: 'fixture', token: 'fixture-test' });
  const path = '/services/gaotk/models';
  await cachedApiRequest(JSON.stringify([apiUrl('/api/v1'), 'fixture']), path, undefined,
    async () => ({ models: [{ id: 'opaque-alias', name: '原模型' }] }));
  const fetch = vi.fn(async () => Response.json({ models: [{ id: 'opaque-alias', name: '原模型', thinkingAlwaysOn: true }] }));
  vi.stubGlobal('fetch', fetch);
  expect(await fetchServiceModels('gaotk')).toEqual([{ id: 'opaque-alias', name: '原模型', thinkingAlwaysOn: true }]);
  await fetchServiceModels('gaotk');
  expect(fetch).toHaveBeenCalledOnce();
});
