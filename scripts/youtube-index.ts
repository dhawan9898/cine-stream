// youtube-index.ts - Builds the list of full films on official YouTube channels (youtube-channels.json).
//
//   YOUTUBE_API_KEY=... TMDB_API_KEY=... npx tsx scripts/youtube-index.ts <out dir>
//
// Reads every upload of each channel through the YouTube Data API (1 quota unit per 50 videos, of 10,000 a
// day; search, which allows 100 calls a day, is not used), keeps the full films that may be embedded, and
// finds each one's TMDB id (src/services/youtubeMatch.ts). Writes to <out dir>:
//   youtube-index.json    what the app downloads
//   youtube-matches.json  which film each upload was found to be, so the next run only looks up new ones
// The out dir should hold the previous run's files. A run that finds far fewer films than the last one fails
// without writing, so a bad day at an API never empties the app's list.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { looksLikeFullFilm, pickFilm, titleCandidates, uploadLanguage, type Film, type Upload } from '../src/services/youtubeMatch.ts';
import type { IndexEntry, YouTubeIndex } from '../src/services/youtubeIndex.ts';

const outDir = process.argv[2];
const youTubeKey = process.env.YOUTUBE_API_KEY;
const tmdbKey = process.env.TMDB_API_KEY;
if (!outDir || !youTubeKey || !tmdbKey) {
  console.error('Usage: YOUTUBE_API_KEY=... TMDB_API_KEY=... npx tsx scripts/youtube-index.ts <out dir>');
  process.exit(2);
}

const MAX_PAGES = 400; // 20,000 uploads, the most YouTube lists for a channel
const TMDB_AT_ONCE = 8;
const RETRY_MISS_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_KEPT_SHARE = 0.6;

interface Channel { id: string; name: string; language: string }
/** f: TMDB id, 0 when no film was found; t: when it was looked up. */
type Matches = Record<string, { f: number; t: number }>;
interface VideoItem {
  id: string;
  snippet: { title: string; description?: string; liveBroadcastContent?: string };
  contentDetails: { duration?: string; regionRestriction?: { allowed?: string[]; blocked?: string[] } };
  status: { embeddable?: boolean; privacyStatus?: string };
}

async function getJson<T>(url: string, headers: Record<string, string> = {}): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) }).catch((e: Error) => e);
    if (res instanceof Response && res.ok) return await res.json() as T;
    const retry = !(res instanceof Response) || res.status === 429 || res.status >= 500;
    if (retry && attempt < 4) { await new Promise(r => setTimeout(r, attempt * 2000)); continue; }
    // The TMDB key is in the address: never print it.
    const where = new URL(url).pathname;
    throw new Error(res instanceof Response ? `${where} answered ${res.status}: ${(await res.text()).slice(0, 300)}` : `${where}: ${res.message}`);
  }
}
const youTube = <T>(path: string, params: Record<string, string>) =>
  getJson<T>(`https://www.googleapis.com/youtube/v3/${path}?${new URLSearchParams(params)}`, { 'X-Goog-Api-Key': youTubeKey });
const tmdb = <T>(path: string, params: Record<string, string> = {}) =>
  getJson<T>(`https://api.themoviedb.org/3/${path}?${new URLSearchParams({ api_key: tmdbKey, ...params })}`);

/** "PT2H31M5S" in minutes. */
function minutesOf(iso = ''): number {
  const m = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  return m ? Math.round(Number(m[1] ?? 0) * 1440 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0) + Number(m[4] ?? 0) / 60) : 0;
}

async function filmsOf(channel: Channel): Promise<Array<{ upload: Upload; entry: IndexEntry }>> {
  const out: Array<{ upload: Upload; entry: IndexEntry }> = [];
  let pageToken = '';
  for (let page = 0; page < MAX_PAGES; page++) {
    // A channel's uploads are the playlist with the channel's id, UU for UC.
    const list = await youTube<{ items?: { contentDetails: { videoId: string } }[]; nextPageToken?: string }>('playlistItems', {
      part: 'contentDetails', playlistId: `UU${channel.id.slice(2)}`, maxResults: '50', ...(pageToken ? { pageToken } : {})
    });
    const ids = (list.items ?? []).map(i => i.contentDetails.videoId);
    if (ids.length) {
      const videos = await youTube<{ items?: VideoItem[] }>('videos', { part: 'snippet,contentDetails,status', id: ids.join(',') });
      for (const v of videos.items ?? []) {
        if (!v.status.embeddable || v.status.privacyStatus !== 'public' || (v.snippet.liveBroadcastContent ?? 'none') !== 'none') continue;
        const upload: Upload = { videoId: v.id, title: v.snippet.title, description: v.snippet.description ?? '', minutes: minutesOf(v.contentDetails.duration) };
        if (!looksLikeFullFilm(upload)) continue;
        const region = v.contentDetails.regionRestriction;
        out.push({ upload, entry: { v: v.id, c: channel.id, l: uploadLanguage(upload.title, channel.language), m: upload.minutes, a: region?.allowed, b: region?.blocked } });
      }
    }
    pageToken = list.nextPageToken ?? '';
    if (!pageToken) break;
  }
  return out;
}

