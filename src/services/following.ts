// following.ts - New episodes of the shows the viewer follows, and the time of day, for Home.
import type { EpisodeRef } from '../providers/cineHypeCore.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface WatchedPoint { season?: number; episode?: number; progressPercent: number }

const after = (a: { season: number; episode: number }, b: { season: number; episode: number }) =>
  a.season > b.season || (a.season === b.season && a.episode > b.episode);

/**
 * The newest aired episode when it is past what the viewer has watched and aired in the last
 * `withinDays` - a real "new episode", not a show they abandoned years ago. Null otherwise.
 */
export function newEpisodeFor(watched: WatchedPoint, last: EpisodeRef | undefined, now = Date.now(), withinDays = 45): EpisodeRef | null {
  if (!last || !watched.season || !watched.episode) return null;
  // Only shows they actually watched (not ones opened and left after a minute).
  if (watched.progressPercent < 5 && watched.episode <= 1 && watched.season <= 1) return null;
  if (!after({ season: last.season, episode: last.episode }, { season: watched.season, episode: watched.episode })) return null;
  if (last.airDate) {
    const aired = Date.parse(last.airDate);
    if (Number.isFinite(aired) && now - aired > withinDays * DAY_MS) return null;
  }
  return last;
}

export type Daypart = 'morning' | 'afternoon' | 'evening' | 'night';

export function daypart(now = new Date()): Daypart {
  const h = now.getHours();
  if (h >= 5 && h < 12) return 'morning';
  if (h >= 12 && h < 17) return 'afternoon';
  if (h >= 17 && h < 23) return 'evening';
  return 'night';
}

/** "Dec 12" for a coming-soon badge (local time); '' when the date is unreadable. */
export function shortDate(iso: string | undefined): string {
  if (!iso) return '';
  const t = Date.parse(`${iso}T12:00:00`);
  if (!Number.isFinite(t)) return '';
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
