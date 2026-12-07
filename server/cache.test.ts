import test from 'node:test';
import assert from 'node:assert/strict';
import { TtlCache } from './cache.ts';

test('TtlCache coalesces concurrent identical fetches into a single call', async () => {
  const cache = new TtlCache<string>(10, 5000);
  let calls = 0;

  const fetcher = async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 20));
    return 'landmark-payload';
  };

  const [a, b, c] = await Promise.all([
    cache.coalesce('sf:nearby', fetcher),
    cache.coalesce('sf:nearby', fetcher),
    cache.coalesce('sf:nearby', fetcher),
  ]);

  assert.equal(calls, 1);
  assert.equal(a, 'landmark-payload');
  assert.equal(b, 'landmark-payload');
  assert.equal(c, 'landmark-payload');
});

test('TtlCache evicts oldest entry when maxEntries is exceeded', () => {
  const cache = new TtlCache<number>(2, 5000);
  cache.set('k1', 1);
  cache.set('k2', 2);
  // Touch k1 so k2 becomes least recently used
  assert.equal(cache.get('k1'), 1);
  cache.set('k3', 3);

  assert.equal(cache.get('k2'), undefined);
  assert.equal(cache.get('k1'), 1);
  assert.equal(cache.get('k3'), 3);
});

test('TtlCache.coalesce skips caching when shouldCache returns false (e.g. coordinate fallback)', async () => {
  const cache = new TtlCache<string>(10, 5000);
  let calls = 0;

  const first = await cache.coalesce(
    'rev:26.452,87.271',
    async () => {
      calls += 1;
      return '26.4520, 87.2710';
    },
    5000,
    (val) => !/^-?\d+(?:\.\d+)?,\s*-?\d+(?:\.\d+)?$/.test(val)
  );
  assert.equal(first, '26.4520, 87.2710');
  assert.equal(cache.get('rev:26.452,87.271'), undefined);

  const second = await cache.coalesce(
    'rev:26.452,87.271',
    async () => {
      calls += 1;
      return 'Tinpaini, Biratnagar';
    },
    5000,
    (val) => !/^-?\d+(?:\.\d+)?,\s*-?\d+(?:\.\d+)?$/.test(val)
  );
  assert.equal(calls, 2);
  assert.equal(second, 'Tinpaini, Biratnagar');
  assert.equal(cache.get('rev:26.452,87.271'), 'Tinpaini, Biratnagar');
});
