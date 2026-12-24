// tmdb.ts - The movie and TV catalog (TMDB API) and its media models. Not a stream provider: it lives
// with the app's services; the provider layer only reads a title's details (runtime) and the API key from it.
import { request, setHostLimit, HttpError } from 'streamkit/core/http.ts';
import { cacheClearedAt, readPersisted, readPersistedAsync, writePersisted } from './persistentCache.ts';
import { cachePrune, cacheRead, cacheWrite, type CachedValue } from './offlineStore.ts';

// The TMDB key is supplied at build time (VITE_TMDB_API_KEY in .env locally, a
// repository secret in CI). It is deliberately not hardcoded in the source.
export const CINEHYPE_TMDB_KEY: string =
  (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_TMDB_API_KEY) ||
  // CLI test scripts run under Node, where Vite's import.meta.env does not exist.
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.VITE_TMDB_API_KEY ||
  // The provider benchmark's name for it (bench/run.ts, the CI secret).
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.TMDB_API_KEY ||
  '';
/** Whether this build was given a TMDB key; without one the catalog (lists, search, details) cannot load. */
export const hasTmdbKey = (): boolean => CINEHYPE_TMDB_KEY.length > 0;

/**
 * Thrown by every catalog call in a build made without VITE_TMDB_API_KEY, or whose key TMDB rejects
 * (401). Not a network problem: retrying cannot help.
 */
export class TmdbKeyMissingError extends Error {
  readonly rejected: boolean;
  constructor(rejected = false) {
    super(rejected
      ? 'TMDB rejected this build\'s API key, so the movie and TV catalog cannot load.'
      : 'This build has no TMDB API key, so the movie and TV catalog cannot load.');
    this.name = 'TmdbKeyMissingError';
    this.rejected = rejected;
  }
}

/** Shown in place of "check your connection" when the build has no TMDB key: retrying cannot help. */
export const TMDB_NO_KEY_MESSAGE =
  "This build has no TMDB API key, so movies and shows can't load. Add VITE_TMDB_API_KEY and rebuild the app.";

/** The text for a catalog load failure: the missing-key explanation in a keyless build, else `fallback`. */
export const catalogErrorText = (fallback: string): string => (hasTmdbKey() ? fallback : TMDB_NO_KEY_MESSAGE);

/** True for the missing-key error, which screens explain instead of saying "check your connection". */
export const isTmdbKeyMissing = (err: unknown): boolean => err instanceof TmdbKeyMissingError || (err as { name?: string } | null)?.name === 'TmdbKeyMissingError';

export const TMDB_API_BASE =
  (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.DEV && import.meta.env.VITE_USE_TMDB_PROXY === 'true')
    ? '/api-tmdb'
    : 'https://api.themoviedb.org/3';
export const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p';

export type MediaType = 'movie' | 'tv';

export interface Genre {
  id: number;
  name: string;
}

export interface MediaItem {
  id: number;
  title: string;
  originalTitle?: string;
  mediaType: MediaType;
  poster: string;
  backdrop: string;
  overview: string;
  releaseDate: string; // YYYY-MM-DD
  voteAverage: number;
  voteCount?: number;
  genreIds?: number[];
  language?: string; // original language code, e.g. 'te'
  genres?: string[];
  runtime?: number; // In minutes
  tagline?: string;
  status?: string;
  numberOfSeasons?: number;
  numberOfEpisodes?: number;
}

export interface SeasonItem {
  id: number;
  seasonNumber: number;
  name: string;
  overview: string;
  poster: string;
  episodeCount: number;
  airDate?: string;
}

export interface EpisodeItem {
  id: number;
  episodeNumber: number;
  seasonNumber: number;
  name: string;
  overview: string;
  still: string;
  runtime?: number;
  airDate?: string;
  voteAverage?: number;
}

export interface CastMember {
  id: number;
  name: string;
  character: string;
  profile: string;
}

export interface VideoTrailer {
  id: string;
  key: string;
  name: string;
  site: string; // 'YouTube'
  type: string; // 'Trailer' | 'Teaser'
}

/** An episode of a show, as TMDB names it ("S2 E5", aired or due on airDate). */
export interface EpisodeRef { season: number; episode: number; airDate?: string; name?: string }

export interface MediaDetails extends MediaItem {
  seasons?: SeasonItem[];
  /** TV: the newest episode that has aired, and the next one due (New Episodes, Coming Soon). */
  lastEpisode?: EpisodeRef;
  nextEpisode?: EpisodeRef;
  cast: CastMember[];
  trailers: VideoTrailer[];
  recommendations: MediaItem[];
  collection?: {
    id: number;
    name: string;
    poster: string;
    backdrop: string;
    parts?: MediaItem[];
  };
  /** Official services that carry the title in the viewer's region (TMDB / JustWatch data). */
  watchProviders?: WatchProviders;
}

export interface WatchProvider { name: string; logo: string; kind: 'stream' | 'free' | 'ads' | 'rent' | 'buy' }
export interface WatchProviders { region: string; link: string; providers: WatchProvider[] }
interface TmdbWatchEntry { provider_name?: string; logo_path?: string | null; display_priority?: number }
interface TmdbWatchRegion { link?: string; flatrate?: TmdbWatchEntry[]; free?: TmdbWatchEntry[]; ads?: TmdbWatchEntry[]; rent?: TmdbWatchEntry[]; buy?: TmdbWatchEntry[] }

