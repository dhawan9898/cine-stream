// youtubeFilms.ts - Full films on official YouTube channels, looked up with the viewer's own API key.
//
// The key is entered in Settings > Sources and stays on this device: it has its own storage entry, outside the
// preferences that backups and account sync copy. Without one nothing is asked. YouTube allows a key 100
// searches a day; opening a film's page uses one, and the answer is kept, so going back to it is free.
// YouTube's own player plays the film (streamkit/ui/YouTubePlayer.tsx): its streams are never extracted, so
// this is not a stream provider.
import { readPersistedAsync, writePersisted } from './persistentCache.ts';
import { getYouTubeKey, YOUTUBE_KEY_EVENT } from './youtubeKey.ts';
import { looksLikeFullFilm, matchScore, uploadLanguage, type Film, type Upload } from './youtubeMatch.ts';

/**
 * Channels run by a company that owns or licenses its films. Only add such a channel. `language`: when the
 * title does not say. Home's row comes from these, and they are listed first on a title page. A title page
 * also takes an upload from any other channel when YouTube says that the channel's owner is the content
 * partner who claimed it (`licensedContent`), which a copy uploaded by someone else is not.
 */
export const OFFICIAL_CHANNELS: Record<string, { name: string; language: string } | undefined> = {
  'UCyoXW-Dse7fURq30EWl_CUA': { name: 'Goldmines', language: 'hi' },
  'UCBOmfqgTZi7yDp4-3Lr_3lA': { name: 'Shemaroo Movies', language: 'hi' },
  'UCYauDsl-rswjQGpA0_-Z9Pw': { name: 'Ultra Movie Parlour', language: 'hi' },
  'UCF1JIbMUs6uqoZEY1Haw0GQ': { name: 'Shemaroo', language: 'hi' },
  'UC0PKLLmL8pIJLjOI1gBH_pA': { name: 'Shemaroo Comedy', language: 'hi' },
  'UCnUThAM6snz59wDb5nl5Zjg': { name: 'Shemaroo 4K Premium', language: 'hi' },
  'UCOF23vGxkbhN4wl7ROrgXsA': { name: 'Goldmines Bollywood', language: 'hi' },
  'UCu7Hg0f3rxqZ6qs-188ZbjQ': { name: 'Goldmines Dishoom', language: 'hi' },
  'UC9Gc7V2a2y6nScxIVnrN1Tg': { name: 'Goldmines Comedy', language: 'hi' },
  'UCmL1WlDI8UkXDXCXcBQN9CA': { name: 'Ultra Bollywood', language: 'hi' },
  'UC3ar28GS6o1p0m_wabfk2zw': { name: 'Pen Movies', language: 'hi' },
  'UCxtwjNPrymSvS4UD_6HgcxQ': { name: 'NH Studioz', language: 'hi' },
  'UCAB29sl-DN4Gq3GL1Cj_OlQ': { name: 'B4U Movies', language: 'hi' },
  'UCt7_pnSRPKU3bu2GqmgH8gQ': { name: 'Wamindia Movies', language: 'hi' },
  'UCX_uPA_dGf7wXjuMEaSKLJA': { name: 'Aditya Movies', language: 'hi' },
  'UCintIUOJEktQBfhEI9XXpuw': { name: 'Telugu Filmnagar', language: 'te' },
  'UCU0PnZqMDQ0uvwacGzCX3NA': { name: 'Suresh Productions', language: 'te' },
  'UCIeNlITYK46VkR7yIuTL8GQ': { name: 'Volga Video', language: 'te' },
  'UC-ybzIsgchcx7PHqOSxn5OQ': { name: 'Sony LIV Telugu', language: 'te' },
  'UCQmxcMxjYcBM5Pel4qUW2hA': { name: 'Sony LIV Tamil', language: 'ta' },
  'UCHu48NlukyWGqjh3DUKcBmA': { name: 'Sony LIV Malayalam', language: 'ml' },
  'UCOQNJjhXwvAScuELTT_i7cQ': { name: 'Sony LIV', language: 'hi' },
  'UC5LRI8bTY8_CUY9jJWac0fQ': { name: 'Aditya Cinemalu', language: 'te' },
  'UCUKw8_dn_bmxdfdFlv0Xnhw': { name: 'Shemaroo Telugu', language: 'te' },
  'UCiJfiEg1FImWsVuEu0L8X6Q': { name: 'Geetha Arts', language: 'te' },
  'UChtEvBpe2GQkVzzxvMLLUHA': { name: 'AP International', language: 'ta' },
  'UC5TCLWjRRuk8fqDi_yg1qrg': { name: 'Mango Indian Films', language: 'hi' },
  'UCgo7B-9h9MsXXV8B8oQKzgw': { name: 'Saregama Movies', language: 'hi' },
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

/** Their newest films make up Home's row. */
const HOME_CHANNELS = ['Goldmines', 'Shemaroo Movies', 'Ultra Movie Parlour', 'Goldmines Bollywood', 'Pen Movies', 'NH Studioz', 'B4U Movies', 'Aditya Movies', 'Telugu Filmnagar', 'Sony LIV Telugu', 'Aditya Cinemalu', 'SriBalajiMovies', 'AP International', 'FilmRise Movies'];
const HOME_KEEP_MS = 12 * 60 * 60 * 1000;
const HOME_FILMS = 24;

const API = 'https://www.googleapis.com/youtube/v3';
const TIMEOUT_MS = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Well inside the 30 days YouTube's policy allows its data to be kept. */
const KEEP_MS = 14 * DAY_MS;
const KEEP_MISS_MS = 5 * DAY_MS;
/** After "daily limit reached" or a refused key, nothing is asked for this long. */
const PAUSE_MS = 60 * 60 * 1000;

// ---- YouTube Data API -------------------------------------------------------------------------------

/** `stop`: the next request would fail the same way (bad key, limit reached). The message is for the viewer. */
class YouTubeApiError extends Error {
  stop: boolean;
  constructor(message: string, stop: boolean) { super(message); this.stop = stop; }
}

let pausedUntil = 0;
let pausedFor = '';
/** The key that was refused: another one is tried at once. */
let pausedKey = '';

const isPaused = (key: string) => key === pausedKey && Date.now() < pausedUntil;
function pause(e: unknown): string {
  const message = (e as Error).message;
  if (e instanceof YouTubeApiError && e.stop) { pausedUntil = Date.now() + PAUSE_MS; pausedFor = message; pausedKey = getYouTubeKey(); }
  console.warn('[youtubeFilms]', message);
  return message;
}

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
    // It may have been refused a moment ago (the API not turned on yet): Home's row and title pages ask again.
    pausedUntil = 0;
    if (typeof window !== 'undefined') window.dispatchEvent(new Event(YOUTUBE_KEY_EVENT));
    return { ok: true, message: 'The key works.' };
  } catch (e) { return { ok: false, message: (e as Error).message }; }
}

