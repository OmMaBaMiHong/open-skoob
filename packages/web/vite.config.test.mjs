import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfigFromFile } from 'vite';

for (const [name, command, origin, expected] of [
  ['production defaults to the website origin', 'build', undefined, ''],
  ['development retains the local API', 'serve', undefined, 'http://127.0.0.1:4579'],
  ['explicit separate API origin is preserved', 'build', 'https://api.example.com', 'https://api.example.com'],
  ['explicit same-origin setting is preserved', 'serve', '', ''],
]) {
  test(name, async () => {
    const previous = process.env.SKOOB_API_ORIGIN;
    try {
      if (origin === undefined) delete process.env.SKOOB_API_ORIGIN;
      else process.env.SKOOB_API_ORIGIN = origin;
      const loaded = await loadConfigFromFile(
        { command, mode: command === 'build' ? 'production' : 'development' },
        fileURLToPath(new URL('./vite.config.ts', import.meta.url)),
      );
      assert.equal(loaded.config.define.__API_ORIGIN__, JSON.stringify(expected));
    } finally {
      if (previous === undefined) delete process.env.SKOOB_API_ORIGIN;
      else process.env.SKOOB_API_ORIGIN = previous;
    }
  });
}
