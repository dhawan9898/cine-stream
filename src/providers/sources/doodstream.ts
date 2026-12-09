// doodstream.ts - Primary DoodStream extractor (found in Nxsha APK).
// Resolves video links from DoodStream / Dood / Dooood embeds as a primary provider.

import { BaseExtractor } from './base.ts';
import type { ExtractedStream, SourceManifest } from '../core/types.ts';

export class DoodStreamExtractor extends BaseExtractor {
  id = 'doodstream';
  name = 'DoodStream';
  mainUrl = 'https://dood.to';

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
    const embedUrl = `https://dood.to/e/${type}_${id}_${season}_${episode}`;

    try {
      const html = await this.httpGet(
        embedUrl,
        { Referer: `${this.mainUrl}/`, 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        { signal: params.signal, timeoutMs: 5000 }
      );

      const passMatch = html.match(/\/pass_md5\/[^\s'"]+/);
      if (passMatch) {
        const passUrl = `https://dood.to${passMatch[0]}`;
        const token = await this.httpGet(passUrl, { Referer: embedUrl }, { signal: params.signal, timeoutMs: 4000 });
        if (token) {
          const streamUrl = `${token.trim()}?token=${passMatch[0].split('/').pop()}&expiry=${Date.now()}`;
          return {
            serverId: this.id,
            serverName: this.name,
            url: streamUrl,
            format: 'mp4',
            headers: { Referer: embedUrl }
          };
        }
      }
    } catch {
      // Fallback to WebSniffer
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