interface SearchItem { id?: { videoId?: string } }
interface VideoItem {
  id: string;
  snippet: { title: string; description?: string; channelId: string; channelTitle?: string; publishedAt?: string; liveBroadcastContent?: string; thumbnails?: { medium?: { url?: string } } };
  contentDetails?: { duration?: string; licensedContent?: boolean; regionRestriction?: { allowed?: string[]; blocked?: string[] } };
  status?: { embeddable?: boolean; privacyStatus?: string };
}

/** "PT2H31M5S" in minutes. */
export function minutesOf(iso = ''): number {
  const m = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  return m ? Math.round(Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) + Number(m[4] ?? 0) / 60) : 0;
}

/** A full film uploaded by its rights holder that may be embedded and plays in `region`; null for anything else. `listed`: on one of the channels above. */
function officialFilm(v: VideoItem, region: string, originalLanguage = ''): { upload: Upload; film: YouTubeFilm; listed: boolean } | null {
  const known = OFFICIAL_CHANNELS[v.snippet.channelId];
  const channel = known ?? (v.contentDetails?.licensedContent === true ? { name: v.snippet.channelTitle ?? 'Rights holder', language: originalLanguage } : undefined);
  const where = v.contentDetails?.regionRestriction;
  if (!channel || !v.status?.embeddable || v.status.privacyStatus !== 'public' || (v.snippet.liveBroadcastContent ?? 'none') !== 'none') return null;
  if ((where?.allowed && !where.allowed.includes(region)) || where?.blocked?.includes(region)) return null;
  const upload: Upload = { videoId: v.id, title: v.snippet.title, description: v.snippet.description ?? '', minutes: minutesOf(v.contentDetails?.duration) };
  if (!looksLikeFullFilm(upload)) return null;
  return { upload, listed: !!known, film: { videoId: v.id, language: uploadLanguage(upload.title, channel.language), minutes: upload.minutes, channel: channel.name } };
}

/** The uploads that are this film, from its rights holder, and play here: its own language first, then the listed channels. At most 2 per language. */
export function filmsAmong(videos: VideoItem[], film: Film, region: string, originalLanguage?: string): YouTubeFilm[] {
  const perLanguage = new Map<string, number>();
  return videos.flatMap(v => {
    const found = officialFilm(v, region, originalLanguage);
    // On a channel we do not know, the name and length are not enough: the cast or the year must fit too.
    return found && matchScore(found.upload, film) >= (found.listed ? 1 : 3) ? [found] : [];
  }).sort(({ film: x, listed: a }, { film: y, listed: b }) =>
    Number(y.language === originalLanguage) - Number(x.language === originalLanguage) || x.language.localeCompare(y.language) || Number(b) - Number(a) || y.minutes - x.minutes
  ).map(f => f.film).filter(f => {
    const count = (perLanguage.get(f.language) ?? 0) + 1;
    perLanguage.set(f.language, count);
    return count <= 2;
  });
}

