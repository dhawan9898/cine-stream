// subtitles.ts - External subtitles for a TMDB title, looked up by IMDb id
// from the public OpenSubtitles Stremio addon (no API key). Never throws.
import type { ExtractorSubtitle } from '../core/types.ts';
import { http } from '../core/http.ts';
import { imdbIdOf } from '../core/externalIds.ts';

const ADDON = 'https://opensubtitles-v3.strem.io/subtitles';
const TIMEOUT_MS = 5000;
const MAX_PER_LANGUAGE = 2;

// Languages offered, in menu order (ISO 639-2 codes used by the addon).
const LANGUAGES: Array<[string, string]> = [
  ['eng', 'English'], ['hin', 'Hindi'], ['tel', 'Telugu'], ['tam', 'Tamil'],
  ['mal', 'Malayalam'], ['kan', 'Kannada'], ['fre', 'French'], ['spa', 'Spanish'],
  ['ara', 'Arabic'], ['por', 'Portuguese'], ['ger', 'German']
];

const LANG_ALIASES: Record<string, string> = {
  en: 'eng', hi: 'hin', te: 'tel', ta: 'tam', ml: 'mal', kn: 'kan',
  fr: 'fre', fra: 'fre', es: 'spa', ar: 'ara', pt: 'por', de: 'ger', deu: 'ger'
};

function normalizeLang(lang: string | undefined): string {
  const base = (lang ?? '').trim().toLowerCase().split(/[-_]/)[0];
  return LANG_ALIASES[base] ?? base;
}

function isHttpsUrl(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

function subtitleMimeType(url: string): string {
  try {
    const pathname = new URL(url).pathname.toLowerCase();
    if (pathname.endsWith('.vtt')) return 'text/vtt';
    if (pathname.endsWith('.ass') || pathname.endsWith('.ssa')) return 'text/x-ssa';
  } catch { /* fallback below */ }
  return 'application/x-subrip';
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T | null> {
  try {
    // Plain cross-origin JSON APIs: no extra headers (a CORS preflight would only slow them down).
    return await http.json<T>(url, { bare: true, headers: {}, timeoutMs: TIMEOUT_MS, signal });
  } catch {
    return null;
  }
}

export async function fetchSubtitles(params: {
  id: number; type: 'movie' | 'tv'; season?: number; episode?: number;
}, signal?: AbortSignal): Promise<ExtractorSubtitle[]> {
  try {
    if (signal?.aborted) return [];
    const imdb = await imdbIdOf(params.id, params.type, signal);
    if (!imdb || signal?.aborted) return [];
    const path = params.type === 'tv'
      ? `series/${imdb}:${params.season ?? 1}:${params.episode ?? 1}`
      : `movie/${imdb}`;
    const data = await getJson<{ subtitles?: Array<{ url?: string; lang?: string }> }>(`${ADDON}/${path}.json`, signal);
    const list = data?.subtitles ?? [];
    const out: ExtractorSubtitle[] = [];
    const seenUrls = new Set<string>();
    for (const [code, name] of LANGUAGES) {
      const picked: string[] = [];
      for (const s of list) {
        if (picked.length >= MAX_PER_LANGUAGE) break;
        if (!isHttpsUrl(s?.url) || normalizeLang(s.lang) !== code || seenUrls.has(s.url)) continue;
        seenUrls.add(s.url);
        picked.push(s.url);
      }
      picked.forEach((url, i) => {
        out.push({
          url,
          lang: code,
          label: i === 0 ? name : `${name} ${i + 1}`,
          mimeType: subtitleMimeType(url)
        });
      });
    }
    return out;
  } catch {
    return [];
  }
}