/** The device's region ("IN" from "te-IN"), India when the language tag names none. */
export function deviceRegion(locale: string | undefined = globalThis.navigator?.language): string {
  return locale?.match(/[-_]([A-Za-z]{2})\b/)?.[1]?.toUpperCase() ?? 'IN';
}

/**
 * Where the title can be watched officially in `region`: subscription first, then free and with-ads,
 * then rent and buy; each service once, in TMDB's display order. Undefined when none carries it.
 */
export function watchProvidersFor(raw: { results?: Record<string, TmdbWatchRegion> } | undefined, region: string): WatchProviders | undefined {
  const r = raw?.results?.[region];
  if (!r) return undefined;
  const seen = new Set<string>();
  const providers: WatchProvider[] = [];
  for (const [kind, list] of [['stream', r.flatrate], ['free', r.free], ['ads', r.ads], ['rent', r.rent], ['buy', r.buy]] as const) {
    for (const p of [...(list ?? [])].sort((a, b) => (a.display_priority ?? 99) - (b.display_priority ?? 99))) {
      if (!p.provider_name || seen.has(p.provider_name)) continue;
      seen.add(p.provider_name);
      providers.push({ name: p.provider_name, logo: p.logo_path ? `${TMDB_IMAGE_BASE}/w92${p.logo_path}` : '', kind });
    }
  }
  return providers.length ? { region, link: r.link ?? '', providers } : undefined;
}

// Image URL Formatters
export function getPosterUrl(path?: string | null, size: 'w200' | 'w342' | 'w500' | 'original' = 'w500'): string {
  if (!path) return '';
  return `${TMDB_IMAGE_BASE}/${size}${path}`;
}

// Responsive poster sources: lets the browser pick the smallest TMDB rendition
// that is sharp for the card's CSS width and the screen's pixel density instead
// of always downloading w500. Non-TMDB or unexpected URLs get no srcset.
const POSTER_WIDTHS = [185, 342, 500] as const;
export function posterSrcSet(url: string): { src: string; srcSet?: string } {
  const m = url.match(/^(https:\/\/image\.tmdb\.org\/t\/p)\/w\d+(\/.+)$/);
  if (!m) return { src: url };
  const [, base, path] = m;
  return {
    src: `${base}/w342${path}`,
    srcSet: POSTER_WIDTHS.map(w => `${base}/w${w}${path} ${w}w`).join(', ')
  };
}

