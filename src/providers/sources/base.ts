// base.ts - What every site source shares: the HTTP helpers, the playability probe and the generic
// page walker (resolveFromPage) for sites whose player pages carry the stream address in their markup.
import type { StreamExtractor, ExtractedStream, ExtractParams, ExtractorSubtitle, SourceManifest, StreamFormat } from '../core/types.ts';
import { BROWSER_UA, HttpError, http, PLAYLIST_MAX_BYTES, type RequestOptions } from '../core/http.ts';
import { PLAYLIST_MEMO_MS } from '../core/streamCheck.ts';
import { discover, pickBest, type FoundStream } from '../core/streamDiscovery.ts';
import { isPreviewClip } from './common.ts';

const PROBE_TIMEOUT_MS = 3500;

function withHeader(headers: Record<string, string> | undefined, name: string, value: string): Record<string, string> {
  const lower = name.toLowerCase();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (k.toLowerCase() !== lower) out[k] = v;
  }
  out[name] = value;
  return out;
}

/**
 * Do these first bytes of an HLS segment look like video the player can read? MPEG-TS (sync bytes every
 * 188 bytes, allowing a little junk first, as the player's own sniffing does), fragmented MP4, ID3-tagged
 * or raw ADTS audio. A placeholder image, an error page or an empty body is not.
 */
export function looksLikeMediaSegment(b: Uint8Array): boolean {
  if (b.length < 8) return false;
  const limit = Math.min(188, b.length - 1);
  for (let i = 0; i <= limit; i++) {
    if (b[i] !== 0x47) continue;
    const second = i + 188 < b.length ? b[i + 188] === 0x47 : true;
    const third = i + 376 < b.length ? b[i + 376] === 0x47 : true;
    if (second && third && (i + 188 < b.length)) return true;
  }
  const box = String.fromCharCode(b[4], b[5], b[6], b[7]);
  if (['ftyp', 'styp', 'moof', 'sidx', 'moov'].includes(box)) return true;
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return true; // ID3
  if (b[0] === 0xff && (b[1] & 0xf0) === 0xf0) return true; // ADTS
  return false;
}

/** A site answered a JSON request with something else: usually an HTML block or maintenance page. */
export class NotJsonError extends Error {
  constructor(host: string, body: string) {
    super(`${host}: answer is not JSON (${body.slice(0, 40).replace(/\s+/g, ' ').trim() || 'empty'})`);
    this.name = 'NotJsonError';
  }
}

export abstract class BaseExtractor implements StreamExtractor {
  abstract id: string;
  abstract name: string;
  abstract mainUrl: string;
  declare manifest?: SourceManifest;

  /** Applies a provider override from the remote config (a new host, mirror list). */
  applyConfig(override: { mainUrl?: string; mirrors?: string[] }): void {
    if (override.mainUrl) {
      const clean = override.mainUrl.replace(/\/+$/, '');
      if (clean) this.mainUrl = clean;
    }
  }

  protected defaultUserAgent = BROWSER_UA;

  // Requests go through the shared client (core/http.ts). They stay methods so a test can stand in
  // for one provider's network without touching the others.
  protected httpGet(url: string, headers: Record<string, string> = {}, options: Omit<RequestOptions, 'headers'> = {}): Promise<string> {
    return http.text(url, { ...options, headers });
  }

  /**
   * GET and parse JSON. A site that answers with something else (a block page, a maintenance page)
   * throws a short error that names the host, instead of a bare SyntaxError from deep in the parser.
   */
  protected async httpGetJson<T>(url: string, headers: Record<string, string> = {}, options: Omit<RequestOptions, 'headers'> = {}): Promise<T> {
    const hasAccept = Object.keys(headers).some(k => k.toLowerCase() === 'accept');
    const reqHeaders = hasAccept ? headers : { Accept: 'application/json', ...headers };
    const body = await this.httpGet(url, reqHeaders, options);
    try {
      return JSON.parse(body) as T;
    } catch {
      let host = '?';
      try { host = new URL(url).hostname; } catch { /* keep '?' */ }
      throw new NotJsonError(host, body);
    }
  }

