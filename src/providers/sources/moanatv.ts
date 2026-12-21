// moanatv.ts - MoanaTV (4K HDR and multi-audio releases), ported from Kunai (MIT, github.com/KitsuneKode/kunai).
//   1. GET moanatv.live/api/v/l?t=movie|tv&i=<tmdb>&se&ep&ti=<title> -> { servers: { <id>: <token> }, down: [<id>] }
//   2. GET moanatv.live/api/v/<token>                                -> { sources: [{ url | proxyUrl, type, quality }], subtitles }
//   Nothing from the servers: moanatv.live/api/rivestream?id=..       -> { data: { sources, captions } } (its "Citadel" lane)
import { BaseExtractor } from './base.ts';
import type { ExtractedStream, ExtractParams, ExtractorSubtitle, SourceManifest } from '../core/types.ts';
import { firstSuccess, formatOf, qualityRank, toSubtitles } from './kunaiCommon.ts';
import { traceNote } from '../core/trace.ts';

const SITE = 'https://moanatv.live';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const STREAM_HEADERS = { 'User-Agent': UA, Referer: `${SITE}/`, Origin: SITE };
const API_HEADERS = { ...STREAM_HEADERS, Accept: 'application/json' };
const SERVERS_AT_ONCE = 3;

/** The site's servers, best first (4K ones lead). Ids are the keys of the list answer. */
export const MOANATV_SERVERS = [
  { id: 'i7My6U', label: 'Hange 4K' },
  { id: 'SbSj3c', label: 'Pieck 4K' },
  { id: 'KHJIBw', label: 'Kenny' },
  { id: 'tpClz3', label: 'Porco' },
  { id: 'ufebLW', label: 'Historia' },
  { id: 'UMYmXX', label: 'Annie Multi' }
] as const;

interface ServerSource { url?: string; proxyUrl?: string; quality?: string; type?: string }
interface ServerAnswer { sources?: ServerSource[]; subtitles?: { url?: string; file?: string; language?: string; lang?: string; label?: string }[] }
interface CitadelAnswer { data?: { sources?: { url?: string; quality?: string; source?: string; format?: string }[]; captions?: { file?: string; label?: string; language?: string }[] } }

export function moanaAbsolute(raw: string | undefined): string | null {
  const t = raw?.trim();
  if (!t) return null;
  if (t.startsWith('/')) return `${SITE}${t}`;
  return /^https?:\/\//.test(t) ? t : null;
}

/** The Citadel lane wraps links in a proxy that only works from the site: the real link is a parameter. */
export function unwrapValhalla(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.hostname !== 'proxy.valhallastream.com') return raw;
    return u.searchParams.get('url') || u.searchParams.get('url1') || u.searchParams.get('destination') || raw;
  } catch {
    return raw;
  }
}

export class MoanaTvExtractor extends BaseExtractor {
  id = 'moanatv';
  name = 'MoanaTV';
  mainUrl = SITE;
  manifest = { idKind: 'tmdb', costHint: 'api', priorMs: 2500, linkTtlMs: 2 * 60 * 1000, trust: 'api', maxConcurrent: 2 } satisfies SourceManifest;

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const { id, type, season = 1, episode = 1, title = '', signal } = params;
    const q = new URLSearchParams({ t: type, i: String(id), se: String(season), ep: String(episode), ti: title });
    let list: { servers?: Record<string, string>; down?: string[] } | undefined;
    try {
      list = JSON.parse(await this.httpGet(`${SITE}/api/v/l?${q}`, API_HEADERS, { signal, timeoutMs: 5000 }));
    } catch (e) {
      if (signal?.aborted) throw e;
      traceNote(this.id, 'server list failed');
    }
    const down = new Set(list?.down ?? []);
    const servers = MOANATV_SERVERS.filter(s => list?.servers?.[s.id] && !down.has(s.id)).slice(0, SERVERS_AT_ONCE);
    const hit = await firstSuccess(servers.map(s => this.server(s.label, list!.servers![s.id], signal)));
    if (hit) return hit;
    if (signal?.aborted) return null;
    return this.citadel(params);
  }

  private async server(label: string, token: string, signal?: AbortSignal): Promise<ExtractedStream | null> {
    const answer = JSON.parse(await this.httpGet(`${SITE}/api/v/${encodeURIComponent(token)}`, API_HEADERS, { signal, timeoutMs: 5000 })) as ServerAnswer;
    const subtitles = toSubtitles((answer.subtitles ?? []).map(s => ({ url: moanaAbsolute(s.url ?? s.file) ?? undefined, lang: s.lang ?? s.language, label: s.language ?? s.label })));
    for (const src of (answer.sources ?? []).slice(0, 3)) {
      const url = moanaAbsolute(src.url ?? src.proxyUrl);
      if (!url) continue;
      const format = src.type === 'mp4' ? 'mp4' : url.includes('/api/v/p/') ? 'hls' : formatOf(url, src.type);
      const found: ExtractedStream = { url, format, quality: src.quality && src.quality !== 'auto' ? src.quality : undefined, headers: STREAM_HEADERS, subtitles, serverId: this.id, serverName: `${this.name} ${label}` };
      if (await this.probe(found, signal)) return found;
      traceNote(this.id, `${label}: stream did not load`);
    }
    return null;
  }

  private async citadel(params: ExtractParams): Promise<ExtractedStream | null> {
    const { id, type, season = 1, episode = 1, signal } = params;
    const q = new URLSearchParams({ id: String(id) });
    if (type === 'tv') { q.set('season', String(season)); q.set('episode', String(episode)); }
    const answer = JSON.parse(await this.httpGet(`${SITE}/api/rivestream?${q}`, API_HEADERS, { signal, timeoutMs: 6000 })) as CitadelAnswer;
    const subtitles: ExtractorSubtitle[] = [];
    for (const c of answer?.data?.captions ?? []) {
      const url = moanaAbsolute(c.file);
      if (url) subtitles.push({ url: unwrapValhalla(url), lang: c.language || 'und', label: c.label || c.language || 'Subtitle' });
    }
    const rows = (answer?.data?.sources ?? [])
      .map(s => ({ ...s, url: moanaAbsolute(s.url) }))
      .filter((s): s is typeof s & { url: string } => Boolean(s.url))
      .sort((a, b) => qualityRank(b.quality?.split('|')[0]) - qualityRank(a.quality?.split('|')[0]));
    for (const row of rows.slice(0, 3)) {
      const url = unwrapValhalla(row.url);
      const found: ExtractedStream = { url, format: row.format === 'mp4' ? 'mp4' : formatOf(url), quality: row.quality?.split('|')[0]?.trim() || undefined, headers: STREAM_HEADERS, subtitles, serverId: this.id, serverName: `${this.name} ${row.source?.trim() || 'Citadel'}` };
      if (await this.probe(found, signal)) return found;
    }
    traceNote(this.id, rows.length ? 'citadel: streams did not load' : 'no server had the title');
    return null;
  }
}
