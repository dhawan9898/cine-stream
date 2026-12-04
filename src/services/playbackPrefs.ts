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

/**
 * The language file matching the preferred audio, or the stream as resolved.
 *
 * A file of the same provider is always fine (another language of the same release). Another
 * provider's file is taken only when `allowOtherSource` - the viewer chose the audio language in
 * Settings: just because a title is Telugu, the elected stream (best print and resolution, see
 * streamElection.ts) must not be swapped for a worse copy from elsewhere; it stays a choice under Audio.
 */
export function pickAudio(
  stream: ExtractedStream,
  preferredLang: string,
  options: { allowOtherSource?: boolean } = {}
): { url: string; qualities: ExtractedStream['qualities']; headers?: Record<string, string> } {
  const { allowOtherSource = true } = options;
  const code = (preferredLang || '').toLowerCase().trim();
  const wanted = code ? (LANGUAGE_NAMES[code]?.toLowerCase() || code) : undefined;
  if (!wanted) return { url: stream.url, qualities: stream.qualities };

  // Already playing it (one language, or a multi-audio file that has it among its tracks).
  if (stream.languages?.some(l => l.toLowerCase() === wanted)) return { url: stream.url, qualities: stream.qualities };

  // "Hindi + Telugu" (a multi-audio file) matches either language.
  const matches = (a: { label?: string; language?: string }) => {
    const names = `${a.language || ''} + ${a.label || ''}`.toLowerCase().split(/\s*[+/,&]\s*/).map(n => n.trim());
    return names.some(n => n === wanted || n === code || n.startsWith(`${wanted} `) || n.startsWith(`${wanted}(`));
  };

  // 1. Same-source matching audio variant
  const sameSourceAudio = stream.audios?.find(a => !a.otherSource && matches(a));
  if (sameSourceAudio) {
    return { url: sameSourceAudio.url, qualities: sameSourceAudio.qualities, headers: sameSourceAudio.headers };
  }

  // 2. Another provider's release in that language (only when the viewer asked for the language)
  const anySourceAudio = allowOtherSource ? stream.audios?.find(matches) : undefined;
  if (anySourceAudio) {
    return { url: anySourceAudio.url, qualities: anySourceAudio.qualities, headers: anySourceAudio.headers };
  }

  return { url: stream.url, qualities: stream.qualities };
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
 * What playback starts on, predictably:
 *   1. the preferred language (Settings > Preferred Audio; on Auto, Telugu for Indian titles and
 *      English for the rest) when the stream has it: a track of the file, or another file of the
 *      same release;
 *   2. else the title's original language, the same way;
 *   3. else the stream as elected, on its default track.
 * Another provider's file is only taken for the preferred language, and only when the viewer chose
 * the language in Settings, or for the Telugu default when the elected stream is known to lack
 * Telugu. An elected stream of unknown language is never swapped for another provider's copy on a
 * guess: it is usually the title's own language, and the elected one is the best print.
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
    const allowOther = i === 0 && (Boolean(preferred) || (first === 'te' && own.length > 0));
    const picked = pickAudio(stream, order[i], { allowOtherSource: allowOther });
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
