// tmdb.ts - Title + year -> TMDB id for the benchmark lists, cached on disk between runs.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ResolvedTitle, TitleSet, TitleSpec } from './types.ts';

const BASE = 'https://api.themoviedb.org/3';

interface SearchHit {
  id: number;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  original_language?: string;
  release_date?: string;
  first_air_date?: string;
  popularity?: number;
}

const norm = (s: string | undefined) => (s ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');

/**
 * The best search hit for a list entry: same original language first, then an exact title match,
 * then a release year within one of the list's, then popularity.
 */
export function pickHit(spec: TitleSpec, hits: SearchHit[]): SearchHit | undefined {
  const yearOf = (h: SearchHit) => parseInt((h.release_date || h.first_air_date || '').slice(0, 4), 10);
  const score = (h: SearchHit) =>
    (h.original_language === spec.language ? 4 : 0) +
    ([h.title, h.name, h.original_title, h.original_name].some(t => norm(t) === norm(spec.title)) ? 2 : 0) +
    (Math.abs(yearOf(h) - spec.year) <= 1 ? 2 : 0);
  return [...hits].sort((a, b) => score(b) - score(a) || (b.popularity ?? 0) - (a.popularity ?? 0))[0];
}

export class TmdbResolver {
  private cache: Record<string, { id: number; originalTitle?: string } | null>;

  private apiKey: string;
  private cacheFile: string;

  constructor(apiKey: string, cacheFile: string) {
    this.apiKey = apiKey;
    this.cacheFile = cacheFile;
    this.cache = existsSync(cacheFile) ? JSON.parse(readFileSync(cacheFile, 'utf8')) : {};
  }

  private key(s: TitleSpec) {
    return `${s.type}|${s.title}|${s.year}`;
  }

  private async search(spec: TitleSpec, withYear: boolean): Promise<SearchHit[]> {
    const params = new URLSearchParams({ api_key: this.apiKey, query: spec.title, include_adult: 'false' });
    if (withYear) params.set(spec.type === 'movie' ? 'primary_release_year' : 'first_air_date_year', String(spec.year));
    const res = await fetch(`${BASE}/search/${spec.type}?${params}`);
    if (!res.ok) throw new Error(`TMDB search answered ${res.status}`);
    return ((await res.json()) as { results?: SearchHit[] }).results ?? [];
  }

  async resolve(spec: TitleSpec, set: TitleSet): Promise<ResolvedTitle | null> {
    const k = this.key(spec);
    if (!(k in this.cache)) {
      let hits = await this.search(spec, true);
      if (!hits.length) hits = await this.search(spec, false);
      const hit = pickHit(spec, hits);
      this.cache[k] = hit ? { id: hit.id, originalTitle: hit.original_title ?? hit.original_name } : null;
    }
    const c = this.cache[k];
    return c ? { ...spec, set, tmdbId: c.id, originalTitle: c.originalTitle } : null;
  }

  save() {
    mkdirSync(dirname(this.cacheFile), { recursive: true });
    writeFileSync(this.cacheFile, JSON.stringify(this.cache, null, 1));
  }
}
