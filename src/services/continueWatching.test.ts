import { test } from 'node:test';
import assert from 'node:assert/strict';
import { continueEntries, continueKey, nextEpisodeAfter, type EpisodeSource } from './continueWatching.ts';
import type { WatchHistoryItem } from './historyService.ts';
import type { EpisodeItem } from './tmdb.ts';

const eps = (season: number, ...numbers: number[]) => numbers.map(n => ({ id: season * 100 + n, seasonNumber: season, episodeNumber: n }) as EpisodeItem);
const show: EpisodeSource = {
  episodes: async season => (season === 1 ? eps(1, 1, 2) : season === 2 ? eps(2, 3, 4) : []),
  seasons: async () => [1, 2]
};
const entry = (over: Partial<WatchHistoryItem>): WatchHistoryItem =>
  ({ id: 1, type: 'tv', title: 'T', poster: '', backdrop: '', season: 1, episode: 1, progressPercent: 50, lastWatchedAt: 1, ...over });

test('the next episode, into the next season, then none', async () => {
  assert.deepEqual((await nextEpisodeAfter(show, 1, 1))?.episode, 2);
  // Seasons that number on from the one before start at their own first episode.
  const over = await nextEpisodeAfter(show, 1, 2);
  assert.deepEqual([over?.season, over?.episode], [2, 3]);
  assert.equal(await nextEpisodeAfter(show, 2, 4), null);
});

test('finished films leave the row and finished episodes move on', () => {
  const film = entry({ id: 2, type: 'movie', progressPercent: 97 });
  const half = entry({ id: 3, type: 'movie', progressPercent: 50 });
  const done = entry({ progressPercent: 98 });
  const last = entry({ id: 4, progressPercent: 98 });
  const next = { [continueKey(done)]: { season: 1, episode: 2 }, [continueKey(last)]: null };
  assert.deepEqual(continueEntries([film, half, done, last], next).map(e => [e.item.id, e.episode, e.upNext]), [[3, 1, false], [1, 2, true]]);
  // Not looked up yet (or offline): the show stays where it was.
  assert.deepEqual(continueEntries([done], {}).map(e => [e.episode, e.upNext]), [[1, false]]);
});
