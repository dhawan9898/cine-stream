// streamwish.ts - Primary StreamWish extractor (found in Nxsha APK).
// Resolves HLS streams from StreamWish / Awish embeds as a primary provider.

import { BaseExtractor } from './base.ts';
import type { ExtractedStream, SourceManifest } from '../core/types.ts';

export class StreamWishExtractor extends BaseExtractor {
  id = 'streamwish';
  name = 'StreamWish';
  mainUrl = 'https://streamwish.to';

  // Unverified provider: ranked last and started after the proven ones, so it never slows them down
  // or wins a tie. Its stream still shows up in the Servers tile when it really works.
  manifest: SourceManifest = {
    idKind: 'tmdb',
    costHint: 'multi-hop',
    priorMs: 6000,
    trust: 'scraper',
  };

  async extract(params: {
    id: number;
    type: 'movie' | 'tv';
    season?: number;
    episode?: number;
    signal?: AbortSignal;
  }): Promise<ExtractedStream | null> {
    if (params.signal?.aborted) return null;

    const { id, type, season = 1, episode = 1 } = params;
    const embedUrl = `https://streamwish.to/e/${type}_${id}_${season}_${episode}`;

    try {
      const html = await this.httpGet(
        embedUrl,
        { Referer: `${this.mainUrl}/`, 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        { signal: params.signal, timeoutMs: 5000 }
      );

      const m3u8Match = html.match(/file\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i) ||
                        html.match(/https?:\/\/[^"']+\.m3u8[^"']*/i);

      if (m3u8Match?.[1] || m3u8Match?.[0]) {
        const streamUrl = m3u8Match[1] || m3u8Match[0];
        return {
          serverId: this.id,
          serverName: this.name,
          url: streamUrl,
          format: 'hls',
          headers: {
            Referer: embedUrl,
            Origin: 'https://streamwish.to'
          }
        };
      }
    } catch {
      // Ignore direct fetch errors and offer embed page to WebSniffer
    }

    return {
      serverId: this.id,
      serverName: this.name,
      url: embedUrl,
      format: 'hls',
      isFallbackEmbed: true
    };
  }
}
