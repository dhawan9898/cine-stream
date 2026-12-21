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

async function getJson<T>(url: string): Promise<T | null> {
  try {
    // Plain cross-origin JSON APIs: no extra headers (a CORS preflight would only slow them down).
    return await http.json<T>(url, { bare: true, headers: {}, timeoutMs: TIMEOUT_MS });
  } catch {
    return null;
  }
}

export async function fetchSubtitles(params: {
  id: number; type: 'movie' | 'tv'; season?: number; episode?: number;
}): Promise<ExtractorSubtitle[]> {
  try {
    const imdb = await imdbIdOf(params.id, params.type);
    if (!imdb) return [];
    const path = params.type === 'tv'
      ? `series/${imdb}:${params.season ?? 1}:${params.episode ?? 1}`
      : `movie/${imdb}`;
    const data = await getJson<{ subtitles?: Array<{ url?: string; lang?: string }> }>(`${ADDON}/${path}.json`);
    const list = data?.subtitles ?? [];
    const out: ExtractorSubtitle[] = [];
    for (const [code, name] of LANGUAGES) {
      list.filter(s => s.url && s.lang === code).slice(0, MAX_PER_LANGUAGE).forEach((s, i) => {
        out.push({
          url: s.url!,
          lang: code,
          label: i === 0 ? name : `${name} ${i + 1}`,
          mimeType: 'application/x-subrip'
        });
      });
    }
    return out;
  } catch {
    return [];
  }
}
