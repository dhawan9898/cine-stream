// moviesdrive.ts - MoviesDrive: OTT web releases (Hindi and multi-audio, many South Indian films) as
// files on HubCloud. Flow learned from vega-providers (ISC); our own implementation.
//   1. GET <site>/search.php?q=<title>    -> { hits: [{ document: { imdb_id, permalink, post_title } }] }
//   2. GET <site><permalink>              -> <a href="https://mdrive.<tld>/archive/N/">720p [1.2GB]</a> per size
//   3. GET the archive page               -> <a href="https://hubcloud.<tld>/drive/<id>">
//   4. hubcloud.ts                        -> the file (pixeldrain)
// The search answer carries each post's IMDb id, so a title is matched exactly, never by name.
import { BaseExtractor } from './base.ts';
import type { ExtractedStream, ExtractParams, QualityVariant, SourceManifest } from '../core/types.ts';
import { imdbIdOf } from '../core/externalIds.ts';
import { languagesIn } from '../core/language.ts';
import { isTheaterPrint } from '../core/printClassifier.ts';
import { traceNote } from '../core/trace.ts';
import { isHubCloudPage, resolveHubCloud } from './hubcloud.ts';

const SITE = 'https://new6.moviesdrive.cyou';
const PAGE_TIMEOUT_MS = 5000;
// Sizes tried, best for a phone first (4K files run to 16 GB).
const SIZES = ['1080p', '720p', '480p'];

interface SearchAnswer { hits?: { document?: { imdb_id?: string; permalink?: string; post_title?: string } }[] }
export interface DrivePost { permalink: string; title: string }
export interface DriveFile { url: string; quality: string; sizeGb?: number; languages: string[] }

// ---- pure (tested) ----------------------------------------------------------------------

/** The film's posts in a search answer: same IMDb id, not a series pack, not a theatre print. */
export function postsFor(answer: SearchAnswer | undefined, imdbId: string): DrivePost[] {
  const out: DrivePost[] = [];
  for (const hit of answer?.hits ?? []) {
    const d = hit.document;
    if (d?.imdb_id !== imdbId || !d.permalink?.startsWith('/') || !d.post_title) continue;
    if (/\bseason\b|\bS\d{1,2}\b/i.test(d.post_title) || isTheaterPrint(d.post_title)) continue;
    out.push({ permalink: d.permalink, title: d.post_title });
  }
  return out;
}

/**
 * The file links of a post page (its archive pages, or HubCloud pages directly), best for a phone
 * first: 1080p under 4 GB, then 720p, then 480p, smaller first; AV1 files (many phones cannot decode
 * them) left out. `languages` is what the heading above the link names ("[ Hindi, Telugu, Tamil ]").
 */
export function archiveFiles(html: string): DriveFile[] {
  const out: DriveFile[] = [];
  const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  for (const m of html.matchAll(/<a\s[^>]*href="(https:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = m[1].replace(/&amp;/g, '&');
    if (!/\/archive\/\d+\/?$/.test(url) && !isHubCloudPage(url)) continue;
    const label = text(m[2]);
    const heading = text(html.slice(Math.max(0, m.index! - 400), m.index!)).slice(-200);
    const quality = SIZES.find(q => label.toLowerCase().includes(q));
    if (!quality || /\bAV1\b/i.test(heading.slice(-120))) continue;
    const size = label.match(/\[\s*([\d.]+)\s*(GB|MB)\s*\]/i);
    const sizeGb = size ? Number(size[1]) / (size[2].toUpperCase() === 'MB' ? 1024 : 1) : undefined;
    if (quality === '1080p' && sizeGb && sizeGb > 4) continue;
    if (!out.some(f => f.url === url)) out.push({ url, quality, sizeGb, languages: languagesIn(heading.slice(-160)) });
  }
  const rank = (f: DriveFile) => SIZES.indexOf(f.quality) * 100 + (f.sizeGb ?? 50);
  return out.sort((a, b) => rank(a) - rank(b));
}

/** The HubCloud page on an archive page. */
export function hubCloudLink(html: string): string | null {
  for (const m of html.matchAll(/href="(https:\/\/[^"]+)"/gi)) if (isHubCloudPage(m[1])) return m[1];
  return null;
}

// ---- the source -------------------------------------------------------------------------

export class MoviesDriveExtractor extends BaseExtractor {
  id = 'moviesdrive';
  name = 'MoviesDrive';
  mainUrl = SITE;
  manifest = {
    idKind: 'search', costHint: 'multi-hop', priorMs: 6000, trust: 'scraper',
    strongFor: { kinds: ['movie'], languages: ['hi', 'te', 'ta', 'ml', 'kn'] }, linkTtlMs: 60 * 60_000
  } satisfies SourceManifest;

  private page(url: string, referer: string, signal?: AbortSignal): Promise<string> {
    return this.httpGet(url, { Referer: referer }, { signal, timeoutMs: PAGE_TIMEOUT_MS });
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const { type, signal } = params;
    if (type !== 'movie' || !params.title) return null; // the site's series are season packs
    const imdb = await imdbIdOf(params.id, 'movie');
    if (!imdb) traceNote(this.id, 'no IMDb id for the title');
    if (!imdb || signal?.aborted) return null;
    const base = this.mainUrl.replace(/\/+$/, '');

    const answer = await this.httpGetJson<SearchAnswer>(`${base}/search.php?q=${encodeURIComponent(params.title)}&page=1`, { Referer: `${base}/`, Accept: 'application/json' }, { signal, timeoutMs: PAGE_TIMEOUT_MS });
    const post = postsFor(answer, imdb)[0];
    if (!post) { traceNote(this.id, 'not on the site'); return null; }

    const files = archiveFiles(await this.page(`${base}${post.permalink}`, `${base}/`, signal)).slice(0, 3);
    const get = (url: string, referer: string) => this.page(url, referer, signal);
    const resolved = await Promise.all(files.map(async f => {
      try {
        const hub = isHubCloudPage(f.url) ? f.url : hubCloudLink(await this.page(f.url, `${base}/`, signal));
        const url = hub ? await resolveHubCloud(hub, get) : null;
        return url ? { quality: f.quality, url, languages: f.languages } : null;
      } catch (e) {
        if (signal?.aborted) throw e;
        return null;
      }
    }));
    const found = resolved.filter((r): r is QualityVariant & { languages: string[] } => r !== null);
    const renditions = found.map(({ quality, url }) => ({ quality, url }));
    if (!renditions.length) { traceNote(this.id, 'no file on HubCloud'); return null; }

    const stream: ExtractedStream = {
      url: renditions[0].url, format: 'mp4', quality: renditions[0].quality,
      qualities: renditions.length > 1 ? renditions : undefined,
      // The release title names its audio ("Hindi (DD5.1) & MULTI"); the file is an MKV the playlist check cannot read.
      languages: found[0].languages.length ? found[0].languages : languagesIn(post.title, params.title).length ? languagesIn(post.title, params.title) : undefined,
      releaseName: post.title, revalidateAfterMs: this.manifest.linkTtlMs, serverId: this.id, serverName: this.name
    };
    if (!(await this.probe(stream, signal))) { traceNote(this.id, 'file did not load'); return null; }
    return stream;
  }
}