// Backdrops the same way: a 1280px backdrop decodes to ~3.7 MB of bitmap, and the small cards that show
// them (Continue Watching, search results, history) need a fraction of that. Posters fall back to
// posterSrcSet, so an item without a backdrop still gets a right-sized poster.
const BACKDROP_WIDTHS = [300, 780, 1280] as const;
export function imageSrcSet(url: string, sizes: string): { src: string; srcSet?: string; sizes?: string } {
  const m = url.match(/^(https:\/\/image\.tmdb\.org\/t\/p)\/w\d+(\/.+)$/);
  if (!m) return { src: url };
  const [, base, path] = m;
  const width = Number(url.match(/\/w(\d+)\//)?.[1] ?? 0);
  // Poster renditions are portrait (w185..w500); backdrop ones are landscape (w300..w1280).
  if (width > 0 && width <= 500 && width !== 300) return { ...posterSrcSet(url), sizes };
  return {
    src: `${base}/w780${path}`,
    srcSet: BACKDROP_WIDTHS.map(w => `${base}/w${w}${path} ${w}w`).join(', '),
    sizes
  };
}

export function getBackdropUrl(path?: string | null, size: 'w780' | 'w1280' | 'original' = 'w1280'): string {
  if (!path) return '';
  return `${TMDB_IMAGE_BASE}/${size}${path}`;
}

export function getStillUrl(path?: string | null, size: 'w300' | 'original' = 'w300'): string {
  if (!path) return '';
  return `${TMDB_IMAGE_BASE}/${size}${path}`;
}

export function getProfileUrl(path?: string | null, size: 'w185' | 'h632' | 'original' = 'w185'): string {
  if (!path) return '';
  return `${TMDB_IMAGE_BASE}/${size}${path}`;
}

// Request Helper. Identical requests made while one is in flight share it, so
// screens that ask for the same list at once cost a single round-trip.
const inFlight = new Map<string, Promise<unknown>>();

function tmdbFetch<T>(endpoint: string, params: Record<string, string | number | boolean> = {}): Promise<T> {
  const key = endpoint + JSON.stringify(params);
  const pending = inFlight.get(key) as Promise<T> | undefined;
  if (pending) return pending;
  const request = tmdbFetchOnce<T>(endpoint, params).finally(() => inFlight.delete(key));
  inFlight.set(key, request);
  return request;
}

// Last good copy of every TMDB response (lists, title details, season episode
// lists), kept in IndexedDB past the normal cache expiry so previously viewed
// content still opens without a connection. Searches are not kept.
const STALE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const STALE_MAX_ENTRIES = 400;
const STALE_SKIP = /\/search\//;
const LEGACY_STALE_PREFIX = 'cinestream_stale_';

void cachePrune(STALE_MAX_AGE_MS, STALE_MAX_ENTRIES);

// How long a list or title may keep the viewer waiting when a copy from an earlier visit is at hand.
// The request goes on in the background, so the next visit has the new answer.
const SLOW_NETWORK_MS = 1500;
// Less for a copy from the last day, which is all but certain to say the same.
const RECENT_COPY_MS = 400;
const RECENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const EARLY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// A saved copy that stood in for the network is asked for again after this long.
const STAND_IN_TTL_MS = 60 * 1000;

// Discover URLs carry today's date. It is left out of the key, or yesterday's copy of a row could
// never be found again (genre rows were empty offline from the next day on).
export const staleKey = (url: string) => 'tmdb:' + url
  .replace(/api_key=[^&]*&?/, '')
  .replace(/((?:release|air)_date\.[lg]te=)[^&]*/g, '$1*');

// Answers that came from a saved copy, so they are not kept as if they were new.
const standIns = new WeakSet<object>();
function standIn<T>(value: T): T {
  if (value && typeof value === 'object') standIns.add(value);
  return value;
}
/** Keeps a mapped answer for `ttlMs`, or only briefly when `source` was a saved copy. */
function keep(cacheKey: string, value: unknown, ttlMs: number, source: object): void {
  writePersisted(cacheKey, value, standIns.has(source) ? STAND_IN_TTL_MS : ttlMs);
}

function saveStale(url: string, data: unknown): void {
  if (STALE_SKIP.test(url)) return;
  void cacheWrite(staleKey(url), data);
}

async function readStale<T>(url: string): Promise<CachedValue<T> | null> {
  const saved = await cacheRead<T>(staleKey(url));
  if (saved) return saved;
  // Copies saved by earlier versions (list endpoints only).
  try {
    const raw = localStorage.getItem(LEGACY_STALE_PREFIX + url.replace(/api_key=[^&]*&?/, ''));
    if (!raw) return null;
    const old = JSON.parse(raw) as { data: T; savedAt?: number };
    return { value: old.data, savedAt: Number(old.savedAt) || 0 };
  } catch { return null; }
}

async function tmdbFetchOnce<T>(endpoint: string, params: Record<string, string | number | boolean> = {}): Promise<T> {
  const query = new URLSearchParams({
    api_key: CINEHYPE_TMDB_KEY,
    language: 'en-US',
    ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]))
  });

  const url = `${TMDB_API_BASE}${endpoint}?${query.toString()}`;
  // No key in this build: a copy saved earlier (offline storage keys leave the key out) is still
  // shown; otherwise fail at once with an error the screens can explain. No request is made.
  if (!CINEHYPE_TMDB_KEY) {
    const saved = await readStale<T>(url);
    if (saved) return standIn(saved.value);
    throw new TmdbKeyMissingError();
  }
  // No connection: use the saved copy right away instead of waiting for the
  // request to time out and retry.
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const offlineCopy = await readStale<T>(url);
    if (offlineCopy) return standIn(offlineCopy.value);
    throw new Error(`TMDB request failed (offline): ${endpoint}`);
  }
  const answer = fromNetwork<T>(url, endpoint);
  // A slow connection: show the copy from an earlier visit instead of waiting out every retry.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const quietFor = async (ms: number) => {
    clearTimeout(timer);
    const slow = new Promise<'slow'>(resolve => { timer = setTimeout(() => resolve('slow'), ms); });
    return await Promise.race([answer, slow]) === 'slow';
  };
  try {
    if (await quietFor(RECENT_COPY_MS)) {
      const copy = await readStale<T>(url);
      const age = copy && copy.savedAt > cacheClearedAt() ? Date.now() - copy.savedAt : Infinity;
      if (copy && age < EARLY_MAX_AGE_MS && (age < RECENT_MAX_AGE_MS || await quietFor(SLOW_NETWORK_MS - RECENT_COPY_MS))) {
        answer.catch(() => undefined);
        return standIn(copy.value);
      }
    }
    return await answer;
  } catch (err) {
    // Offline or TMDB down: show the last good copy instead of an error.
    const stale = await readStale<T>(url);
    if (stale) return standIn(stale.value);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

// Home asks for a screenful of rows at once, and TMDB takes far more than this.
setHostLimit('api.themoviedb.org', 6);

// Requests on their way, shared by everyone who asks meanwhile (also after a saved copy stood in).
const onTheWay = new Map<string, Promise<unknown>>();

function fromNetwork<T>(url: string, endpoint: string): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return Promise.reject(new Error(`TMDB request failed (offline): ${endpoint}`));
  }
  const pending = onTheWay.get(url) as Promise<T> | undefined;
  if (pending) return pending;
  const run = (async () => {
    // Shared HTTP layer: per-attempt timeout, retry with backoff on network
    // errors / 408 / 429 / 5xx (4xx fails fast), and a cap on concurrent requests.
    try {
      const res = await request(url, undefined, { timeoutMs: 12000, retries: 2, maxRetryAfterMs: 5000 });
      const json = (await res.json()) as T;
      saveStale(url, json);
      return json;
    } catch (err) {
      // HttpError's message embeds the URL, which carries the API key: never
      // let that reach the UI.
      // A timeout's message carries the URL too, so every failure is reworded.
      throw err instanceof HttpError
        ? (err.status === 401 ? new TmdbKeyMissingError(true) : new Error(`TMDB request failed (${err.status}): ${endpoint}`))
        : new Error(`TMDB request failed: ${endpoint}`);
    } finally {
      onTheWay.delete(url);
    }
  })();
  onTheWay.set(url, run);
  return run;
}


