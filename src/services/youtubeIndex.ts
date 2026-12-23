// youtubeIndex.ts - Full films on official YouTube channels, by TMDB id.
//
// The list is built daily by .github/workflows/youtube-index.yml (scripts/youtube-index.ts) and published as
// one JSON file, so the app needs no YouTube API key and spends no API quota. YouTube's own player plays the
// film (streamkit/ui/YouTubePlayer.tsx): its streams are never extracted, so this is not a stream provider.
import { readPersistedAsync, writePersisted } from './persistentCache.ts';

export interface YouTubeFilm {
  videoId: string;
  /** Language spoken (ISO 639), e.g. 'hi' for a Hindi dub. */
  language: string;
  minutes: number;
  channel: string;
}

/** One upload as published: v video id, c channel id, l language, m minutes, a/b countries allowed/blocked. */
export interface IndexEntry { v: string; c: string; l: string; m: number; a?: string[]; b?: string[] }
export interface YouTubeIndex {
  version: 1;
  /** ms since epoch */
  generatedAt: number;
  channels: Record<string, string>;
  movies: Record<string, IndexEntry[]>;
}

const CACHE_KEY = 'youtube_index_v1';
const REFRESH_MS = 12 * 60 * 60 * 1000;
/** YouTube's API policy: its data may not be kept longer than 30 days without a refresh. */
export const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const countries = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((c): c is string => typeof c === 'string') : undefined);

/** Checks a downloaded file; null when it is not a usable index. Bad entries are dropped. */
export function parseYouTubeIndex(raw: unknown): YouTubeIndex | null {
  if (!isRecord(raw) || raw.version !== 1 || typeof raw.generatedAt !== 'number' || !isRecord(raw.channels) || !isRecord(raw.movies)) return null;
  const channels: Record<string, string> = {};
  for (const [id, name] of Object.entries(raw.channels)) if (typeof name === 'string') channels[id] = name;
  const movies: Record<string, IndexEntry[]> = {};
  for (const [id, list] of Object.entries(raw.movies)) {
    if (!/^\d+$/.test(id) || !Array.isArray(list)) continue;
    const good = list.filter(isRecord).flatMap((e): IndexEntry[] =>
      typeof e.v === 'string' && /^[\w-]{11}$/.test(e.v) && typeof e.c === 'string' && channels[e.c] && typeof e.l === 'string' && typeof e.m === 'number'
        ? [{ v: e.v, c: e.c, l: e.l, m: e.m, a: countries(e.a), b: countries(e.b) }] : []);
    if (good.length) movies[id] = good;
  }
  return { version: 1, generatedAt: raw.generatedAt, channels, movies };
}

/** The film's uploads that play in `region`: its own language first, then one per dub, longest cut each. */
export function filmsFor(index: YouTubeIndex, tmdbId: number, region: string, originalLanguage?: string, now = Date.now()): YouTubeFilm[] {
  if (now - index.generatedAt > MAX_AGE_MS) return [];
  return (index.movies[String(tmdbId)] ?? [])
    .filter(e => (!e.a || e.a.includes(region)) && !e.b?.includes(region))
    .map(e => ({ videoId: e.v, language: e.l, minutes: e.m, channel: index.channels[e.c] }))
    .sort((x, y) => Number(y.language === originalLanguage) - Number(x.language === originalLanguage) || x.language.localeCompare(y.language) || y.minutes - x.minutes);
}

const indexUrl = (): string | undefined =>
  typeof import.meta !== 'undefined' && import.meta.env ? (import.meta.env.VITE_YOUTUBE_INDEX_URL as string | undefined) : undefined;

let loaded: { index: YouTubeIndex; fetchedAt: number } | null = null;
let loading: Promise<YouTubeIndex | null> | null = null;

async function load(url: string): Promise<YouTubeIndex | null> {
  if (!loaded) {
    const saved = await readPersistedAsync<{ index: unknown; fetchedAt: number }>(CACHE_KEY).catch(() => null);
    const index = saved ? parseYouTubeIndex(saved.index) : null;
    if (saved && index) loaded = { index, fetchedAt: saved.fetchedAt };
  }
  if (loaded && Date.now() - loaded.fetchedAt < REFRESH_MS) return loaded.index;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
    const index = res.ok ? parseYouTubeIndex(await res.json()) : null;
    if (index) {
      loaded = { index, fetchedAt: Date.now() };
      writePersisted(CACHE_KEY, loaded, MAX_AGE_MS);
    }
  } catch { /* offline: the saved copy stays in use */ } finally { clearTimeout(timer); }
  return loaded?.index ?? null;
}

/** Official uploads of a film that play in `region`; empty when there are none or the list cannot load. */
export async function findYouTubeFilms(tmdbId: number, region: string, originalLanguage?: string, url = indexUrl()): Promise<YouTubeFilm[]> {
  if (!url) return [];
  loading ??= load(url).finally(() => { loading = null; });
  const index = await loading;
  return index ? filmsFor(index, tmdbId, region, originalLanguage) : [];
}

// ---- where the viewer stopped ---------------------------------------------------------------------

const POSITIONS_KEY = 'cinestream_youtube_positions_v1';
const MAX_POSITIONS = 100;

function positions(): Array<[string, number]> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(POSITIONS_KEY) || '[]');
    return Array.isArray(v) ? v.filter((p): p is [string, number] => Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'number') : [];
  } catch { return []; }
}

export function youTubePosition(videoId: string): number {
  return positions().find(([id]) => id === videoId)?.[1] ?? 0;
}

/** Remembers the second reached; the first minute and the end credits count as not started. */
export function saveYouTubePosition(videoId: string, seconds: number, duration: number): void {
  const rest = positions().filter(([id]) => id !== videoId);
  const keep = seconds > 60 && (!duration || seconds < duration * 0.96);
  const next = keep ? [[videoId, Math.floor(seconds)] as [string, number], ...rest] : rest;
  try { localStorage.setItem(POSITIONS_KEY, JSON.stringify(next.slice(0, MAX_POSITIONS))); } catch { /* storage unavailable */ }
}