interface TmdbMovie {
  id: number; title: string; original_title: string; release_date?: string; runtime?: number;
  alternative_titles?: { titles?: { title: string }[] };
  credits?: { cast?: { name: string }[]; crew?: { name: string; job: string }[] };
}
const films = new Map<number, Promise<Film>>();
function filmDetails(id: number): Promise<Film> {
  let film = films.get(id);
  if (!film) {
    film = tmdb<TmdbMovie>(`movie/${id}`, { append_to_response: 'credits,alternative_titles' }).then(m => ({
      id: m.id,
      titles: [m.title, m.original_title, ...(m.alternative_titles?.titles ?? []).map(t => t.title)],
      year: m.release_date ? Number(m.release_date.slice(0, 4)) : undefined,
      runtime: m.runtime || undefined,
      people: [...(m.credits?.cast ?? []).slice(0, 12).map(c => c.name), ...(m.credits?.crew ?? []).filter(c => c.job === 'Director').map(c => c.name)]
    }));
    films.set(id, film);
  }
  return film;
}

async function filmOf(upload: Upload): Promise<number> {
  const ids = new Set<number>();
  for (const query of titleCandidates(upload.title)) {
    const found = await tmdb<{ results?: { id: number }[] }>('search/movie', { query, include_adult: 'false' });
    (found.results ?? []).slice(0, 6).forEach(r => ids.add(r.id));
  }
  return pickFilm(upload, await Promise.all([...ids].map(filmDetails)))?.id ?? 0;
}

const readJson = <T>(name: string): T | null => {
  const file = join(outDir, name);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as T : null;
};
const countFilms = (i: YouTubeIndex | null) => (i ? Object.keys(i.movies).length : 0);

const { channels } = JSON.parse(readFileSync(new URL('../youtube-channels.json', import.meta.url), 'utf8')) as { channels: Channel[] };
const known = readJson<Matches>('youtube-matches.json') ?? {};
const matches: Matches = {};
const index: YouTubeIndex = { version: 1, generatedAt: Date.now(), channels: Object.fromEntries(channels.map(c => [c.id, c.name])), movies: {} };
let failures = 0;

for (const channel of channels) {
  let uploads: Awaited<ReturnType<typeof filmsOf>>;
  try {
    uploads = await filmsOf(channel);
  } catch (e) {
    failures++;
    console.error(`::warning::${channel.name}: ${(e as Error).message}`);
    continue;
  }
  const queue = [...uploads];
  await Promise.all(Array.from({ length: TMDB_AT_ONCE }, async () => {
    for (let u = queue.shift(); u; u = queue.shift()) {
      const { videoId } = u.upload;
      const old = known[videoId];
      matches[videoId] = old && (old.f || Date.now() - old.t < RETRY_MISS_MS) ? old : { f: await filmOf(u.upload), t: Date.now() };
    }
  }));
  let matched = 0;
  for (const { upload, entry } of uploads) {
    const film = matches[upload.videoId].f;
    if (!film) continue;
    matched++;
    (index.movies[film] ??= []).push(entry);
  }
  console.log(`${channel.name}: ${uploads.length} full films, ${matched} matched to TMDB`);
}

const before = countFilms(readJson<YouTubeIndex>('youtube-index.json'));
const now = countFilms(index);
console.log(`${now} films in the list (${before} before)`);
if (failures === channels.length || now === 0 || now < before * MIN_KEPT_SHARE) {
  console.error('::error::Too few films found; the previous list stays in use.');
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'youtube-index.json'), JSON.stringify(index));
writeFileSync(join(outDir, 'youtube-matches.json'), JSON.stringify(matches));
