// moviezwap.ts - Moviezwap: Telugu and Tamil films (and Hollywood films dubbed in them) as MP4 files.
// Flow learned from vega-providers (ISC); this is our own implementation.
//   1. GET /search.php?q=<word>          -> <a href='/movie/<slug>.html'>Name (Year) Language [print]</a>
//   2. GET /movie/<slug>.html            -> <a href='/dwload.php?file=N'>...-720p-HQ.mp4</a> per size
//   3. GET /download.php?file=N          -> <a href='https://<cdn>/...720p-HQ.mp4?st=..&e=..'> (expiring link)
// Each language of a film is its own release, so the other languages become audio choices.
import { BaseExtractor } from './base.ts';
import type { AudioVariant, ExtractedStream, ExtractParams, SourceManifest } from '../core/types.ts';
import { LANGUAGE_NAMES, languagesIn } from '../core/language.ts';
import { isTheaterPrint } from '../core/printClassifier.ts';
import { matchConfidence, MIN_CONFIDENCE, normalizeTitle } from './idMapper.ts';
import { isPreviewClip, setBounded, unlessAborted } from './common.ts';
import { traceNote } from '../core/trace.ts';

const SITE = 'https://www.moviezwap.eat';
const PAGE_TIMEOUT_MS = 4000;
const RELEASES_MAX = 64;
// Sizes the site offers as MP4, best first for a phone (its 1080p is an MKV on an outside host).
const SIZES = ['720p', '480p', '320p'];

export interface ZwapRelease { path: string; title: string; year?: number; language?: string; label: string }
export interface ZwapFile { id: string; name: string; size?: string }

// ---- pure (tested) ----------------------------------------------------------------------

const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'into', 'out', 'are', 'was', 'not', 'but', 'all', 'one', 'two', 'part', 'vol', 'your', 'our', 'her', 'his', 'its']);

/** The word to search for: the site matches a substring, so one distinctive word finds every language. */
export function searchWord(title: string): string {
  const words = normalizeTitle(title).split(' ').filter(Boolean);
  const nonStop = words.filter(w => !STOP_WORDS.has(w));
  return nonStop.find(w => w.length >= 4)
    ?? nonStop.find(w => w.length >= 3)
    ?? nonStop[0]
    ?? words.find(w => w.length >= 3)
    ?? words[0]
    ?? '';
}

