// continueWatching.ts - What Continue Watching offers. A finished film leaves the row, and a finished
// episode gives way to the next one (in the next season too). History itself is not changed.
import { isEpisodeFinished, type WatchHistoryItem } from './historyService.ts';
import type { EpisodeItem } from './tmdb.ts';

export interface NextEpisode { season: number; episode: number; episodes: EpisodeItem[] }

/** The episode lists of a show: the released episodes of a season, and its released season numbers. */
export interface EpisodeSource {
  episodes: (season: number) => Promise<EpisodeItem[]>;
  seasons: () => Promise<number[]>;
}

/** The released episode after this one, or null when the viewer is caught up. */
export async function nextEpisodeAfter(source: EpisodeSource, season: number, episode: number): Promise<NextEpisode | null> {
  const current = await source.episodes(season);
  // An empty list for a season that was just watched means the data is missing, not that the show ended.
  if (current.length === 0) throw new Error(`No episode list for season ${season}`);
  const following = current.filter(e => e.episodeNumber > episode).sort((a, b) => a.episodeNumber - b.episodeNumber)[0];
  if (following) return { season, episode: following.episodeNumber, episodes: current };
  const later = (await source.seasons()).filter(n => n > season).sort((a, b) => a - b)[0];
  if (later === undefined) return null;
  const episodes = await source.episodes(later);
  return episodes.length > 0 ? { season: later, episode: Math.min(...episodes.map(e => e.episodeNumber)), episodes } : null;
}

export interface ContinueEntry {
  item: WatchHistoryItem;
  season?: number;
  episode?: number;
  /** A new episode to start, not one to resume. */
  upNext: boolean;
}

/** Keys a history entry by where the viewer stopped, so a looked-up answer is not reused after that. */
export const continueKey = (h: WatchHistoryItem) => `${h.type}-${h.id}-${h.season ?? 0}-${h.episode ?? 0}`;

/**
 * The row's entries. `next` holds what was looked up for finished episodes: the next one, or null
 * when there is none. A show not looked up yet (or offline) stays as it was.
 */
export function continueEntries(history: WatchHistoryItem[], next: Record<string, { season: number; episode: number } | null>): ContinueEntry[] {
  return history.flatMap((item): ContinueEntry[] => {
    const same = [{ item, season: item.season, episode: item.episode, upNext: false }];
    if (!isEpisodeFinished(item)) return same;
    if (item.type === 'movie') return [];
    const found = next[continueKey(item)];
    if (found === undefined) return same;
    return found === null ? [] : [{ item, season: found.season, episode: found.episode, upNext: true }];
  });
}
