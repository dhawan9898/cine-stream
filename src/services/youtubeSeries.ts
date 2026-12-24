// youtubeSeries.ts - Episodes of a series on official YouTube channels, looked up with the viewer's own key.
//
// One search finds the show's playlists; reading them costs almost nothing of the day's allowance, so a show
// with hundreds of episodes takes one search instead of one per episode. The answer is kept for some days.
// As with films (youtubeFilms.ts), only an upload from the rights holder counts, and YouTube's own player plays it.
import { readPersistedAsync, writePersisted } from './persistentCache.ts';
import { api, isPaused, minutesOf, OFFICIAL_CHANNELS, pause, pausedReason, playsHere, type VideoItem } from './youtubeFilms.ts';
import { getYouTubeKey } from './youtubeKey.ts';
import { namesFilm, normalizeText, uploadLanguage } from './youtubeMatch.ts';

export interface Show {
  id: number;
  /** Title and original title. */
  titles: string[];
  /** Minutes of a usual episode. */
  runtime?: number;
  language?: string;
}

/** One upload of one episode. `season` only when its title or playlist says which. */
export interface YouTubeEpisode {
  videoId: string;
  season?: number;
  number: number;
  title: string;
  language: string;
  minutes: number;
  channel: string;
}
export interface YouTubeSeries { episodes: YouTubeEpisode[]; problem?: string }

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_MS = 5 * DAY_MS;
const MAX_PLAYLISTS = 6;
/** Pages of 50 uploads, over all playlists of a show. */
const MAX_PAGES = 24;
/** A channel we do not know must have this many episodes: one upload proves little. */
const MIN_EPISODES_UNKNOWN_CHANNEL = 3;

const MAX_MINUTES = 150;

const NOT_AN_EPISODE = /\b(shorts?|promos?|trailers?|teasers?|scenes?|songs?|jukebox|highlights?|recap|previews?|behind the scenes|making of|interview|review|reaction|next on|precap)\b|#shorts/i;
const SERIES_WORDS = /\b(tv|web|daily|full|serial|series|show|sitcom|remastered|version|all|mega|season\s*\d+|s\d{1,2}\s*e\d{1,4}|s\d{1,2}|episodes?|epi?\.?\s*\d+|e\d{1,4})\b/gi;

/** Whether a title gives `name` as the show's name: "Amrutham Serial Remastered | EP 1", but not "Amrutham Dhvitheeyam". */
export const namesShow = (title: string, titles: string[]): boolean => {
  const bare = title.replace(SERIES_WORDS, ' ');
  return titles.some(t => namesFilm(bare, t));
};

