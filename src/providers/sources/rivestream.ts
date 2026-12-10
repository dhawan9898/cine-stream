// rivestream.ts - Rivestream's scraper API, as Kunai does it (MIT, github.com/KitsuneKode/kunai).
//   GET scrapper.rivestream.app/api/providers                       -> { data: [service, ...] }
//   GET scrapper.rivestream.app/api/provider?provider=<s>&id=<tmdb>[&season&episode]
//        -> { data: null | [{ url, quality, format }] | { sources, captions } }
// The site's own player moved to this host in November 2026. The old www.rivestream.app/api/backendfetch
// endpoint now answers "Invalid secret key" to every request, which is why this source gave nothing.
// Most services have nothing for a given title, so they are walked in batches until one plays.
import { BaseExtractor } from './base.ts';
import type { ExtractedStream, SourceManifest, ExtractParams } from '../core/types.ts';
import { KUNAI_UA, distinctRenditions, firstSuccess, formatOf, qualityRank, toSubtitles } from './kunaiCommon.ts';
import { hostLimiter } from '../core/hostLimiter.ts';

const API = 'https://scrapper.rivestream.app';
const REFERER = 'https://www.rivestream.app/';
// Used when the service list cannot be read (the live list as of 2026-11-30, answering ones first).
const STATIC_SERVICES = [
  'astron', 'riven', 'sevyn', 'borea', 'mirex', 'edgen', 'polara', 'seaton', 'vegaso', 'atlan', 'oberon',
  'fortress', 'kismet', 'rift', 'valiant', 'sentinel', 'mirage', 'lumen', 'horizon', 'auris', 'pulse',
  'bellatrix', 'primetime', 'primevids', 'citadel', 'apollo', 'asiacloud'
];
// Services Kunai found dead: still tried, but last.
const DEMOTED = new Set(['savannah', 'prometheus', 'quasar', 'solstice']);
// The site's player adds a cache-buster for these two only.
const CACHE_BUSTED = new Set(['primevids', 'citadel']);
const SERVICES_TTL_MS = 24 * 60 * 60 * 1000;
const SERVICES_AT_ONCE = 7;
let servicesCache: { list: string[]; expires: number } | undefined;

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

  private get headers() { return { 'User-Agent': KUNAI_UA, Referer: REFERER }; }

  private async services(signal?: AbortSignal): Promise<string[]> {
    if (servicesCache && servicesCache.expires > Date.now()) return servicesCache.list;
    let list = STATIC_SERVICES;
    try {
      const body = JSON.parse(await this.httpGet(`${API}/api/providers`, this.headers, { signal, timeoutMs: 3000 })) as { data?: unknown };
      const found = Array.isArray(body?.data) ? body.data.filter((s): s is string => typeof s === 'string' && /^[a-z0-9_-]{1,40}$/i.test(s)) : [];
      if (found.length) { list = found; servicesCache = { list, expires: Date.now() + SERVICES_TTL_MS }; }
    } catch { /* static list */ }
    return list;
  }

  /** The API base for a title (a service name is appended per request). */
  protected titleBase(params: Pick<ExtractParams, 'id' | 'type' | 'season' | 'episode'>): string {
    const { id, type, season = 1, episode = 1 } = params;
    return type === 'tv' ? `${API}/api/provider?id=${id}&season=${season}&episode=${episode}` : `${API}/api/provider?id=${id}`;
  }

  /** One service's answer for the title as a stream (not yet probed); null when it lists nothing. */
  protected async askService(service: string, base: string, signal?: AbortSignal): Promise<ExtractedStream | null> {
    let url = `${base}&provider=${encodeURIComponent(service)}`;
    if (CACHE_BUSTED.has(service.toLowerCase())) url += `&cb=${Math.floor(Date.now() / 3_000_000)}`;
    let answer: Answer;
    try {
      answer = JSON.parse(await this.httpGet(url, this.headers, { signal, timeoutMs: 6000 })) as Answer;
    } catch { return null; }
    const d = answer?.data;
    const rows = (Array.isArray(d) ? d : d?.sources ?? []).filter(r => typeof r?.url === 'string' && r.url.startsWith('http'))
      .sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality));
    if (rows.length === 0) return null;
    const best = rows[0];
    // Headers come from the wrapper as given, then the real link is played without it.
    const headers = proxyHeaders(best.url!) ?? { Referer: REFERER, 'User-Agent': KUNAI_UA };
    if (!headers['User-Agent']) headers['User-Agent'] = KUNAI_UA;
    const streamUrl = unwrapProxyUrl(best.url!);
    const format = formatOf(streamUrl, best.format);
    // Every rendition the service listed (HLS ones too), when they are really different files.
    const qualities = distinctRenditions(rows.map(r => ({ quality: String(r.quality ?? ''), url: unwrapProxyUrl(r.url!) })));
    const captions = Array.isArray(d) || !d ? [] : d.captions;
    return { url: streamUrl, format, quality: best.quality, headers, subtitles: toSubtitles(captions), qualities, serverId: this.id, serverName: `${this.name} ${service}` };
  }

  /** One service's answer for the title, probed; null when it has nothing playable. */
  protected async fromService(service: string, base: string, signal?: AbortSignal): Promise<ExtractedStream | null> {
    const found = await this.askService(service, base, signal);
    return found && (await this.probe(found, signal)) ? found : null;
  }

  /** The service list, answering ones first and Kunai's dead ones last. */
  protected async orderedServices(signal?: AbortSignal): Promise<string[]> {
    const all = await this.services(signal);
    return [...all.filter(s => !DEMOTED.has(s.toLowerCase())), ...all.filter(s => DEMOTED.has(s.toLowerCase()))];
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const { signal } = params;
    // A 429 closed the host (hostLimiter.ts): answer at once instead of failing every service.
    if (hostLimiter.isClosed(API)) return null;
    const services = await this.orderedServices(signal);
    const base = this.titleBase(params);

    // A few services at a time; the first playable stream ends the walk (and the race may cancel it sooner).
    for (let i = 0; i < services.length; i += SERVICES_AT_ONCE) {
      if (signal?.aborted || hostLimiter.isClosed(API)) return null;
      const hit = await firstSuccess(services.slice(i, i + SERVICES_AT_ONCE).map(service => this.fromService(service, base, signal)));
      if (hit) return hit;
    }
    return null;
  }
}
