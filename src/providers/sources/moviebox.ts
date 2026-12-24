// moviebox.ts - MovieBox (aoneroom's web API): a large catalog where each dub is its own title
// ("Salaar [Hindi]", "Salaar [Telugu]"), served as MP4 files. Flow learned from CSX CineStream
// (GPLv3, read only); our own implementation.
//   1. POST /wefeed-h5-bff/web/subject/search { keyword, subjectType: 1 film | 2 series } -> items
//   2. GET  /wefeed-h5-bff/web/subject/detail?subjectId=..   -> subject.detailPath
//   3. GET  /wefeed-h5-bff/web/subject/download?subjectId=..[&se=&ep=] -> downloads [{ url, resolution }], captions
// The API answers with an empty catalog in some regions (seen from a US network on 2026-12-21).
import { BaseExtractor, NotJsonError } from './base.ts';
import type { AudioVariant, ExtractedStream, ExtractorSubtitle, ExtractParams, QualityVariant, SourceManifest } from '../core/types.ts';
import { hostLimiter, RateLimitedError } from '../core/hostLimiter.ts';
import { LANGUAGE_NAMES, languageName } from '../core/language.ts';
import { isTheaterPrint } from '../core/printClassifier.ts';
import { restingNote, traceNote } from '../core/trace.ts';
import { matchConfidence, MIN_CONFIDENCE } from './idMapper.ts';

const API = 'https://h5.aoneroom.com';
const PLAYER = 'https://fmoviesunblocked.net';
const TIMEOUT_MS = 5000;
const HEADERS = { Accept: 'application/json', 'X-Client-Info': '{"timezone":"Asia/Kolkata"}', Referer: API };

function configureLimit(baseUrl: string): void {
  try { hostLimiter.configure(new URL(baseUrl).hostname, { rps: 1.5, burst: 3 }); } catch { /* invalid URL */ }
}
configureLimit(API);

interface Item { subjectId?: string; title?: string; releaseDate?: string }
interface Wrapped<T> { code?: number; data?: T & { data?: T } }
interface Download { url?: string; resolution?: number }
interface Caption { url?: string; lan?: string; lanName?: string }

export interface BoxTitle { id: string; language: string; year?: number }

/** Unwraps { data: { data: x } } and { data: x }. */
function unwrap<T>(w: Wrapped<T> | undefined): T | undefined {
  return (w?.data?.data ?? w?.data) as T | undefined;
}

// ---- pure (tested) ----------------------------------------------------------------------

/** "Salaar [Telugu] S1" -> its title and dub language ("Original" when unmarked). */
export function splitTitle(raw: string): { title: string; language: string } {
  const stripMeta = (s: string) => s
    .replace(/(?:\s+(?:Season\s*\d+(?:\s*-\s*(?:Season\s*)?\d+)?|S\d+(?:-S?\d+)*)|\s*\((?:19|20)\d\d\))+$/i, '')
    .trim();
  const t = stripMeta(raw);
  const m = t.match(/^(.*?)\s*\[([^\]]+)\]$/);
  return m ? { title: stripMeta(m[1]), language: languageName(m[2]) ?? m[2].trim() } : { title: t, language: 'Original' };
}

/** The title's entries (one per dub) among the search items. */
export function titlesFor(items: Item[] | undefined, ref: { type: 'movie' | 'tv'; title?: string; originalTitle?: string; year?: number }): BoxTitle[] {
  const out: BoxTitle[] = [];
  for (const it of items ?? []) {
    if (!it.subjectId || !it.title || isTheaterPrint(it.title)) continue;
    const { title, language } = splitTitle(it.title);
    const year = Number(it.releaseDate?.slice(0, 4)) || undefined;
    const c = matchConfidence({ siteId: it.subjectId, title, type: ref.type, year }, { tmdbId: 0, ...ref });
    if (c >= MIN_CONFIDENCE && !out.some(o => o.language === language)) out.push({ id: it.subjectId, language, year });
  }
  return out;
}

// ---- the source -------------------------------------------------------------------------

export class MovieBoxExtractor extends BaseExtractor {
  id = 'moviebox';
  name = 'MovieBox';
  mainUrl = API;
  manifest = {
    idKind: 'search', costHint: 'multi-hop', priorMs: 4000, trust: 'scraper',
    strongFor: { languages: ['hi', 'te', 'ta', 'ml', 'kn'] }, linkTtlMs: 30 * 60_000,
    // Its search answers 429 (and stays closed for minutes) to more than one lookup at a time.
    maxConcurrent: 1
  } satisfies SourceManifest;

  applyConfig(override: { mainUrl?: string; mirrors?: string[] }): void {
    super.applyConfig(override);
    if (override.mainUrl) configureLimit(this.mainUrl);
  }

