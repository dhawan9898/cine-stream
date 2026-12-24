// rivestream.ts - Rivestream's scraper API, as Kunai does it (MIT, github.com/KitsuneKode/kunai).
//   GET scrapper.rivestream.app/api/providers                       -> { data: [service, ...] }
//   GET scrapper.rivestream.app/api/provider?provider=<s>&id=<tmdb>[&season&episode]
//        -> { data: null | [{ url, quality, format }] | { sources, captions } }
// The site's own player moved to this host in November 2026. The old www.rivestream.app/api/backendfetch
// endpoint now answers "Invalid secret key" to every request, which is why this source gave nothing.
// Most services have nothing for a given title, so they are walked in batches until one plays.
import { BaseExtractor, NotJsonError } from './base.ts';
import type { ExtractedStream, SourceManifest, ExtractParams } from '../core/types.ts';
import { byQualityDesc, distinctRenditions, formatOf, hedgedWalk, toSubtitles, unlessAborted } from './common.ts';
import { hostLimiter } from '../core/hostLimiter.ts';
import { BROWSER_UA, HttpError, isRateLimited } from '../core/http.ts';
import { PLAYLIST_MEMO_MS, playlistLanguages } from '../core/streamCheck.ts';
import { restingNote, traceNote } from '../core/trace.ts';

const API = 'https://scrapper.rivestream.app';
// Share of titles each service gave a playable stream for (bench/rivestream-profile.ts, 80 titles,
// 2026-12-10). It orders the walk until this device has its own numbers (see rankServices).
export const SERVICE_PRIOR: Record<string, number> = {
  primetime: 0.86, citadel: 0.69, fortress: 0.6, horizon: 0.48, asiacloud: 0.44, astron: 0.3, kismet: 0.15,
  // Mostly placeholder segments (primevids, armis; ridge since 2026-12-10) or playlists that never load (faye, ionis).
  primevids: 0.08, ridge: 0.06, auris: 0.01, faye: 0, armis: 0, ionis: 0
};
// Unknown services (new on the list) are tried after the proven ones, before the dead ones.
const UNKNOWN_PRIOR = 0.05;
// Used when the service list cannot be read.
const STATIC_SERVICES = Object.keys(SERVICE_PRIOR);
// Services Kunai found dead: still tried, but last.
const DEMOTED = new Set(['savannah', 'prometheus', 'quasar', 'solstice']);
// Services asked at once, and how long a batch may wait before the next one starts anyway. The profile
// found a playable stream in the first batch for 96% of titles; waiting for a whole slow batch (6 s API
// timeouts) is what made lookups take 8 s.
const SERVICES_AT_ONCE = 4;
const HEDGE_MS = 1500;
// Waiting for a service with the title's audio language was tried and dropped: in the profile no
// service declared an Indian title's language, and only astron (slow) had several audio tracks, on 4
// titles of 80. Indian audio comes from Movierulz and VidRock instead.
// What this device has seen per service (playable or not), so the order follows services that move.
const seen = new Map<string, { tries: number; hits: number }>();
const PRIOR_WEIGHT = 8;

/**
 * Services best first: the profile's hit rate, blended with what this device has seen (each prior
 * counts as PRIOR_WEIGHT lookups), Kunai's dead ones last. Ties keep the API's order.
 */
export function rankServices(list: string[], stats: ReadonlyMap<string, { tries: number; hits: number }> = seen): string[] {
  const score = (s: string) => {
    const key = s.toLowerCase();
    if (DEMOTED.has(key)) return -1;
    const prior = SERVICE_PRIOR[key] ?? UNKNOWN_PRIOR;
    const st = stats.get(key);
    return st ? (prior * PRIOR_WEIGHT + st.hits) / (PRIOR_WEIGHT + st.tries) : prior;
  };
  return list.map((s, i) => ({ s, i, v: score(s) })).sort((a, b) => b.v - a.v || a.i - b.i).map(x => x.s);
}

function noteService(service: string, ok: boolean) {
  const key = service.toLowerCase();
  const st = seen.get(key) ?? { tries: 0, hits: 0 };
  st.tries++;
  if (ok) st.hits++;
  seen.set(key, st);
}
// The site's player adds a cache-buster for these two only.
const CACHE_BUSTED = new Set(['primevids', 'citadel']);
const SERVICES_TTL_MS = 24 * 60 * 60 * 1000;
let servicesCache: { list: string[]; expires: number } | undefined;
let servicesInFlight: Promise<string[]> | undefined;

