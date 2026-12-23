// persistentCache.ts - CineStream's cache, configured on the shared tiered cache
// (memory -> localStorage -> IndexedDB) in streamkit.
import { createPersistentCache, DEFAULT_TTL_MS } from 'streamkit/core/persistentCache.ts';

export { DEFAULT_TTL_MS };

const cache = createPersistentCache({
  prefix: 'cinestream_cache_v5_',
  legacyPrefix: 'cinestream_cache_',
  maxChars: 2_500_000,
  defaultTtlMs: DEFAULT_TTL_MS,
  idb: { dbName: 'CineStreamCacheDB', storeName: 'media_cache' }
});

export const readPersisted = cache.get;
export const readPersistedAsync = cache.getAsync;
export const writePersisted = cache.set;

let clearedAt = 0;
/** Pull to refresh and Settings > Clear Cache: what is asked for next comes from the network. */
export function clearPersistedCache(): void {
  clearedAt = Date.now();
  cache.clear();
}
/** When the viewer last asked for fresh data; copies saved before are no longer good enough to show early. */
export const cacheClearedAt = (): number => clearedAt;

// Initial cleanup on module load
cache.prune();
