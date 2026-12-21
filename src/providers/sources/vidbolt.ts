// vidbolt.ts - VidBolt through its JSON API, ported from Kunai (MIT, github.com/KitsuneKode/kunai).
//   1. GET vidbolt.pro/embed/movie/<tmdb> | tv/<tmdb>/<s>/<e>   -> the page sets window.__vbTok (optional)
//   2. GET vidbolt.pro/api/resolve?type=..&id=..[&season&episode][&exclude=a,b]  (x-vb-token)
//      -> { stream: { server, sources: [{ url, kind, quality, language }], subtitles } }
// Each answer names one server; asking again with it excluded gives the next one.
import { BaseExtractor } from './base.ts';
import type { ExtractedStream, ExtractParams, SourceManifest } from '../core/types.ts';
import { KUNAI_UA, formatOf, qualityRank, toSubtitles } from './kunaiCommon.ts';
import { traceNote } from '../core/trace.ts';

const ORIGIN = 'https://vidbolt.pro';
const MAX_SERVER_STEPS = 6;

interface VidboltSource { url?: string; kind?: string; quality?: string; language?: string }
interface VidboltAnswer {
  stream?: {
    server?: string;
    sources?: VidboltSource[];
    subtitles?: { url?: string; label?: string; lang?: string }[];
  } | null;
}

/** VidBolt's own player page for a title (also where its API token comes from). */
export function vidboltWatchPage(type: 'movie' | 'tv', id: number, season = 1, episode = 1): string {
  return type === 'tv' ? `${ORIGIN}/embed/tv/${id}/${season}/${episode}` : `${ORIGIN}/embed/movie/${id}`;
}

export class VidBoltExtractor extends BaseExtractor {
  id = 'vidbolt';
  name = 'VidBolt';
  mainUrl = ORIGIN;
  manifest = { idKind: 'tmdb', costHint: 'api', priorMs: 2500, linkTtlMs: 2 * 60 * 1000, trust: 'api', maxConcurrent: 2 } satisfies SourceManifest;

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const { id, type, season = 1, episode = 1, signal } = params;
    const page = vidboltWatchPage(type, id, season, episode);
    const token = await this.token(page, signal);
    const excluded: string[] = [];
    const headers = { Accept: '*/*', Origin: ORIGIN, Referer: `${ORIGIN}/`, 'User-Agent': KUNAI_UA };

    for (let step = 0; step < MAX_SERVER_STEPS; step++) {
      if (signal?.aborted) return null;
      const q = new URLSearchParams({ type, id: String(id) });
      if (type === 'tv') { q.set('season', String(season)); q.set('episode', String(episode)); }
      if (excluded.length) q.set('exclude', excluded.join(','));
      const body = await this.httpGet(`${ORIGIN}/api/resolve?${q}`, {
        Accept: 'application/json', Referer: page, 'Sec-Fetch-Site': 'same-origin', 'User-Agent': KUNAI_UA,
        ...(token ? { 'x-vb-token': token } : {})
      }, { signal, timeoutMs: 8000 });
      const stream = (JSON.parse(body) as VidboltAnswer)?.stream;
      const server = stream?.server?.trim();
      if (!stream || !server || excluded.includes(server)) break;
      excluded.push(server);

      const rows = (stream.sources ?? []).filter(s => s.url?.startsWith('http'));
      rows.sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality));
      const subtitles = toSubtitles((stream.subtitles ?? []).map(s => ({ url: s.url, lang: s.lang, label: s.label })));
      for (const row of rows.slice(0, 2)) {
        const found: ExtractedStream = {
          url: row.url!, format: formatOf(row.url!, row.kind), quality: row.quality, headers, subtitles,
          serverId: this.id, serverName: `${this.name} ${server}`
        };
        if (await this.probe(found, signal)) return found;
        traceNote(this.id, `${server}: stream did not load`);
      }
      if (rows.length === 0) traceNote(this.id, `${server}: no sources`);
    }
    if (excluded.length === 0) traceNote(this.id, 'api: no server');
    return null;
  }

  /** The page's API token. Without one the API still answers for some titles, so a miss is not fatal. */
  private async token(page: string, signal?: AbortSignal): Promise<string | undefined> {
    try {
      const html = await this.httpGet(page, { Accept: 'text/html,*/*;q=0.8', 'User-Agent': KUNAI_UA }, { signal, timeoutMs: 6000 });
      return /\bwindow\.__vbTok\s*=\s*["']([^"']{8,256})["']/.exec(html)?.[1];
    } catch {
      return undefined;
    }
  }
}
