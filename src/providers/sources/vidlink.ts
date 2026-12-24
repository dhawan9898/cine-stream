// vidlink.ts - VidLink through its JSON API (the flow Kunai uses): no embed page, no WebView.
//   1. enc-dec.app/api/enc-vidlink?text=<tmdbId>  -> { result: "<encrypted id>" }
//   2. vidlink.pro/api/b/movie/<enc>  or  /tv/<enc>/<season>/<episode>  -> { stream: { playlist, captions, headers... } }
// The encrypted id depends only on the TMDB id, so it is remembered for 30 minutes.
import { Capacitor } from '@capacitor/core';
import { byQualityDesc, formatOf, setBounded, toSubtitles } from './common.ts';
import { BaseExtractor, NotJsonError } from './base.ts';
import type { ExtractedStream, SourceManifest, ExtractParams } from '../core/types.ts';
import { hostLimiter, RateLimitedError } from '../core/hostLimiter.ts';
import { HttpError, isRateLimited } from '../core/http.ts';
import { restingNote, traceNote } from '../core/trace.ts';

const ENC_DEC = 'https://enc-dec.app/api/enc-vidlink';
const ORIGIN = 'https://vidlink.pro';
const ENC_TTL_MS = 30 * 60_000;
const ENC_CACHE_MAX = 256;
const ENC_DEC_DOWN_MS = 30_000;
const encCache = new Map<number, { value: string; expires: number }>();
let encFailures = 0;

const isTimeoutError = (e: unknown): boolean =>
  e instanceof Error && /abort|timeout/i.test(`${e.name} ${e.message}`);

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
    if (hostLimiter.isClosed(this.mainUrl)) {
      traceNote(this.id, restingNote('api', hostLimiter.closedForMs(this.mainUrl)));
      throw new RateLimitedError(new URL(this.mainUrl).hostname, 'closed');
    }
    const { id, type, season = 1, episode = 1, signal } = params;
    let body: string;
    try {
      const enc = await this.encrypt(id, signal);
      if (!enc) return null;
      // The encrypted id takes the TMDB id's place in the usual path.
      const path = type === 'tv' ? `tv/${enc}/${season}/${episode}` : `movie/${enc}`;
      const reqHeaders: Record<string, string> = {
        Referer: `${this.mainUrl}/`,
        Origin: this.mainUrl,
        Accept: '*/*',
        ...(Capacitor.isNativePlatform() ? { 'x-playback-environment': 'webkit' } : {})
      };
      body = await this.httpGet(`${this.mainUrl}/api/b/${path}`, reqHeaders, { signal, timeoutMs: 6000 });
    } catch (e) {
      if (signal?.aborted) return null;
      if (isRateLimited(e)) throw e;
      if (e instanceof HttpError || e instanceof NotJsonError) {
        traceNote(this.id, `api: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
        return null;
      }
      throw e;
    }
    let stream: VidlinkStream | undefined;
    try { stream = JSON.parse(body)?.stream; } catch { /* not JSON: noted below */ }
    if (!stream) { traceNote(this.id, `api: no stream (${body.slice(0, 60).replace(/\s+/g, ' ')})`); return null; }

    const headers: Record<string, string> = {
      Referer: `${this.mainUrl}/`,
      Origin: this.mainUrl,
      ...stream.playlistHeaders,
      ...stream.headers
    };
    const subtitles = toSubtitles(stream.captions);

    if (stream.playlist && /^https:\/\//i.test(stream.playlist)) {
      const found: ExtractedStream = { url: stream.playlist, format: formatOf(stream.playlist, stream.type), headers, subtitles, serverId: this.id, serverName: this.name };
      if (await this.probe(found, signal)) return found;
      traceNote(this.id, `${found.format} stream did not load`);
      return null;
    }
    const files = Object.entries(stream.qualities ?? {}).filter(([, f]) => typeof f?.url === 'string' && /^https:\/\//i.test(f.url));
    if (files.length === 0) { traceNote(this.id, 'api: no playlist or files'); return null; }
    // Object keys that look like numbers come out in ascending order ("360", "480", "720"), so without
    // sorting the lowest quality played. Best first.
    const qualities = files.map(([quality, f]) => ({ quality, url: f!.url! })).sort(byQualityDesc);
    for (const q of qualities.slice(0, 2)) {
      const found: ExtractedStream = {
        url: q.url, quality: q.quality, format: formatOf(q.url, stream.type),
        headers, subtitles, qualities, serverId: this.id, serverName: this.name
      };
      if (await this.probe(found, signal)) return found;
    }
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
      const body = await this.httpGet(`${ENC_DEC}?text=${tmdbId}`, { Accept: 'application/json' }, { signal, timeoutMs: 4000 });
      let parsed = false;
      try { value = JSON.parse(body)?.result; parsed = true; } catch { /* not JSON: noted below */ }
      if (!value) {
        traceNote(this.id, `enc-dec.app: no result (${body.slice(0, 80).replace(/\s+/g, ' ')})`);
        if (!parsed) {
          encFailures++;
          if (encFailures >= 2) hostLimiter.penalize(ENC_DEC, ENC_DEC_DOWN_MS);
        }
        return null;
      }
    } catch (e) {
      if (signal?.aborted) return null;
      if (!isRateLimited(e)) {
        const is4xx = e instanceof HttpError && e.status >= 400 && e.status < 500;
        if (!is4xx) {
          encFailures++;
          if ((e instanceof HttpError && e.status >= 500) || (!isTimeoutError(e) && !(e instanceof HttpError)) || encFailures >= 2) {
            hostLimiter.penalize(ENC_DEC, ENC_DEC_DOWN_MS);
          }
        }
      }
      if (isRateLimited(e)) throw e;
      if (e instanceof HttpError || e instanceof NotJsonError || isTimeoutError(e)) {
        traceNote(this.id, `enc-dec.app: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
        return null;
      }
      throw e;
    }
    encFailures = 0;
    // Bounded: a long session touches many titles (oldest dropped first).
    setBounded(encCache, tmdbId, { value, expires: Date.now() + ENC_TTL_MS }, ENC_CACHE_MAX);
    return value;
  }
}