/** The one episode a title is about ("EP 12", "Episode 313", "S01 E05"); null for several at once or none. */
export function episodeOf(title: string): { season?: number; number: number } | null {
  const both = /\bs(?:eason)?\s*0*(\d{1,2})\s*[-–|:,.]?\s*e(?:p(?:isode)?)?\.?\s*[-–:#]?\s*0*(\d{1,4})\b/i.exec(title);
  const one = both ? null : /\b(?:episodes?|epi?)(?:\s*(?:no|number))?\s*[-–:.#]*\s*0*(\d{1,4})\b/i.exec(title);
  const found = both ?? one;
  if (!found) return null;
  // "EP 46 & 47", "Episodes 236, 237, 238", "Ep 1-3": several episodes in one upload.
  // "EP 88 - 12va Pette" is one episode whose name starts with a number.
  if (/^(?:\s*(?:&|,|and\b|to\b)\s*(?:ep(?:isode)?s?\.?\s*)?|[-–])\d/i.test(title.slice(found.index + found[0].length))) return null;
  if (both) return { season: Number(both[1]), number: Number(both[2]) };
  const season = /\bseason\s*0*(\d{1,2})\b/i.exec(title)?.[1];
  return { season: season ? Number(season) : undefined, number: Number(one![1]) };
}

interface PlaylistFound { id?: { playlistId?: string }; snippet: { title: string; channelId: string } }
export interface PlaylistUpload { videoId: string; title: string; playlist: number }

/**
 * The episodes among a show's uploads, all from one channel: a listed one if there is one, else the one with
 * the most. `playlistTitles`: by the index in `uploads`.
 */
export function episodesAmong(uploads: PlaylistUpload[], playlistTitles: string[], videos: VideoItem[], show: Show, region: string): YouTubeEpisode[] {
  const byId = new Map(videos.map(v => [v.id, v]));
  const seasons = playlistTitles.map(t => Number(/\bseason\s*0*(\d{1,2})\b/i.exec(t)?.[1]) || undefined);
  // A later season's playlist that starts again at 1 numbers its episodes within the season.
  const restarts = uploads.some(u => (seasons[u.playlist] ?? 1) > 1 && episodeOf(u.title)?.number === 1);
  const byChannel = new Map<string, { listed: boolean; episodes: YouTubeEpisode[] }>();
  const seen = new Set<string>();
  for (const u of uploads) {
    const v = byId.get(u.videoId);
    const at = episodeOf(u.title);
    const known = v && OFFICIAL_CHANNELS[v.snippet.channelId];
    if (!v || !at || !playsHere(v, region) || (!known && v.contentDetails?.licensedContent !== true)) continue;
    const minutes = minutesOf(v.contentDetails?.duration);
    // Clips carry episode numbers too. The catalog's length of a series is often wrong, so it only sets the floor.
    if (minutes < (show.runtime ? Math.min(15, Math.max(3, show.runtime * 0.45)) : 8) || minutes > MAX_MINUTES) continue;
    const season = at.season ?? (restarts ? seasons[u.playlist] : undefined);
    const channel = byChannel.get(v.snippet.channelId) ?? { listed: !!known, episodes: [] };
    byChannel.set(v.snippet.channelId, channel);
    const key = `${v.snippet.channelId}|${season ?? ''}|${at.number}`;
    if (seen.has(key)) continue;
    seen.add(key);
    channel.episodes.push({
      videoId: v.id, season, number: at.number, title: v.snippet.title, minutes,
      language: uploadLanguage(v.snippet.title, known?.language ?? show.language ?? ''), channel: known?.name ?? v.snippet.channelTitle ?? 'Rights holder'
    });
  }
  return [...byChannel.values()]
    .filter(c => c.listed || c.episodes.length >= MIN_EPISODES_UNKNOWN_CHANNEL)
    .sort((a, b) => Number(b.listed) - Number(a.listed) || b.episodes.length - a.episodes.length)[0]?.episodes ?? [];
}

const squeeze = (t: string) => normalizeText(t).replace(/ /g, '');

/**
 * The upload of one episode. By its name when exactly one upload carries it; otherwise by its number, which
 * counts on over the seasons ("Episode 102") unless the upload says which season it is.
 */
export function uploadOf(episodes: YouTubeEpisode[], seasons: Array<{ seasonNumber: number; episodeCount: number }>, at: { season: number; episode: number; name?: string }): YouTubeEpisode | undefined {
  const name = squeeze(at.name ?? '');
  if (name.length >= 8 && !/^episode\d*$/.test(name)) {
    const named = episodes.filter(e => (e.season === undefined || e.season === at.season) && squeeze(e.title).includes(name));
    if (named.length === 1) return named[0];
  }
  const inSeason = episodes.find(e => e.season === at.season && e.number === at.episode);
  if (inSeason || at.season < 1) return inSeason;
  const before = seasons.filter(s => s.seasonNumber > 0 && s.seasonNumber < at.season).reduce((n, s) => n + s.episodeCount, 0);
  return episodes.find(e => e.season === undefined && e.number === before + at.episode);
}

/** `complete`: no playlist was left out because a request failed. */
async function lookUp(show: Show, region: string, key: string): Promise<{ episodes: YouTubeEpisode[]; complete: boolean }> {
  const found = await api<{ items?: PlaylistFound[] }>('search', { part: 'snippet', type: 'playlist', q: `${show.titles[0]} all episodes`, maxResults: '25', regionCode: region }, key);
  const playlists = (found.items ?? [])
    .filter(p => p.id?.playlistId && !NOT_AN_EPISODE.test(p.snippet.title) && namesShow(p.snippet.title, show.titles))
    .sort((a, b) => Number(!!OFFICIAL_CHANNELS[b.snippet.channelId]) - Number(!!OFFICIAL_CHANNELS[a.snippet.channelId]))
    .slice(0, MAX_PLAYLISTS);
  const uploads: PlaylistUpload[] = [];
  let pages = 0;
  let complete = true;
  for (const [playlist, p] of playlists.entries()) {
    let pageToken = '';
    do {
      const page = await api<{ nextPageToken?: string; items?: Array<{ snippet: { title: string; resourceId?: { videoId?: string }; videoOwnerChannelId?: string } }> }>('playlistItems',
        { part: 'snippet', playlistId: p.id!.playlistId!, maxResults: '50', ...(pageToken && { pageToken }) }, key).catch(e => {
          const { stop, status } = e as { stop?: boolean; status?: number };
          if (stop) throw e;
          // A playlist that is gone (404) is an answer; anything else may work next time.
          if (status !== 404) complete = false;
          return null;
        });
      for (const { snippet: s } of page?.items ?? []) {
        const videoId = s.resourceId?.videoId;
        // The show must be named by the upload, or by a playlist of the upload's own channel.
        if (videoId && !NOT_AN_EPISODE.test(s.title) && episodeOf(s.title) && (namesShow(s.title, show.titles) || s.videoOwnerChannelId === p.snippet.channelId)) uploads.push({ videoId, title: s.title, playlist });
      }
      pageToken = page?.nextPageToken ?? '';
    } while (pageToken && ++pages < MAX_PAGES);
    if (pages >= MAX_PAGES) break;
  }
  const ids = [...new Set(uploads.map(u => u.videoId))];
  const batches = Array.from({ length: Math.ceil(ids.length / 50) }, (_, i) => ids.slice(i * 50, (i + 1) * 50));
  const videos = await Promise.all(batches.map(b => api<{ items?: VideoItem[] }>('videos', { part: 'snippet,contentDetails,status', id: b.join(',') }, key)));
  return { episodes: episodesAmong(uploads, playlists.map(p => p.snippet.title), videos.flatMap(v => v.items ?? []), show, region), complete };
}

/** A show's episodes on its rights holder's channel; null without a key. */
export async function findYouTubeSeries(show: Show, region: string): Promise<YouTubeSeries | null> {
  const key = getYouTubeKey();
  if (!key || !show.titles[0]) return null;
  const cacheKey = `youtube_series_v1:${region}:${show.id}`;
  const saved = await readPersistedAsync<YouTubeEpisode[]>(cacheKey).catch(() => null);
  if (Array.isArray(saved)) return { episodes: saved };
  if (isPaused(key)) return { episodes: [], problem: pausedReason() };
  try {
    const { episodes, complete } = await lookUp(show, region, key);
    if (complete) writePersisted(cacheKey, episodes, KEEP_MS);
    return { episodes };
  } catch (e) { return { episodes: [], problem: pause(e) }; }
}