// ---- Raw TMDB wire shapes (only the fields this app reads) ----
interface TmdbGenre { id: number; name: string }
interface TmdbRawMedia {
  id: number;
  media_type?: string;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  poster_path?: string | null;
  backdrop_path?: string | null;
  overview?: string;
  release_date?: string;
  first_air_date?: string;
  vote_average?: number;
  vote_count?: number;
  genre_ids?: number[];
  genres?: TmdbGenre[];
  original_language?: string;
  runtime?: number;
  episode_run_time?: number[];
  tagline?: string;
  status?: string;
  number_of_seasons?: number;
  number_of_episodes?: number;
}
interface TmdbCast { id: number; name: string; character?: string; profile_path?: string | null }
interface TmdbVideo { id: string; key: string; name: string; site: string; type: string }
interface TmdbSeason {
  id: number;
  season_number: number;
  name: string;
  overview?: string;
  poster_path?: string | null;
  episode_count: number;
  air_date?: string;
}
interface TmdbEpisode {
  id: number;
  episode_number: number;
  season_number: number;
  name?: string;
  overview?: string;
  still_path?: string | null;
  runtime?: number;
  air_date?: string;
  vote_average?: number;
}
interface TmdbCollection { id: number; name: string; poster_path?: string | null; backdrop_path?: string | null }
interface TmdbDetails extends TmdbRawMedia {
  credits?: { cast?: TmdbCast[] };
  videos?: { results?: TmdbVideo[] };
  recommendations?: { results?: TmdbRawMedia[] };
  similar?: { results?: TmdbRawMedia[] };
  seasons?: TmdbSeason[];
  belongs_to_collection?: TmdbCollection | null;
  last_episode_to_air?: TmdbEpisodeRef | null;
  next_episode_to_air?: TmdbEpisodeRef | null;
  'watch/providers'?: { results?: Record<string, TmdbWatchRegion> };
}
interface TmdbEpisodeRef { season_number?: number; episode_number?: number; air_date?: string | null; name?: string }
interface TmdbList { results: TmdbRawMedia[] }

// Mapping Raw TMDB results to MediaItem
function mapRawToMedia(item: TmdbRawMedia, defaultType: MediaType = 'movie'): MediaItem {
  const type: MediaType = item.media_type === 'tv' ? 'tv' : (item.media_type === 'movie' ? 'movie' : defaultType);
  const title = item.title || item.name || item.original_title || item.original_name || 'Untitled';
  return {
    id: item.id,
    title,
    originalTitle: item.original_title || item.original_name,
    mediaType: type,
    poster: getPosterUrl(item.poster_path, 'w500'),
    backdrop: getBackdropUrl(item.backdrop_path, 'w1280'),
    overview: item.overview || '',
    releaseDate: item.release_date || item.first_air_date || '',
    voteAverage: typeof item.vote_average === 'number' ? Math.round(item.vote_average * 10) / 10 : 0,
    voteCount: item.vote_count,
    genreIds: item.genre_ids || item.genres?.map(g => g.id) || [],
    language: item.original_language,
    genres: item.genres?.map(g => g.name) || [],
    runtime: item.runtime || (item.episode_run_time && item.episode_run_time[0]),
    tagline: item.tagline,
    status: item.status,
    numberOfSeasons: item.number_of_seasons,
    numberOfEpisodes: item.number_of_episodes
  };
}

// ================= Release filter =================
// TMDB lists (trending, popular, discover sorted by newest, search, recommendations)
// include announced titles that are not out yet, and seasons / episodes that have
// not aired. Nothing can be streamed for those, so they are kept out of the app.
// A title with no date at all is an unannounced one and is dropped as well.

/** Today as YYYY-MM-DD in the device's own time zone (TMDB dates are plain dates). */
export function todayISO(now: Date = new Date()): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isReleased(date: string | undefined | null, today: string = todayISO()): boolean {
  return !!date && /^\d{4}-\d{2}-\d{2}/.test(date) && date.slice(0, 10) <= today;
}

/**
 * Days after a film's release during which it is treated as still in theatres: only camera copies
 * (CAM/TS) exist then, and the app never plays those, so such films are kept out of lists.
 */
export const THEATRICAL_WINDOW_DAYS = 35;

/** A film released less than THEATRICAL_WINDOW_DAYS ago (TV is never in theatres). */
export function inTheatricalWindow(item: { releaseDate?: string; mediaType?: string }, now: Date = new Date()): boolean {
  if (item.mediaType !== 'movie' || !item.releaseDate) return false;
  const cutoff = todayISO(new Date(now.getTime() - THEATRICAL_WINDOW_DAYS * 24 * 3600 * 1000));
  return item.releaseDate.slice(0, 10) > cutoff;
}

/**
 * Keeps titles that can be watched now: released, and (films) out of their theatrical window. Also
 * applied to cached lists, which may predate this filter.
 */
export function onlyReleased<T extends { releaseDate?: string; mediaType?: string }>(items: T[]): T[] {
  const now = new Date();
  const today = todayISO(now);
  return items.filter(i => isReleased(i.releaseDate, today) && !inTheatricalWindow(i, now));
}

// ================= API Functions =================

// Helper to check L1/L2 sync cache first then L3 async cache
async function getCached<T>(key: string): Promise<T | null> {
  const sync = readPersisted<T>(key);
  if (sync) return sync;
  return await readPersistedAsync<T>(key);
}

