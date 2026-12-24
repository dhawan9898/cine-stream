// idMapper.ts - TMDB title -> a search-based site's own id, matched carefully and cached for weeks.
//
// Sites like FlixHQ (lobster, flix-cli) or a Jellyfin library only find titles by search. Searching on
// every Play costs a round trip and risks a different match each time, while the answer almost never
// changes. So a title is searched once (English title, then the original-language one), the candidates
// are scored on title, year and kind, and only a confident match is kept: 30 days for a match, 1 day for
// "not on this site". A wrong match is worse than none - it would play the wrong film.
import { TtlStore } from '../core/ttlStore.ts';
import { unlessAborted } from './common.ts';

export interface TitleRef {
  tmdbId: number;
  type: 'movie' | 'tv';
  title?: string;
  originalTitle?: string;
  year?: number;
}

export interface SiteTitle {
  /** The site's id for the title (whatever its later requests need). */
  siteId: string;
  title: string;
  type: 'movie' | 'tv';
  year?: number;
  /** Anything else a source wants to keep with the match (e.g. FlixHQ's watch path). */
  extra?: Record<string, string>;
  /** Set by a source that matched on an exact external id (e.g. Jellyfin's TMDB provider id). */
  exact?: boolean;
}

const MATCH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 24 * 60 * 60 * 1000;
/** Below this a candidate is not accepted. */
export const MIN_CONFIDENCE = 0.8;

const SEQ_WORDS: Record<string, string> = {
  one: '1', i: '1', two: '2', ii: '2', three: '3', iii: '3',
  four: '4', iv: '4', five: '5', v: '5', six: '6', vi: '6',
  seven: '7', vii: '7', eight: '8', viii: '8', nine: '9', ix: '9', ten: '10', x: '10'
};

function trailingSequel(s: string): string | null {
  const part = s.match(/(?:^|\s)(?:part|pt|chapter|vol|volume)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten|i|ii|iii|iv|v|vi{1,3}|ix|x)(?=\s|$)/);
  if (part) return SEQ_WORDS[part[1]] ?? part[1];
  const num = s.match(/\s(\d+|ii|iii|iv|v|vi{1,3}|ix)$/);
  return num ? (SEQ_WORDS[num[1]] ?? num[1]) : null;
}

/** Lower case, accents and punctuation gone, '&' as 'and', a leading article dropped. */
export function normalizeTitle(t: string): string {
  return t
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/^(the|a|an) /, '');
}

/** 1 for the same title, else the bigram overlap (Dice), 0..1. */
export function titleSimilarity(a: string, b: string): number {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const k = x.length < 2 || y.length < 2 ? 1 : 2;
  const grams = (s: string) => {
    const out = new Map<string, number>();
    for (let i = 0; i <= s.length - k; i++) {
      const g = s.slice(i, i + k);
      out.set(g, (out.get(g) ?? 0) + 1);
    }
    return out;
  };
  const ga = grams(x);
  const gb = grams(y);
  let overlap = 0;
  for (const [g, n] of ga) overlap += Math.min(n, gb.get(g) ?? 0);
  const total = Math.max(1, (x.length - k + 1) + (y.length - k + 1));
  let score = (2 * overlap) / total;
  if (trailingSequel(x) !== trailingSequel(y)) score *= 0.6;
  return score;
}

/** How sure we are that `c` is `ref`: 0 for the wrong kind or a year more than one off. */
export function matchConfidence(c: SiteTitle, ref: TitleRef): number {
  if (c.type !== ref.type) return 0;
  if (c.exact) return 1;
  const names = [ref.title, ref.originalTitle].filter((n): n is string => Boolean(n));
  const sim = Math.max(0, ...names.map(n => titleSimilarity(c.title, n)));
  if (ref.year && c.year) {
    const dy = Math.abs(ref.year - c.year);
    if (dy > 1) return Math.min(sim, 0.5); // a remake or a namesake
    return sim * 0.85 + (dy === 0 ? 0.15 : 0.08);
  }
  // No year to compare: the title alone must be (almost) exact.
  return sim * 0.9;
}

