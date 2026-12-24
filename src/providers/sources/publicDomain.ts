// publicDomain.ts - Public domain films, played from the Internet Archive.
//
// The list (TMDB id -> Archive item, file, height) is built and checked by scripts/public-domain-films.ts, so a
// title that is not on it costs no request, and one that is needs no search.
import { BaseExtractor } from './base.ts';
import type { ExtractedStream, ExtractParams, SourceManifest } from '../core/types.ts';

type Films = Record<string, [item: string, file: string, height: number] | undefined>;

export const archiveFileUrl = (item: string, file: string): string =>
  `https://archive.org/download/${encodeURIComponent(item)}/${file.split('/').map(encodeURIComponent).join('/')}`;

export class PublicDomainSource extends BaseExtractor {
  id = 'publicdomain';
  name = 'Internet Archive';
  mainUrl = 'https://archive.org';
  manifest = { idKind: 'tmdb', costHint: 'instant', priorMs: 300, trust: 'api', partialCatalog: true } satisfies SourceManifest;

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    if (params.type !== 'movie' || params.signal?.aborted) return null;
    // Loaded on the first lookup, so it does not weigh on the app's start.
    const films = (await import('./publicDomainFilms.json', { with: { type: 'json' } })).default as unknown as Films;
    const film = films[String(params.id)];
    if (!film) return null;
    const [item, file, height] = film;
    return { url: archiveFileUrl(item, file), format: 'mp4', quality: `${height}p`, height, serverId: this.id, serverName: this.name };
  }
}
