// externalIds.ts - A TMDB title's IMDb id (for sources and services keyed by IMDb). Cached for the
// session; never throws.
import { CINEHYPE_TMDB_KEY, TMDB_API_BASE } from '../../services/tmdb.ts';
import { http } from './http.ts';

const TIMEOUT_MS = 5000;
const cache = new Map<string, Promise<string | null>>();

export function imdbIdOf(id: number, type: 'movie' | 'tv'): Promise<string | null> {
  // Without a TMDB key the request can only fail (401), on every lookup.
  if (!CINEHYPE_TMDB_KEY) return Promise.resolve(null);
  const key = `${type}${id}`;
  let p = cache.get(key);
  if (!p) {
    // A plain cross-origin JSON API: no extra headers (a CORS preflight would only slow it down).
    p = http.json<{ imdb_id?: string }>(`${TMDB_API_BASE}/${type}/${id}/external_ids?api_key=${CINEHYPE_TMDB_KEY}`, { bare: true, headers: {}, timeoutMs: TIMEOUT_MS })
      .then(d => (d?.imdb_id && /^tt\d+$/.test(d.imdb_id) ? d.imdb_id : null), () => null);
    cache.set(key, p);
    void p.then(v => { if (!v) cache.delete(key); });
  }
  return p;
}
