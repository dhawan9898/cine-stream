// netmirror.ts - NetMirror: mirrors of the Netflix, Prime Video and Hotstar catalogs (OTT web
// releases, never theatre prints; many titles carry Telugu, Tamil, Malayalam, Kannada and Hindi audio
// tracks in one HLS playlist). Flow learned from vega-providers (ISC) and CSX CineStream (GPLv3, read
// only, not copied); this is our own implementation.
//
// It uses the site's TV-app API, which needs no cookie or ad-gate session:
//   0. GET <discovery>/checknewtv.php                     -> { token_hash: base64(<api base>) }
//   1. GET <api>/newtv/search.php?s=<title>   (Ott: nf|pv|hs) -> { searchResult: [{ id, t }] }
//   2. GET <api>/newtv/post.php?id=<id>                    -> { title, year, season: [{ s, id }], episodes }
//   3. GET <api>/newtv/episodes.php?id=<season id>&page=N  -> { episodes: [{ id, ep, s }], nextPageShow }
//   4. GET <api>/newtv/player.php?id=<id or episode id>    -> { status: "ok", video_link, referer }
// A client the site does not trust gets "status: otp", or a teaser video (id 220884) in place of the
// title; both count as "nothing here".
import { BaseExtractor } from './base.ts';
import type { AudioVariant, ExtractedStream, ExtractParams, SourceManifest } from '../core/types.ts';
import { setBounded, unlessAborted } from './common.ts';
import { traceNote } from '../core/trace.ts';
import { LANGUAGE_NAMES, languageName } from '../core/language.ts';

/** The three catalogs, by the site's `Ott` header. */
export type NetMirrorOtt = 'nf' | 'pv' | 'hs';
export const OTT_NAMES: Record<NetMirrorOtt, string> = { nf: 'Netflix', pv: 'Prime Video', hs: 'Hotstar' };

const DEFAULT_API = 'https://tv.imgcdn.kim';
// Pages that name the API's current host. The host moves; these stay.
const DISCOVERY = ['https://mobiledetects.com', 'https://mobiledetect.app', 'https://mobidetect.art', 'https://mobidetect.cc'];
const DISCOVERY_TTL_MS = 6 * 60 * 60_000;
// The TV app's identity: the API answers other clients with a block page.
const APP_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0 /OS.GatuNewTV v1.0',
  'X-Requested-With': 'NetmirrorNewTV v1.0',
  Accept: 'application/json, text/plain, */*'
};
const TEASER_ID = '220884';
const MAX_EPISODE_PAGES = 8;
const REQUEST_TIMEOUT_MS = 4500;
const INDIAN_LANGUAGES = ['te', 'ta', 'ml', 'kn', 'hi', 'bn', 'mr', 'pa', 'gu'];

interface SearchAnswer { searchResult?: { id?: string | number; t?: string }[] }
interface PostAnswer { title?: string; year?: string | number; season?: { s?: string | number; id?: string | number }[]; episodes?: EpisodeRow[]; nextPageShow?: number }
interface EpisodeRow { id?: string | number; ep?: string | number; s?: string | number }
interface PlayerAnswer { status?: string; video_link?: string; referer?: string }

// ---- pure helpers (tested in netmirror.test.ts) ----------------------------------------------

/** The API host named by a discovery answer, or null when it is not a plain https origin. */
export function apiBaseFromToken(tokenHash: string | undefined): string | null {
  if (!tokenHash) return null;
  try {
    const text = atob(tokenHash.trim().replace(/-/g, '+').replace(/_/g, '/')).trim().replace(/\/+$/, '').replace(/\/newtv$/, '');
    const u = new URL(text);
    return u.protocol === 'https:' && !u.username && !u.password ? u.origin : null;
  } catch {
    return null;
  }
}

/** A title reduced to letters and digits, for comparing a search hit with the title asked for. */
export function titleKey(text: string | undefined): string {
  return (text ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]+/g, '');
}

/** A search hit for the title asked for; `language` when the site lists each dub as its own title ("Salaar (Telugu )"). */
export interface Hit { id: string; language?: string }

/** A title without a trailing "(Telugu)" dub marker, and that marker's language. */
export function splitDubMarker(text: string | undefined): { title: string; language?: string } {
  const t = (text ?? '').trim();
  const m = t.match(/^(.*?)\s*\(\s*([A-Za-z]+)\s*\)$/);
  const language = m ? languageName(m[2]) : undefined;
  return language ? { title: m![1], language } : { title: t };
}

