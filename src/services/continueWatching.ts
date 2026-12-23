// continueWatching.ts - What Continue Watching offers. A finished film leaves the row, and a finished
// episode gives way to the next one (in the next season too). History itself is not changed.
import { isEpisodeFinished, type WatchHistoryItem } from './historyService.ts';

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
