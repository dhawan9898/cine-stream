// movierulz.ts - Indian regional content extractor (Telugu, Hindi, Tamil, Malayalam, dubbed releases).
//
// Movierulz publishes each language of a title as its own release page, so the audio choices of a
// title are its release pages: all of them are found, one stream is resolved per language, and the
// player lists them under Audio.
import { BaseExtractor } from './base.ts';
import type { AudioVariant, ExtractedStream, SourceManifest, ExtractParams } from '../core/types.ts';
import { LANGUAGE_NAMES } from '../core/language.ts';
import { isTheaterPrint } from '../core/printClassifier.ts';
import { parseReleases, releasesOf, streamLinks, type Release } from './movierulzSite.ts';
import { TtlStore } from '../core/ttlStore.ts';
import { traceNote } from '../core/trace.ts';
import { firstSuccess, isPreviewClip, setBounded, unlessAborted } from './common.ts';

const PAGE_TIMEOUT_MS = 2500;
const HOSTER_TIMEOUT_MS = 3500;
// A year of one language is some 30-45 listing pages of 16 titles.
const MAX_LISTING_PAGES = 48;
const PAGES_PER_WAVE = 8;
// Releases of one title are posted close together; their post numbers differ by up to a few pages.
const SIBLING_PAGE_SPREAD = 3;
const FOUND_TTL_MS = 7 * 24 * 60 * 60_000;
const NOT_FOUND_TTL_MS = 3 * 60 * 60_000;
const ORIGIN_TIMEOUT_MS = 4000;
// Listing pages and release pages kept for the session (lookups of other titles read them again).
// Bounded so a long session does not keep every page it ever read.
const LISTINGS_MAX = 600;
const RELEASE_PAGES_MAX = 200;

// Listing of a year's releases per language ("bollywood" is Hindi, "hollywood" English originals;
// dubbed releases are listed under the language they are dubbed in).
const CATEGORY_OF: Record<string, string> = {
  te: 'telugu', ta: 'tamil', hi: 'bollywood', ml: 'malayalam',
  kn: 'kannada', bn: 'bengali', pa: 'punjabi', mr: 'marathi', gu: 'gujarati', en: 'hollywood'
};
const REGIONAL_CATEGORIES = ['telugu', 'bollywood', 'tamil', 'malayalam', 'kannada', 'bengali', 'punjabi', 'marathi', 'gujarati'];

// Players whose page gives up the stream to a plain request, best first. Every language of a title is
// taken from the same player, so one set of request headers plays all of them.
// `plainHeaders`: its CDN refuses requests that carry an Origin header (the player page's address is enough).
const HOSTERS: Array<{ match: RegExp; plainHeaders?: boolean }> = [
  { match: /\bvcdnlare\./i, plainHeaders: true },
  { match: /\bminochinos\./i }
];

interface ScanState { incomplete: boolean }

export class MovierulzExtractor extends BaseExtractor {
  id = 'movierulz';
  name = 'Movierulz Regional';
  mainUrl = 'https://www.5movierulz.app';
  // Older addresses forward to the current one.
  private mirrors = [
    'https://www.5movierulz.app',
    'https://ww1.movierulz.ch',
    'https://www.5movierulz.be',
    'https://www.5movierulz.ms',
    'https://www.5movierulz.dentist',
    'https://www.5movierulz.gratis',
    'https://5movierulz.voto',
    'https://www.5movierulz.camera'
  ];
  // Indian-language catalog found by title (several page loads): waited for on those titles, for their
  // other languages; the main stream comes from the other providers when they have the title.
  manifest = { idKind: 'search', costHint: 'multi-hop', priorMs: 5000, strongFor: { languages: ['te', 'hi', 'ta', 'ml', 'kn', 'pa', 'bn'] }, trust: 'scraper', languagesOnly: true } satisfies SourceManifest;

  private origin: Promise<string | null> | null = null;
  private listings = new Map<string, Promise<Release[] | null>>();
  private pages = new Map<string, Promise<string[]>>();
  private found = new TtlStore<Release[]>('cs_movierulz_titles', 300);

  applyConfig(override: { mainUrl?: string; mirrors?: string[] }): void {
    super.applyConfig(override);
    if (override.mirrors?.length) this.mirrors = override.mirrors;
    this.origin = null;
    this.listings.clear();
    this.pages.clear();
  }