/** Releases on a search page: "Salaar: Cease Fire Part 1 (2023) Telugu [Original HDRip]". */
export function parseSearch(html: string): ZwapRelease[] {
  const out: ZwapRelease[] = [];
  for (const m of html.matchAll(/<a\s+href=['"](\/movie\/[^'"]+\.html)['"]\s*>([^<]+)<\/a>/gi)) {
    const label = m[2].replace(/\s+/g, ' ').trim();
    const y = label.match(/^(.*?)\s*\(((?:19|20)\d\d)\)\s*(.*)$/);
    const title = (y ? y[1] : label.replace(/\[.*$/, '')).trim();
    const rest = y ? y[3] : label;
    if (!title || out.some(r => r.path === m[1])) continue;
    out.push({ path: m[1], title, year: y ? Number(y[2]) : undefined, language: languagesIn(rest)[0], label });
  }
  return out;
}

/** The film's releases among the search hits, one per language (the first of each). */
export function releasesFor(hits: ZwapRelease[], ref: { title?: string; originalTitle?: string; year?: number }): ZwapRelease[] {
  const perLanguage = new Map<string, ZwapRelease>();
  for (const r of hits) {
    if (!r.language || perLanguage.has(r.language) || isTheaterPrint(r.label)) continue;
    const confidence = matchConfidence({ siteId: r.path, title: r.title, type: 'movie', year: r.year }, { tmdbId: 0, type: 'movie', title: ref.title, originalTitle: ref.originalTitle, year: ref.year });
    if (confidence >= MIN_CONFIDENCE) perLanguage.set(r.language, r);
  }
  return [...perLanguage.values()];
}

/** The MP4 files of a release page, best size for a phone first. */
export function parseFiles(html: string): ZwapFile[] {
  const files: ZwapFile[] = [];
  for (const m of html.matchAll(/<a\s+href=['"]\/dwload\.php\?file=(\d+)['"]\s*>([^<]+\.mp4)\s*</gi)) {
    files.push({ id: m[1], name: m[2].trim(), size: SIZES.find(s => m[2].toLowerCase().includes(s)) });
  }
  const rank = (f: ZwapFile) => (f.size ? SIZES.indexOf(f.size) : SIZES.length);
  return files.sort((a, b) => rank(a) - rank(b));
}

/** The file's own (expiring) link on the download page. */
export function fileLink(html: string): string | null {
  const m = html.match(/href=['"](https:\/\/[^'"]+\.mp4\?[^'"]*)['"]/i) ?? html.match(/href=['"](https:\/\/[^'"]+\.mp4)['"]/i);
  return m ? m[1].replace(/ /g, '%20') : null;
}

// ---- the source -------------------------------------------------------------------------

export class MoviezwapExtractor extends BaseExtractor {
  id = 'moviezwap';
  name = 'Moviezwap';
  mainUrl = SITE;
  // Its own catalog for Indian films: waited for on those titles for their other languages.
  manifest = {
    idKind: 'search', costHint: 'multi-hop', priorMs: 3500, trust: 'scraper', languagesOnly: true,
    strongFor: { kinds: ['movie'], languages: ['te', 'ta'] }, linkTtlMs: 30 * 60_000
  } satisfies SourceManifest;

  private releases = new Map<string, Promise<ZwapRelease[]>>();

  applyConfig(override: { mainUrl?: string; mirrors?: string[] }): void {
    super.applyConfig(override);
    this.releases.clear();
  }

  private page(url: string, referer: string, signal?: AbortSignal): Promise<string> {
    return this.httpGet(url, { Referer: referer }, { signal, timeoutMs: PAGE_TIMEOUT_MS });
  }

  private async searchReleases(base: string, word: string, params: ExtractParams): Promise<ZwapRelease[] | null> {
    const key = `${base}|${word}`;
    let pending = this.releases.get(key);
    if (!pending) {
      pending = this.page(`${base}/search.php?q=${encodeURIComponent(word)}`, `${base}/`, undefined).then(parseSearch);
      pending.catch(() => { if (this.releases.get(key) === pending) this.releases.delete(key); });
      setBounded(this.releases, key, pending, RELEASES_MAX);
    }
    try {
      const hits = await unlessAborted(pending, params.signal);
      return hits ? releasesFor(hits, params) : null;
    } catch (e) {
      if (params.signal?.aborted) throw e;
      traceNote(this.id, `search: ${(e as Error).message}`);
      return null;
    }
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const { type, signal } = params;
    const title = params.title?.trim();
    if (type !== 'movie' || !title || signal?.aborted) return null; // the site's series are season packs, not episodes
    const base = this.mainUrl.replace(/\/+$/, '');

    const words = [...new Set([title, params.originalTitle].map(t => t?.trim() ? searchWord(t.trim()) : '').filter(Boolean))];
    let releases: ZwapRelease[] = [];
    for (const word of words) {
      if (signal?.aborted) return null;
      const found = await this.searchReleases(base, word, params);
      if (found && found.length > 0) { releases = found; break; }
    }
    if (!releases.length) { traceNote(this.id, 'not on the site'); return null; }

    const wanted = params.language ? LANGUAGE_NAMES[params.language] : undefined;
    const ordered = [...releases.filter(r => r.language === wanted), ...releases.filter(r => r.language !== wanted)];
    let lastErr: string | undefined;
    const links = await Promise.all(ordered.map(r => this.resolve(base, r, signal).catch(e => {
      if (signal?.aborted) throw e;
      lastErr = (e as Error).message;
      return null;
    })));
    const firstIdx = links.findIndex(l => l && !isPreviewClip(l.url));
    if (firstIdx === -1) { traceNote(this.id, lastErr ? `resolve: ${lastErr}` : 'no file link'); return null; }
    const main = ordered[firstIdx];
    const headers = { Referer: `${base}/` };
    const stream: ExtractedStream = {
      url: links[firstIdx]!.url, format: 'mp4', quality: links[firstIdx]!.size, headers,
      languages: [main.language!], releaseName: main.label, revalidateAfterMs: this.manifest.linkTtlMs,
      serverId: this.id, serverName: this.name
    };
    if (!(await this.probe(stream, signal))) { traceNote(this.id, 'file did not load'); return null; }
    const audios: AudioVariant[] = ordered.flatMap((r, i) => {
      const l = links[i];
      return l && !isPreviewClip(l.url) ? [{ label: r.language!, language: r.language!, url: l.url, headers }] : [];
    });
    stream.audios = audios;
    return stream;
  }

  /** The release's best MP4 for a phone, as its expiring link. */
  private async resolve(base: string, release: ZwapRelease, signal?: AbortSignal): Promise<{ url: string; size?: string } | null> {
    const pageUrl = `${base}${release.path}`;
    const files = parseFiles(await this.page(pageUrl, `${base}/`, signal));
    for (const file of files.slice(0, 2)) {
      const link = fileLink(await this.page(`${base}/download.php?file=${file.id}`, `${base}/dwload.php?file=${file.id}`, signal));
      if (link && !isPreviewClip(link)) return { url: link, size: file.size };
    }
    return null;
  }
}
