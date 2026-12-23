import { test } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); }, key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; }
};
const { MAX_AGE_MS, filmsFor, findYouTubeFilms, parseYouTubeIndex, saveYouTubePosition, youTubePosition } = await import('./youtubeIndex.ts');

const raw = () => ({
  version: 1, generatedAt: Date.now(), channels: { UC1: 'Goldmines' },
  movies: { 10: [
    { v: 'aaaaaaaaaaa', c: 'UC1', l: 'hi', m: 140 },
    { v: 'bbbbbbbbbbb', c: 'UC1', l: 'te', m: 150 },
    { v: 'ccccccccccc', c: 'UC1', l: 'ta', m: 150, b: ['IN'] },
    { v: 'ddddddddddd', c: 'UC1', l: 'ta', m: 150, a: ['US'] },
    { v: '"><script>', c: 'UC1', l: 'hi', m: 140 },
    { v: 'eeeeeeeeeee', c: 'UNKNOWN', l: 'hi', m: 140 }
  ] }
});

test('lists what plays in the region, the original language first', () => {
  const index = parseYouTubeIndex(raw())!;
  assert.deepEqual(filmsFor(index, 10, 'IN', 'te').map(f => f.videoId), ['bbbbbbbbbbb', 'aaaaaaaaaaa']);
  assert.equal(filmsFor(index, 10, 'US', 'te').length, 4);
  assert.deepEqual(filmsFor(index, 11, 'IN'), []);
});

test('a list older than 30 days is not used, and a bad file is refused', () => {
  const index = parseYouTubeIndex(raw())!;
  assert.deepEqual(filmsFor(index, 10, 'IN', 'te', index.generatedAt + MAX_AGE_MS + 1), []);
  assert.equal(parseYouTubeIndex({ version: 2 }), null);
  assert.equal(parseYouTubeIndex('<html>'), null);
});

test('downloads once for several titles; no address means no films', async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify(raw())); }) as typeof fetch;
  assert.deepEqual(await findYouTubeFilms(10, 'IN', 'te', undefined), []);
  const [a, b] = await Promise.all([findYouTubeFilms(10, 'IN', 'te', 'https://x.test/i.json'), findYouTubeFilms(11, 'IN', 'te', 'https://x.test/i.json')]);
  assert.equal(a.length, 2);
  assert.equal(b.length, 0);
  await findYouTubeFilms(10, 'IN', 'te', 'https://x.test/i.json');
  assert.equal(calls, 1);
});

test('remembers where the viewer stopped, not the opening or the credits', () => {
  saveYouTubePosition('aaaaaaaaaaa', 30, 6000);
  assert.equal(youTubePosition('aaaaaaaaaaa'), 0);
  saveYouTubePosition('aaaaaaaaaaa', 1234.5, 6000);
  assert.equal(youTubePosition('aaaaaaaaaaa'), 1234);
  saveYouTubePosition('aaaaaaaaaaa', 5990, 6000);
  assert.equal(youTubePosition('aaaaaaaaaaa'), 0);
});