  private async get(url: string, referer: string, signal?: AbortSignal, timeoutMs = PAGE_TIMEOUT_MS, onError?: (e: unknown) => void): Promise<string | null> {
    if (signal?.aborted) return null;
    try {
      return await this.httpGet(url, { Referer: referer }, { signal, timeoutMs });
    } catch (e) {
      if (!signal?.aborted) onError?.(e);
      return null;
    }
  }

  /**
   * The site's current address, read from its own links on whichever of mainUrl / mirrors answers
   * first (they all forward to it). Asked of every address at once: one at a time took up to 32 s
   * when the first ones were down. Shared by every lookup, so it is not tied to the first one's signal.
   */
  private siteOrigin(signal?: AbortSignal): Promise<string | null> {
    if (!this.origin) {
      const pending: Promise<string | null> = firstSuccess([...new Set([this.mainUrl, ...this.mirrors])].map(async base => {
        const body = await this.get(`${base}/`, `${base}/`, undefined, ORIGIN_TIMEOUT_MS);
        return body?.match(/href\s*=\s*["'](https?:\/\/[^"'/]*movierulz[^"'/]*)\/(?:category|language)\//i)?.[1] ?? null;
      }));
      // Not reachable now: look again on the next title.
      void pending.then(own => { if (!own && this.origin === pending) this.origin = null; });
      this.origin = pending;
    }
    return unlessAborted(this.origin, signal);
  }

  /**
   * One page of a language's releases of a year (kept for the session: titles are looked up in them
   * again). null when the page could not be loaded (network, or the lookup that started the shared
   * request was cancelled): unlike an empty page, that says nothing about the title.
   */
  private listing(origin: string, category: string, year: number, page: number, signal?: AbortSignal): Promise<Release[] | null> {
    const key = `${category}-${year}/${page}`;
    let pending = this.listings.get(key);
    if (!pending) {
      pending = (async () => {
        const body = await this.get(`${origin}/category/${category}-movies-${year}/page/${page}`, `${origin}/`, undefined, PAGE_TIMEOUT_MS,
          e => traceNote(this.id, `listing ${key}: ${(e as Error).message}`));
        if (body === null) {
          this.listings.delete(key);
          return null;
        }
        // Past its last page a category shows the site's latest releases instead: other years.
        return parseReleases(body, true, origin).filter(r => Math.abs(r.year - year) <= 1);
      })();
      setBounded(this.listings, key, pending, LISTINGS_MAX);
    }
    return unlessAborted(pending, signal);
  }

  /** Walks a category from its newest page until the title turns up. */
  private async scanCategory(origin: string, category: string, title: string, year: number, scan: ScanState, signal?: AbortSignal): Promise<Release[]> {
    for (let first = 1; first <= MAX_LISTING_PAGES && !signal?.aborted; first += PAGES_PER_WAVE) {
      const wave = await Promise.all(
        Array.from({ length: PAGES_PER_WAVE }, (_, i) => this.listing(origin, category, year, first + i, signal))
      );
      if (wave.some(page => page === null)) scan.incomplete = true;
      const pages = wave.map(page => page ?? []);
      const hits = releasesOf(pages.flat(), title, year);
      if (hits.length) return hits;
      if (pages.some(page => page.length === 0)) break; // ran off the end of the category (or a page failed)
    }
    return [];
  }

  /** The title in another language's category: its page is found from the post number of a known release. */
  private async findSibling(origin: string, category: string, title: string, year: number, nearId: number, scan: ScanState, signal?: AbortSignal): Promise<Release[]> {
    let low = 1;
    let high = MAX_LISTING_PAGES;
    let at = 0;
    while (low <= high && !signal?.aborted) {
      const mid = (low + high) >> 1;
      const page = await this.listing(origin, category, year, mid, signal);
      if (page === null) scan.incomplete = true;
      if (!page || page.length === 0) { high = mid - 1; continue; }
      const ids = page.map(r => r.id);
      if (nearId > Math.max(...ids)) high = mid - 1;
      else if (nearId < Math.min(...ids)) low = mid + 1;
      else { at = mid; break; }
    }
    if (!at) at = Math.max(1, Math.min(low, MAX_LISTING_PAGES));
    const around = await Promise.all(
      Array.from({ length: SIBLING_PAGE_SPREAD * 2 + 1 }, (_, i) => at - SIBLING_PAGE_SPREAD + i)
        .filter(page => page >= 1)
        .map(page => this.listing(origin, category, year, page, signal))
    );
    if (around.some(page => page === null)) scan.incomplete = true;
    return releasesOf(around.map(page => page ?? []).flat(), title, year);
  }

