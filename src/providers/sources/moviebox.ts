// moviebox.ts - MovieBox (aoneroom's web API): a large catalog where each dub is its own title
// ("Salaar [Hindi]", "Salaar [Telugu]"), served as MP4 files. Flow learned from CSX CineStream
// (GPLv3, read only); our own implementation.
//   1. POST /wefeed-h5-bff/web/subject/search { keyword, subjectType: 1 film | 2 series } -> items
//   2. GET  /wefeed-h5-bff/web/subject/detail?subjectId=..   -> subject.detailPath
//   3. GET  /wefeed-h5-bff/web/subject/download?subjectId=..[&se=&ep=] -> downloads [{ url, resolution }], captions
// The API answers with an empty catalog in some regions (seen from a US network on 2026-12-21).
import { BaseExtractor } from './base.ts';
import type { AudioVariant, ExtractedStream, ExtractorSubtitle, ExtractParams, QualityVariant, SourceManifest } from '../core/types.ts';
import { LANGUAGE_NAMES, languageName } from '../core/language.ts';
import { traceNote } from '../core/trace.ts';
import { matchConfidence, MIN_CONFIDENCE } from './idMapper.ts';

const API = 'https://h5.aoneroom.com';
const PLAYER = 'https://fmoviesunblocked.net';
const TIMEOUT_MS = 5000;
const HEADERS = { Accept: 'application/json', 'X-Client-Info': '{"timezone":"Asia/Kolkata"}', Referer: API };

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
  const t = raw.replace(/\s+S\d+(?:-S?\d+)*$/i, '').trim();
  const m = t.match(/^(.*?)\s*\[([^\]]+)\]$/);
  return m ? { title: m[1].trim(), language: languageName(m[2]) ?? m[2].trim() } : { title: t, language: 'Original' };
}

/** The title's entries (one per dub) among the search items. */
export function titlesFor(items: Item[] | undefined, ref: { type: 'movie' | 'tv'; title?: string; originalTitle?: string; year?: number }): BoxTitle[] {
  const out: BoxTitle[] = [];
  for (const it of items ?? []) {
    if (!it.subjectId || !it.title) continue;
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

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const { type, season = 1, episode = 1, signal } = params;
    if (!params.title) return null;
    const base = this.mainUrl.replace(/\/+$/, '');
    const search = JSON.parse(await this.httpPostJson(`${base}/wefeed-h5-bff/web/subject/search`,
      { keyword: params.title, page: 1, perPage: 24, subjectType: type === 'tv' ? 2 : 1 }, HEADERS, { signal, timeoutMs: TIMEOUT_MS })) as Wrapped<{ items?: Item[] }>;
    const titles = titlesFor(unwrap(search)?.items, { type, title: params.title, originalTitle: params.originalTitle, year: params.year });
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
    const stream: ExtractedStream = {
      url: main.renditions[0].url, format: 'mp4', quality: main.renditions[0].quality, headers,
      qualities: main.renditions.length > 1 ? main.renditions : undefined, subtitles: main.subtitles.length ? main.subtitles : undefined,
      languages: language !== 'Original' ? [language] : undefined,
      revalidateAfterMs: this.manifest.linkTtlMs, serverId: this.id, serverName: this.name
    };
    if (!(await this.probe(stream, signal))) { traceNote(this.id, 'file did not load'); return null; }
    stream.audios = ordered.flatMap((t, i): AudioVariant[] => (files[i]?.renditions.length && t.language !== 'Original'
      ? [{ label: t.language, language: t.language, url: files[i]!.renditions[0].url, qualities: files[i]!.renditions, headers }] : []));
    if (!stream.audios.length) delete stream.audios;
    return stream;
  }

  private async files(base: string, t: BoxTitle, ep: { season: number; episode: number } | undefined, signal?: AbortSignal): Promise<{ renditions: QualityVariant[]; subtitles: ExtractorSubtitle[] }> {
    const detail = unwrap(await this.httpGetJson<Wrapped<{ subject?: { detailPath?: string } }>>(`${base}/wefeed-h5-bff/web/subject/detail?subjectId=${encodeURIComponent(t.id)}`, HEADERS, { signal, timeoutMs: TIMEOUT_MS }));
    const path = detail?.subject?.detailPath ?? '';
    const q = new URLSearchParams({ subjectId: t.id });
    if (ep) { q.set('se', String(ep.season)); q.set('ep', String(ep.episode)); }
    const answer = unwrap(await this.httpGetJson<Wrapped<{ downloads?: Download[]; captions?: Caption[] }>>(`${base}/wefeed-h5-bff/web/subject/download?${q}`, {
      ...HEADERS, Referer: `${PLAYER}/spa/videoPlayPage/movies/${path}?id=${t.id}&type=/movie/detail`, Origin: PLAYER
    }, { signal, timeoutMs: TIMEOUT_MS }));
    const renditions = (answer?.downloads ?? [])
      .filter((d): d is Download & { url: string } => typeof d.url === 'string' && /^https:\/\//.test(d.url))
      .sort((a, b) => Math.abs((a.resolution ?? 0) - 720) - Math.abs((b.resolution ?? 0) - 720))
      .map(d => ({ quality: d.resolution ? `${d.resolution}p` : 'auto', url: d.url }));
    const subtitles = (answer?.captions ?? []).flatMap((c): ExtractorSubtitle[] => (c.url && /^https:\/\//.test(c.url) ? [{ url: c.url, lang: c.lan || 'und', label: c.lanName || c.lan || 'Subtitle' }] : []));
    return { renditions, subtitles };
  }
}