/** Search hits whose title is the one asked for (or its original-language title), in the site's order. */
export function matchingHits(answer: SearchAnswer | undefined, titles: (string | undefined)[]): Hit[] {
  const keys = new Set(titles.map(titleKey).filter(Boolean));
  const out: Hit[] = [];
  for (const row of answer?.searchResult ?? []) {
    const id = row.id == null ? '' : String(row.id);
    const { title, language } = splitDubMarker(row.t);
    if (id && keys.has(titleKey(title)) && !out.some(h => h.id === id)) out.push(language ? { id, language } : { id });
  }
  return out;
}

/**
 * Which hit plays and which become the other audio choices. Dub-marked hits of one title are one
 * film; the one in the title's own language plays, else the first. Unmarked hits are separate
 * candidates (remakes, same-named films) and are told apart by the post's year.
 */
export function splitLanguages(hits: Hit[], wanted: string | undefined): { main: Hit; others: Hit[] } | null {
  const dubs = hits.filter(h => h.language);
  if (dubs.length < 2) return hits.length ? { main: hits[0], others: [] } : null;
  const main = dubs.find(h => h.language === wanted) ?? dubs[0];
  return { main, others: dubs.filter(h => h !== main) };
}

/** The number in "Season 2", "S2", "E05", 3. */
export function numberIn(value: string | number | undefined): number | undefined {
  const m = String(value ?? '').match(/\d+/);
  return m ? Number(m[0]) : undefined;
}

/** Does the post fit the title asked for: same kind, and the year (when both are known) within one. */
export function postFits(post: PostAnswer, type: 'movie' | 'tv', year?: number): boolean {
  const isSeries = (post.season?.length ?? 0) > 0;
  if (isSeries !== (type === 'tv')) return false;
  const y = numberIn(post.year);
  return !year || !y || Math.abs(y - year) <= 1;
}

export function seasonIdOf(post: PostAnswer, season: number): string | undefined {
  const row = post.season?.find(s => numberIn(s.s) === season);
  return row?.id == null ? undefined : String(row.id);
}

export function episodeIdOf(rows: EpisodeRow[] | undefined, episode: number): string | undefined {
  const row = rows?.find(r => numberIn(r.ep) === episode);
  return row?.id == null ? undefined : String(row.id);
}