  /** Every language release of a title. */
  private async findReleases(title: string, year: number | undefined, language: string | undefined, signal?: AbortSignal): Promise<Release[]> {
    const key = `${title.toLowerCase()}|${year ?? ''}|${(language ?? '').toLowerCase()}`;
    const known = this.found.get(key);
    if (known.has && known.value) return known.value;

    const origin = await this.siteOrigin(signal);
    if (!origin || signal?.aborted) {
      if (!signal?.aborted) traceNote(this.id, 'site unreachable');
      return [];
    }

    // Clean search title (remove colons, dashes, extra spaces)
    const cleanTitle = title.replace(/[:-]/g, ' ').replace(/\s+/g, ' ').trim();

    // The site's own search lists every language at once, when it lets a plain request through.
    const noteSearchErr = (e: unknown) => traceNote(this.id, `search: ${(e as Error).message}`);
    let search = await this.get(`${origin}/search_movies?s=${encodeURIComponent(cleanTitle)}`, `${origin}/`, signal, 3500, noteSearchErr);
    if (!search && cleanTitle !== title) {
      search = await this.get(`${origin}/search_movies?s=${encodeURIComponent(title)}`, `${origin}/`, signal, 3500, noteSearchErr);
    }
    let releases = search ? releasesOf(parseReleases(search, false, origin), title, year) : [];
    if (releases.length === 0 && search) {
      releases = releasesOf(parseReleases(search, false, origin), cleanTitle, year);
    }

    const scan: ScanState = { incomplete: false };
    if (releases.length === 0 && year && year >= 2015) {
      const own = CATEGORY_OF[(language ?? '').toLowerCase()];
      const first = own ? [own] : REGIONAL_CATEGORIES.slice(0, 2);
      releases = (await Promise.all(first.map(c => this.scanCategory(origin, c, cleanTitle, year, scan, signal)))).flat();
      if (releases.length > 0) {
        const others = REGIONAL_CATEGORIES.filter(c => !first.includes(c));
        const siblings = await Promise.all(others.map(c => this.findSibling(origin, c, cleanTitle, year, releases[0].id, scan, signal)));
        releases = releasesOf([...releases, ...siblings.flat()], cleanTitle, year);
      }
    }
    if (releases.length === 0 && !signal?.aborted) traceNote(this.id, 'not on the site');
    // "Not found" or partial scan results are not remembered for 7 days if any page or search failed.
    if (!signal?.aborted && !scan.incomplete && (releases.length > 0 || search !== null)) {
      this.found.set(key, releases, releases.length ? FOUND_TTL_MS : NOT_FOUND_TTL_MS);
    }
    return releases;
  }

  private async playerLinks(release: Release, signal?: AbortSignal): Promise<string[]> {
    let pending = this.pages.get(release.url);
    if (!pending) {
      pending = (async () => {
        let origin = '';
        try { origin = new URL(release.url).origin + '/'; } catch { /* ignore */ }
        const body = await this.get(release.url, origin, undefined, PAGE_TIMEOUT_MS,
          e => traceNote(this.id, `release page: ${(e as Error).message}`));
        if (body === null) this.pages.delete(release.url);
        return body ? streamLinks(body) : [];
      })();
      setBounded(this.pages, release.url, pending, RELEASE_PAGES_MAX);
    }
    return (await unlessAborted(pending, signal)) ?? [];
  }

  private async resolveRelease(release: Release, hoster: (typeof HOSTERS)[number], signal?: AbortSignal): Promise<ExtractedStream | null> {
    const link = (await this.playerLinks(release, signal)).find(l => hoster.match.test(l));
    if (!link || signal?.aborted) return null;
    try {
      const stream = await this.resolveFromPage(link, { referer: release.url, maxDepth: 2, maxPages: 3, signal, timeoutMs: HOSTER_TIMEOUT_MS });
      if (!stream || isPreviewClip(stream.url)) return null;
      if (hoster.plainHeaders) stream.headers = { Referer: new URL(link).origin + '/', 'User-Agent': this.defaultUserAgent };
      return stream;
    } catch (e) {
      if (!signal?.aborted) traceNote(this.id, `hoster: ${(e as Error).message}`);
      return null;
    }
  }