  protected httpPostJson(url: string, body: unknown, headers: Record<string, string> = {}, options: Omit<RequestOptions, 'headers'> = {}): Promise<string> {
    return http.postJson(url, body, { ...options, headers });
  }

  protected httpGetBytes(url: string, headers: Record<string, string> = {}, options: Omit<RequestOptions, 'headers'> = {}): Promise<Uint8Array> {
    return http.bytes(url, { ...options, headers });
  }

  /**
   * Is this stream really playable? A provider can hand out a link whose CDN is dead (a proxy answering
   * 502, an expired token) or whose playlist is fine but whose segments are not: some lanes answer every
   * segment request with a tiny placeholder image, which plays as skips or not at all. Returning such a
   * link would end the lookup on a stream that cannot play. So the playlist is fetched with the headers
   * the player will send, and for HLS the first real segment is fetched too and must hold video data.
   * Network trouble counts as "not playable": the next lane or provider is tried instead.
   *
   * The segment fetch (two more round trips on the way to Play) only runs when `deep` - by default
   * when the provider's manifest says it hands out placeholder lanes (deepProbe). Otherwise the
   * playlist check is enough: playing a link is its own probe, and the player fails over fast.
   */
  protected async probe(stream: { url: string; format: StreamFormat; headers?: Record<string, string> }, signal?: AbortSignal, deep = this.manifest?.deepProbe ?? false): Promise<boolean> {
    if (signal?.aborted) return false;
    if (isPreviewClip(stream.url)) return false;
    try {
      if (stream.format === 'mp4') {
        await this.httpGet(stream.url, withHeader(stream.headers, 'Range', 'bytes=0-1'), { signal, timeoutMs: PROBE_TIMEOUT_MS });
        return true;
      }
      // Memoised: the registry reads this same playlist next (length, quality, languages).
      const playlistHeaders = withHeader(stream.headers, 'Accept', '*/*');
      const body = await this.httpGet(stream.url, playlistHeaders, { signal, timeoutMs: PROBE_TIMEOUT_MS, memoMs: PLAYLIST_MEMO_MS, maxBytes: PLAYLIST_MAX_BYTES });
      if (stream.format === 'dash') return body.includes('<MPD');
      if (!body.trimStart().startsWith('#EXTM3U')) return false;
      if (!deep) return true;

      // Master playlist: continue into its first rendition's media playlist.
      let mediaUrl = stream.url;
      let media = body;
      const lines = body.split('\n').map(l => l.trim());
      const at = lines.findIndex(l => l.startsWith('#EXT-X-STREAM-INF'));
      if (at >= 0) {
        const variant = lines.slice(at + 1).find(l => l && !l.startsWith('#'));
        if (!variant) return false;
        mediaUrl = new URL(variant, stream.url).toString();
        media = await this.httpGet(mediaUrl, playlistHeaders, { signal, timeoutMs: PROBE_TIMEOUT_MS, memoMs: PLAYLIST_MEMO_MS, maxBytes: PLAYLIST_MAX_BYTES });
        if (!media.trimStart().startsWith('#EXTM3U')) return false;
      }
      const mediaLines = media.split('\n').map(l => l.trim());
      const info = mediaLines.findIndex(l => l.startsWith('#EXTINF'));
      const segment = info >= 0 ? mediaLines.slice(info + 1).find(l => l && !l.startsWith('#')) : undefined;
      if (!segment) return false;
      const encrypted = mediaLines.some(l => /^#EXT-X-KEY:/i.test(l) && /METHOD=(?:AES-128|SAMPLE-AES)\b/i.test(l));
      const bytes = await this.httpGetBytes(new URL(segment, mediaUrl).toString(), withHeader(stream.headers, 'Range', 'bytes=0-2047'), { signal, timeoutMs: PROBE_TIMEOUT_MS });
      return encrypted ? bytes.length > 0 : looksLikeMediaSegment(bytes);
    } catch {
      return false;
    }
  }

  protected async resolveFromPage(
    startUrl: string,
    opts: { referer?: string; maxDepth?: number; maxPages?: number; signal?: AbortSignal; timeoutMs?: number } = {}
  ): Promise<ExtractedStream | null> {
    if (opts.signal?.aborted) return null;
    const maxDepth = opts.maxDepth ?? 2;
    const maxPages = opts.maxPages ?? 4;
    const visited = new Set<string>();
    const subtitles = new Map<string, ExtractorSubtitle>();
    let fallbackOrigin = '';
    try { fallbackOrigin = new URL(this.mainUrl || startUrl).origin; } catch { /* empty */ }
    const startReferer = opts.referer ?? (fallbackOrigin ? `${fallbackOrigin}/` : startUrl);
    let queue: Array<{ url: string; referer: string }> = [{ url: startUrl, referer: startReferer }];
    const found: Array<FoundStream & { pageUrl: string }> = [];

    for (let depth = 0; depth <= maxDepth && queue.length > 0 && visited.size < maxPages; depth++) {
      if (opts.signal?.aborted) break;
      const next: Array<{ url: string; referer: string }> = [];
      const seenNext = new Set<string>();
      const batch = queue.filter(page => !visited.has(page.url)).slice(0, maxPages - visited.size);
      batch.forEach(page => visited.add(page.url));
      let startChallenge = false;
      const bodies = await Promise.all(batch.map(async page => {
        try {
          return { page, body: await this.httpGet(page.url, { Referer: page.referer, Accept: '*/*' }, { signal: opts.signal, timeoutMs: opts.timeoutMs }) };
        } catch (e) {
          if (depth === 0 && page.url === startUrl && e instanceof HttpError && e.edgeChallenge && !opts.signal?.aborted) {
            startChallenge = true;
          }
          return null;
        }
      }));
      if (startChallenge) return this.embed(startUrl);
      for (const item of bodies) {
        if (!item) continue;
        const result = discover(item.body, item.page.url);
        result.streams.forEach(s => { if (!isPreviewClip(s.url)) found.push({ ...s, pageUrl: item.page.url }); });
        result.subtitles.forEach(s => subtitles.set(s.url, s));
        result.pages.forEach(p => {
          if (!visited.has(p) && !seenNext.has(p)) {
            seenNext.add(p);
            next.push({ url: p, referer: item.page.url });
          }
        });
      }
      if (found.length > 0) break;
      queue = next;
    }

    const best = pickBest(found.filter(s => !isPreviewClip(s.url)));
    if (!best) return null;
    const pageObj = found.find(f => f.url === best.url);
    let origin = fallbackOrigin;
    if (pageObj) {
      try { origin = new URL(pageObj.pageUrl).origin; } catch { /* keep fallbackOrigin */ }
    }
    return {
      url: best.url,
      format: best.format,
      quality: best.quality,
      headers: {
        ...(origin ? { Referer: origin + '/', Origin: origin } : {}),
        'User-Agent': this.defaultUserAgent
      },
      subtitles: [...subtitles.values()],
      serverId: this.id,
      serverName: this.name
    };
  }

  /**
   * The provider's player page, handed back for the WebView sniffer when no direct stream was found
   * by plain requests (script-built players, browser challenges). Never played as it is.
   */
  protected embed(url: string, headers?: Record<string, string>): ExtractedStream {
    return { url, format: 'hls', isFallbackEmbed: true, serverId: this.id, serverName: this.name, ...(headers ? { headers } : {}) };
  }

  abstract extract(params: ExtractParams): Promise<ExtractedStream | null>;
}
