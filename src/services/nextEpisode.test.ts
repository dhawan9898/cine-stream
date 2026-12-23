import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextInSeason, seasonAfter } from './nextEpisode.ts';
import type { EpisodeItem } from './tmdb.ts';

const ep = (season: number, episode: number): EpisodeItem => ({ id: season * 100 + episode, seasonNumber: season, episodeNumber: episode, name: '', overview: '', still: '' });

test('the next episode is the nearest later one of the same season', () => {
  const list = [ep(1, 1), ep(1, 4), ep(1, 2), ep(2, 3)];
  assert.equal(nextInSeason(list, 1, 1)?.episodeNumber, 2);
  assert.equal(nextInSeason(list, 1, 2)?.episodeNumber, 4); // a gap in the numbers is stepped over
  assert.equal(nextInSeason(list, 1, 4), undefined);
  assert.equal(nextInSeason([], 1, 1), undefined);
});

test('the season after is the nearest later one, never the specials', () => {
  const seasons = [{ seasonNumber: 0 }, { seasonNumber: 1 }, { seasonNumber: 4 }, { seasonNumber: 3 }];
  assert.equal(seasonAfter(seasons, 1), 3);
  assert.equal(seasonAfter(seasons, 4), undefined);
  assert.equal(seasonAfter(undefined, 1), undefined);
  assert.equal(seasonAfter([{ seasonNumber: 0 }], -1), undefined);
});