// 1. Trending
export async function getTrending(type: 'all' | 'movie' | 'tv' = 'all', time: 'week' | 'day' = 'week'): Promise<MediaItem[]> {
  const cacheKey = `trending_${type}_${time}`;
  const cached = await getCached<MediaItem[]>(cacheKey);
  if (cached) return onlyReleased(cached);

  const data = await tmdbFetch<TmdbList>(`/trending/${type}/${time}`);
  const items = data.results.filter(i => i.poster_path || i.backdrop_path).map(i => mapRawToMedia(i, type === 'tv' ? 'tv' : 'movie'));
  keep(cacheKey, items, 30 * 60 * 1000, data);
  return onlyReleased(items);
}

// 2. Popular Movies & TV
export async function getPopularMovies(page = 1): Promise<MediaItem[]> {
  const cacheKey = `popular_movies_${page}`;
  const cached = await getCached<MediaItem[]>(cacheKey);
  if (cached) return onlyReleased(cached);

  const data = await tmdbFetch<TmdbList>('/movie/popular', { page });
  const items = data.results.map(i => mapRawToMedia(i, 'movie'));
  keep(cacheKey, items, 60 * 60 * 1000, data);
  return onlyReleased(items);
}

export async function getPopularTV(page = 1): Promise<MediaItem[]> {
  const cacheKey = `popular_tv_${page}`;
  const cached = await getCached<MediaItem[]>(cacheKey);
  if (cached) return onlyReleased(cached);

  const data = await tmdbFetch<TmdbList>('/tv/popular', { page });
  const items = data.results.map(i => mapRawToMedia(i, 'tv'));
  keep(cacheKey, items, 60 * 60 * 1000, data);
  return onlyReleased(items);
}

// 3. Top Rated
export async function getTopRatedMovies(page = 1): Promise<MediaItem[]> {
  const cacheKey = `top_rated_movies_${page}`;
  const cached = await getCached<MediaItem[]>(cacheKey);
  if (cached) return onlyReleased(cached);

  const data = await tmdbFetch<TmdbList>('/movie/top_rated', { page });
  const items = data.results.map(i => mapRawToMedia(i, 'movie'));
  keep(cacheKey, items, 120 * 60 * 1000, data);
  return onlyReleased(items);
}

export async function getTopRatedTV(page = 1): Promise<MediaItem[]> {
  const cacheKey = `top_rated_tv_${page}`;
  const cached = await getCached<MediaItem[]>(cacheKey);
  if (cached) return onlyReleased(cached);

  const data = await tmdbFetch<TmdbList>('/tv/top_rated', { page });
  const items = data.results.map(i => mapRawToMedia(i, 'tv'));
  keep(cacheKey, items, 120 * 60 * 1000, data);
  return onlyReleased(items);
}

// 4. On The Air TV (new episodes)
export async function getOnTheAirTV(page = 1): Promise<MediaItem[]> {
  const cacheKey = `on_air_tv_${page}`;
  const cached = await getCached<MediaItem[]>(cacheKey);
  if (cached) return onlyReleased(cached);

  const data = await tmdbFetch<TmdbList>('/tv/on_the_air', { page });
  const items = data.results.map(i => mapRawToMedia(i, 'tv'));
  keep(cacheKey, items, 60 * 60 * 1000, data);
  return onlyReleased(items);
}

// 4b. Personalized: titles TMDB recommends from one the viewer watched
export async function getRecommendations(id: number, type: MediaType): Promise<MediaItem[]> {
  // Details carry the language-aware list (Telugu/Hindi/... titles get
  // same-language suggestions first) and are cached, so this is cheap.
  const details = await getMediaDetails(id, type);
  if (!hasRegionalSuggestions(details)) return details.recommendations;
  const cacheKey = `recs1_${type}_${id}`;
  const cached = await getCached<MediaItem[]>(cacheKey);
  if (cached) return onlyReleased(cached);
  const items = await buildRegionalSuggestions(details, type, details.genreIds ?? [], details.recommendations);
  if (items.length) writePersisted(cacheKey, items, 6 * 60 * 60 * 1000);
  return onlyReleased(items);
}

// 5. Media Details (Movie & TV)
const REGIONAL_LANGS = new Set(['te', 'ta', 'hi', 'ml', 'kn', 'bn', 'pa', 'mr', 'gu']);

/** Titles whose suggestions come from getRecommendations: TMDB's own list for them is mostly Hollywood. */
export const hasRegionalSuggestions = (item: Pick<MediaItem, 'language'>): boolean => REGIONAL_LANGS.has(item.language ?? '');

function dedupeMedia(items: MediaItem[]): MediaItem[] {
  const seen = new Set<number>();
  return items.filter(i => (seen.has(i.id) ? false : (seen.add(i.id), true)));
}

// Same-language titles first: TMDB recs in that language, then popular titles in
// that language sharing a genre, then popular in that language, then the rest.
async function buildRegionalSuggestions(
  base: MediaItem,
  type: MediaType,
  genreIds: number[],
  tmdbRecs: MediaItem[]
): Promise<MediaItem[]> {
  const lang = base.language!;
  const sameLang = tmdbRecs.filter(r => r.language === lang);
  const [byGenre, popular] = await Promise.all([
    genreIds.length
      ? discoverMedia({ type, language: lang, genres: genreIds.slice(0, 2).join('|') }).catch(() => [] as MediaItem[])
      : Promise.resolve([] as MediaItem[]),
    discoverMedia({ type, language: lang }).catch(() => [] as MediaItem[])
  ]);
  return dedupeMedia([...sameLang, ...byGenre, ...popular, ...tmdbRecs])
    .filter(r => r.id !== base.id)
    .slice(0, 18);
}