  /** The stream of the wanted language, with the other languages of the title as audio choices. */
  private async streamOf(all: Release[], languageCode: string | undefined, signal?: AbortSignal): Promise<ExtractedStream | null> {
    // Theatre prints (CAM, TS, PreDVD...) are never played or offered as another language.
    const releases = all.filter(r => !isTheaterPrint(releaseTail(r)));
    if (releases.length === 0) return null;
    const wanted = languageCode ? LANGUAGE_NAMES[languageCode.toLowerCase()] : undefined;
    const primary = releases.find(r => r.language === wanted) ?? releases[0];
    for (const hoster of HOSTERS) {
      if (signal?.aborted) return null;
      const streams = await Promise.all(releases.map(r => this.resolveRelease(r, hoster, signal)));
      // Start in the wanted language when this player has it, else in the first one it has.
      const primaryIdx = releases.indexOf(primary);
      const winningIdx = streams[primaryIdx] ? primaryIdx : streams.findIndex(Boolean);
      if (winningIdx === -1) continue;
      const stream = streams[winningIdx];
      if (!stream || isPreviewClip(stream.url) || !(await this.probe(stream, signal))) continue;

      const actualLang = releases[winningIdx].language;
      const audios: AudioVariant[] = releases.flatMap((r, i) => {
        const s = streams[i];
        return s && !isPreviewClip(s.url)
          ? [{ label: r.language, language: r.language, url: s.url, ...(s.headers ? { headers: s.headers } : {}) }]
          : [];
      });
      return {
        ...stream,
        // Each language is its own release on the site, so the playing one's language is known.
        languages: [actualLang],
        releaseName: releaseTail(releases[winningIdx]),
        audios: audios.length > 0 ? audios : [{ label: actualLang, language: actualLang, url: stream.url, ...(stream.headers ? { headers: stream.headers } : {}) }]
      };
    }
    // None of the known players: whatever link of the wanted language resolves, without audio choices.
    for (const link of (await this.playerLinks(primary, signal)).filter(l => !HOSTERS.some(h => h.match.test(l))).slice(0, 3)) {
      if (signal?.aborted) return null;
      const stream = await this.resolveFromPage(link, { referer: primary.url, maxDepth: 2, maxPages: 3, signal, timeoutMs: HOSTER_TIMEOUT_MS })
        .catch(e => { if (!signal?.aborted) traceNote(this.id, `hoster: ${(e as Error).message}`); return null; });
      if (stream && !isPreviewClip(stream.url) && (await this.probe(stream, signal))) {
        return {
          ...stream,
          languages: [primary.language],
          releaseName: releaseTail(primary),
          audios: [{ label: primary.language, language: primary.language, url: stream.url, ...(stream.headers ? { headers: stream.headers } : {}) }]
        };
      }
    }
    if (!signal?.aborted) traceNote(this.id, 'no playable hoster link');
    return null;
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const { id, type, season = 1, episode = 1, signal } = params;
    if (signal?.aborted) return null;

    // "Kalki 2898 AD (2024)": the year may only be in the title.
    const title = (params.title ?? '').replace(/\s*\((?:19|20)\d\d\)\s*$/, '').trim();
    const year = params.year ?? (parseInt(params.title?.match(/\(((?:19|20)\d\d)\)\s*$/)?.[1] ?? '', 10) || undefined);

    // The site lists films; series go to the embed below.
    if (title && type === 'movie') {
      try {
        const releases = await this.findReleases(title, year, params.language, signal);
        const stream = releases.length ? await this.streamOf(releases, params.language, signal) : null;
        if (stream) return { ...stream, serverId: this.id, serverName: this.name };
      } catch (e) {
        if (!signal?.aborted) traceNote(this.id, (e as Error).message);
      }
    }
    if (signal?.aborted) return null;

    return this.embed(type === 'tv' ? `https://vidsrc.to/embed/tv/${id}/${season}/${episode}` : `https://vidsrc.to/embed/movie/${id}`);
  }
}

/**
 * What the release address says after the film's name and year ("hdrip-telugu-dubbed", "camrip-tamil"):
 * its print. The film's own name is left out, so a title word never reads as a print.
 */
function releaseTail(r: Release): string {
  let slug = '';
  try { slug = new URL(r.url).pathname.split('/').filter(Boolean)[0] ?? ''; } catch { return r.language; }
  const tail = slug.toLowerCase().split(`${r.name}-${r.year}-`)[1] ?? r.language;
  return tail.replace(/-\d+\.html$/, '').replace(/-/g, ' ');
}
