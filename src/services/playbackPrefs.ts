// playbackPrefs.ts - Applies the viewer's audio / subtitle language and
// data-saver preferences to a resolved stream before it reaches the player.
import { pickPreferredQuality } from 'streamkit/core/quality.ts';
import type { PlayerSubtitle } from '../plugins/exoPlayerPlugin.ts';
import { LANGUAGE_NAMES, type ExtractedStream, type ExtractorSubtitle } from '../providers/index.ts';

export function subtitlesForPlayer(subs: ExtractorSubtitle[] | undefined, preferredLang: string): PlayerSubtitle[] {
  const list = subs ?? [];
  const wanted = preferredLang ? LANGUAGE_NAMES[preferredLang.toLowerCase()]?.toLowerCase() : undefined;
  const matchIdx = wanted
    ? list.findIndex(t => (t.label || '').toLowerCase().startsWith(wanted) || (t.lang || '').toLowerCase() === wanted)
    : -1;
  return list.map((t, i) => ({
    src: t.url,
    label: t.label || t.lang || 'Subtitle',
    // Preferred language on; otherwise only subtitles the stream itself carries.
    default: matchIdx >= 0 ? i === matchIdx : i === 0 && !t.mimeType
  }));
}

// Original languages of Indian titles: these start in Telugu when the stream has a Telugu track.
const INDIAN_LANGUAGES = new Set(['te', 'hi', 'ta', 'ml', 'kn', 'bn', 'mr', 'pa', 'gu', 'or', 'as', 'ur']);

/**
 * The audio language a title starts in when the viewer left "Preferred Audio" on Auto: Telugu for
 * Indian (regional) titles, English for everything else. When the stream has no such track it plays
 * as resolved, usually in the title's original language.
 */
export function defaultAudioLanguage(titleLanguage: string | undefined): string {
  return INDIAN_LANGUAGES.has((titleLanguage || '').toLowerCase().trim()) ? 'te' : 'en';
}

/** The viewer's "Preferred Audio" when set, else the default for the title (see defaultAudioLanguage). */
export function audioLanguageFor(preferred: string | undefined, titleLanguage: string | undefined): string {
  return preferred || defaultAudioLanguage(titleLanguage);
}

/** The other file of this same release that has the wanted language (a "Hindi + Telugu" file matches either), or the stream as resolved. */
export function pickAudio(
  stream: ExtractedStream,
  preferredLang: string
): { url: string; qualities: ExtractedStream['qualities']; headers?: Record<string, string> } {
  const code = (preferredLang || '').toLowerCase().trim();
  const wanted = code ? (LANGUAGE_NAMES[code]?.toLowerCase() || code) : undefined;
  if (!wanted) return { url: stream.url, qualities: stream.qualities };

  // Already playing it (one language, or a multi-audio file that has it among its tracks).
  if (stream.languages?.some(l => l.toLowerCase() === wanted)) return { url: stream.url, qualities: stream.qualities };

  const matches = (a: { label?: string; language?: string }) => {
    const names = `${a.language || ''} + ${a.label || ''}`.toLowerCase().split(/\s*[+/,&]\s*/).map(n => n.trim());
    return names.some(n => n === wanted || n === code || n.startsWith(`${wanted} `) || n.startsWith(`${wanted}(`));
  };
  const variant = stream.audios?.find(matches);
  return variant
    ? { url: variant.url, qualities: variant.qualities, headers: variant.headers }
    : { url: stream.url, qualities: stream.qualities };
}

export interface StartAudio {
  url: string;
  qualities: ExtractedStream['qualities'];
  headers?: Record<string, string>;
  /**
   * Language codes, best first, for the player to pick the file's own audio track by ("te,hi"): the
   * player takes the first one a track has, else the stream's default track.
   */
  languages: string[];
}

/**
 * What playback starts on: the viewer's preferred language (their Settings choice, or the last audio
 * they picked in the player; on Auto, Telugu for Indian titles and English for the rest) when this
 * stream has it - a track of the file, or another file of the same release - else the title's
 * original language the same way, else the stream on its default track. Other servers' files are
 * never swapped in: each server is listed in the Servers tile with its own audio tracks.
 */
export function chooseStartAudio(stream: ExtractedStream, preferred: string | undefined, titleLanguage: string | undefined): StartAudio {
  const first = audioLanguageFor(preferred, titleLanguage);
  const original = (titleLanguage || '').toLowerCase().split('-')[0];
  const order = [...new Set([first, original].filter(Boolean))];
  const own = stream.languages ?? [];
  for (let i = 0; i < order.length; i++) {
    const name = LANGUAGE_NAMES[order[i]];
    if (!name) continue;
    if (own.includes(name)) return { url: stream.url, qualities: stream.qualities, languages: order.slice(i) };
    const picked = pickAudio(stream, order[i]);
    if (picked.url !== stream.url) return { ...picked, languages: order.slice(i) };
  }
  return { url: stream.url, qualities: stream.qualities, languages: order };
}

/** The rendition matching the "Default Quality" preference, when the stream offers it. */
export function applyPreferredQuality(
  picked: { url: string; qualities: ExtractedStream['qualities']; headers?: Record<string, string> },
  defaultQuality: string
): { url: string; qualities: ExtractedStream['qualities']; headers?: Record<string, string> } {
  if (!defaultQuality || defaultQuality === 'Auto') return picked;
  // By height, not by label: sources write "1080", "1080p" or "FHD" for the setting's "1080p".
  const match = pickPreferredQuality(picked.qualities, defaultQuality);
  return match && match.url !== picked.url ? { ...picked, url: match.url } : picked;
}
