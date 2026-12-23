// youtubeFilms.ts - Full films on official YouTube channels, looked up with the viewer's own API key.
//
// The key is entered in Settings > Sources and stays on this device: it has its own storage entry, outside the
// preferences that backups and account sync copy. Without one nothing is asked. YouTube allows a key 100
// searches a day; opening a film's page uses one, and the answer is kept, so going back to it is free.
// YouTube's own player plays the film (streamkit/ui/YouTubePlayer.tsx): its streams are never extracted, so
// this is not a stream provider.
import { readPersistedAsync, writePersisted } from './persistentCache.ts';
import { looksLikeFullFilm, matchScore, uploadLanguage, type Film, type Upload } from './youtubeMatch.ts';

/** Channels run by a company that owns or licenses its films. Only add such a channel. `language`: when the title does not say. */
export const OFFICIAL_CHANNELS: Record<string, { name: string; language: string } | undefined> = {
  'UCyoXW-Dse7fURq30EWl_CUA': { name: 'Goldmines', language: 'hi' },
  'UCBOmfqgTZi7yDp4-3Lr_3lA': { name: 'Shemaroo Movies', language: 'hi' },
  'UCYauDsl-rswjQGpA0_-Z9Pw': { name: 'Ultra Movie Parlour', language: 'hi' },
  'UCoy3dQzEdq1y2zMnT4pdj3Q': { name: 'SriBalajiMovies', language: 'te' },
  'UCx90XU2NsIhcc-XR3mlzv8A': { name: 'Rajshri Tamil', language: 'ta' },
  'UC8IHAQMuiJdY6ALuhG7iU8Q': { name: 'FilmRise Movies', language: 'en' },
  'UCGBzBkV-MinlBvHBzZawfLQ': { name: 'Movie Central', language: 'en' }
};

export interface YouTubeFilm {
  videoId: string;
  /** Language spoken (ISO 639), e.g. 'hi' for a Hindi dub. */
  language: string;
  minutes: number;
  channel: string;
}

const API = 'https://www.googleapis.com/youtube/v3';
const TIMEOUT_MS = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Well inside the 30 days YouTube's policy allows its data to be kept. */
const KEEP_MS = 14 * DAY_MS;
const KEEP_MISS_MS = 5 * DAY_MS;
/** After "daily limit reached" or a refused key, nothing is asked for this long. */
const PAUSE_MS = 60 * 60 * 1000;

// ---- the viewer's key -------------------------------------------------------------------------------

const KEY = 'cinestream_youtube_api_key';

export function getYouTubeKey(): string {
  try { return localStorage.getItem(KEY) ?? ''; } catch { return ''; }
}

export function setYouTubeKey(key: string): void {
  const next = key.trim();
  if (next === getYouTubeKey()) return;
  pausedUntil = 0;
  try { if (next) localStorage.setItem(KEY, next); else localStorage.removeItem(KEY); } catch { /* storage unavailable */ }
}

// ---- YouTube Data API -------------------------------------------------------------------------------

/** `stop`: the next request would fail the same way (bad key, limit reached). The message is for the viewer. */
class YouTubeApiError extends Error {
  stop: boolean;
  constructor(message: string, stop: boolean) { super(message); this.stop = stop; }
}

let pausedUntil = 0;

function explain(status: number, body: string): YouTubeApiError {
  if (/API_KEY_INVALID|keyInvalid|API key not valid/i.test(body)) return new YouTubeApiError('YouTube does not know this key. Check that all of it was copied.', true);
  if (/accessNotConfigured|SERVICE_DISABLED/i.test(body)) return new YouTubeApiError('Turn on "YouTube Data API v3" for this key\'s project in Google Cloud.', true);
  if (/quotaExceeded|dailyLimitExceeded|rateLimitExceeded|RATE_LIMIT_EXCEEDED/i.test(body) || status === 429) return new YouTubeApiError("This key's daily limit is used up. It resets tomorrow.", true);
  if (status === 403) return new YouTubeApiError("This key's restrictions do not allow this app. Limit it to YouTube Data API v3 only, with no app or website restriction.", true);
  return new YouTubeApiError(`YouTube answered with an error (${status}). Try again later.`, false);
}