  private async postSearch(base: string, keyword: string, type: 'movie' | 'tv', signal?: AbortSignal): Promise<Wrapped<{ items?: Item[] }>> {
    const url = `${base}/wefeed-h5-bff/web/subject/search`;
    const body = await this.httpPostJson(url, { keyword, page: 1, perPage: 24, subjectType: type === 'tv' ? 2 : 1 }, HEADERS, { signal, timeoutMs: TIMEOUT_MS });
    try {
      return JSON.parse(body) as Wrapped<{ items?: Item[] }>;
    } catch {
      let host = '?';
      try { host = new URL(url).hostname; } catch { /* keep '?' */ }
      throw new NotJsonError(host, body);
    }
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const { type, season = 1, episode = 1, signal } = params;
    if (!params.title || signal?.aborted) return null;
    const base = this.mainUrl.replace(/\/+$/, '');
    if (hostLimiter.isClosed(base)) { traceNote(this.id, restingNote('api', hostLimiter.closedForMs(base))); throw new RateLimitedError(new URL(base).hostname, 'closed'); }

    const queries = [...new Set([params.title, params.originalTitle].filter((q): q is string => Boolean(q?.trim())))];
    let titles: BoxTitle[] = [];
    for (const keyword of queries) {
      if (signal?.aborted) return null;
      const search = await this.postSearch(base, keyword, type, signal);
      titles = titlesFor(unwrap(search)?.items, { type, title: params.title, originalTitle: params.originalTitle, year: params.year });
      if (titles.length) break;
    }
    if (!titles.length) { traceNote(this.id, 'not in the catalog (or none in this region)'); return null; }

    const wanted = params.language ? LANGUAGE_NAMES[params.language] : undefined;
    const ordered = [...titles.filter(t => t.language === wanted), ...titles.filter(t => t.language !== wanted)].slice(0, 5);
    const files = await Promise.all(ordered.map(t => this.files(base, t, type === 'tv' ? { season, episode } : undefined, signal).catch(e => {
      if (signal?.aborted) throw e;
      return null;
    })));
    const mainIdx = files.findIndex(f => f && f.renditions.length);
    if (mainIdx === -1) { traceNote(this.id, 'no files'); return null; }
    const main = files[mainIdx]!;
    const headers = { Referer: `${PLAYER}/`, Origin: PLAYER };
    const language = ordered[mainIdx].language;

    let pickedIdx = -1;
    for (let i = 0; i < main.renditions.length; i++) {
      if (signal?.aborted) return null;
      if (await this.probe({ url: main.renditions[i].url, format: 'mp4', headers }, signal)) {
        pickedIdx = i;
        break;
      }
    }
    if (pickedIdx === -1) { traceNote(this.id, 'file did not load'); return null; }
    const renditions = main.renditions.slice(pickedIdx);
    const stream: ExtractedStream = {
      url: renditions[0].url, format: 'mp4', quality: renditions[0].quality, headers,
      qualities: renditions.length > 1 ? renditions : undefined, subtitles: main.subtitles.length ? main.subtitles : undefined,
      languages: language !== 'Original' ? [language] : undefined,
      revalidateAfterMs: this.manifest.linkTtlMs, serverId: this.id, serverName: this.name
    };
    stream.audios = ordered.flatMap((t, i): AudioVariant[] => {
      const list = i === mainIdx ? renditions : files[i]?.renditions;
      return list?.length && t.language !== 'Original'
        ? [{ label: t.language, language: t.language, url: list[0].url, qualities: list, headers }]
        : [];
    });
    if (!stream.audios.length) delete stream.audios;
    return stream;
  }

  private async files(base: string, t: BoxTitle, ep: { season: number; episode: number } | undefined, signal?: AbortSignal): Promise<{ renditions: QualityVariant[]; subtitles: ExtractorSubtitle[] }> {
    const q = new URLSearchParams({ subjectId: t.id });
    if (ep) { q.set('se', String(ep.season)); q.set('ep', String(ep.episode)); }
    const answer = unwrap(await this.httpGetJson<Wrapped<{ downloads?: Download[]; captions?: Caption[] }>>(`${base}/wefeed-h5-bff/web/subject/download?${q}`, {
      ...HEADERS, Referer: `${PLAYER}/spa/videoPlayPage/movies/?id=${t.id}&type=/movie/detail`, Origin: PLAYER
    }, { signal, timeoutMs: TIMEOUT_MS }));
    const renditions = (answer?.downloads ?? [])
      .filter((d): d is Download & { url: string } => typeof d.url === 'string' && /^https:\/\//.test(d.url))
      .sort((a, b) => Math.abs((a.resolution ?? 0) - 720) - Math.abs((b.resolution ?? 0) - 720))
      .map(d => ({ quality: d.resolution ? `${d.resolution}p` : 'auto', url: d.url }));
    const subtitles = (answer?.captions ?? []).flatMap((c): ExtractorSubtitle[] => (c.url && /^https:\/\//.test(c.url) ? [{ url: c.url, lang: c.lan || 'und', label: c.lanName || c.lan || 'Subtitle' }] : []));
    return { renditions, subtitles };
  }
}
