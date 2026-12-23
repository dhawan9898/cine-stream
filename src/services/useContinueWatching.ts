// useContinueWatching.ts - Looks up the next episode of finished ones for Home's Continue Watching.
import { useEffect, useMemo, useState } from 'react';
import { getMediaDetails, getTVSeasonEpisodes } from './tmdb.ts';
import { isEpisodeFinished, type WatchHistoryItem } from './historyService.ts';
import { continueEntries, continueKey, nextEpisodeAfter, type ContinueEntry, type EpisodeSource } from './continueWatching.ts';

export const tmdbEpisodes = (showId: number): EpisodeSource => ({
  episodes: season => getTVSeasonEpisodes(showId, season),
  seasons: () => getMediaDetails(showId, 'tv').then(d => (d.seasons ?? []).map(s => s.seasonNumber))
});

// `paused`: Home is hidden. Coming back looks again, so a newly aired episode shows up.
export function useContinueWatching(history: WatchHistoryItem[], paused = false): ContinueEntry[] {
  const [next, setNext] = useState<Record<string, { season: number; episode: number } | null>>({});
  const finished = history.filter(h => h.type === 'tv' && h.episode !== undefined && isEpisodeFinished(h));
  const key = finished.map(continueKey).join(',');
  useEffect(() => {
    if (paused) return;
    let cancelled = false;
    for (const h of finished) {
      nextEpisodeAfter(tmdbEpisodes(h.id), h.season ?? 1, h.episode ?? 1)
        .then(found => {
          if (!cancelled) setNext(prev => ({ ...prev, [continueKey(h)]: found && { season: found.season, episode: found.episode } }));
        })
        .catch(() => undefined);
    }
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key covers what was finished
  }, [key, paused]);
  return useMemo(() => continueEntries(history, next), [history, next]);
}
