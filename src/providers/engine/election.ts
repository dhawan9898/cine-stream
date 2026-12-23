// election.ts - Which found stream plays first, and what its audio data honestly says.
//
// One strict order of keys, never a weighted sum:
//
//   1. Print       original (WEB-DL, HDRip, BluRay, the API sources) before theatrical (CAM, TS, PreDVD)
//   2. Language    a stream with the title's language (when known) before one without
//   3. Playback    a provider whose streams keep failing once playing goes after the others
//                  (core/playbackRecord.ts: what the player saw, over several plays)
//   4. Resolution  2160p > 1440p > 1080p > 720p > 480p > less   (unknown counts as 720p)
//   5. Provider    a fixed order (suits the title, trust, expected speed from the manifest, registration)
//
// No lookup-time measurement (speed, which answered first) takes part, so the same streams always
// elect the same winner; the playback record only changes after a whole play or failure. It only
// decides what starts: every server that has the title is listed in the player's Servers tile, each
// with its own audio tracks and qualities, and the viewer can switch.
//
// Language claims are only ever taken from something that says so: the stream's playlist, or a site
// that files each language as its own release. A label is never guessed from the title's language,
// and one file is never listed under several languages (switching between them did nothing).
import type { AudioVariant, ExtractedStream } from '../core/types.ts';
import { LANGUAGE_NAMES, languageName } from '../core/language.ts';
import { printOf } from '../core/printClassifier.ts';
import { heightOf } from '../core/streamCheck.ts';

/** The label of a stream whose language is not known. */
export const UNKNOWN_LANGUAGE_LABEL = 'Default';

const RESOLUTION_CLASSES = [2160, 1440, 1080, 720, 480];
const UNKNOWN_HEIGHT = 720;

export interface ElectionContext {
  /** Display name of the title's original language ("Telugu"), when known. */
  wanted?: string;
  /** Providers whose streams keep failing once playing (see core/playbackRecord.ts). */
  demoted?: (serverId: string | undefined) => boolean;
  /** Fixed provider order (lower first); see ExtractorRegistry#providerOrder. */
  providerOrder: (serverId: string | undefined) => number[];
}

/** The display name of a title's original language ("te" -> "Telugu"), when the app knows it. */
export function wantedLanguage(language: string | undefined): string | undefined {
  return LANGUAGE_NAMES[(language ?? '').toLowerCase().split('-')[0]];
}

export function electionContext(language: string | undefined, rest: Omit<ElectionContext, 'wanted'>): ElectionContext {
  return { ...rest, wanted: wantedLanguage(language) };
}

export function streamHeight(s: ExtractedStream): number | undefined {
  return s.height ?? heightOf(s.quality) ?? heightOf(s.qualities?.map(q => heightOf(q.quality) ?? 0).sort((a, b) => b - a)[0])
    // A rendition playlist named after its height (".../720/index.m3u8", "..._1080p.m3u8").
    ?? heightOf(s.url.match(/[/_-](2160|1440|1080|720|576|480|360)p?(?=[/_.-])/i)?.[1]);
}

/** 2160, 1440, 1080, 720, 480 or 0. */
export function resolutionClass(s: ExtractedStream): number {
  const h = streamHeight(s) ?? UNKNOWN_HEIGHT;
  return RESOLUTION_CLASSES.find(c => h >= c) ?? 0;
}

/** The language names in "Hindi + Telugu", "telugu", "tel"; empty when none is a known language. */
export function namesIn(text: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (text ?? '').split(/\s*[+/,&]\s*/)) {
    const name = languageName(part);
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

function audioEntry(languages: string[], url: string, extra: Partial<AudioVariant> = {}): AudioVariant {
  return {
    ...extra,
    label: languages.length ? languages.join(' + ') : UNKNOWN_LANGUAGE_LABEL,
    language: languages.join(' + '),
    url
  };
}

/**
 * The stream with honest language data: `languages` set from what is known about the file at `url`,
 * and every file listed once in `audios` (several labels on one file become one "Hindi + Telugu" entry:
 * it is a multi-audio file, and the player's own track menu offers its tracks).
 */
export function normalizeLanguages(s: ExtractedStream): ExtractedStream {
  const byUrl = new Map<string, { names: string[]; first: AudioVariant }>();
  for (const a of s.audios ?? []) {
    const names = namesIn(a.language).concat(namesIn(a.label));
    const group = byUrl.get(a.url);
    if (group) {
      for (const n of names) if (!group.names.includes(n)) group.names.push(n);
    } else {
      byUrl.set(a.url, { names: [...new Set(names)], first: a });
    }
  }
  const declared = (s.languages ?? []).map(l => languageName(l)).filter((l): l is string => Boolean(l));
  const languages = [...new Set(declared.length ? declared : byUrl.get(s.url)?.names ?? [])];
  const audios = s.audios
    ? [...byUrl.entries()].map(([url, g]) => {
        const names = url === s.url ? languages : g.names;
        const { label: _l, language: _g, url: _u, ...rest } = g.first;
        return audioEntry(names, url, rest);
      })
    : undefined;
  return { ...s, languages: languages.length ? languages : undefined, audios };
}

/** 0: has the wanted language (or an English title's stream with no language named); 1: not known; 2: only other languages. */
export function languageRank(s: ExtractedStream, wanted: string | undefined): number {
  if (!wanted) return 1;
  const own = s.languages ?? [];
  if (own.includes(wanted)) return 0;
  if ((s.audios ?? []).some(a => namesIn(a.language || a.label).includes(wanted))) return 0;
  // Most sources serve English titles in English without saying so.
  if (own.length === 0) return wanted === 'English' ? 0 : 1;
  return 2;
}

function keys(s: ExtractedStream, ctx: ElectionContext): number[] {
  return [printOf(s) === 'original' ? 0 : 1, languageRank(s, ctx.wanted), ctx.demoted?.(s.serverId) ? 1 : 0, -resolutionClass(s), ...ctx.providerOrder(s.serverId)];
}

export function compareStreams(a: ExtractedStream, b: ExtractedStream, ctx: ElectionContext): number {
  const ka = keys(a, ctx);
  const kb = keys(b, ctx);
  for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
    const d = (ka[i] ?? 0) - (kb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** The winner of the election (stable: the input order never matters). */
export function elect(streams: ExtractedStream[], ctx: ElectionContext): ExtractedStream | null {
  return [...streams].sort((a, b) => compareStreams(a, b, ctx) || a.url.localeCompare(b.url))[0] ?? null;
}

/** A list of free films, each checked to be the right one: 720p from it needs no comparison. */
const CHECKED_LISTS = new Set(['publicdomain']);

/**
 * Nothing found later is worth waiting for: an original print of 1080p or more (unknown height counts)
 * that has the title's language, or is not known to lack it (always, for English titles); or a film from
 * the checked free list in 720p or more.
 */
export function isGoodEnough(s: ExtractedStream, wanted: string | undefined): boolean {
  if (CHECKED_LISTS.has(s.serverId ?? '') && (streamHeight(s) ?? 0) >= 720) return true;
  if (printOf(s) !== 'original' || (streamHeight(s) ?? 1080) < 1080) return false;
  return languageRank(s, wanted) === 0 || !wanted || wanted === 'English';
}
