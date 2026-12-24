// The server picked by hand for a show, kept for its next episodes.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => { mem.set(k, v); },
  removeItem: (k: string) => { mem.delete(k); }
};
const { forgetServerPick, rememberServerPick, serverPickFor } = await import('./serverPicks.ts');

beforeEach(() => mem.clear());

const show = { type: 'tv' as const, id: 66732 };

test('a pick is kept per show and the latest one wins', () => {
  assert.equal(serverPickFor(show), undefined);
  rememberServerPick(show, 'vidrock');
  rememberServerPick(show, 'movy');
  assert.equal(serverPickFor(show), 'movy');
  assert.equal(serverPickFor({ type: 'movie', id: 66732 }), undefined, 'a movie with the same id is another title');
});

test('a failed server stops being the pick; another server failing does not', () => {
  rememberServerPick(show, 'movy');
  forgetServerPick(show, 'vidrock');
  assert.equal(serverPickFor(show), 'movy');
  forgetServerPick(show, 'movy');
  assert.equal(serverPickFor(show), undefined);
});

test('an old pick expires', () => {
  rememberServerPick(show, 'movy', 0);
  assert.equal(serverPickFor(show, 1000), 'movy');
  assert.equal(serverPickFor(show, 61 * 24 * 60 * 60 * 1000), undefined);
});

test('malformed entries are ignored and expired entries are pruned on write', () => {
  const now = Date.now();
  const expiredAt = now - 61 * 24 * 60 * 60 * 1000;
  mem.set('cinestream_server_picks_v1', JSON.stringify({
    'tv|1': { serverId: 'valid', at: now },
    'tv|2': { serverId: 'expired', at: expiredAt },
    'tv|3': { serverId: 123, at: now },
    'tv|4': { serverId: 'nan', at: 'nope' },
    'tv|5': { serverId: '', at: now },
    'tv|6': null
  }));
  assert.equal(serverPickFor({ type: 'tv', id: 1 }, now), 'valid');
  assert.equal(serverPickFor({ type: 'tv', id: 3 }, now), undefined);
  assert.equal(serverPickFor({ type: 'tv', id: 4 }, now), undefined);
  assert.equal(serverPickFor({ type: 'tv', id: 5 }, now), undefined);
  rememberServerPick({ type: 'tv', id: 7 }, 'fresh', now);
  const raw = JSON.parse(mem.get('cinestream_server_picks_v1')!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(raw).sort(), ['tv|1', 'tv|7']);
});
