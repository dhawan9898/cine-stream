// playerChoices.ts - What the viewer picks in the player's Audio and Subtitles menus is their
// preference from then on: the next server, episode or title starts on it. It is saved as the same
// Preferred Audio / Subtitles setting Settings shows, so there is one place it lives.
import { LANGUAGE_NAMES, languageName } from '../providers/index.ts';
import { saveUserPreferences } from './historyService.ts';

/** The language code ("te") of a menu label ("Telugu", "Hindi + Telugu" is not one language), or undefined. */
export function languageCodeOf(label: string | null | undefined): string | undefined {
  const name = languageName(label);
  if (!name || /[+/,&]/.test(label ?? '')) return undefined;
  return Object.keys(LANGUAGE_NAMES).find(code => LANGUAGE_NAMES[code] === name);
}

/** The viewer picked an audio track. Labels that name no known language ("Track 2") are not saved. */
export function rememberAudioChoice(label: string | null | undefined): void {
  const code = languageCodeOf(label);
  if (code) saveUserPreferences({ audioLanguage: code });
}

/** The viewer picked a subtitle track, or turned subtitles off (null). Unknown languages are not saved. */
export function rememberSubtitleChoice(label: string | null | undefined): void {
  if (label === null) { saveUserPreferences({ subtitleLanguage: '' }); return; }
  const code = languageCodeOf(label);
  if (code) saveUserPreferences({ subtitleLanguage: code });
}