export function bestMatch(candidates: SiteTitle[], ref: TitleRef): { match: SiteTitle; confidence: number } | null {
  let best: { match: SiteTitle; confidence: number } | null = null;
  for (const c of candidates) {
    const confidence = matchConfidence(c, ref);
    if (!best || confidence > best.confidence) best = { match: c, confidence };
  }
  return best && best.confidence >= MIN_CONFIDENCE ? best : null;
}

export class IdMapper {
  private store: TtlStore<SiteTitle | null>;
  private inFlight = new Map<string, { work: Promise<SiteTitle | null>; signals: Array<AbortSignal | undefined> }>();

  constructor(storageKey = 'cinestream_id_map_v1', store?: TtlStore<SiteTitle | null>) {
    this.store = store ?? new TtlStore<SiteTitle | null>(storageKey, 3000);
  }

  private key(sourceId: string, ref: TitleRef) {
    return `${sourceId}|${ref.type}|${ref.tmdbId}`;
  }

  /** The cached mapping: a match, null for "known absent", undefined when not looked up yet. */
  cached(sourceId: string, ref: TitleRef): SiteTitle | null | undefined {
    const hit = this.store.get(this.key(sourceId, ref));
    return hit.has ? (hit.value ?? null) : undefined;
  }

  /**
   * The site's title for `ref`, searching with `search` only when nothing is cached. A search that
   * fails (network) caches nothing; one that finds no confident match caches "absent" for `missTtlMs`
   * (a day).
   */
  map(sourceId: string, ref: TitleRef, search: (query: string) => Promise<SiteTitle[]>, signal?: AbortSignal, missTtlMs = MISS_TTL_MS): Promise<SiteTitle | null> {
    if (signal?.aborted) return Promise.resolve(null);
    const cached = this.cached(sourceId, ref);
    if (cached !== undefined) return Promise.resolve(cached);
    const key = this.key(sourceId, ref);
    const running = this.inFlight.get(key);
    if (running) {
      running.signals.push(signal);
      return unlessAborted(running.work, signal);
    }
    const signals: Array<AbortSignal | undefined> = [signal];
    const allAborted = () => signals.every(s => s?.aborted);
    const work = (async () => {
      const queries = [...new Set([ref.title, ref.originalTitle].filter((q): q is string => Boolean(q && q.trim())))];
      if (queries.length === 0) return null;
      // "Absent" is only cached when every query really got an answer: a search cut short (the
      // lookup was cancelled, a mirror timed out) says nothing about whether the site has the title.
      let complete = true;
      for (const q of queries) {
        if (allAborted()) return null;
        let candidates: SiteTitle[];
        try {
          candidates = await search(q);
        } catch {
          complete = false;
          continue;
        }
        if (allAborted()) return null;
        const best = bestMatch(candidates, ref);
        if (best) {
          this.store.set(key, best.match, MATCH_TTL_MS);
          return best.match;
        }
      }
      if (complete && !allAborted()) this.store.set(key, null, missTtlMs);
      return null;
    })().finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, { work, signals });
    return unlessAborted(work, signal);
  }

  /** The mapped id turned out wrong or gone (e.g. a 404): look it up again next time. */
  forget(sourceId: string, ref: TitleRef): void {
    this.store.delete(this.key(sourceId, ref));
  }
}

export const idMapper = new IdMapper();

/**
 * Searches the first mirror that answers. Resolves [] only when a mirror answered and found nothing;
 * throws when the search was cancelled or no mirror answered, so a miss is never cached for a
 * search that did not really happen.
 */
export async function searchMirrors(
  bases: string[],
  searchOne: (base: string) => Promise<SiteTitle[]>,
  signal?: AbortSignal
): Promise<SiteTitle[]> {
  let answered = false;
  for (const base of bases) {
    if (signal?.aborted) break;
    try {
      const found = await searchOne(base);
      answered = true;
      if (found.length > 0) return found;
    } catch {
      // try the next mirror
    }
  }
  if (signal?.aborted) throw Object.assign(new Error('search cancelled'), { name: 'AbortError' });
  if (!answered) throw new Error('no mirror answered');
  return [];
}
