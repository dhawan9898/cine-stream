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
import { unlessAborted } from './common.ts';
import { matchConfidence, MIN_CONFIDENCE } from './idMapper.ts';
import { isHubCloudPage, resolveHubCloud } from './hubcloud.ts';

const SITE = 'https://new6.moviesdrive.cyou';
const PAGE_TIMEOUT_MS = 5000;
// Sizes tried, best for a phone first (4K files run to 16 GB).
const SIZES = ['1080p', '720p', '480p'];

interface SearchAnswer { hits?: { document?: { imdb_id?: string; permalink?: string; post_title?: string } }[] }
export interface DrivePost { permalink: string; title: string }
export interface DriveFile { url: string; quality: string; sizeGb?: number; languages: string[] }

function postTitleYear(postTitle: string): { title: string; year?: number } {
  const y = postTitle.match(/\((\d{4})\)/);
  const beforeYear = y ? postTitle.slice(0, y.index) : postTitle;
  const title = beforeYear.replace(/\b(?:WEB-DL|WEBRip|HDRip|BluRay|DSNP|NF|AMZN|480p|720p|1080p|2160p|4K|Dual|Multi|Hindi|Telugu|Tamil|Malayalam|Kannada)\b.*$/i, '').trim();
  return { title: title || postTitle.trim(), year: y ? Number(y[1]) : undefined };
}

// ---- pure (tested) ----------------------------------------------------------------------

/** The film's posts in a search answer: same IMDb id (or title+year fallback), not a series pack, not a theatre print. */
export function postsFor(
  answer: SearchAnswer | undefined,
  imdbId: string | null,
  ref?: { title?: string; originalTitle?: string; year?: number }
): DrivePost[] {
  const exact: DrivePost[] = [];
  const fallback: DrivePost[] = [];
  for (const hit of answer?.hits ?? []) {
    const d = hit.document;
    if (!d?.permalink?.startsWith('/') || !d.post_title) continue;
    if (/\bseason\b|\bS\d{1,2}\b/i.test(d.post_title) || isTheaterPrint(d.post_title)) continue;
    const docImdb = d.imdb_id && /^tt\d+$/i.test(d.imdb_id) ? d.imdb_id : undefined;
    if (imdbId && docImdb) {
      if (docImdb === imdbId) exact.push({ permalink: d.permalink, title: d.post_title });
      continue;
    }
    if (ref?.title || ref?.originalTitle) {
      const meta = postTitleYear(d.post_title);
      const conf = matchConfidence(
        { siteId: d.permalink, title: meta.title, type: 'movie', year: meta.year },
        { tmdbId: 0, type: 'movie', title: ref.title, originalTitle: ref.originalTitle, year: ref.year }
      );
      if (conf >= MIN_CONFIDENCE) fallback.push({ permalink: d.permalink, title: d.post_title });
    }
  }
  return exact.length ? exact : fallback;
}

/**
 * The file links of a post page (its archive pages, or HubCloud pages directly), best for a phone
 * first: 1080p under 4 GB, then 720p, then 480p, smaller first; AV1 files (many phones cannot decode
 * them) left out. `languages` is what the heading above the link names ("[ Hindi, Telugu, Tamil ]").
 */
