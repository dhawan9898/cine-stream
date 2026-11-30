import test from 'node:test';
import assert from 'node:assert/strict';
import { daypart, newEpisodeFor, shortDate } from './following.ts';

const NOW = Date.parse('2026-11-30T12:00:00Z');
const daysAgo = (n: number) => new Date(NOW - n * 86400000).toISOString().slice(0, 10);

test('a newly aired episode past what was watched counts as new', () => {
  const r = newEpisodeFor({ season: 2, episode: 4, progressPercent: 100 }, { season: 2, episode: 5, airDate: daysAgo(3) }, NOW);
  assert.deepEqual(r && [r.season, r.episode], [2, 5]);
  assert.ok(newEpisodeFor({ season: 1, episode: 8, progressPercent: 90 }, { season: 2, episode: 1, airDate: daysAgo(1) }, NOW));
});

test('caught up, long-aired or barely watched shows are not new', () => {
  assert.equal(newEpisodeFor({ season: 2, episode: 5, progressPercent: 40 }, { season: 2, episode: 5, airDate: daysAgo(1) }, NOW), null);
  assert.equal(newEpisodeFor({ season: 1, episode: 3, progressPercent: 100 }, { season: 3, episode: 9, airDate: daysAgo(400) }, NOW), null);
  assert.equal(newEpisodeFor({ season: 1, episode: 1, progressPercent: 2 }, { season: 1, episode: 2, airDate: daysAgo(1) }, NOW), null);
  assert.equal(newEpisodeFor({ season: 1, episode: 1, progressPercent: 50 }, undefined, NOW), null);
});

test('dayparts and short dates', () => {
  assert.equal(daypart(new Date(2026, 10, 30, 8)), 'morning');
  assert.equal(daypart(new Date(2026, 10, 30, 20)), 'evening');
  assert.equal(daypart(new Date(2026, 10, 30, 2)), 'night');
  assert.ok(shortDate('2026-12-12').length > 0);
  assert.equal(shortDate('nope'), '');
});