export async function getMediaDetails(id: number, type: MediaType): Promise<MediaDetails> {
  // v4: carries watchProviders, which differ by region.
  const region = deviceRegion();
  const cacheKey = `details4_${type}_${id}_${region}`;
  const cached = await getCached<MediaDetails>(cacheKey);
  if (cached) return withReleasedOnly(cached);

  const endpoint = type === 'movie' ? `/movie/${id}` : `/tv/${id}`;
  const data = await tmdbFetch<TmdbDetails>(endpoint, {
    append_to_response: 'videos,credits,recommendations,similar,belongs_to_collection,watch/providers'
  });

  const base = mapRawToMedia(data, type);

  // Cast members
  const cast: CastMember[] = (data.credits?.cast || []).slice(0, 16).map((c) => ({
    id: c.id,
    name: c.name,
    character: c.character || 'Unknown',
    profile: getProfileUrl(c.profile_path, 'w185')
  }));

  // Trailers
  const trailers: VideoTrailer[] = (data.videos?.results || [])
    .filter((v) => v.site === 'YouTube' && (v.type === 'Trailer' || v.type === 'Teaser'))
    .map((v) => ({
      id: v.id,
      key: v.key,
      name: v.name,
      site: v.site,
      type: v.type
    }));

  // Recommendations. Indian regional titles get same-language ones first, but those take two more requests
  // that the page must not wait for: getRecommendations adds them.
  const tmdbRecs: MediaItem[] = [
    ...(data.recommendations?.results || []),
    ...(data.similar?.results || [])
  ]
    .filter((r) => r.poster_path || r.backdrop_path)
    .map((r) => mapRawToMedia(r, type));
  const recs = dedupeMedia(tmdbRecs).filter(r => r.id !== base.id).slice(0, hasRegionalSuggestions(base) ? 40 : 18);

  // Seasons (for TV)
  let seasons: SeasonItem[] | undefined;
  if (type === 'tv' && data.seasons) {
    seasons = data.seasons
      .filter((s) => s.season_number > 0) // exclude specials by default or include
      .map((s) => ({
        id: s.id,
        seasonNumber: s.season_number,
        name: s.name,
        overview: s.overview || '',
        poster: getPosterUrl(s.poster_path, 'w342'),
        episodeCount: s.episode_count,
        airDate: s.air_date
      }));
  }

  // Movie Franchise / Collection
  let collection: MediaDetails['collection'];
  if (data.belongs_to_collection) {
    collection = {
      id: data.belongs_to_collection.id,
      name: data.belongs_to_collection.name,
      poster: getPosterUrl(data.belongs_to_collection.poster_path, 'w500'),
      backdrop: getBackdropUrl(data.belongs_to_collection.backdrop_path, 'w1280')
    };
  }

  const details: MediaDetails = {
    ...base,
    cast,
    trailers,
    recommendations: recs,
    seasons,
    collection,
    lastEpisode: episodeRef(data.last_episode_to_air),
    nextEpisode: episodeRef(data.next_episode_to_air),
    watchProviders: watchProvidersFor(data['watch/providers'], region)
  };

  keep(cacheKey, details, 30 * 60 * 1000, data);
  return withReleasedOnly(details);
}

function episodeRef(e: TmdbEpisodeRef | null | undefined): EpisodeRef | undefined {
  if (!e || !Number.isFinite(e.season_number) || !Number.isFinite(e.episode_number)) return undefined;
  return { season: e.season_number as number, episode: e.episode_number as number, airDate: e.air_date || undefined, name: e.name || undefined };
}

// The title itself still opens (a trailer or watchlist entry can link to it); only
// its suggestions and unaired seasons are filtered.
function withReleasedOnly(details: MediaDetails): MediaDetails {
  const today = todayISO();
  return {
    ...details,
    recommendations: onlyReleased(details.recommendations || []),
    seasons: details.seasons?.filter(s => isReleased(s.airDate, today))
  };
}

export function prefetchMediaDetails(id: number, type: MediaType): void {
  getMediaDetails(id, type).catch(() => {});
}

// 6. TV Season Episodes
export async function getTVSeasonEpisodes(tvId: number, seasonNumber: number): Promise<EpisodeItem[]> {
  const cacheKey = `tv_episodes_${tvId}_s${seasonNumber}`;
  const cached = await getCached<EpisodeItem[]>(cacheKey);
  if (cached) return releasedEpisodes(cached);

  const data = await tmdbFetch<{ episodes?: TmdbEpisode[] }>(`/tv/${tvId}/season/${seasonNumber}`);
  const episodes: EpisodeItem[] = (data.episodes || []).map((e) => ({
    id: e.id,
    episodeNumber: e.episode_number,
    seasonNumber: e.season_number,
    name: e.name || `Episode ${e.episode_number}`,
    overview: e.overview || '',
    still: getStillUrl(e.still_path, 'w300'),
    runtime: e.runtime,
    airDate: e.air_date,
    voteAverage: typeof e.vote_average === 'number' ? Math.round(e.vote_average * 10) / 10 : undefined
  }));

  keep(cacheKey, episodes, 60 * 60 * 1000, data);
  return releasedEpisodes(episodes);
}

