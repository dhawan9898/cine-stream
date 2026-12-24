// offlineStore.ts - IndexedDB storage behind the app's offline support.
//
// Two object stores in one database:
//   cache      key -> { value, savedAt }   site pages, episode lists, title
//                                          details: whatever was viewed, so it
//                                          can be shown again without a network
//   downloads  id  -> DownloadRecord       metadata for downloaded episodes
//
// IndexedDB is async and holds far more than localStorage (which the cache
// used before, capped at ~2M characters). Every call degrades to "nothing
// stored" when IndexedDB is missing or blocked, so callers never need to
// handle storage errors. The one exception is idbReadAll, for callers that
// act on an empty answer.

const DB_NAME = 'cinestream-offline';
const DB_VERSION = 2;

export type StoreName = 'cache' | 'downloads' | 'posters';

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise(resolve => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null);
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('cache')) {
          db.createObjectStore('cache', { keyPath: 'key' }).createIndex('savedAt', 'savedAt');
        }
        if (!db.objectStoreNames.contains('downloads')) db.createObjectStore('downloads', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('posters')) db.createObjectStore('posters', { keyPath: 'key' });
      };
      request.onsuccess = () => {
        const db = request.result;
        // Another tab/version asked to upgrade: let go so it can.
        db.onversionchange = () => { db.close(); dbPromise = null; };
        db.onclose = () => { dbPromise = null; };
        resolve(db);
      };
      // Not remembered as "unavailable" for good: a blocked or failed open is tried again next call.
      request.onerror = () => { dbPromise = null; resolve(null); };
      request.onblocked = () => { dbPromise = null; resolve(null); };
    } catch {
      dbPromise = null;
      resolve(null);
    }
  });
  return dbPromise;
}

function run<T>(store: StoreName, mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T | null> {
  return openDb().then(db => new Promise<T | null>(resolve => {
    if (!db) return resolve(null);
    try {
      const request = work(db.transaction(store, mode).objectStore(store));
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  }));
}

export function idbGet<T>(store: StoreName, key: string): Promise<T | null> {
  return run<T | undefined>(store, 'readonly', s => s.get(key) as IDBRequest<T | undefined>).then(v => v ?? null);
}

function isQuotaError(err: unknown): boolean {
  return !!err && typeof err === 'object' && (err as { name?: string }).name === 'QuotaExceededError';
}

async function runPut(store: StoreName, value: object): Promise<{ ok: boolean; quota: boolean }> {
  const db = await openDb();
  if (!db) return { ok: false, quota: false };
  return new Promise(resolve => {
    let settled = false;
    const done = (ok: boolean, quota = false) => {
      if (settled) return;
      settled = true;
      resolve({ ok, quota });
    };
    try {
      const tx = db.transaction(store, 'readwrite');
      const request = tx.objectStore(store).put(value);
      request.onerror = () => done(false, isQuotaError(request.error));
      tx.oncomplete = () => done(true, false);
      tx.onabort = () => done(false, isQuotaError(tx.error) || isQuotaError(request.error));
      tx.onerror = () => done(false, isQuotaError(tx.error) || isQuotaError(request.error));
    } catch (e) {
      done(false, isQuotaError(e));
    }
  });
}

export async function idbPut(store: StoreName, value: object): Promise<boolean> {
  const first = await runPut(store, value);
  if (first.ok) return true;
  if (!first.quota || (store !== 'downloads' && store !== 'posters')) return false;
  await cacheClear();
  return (await runPut(store, value)).ok;
}

export async function idbDelete(store: StoreName, key: string): Promise<void> {
  await run(store, 'readwrite', s => s.delete(key));
}

/** Everything in a store. Rejects when it cannot be read, so that [] always means empty. */
export async function idbReadAll<T>(store: StoreName): Promise<T[]> {
  const all = await run<T[]>(store, 'readonly', s => s.getAll() as IDBRequest<T[]>);
  if (all === null) throw new Error(`The ${store} store cannot be read`);
  return all;
}

// ---------------------------------------------------------------- cache store

export interface CachedValue<T> {
  value: T;
  savedAt: number;
}

interface CacheRow<T> extends CachedValue<T> {
  key: string;
}

/** The saved copy of `key` with its age, however old (callers decide how stale is too stale). */
export async function cacheRead<T>(key: string): Promise<CachedValue<T> | null> {
  const row = await idbGet<CacheRow<T>>('cache', key);
  return row ? { value: row.value, savedAt: row.savedAt } : null;
}

export function cacheWrite<T>(key: string, value: T): Promise<boolean> {
  const row: CacheRow<T> = { key, value, savedAt: Date.now() };
  return idbPut('cache', row);
}

/** Drops entries older than maxAgeMs, then the oldest beyond maxEntries. */
export async function cachePrune(maxAgeMs: number, maxEntries: number): Promise<void> {
  const db = await openDb();
  if (!db) return;
  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction('cache', 'readwrite');
      const store = tx.objectStore('cache');
      const cutoff = Date.now() - maxAgeMs;
      const keys: IDBValidKey[] = [];
      // Keys only: the saved pages themselves are never loaded, so start-up does not pay for them.
      const cursor = store.index('savedAt').openKeyCursor();
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (!c) {
          // `keys` is oldest first: drop the overflow from the front.
          for (let i = 0; i < keys.length - maxEntries; i++) store.delete(keys[i]);
          return;
        }
        if ((c.key as number) < cutoff) store.delete(c.primaryKey);
        else keys.push(c.primaryKey);
        c.continue();
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

/** Empties the cache store (viewed pages, episode lists, details); downloads and posters are kept. */
export async function cacheClear(): Promise<void> {
  await run('cache', 'readwrite', s => s.clear());
}

// --------------------------------------------------------------- posters store

interface PosterRow {
  key: string;
  value: string;
  savedAt: number;
}

export async function posterGet(key: string): Promise<string | null> {
  const row = await idbGet<PosterRow>('posters', key);
  if (row) return row.value;
  const legacy = await cacheRead<string>(key);
  if (!legacy) return null;
  void posterPut(key, legacy.value).then(ok => {
    if (ok) void idbDelete('cache', key);
  });
  return legacy.value;
}

export function posterPut(key: string, value: string): Promise<boolean> {
  return idbPut('posters', { key, value, savedAt: Date.now() } satisfies PosterRow);
}

export async function posterDelete(key: string): Promise<void> {
  await Promise.all([idbDelete('posters', key), idbDelete('cache', key)]);
}

/** For tests. */
export function _resetOfflineStoreForTests(): void {
  dbPromise = null;
}
