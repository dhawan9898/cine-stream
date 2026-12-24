// movy.ts - Movy (movy.sx's backend api.wecollege.net), ported from Kunai (MIT, github.com/KitsuneKode/kunai).
//   1. GET /seed?mediaId=<tmdb>               -> { seed, ttlMs }
//   2. GET /<lane>/sources?...&enc=2&seed=..  -> ciphertext; decrypts with the seed to { sources: [...], subtitles: [...] }
// Each lane is a different upstream scraper, so lanes are tried a few at a time and the first with a stream wins.
import { BaseExtractor } from './base.ts';
import type { ExtractedStream, SourceManifest, ExtractParams } from '../core/types.ts';
import { byQualityDesc, distinctRenditions, formatOf, hedgedWalk, setBounded, titlePath, toSubtitles } from './common.ts';
import { hostLimiter } from '../core/hostLimiter.ts';
import { BROWSER_UA, HttpError } from '../core/http.ts';
import { decryptMovyPayload, MovyDecryptError } from './movyCrypto.ts';
import { restingNote, traceNote } from '../core/trace.ts';

const API = 'https://api.wecollege.net';
hostLimiter.configure(new URL(API).hostname, { rps: 3, burst: 4 });
const REFERER = 'https://www.movy.sx/';
const ORIGIN = 'https://www.movy.sx';
// The site's own picker order (as in Kunai). atlanta, orlando and tampa were dropped there: dead lanes.
const LANES = ['berlin', 'paris', 'dallas', 'boise', 'miami', 'phoenix', 'delhi', 'munich', 'seattle', 'portland', 'cancun', 'austin'];
const INDIAN_LANGS = new Set(['hi', 'te', 'ta', 'ml', 'kn', 'bn', 'mr', 'pa']);
// One lane at a time, the next after LANE_HEDGE_MS if the current one is slow. Three at once (as
// before) drew a 429 within a few titles, and a 429 closes the whole API for minutes.
const LANES_AT_ONCE = 1;
const LANE_HEDGE_MS = 1500;
const MAX_LANES_TRIED = 9;

interface Row { url?: string; quality?: string; type?: string; server?: string }
interface Payload { sources?: Row[]; subtitles?: { url?: string; file?: string; lang?: string; language?: string; label?: string }[] }

const hostOfUrl = (url: string): string => { try { return new URL(url).hostname; } catch { return '?'; } };

// Seeds per title, bounded: a long session touches many titles.
const SEED_CACHE_MAX = 128;
const seeds = new Map<number, { seed: string; expires: number }>();

/** movy.sx's player page for a title (the site's own links, TMDB ids). */
export function movyWatchPage(type: 'movie' | 'tv', id: number, season = 1, episode = 1): string {
  return `${ORIGIN}/${titlePath({ id, type, season, episode })}?play=true`;
}

export class MovyExtractor extends BaseExtractor {
  id = 'movy';
  name = 'Movy';
  mainUrl = API;
  // Rate limited (a 429 closes its host for a while, see hostLimiter.ts): last of the Kunai APIs.
  manifest = { idKind: 'tmdb', costHint: 'api', priorMs: 2600, linkTtlMs: 2 * 60 * 1000, deepProbe: true, trust: 'api', maxConcurrent: 1 } satisfies SourceManifest;

  private get headers() {
    return { 'User-Agent': BROWSER_UA, Referer: REFERER, Origin: ORIGIN, Accept: '*/*' };
  }

  private async seed(mediaId: number, signal?: AbortSignal, fresh = false): Promise<string> {
    const hit = seeds.get(mediaId);
    if (!fresh && hit && hit.expires > Date.now()) return hit.seed;
    const body = await this.httpGetJson<{ seed?: string; ttlMs?: number }>(`${API}/seed?mediaId=${mediaId}`, this.headers, { signal, timeoutMs: 3000 });
    if (!body?.seed) throw new Error('no seed');
    const ttlMs = body.ttlMs && body.ttlMs > 0 ? body.ttlMs : 30_000;
    const margin = Math.min(5000, ttlMs / 2);
    setBounded(seeds, mediaId, { seed: body.seed, expires: Date.now() + ttlMs - margin }, SEED_CACHE_MAX);
    return body.seed;
  }

