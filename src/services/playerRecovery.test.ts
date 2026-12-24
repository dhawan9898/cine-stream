import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failedServerOf, nextEpisodeLinkIsAging, retryLoad, NEXT_LINK_RENEW_MS } from './playerRecovery.ts';

test('the next episode link is renewed before the player drops it', () => {
  assert.ok(NEXT_LINK_RENEW_MS < 15 * 60 * 1000);
  assert.equal(nextEpisodeLinkIsAging(1000, 1000 + NEXT_LINK_RENEW_MS - 1), false);
  assert.equal(nextEpisodeLinkIsAging(1000, 1000 + NEXT_LINK_RENEW_MS), true);
  assert.equal(nextEpisodeLinkIsAging(0, NEXT_LINK_RENEW_MS * 10), false); // nothing sent
});

test('a server is only blamed for a stream of the episode asked for', () => {
  const loaded = { season: 1, episode: 2, serverId: 'a' };
  assert.equal(failedServerOf(loaded, { season: 1, episode: 2 }), 'a');
  assert.equal(failedServerOf(loaded, { season: 1, episode: 3 }), undefined);
  assert.equal(failedServerOf(loaded, { season: 2, episode: 2 }), undefined);
  assert.equal(failedServerOf({ serverId: 'm' }), 'm'); // a movie
  assert.equal(failedServerOf(null), undefined);
});

test('a stream whose manifest never loaded is loaded again, a parsed one resumes', () => {
  const calls: string[] = [];
  const hls = { levels: [] as unknown[], startLoad: (p: number) => calls.push(`start ${p}`), loadSource: (u: string) => calls.push(`load ${u}`) };
  retryLoad(hls, 'x.m3u8', 5);
  hls.levels = [{}];
  retryLoad(hls, 'x.m3u8', 5);
  assert.deepEqual(calls, ['load x.m3u8', 'start 5']);
});
