// embedHost.ts - The four file-host providers added from the Nxsha APK (GDrivePlayer, StreamWish,
// DoodStream, FileMoon). They share one shape: build the host's player page for the title, try to read
// a direct stream out of its markup, and otherwise hand the page to the WebView sniffer.
//
// Unverified: they are ranked last and start after the proven providers (priorMs 6000, multi-hop), so
// they never slow those down or win a tie. Their stream still shows in the Servers tile when it works.
// See bench/ for how they compare on the live sites.
import { BaseExtractor } from './base.ts';
import type { ExtractParams, ExtractedStream, SourceManifest } from '../core/types.ts';

const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
const PAGE_TIMEOUT_MS = 5000;
const TOKEN_TIMEOUT_MS = 4000;

type Title = Pick<ExtractParams, 'id' | 'type' | 'season' | 'episode'>;

abstract class EmbedHostExtractor extends BaseExtractor {
  manifest: SourceManifest = { idKind: 'tmdb', costHint: 'multi-hop', priorMs: 6000, trust: 'scraper' };

  /** The host's player page for the title. */
  protected abstract pageUrl(t: Required<Title>): string;

  /** A direct stream read from the page's markup, or null (then the page is sniffed). */
  protected async parse(_html: string, _page: string, _signal?: AbortSignal): Promise<ExtractedStream | null> {
    return null;
  }

  /** Headers the sniffer sends with the page (none by default). */
  protected embedHeaders(): Record<string, string> | undefined {
    return undefined;
  }

  /** False for hosts whose page is script-built: it is not fetched, only sniffed. */
  protected readonly fetchPage: boolean = true;

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    if (params.signal?.aborted) return null;
    const page = this.pageUrl({ id: params.id, type: params.type, season: params.season ?? 1, episode: params.episode ?? 1 });
    if (this.fetchPage) {
      try {
        const html = await this.httpGet(page, { Referer: `${this.mainUrl}/`, 'User-Agent': DESKTOP_UA }, { signal: params.signal, timeoutMs: PAGE_TIMEOUT_MS });
        const stream = await this.parse(html, page, params.signal);
        if (stream) return { ...stream, serverId: this.id, serverName: this.name };
      } catch {
        // The page (or its token) failed: the sniffer gets the page instead.
      }
    }
    return this.embed(page, this.embedHeaders());
  }
}

/** `file: "...m3u8"` in a JW Player setup, the shape StreamWish and FileMoon pages use. */
export function jwPlayerFile(html: string): string | null {
  return html.match(/file\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i)?.[1] ?? null;
}

export class GDrivePlayerExtractor extends EmbedHostExtractor {
  id = 'gdriveplayer';
  name = 'GDrivePlayer';
  mainUrl = 'https://databasegdriveplayer.co';
  protected readonly fetchPage = false;

  protected pageUrl({ id, type, season, episode }: Required<Title>): string {
    return type === 'tv'
      ? `https://series.databasegdriveplayer.co/player.php?tmdb=${id}&s=${season}&e=${episode}`
      : `https://databasegdriveplayer.co/player.php?tmdb=${id}`;
  }

  protected embedHeaders() {
    return { Referer: `${this.mainUrl}/` };
  }
}

export class StreamWishExtractor extends EmbedHostExtractor {
  id = 'streamwish';
  name = 'StreamWish';
  mainUrl = 'https://streamwish.to';

  protected pageUrl({ id, type, season, episode }: Required<Title>): string {
    return `https://streamwish.to/e/${type}_${id}_${season}_${episode}`;
  }

  protected async parse(html: string, page: string): Promise<ExtractedStream | null> {
    const url = jwPlayerFile(html) ?? html.match(/https?:\/\/[^"']+\.m3u8[^"']*/i)?.[0];
    return url ? { url, format: 'hls', headers: { Referer: page, Origin: 'https://streamwish.to' } } : null;
  }
}

export class DoodStreamExtractor extends EmbedHostExtractor {
  id = 'doodstream';
  name = 'DoodStream';
  mainUrl = 'https://dood.to';

  protected pageUrl({ id, type, season, episode }: Required<Title>): string {
    return `https://dood.to/e/${type}_${id}_${season}_${episode}`;
  }

  // Dood pages carry a /pass_md5/ path that answers with the file's base address.
  protected async parse(html: string, page: string, signal?: AbortSignal): Promise<ExtractedStream | null> {
    const pass = html.match(/\/pass_md5\/[^\s'"]+/)?.[0];
    if (!pass) return null;
    const base = await this.httpGet(`https://dood.to${pass}`, { Referer: page }, { signal, timeoutMs: TOKEN_TIMEOUT_MS });
    if (!base) return null;
    return { url: `${base.trim()}?token=${pass.split('/').pop()}&expiry=${Date.now()}`, format: 'mp4', headers: { Referer: page } };
  }
}

export class FileMoonExtractor extends EmbedHostExtractor {
  id = 'filemoon';
  name = 'FileMoon';
  mainUrl = 'https://filemoon.sx';

  protected pageUrl({ id, type, season, episode }: Required<Title>): string {
    return `https://filemoon.sx/e/${type}_${id}_${season}_${episode}`;
  }

  protected async parse(html: string, page: string): Promise<ExtractedStream | null> {
    const url = jwPlayerFile(html);
    return url ? { url, format: 'hls', headers: { Referer: page } } : null;
  }
}
