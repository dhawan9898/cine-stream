// youtubeFilms.ts - Full films on official YouTube channels.
//
// Two ways to find them. A list that comes with the app (youtubeFilmList.json, built by scripts/youtube-films.ts)
// answers at once and needs no key. With the viewer's own API key, YouTube is searched as well.
//
// The key is entered in Settings > Sources and stays on this device: it has its own storage entry, outside the
// preferences that backups and account sync copy. Without one nothing is asked. YouTube allows a key 100
// searches a day; opening a film's page uses one, and the answer is kept, so going back to it is free.
// YouTube's own player plays the film (streamkit/ui/YouTubePlayer.tsx): its streams are never extracted, so
// this is not a stream provider.
import { readPersistedAsync, writePersisted } from './persistentCache.ts';
import { getYouTubeKey } from './youtubeKey.ts';
import { looksLikeFullFilm, matchScore, uploadLanguage, type Film, type Upload } from './youtubeMatch.ts';

/**
 * Channels run by a company that owns or licenses its films. Only add such a channel. `language`: when the
 * title does not say. They are listed first on a title page, which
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
  'UCA5CrdjAOCpGrQLUYbsZR5w': { name: 'Amrutham Serial', language: 'te' },
  'UC5LRI8bTY8_CUY9jJWac0fQ': { name: 'Aditya Cinemalu', language: 'te' },
  'UCUKw8_dn_bmxdfdFlv0Xnhw': { name: 'Shemaroo Telugu', language: 'te' },
  'UCiJfiEg1FImWsVuEu0L8X6Q': { name: 'Geetha Arts', language: 'te' },
  'UChtEvBpe2GQkVzzxvMLLUHA': { name: 'AP International', language: 'ta' },
  'UC5TCLWjRRuk8fqDi_yg1qrg': { name: 'Mango Indian Films', language: 'hi' },
  'UCgo7B-9h9MsXXV8B8oQKzgw': { name: 'Saregama Movies', language: 'hi' },
  'UCoy3dQzEdq1y2zMnT4pdj3Q': { name: 'SriBalajiMovies', language: 'te' },
  'UCx90XU2NsIhcc-XR3mlzv8A': { name: 'Rajshri Tamil', language: 'ta' },
  'UC8IHAQMuiJdY6ALuhG7iU8Q': { name: 'FilmRise Movies', language: 'en' },
  'UCGBzBkV-MinlBvHBzZawfLQ': { name: 'Movie Central', language: 'en' },
  // Film studios and archives whose own channel Wikidata names (2026-12-23).
  'UCEK3tT7DcfWGWJpNEDBdWog': { name: 'Mosfilm', language: 'ru' },
  'UCC2mTjSz2Hohl3zDBTCqF1Q': { name: 'Mosfilm for Children', language: 'ru' },
  'UCO4955GoiqlIB0yyybBx6KQ': { name: 'Gorky Film Studio', language: 'ru' },
  'UCak7m0ywMcCDUYDgqdNA7zA': { name: 'Sverdlovsk Film Studio', language: 'ru' },
  'UC7FDlGcSUqeSZHh1LRMM1OQ': { name: 'Gosteleradiofond', language: 'ru' },
  'UCiVZttFkdEwMi3QXpRqFTzQ': { name: 'Gosteleradiofond', language: 'ru' },
  'UCGrvFudvfwDZD88BEzxh3Uw': { name: 'Gosteleradiofond', language: 'ru' },
  'UCI0vmWwhBJL43NDhGyLiT4Q': { name: 'Gosfilmofond', language: 'ru' },
  'UCHS2LM1n3f5cyL-ebgkqyLw': { name: 'Soyuzmultfilm', language: 'ru' },
  'UCqkV9XN8eN32zED6oQ4rOSQ': { name: 'STV Film Company', language: 'ru' },
  'UCB4BRxXp2TsMCe8kU29h3Qw': { name: 'Star Media', language: 'ru' },
  'UCoSZkP0mVJd1S5GUGALzdnA': { name: 'Central Partnership', language: 'ru' },
  'UCK3AJaBVixx5BvCPLI2Ho9g': { name: 'Russian World Studios', language: 'ru' },
  'UC4NbKSNLUi9C1h-eA3xwRCw': { name: 'Belarusfilm', language: 'ru' },
  'UCxh_TkSralaVxmsLNYCXeoQ': { name: 'Odesa Film Studio', language: 'ru' },
  'UCa4grme_V_sz4c2P5B-hAIw': { name: 'Film.UA', language: 'uk' },
  'UC3JWIAd7Yuanzzfv0WSB84Q': { name: 'Kazakhfilm', language: 'kk' },
  'UCRHoFkwx_6WG4hGU6_aPysQ': { name: 'Kyrgyzfilm', language: 'ky' },
  'UCqtTk35tEY4EyJGq7bOUGEQ': { name: 'Azerbaijanfilm', language: 'az' },
  'UCZWkcTIGDg5gHyafm2M4Pig': { name: 'Uzbekfilm', language: 'uz' },
  'UCUX_iQoFXw2nYzIuuYdeWhg': { name: 'Erler Film', language: 'tr' },
  'UCUALYmnkEmx8vlxIbpr2gmw': { name: 'Arzu Film', language: 'tr' },
  'UChpw5ERAQlYT7-BV2F9iqTQ': { name: 'Murat Film', language: 'tr' },
  'UCgcwys292hCdcN6uyH-UkoA': { name: 'Erman Film', language: 'tr' },
  'UCgF8mYTQP6kYDkK89fQulvA': { name: 'Melek Film', language: 'tr' },
  'UCtbc8Bi35mw-CskmPL9u6JA': { name: 'Uzman Film', language: 'tr' },
  'UCcpY8WNM1xHPb8t2rjjZmwg': { name: 'Avşar Film', language: 'tr' },
  'UCSzPuEDRxG-pRCoM3xA0Xig': { name: 'Topkapı Film', language: 'tr' },
  'UCq2sXHHjY9AYkxN93SWtzMQ': { name: 'Lav Film', language: 'tr' },
  'UCTGhA386sDm1QoGBUHGyGyA': { name: 'Şeref Film', language: 'tr' },
  'UC0Zt2kC0a6IODs2NL9NUqIw': { name: 'Burç Film', language: 'tr' },
  'UCGkHFrwE8KEuOHPVsIOskAg': { name: 'Netzkino', language: 'de' },
  'UCpQPK7GybEu20M45BQwPG7w': { name: 'Cinepub', language: 'ro' },
  'UCK5nqdvIHtjGEsCSR_eN4fQ': { name: 'Istituto Luce', language: 'it' },
  'UCeihXBww7ckKsKDF3JX13gA': { name: 'National Film Board of Canada', language: 'en' },
  'UC9dGqMAPJRpA7M0oSdgtQgg': { name: 'British Film Institute', language: 'en' },
  'UCy6sWF4taso5GtrfDGhwpBA': { name: 'Eye Filmmuseum', language: 'nl' },
  'UCKwx-Ugwnha7SvfyiHBV9iQ': { name: 'UCLA Film & Television Archive', language: 'en' },
  'UCz75RVbH8q2jdBJ4SnwuZZQ': { name: 'Blender Studio', language: 'en' },
  'UCpHaAKu74UHvcYCi2g_PvBQ': { name: 'Shout! Studios', language: 'en' },
  'UCTi-irCm6xVzft7gh9ltRNQ': { name: 'Rapi Films', language: 'id' }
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

// ---- YouTube Data API -------------------------------------------------------------------------------

/** `stop`: the next request would fail the same way (bad key, limit reached). The message is for the viewer. */
class YouTubeApiError extends Error {
  stop: boolean;
  status?: number;
  constructor(message: string, stop: boolean, status?: number) { super(message); this.stop = stop; this.status = status; }
}

