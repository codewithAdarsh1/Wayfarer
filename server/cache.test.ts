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
