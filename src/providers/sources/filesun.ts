// filesun.ts - FileSuN (embedsun.cc) through Atlantic's public embed lookup, ported from Kunai
// (MIT, github.com/KitsuneKode/kunai).
//   1. GET pal.hls.lol/fs/embed?title=..&year=..&type=movie|tv[&seasonId&episodeId]
//        -> { found, embeds: [{ name: "FileSuN", url: "https://embedsun.cc/embed-<code>.html" }] }
//   2. GET that page -> its player config names an HLS master on *.vmpx.online
// Looked up by title and year, not TMDB id, so it needs both.
import { BaseExtractor, NotJsonError } from './base.ts';
import type { ExtractedStream, ExtractParams, ExtractorSubtitle, SourceManifest } from '../core/types.ts';
import { BROWSER_UA, HttpError, isRateLimited } from '../core/http.ts';
import { traceNote } from '../core/trace.ts';

const LOOKUP = 'https://pal.hls.lol/fs/embed';
const EMBED_ORIGIN = 'https://embedsun.cc';
const ATLANTIC = { Referer: 'https://atlantic.bz/' };
const PLAYBACK = { Referer: `${EMBED_ORIGIN}/`, 'User-Agent': BROWSER_UA };

interface Lookup { found?: boolean; embeds?: { name?: string; url?: string }[] }

function httpsUrl(raw: string | undefined): URL | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port ? url : undefined;
  } catch {
    return undefined;
  }
}

/** The page's caption tracks (vidmoly's subtitle host only). */
export function filesunCaptions(html: string): ExtractorSubtitle[] {
  const block = /\bvar\s+baseTracks\s*=\s*\[([\s\S]*?)\];/.exec(html)?.[1];
  if (!block) return [];
  return [...block.matchAll(/\{([^{}]+)\}/g)].flatMap(([, track]) => {
    if (!track || !/\bkind\s*:\s*['"]captions['"]/.test(track)) return [];
    const url = httpsUrl(/\bfile\s*:\s*['"]([^'"]+)['"]/.exec(track)?.[1]);
    if (!url || url.hostname !== 'srt.vidmoly.me' || !/\.(?:vtt|srt|ass)$/i.test(url.pathname)) return [];
    const label = /\blabel\s*:\s*['"]([^'"]+)['"]/.exec(track)?.[1] ?? 'Subtitle';
    return [{ url: url.href, lang: label, label }];
  });
}

/** The HLS master the embed page's player loads, when it is on FileSuN's own CDN. */
export function filesunPlaylist(html: string): string | undefined {
  const url = httpsUrl(/\bsources\s*:\s*\[\s*\{\s*file\s*:\s*['"]([^'"]+)['"]/.exec(html)?.[1]);
  return url && url.hostname.endsWith('.vmpx.online') && url.pathname.endsWith('.m3u8') ? url.href : undefined;
}

export class FileSunExtractor extends BaseExtractor {
  id = 'filesun';
  name = 'FileSuN';
  mainUrl = EMBED_ORIGIN;
  manifest = { idKind: 'search', costHint: 'multi-hop', priorMs: 3000, linkTtlMs: 5 * 60 * 1000, trust: 'scraper' } satisfies SourceManifest;

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const { type, season = 1, episode = 1, year, signal } = params;
    const titles = [...new Set([params.title, params.originalTitle].map(t => t?.trim() ?? '').filter(Boolean))];
    if (titles.length === 0 || !year) { traceNote(this.id, 'needs a title and year'); return null; }

    let embed: URL | undefined;
    for (const t of titles) {
      if (signal?.aborted) return null;
      const q = new URLSearchParams({ title: t, year: String(year), type });
      if (type === 'tv') { q.set('seasonId', String(season)); q.set('episodeId', String(episode)); }
      try {
        const lookup = await this.httpGetJson<Lookup>(`${LOOKUP}?${q}`, { ...ATLANTIC, Accept: 'application/json' }, { signal, timeoutMs: 3500 });
        if (lookup?.found !== true || !Array.isArray(lookup.embeds)) continue;
        const candidate = httpsUrl(lookup.embeds.find(e => e?.name === 'FileSuN')?.url);
        if (candidate && candidate.origin === EMBED_ORIGIN && /^\/embed-[a-z0-9]+\.html$/i.test(candidate.pathname)) {
          embed = candidate;
          break;
        }
      } catch (e) {
        if (signal?.aborted) return null;
        if (isRateLimited(e)) throw e;
        if (e instanceof HttpError || e instanceof NotJsonError) {
          traceNote(this.id, `lookup: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
          return null;
        }
        throw e;
      }
    }
    if (!embed) { traceNote(this.id, 'lookup: not found'); return null; }

    let html: string;
    try {
      html = await this.httpGet(embed.href, ATLANTIC, { signal, timeoutMs: 3500 });
    } catch (e) {
      if (signal?.aborted) return null;
      if (isRateLimited(e)) throw e;
      if (e instanceof HttpError || e instanceof NotJsonError) {
        traceNote(this.id, `embed: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
        return null;
      }
      throw e;
    }
    const playlist = filesunPlaylist(html);
    if (!playlist) { traceNote(this.id, 'embed: no playlist'); return null; }
    const found: ExtractedStream = { url: playlist, format: 'hls', headers: PLAYBACK, subtitles: filesunCaptions(html), serverId: this.id, serverName: this.name };
    if (await this.probe(found, signal)) return found;
    traceNote(this.id, 'stream did not load');
    return null;
  }
}