let pausedUntil = 0;
let pausedFor = '';
export const pausedReason = (): string => pausedFor;
/** The key that was refused: another one is tried at once. */
let pausedKey = '';

export const isPaused = (key: string) => key === pausedKey && Date.now() < pausedUntil;
export function pause(e: unknown): string {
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
  return new YouTubeApiError(`YouTube answered with an error (${status}). Try again later.`, false, status);
}

export async function api<T>(path: string, params: Record<string, string>, key: string): Promise<T> {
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
    // It may have been refused a moment ago (the API not turned on yet): title pages ask again.
    pausedUntil = 0;
    return { ok: true, message: 'The key works.' };
  } catch (e) { return { ok: false, message: (e as Error).message }; }
}

interface SearchItem { id?: { videoId?: string } }
export interface VideoItem {
  id: string;
  snippet: { title: string; description?: string; channelId: string; channelTitle?: string; liveBroadcastContent?: string };
  contentDetails?: { duration?: string; licensedContent?: boolean; regionRestriction?: { allowed?: string[]; blocked?: string[] } };
  status?: { embeddable?: boolean; privacyStatus?: string };
}

/** "PT2H31M5S" in minutes. */
export function minutesOf(iso = ''): number {
  const m = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  return m ? Math.round(Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) + Number(m[4] ?? 0) / 60) : 0;
}

/** Public, may be embedded, and not blocked in `region`. */
export function playsHere(v: VideoItem, region: string): boolean {
  const where = v.contentDetails?.regionRestriction;
  return !!v.status?.embeddable && v.status.privacyStatus === 'public' && (v.snippet.liveBroadcastContent ?? 'none') === 'none'
    && (!where?.allowed || where.allowed.includes(region)) && !where?.blocked?.includes(region);
}

/** A full film uploaded by its rights holder that may be embedded and plays in `region`; null for anything else. `listed`: on one of the channels above. */
function officialFilm(v: VideoItem, region: string, originalLanguage = ''): { upload: Upload; film: YouTubeFilm; listed: boolean } | null {
  const known = OFFICIAL_CHANNELS[v.snippet.channelId];
  const channel = known ?? (v.contentDetails?.licensedContent === true ? { name: v.snippet.channelTitle ?? 'Rights holder', language: originalLanguage } : undefined);
  if (!channel || !playsHere(v, region)) return null;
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

type FilmList = Record<string, Array<[video: string, language: string, minutes: number, channel: string]> | undefined>;

/** The film's uploads on the list that comes with the app, in its own language first. Needs no key and no request. */
export async function listedYouTubeFilms(id: number, originalLanguage?: string): Promise<YouTubeFilm[]> {
  const list = (await import('./youtubeFilmList.json', { with: { type: 'json' } })).default as unknown as FilmList;
  return (list[String(id)] ?? []).map(([videoId, language, minutes, channel]) => ({ videoId, language, minutes, channel }))
    .sort((a, b) => Number(b.language === originalLanguage) - Number(a.language === originalLanguage));
}

/** What the search found, then the listed uploads it does not have. */
export function withListed(result: YouTubeResult | null, listed: YouTubeFilm[]): YouTubeResult | null {
  if (!listed.length) return result;
  const found = result?.films ?? [];
  return { films: [...found, ...listed.filter(l => !found.some(f => f.videoId === l.videoId))] };
}

/** Official uploads of a film that play in `region`, from a search; null without a key. */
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
