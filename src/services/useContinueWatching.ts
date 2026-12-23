// useContinueWatching.ts - Looks up the next episode of finished ones for Home's Continue Watching.
import { useEffect, useMemo, useState } from 'react';
import { getTVSeasonEpisodes } from './tmdb.ts';
import { episodeAfter } from './nextEpisode.ts';
import { isEpisodeFinished, type WatchHistoryItem } from './historyService.ts';
import { continueEntries, continueKey, type ContinueEntry } from './continueWatching.ts';

// `paused`: Home is hidden. Coming back looks again, so a newly aired episode shows up.
export function useContinueWatching(history: WatchHistoryItem[], paused = false): ContinueEntry[] {
  const [next, setNext] = useState<Record<string, { season: number; episode: number } | null>>({});
  const finished = history.filter(h => h.type === 'tv' && h.episode !== undefined && isEpisodeFinished(h));
  const key = finished.map(continueKey).join(',');
  useEffect(() => {
    if (paused) return;
    let cancelled = false;
    for (const h of finished) {
      const season = h.season ?? 1;
      getTVSeasonEpisodes(h.id, season)
        .then(async list => {
          // A missing list says nothing about the show having ended: leave the entry as it is.
          if (list.length === 0) return;
          const found = await episodeAfter(h.id, season, h.episode ?? 1);
          if (!cancelled) setNext(prev => ({ ...prev, [continueKey(h)]: found ? { season: found.seasonNumber, episode: found.episodeNumber } : null }));
        })
        .catch(() => undefined);
    }
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key covers what was finished
  }, [key, paused]);
  return useMemo(() => continueEntries(history, next), [history, next]);
}
