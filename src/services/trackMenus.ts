// trackMenus.ts - What the web player's Quality and Audio menus list when the stream itself carries
// several renditions or languages (an HLS master playlist), and the height the Default Quality and
// Data Saver settings allow. Pure functions: the player hands in what hls.js parsed.
import { qualityHeight } from 'streamkit/core/quality.ts';
import { LANGUAGE_NAMES, languageName } from '../providers/index.ts';

export interface LevelLike { height?: number; bitrate?: number }
export interface QualityChoice { label: string; height: number; level: number }
export interface AudioTrackLike { name?: string; lang?: string }
export interface AudioChoice { label: string; index: number }

/** "2160p (4K)", "1440p (2K)", "1080p"... */
export function qualityLabel(height: number): string {
  if (height >= 2160) return `${height}p (4K)`;
  if (height >= 1440) return `${height}p (2K)`;
  return `${height}p`;
}

/** One choice per height (its best bitrate), tallest first. Levels without a height are left out. */
export function levelChoices(levels: readonly LevelLike[]): QualityChoice[] {
  const byHeight = new Map<number, { level: number; bitrate: number }>();
  levels.forEach((l, level) => {
    const h = l.height ?? 0;
    if (h <= 0) return;
    const prev = byHeight.get(h);
    if (!prev || (l.bitrate ?? 0) > prev.bitrate) byHeight.set(h, { level, bitrate: l.bitrate ?? 0 });
  });
  return [...byHeight.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([height, v]) => ({ label: qualityLabel(height), height, level: v.level }));
}

/**
 * The highest level index adaptive playback may use under `maxHeight` (hls.js autoLevelCapping), or
 * -1 for no cap. When every level is taller, the smallest one: the stream still plays.
 */
export function capLevelIndex(levels: readonly LevelLike[], maxHeight: number): number {
  if (!maxHeight || levels.length === 0) return -1;
  let best = -1;
  let bestHeight = 0;
  let smallest = 0;
  levels.forEach((l, i) => {
    const h = l.height ?? 0;
    if (h > 0 && h <= maxHeight && h >= bestHeight) { best = i; bestHeight = h; }
    if ((l.height ?? Infinity) < (levels[smallest].height ?? Infinity)) smallest = i;
  });
  return best >= 0 ? best : smallest;
}

/**
 * Each track's language name: its NAME when that names one, else its LANGUAGE code - unless two or more
 * tracks share that code without naming it: encoders leave a default on every track ("hin" on tracks
 * called "aud-1", "aud-2"), and labelling them all Hindi would make the menu lie.
 */
function trackLanguages(tracks: readonly AudioTrackLike[]): Array<string | undefined> {
  const fromName = tracks.map(t => languageName(t.name));
  const fromCode = tracks.map(t => languageName(t.lang));
  return tracks.map((_, i) => {
    if (fromName[i]) return fromName[i];
    const code = fromCode[i];
    if (!code) return undefined;
    const sharing = tracks.filter((_t, j) => (fromName[j] ?? fromCode[j]) === code).length;
    return sharing > 1 ? undefined : code;
  });
}

/** The menu label of an in-stream audio track: its language name when known, else what it calls itself. */
function trackLabel(t: AudioTrackLike, language: string | undefined, index: number): string {
  return language ?? (t.name?.trim() || t.lang?.trim() || `Track ${index + 1}`);
}

export function audioTrackLabel(t: AudioTrackLike, index: number): string {
  return trackLabel(t, languageName(t.name) ?? languageName(t.lang), index);
}

export function audioChoices(tracks: readonly AudioTrackLike[]): AudioChoice[] {
  const languages = trackLanguages(tracks);
  return tracks.map((t, index) => ({ label: trackLabel(t, languages[index], index), index }));
}

/**
 * The index of the track in the first wanted language that has one ("te,hi": Telugu, else Hindi), or
 * -1: the stream's default track then plays.
 */
export function preferredAudioTrack(tracks: readonly AudioTrackLike[], wanted: string | undefined): number {
  const languages = trackLanguages(tracks);
  for (const code of (wanted ?? '').split(',').map(c => c.trim()).filter(Boolean)) {
    const name = languageName(code) ?? LANGUAGE_NAMES[code.toLowerCase()];
    if (!name) continue;
    const i = languages.indexOf(name);
    if (i >= 0) return i;
  }
  return -1;
}

/**
 * The tallest video the settings allow: the Default Quality ("Auto" = none), and 720p while Data
 * Saver is on and the connection is metered. 0 means no cap.
 */
export function maxHeightFor(defaultQuality: string | undefined, dataSaver: boolean, metered: boolean): number {
  const caps = [qualityHeight(defaultQuality), dataSaver && metered ? 720 : 0].filter(h => h > 0);
  return caps.length ? Math.min(...caps) : 0;
}

/** Whether the browser says the connection is metered (mobile data, or the OS's data saver). */
export function isMeteredConnection(): boolean {
  const c = (globalThis.navigator as { connection?: { type?: string; saveData?: boolean } } | undefined)?.connection;
  return Boolean(c && (c.saveData || c.type === 'cellular'));
}