interface Raw { url?: string; quality?: string; format?: string }
interface Answer { data?: Raw[] | { sources?: Raw[]; captions?: { url?: string; file?: string; lang?: string; language?: string; label?: string }[] } | null }

// Wrappers seen on Rivestream links: both declare the playback headers in their query; corsflix only
// carries the real link (it resets or hangs itself), so its target is played directly.
const HEADER_WRAPPERS = new Set(['proxy.valhallastream.com', 'cors.corsflix.net']);
const UNWRAP = new Set(['cors.corsflix.net']);

function wrapperParams(url: string, hosts: Set<string>): URLSearchParams | null {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !hosts.has(u.hostname) || u.port || u.username || u.password || u.pathname !== '/m3u8') return null;
    return u.searchParams;
  } catch { return null; }
}

/** Headers a known proxy URL declares for itself (Referer / Origin / User-Agent only, validated). */
export function proxyHeaders(url: string): Record<string, string> | null {
  const raw = wrapperParams(url, HEADER_WRAPPERS)?.get('headers');
  if (!raw || raw.length > 8192) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    const key = k.toLowerCase();
    if (typeof v !== 'string' || !['referer', 'origin', 'user-agent'].includes(key) || v.length > 2048 || [...v].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) continue;
    let value = v.trim();
    if (!value) continue;
    if (key !== 'user-agent') {
      try {
        const t = new URL(value);
        if (t.protocol !== 'https:' || t.username || t.password) continue;
        if (key === 'origin') value = t.origin;
      } catch { continue; }
    }
    out[key === 'user-agent' ? 'User-Agent' : key === 'referer' ? 'Referer' : 'Origin'] = value;
  }
  return Object.keys(out).length ? out : null;
}

/** The real https link inside a corsflix wrapper; any other link is returned as is. */
export function unwrapProxyUrl(url: string): string {
  const raw = wrapperParams(url, UNWRAP)?.get('url');
  if (!raw || raw.length > 4096) return url;
  try {
    const t = new URL(raw);
    return t.protocol === 'https:' && !t.username && !t.password ? t.toString() : url;
  } catch { return url; }
}

export class RivestreamExtractor extends BaseExtractor {
  id = 'rivestream';
  name = 'Rivestream';
  mainUrl = 'https://www.rivestream.app';
  // Some services hand out placeholder-segment lanes, so the first segment is checked too.
  manifest = { idKind: 'tmdb', costHint: 'api', priorMs: 1500, linkTtlMs: 2 * 60 * 1000, deepProbe: true, trust: 'api' } satisfies SourceManifest;

  private get headers() { return { 'User-Agent': BROWSER_UA, Referer: `${this.mainUrl}/` }; }

  private async services(signal?: AbortSignal): Promise<string[]> {
    if (servicesCache && servicesCache.expires > Date.now()) return servicesCache.list;
    if (signal?.aborted) return STATIC_SERVICES;
    servicesInFlight ??= (async () => {
      let list = STATIC_SERVICES;
      try {
        const body = await this.httpGetJson<{ data?: unknown }>(`${API}/api/providers`, this.headers, { timeoutMs: 3000 });
        const found = Array.isArray(body?.data) ? body.data.filter((s): s is string => typeof s === 'string' && /^[a-z0-9_-]{1,40}$/i.test(s)) : [];
        if (found.length) { list = found; servicesCache = { list, expires: Date.now() + SERVICES_TTL_MS }; }
      } catch { /* static list */ }
      return list;
    })().finally(() => { servicesInFlight = undefined; });
    return (await unlessAborted(servicesInFlight, signal)) ?? STATIC_SERVICES;
  }

  /** The API base for a title (a service name is appended per request). */
  protected titleBase(params: Pick<ExtractParams, 'id' | 'type' | 'season' | 'episode'>): string {
    const { id, type, season = 1, episode = 1 } = params;
    return type === 'tv' ? `${API}/api/provider?id=${id}&season=${season}&episode=${episode}` : `${API}/api/provider?id=${id}`;
  }