async function api<T>(path: string, params: Record<string, string>, key: string): Promise<T> {
  let res: Response;
  try {
    // The key goes in a header, so it is in no address that could end up in a log.
    res = await fetch(`${API}/${path}?${new URLSearchParams(params)}`, { headers: { 'X-Goog-Api-Key': key }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch { throw new YouTubeApiError("YouTube couldn't be reached. Check your connection.", false); }
  if (!res.ok) throw explain(res.status, await res.text().catch(() => ''));
  return await res.json() as T;
}

/** Settings > Test: asks for one video, which leaves the day's searches alone. */
export async function testYouTubeKey(key = getYouTubeKey()): Promise<{ ok: boolean; message: string }> {
  if (!key.trim()) return { ok: false, message: 'Enter a key first.' };
  try {
    await api('videos', { part: 'id', id: 'aaaaaaaaaaa' }, key.trim());
    return { ok: true, message: 'The key works.' };
  } catch (e) { return { ok: false, message: (e as Error).message }; }
}

interface SearchItem { id?: { videoId?: string }; snippet?: { channelId?: string } }
interface VideoItem {
  id: string;
  snippet: { title: string; description?: string; channelId: string; liveBroadcastContent?: string };
  contentDetails?: { duration?: string; regionRestriction?: { allowed?: string[]; blocked?: string[] } };
  status?: { embeddable?: boolean; privacyStatus?: string };
}

/** "PT2H31M5S" in minutes. */
export function minutesOf(iso = ''): number {
  const m = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  return m ? Math.round(Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) + Number(m[4] ?? 0) / 60) : 0;
}

/** The uploads that are this film, on an official channel, and play here: its own language first, then one language after the other. */
export function filmsAmong(videos: VideoItem[], film: Film, region: string, originalLanguage?: string): YouTubeFilm[] {
  return videos.flatMap((v): YouTubeFilm[] => {
    const channel = OFFICIAL_CHANNELS[v.snippet.channelId];
    const where = v.contentDetails?.regionRestriction;
    if (!channel || !v.status?.embeddable || v.status.privacyStatus !== 'public' || (v.snippet.liveBroadcastContent ?? 'none') !== 'none') return [];
    if ((where?.allowed && !where.allowed.includes(region)) || where?.blocked?.includes(region)) return [];
    const upload: Upload = { videoId: v.id, title: v.snippet.title, description: v.snippet.description ?? '', minutes: minutesOf(v.contentDetails?.duration) };
    if (!looksLikeFullFilm(upload) || matchScore(upload, film) === 0) return [];
    return [{ videoId: v.id, language: uploadLanguage(upload.title, channel.language), minutes: upload.minutes, channel: channel.name }];
  }).sort((x, y) => Number(y.language === originalLanguage) - Number(x.language === originalLanguage) || x.language.localeCompare(y.language) || y.minutes - x.minutes);
}

async function search(film: Film, region: string, originalLanguage: string | undefined, key: string): Promise<YouTubeFilm[]> {
  const found = await api<{ items?: SearchItem[] }>('search', {
    part: 'snippet', type: 'video', q: `${film.titles[0]} full movie`, maxResults: '50', videoDuration: 'long', videoEmbeddable: 'true', regionCode: region
  }, key);
  const ids = (found.items ?? []).filter(i => i.id?.videoId && OFFICIAL_CHANNELS[i.snippet?.channelId ?? '']).map(i => i.id!.videoId!);
  if (!ids.length) return [];
  const videos = await api<{ items?: VideoItem[] }>('videos', { part: 'snippet,contentDetails,status', id: ids.join(',') }, key);
  return filmsAmong(videos.items ?? [], film, region, originalLanguage);
}

/** Official uploads of a film that play in `region`; empty without a key, or when there are none or YouTube cannot be asked. */
export async function findYouTubeFilms(film: Film, region: string, originalLanguage?: string): Promise<YouTubeFilm[]> {
  const key = getYouTubeKey();
  if (!key || !film.titles[0]) return [];
  const cacheKey = `youtube_films_v1:${region}:${film.id}`;
  const saved = await readPersistedAsync<YouTubeFilm[]>(cacheKey).catch(() => null);
  if (Array.isArray(saved)) return saved;
  if (Date.now() < pausedUntil) return [];
  try {
    const films = await search(film, region, originalLanguage, key);
    writePersisted(cacheKey, films, films.length ? KEEP_MS : KEEP_MISS_MS);
    return films;
  } catch (e) {
    if (e instanceof YouTubeApiError && e.stop) pausedUntil = Date.now() + PAUSE_MS;
    console.warn('[youtubeFilms]', (e as Error).message);
    return [];
  }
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
