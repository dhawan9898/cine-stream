// gdriveplayer.ts - Primary GDrivePlayer extractor (found in Nxsha APK).
// Resolves movies and TV series via DatabaseGDrivePlayer embeds as the top primary provider.

import { BaseExtractor } from './base.ts';
import type { ExtractedStream, SourceManifest } from '../core/types.ts';

export class GDrivePlayerExtractor extends BaseExtractor {
  id = 'gdriveplayer';
  name = 'GDrivePlayer';
  mainUrl = 'https://databasegdriveplayer.co';

  manifest: SourceManifest = {
    idKind: 'tmdb',
    costHint: 'api',
    priorMs: 100,
    trust: 'self-hosted',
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
    const embedUrl = type === 'tv'
      ? `https://series.databasegdriveplayer.co/player.php?tmdb=${id}&s=${season}&e=${episode}`
      : `https://databasegdriveplayer.co/player.php?tmdb=${id}`;

    return {
      serverId: this.id,
      serverName: this.name,
      url: embedUrl,
      format: 'hls',
      isFallbackEmbed: true,
      headers: {
        Referer: `${this.mainUrl}/`
      }
    };
  }
}
