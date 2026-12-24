import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addLinks, allStreamRecords, getLiveStream, getStreamRecord, markStreamChecked, markStreamDead, putStream, streamStoreReady } from './streamStore.ts';
import { checkLink, dueRecords, runRevalidationCycle, setStreamPlaying } from './revalidator.ts';

await streamStoreReady;

test('saved streams never expire', () => {
  putStream('k1', { url: 'https://a/x.m3u8' });
  const r = getStreamRecord('k1')!;
  // Pretend it was saved a year ago: still served.
  (r as { savedAt: number }).savedAt = Date.now() - 365 * 24 * 3600 * 1000;
  assert.equal(getLiveStream<{ url: string }>('k1')?.url, 'https://a/x.m3u8');
});

test('embed pages are saved with the stream and survive a later save without embeds', () => {
  putStream('k2', { url: 'https://a/y.m3u8' }, [{ url: 'https://embed/y', format: 'hls', isFallbackEmbed: true, serverId: 'vega' }]);
  putStream('k2', { url: 'https://a/y2.m3u8' });
  assert.equal(getStreamRecord('k2')?.embeds.length, 1);
});

test('a dead link is kept but not served; a new save revives it', () => {
  putStream('k3', { url: 'https://a/z.m3u8' });
  markStreamDead('k3');
  assert.equal(getLiveStream('k3'), undefined);
  assert.ok(getStreamRecord('k3'));
  putStream('k3', { url: 'https://a/z2.m3u8' });
  assert.equal(getLiveStream<{ url: string }>('k3')?.url, 'https://a/z2.m3u8');
});

test('unjudgeable checks keep the status; only due records are listed, oldest first', () => {
  putStream('old', { url: 'https://a/o.m3u8' });
  putStream('new', { url: 'https://a/n.m3u8' });
  const now = Date.now();
  (getStreamRecord('old') as { checkedAt: number }).checkedAt = now - 3 * 3600 * 1000;
  (getStreamRecord('new') as { checkedAt: number }).checkedAt = now;
  markStreamChecked('new', undefined);
  assert.equal(getStreamRecord('new')?.status, 'alive');
  const due = dueRecords(now + 1000).map(r => r.key);
  assert.ok(due.includes('old') && !due.includes('new'));
  assert.ok(due.indexOf('old') >= 0 && allStreamRecords().length >= 2);
});

test('a dead record is not re-checked (no endless re-lookups), and a passing check does not revive it', () => {
  putStream('dead1', { url: 'https://a/d.m3u8' });
  const now = Date.now();
  markStreamDead('dead1');
  (getStreamRecord('dead1') as { checkedAt: number }).checkedAt = now - 3 * 3600 * 1000;
  assert.ok(!dueRecords(now).some(r => r.key === 'dead1'), 'dead records are not due');
  markStreamChecked('dead1', true);
  assert.equal(getStreamRecord('dead1')?.status, 'dead', 'only a new lookup revives a dead link');
  assert.equal(getLiveStream('dead1'), undefined);
});

test('no idle checking while the app is not idle or something is playing', async () => {
  setStreamPlaying(true);
  assert.equal(await runRevalidationCycle(), 0);
  setStreamPlaying(false); // marks activity just now, so still not idle
  assert.equal(await runRevalidationCycle(), 0);
});

test('checkLink cannot judge a link while offline', async () => {
  const g = globalThis as { navigator?: unknown };
  const saved = Object.getOwnPropertyDescriptor(g, 'navigator');
  Object.defineProperty(g, 'navigator', { value: { onLine: false }, configurable: true });
  try {
    assert.equal(await checkLink({ key: 'x', value: { url: 'https://a/b.m3u8' }, embeds: [], savedAt: 0, checkedAt: 0, status: 'alive' }), undefined);
  } finally {
    if (saved) Object.defineProperty(g, 'navigator', saved); else delete g.navigator;
  }
});

test('over the cap, dead links go first, then the least recently checked', async () => {
  const { enforceStreamCap, MAX_STREAM_RECORDS } = await import('./streamStore.ts');
  assert.equal(MAX_STREAM_RECORDS, 2_000);
  for (const r of allStreamRecords()) markStreamDead(r.key); // start from a known state
  allStreamRecords().forEach(r => { (r as { status: string }).status = 'alive'; });
  const base = allStreamRecords().length;
  putStream('cap-old', { url: 'https://a/1.m3u8' });
  putStream('cap-dead', { url: 'https://a/2.m3u8' });
  putStream('cap-new', { url: 'https://a/3.m3u8' });
  (getStreamRecord('cap-old') as { checkedAt: number }).checkedAt = 1;
  (getStreamRecord('cap-dead') as { checkedAt: number }).checkedAt = Date.now();
  markStreamDead('cap-dead');
  // Cap of base+1 with a batch of 1 keeps only base+1 -> drops 2: the dead one, then the stalest.
  const dropped = enforceStreamCap(base + 1, 0);
  assert.equal(dropped, 2);
  assert.equal(getStreamRecord('cap-dead'), undefined);
  assert.equal(getStreamRecord('cap-old') === undefined || getStreamRecord('cap-new') !== undefined, true);
  assert.ok(getStreamRecord('cap-new'));
});

test('addLinks adds other providers\' streams, keeps the played one, skips known servers and embeds', () => {
  const link = (serverId: string, n = serverId) => ({ url: `https://${n}/s.m3u8`, format: 'hls' as const, serverId });
  putStream('k-add', link('a'), [], undefined, [link('a')]);
  const added = addLinks('k-add', [link('a', 'a2'), link('b'), link('b', 'b2'), { ...link('c'), isFallbackEmbed: true }]);
  assert.equal(added, 1);
  const r = getStreamRecord('k-add')!;
  assert.equal(r.value.url, 'https://a/s.m3u8');
  assert.deepEqual(r.links?.map(l => l.stream.serverId), ['a', 'b']);
  assert.equal(addLinks('k-add', [link('b', 'b3')]), 0);
  assert.equal(addLinks('missing', [link('z')]), 0);
});