  private async lane(lane: string, p: Record<string, string>, mediaId: number, signal?: AbortSignal): Promise<Payload | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const seed = await this.seed(mediaId, signal, attempt > 0);
        const q = new URLSearchParams({ ...p, enc: '2', seed });
        const cipher = await this.httpGet(`${API}/${lane}/sources?${q}`, this.headers, { signal, timeoutMs: 5000 });
        return JSON.parse(decryptMovyPayload(cipher, seed, mediaId)) as Payload;
      } catch (e) {
        if (!signal?.aborted) traceNote(this.id, `${lane}: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
        if (!(e instanceof MovyDecryptError) || attempt === 1 || signal?.aborted) return null;
      }
    }
    return null;
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const { id, type, season = 1, episode = 1, title = '', signal } = params;
    if (hostLimiter.isClosed(API)) { traceNote(this.id, restingNote('api', hostLimiter.closedForMs(API))); return null; }
    const laneParams: Record<string, string> = {
      // The site encodes the title before the query layer encodes it again.
      title: encodeURIComponent(title),
      mediaType: type,
      year: params.year ? String(params.year) : '',
      totalSeasons: '1',
      seasonId: String(season),
      episodeId: String(episode),
      tmdbId: String(id),
      imdbId: ''
    };
    // Every lane needs the title's seed. Asking for it once up front means a refused seed endpoint
    // (firewall, outage) ends the lookup after one request instead of one per lane (nine before).
    try { await this.seed(id, signal); } catch (e) {
      // The seed API sits behind Cloudflare. A browser challenge can be passed by a real browser, so
      // the WebView sniffer then loads movy.sx's own player page and captures what it plays. A plain
      // block page refuses browsers on that network too (movy.sx's own player fails the same way),
      // so a sniff would only cost time: nothing is offered then.
      if (e instanceof HttpError && e.edgeChallenge && !signal?.aborted) {
        return this.embed(movyWatchPage(type, id, season, episode));
      }
      traceNote(this.id, `seed: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
      return null;
    }
    const lang = (params.language ?? '').toLowerCase().split(/[-_]/)[0];
    const orderedLanes = INDIAN_LANGS.has(lang) ? ['delhi', ...LANES.filter(l => l !== 'delhi')] : LANES;
    const hit = await hedgedWalk(orderedLanes.slice(0, MAX_LANES_TRIED), async lane => {
      const payload = await this.lane(lane, laneParams, id, signal);
      const rows = (payload?.sources ?? []).filter(r => typeof r.url === 'string' && /^https:\/\//i.test(r.url));
      if (!payload || rows.length === 0) {
        if (payload) traceNote(this.id, `${lane}: no sources`);
        return null;
      }
      rows.sort(byQualityDesc);
      const best = rows[0];
      const headers = { Referer: REFERER, Origin: ORIGIN, 'User-Agent': BROWSER_UA };
      // Every rendition the lane listed (HLS ones too), when they are really different files.
      const qualities = distinctRenditions(rows.map(r => ({ quality: String(r.quality ?? ''), url: r.url! })));
      const found: ExtractedStream = { url: best.url!, format: formatOf(best.url!, best.type), quality: best.quality, headers, subtitles: toSubtitles(payload.subtitles), qualities, serverId: this.id, serverName: `${this.name} ${lane}` };
      if (await this.probe(found, signal)) return found;
      traceNote(this.id, `${lane}: stream did not load (${hostOfUrl(best.url!)})`);
      return null;
    }, { batch: LANES_AT_ONCE, hedgeMs: LANE_HEDGE_MS, signal, stop: () => hostLimiter.isClosed(API) });
    if (hit) return hit;
    if (hostLimiter.isClosed(API)) traceNote(this.id, restingNote('api', hostLimiter.closedForMs(API)));
    return null;
  }
}