/** The title's playlist from a player answer; null for the verification wall or the teaser stand-in. */
export function playableLink(answer: PlayerAnswer | undefined): { url: string; referer?: string } | null {
  if (answer?.status !== 'ok' || !answer.video_link) return null;
  const url = answer.video_link.startsWith('//') ? `https:${answer.video_link}` : answer.video_link;
  if (!/^https:\/\//.test(url) || url.includes(TEASER_ID)) return null;
  const referer = answer.referer && /^https:\/\//.test(answer.referer) ? answer.referer : undefined;
  return { url, referer };
}

/** Catalog order for a title: Hotstar first for Indian-language titles, Netflix first otherwise. */
export function ottOrder(language: string | undefined): NetMirrorOtt[] {
  return language && INDIAN_LANGUAGES.includes(language) ? ['hs', 'pv', 'nf'] : ['nf', 'pv', 'hs'];
}

function playHeaders(referer: string): Record<string, string> {
  return { Referer: referer, Origin: new URL(referer).origin };
}

// ---- the source -------------------------------------------------------------------------

const POST_CACHE_MAX = 64;

export class NetMirrorSource extends BaseExtractor {
  id = 'netmirror';
  name = 'NetMirror';
  mainUrl = DEFAULT_API;
  manifest = {
    idKind: 'search', costHint: 'multi-hop', priorMs: 3500, trust: 'scraper',
    strongFor: { languages: INDIAN_LANGUAGES }, linkTtlMs: 5 * 60_000, maxConcurrent: 2
  } satisfies SourceManifest;

  private configuredBase = false;
  private discovered: { base: string; until: number } | null = null;
  private discovering: Promise<string> | null = null;
  // Post pages per (catalog, id): a series' episodes are asked one after another.
  private posts = new Map<string, PostAnswer>();

  applyConfig(override: { mainUrl?: string; mirrors?: string[] }): void {
    super.applyConfig(override);
    if (override.mainUrl) this.configuredBase = true;
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    return (await this.extractAll(params))[0] ?? null;
  }

  /** One stream per catalog that has the title, best catalog for the title first. */
  async extractAll(params: ExtractParams): Promise<ExtractedStream[]> {
    if (!params.title) return [];
    const base = await this.apiBase(params.signal);
    const order = ottOrder(params.language);
    const found = await Promise.all(order.map(ott => this.fromCatalog(base, ott, params).catch(e => {
      if (params.signal?.aborted) throw e;
      traceNote(this.id, `${OTT_NAMES[ott]}: ${(e as Error).message}`);
      return null;
    })));
    return found.filter((s): s is ExtractedStream => s !== null);
  }

  private async fromCatalog(base: string, ott: NetMirrorOtt, params: ExtractParams): Promise<ExtractedStream | null> {
    const { type, season = 1, episode = 1, signal } = params;
    const headers = { ...APP_HEADERS, Ott: ott };
    const get = <T>(path: string) => this.httpGetJson<T>(`${base}/newtv/${path}`, headers, { signal, timeoutMs: REQUEST_TIMEOUT_MS });

    const search = await get<SearchAnswer>(`search.php?s=${encodeURIComponent(params.title!)}`);
    const hits = matchingHits(search, [params.title, params.originalTitle]);
    const wanted = params.language ? LANGUAGE_NAMES[params.language] : undefined;
    const split = splitLanguages(hits, wanted);
    if (!split) return null;
    // Dubs of one film share its post: the main one is checked; otherwise each candidate in turn.
    const candidates = split.others.length ? [split.main] : hits.slice(0, 3);

    let postId: string | undefined;
    let post: PostAnswer | undefined;
    for (const { id } of candidates) {
      const key = `${ott}:${id}`;
      const p = this.posts.get(key) ?? await get<PostAnswer>(`post.php?id=${encodeURIComponent(id)}`);
      setBounded(this.posts, key, p, POST_CACHE_MAX);
      if (postFits(p, type, params.year)) { postId = id; post = p; break; }
    }
    if (!postId || !post) { traceNote(this.id, `${OTT_NAMES[ott]}: no hit of the right kind and year`); return null; }
    const mainLanguage = split.others.length ? split.main.language : undefined;

    let playId = postId;
    if (type === 'tv') {
      const seasonId = seasonIdOf(post, season);
      if (!seasonId) return null;
      let episodeId: string | undefined;
      for (let page = 1; page <= MAX_EPISODE_PAGES && !episodeId; page++) {
        const list = await get<PostAnswer>(`episodes.php?id=${encodeURIComponent(seasonId)}&page=${page}`);
        episodeId = episodeIdOf(list.episodes, episode);
        if (!list.nextPageShow) break;
      }
      if (!episodeId) return null;
      playId = episodeId;
    }

    const link = playableLink(await get<PlayerAnswer>(`player.php?id=${encodeURIComponent(playId)}`));
    if (!link) { traceNote(this.id, `${OTT_NAMES[ott]}: player refused (verification or teaser)`); return null; }
    const stream: ExtractedStream = {
      url: link.url, format: 'hls', headers: playHeaders(link.referer ?? `${base}/`), revalidateAfterMs: this.manifest.linkTtlMs,
      serverId: this.id, serverName: `${this.name} ${OTT_NAMES[ott]}`
    };
    if (!(await this.probe(stream, signal))) { traceNote(this.id, `${OTT_NAMES[ott]}: stream did not load`); return null; }
    if (mainLanguage) stream.languages = [mainLanguage];
    if (type === 'movie' && split.others.length) {
      // The other dubs, each its own playlist; one that is refused is left out.
      const audios = await Promise.all(split.others.map(async (hit): Promise<AudioVariant | null> => {
        try {
          const other = playableLink(await get<PlayerAnswer>(`player.php?id=${encodeURIComponent(hit.id)}`));
          return other ? { label: hit.language!, language: hit.language!, url: other.url, headers: playHeaders(other.referer ?? `${base}/`) } : null;
        } catch (e) {
          if (signal?.aborted) throw e;
          return null;
        }
      }));
      const found = audios.filter((a): a is AudioVariant => a !== null);
      if (found.length) stream.audios = found;
    }
    return stream;
  }

  /** The API host: the remote config's when it sets one, else the discovered one, else the default. */
  private async apiBase(signal?: AbortSignal): Promise<string> {
    if (this.configuredBase) return this.mainUrl.replace(/\/+$/, '').replace(/\/newtv$/, '');
    if (this.discovered && this.discovered.until > Date.now()) return this.discovered.base;
    // Shared by every lookup that asks meanwhile, so one caller leaving does not cut it short for the rest.
    this.discovering ??= this.discover().finally(() => { this.discovering = null; });
    return (await unlessAborted(this.discovering, signal)) ?? this.mainUrl;
  }

  private async discover(): Promise<string> {
    for (const site of DISCOVERY) {
      try {
        const answer = await this.httpGetJson<{ token_hash?: string }>(`${site}/checknewtv.php`, APP_HEADERS, { timeoutMs: 3000 });
        const base = apiBaseFromToken(answer.token_hash);
        if (base) {
          this.discovered = { base, until: Date.now() + DISCOVERY_TTL_MS };
          return base;
        }
      } catch {
        // try the next discovery page
      }
    }
    // Not cached: the next lookup tries discovery again.
    return this.mainUrl;
  }
}