function releasedEpisodes(episodes: EpisodeItem[]): EpisodeItem[] {
  const today = todayISO();
  return episodes.filter(e => isReleased(e.airDate, today));
}

// 7. Multi-Search (Movies & TV Series)
export async function searchMedia(query: string, page = 1): Promise<MediaItem[]> {
  if (!query || !query.trim()) return [];
  const clean = query.trim();
  const data = await tmdbFetch<TmdbList>('/search/multi', {
    query: clean,
    page,
    include_adult: false
  });

  const results = data.results
    .filter(i => (i.media_type === 'movie' || i.media_type === 'tv') && (i.poster_path || i.backdrop_path))
    .map(i => mapRawToMedia(i, i.media_type === 'tv' ? 'tv' : 'movie'));
  return rankSearchResults(onlyReleased(results), clean);
}

export interface Person { id: number; name: string; photo: string; knownFor: string }
export interface SearchPage { titles: MediaItem[]; people: Person[]; more: boolean }
interface TmdbPerson { id: number; name?: string; media_type?: string; profile_path?: string | null; known_for_department?: string }

/**
 * The Search screen's page: titles and people, with films still in cinemas (the screen labels them),
 * unlike searchMedia, which only returns what can be watched now.
 */
export async function searchCatalog(query: string, page = 1): Promise<SearchPage> {
  const clean = query.trim();
  if (!clean) return { titles: [], people: [], more: false };
  const data = await tmdbFetch<{ results: (TmdbRawMedia & TmdbPerson)[]; total_pages?: number }>('/search/multi', { query: clean, page, include_adult: false });
  const titles = data.results
    .filter(i => (i.media_type === 'movie' || i.media_type === 'tv') && (i.poster_path || i.backdrop_path))
    .map(i => mapRawToMedia(i, i.media_type === 'tv' ? 'tv' : 'movie'))
    .filter(m => isReleased(m.releaseDate));
  const people = data.results
    .filter(i => i.media_type === 'person' && i.profile_path && i.name)
    .map(i => ({ id: i.id, name: i.name as string, photo: getProfileUrl(i.profile_path, 'w185'), knownFor: i.known_for_department || '' }));
  return { titles: rankSearchResults(titles, clean), people, more: page < Math.min(data.total_pages ?? 1, 25) };
}

/** Everything a person acted in or directed that can be watched now, most voted first. */
export async function getPersonTitles(personId: number): Promise<MediaItem[]> {
  const cacheKey = `person1_${personId}`;
  const cached = await getCached<MediaItem[]>(cacheKey);
  if (cached) return onlyReleased(cached);
  type Credit = TmdbRawMedia & { job?: string };
  const data = await tmdbFetch<{ cast?: Credit[]; crew?: Credit[] }>(`/person/${personId}/combined_credits`);
  const credits = [...(data.cast || []), ...(data.crew || []).filter(c => c.job === 'Director')]
    // Talk shows and news list everyone who ever appeared as a guest.
    .filter(c => (c.media_type === 'movie' || c.media_type === 'tv') && c.poster_path && !c.genre_ids?.some(g => g === 10767 || g === 10763))
    .map(c => mapRawToMedia(c, c.media_type === 'tv' ? 'tv' : 'movie'));
  const seen = new Set<string>();
  const items = credits
    .filter(m => !seen.has(`${m.mediaType}-${m.id}`) && !!seen.add(`${m.mediaType}-${m.id}`))
    .sort((a, b) => (b.voteCount ?? 0) - (a.voteCount ?? 0));
  keep(cacheKey, items, 6 * 60 * 60 * 1000, data);
  return onlyReleased(items);
}

/** The films of a series ("part 1, 2, 3"), in the order they came out. */
export async function getCollectionParts(collectionId: number): Promise<MediaItem[]> {
  const cacheKey = `collection1_${collectionId}`;
  const cached = await getCached<MediaItem[]>(cacheKey);
  if (cached) return cached.filter(m => isReleased(m.releaseDate));
  const data = await tmdbFetch<{ parts?: TmdbRawMedia[] }>(`/collection/${collectionId}`);
  const items = (data.parts || []).filter(p => p.poster_path).map(p => mapRawToMedia(p, 'movie'))
    .sort((a, b) => (a.releaseDate || '9999').localeCompare(b.releaseDate || '9999'));
  keep(cacheKey, items, 24 * 60 * 60 * 1000, data);
  return items.filter(m => isReleased(m.releaseDate));
}

/**
 * Titles people know first, in TMDB's order; unknown ones after them; and titles nobody has rated
 * at all only when their name is what was typed. A search used to mix obscure uploads (some with
 * suggestive posters) in between the real results.
 */
export function rankSearchResults(items: MediaItem[], query: string): MediaItem[] {
  const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const q = norm(query);
  // No vote count at all (not reported): left where TMDB put it.
  const votes = (m: MediaItem) => m.voteCount ?? 10;
  const kept = items.filter(m => votes(m) > 0 || norm(m.title) === q);
  return [...kept.filter(m => votes(m) >= 10), ...kept.filter(m => votes(m) < 10)];
}

// 8. Unified discover: any mix of genre(s), language and type in one call.
// `genres` uses TMDB syntax: "35,10749" = both, "35|10749" = either.
export interface DiscoverOptions {
  type: MediaType;
  genres?: string;
  language?: string;
  page?: number;
  sortBy?: string;
  // Drop titles with too few votes so "top rated" isn't dominated by 1-vote 10s.
  minVotes?: number;
  // "I have N minutes": only titles (movies) or episodes (TV) at most this long.
  maxRuntime?: number;
}

