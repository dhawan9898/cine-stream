import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextEpisodeAfter, nextInSeason, seasonAfter, type EpisodeSource } from './nextEpisode.ts';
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
  const seasons = [0, 1, 4, 3];
  assert.equal(seasonAfter(seasons, 1), 3);
  assert.equal(seasonAfter(seasons, 4), undefined);
  assert.equal(seasonAfter([], 1), undefined);
  assert.equal(seasonAfter([0], -1), undefined);
});

const eps = (season: number, ...numbers: number[]) => numbers.map(n => ({ id: season * 100 + n, seasonNumber: season, episodeNumber: n }) as EpisodeItem);
const show: EpisodeSource = {
  episodes: async season => (season === 1 ? eps(1, 1, 2) : season === 2 ? eps(2, 3, 4) : []),
  seasons: async () => [1, 2]
};

test('the next episode, into the next season, then none', async () => {
  assert.deepEqual((await nextEpisodeAfter(show, 1, 1))?.episode, 2);
  // Seasons that number on from the one before start at their own first episode.
  const over = await nextEpisodeAfter(show, 1, 2);
  assert.deepEqual([over?.season, over?.episode], [2, 3]);
  assert.equal(await nextEpisodeAfter(show, 2, 4), null);
});

test('a season whose list is missing says nothing about its end', async () => {
  await assert.rejects(nextEpisodeAfter(show, 3, 1));
});
