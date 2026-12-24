// externalIds.ts - A TMDB title's IMDb id (for sources and services keyed by IMDb). Cached for the
// session; never throws.
import { CINEHYPE_TMDB_KEY, TMDB_API_BASE } from '../../services/tmdb.ts';
import { http } from './http.ts';

const TIMEOUT_MS = 5000;
const NULL_TTL_MS = 60_000;
const cache = new Map<string, Promise<string | null>>();
const nullExpiry = new Map<string, number>();

export function imdbIdOf(id: number, type: 'movie' | 'tv', signal?: AbortSignal): Promise<string | null> {
  // Without a TMDB key the request can only fail (401), on every lookup.
  if (!CINEHYPE_TMDB_KEY) return Promise.resolve(null);
  if (signal?.aborted) return Promise.resolve(null);
  const key = `${type}${id}`;
  const exp = nullExpiry.get(key);
  if (exp !== undefined && Date.now() >= exp) {
    nullExpiry.delete(key);
    cache.delete(key);
  }
  let p = cache.get(key);
  if (!p) {
    // A plain cross-origin JSON API: no extra headers (a CORS preflight would only slow it down).
    // Shared across callers, so the underlying fetch is not tied to the first caller's signal.
    p = http.json<{ imdb_id?: string }>(`${TMDB_API_BASE}/${type}/${id}/external_ids?api_key=${CINEHYPE_TMDB_KEY}`, { bare: true, headers: {}, timeoutMs: TIMEOUT_MS })
      .then(d => (d?.imdb_id && /^tt\d+$/.test(d.imdb_id) ? d.imdb_id : null), () => null);
    cache.set(key, p);
    void p.then(v => {
      if (!v && cache.get(key) === p) {
        nullExpiry.set(key, Date.now() + NULL_TTL_MS);
        const timer = setTimeout(() => {
          const cur = nullExpiry.get(key);
          if (cur !== undefined && Date.now() >= cur) {
            nullExpiry.delete(key);
            if (cache.get(key) === p) cache.delete(key);
          }
        }, NULL_TTL_MS);
        (timer as { unref?: () => void }).unref?.();
      }
    });
  }
  if (!signal) return p;
  return new Promise<string | null>(resolve => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    p!.then(
      v => { signal.removeEventListener('abort', onAbort); resolve(v); },
      () => { signal.removeEventListener('abort', onAbort); resolve(null); }
    );
  });
}