  private async askServiceDetailed(service: string, base: string, signal?: AbortSignal): Promise<{ stream: ExtractedStream | null; penalize: boolean }> {
    let url = `${base}&provider=${encodeURIComponent(service)}`;
    if (CACHE_BUSTED.has(service.toLowerCase())) url += `&cb=${Math.floor(Date.now() / 3_000_000)}`;
    let answer: Answer;
    try {
      answer = await this.httpGetJson<Answer>(url, this.headers, { signal, timeoutMs: 6000 });
    } catch (e) {
      if (!signal?.aborted) traceNote(this.id, `${service}: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
      const skipPenalty = Boolean(signal?.aborted) || isRateLimited(e) || (!(e instanceof HttpError) && !(e instanceof NotJsonError));
      return { stream: null, penalize: !skipPenalty };
    }
    const d = answer?.data;
    const rows = (Array.isArray(d) ? d : d?.sources ?? []).filter(r => typeof r?.url === 'string' && /^https:\/\//i.test(r.url))
      .sort(byQualityDesc);
    if (rows.length === 0) return { stream: null, penalize: true };
    const best = rows[0];
    // Headers come from the wrapper as given, then the real link is played without it.
    const headers = proxyHeaders(best.url!) ?? { Referer: `${this.mainUrl}/`, 'User-Agent': BROWSER_UA };
    if (!headers['User-Agent']) headers['User-Agent'] = BROWSER_UA;
    const streamUrl = unwrapProxyUrl(best.url!);
    const format = formatOf(streamUrl, best.format);
    // Every rendition the service listed (HLS ones too), when they are really different files.
    const qualities = distinctRenditions(rows.map(r => ({ quality: String(r.quality ?? ''), url: unwrapProxyUrl(r.url!) })));
    const captions = Array.isArray(d) || !d ? [] : d.captions;
    return {
      stream: { url: streamUrl, format, quality: best.quality, headers, subtitles: toSubtitles(captions), qualities, serverId: this.id, serverName: `${this.name} ${service}` },
      penalize: true
    };
  }

  /** One service's answer for the title as a stream (not yet probed); null when it lists nothing. */
  protected async askService(service: string, base: string, signal?: AbortSignal): Promise<ExtractedStream | null> {
    return (await this.askServiceDetailed(service, base, signal)).stream;
  }

  /** One service's answer for the title, probed; null when it has nothing playable. */
  protected async fromService(service: string, base: string, signal?: AbortSignal): Promise<ExtractedStream | null> {
    const detailed = this.askService === RivestreamExtractor.prototype.askService
      ? await this.askServiceDetailed(service, base, signal)
      : { stream: await this.askService(service, base, signal), penalize: true };
    const found = detailed.stream;
    const ok = Boolean(found && (await this.probe(found, signal)));
    // A cancelled lookup or a rate-limit / network error says nothing about the service.
    if (!signal?.aborted && (ok || detailed.penalize)) noteService(service, ok);
    if (!ok || !found) return null;
    if (found.format !== 'mp4') {
      // The probe just read the playlist (memoised): the audio tracks it declares, at no cost.
      try {
        const languages = playlistLanguages(await this.httpGet(found.url, { ...found.headers, Accept: '*/*' }, { signal, timeoutMs: 1000, memoMs: PLAYLIST_MEMO_MS }));
        if (languages.length) found.languages = languages;
      } catch { /* unknown languages */ }
    }
    return found;
  }

  /** The service list, best first (see rankServices). */
  protected async orderedServices(signal?: AbortSignal): Promise<string[]> {
    return rankServices(await this.services(signal));
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const { signal } = params;
    // A 429 closed the host (hostLimiter.ts): answer at once instead of failing every service.
    if (hostLimiter.isClosed(API)) { traceNote(this.id, restingNote('api', hostLimiter.closedForMs(API))); return null; }
    const services = await this.orderedServices(signal);
    const base = this.titleBase(params);
    // Best services first, a few at a time; the first playable stream ends the walk (and the race may
    // cancel it sooner). A slow batch does not hold up the next one for more than HEDGE_MS.
    const hit = await hedgedWalk(services, service => this.fromService(service, base, signal), {
      batch: SERVICES_AT_ONCE, hedgeMs: HEDGE_MS, signal, stop: () => hostLimiter.isClosed(API)
    });
    if (!hit && hostLimiter.isClosed(API)) traceNote(this.id, restingNote('api', hostLimiter.closedForMs(API)));
    return hit;
  }
}