export async function discoverMedia(opts: DiscoverOptions): Promise<MediaItem[]> {
  const { type, genres, language, page = 1, sortBy = 'popularity.desc' } = opts;
  // TV has no primary_release_date.
  const sort = type === 'tv' ? sortBy.replace('primary_release_date', 'first_air_date') : sortBy;
  const minVotes = opts.minVotes ?? (sort.startsWith('vote_average') ? 200 : 0);
  const cacheKey = `discover3_${type}_${genres ?? ''}_${language ?? ''}_p${page}_${sort}_${minVotes}_${opts.maxRuntime ?? ''}`;
  const cached = await getCached<MediaItem[]>(cacheKey);
  if (cached) return onlyReleased(cached);

  const params: Record<string, string | number> = { page, sort_by: sort };
  if (genres) params.with_genres = genres;
  if (language) params.with_original_language = language;
  if (minVotes) params['vote_count.gte'] = minVotes;
  if (opts.maxRuntime) { params['with_runtime.lte'] = opts.maxRuntime; params['with_runtime.gte'] = type === 'tv' ? 10 : 40; }
  // Server-side too, so a "Newest" page is not mostly announced titles that get filtered out.
  params[type === 'movie' ? 'primary_release_date.lte' : 'first_air_date.lte'] = todayISO();

  const data = await tmdbFetch<TmdbList>(type === 'movie' ? '/discover/movie' : '/discover/tv', params);
  const items = data.results
    .filter(i => i.poster_path)
    .map(i => mapRawToMedia(i, type));
  keep(cacheKey, items, 60 * 60 * 1000, data);
  return onlyReleased(items);
}

/**
 * Coming soon: popular titles releasing in the next few months (movies; TV first airings), optionally
 * in the given genres. These are announced, not streamable yet - the app shows them with their date.
 */
export async function discoverUpcoming(type: MediaType, genres?: string, page = 1): Promise<MediaItem[]> {
  const from = todayISO(new Date(Date.now() + 24 * 3600 * 1000));
  const to = todayISO(new Date(Date.now() + 120 * 24 * 3600 * 1000));
  const cacheKey = `upcoming1_${type}_${genres ?? ''}_p${page}_${from}`;
  const cached = await getCached<MediaItem[]>(cacheKey);
  if (cached) return cached;
  const dateField = type === 'movie' ? 'primary_release_date' : 'first_air_date';
  const params: Record<string, string | number> = { page, sort_by: 'popularity.desc', [`${dateField}.gte`]: from, [`${dateField}.lte`]: to };
  if (genres) params.with_genres = genres;
  const data = await tmdbFetch<TmdbList>(type === 'movie' ? '/discover/movie' : '/discover/tv', params);
  // A saved copy can be from another day: leave out what has come out since.
  const items = (data.results ?? []).filter(i => i.poster_path).map(i => mapRawToMedia(i, type)).filter(i => i.releaseDate >= from);
  keep(cacheKey, items, 6 * 60 * 60 * 1000, data);
  return items;
}

// 10. Genres & Regional Categories
export const MOVIE_GENRES: Genre[] = [
  { id: 2001, name: 'Telugu Movies' },
  { id: 2002, name: 'Tamil Movies' },
  { id: 2003, name: 'Hindi Movies' },
  { id: 2004, name: 'Malayalam Movies' },
  { id: 2005, name: 'Kannada Movies' },
  { id: 28, name: 'Action' },
  { id: 12, name: 'Adventure' },
  { id: 16, name: 'Animation' },
  { id: 35, name: 'Comedy' },
  { id: 80, name: 'Crime' },
  { id: 99, name: 'Documentary' },
  { id: 18, name: 'Drama' },
  { id: 10751, name: 'Family' },
  { id: 14, name: 'Fantasy' },
  { id: 36, name: 'History' },
  { id: 27, name: 'Horror' },
  { id: 10402, name: 'Music' },
  { id: 9648, name: 'Mystery' },
  { id: 10749, name: 'Romance' },
  { id: 878, name: 'Sci-Fi' },
  { id: 53, name: 'Thriller' },
  { id: 10752, name: 'War' },
  { id: 37, name: 'Western' }
];

export const TV_GENRES: Genre[] = [
  { id: 2001, name: 'Telugu Shows' },
  { id: 2002, name: 'Tamil Shows' },
  { id: 2003, name: 'Hindi Shows' },
  { id: 2004, name: 'Malayalam Shows' },
  { id: 10759, name: 'Action & Adventure' },
  { id: 16, name: 'Animation' },
  { id: 35, name: 'Comedy' },
  { id: 80, name: 'Crime' },
  { id: 99, name: 'Documentary' },
  { id: 18, name: 'Drama' },
  { id: 10751, name: 'Family' },
  { id: 10762, name: 'Kids' },
  { id: 9648, name: 'Mystery' },
  { id: 10763, name: 'News' },
  { id: 10764, name: 'Reality' },
  { id: 10765, name: 'Sci-Fi & Fantasy' },
  { id: 10766, name: 'Soap' },
  { id: 10767, name: 'Talk' },
  { id: 10768, name: 'War & Politics' },
  { id: 37, name: 'Western' }
];
