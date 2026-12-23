import { test } from 'node:test';
import assert from 'node:assert/strict';
import { continueEntries, continueKey } from './continueWatching.ts';
import type { WatchHistoryItem } from './historyService.ts';

const entry = (over: Partial<WatchHistoryItem>): WatchHistoryItem =>
  ({ id: 1, type: 'tv', title: 'T', poster: '', backdrop: '', season: 1, episode: 1, progressPercent: 50, lastWatchedAt: 1, ...over });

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