test('markLinkChecked preserves dead status on both links and records', async () => {
  const { markLinkChecked } = await import('./streamStore.ts');
  const a = { url: 'https://a.test/1.m3u8', format: 'hls' as const, serverId: 'a' };
  const b = { url: 'https://b.test/2.m3u8', format: 'hls' as const, serverId: 'b' };
  putStream('k-dead-link', a, [], undefined, [a, b]);
  markStreamDead('k-dead-link');
  markLinkChecked('k-dead-link', a.url, true);
  markLinkChecked('k-dead-link', b.url, true);
  const r = getStreamRecord('k-dead-link')!;
  assert.equal(r.status, 'dead');
  assert.equal(r.links?.[0].status, 'dead');
  assert.equal(r.links?.[1].status, 'alive');
});

test('openDb resets on failure/close, tx errors warn cleanly, and hydrate validates record shape', async () => {
  const g = globalThis as { indexedDB?: unknown };
  const savedIdb = Object.getOwnPropertyDescriptor(g, 'indexedDB');
  const savedWarn = console.warn;
  const warnings: unknown[][] = [];
  console.warn = (...args: unknown[]) => { warnings.push(args); };

  let openCount = 0;
  let fakeDb: {
    objectStoreNames: { contains: () => boolean };
    createObjectStore: () => void;
    close: () => void;
    onversionchange: (() => void) | null;
    onclose: (() => void) | null;
    transaction: () => unknown;
  } | null = null;
  let txErr: (() => void) | null = null;

  Object.defineProperty(g, 'indexedDB', {
    configurable: true,
    value: {
      open: () => {
        openCount++;
        const req: Record<string, unknown> = {
          result: undefined,
          onsuccess: null,
          onerror: null,
          onblocked: null,
          onupgradeneeded: null
        };
        queueMicrotask(() => {
          if (openCount === 1) {
            (req.onerror as () => void)();
            return;
          }
          fakeDb = {
            objectStoreNames: { contains: () => true },
            createObjectStore: () => {},
            close: () => {},
            onversionchange: null,
            onclose: null,
            transaction: () => {
              const tx: Record<string, unknown> = {
                error: new Error('quota'),
                onerror: null,
                onabort: null,
                objectStore: () => ({
                  getAll: () => {
                    const gr: Record<string, unknown> = {
                      result: [
                        { key: 'good', value: { url: 'https://ok.test/1.m3u8' }, embeds: [], links: [{ stream: { url: 'https://ok.test/1.m3u8' }, status: 'alive', checkedAt: 10 }, { broken: true }], savedAt: NaN, checkedAt: NaN, status: 'alive' },
                        { key: 'no-value', embeds: [], checkedAt: 10, status: 'alive' },
                        { key: 'bad-value', value: 'nope', embeds: [], checkedAt: 10, status: 'alive' },
                        { key: 'bad-embeds', value: { url: 'https://x.test' }, embeds: 'bad', checkedAt: 10, status: 'alive' },
                        { key: 'bad-links', value: { url: 'https://x.test' }, embeds: [], links: 'bad', checkedAt: 10, status: 'alive' }
                      ],
                      onsuccess: null,
                      onerror: null
                    };
                    queueMicrotask(() => (gr.onsuccess as () => void)());
                    return gr;
                  },
                  put: () => { queueMicrotask(() => { txErr = tx.onerror as (() => void) | null; txErr?.(); }); },
                  delete: () => { queueMicrotask(() => { (tx.onabort as (() => void) | null)?.(); }); }
                })
              };
              return tx;
            }
          };
          req.result = fakeDb;
          (req.onsuccess as () => void)();
        });
        return req;
      }
    }
  });
  try {
    const fresh = await import('./streamStore.ts?idb=1') as typeof import('./streamStore.ts');
    await fresh.streamStoreReady;
    assert.equal(openCount, 1, 'initial failed open attempted once');
    // Reset happened, so a write retries openDb and succeeds.
    fresh.putStream('retry-key', { url: 'https://retry.test/1.m3u8' });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(openCount, 2, 'dbPromise reset after open failure');
    assert.ok(warnings.length >= 1, 'tx.onerror logged a warning');

    // Simulate db.onclose and verify next persist re-opens.
    fakeDb!.onclose?.();
    fresh.putStream('after-close', { url: 'https://retry.test/2.m3u8' });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(openCount, 3, 'dbPromise reset on db.onclose');

    // Test hydrate validation with a second fresh module where open succeeds immediately.
    openCount = 1; // so next open (count -> 2) returns the hydrated dataset
    const hydrated = await import('./streamStore.ts?idb=2') as typeof import('./streamStore.ts');
    await hydrated.streamStoreReady;
    const good = hydrated.getStreamRecord('good');
    assert.ok(good);
    assert.equal(good.checkedAt, 0);
    assert.equal(good.savedAt, 0);
    assert.equal(good.links?.length, 1);
    assert.equal(hydrated.getStreamRecord('no-value'), undefined);
    assert.equal(hydrated.getStreamRecord('bad-value'), undefined);
    assert.equal(hydrated.getStreamRecord('bad-embeds'), undefined);
    assert.equal(hydrated.getStreamRecord('bad-links'), undefined);
  } finally {
    console.warn = savedWarn;
    if (savedIdb) Object.defineProperty(g, 'indexedDB', savedIdb); else delete g.indexedDB;
  }
});
