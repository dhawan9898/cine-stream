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
 * Whether the start language may come from another provider's release: when the viewer chose the
 * language, or for the Telugu default of a regional title. The English default of other titles never
 * swaps the elected (best quality) stream for another provider's copy.
 */
export function mayUseOtherSourceAudio(preferred: string | undefined, titleLanguage: string | undefined): boolean {
  return Boolean(preferred) || defaultAudioLanguage(titleLanguage) === 'te';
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
