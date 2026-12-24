// vidbolt.ts - VidBolt through its JSON API, ported from Kunai (MIT, github.com/KitsuneKode/kunai).
//   1. GET vidbolt.pro/embed/movie/<tmdb> | tv/<tmdb>/<s>/<e>   -> the page sets window.__vbTok (optional)
//   2. GET vidbolt.pro/api/resolve?type=..&id=..[&season&episode][&exclude=a,b]  (x-vb-token)
//      -> { stream: { server, sources: [{ url, kind, quality, language }], subtitles } }
// Each answer names one server; asking again with it excluded gives the next one.
import { Capacitor } from '@capacitor/core';
import { BaseExtractor, NotJsonError } from './base.ts';
import type { ExtractedStream, ExtractParams, SourceManifest } from '../core/types.ts';
import { byQualityDesc, formatOf, titlePath, toSubtitles } from './common.ts';
import { hostLimiter, RateLimitedError } from '../core/hostLimiter.ts';
import { restingNote, traceNote } from '../core/trace.ts';
import { BROWSER_UA, HttpError, isRateLimited } from '../core/http.ts';

const ORIGIN = 'https://vidbolt.pro';
const MAX_SERVER_STEPS = 3;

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
  return `${ORIGIN}/embed/${titlePath({ id, type, season, episode })}`;
}

export class VidBoltExtractor extends BaseExtractor {
  id = 'vidbolt';
  name = 'VidBolt';
  mainUrl = ORIGIN;
  manifest = { idKind: 'tmdb', costHint: 'api', priorMs: 2500, linkTtlMs: 2 * 60 * 1000, trust: 'api', maxConcurrent: 2 } satisfies SourceManifest;

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const { id, type, season = 1, episode = 1, signal } = params;
    if (signal?.aborted) return null;
    const base = this.mainUrl.replace(/\/+$/, '');
    if (hostLimiter.isClosed(base)) {
      traceNote(this.id, restingNote('api', hostLimiter.closedForMs(base)));
      throw new RateLimitedError(new URL(base).hostname, 'closed');
    }
    const page = `${base}/embed/${titlePath({ id, type, season, episode })}`;
    const token = await this.token(page, signal);
    const excluded: string[] = [];
    const headers = { Accept: '*/*', Origin: base, Referer: `${base}/`, 'User-Agent': BROWSER_UA };
    const resolveHeaders: Record<string, string> = {
      Accept: 'application/json',
      Referer: page,
      ...(Capacitor.isNativePlatform() ? { 'Sec-Fetch-Site': 'same-origin', 'User-Agent': BROWSER_UA } : {}),
      ...(token ? { 'x-vb-token': token } : {})
    };

    for (let step = 0; step < MAX_SERVER_STEPS; step++) {
      if (signal?.aborted) return null;
      if (hostLimiter.isClosed(base)) throw new RateLimitedError(new URL(base).hostname, 'closed');
      const q = new URLSearchParams({ type, id: String(id) });
      if (type === 'tv') { q.set('season', String(season)); q.set('episode', String(episode)); }
      if (excluded.length) q.set('exclude', excluded.join(','));
      let answer: VidboltAnswer;
      try {
        answer = await this.httpGetJson<VidboltAnswer>(`${base}/api/resolve?${q}`, resolveHeaders, { signal, timeoutMs: 4000 });
      } catch (e) {
        if (e instanceof HttpError && e.edgeChallenge && !signal?.aborted) {
          return this.embed(page);
        }
        if (signal?.aborted) return null;
        if (isRateLimited(e)) throw e;
        if (e instanceof HttpError || e instanceof NotJsonError) {
          traceNote(this.id, `api: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
          return null;
        }
        throw e;
      }
      const stream = answer?.stream;
      const server = stream?.server?.trim();
      if (!stream || !server || excluded.includes(server)) break;
      excluded.push(server);

      const rows = (stream.sources ?? []).filter(s => typeof s.url === 'string' && /^https:\/\//i.test(s.url));
      rows.sort(byQualityDesc);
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
    if (hostLimiter.isClosed(base)) traceNote(this.id, restingNote('api', hostLimiter.closedForMs(base)));
    else if (excluded.length === 0) traceNote(this.id, 'api: no server');
    return null;
  }

  /** The page's API token. Without one the API still answers for some titles, so a miss is not fatal. */
  private async token(page: string, signal?: AbortSignal): Promise<string | undefined> {
    try {
      const html = await this.httpGet(page, { Accept: 'text/html,*/*;q=0.8', 'User-Agent': BROWSER_UA }, { signal, timeoutMs: 4000 });
      return /\bwindow\.__vbTok\s*=\s*["']([^"']{8,256})["']/.exec(html)?.[1];
    } catch {
      return undefined;
    }
  }
}
