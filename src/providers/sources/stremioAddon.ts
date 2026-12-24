// stremioAddon.ts - Speaks the open Stremio Addon HTTP protocol (MIT, stremio-addon-sdk):
//   GET {base}/stream/{movie|series}/{imdbId}[:season:episode].json
// Lets users connect any community or self-hosted direct-stream addon (e.g. EinthusanTV,
// DesiStremio, MediaFusion, tamilstream-addon, Asian drama addons, CinePro Core) via
// `stremioAddons` in provider config. Direct https streams only; torrents/magnets and theatre
// prints (CAM/TS/PreDVD) are skipped.
import { BaseExtractor, NotJsonError } from './base.ts';
import type { ExtractedStream, ExtractParams, SourceManifest } from '../core/types.ts';
import { formatOf, toSubtitles } from './common.ts';
import { imdbIdOf } from '../core/externalIds.ts';
import { isRateLimited, HttpError } from '../core/http.ts';
import { isTheaterPrint } from '../core/printClassifier.ts';
import { traceNote } from '../core/trace.ts';
import type { StremioAddonSpec } from '../core/providerConfig.ts';

const TIMEOUT_MS = 4500;
const MAX_STREAMS = 8;

interface StremioStreamItem {
  name?: string;
  title?: string;
  description?: string;
  url?: string;
  infoHash?: string;
  externalUrl?: string;
  subtitles?: Array<{ url?: string; lang?: string }>;
  behaviorHints?: {
    proxyHeaders?: { request?: Record<string, string> };
    filename?: string;
  };
}

interface StremioStreamResponse {
  streams?: StremioStreamItem[];
}

const LANG_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/\btelugu\b|\btel\b|తెలుగు/i, 'Telugu'],
  [/\btamil\b|\btam\b|தமிழ்/i, 'Tamil'],
  [/\bhindi\b|\bhin\b|हिन्दी/i, 'Hindi'],
  [/\bmalayalam\b|\bmal\b|മലയാളം/i, 'Malayalam'],
  [/\bkannada\b|\bkan\b|ಕನ್ನಡ/i, 'Kannada'],
  [/\bbengali\b|\bbangla\b|\bben\b/i, 'Bengali'],
  [/\bmarathi\b|\bmar\b/i, 'Marathi'],
  [/\bpunjabi\b|\bpan\b/i, 'Punjabi'],
  [/\bgujarati\b|\bguj\b/i, 'Gujarati'],
  [/\benglish\b|\beng\b|\beng[\s.-]*dub(?:bed)?\b/i, 'English'],
  [/\bkorean\b|\bkor\b|한국어/i, 'Korean']
];

const QUALITY_RE = /\b(2160p|4k|uhd|1440p|2k|1080p|720p|480p|360p)\b/i;
const BAD_HEADER_RE = /^(host|content-length|connection|keep-alive|transfer-encoding|upgrade|te|trailer|proxy-.*)$/i;

/** Extracts recognized audio languages from a Stremio stream label (including English-dubbed Korean & Indian regional). */
export function languagesFromLabel(text: string): string[] {
  const out: string[] = [];
  for (const [re, name] of LANG_PATTERNS) {
    if (re.test(text) && !out.includes(name)) out.push(name);
  }
  return out;
}

/** Extracts normalized quality label (e.g. "1080p", "2160p") from a Stremio stream label. */
export function qualityFromLabel(text: string): string | undefined {
  const m = text.match(QUALITY_RE);
  if (!m) return undefined;
  const q = m[1].toLowerCase();
  if (q === '4k' || q === 'uhd') return '2160p';
  if (q === '2k') return '1440p';
  return q;
}

function cleanRequestHeaders(raw: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw).slice(0, 10)) {
    if (!/^[A-Za-z0-9-]{1,40}$/.test(k) || BAD_HEADER_RE.test(k)) continue;
    if (typeof v === 'string' && v.length <= 400 && !/[\r\n]/.test(v)) out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function stripManifestSuffix(url: string): string {
  return url.replace(/\/manifest\.json(?:[?#].*)?$/i, '').replace(/\/+$/, '');
}

export class StremioAddonSource extends BaseExtractor {
  id: string;
  name: string;
  mainUrl: string;
  manifest: SourceManifest;
  private readonly spec: StremioAddonSpec;

  constructor(spec: StremioAddonSpec) {
    super();
    this.spec = spec;
    this.id = spec.id;
    this.name = spec.name;
    this.mainUrl = stripManifestSuffix(spec.manifestUrl);
    this.manifest = {
      idKind: 'tmdb',
      costHint: 'api',
      priorMs: 2200,
      trust: 'api',
      strongFor: spec.languages?.length ? { languages: spec.languages } : undefined
    };
  }

  async extractAll(params: ExtractParams): Promise<ExtractedStream[]> {
    const { id, type, season = 1, episode = 1, signal } = params;
    if (signal?.aborted || !this.mainUrl) return [];
    const imdb = await imdbIdOf(id, type, signal);
    if (!imdb || signal?.aborted) return [];

    const streamId = type === 'tv' ? `${imdb}:${season}:${episode}` : imdb;
    const url = `${this.mainUrl}/stream/${type === 'tv' ? 'series' : 'movie'}/${encodeURIComponent(streamId)}.json`;

    let data: StremioStreamResponse;
    try {
      data = await this.httpGetJson<StremioStreamResponse>(url, this.spec.headers ?? {}, { signal, timeoutMs: TIMEOUT_MS });
    } catch (e) {
      if (signal?.aborted) return [];
      if (isRateLimited(e)) throw e;
      if (e instanceof HttpError || e instanceof NotJsonError) {
        traceNote(this.id, `addon: ${e.message.slice(0, 80)}`);
        return [];
      }
      throw e;
    }

    const items = Array.isArray(data?.streams) ? data.streams : [];
    const out: ExtractedStream[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (out.length >= MAX_STREAMS) break;
      if (!item || typeof item.url !== 'string' || item.infoHash) continue;
      if (!/^https:\/\//i.test(item.url) || seen.has(item.url)) continue;

      const label = [item.name, item.title, item.description, item.behaviorHints?.filename]
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .join(' ');
      if (isTheaterPrint(label)) continue;

      seen.add(item.url);
      const languages = languagesFromLabel(label);
      const quality = qualityFromLabel(label);
      const headers = cleanRequestHeaders(item.behaviorHints?.proxyHeaders?.request);
      const subtitles = item.subtitles?.length
        ? toSubtitles(item.subtitles.map(s => ({ url: s.url, lang: s.lang })))
        : undefined;

      out.push({
        url: item.url,
        format: formatOf(item.url),
        quality,
        headers,
        subtitles: subtitles?.length ? subtitles : undefined,
        languages: languages.length ? languages : undefined,
        releaseName: label.slice(0, 140) || undefined,
        serverId: this.id,
        serverName: item.name ? `${this.name} (${item.name.replace(/\s+/g, ' ').trim().slice(0, 24)})` : this.name
      });
    }
    if (!out.length) traceNote(this.id, 'no direct https streams');
    return out;
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    return (await this.extractAll(params))[0] ?? null;
  }
}
