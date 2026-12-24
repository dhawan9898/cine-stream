// flixeo.ts - Flixeo Direct HLS Stream Extractor (vixsrc.to).
// Static page parsing yields direct HLS playlist address and signed tokens inline (window.masterPlaylist).
import { BaseExtractor } from './base.ts';
import type { ExtractedStream, SourceManifest, ExtractParams } from '../core/types.ts';
import { HttpError } from '../core/http.ts';
import { traceNote } from '../core/trace.ts';
import { titlePath } from './common.ts';

export class FlixeoExtractor extends BaseExtractor {
  id = 'flixeo';
  name = 'Flixeo Server';
  mainUrl = 'https://vixsrc.to';
  manifest = { idKind: 'tmdb', costHint: 'api', priorMs: 3000, strongFor: { kinds: ['tv'] }, trust: 'scraper' } satisfies SourceManifest;

  embedUrl(params: { id: number; type: 'movie' | 'tv'; season?: number; episode?: number }): string | null {
    return `${this.mainUrl.replace(/\/+$/, '')}/${titlePath(params)}`;
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    if (params.signal?.aborted) return null;
    const base = this.mainUrl.replace(/\/+$/, '');
    const page = `${base}/${titlePath(params)}`;
    try {
      const html = await this.httpGet(page, { Referer: 'https://flixeo.tv/', Accept: 'text/html,application/xhtml+xml' }, { signal: params.signal, timeoutMs: 3000 });
      const url = parseMasterPlaylist(html);
      if (url) {
        return { url, format: 'hls', headers: { Referer: `${base}/`, Origin: base, 'User-Agent': this.defaultUserAgent }, serverId: this.id, serverName: this.name };
      }
      // The page loaded but builds its player with script: a browser gets the stream.
      return this.embed(page);
    } catch (e) {
      if (params.signal?.aborted) return null;
      // vixsrc sits behind a Cloudflare browser challenge that a plain request cannot pass (it refused
      // every request from CI and from servers). The app's WebView sniffer is a real browser: on the
      // phone it loads the page, passes the challenge and captures the playlist the player asks for.
      if (e instanceof HttpError && e.edgeChallenge) return this.embed(page);
      traceNote(this.id, (e as Error).message);
    }
    return null;
  }

}

/**
 * The stream address in a vixsrc player page:
 *   window.masterPlaylist = { params: { 'token': 'T', 'expires': 'E', ... }, url: 'https://…/playlist/1?b=1' }
 *   window.canPlayFHD = true
 * becomes https://…/playlist/1?b=1&token=T&expires=E&h=1. Null when the page has no playlist.
 */
export function parseMasterPlaylist(html: string): string | null {
  const at = html.indexOf('masterPlaylist');
  if (at < 0) return null;
  const block = html.slice(at, at + 1500);
  const pick = (key: string) => block.match(new RegExp(`['"]?${key}['"]?\\s*:\\s*['"]([^'"]+)['"]`))?.[1];
  const base = pick('url');
  const token = pick('token');
  const expires = pick('expires');
  if (!base || !token || !expires || !/^https?:\/\//.test(base)) return null;
  const fhd = /canPlayFHD\s*=\s*true/.test(html);
  return `${base}${base.includes('?') ? '&' : '?'}token=${encodeURIComponent(token)}&expires=${encodeURIComponent(expires)}${fhd ? '&h=1' : ''}`;
}