export function archiveFiles(html: string): DriveFile[] {
  const out: DriveFile[] = [];
  const text = (h: string) => h.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
  for (const m of html.matchAll(/<a\s[^>]*href=["'](https:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const url = m[1].replace(/&amp;/g, '&');
    if (!/\/archives?\/\d+\/?$/.test(url) && !isHubCloudPage(url)) continue;
    const label = text(m[2]);
    const windowHtml = html.slice(Math.max(0, m.index! - 400), m.index!);
    const afterPrevLink = windowHtml.lastIndexOf('</a>');
    const heading = text(afterPrevLink >= 0 ? windowHtml.slice(afterPrevLink + 4) : windowHtml).slice(-200);
    const labelLower = label.toLowerCase();
    const otherRes = /\b(2160p|4k|360p|240p)\b/.test(labelLower);
    const quality = SIZES.find(q => labelLower.includes(q)) ?? (otherRes ? undefined : SIZES.find(q => heading.toLowerCase().includes(q)));
    if (!quality || /\bAV1\b/i.test(heading.slice(-120))) continue;
    const size = label.match(/\[\s*([\d.]+)\s*(GB|MB)\s*\]/i) ?? heading.match(/\[\s*([\d.]+)\s*(GB|MB)\s*\]/i);
    const sizeGb = size ? Number(size[1]) / (size[2].toUpperCase() === 'MB' ? 1024 : 1) : undefined;
    if (quality === '1080p' && sizeGb && sizeGb > 4) continue;
    if (!out.some(f => f.url === url)) out.push({ url, quality, sizeGb, languages: languagesIn(heading.slice(-160)) });
  }
  const rank = (f: DriveFile) => SIZES.indexOf(f.quality) * 100 + (f.sizeGb ?? 50);
  return out.sort((a, b) => rank(a) - rank(b));
}

/** The HubCloud page on an archive page. */
export function hubCloudLink(html: string): string | null {
  for (const m of html.matchAll(/href=["'](https:\/\/[^"']+)["']/gi)) if (isHubCloudPage(m[1])) return m[1];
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
    if (type !== 'movie' || !params.title || signal?.aborted) return null; // the site's series are season packs
    const imdb = await unlessAborted(imdbIdOf(params.id, 'movie'), signal);
    if (signal?.aborted) return null;
    const base = this.mainUrl.replace(/\/+$/, '');

    const queries = [...new Set([params.title, params.originalTitle].filter((q): q is string => Boolean(q?.trim())))];
    const ref = { title: params.title, originalTitle: params.originalTitle, year: params.year };
    let posts: DrivePost[] = [];
    for (const query of queries) {
      if (signal?.aborted) return null;
      const answer = await this.httpGetJson<SearchAnswer>(`${base}/search.php?q=${encodeURIComponent(query)}&page=1`, { Referer: `${base}/`, Accept: 'application/json' }, { signal, timeoutMs: PAGE_TIMEOUT_MS });
      posts = postsFor(answer, imdb, ref);
      if (posts.length) break;
    }
    if (!posts.length) { traceNote(this.id, 'not on the site'); return null; }

    for (const post of posts.slice(0, 3)) {
      if (signal?.aborted) return null;
      let postHtml: string;
      try {
        postHtml = await this.page(`${base}${post.permalink}`, `${base}/`, signal);
      } catch (e) {
        if (signal?.aborted) throw e;
        traceNote(this.id, `post: ${(e as Error).message}`);
        continue;
      }
      const files = archiveFiles(postHtml).slice(0, 3);
      const get = (url: string, referer: string) => this.page(url, referer, signal);
      let lastErr: string | undefined;
      const resolved = await Promise.all(files.map(async f => {
        try {
          const hub = isHubCloudPage(f.url) ? f.url : hubCloudLink(await this.page(f.url, `${base}/`, signal));
          const url = hub ? await resolveHubCloud(hub, get) : null;
          return url ? { quality: f.quality, url, languages: f.languages } : null;
        } catch (e) {
          if (signal?.aborted) throw e;
          lastErr = (e as Error).message;
          return null;
        }
      }));
      const found = resolved.filter((r): r is QualityVariant & { languages: string[] } => r !== null);
      if (!found.length) {
        traceNote(this.id, lastErr ? `hubcloud: ${lastErr}` : 'no file on HubCloud');
        continue;
      }
      const renditions = found.map(({ quality, url }) => ({ quality, url }));
      for (let i = 0; i < renditions.length; i++) {
        if (signal?.aborted) return null;
        const candidate: ExtractedStream = {
          url: renditions[i].url, format: 'mp4', quality: renditions[i].quality,
          qualities: renditions.length - i > 1 ? renditions.slice(i) : undefined,
          // The release title names its audio ("Hindi (DD5.1) & MULTI"); the file is an MKV the playlist check cannot read.
          languages: found[i].languages.length ? found[i].languages : languagesIn(post.title, params.title).length ? languagesIn(post.title, params.title) : undefined,
          releaseName: post.title, revalidateAfterMs: this.manifest.linkTtlMs, serverId: this.id, serverName: this.name
        };
        if (await this.probe(candidate, signal)) return candidate;
      }
      traceNote(this.id, 'file did not load');
    }
    return null;
  }
}