async function search(film: Film, region: string, originalLanguage: string | undefined, key: string): Promise<YouTubeFilm[]> {
  const found = await api<{ items?: SearchItem[] }>('search', {
    part: 'id', type: 'video', q: `${film.titles[0]} full movie`, maxResults: '50', videoDuration: 'long', videoEmbeddable: 'true', regionCode: region
  }, key);
  const ids = (found.items ?? []).flatMap(i => i.id?.videoId ?? []);
  if (!ids.length) return [];
  const videos = await api<{ items?: VideoItem[] }>('videos', { part: 'snippet,contentDetails,status', id: ids.join(',') }, key);
  return filmsAmong(videos.items ?? [], film, region, originalLanguage);
}

/** `problem`: why YouTube could not be asked, for the viewer. */
export interface YouTubeResult { films: YouTubeFilm[]; problem?: string }

/** Official uploads of a film that play in `region`; null without a key. */
export async function findYouTubeFilms(film: Film, region: string, originalLanguage?: string): Promise<YouTubeResult | null> {
  const key = getYouTubeKey();
  if (!key || !film.titles[0]) return null;
  // v2: looser title rules and more channels; what v1 did not find may be found now.
  const cacheKey = `youtube_films_v2:${region}:${film.id}`;
  const saved = await readPersistedAsync<YouTubeFilm[]>(cacheKey).catch(() => null);
  if (Array.isArray(saved)) return { films: saved };
  if (isPaused(key)) return { films: [], problem: pausedFor };
  try {
    const films = await search(film, region, originalLanguage, key);
    writePersisted(cacheKey, films, films.length ? KEEP_MS : KEEP_MISS_MS);
    return { films };
  } catch (e) { return { films: [], problem: pause(e) }; }
}

// ---- Home's row ---------------------------------------------------------------------------------------

/** A film as its channel lists it: YouTube's own title and picture. */
export interface NewYouTubeFilm extends YouTubeFilm { title: string; image: string }

/**
 * The newest full films of the main official channels that play in `region`, newest first, no channel
 * crowding out the others. Costs about 25 of the key's 10,000 daily units and none of its searches.
 */
export async function newYouTubeFilms(region: string): Promise<NewYouTubeFilm[]> {
  const key = getYouTubeKey();
  if (!key) return [];
  const cacheKey = `youtube_home_v1:${region}`;
  const saved = await readPersistedAsync<NewYouTubeFilm[]>(cacheKey).catch(() => null);
  if (Array.isArray(saved)) return saved;
  if (isPaused(key)) return [];
  try {
    const channels = Object.entries(OFFICIAL_CHANNELS).filter(([, c]) => c && HOME_CHANNELS.includes(c.name)).map(([id]) => id);
    // A channel's uploads are the playlist with the channel's id, UU for UC. One channel failing leaves the others.
    const lists = await Promise.allSettled(channels.map(id => api<{ items?: { contentDetails: { videoId: string } }[] }>(
      'playlistItems', { part: 'contentDetails', playlistId: `UU${id.slice(2)}`, maxResults: '50' }, key)));
    const ids = lists.flatMap(l => (l.status === 'fulfilled' ? (l.value.items ?? []).map(i => i.contentDetails.videoId) : []));
    const refused = lists.find((l): l is PromiseRejectedResult => l.status === 'rejected');
    if (!ids.length) { if (refused) throw refused.reason; return []; }
    const pages = await Promise.all(Array.from({ length: Math.ceil(ids.length / 50) }, (_, i) =>
      api<{ items?: VideoItem[] }>('videos', { part: 'snippet,contentDetails,status', id: ids.slice(i * 50, i * 50 + 50).join(',') }, key)));
    const perChannel = new Map<string, number>();
    const films = pages.flatMap(p => p.items ?? [])
      .sort((a, b) => (b.snippet.publishedAt ?? '').localeCompare(a.snippet.publishedAt ?? ''))
      .flatMap((v): NewYouTubeFilm[] => {
        const found = officialFilm(v, region);
        const image = v.snippet.thumbnails?.medium?.url;
        const count = perChannel.get(v.snippet.channelId) ?? 0;
        if (!found || !image || count >= 4) return [];
        perChannel.set(v.snippet.channelId, count + 1);
        return [{ ...found.film, title: v.snippet.title, image }];
      }).slice(0, HOME_FILMS);
    if (films.length && !refused) writePersisted(cacheKey, films, HOME_KEEP_MS);
    return films;
  } catch (e) { pause(e); return []; }
}
