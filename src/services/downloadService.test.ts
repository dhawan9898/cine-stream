import test from 'node:test';
import assert from 'node:assert/strict';
import { downloadId, formatBytes, findCompletedDownload, completedEpisodes, downloadsSupported, getOfflinePoster, downloadable } from './downloadService.ts';
import { _resetOfflineStoreForTests, cacheClear, cacheWrite, idbGet, idbPut, idbReadAll, posterDelete, posterGet, posterPut } from './offlineStore.ts';

function fakeIndexedDb(opts: { failNextQuotaOn?: Set<string> } = {}) {
  const stores = new Map<string, Map<string, Record<string, unknown>>>();
  let openedVersion = 0;

  const makeReq = <T,>(run: (req: { result: T; error: unknown; onsuccess: (() => void) | null; onerror: (() => void) | null }) => void) => {
    const req = { result: undefined as unknown as T, error: null as unknown, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
    queueMicrotask(() => run(req));
    return req as unknown as IDBRequest<T>;
  };

  const db = {
    objectStoreNames: { contains: (name: string) => stores.has(name) },
    createObjectStore: (name: string) => {
      if (!stores.has(name)) stores.set(name, new Map());
      return { createIndex: () => ({}) };
    },
    onversionchange: null as (() => void) | null,
    onclose: null as (() => void) | null,
    close: () => undefined,
    transaction: (_storeName: string) => {
      const tx = {
        error: null as unknown,
        oncomplete: null as (() => void) | null,
        onabort: null as (() => void) | null,
        onerror: null as (() => void) | null,
        objectStore: (name: string) => {
          const map = stores.get(name)!;
          return {
            get: (key: string) => makeReq(req => { req.result = map.get(key); req.onsuccess?.(); }),
            getAll: () => makeReq(req => { req.result = [...map.values()]; req.onsuccess?.(); }),
            put: (val: Record<string, unknown>) => {
              const req = { result: undefined as unknown, error: null as unknown, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
              queueMicrotask(() => {
                if (opts.failNextQuotaOn?.has(name)) {
                  opts.failNextQuotaOn.delete(name);
                  const err = Object.assign(new Error('Quota exceeded'), { name: 'QuotaExceededError' });
                  req.error = err;
                  tx.error = err;
                  req.onerror?.();
                  tx.onabort?.();
                  return;
                }
                const k = String(val.key ?? val.id);
                map.set(k, val);
                req.result = k;
                req.onsuccess?.();
                tx.oncomplete?.();
              });
              return req as unknown as IDBRequest;
            },
            delete: (key: string) => makeReq(req => { map.delete(key); req.onsuccess?.(); tx.oncomplete?.(); }),
            clear: () => makeReq(req => { map.clear(); req.onsuccess?.(); tx.oncomplete?.(); })
          };
        }
      };
      return tx;
    }
  };

  const indexedDB = {
    open: (_name: string, version: number) => {
      openedVersion = version;
      const req = {
        result: db,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null
      };
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    }
  };

  return { indexedDB, stores, getOpenedVersion: () => openedVersion };
}

test('download ids are stable per title / season / episode', () => {
  assert.equal(downloadId('movie', 603), 'movie|603|0|0');
  assert.equal(downloadId('tv', 1399, 2, 5), 'tv|1399|2|5');
  assert.notEqual(downloadId('tv', 1399, 2, 5), downloadId('tv', 1399, 5, 2));
});

test('formatBytes picks a readable unit', () => {
  assert.equal(formatBytes(512), '1 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5 MB');
  assert.equal(formatBytes(1.5 * 1024 ** 3), '1.5 GB');
});

test('with nothing downloaded there is nothing to play offline', () => {
  assert.equal(findCompletedDownload('movie', 1), undefined);
  assert.deepEqual(completedEpisodes(1), []);
  assert.equal(downloadsSupported(), false); // not running in the native app
});

test('offlineStore v2 isolates download posters from cacheClear and falls back to legacy cache posters', async () => {
  const prevIdb = (globalThis as { indexedDB?: unknown }).indexedDB;
  const fake = fakeIndexedDb();
  (globalThis as { indexedDB?: unknown }).indexedDB = fake.indexedDB;
  _resetOfflineStoreForTests();
  try {
    assert.equal(await posterPut('poster:movie:10', 'data:image/png;base64,AAA'), true);
    assert.equal(fake.getOpenedVersion(), 2);
    await cacheWrite('tmdb:popular', { ok: true });

    await cacheClear();
    assert.equal(await idbGet('cache', 'tmdb:popular'), null);
    assert.equal(await getOfflinePoster('movie', 10), 'data:image/png;base64,AAA');

    // Legacy poster still in cache (pre-v2) is read via fallback and migrated to posters.
    await cacheWrite('poster:tv:20', 'data:image/png;base64,OLD');
    assert.equal(await posterGet('poster:tv:20'), 'data:image/png;base64,OLD');
    await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(fake.stores.get('posters')?.has('poster:tv:20'));

    await posterDelete('poster:tv:20');
    assert.equal(await posterGet('poster:tv:20'), null);
    assert.equal(await idbGet('cache', 'poster:tv:20'), null);
  } finally {
    _resetOfflineStoreForTests();
    (globalThis as { indexedDB?: unknown }).indexedDB = prevIdb;
  }
});

test('QuotaExceededError on downloads or posters clears cache and retries once', async () => {
  const prevIdb = (globalThis as { indexedDB?: unknown }).indexedDB;
  const fake = fakeIndexedDb({ failNextQuotaOn: new Set(['downloads', 'posters']) });
  (globalThis as { indexedDB?: unknown }).indexedDB = fake.indexedDB;
  _resetOfflineStoreForTests();
  try {
    await cacheWrite('tmdb:big', { junk: 1 });
    assert.equal(await idbPut('downloads', { id: 'movie|1|0|0', state: 'queued' }), true);
    assert.equal(fake.stores.get('cache')?.size, 0, 'cache must be cleared on QuotaExceededError');
    assert.ok(fake.stores.get('downloads')?.has('movie|1|0|0'));

    await cacheWrite('tmdb:big2', { junk: 2 });
    assert.equal(await posterPut('poster:movie:1', 'data:image/png;base64,NEW'), true);
    assert.equal(fake.stores.get('cache')?.size, 0, 'cache must be cleared on poster QuotaExceededError');
    assert.equal(await posterGet('poster:movie:1'), 'data:image/png;base64,NEW');
  } finally {
    _resetOfflineStoreForTests();
    (globalThis as { indexedDB?: unknown }).indexedDB = prevIdb;
  }
});

test('an unreadable store is not an empty one', async () => {
  const prevIdb = (globalThis as { indexedDB?: unknown }).indexedDB;
  try {
    (globalThis as { indexedDB?: unknown }).indexedDB = fakeIndexedDb().indexedDB;
    _resetOfflineStoreForTests();
    assert.deepEqual(await idbReadAll('downloads'), []);
    (globalThis as { indexedDB?: unknown }).indexedDB = { open: () => { throw new Error('blocked'); } };
    _resetOfflineStoreForTests();
    await assert.rejects(idbReadAll('downloads'));
    assert.equal(await idbGet('downloads', 'x'), null);
  } finally {
    _resetOfflineStoreForTests();
    (globalThis as { indexedDB?: unknown }).indexedDB = prevIdb;
  }
});

test('a Jellyfin original the downloader cannot read is saved as its transcode', () => {
  const hls = 'https://jf.test/Videos/m/master.m3u8?api_key=k';
  const mkv = 'https://jf.test/Videos/m/stream.mkv?static=true';
  const alternates = [{ url: hls, format: 'hls' as const, serverId: 'jellyfin' }];
  assert.equal(downloadable({ url: mkv, serverId: 'jellyfin', alternates }, mkv)?.url, hls);
  assert.equal(downloadable({ url: mkv, serverId: 'vidlink', alternates }, mkv), null);
  assert.equal(downloadable({ url: hls }, hls)?.url, hls);
});
