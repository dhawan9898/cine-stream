import test from 'node:test';
import assert from 'node:assert/strict';
import { LookupCache } from './lookupCache.ts';

test('has() honors reuseMs expiration just like get()', async () => {
  const cache = new LookupCache<{ url: string }>({ reuseMs: 25 });
  const entry = cache.start('k1', { prefetch: false }, async () => ({ url: 'https://a.test/1.m3u8' }));
  await entry.promise;
  assert.equal(cache.has('k1'), true);
  assert.ok(cache.get('k1'));
  await new Promise(r => setTimeout(r, 40));
  assert.equal(cache.has('k1'), false);
  assert.equal(cache.get('k1'), undefined);
});

test('grace timer is cleared when entry.promise settles', async () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const cleared: unknown[] = [];
  const handle = { grace: true } as unknown as ReturnType<typeof setTimeout>;
  globalThis.setTimeout = ((cb: () => void, ms?: number) => {
    if (ms === 300) return handle;
    return realSetTimeout(cb, ms);
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => {
    cleared.push(id);
    if (id !== handle) realClearTimeout(id as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout;
  try {
    const cache = new LookupCache<{ url: string }>({ graceMs: 300 });
    let resolveWork!: (v: { url: string }) => void;
    const entry = cache.start('k2', { prefetch: false }, () => new Promise(r => { resolveWork = r; }));
    const ac = new AbortController();
    const attached = cache.attach('k2', entry, ac.signal);
    ac.abort();
    await assert.rejects(attached, { name: 'AbortError' });
    resolveWork({ url: 'https://a.test/2.m3u8' });
    await entry.promise;
    await new Promise(r => realSetTimeout(r, 5));
    assert.ok(cleared.includes(handle), 'expected grace timer to be cleared on settle');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

test('start() aborts an unshared live entry on overwrite without aborting pinned/shared callers', async () => {
  const cache = new LookupCache<{ url: string }>({ graceMs: 200 });
  const aborted: string[] = [];

  const first = cache.start('k-unshared', { prefetch: false }, signal => new Promise(() => {
    signal.addEventListener('abort', () => aborted.push('unshared'));
  }));
  // Attach and immediately abort so holders returns to 0 after grace? Wait: holders is 1 during grace;
  // an entry with no holders and not pinned is unshared.
  assert.equal(first.holders, 0);
  assert.equal(first.pinned, false);
  const replacement = cache.start('k-unshared', { prefetch: false }, async () => ({ url: 'https://a.test/new.m3u8' }));
  assert.deepEqual(aborted, ['unshared']);
  assert.equal((await replacement.promise).url, 'https://a.test/new.m3u8');

  let resolveShared!: (v: { url: string }) => void;
  const shared = cache.start('k-shared', { prefetch: false }, signal => new Promise(r => {
    resolveShared = r;
    signal.addEventListener('abort', () => aborted.push('shared'));
  }));
  const p = cache.attach('k-shared', shared);
  cache.start('k-shared', { prefetch: false }, async () => ({ url: 'https://a.test/other.m3u8' }));
  assert.deepEqual(aborted, ['unshared'], 'pinned/shared entry must not be aborted');
  resolveShared({ url: 'https://a.test/old.m3u8' });
  assert.equal((await p).url, 'https://a.test/old.m3u8');
});

test('deleteByPrefix removes matching entries and aborts only unshared in-flight ones', async () => {
  const cache = new LookupCache<{ url: string }>();
  const aborted: string[] = [];

  cache.start('v16|movie|1|0|0|sub||a', { prefetch: false }, signal => new Promise(() => {
    signal.addEventListener('abort', () => aborted.push('unheld'));
  }));
  const held = cache.start('v16|movie|1|0|0|sub||b', { prefetch: false }, signal => new Promise(() => {
    signal.addEventListener('abort', () => aborted.push('held'));
  }));
  cache.attach('v16|movie|1|0|0|sub||b', held);
  cache.start('v16|movie|10|0|0|sub||a', { prefetch: false }, async () => ({ url: 'https://a.test/10.m3u8' }));

  cache.deleteByPrefix('v16|movie|1|0|0|sub||');
  assert.deepEqual(aborted, ['unheld']);
  assert.equal(cache.has('v16|movie|1|0|0|sub||a'), false);
  assert.equal(cache.has('v16|movie|1|0|0|sub||b'), false);
  assert.equal(cache.has('v16|movie|10|0|0|sub||a'), true);
});
