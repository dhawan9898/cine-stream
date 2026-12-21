// vidlink.ts - VidLink through its JSON API (the flow Kunai uses): no embed page, no WebView.
//   1. enc-dec.app/api/enc-vidlink?text=<tmdbId>  -> { result: "<encrypted id>" }
//   2. vidlink.pro/api/b/movie/<enc>  or  /tv/<enc>/<season>/<episode>  -> { stream: { playlist, captions, headers... } }
// The encrypted id depends only on the TMDB id, so it is remembered for 30 minutes.
import { qualityRank } from './kunaiCommon.ts';
import { BaseExtractor } from './base.ts';
import type { ExtractedStream, ExtractorSubtitle, SourceManifest, ExtractParams } from '../core/types.ts';
import { hostLimiter } from '../core/hostLimiter.ts';
import { isRateLimited } from '../core/http.ts';
import { restingNote, traceNote } from '../core/trace.ts';

const ENC_DEC = 'https://enc-dec.app/api/enc-vidlink';
const ORIGIN = 'https://vidlink.pro';
const ENC_TTL_MS = 30 * 60_000;
const ENC_CACHE_MAX = 256;
const ENC_DEC_DOWN_MS = 30_000;
const encCache = new Map<number, { value: string; expires: number }>();

interface VidlinkStream {
  type?: 'hls' | 'file' | 'dash';
  playlist?: string;
  qualities?: Record<string, { url?: string } | undefined>;
  captions?: { url?: string; language?: string; type?: string }[];
  headers?: Record<string, string>;
  playlistHeaders?: Record<string, string>;
}

export class VidLinkExtractor extends BaseExtractor {
  id = 'vidlink';
  name = 'VidLink';
  mainUrl = ORIGIN;
  // HEVC in DASH: ranked after the H.264 HLS providers (a device may lack the decoder).
  manifest = { idKind: 'tmdb', costHint: 'api', priorMs: 2200, linkTtlMs: 2 * 60 * 1000, trust: 'api', maxConcurrent: 2 } satisfies SourceManifest;

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    if (params.signal?.aborted) return null;
    const { id, type, season = 1, episode = 1, signal } = params;
    const enc = await this.encrypt(id, signal);
    if (!enc) return null;
    const path = type === 'tv' ? `tv/${enc}/${season}/${episode}` : `movie/${enc}`;
    const body = await this.httpGet(
      `${this.mainUrl}/api/b/${path}`,
      { Referer: `${this.mainUrl}/`, Origin: this.mainUrl, Accept: '*/*', 'x-playback-environment': 'webkit' },
      { signal, timeoutMs: 6000 }
    );
    const stream: VidlinkStream | undefined = JSON.parse(body)?.stream;
    if (!stream) { traceNote(this.id, `api: no stream (${body.slice(0, 60).replace(/\s+/g, ' ')})`); return null; }

    const headers: Record<string, string> = {
      Referer: `${this.mainUrl}/`,
      Origin: this.mainUrl,
      ...stream.playlistHeaders,
      ...stream.headers
    };
    const subtitles: ExtractorSubtitle[] = (stream.captions ?? [])
      .filter(c => c.url)
      .map(c => ({ url: c.url!, lang: c.language || 'und', label: c.language || 'Subtitle' }));

    if (stream.playlist) {
      const isHls = /\.m3u8(?:[?#]|$)/i.test(stream.playlist) || stream.type === 'hls' || stream.type === undefined;
      const found: ExtractedStream = { url: stream.playlist, format: isHls ? 'hls' : stream.type === 'dash' ? 'dash' : 'mp4', headers, subtitles, serverId: this.id, serverName: this.name };
      if (await this.probe(found, signal)) return found;
      traceNote(this.id, `${found.format} stream did not load`);
      return null;
    }
    const files = Object.entries(stream.qualities ?? {}).filter(([, f]) => f?.url);
    if (files.length === 0) { traceNote(this.id, 'api: no playlist or files'); return null; }
    // Object keys that look like numbers come out in ascending order ("360", "480", "720"), so without
    // sorting the lowest quality played. Best first.
    const qualities = files.map(([quality, f]) => ({ quality, url: f!.url! })).sort((x, y) => qualityRank(y.quality) - qualityRank(x.quality));
    const found: ExtractedStream = { url: qualities[0].url, quality: qualities[0].quality, format: 'mp4', headers, subtitles, qualities, serverId: this.id, serverName: this.name };
    if (await this.probe(found, signal)) return found;
    traceNote(this.id, 'mp4 file did not load');
    return null;
  }

  private async encrypt(tmdbId: number, signal?: AbortSignal): Promise<string | null> {
    const hit = encCache.get(tmdbId);
    if (hit && hit.expires > Date.now()) return hit.value;
    // enc-dec.app is a third party VidLink cannot work without: while it is down (or refusing us) its
    // host is closed for a while, and VidLink answers nothing at once instead of timing out on every title.
    if (hostLimiter.isClosed(ENC_DEC)) { traceNote(this.id, restingNote('enc-dec.app', hostLimiter.closedForMs(ENC_DEC))); return null; }
    let value: string | undefined;
    try {
      const body = await this.httpGet(`${ENC_DEC}?text=${tmdbId}`, { Accept: 'application/json' }, { signal, timeoutMs: 8000 });
      value = JSON.parse(body)?.result;
      if (!value) traceNote(this.id, `enc-dec.app: no result (${body.slice(0, 80).replace(/\s+/g, ' ')})`);
    } catch (e) {
      if (!signal?.aborted && !isRateLimited(e)) hostLimiter.penalize(ENC_DEC, ENC_DEC_DOWN_MS);
      throw e;
    }
    if (!value) { hostLimiter.penalize(ENC_DEC, ENC_DEC_DOWN_MS); return null; }
    encCache.delete(tmdbId);
    encCache.set(tmdbId, { value, expires: Date.now() + ENC_TTL_MS });
    // Bounded: a long session touches many titles (oldest dropped first).
    while (encCache.size > ENC_CACHE_MAX) encCache.delete(encCache.keys().next().value as number);
    return value;
  }
}
