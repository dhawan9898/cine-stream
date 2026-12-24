// Unit tests for the TMDB client: key handling, response mapping, and the
// "offline shows the last good list" path. fetch and localStorage are faked.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
  key: (i: number) => [...store.keys()][i] ?? null,
  get length() { return store.size; }
};
// Object.keys(localStorage) is used by the cache code, so mirror entries on the object.
const ls = (globalThis as unknown as { localStorage: Record<string, unknown> }).localStorage;
const origSet = ls.setItem as (k: string, v: string) => void;
const origRemove = ls.removeItem as (k: string) => void;
ls.setItem = (k: string, v: string) => { origSet(k, v); ls[k] = v; };
ls.removeItem = (k: string) => { origRemove(k); delete ls[k]; };

let urls: string[] = [];
let respondWith: () => Promise<Response>;

beforeEach(() => {
  urls = [];
  for (const k of [...store.keys()]) (ls.removeItem as ((k: string) => void) | undefined)?.(k);
  globalThis.fetch = ((url: string) => { urls.push(String(url)); return respondWith(); }) as typeof fetch;
});

const json = (body: unknown, status = 200) =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

test('throws a clear error when the TMDB key is not configured', async () => {
  delete process.env.VITE_TMDB_API_KEY;
  const core = await import('./tmdb.ts?nokey');
  respondWith = () => json({ results: [] });
  await assert.rejects(core.searchMedia('matrix'), (err: unknown) => core.isTmdbKeyMissing(err));
  assert.equal(urls.length, 0, 'must not hit the network without a key');
  assert.equal(core.hasTmdbKey(), false);
  assert.equal(core.catalogErrorText('Check your connection.'), core.TMDB_NO_KEY_MESSAGE);
});

test('maps search results and drops people / posterless entries', async () => {
  process.env.VITE_TMDB_API_KEY = 'test-key';
  const core = await import('./tmdb.ts?withkey');
  respondWith = () => json({
    results: [
      { id: 1, media_type: 'movie', title: 'The Matrix', poster_path: '/m.jpg', release_date: '1999-03-31', vote_average: 8.2345 },
      { id: 2, media_type: 'tv', name: 'Show', backdrop_path: '/b.jpg', first_air_date: '2020-01-01' },
      { id: 3, media_type: 'person', name: 'Someone', poster_path: '/p.jpg' },
      { id: 4, media_type: 'movie', title: 'No Art' }
    ]
  });
  const items = await core.searchMedia('matrix');
  assert.deepEqual(items.map(i => [i.id, i.mediaType, i.title]), [[1, 'movie', 'The Matrix'], [2, 'tv', 'Show']]);
  assert.equal(items[0].voteAverage, 8.2);
  assert.match(urls[0], /api_key=test-key/);
});

test('does not retry a non-retryable 4xx and surfaces the error', async () => {
  process.env.VITE_TMDB_API_KEY = 'test-key';
  const core = await import('./tmdb.ts?withkey');
  respondWith = () => json({}, 404);
  await assert.rejects(core.searchMedia('zzz-unique-404'), /404/);
  assert.equal(urls.length, 1);
});

test('posterSrcSet offers w185/w342/w500 for TMDB posters and leaves other URLs alone', async () => {
  process.env.VITE_TMDB_API_KEY = 'test-key';
  const core = await import('./tmdb.ts?withkey');
  const r = core.posterSrcSet('https://image.tmdb.org/t/p/w500/abc.jpg');
  assert.equal(r.src, 'https://image.tmdb.org/t/p/w342/abc.jpg');
  assert.match(r.srcSet!, /w185\/abc\.jpg 185w, .*w342\/abc\.jpg 342w, .*w500\/abc\.jpg 500w/);
  assert.deepEqual(core.posterSrcSet('https://example.com/p.jpg'), { src: 'https://example.com/p.jpg' });
  assert.deepEqual(core.posterSrcSet(''), { src: '' });
});

test('search: known titles first, unrated ones only when they are what was typed', async () => {
  const { rankSearchResults } = await import('./tmdb.ts');
  const m = (title: string, voteCount: number) => ({ id: title.length, title, voteCount }) as unknown as import('./tmdb.ts').MediaItem;
  const out = rankSearchResults([m('Interstellar Wanderer', 3), m('Interstellar', 38000), m('Lolita from Interstellar Space', 0), m('Interstellar', 0), m('Inside Interstellar', 40)], 'interstellar');
  assert.deepEqual(out.map(x => `${x.title}:${x.voteCount}`), ['Interstellar:38000', 'Inside Interstellar:40', 'Interstellar Wanderer:3', 'Interstellar:0']);
});

test('release filter: past and today are released, future / missing / malformed are not', async () => {
  process.env.VITE_TMDB_API_KEY = 'test-key';
  const core = await import('./tmdb.ts?withkey');
  const today = '2026-11-19';
  assert.equal(core.isReleased('2026-11-18', today), true);
  assert.equal(core.isReleased('2026-11-19', today), true);
  assert.equal(core.isReleased('2026-11-20', today), false);
  assert.equal(core.isReleased('', today), false);
  assert.equal(core.isReleased(undefined, today), false);
  assert.equal(core.isReleased('TBA', today), false);
  assert.equal(core.todayISO(new Date(2026, 0, 5)), '2026-01-05');
});

test('lists, search and discover leave out titles that are not out yet', async () => {
  process.env.VITE_TMDB_API_KEY = 'test-key';
  const core = await import('./tmdb.ts?withkey');
  const results = [
    { id: 11, media_type: 'movie', title: 'Out', poster_path: '/a.jpg', release_date: '2000-01-01', vote_count: 50 },
    { id: 12, media_type: 'movie', title: 'Out Later', poster_path: '/b.jpg', release_date: '2999-01-01', vote_count: 50 },
    { id: 13, media_type: 'movie', title: 'Undated', poster_path: '/c.jpg', vote_count: 50 }
  ];
  respondWith = () => json({ results });
  assert.deepEqual((await core.getTrending('movie')).map(i => i.id), [11]);
  assert.deepEqual((await core.searchMedia('out')).map(i => i.id), [11]);
  assert.deepEqual((await core.discoverMedia({ type: 'movie', language: 'te', sortBy: 'primary_release_date.desc' })).map(i => i.id), [11]);
  assert.match(urls.at(-1)!, /primary_release_date\.lte=\d{4}-\d{2}-\d{2}/);
  await core.discoverMedia({ type: 'tv', language: 'te' });
  assert.match(urls.at(-1)!, /first_air_date\.lte=/);
});

test('unaired episodes and seasons are hidden', async () => {
  process.env.VITE_TMDB_API_KEY = 'test-key';
  const core = await import('./tmdb.ts?withkey');
  respondWith = () => json({ episodes: [
    { id: 1, episode_number: 1, season_number: 1, air_date: '2020-01-01' },
    { id: 2, episode_number: 2, season_number: 1, air_date: '2999-01-01' },
    { id: 3, episode_number: 3, season_number: 1 }
  ] });
  assert.deepEqual((await core.getTVSeasonEpisodes(77, 1)).map(e => e.episodeNumber), [1]);

  respondWith = () => json({ id: 77, name: 'Show', first_air_date: '2020-01-01', poster_path: '/s.jpg', seasons: [
    { id: 1, season_number: 1, name: 'S1', episode_count: 8, air_date: '2020-01-01' },
    { id: 2, season_number: 2, name: 'S2', episode_count: 8, air_date: '2999-01-01' }
  ] });
  const d = await core.getMediaDetails(77, 'tv');
  assert.deepEqual(d.seasons?.map(s => s.seasonNumber), [1]);
});

test('a key TMDB rejects (401) is reported as a key problem and never leaks the key', async () => {
  process.env.VITE_TMDB_API_KEY = 'test-key';
  const core = await import('./tmdb.ts?withkey');
  respondWith = () => json({ status_message: 'Invalid API key' }, 401);
  await assert.rejects(core.searchMedia('rejected key probe'), (err: unknown) => {
    assert.ok(core.isTmdbKeyMissing(err));
    assert.ok(!String((err as Error).message).includes('test-key'));
    return true;
  });
});

test('imageSrcSet: backdrops offer 300/780/1280, posters keep poster sizes, others pass through', async () => {
  const { imageSrcSet } = await import('./tmdb.ts');
  const b = imageSrcSet('https://image.tmdb.org/t/p/w1280/abc.jpg', '96px');
  assert.equal(b.src, 'https://image.tmdb.org/t/p/w780/abc.jpg');
  assert.equal(b.srcSet, 'https://image.tmdb.org/t/p/w300/abc.jpg 300w, https://image.tmdb.org/t/p/w780/abc.jpg 780w, https://image.tmdb.org/t/p/w1280/abc.jpg 1280w');
  assert.equal(b.sizes, '96px');
  const p = imageSrcSet('https://image.tmdb.org/t/p/w500/p.jpg', '96px');
  assert.match(p.srcSet ?? '', /w185\/p\.jpg 185w/);
  assert.equal(p.sizes, '96px');
  assert.deepEqual(imageSrcSet('https://example.com/x.jpg', '96px'), { src: 'https://example.com/x.jpg' });
  assert.deepEqual(imageSrcSet('', '96px'), { src: '' });
});

test('lists keep only what can be watched now: no unreleased titles, no films still in theatres', async () => {
  const { onlyReleased, inTheatricalWindow, todayISO, THEATRICAL_WINDOW_DAYS } = await import('./tmdb.ts');
  const daysAgo = (n: number) => todayISO(new Date(Date.now() - n * 24 * 3600 * 1000));
  const items = [
    { id: 1, mediaType: 'movie', releaseDate: daysAgo(-10) },                          // not out yet
    { id: 2, mediaType: 'movie', releaseDate: daysAgo(5) },                            // in theatres
    { id: 3, mediaType: 'movie', releaseDate: daysAgo(THEATRICAL_WINDOW_DAYS + 1) },   // out of theatres
    { id: 4, mediaType: 'tv', releaseDate: daysAgo(5) },                               // a new show airs at home
    { id: 5, mediaType: 'movie', releaseDate: '' }                                     // unannounced
  ];
  assert.deepEqual(onlyReleased(items).map(i => i.id), [3, 4]);
  assert.equal(inTheatricalWindow({ mediaType: 'movie', releaseDate: daysAgo(0) }), true);
  assert.equal(inTheatricalWindow({ mediaType: 'tv', releaseDate: daysAgo(0) }), false);
});

test('Where to watch: official services in the viewer region, subscription first, each once', async () => {
  const { watchProvidersFor, deviceRegion } = await import('./tmdb.ts');
  const raw = { results: {
    IN: {
      link: 'https://www.themoviedb.org/movie/1/watch?locale=IN',
      rent: [{ provider_name: 'Apple TV', logo_path: '/apple.jpg', display_priority: 2 }, { provider_name: 'Amazon Video', logo_path: '/amz.jpg', display_priority: 1 }],
      flatrate: [{ provider_name: 'aha', logo_path: '/aha.jpg', display_priority: 5 }, { provider_name: 'Netflix', logo_path: '/nf.jpg', display_priority: 1 }],
      buy: [{ provider_name: 'Apple TV', logo_path: '/apple.jpg', display_priority: 2 }]
    },
    US: { flatrate: [{ provider_name: 'Hulu', logo_path: '/hulu.jpg' }] }
  } };
  const w = watchProvidersFor(raw, 'IN');
  assert.deepEqual(w?.providers.map(p => `${p.name}:${p.kind}`), ['Netflix:stream', 'aha:stream', 'Amazon Video:rent', 'Apple TV:rent']);
  assert.equal(w?.link, 'https://www.themoviedb.org/movie/1/watch?locale=IN');
  assert.match(w!.providers[0].logo, /\/w92\/nf\.jpg$/);
  assert.equal(watchProvidersFor(raw, 'GB'), undefined);
  assert.equal(watchProvidersFor(undefined, 'IN'), undefined);
  assert.equal(deviceRegion('te-IN'), 'IN');
  assert.equal(deviceRegion('en-US'), 'US');
  assert.equal(deviceRegion('en'), 'IN');
});

test('the offline copy of a discover row is found on another day; upcoming and released rows stay apart', async () => {
  const { staleKey } = await import('./tmdb.ts');
  const row = (day: string) => `https://api.themoviedb.org/3/discover/movie?api_key=k&page=1&with_genres=28&primary_release_date.lte=${day}`;
  assert.equal(staleKey(row('2026-12-22')), staleKey(row('2026-12-23')));
  assert.notEqual(staleKey(row('2026-12-22')), staleKey(row('2026-12-22') + '&primary_release_date.gte=2026-12-23'));
  assert.ok(!staleKey(row('2026-12-22')).includes('api_key'));
});

// Without IndexedDB (node) saved copies come from the store earlier versions used.
const saveCopy = (path: string, id: number) => (ls.setItem as (k: string, v: string) => void)(
  `cinestream_stale_https://api.themoviedb.org/3${path}?language=en-US&page=7`,
  JSON.stringify({ savedAt: Date.now(), data: { results: [{ id, title: 'Saved', poster_path: '/s.jpg', release_date: '2001-01-01' }] } })
);

test('a slow connection shows the saved copy, and the late answer is not lost or asked for twice', async () => {
  process.env.VITE_TMDB_API_KEY = 'test-key';
  const core = await import('./tmdb.ts?slow');
  saveCopy('/movie/popular', 501);
  let answer: (r: Response) => void = () => undefined;
  respondWith = () => new Promise(resolve => { answer = resolve; });
  const started = Date.now();
  assert.deepEqual((await core.getPopularMovies(7)).map(i => i.id), [501]);
  assert.ok(Date.now() - started < 3000);
  assert.equal(urls.length, 1);
  answer(new Response('{"results":[]}'));
});

test('after a refresh, a slow connection waits for the new answer instead of showing the old copy', async () => {
  process.env.VITE_TMDB_API_KEY = 'test-key';
  const core = await import('./tmdb.ts?refreshed');
  const { clearPersistedCache } = await import('./persistentCache.ts');
  saveCopy('/tv/popular', 502);
  await new Promise(r => setTimeout(r, 5));
  clearPersistedCache();
  respondWith = () => new Promise(resolve => setTimeout(() => resolve(new Response(JSON.stringify({ results: [{ id: 503, name: 'New', first_air_date: '2001-01-01' }] }))), 1800));
  assert.deepEqual((await core.getPopularTV(7)).map(i => i.id), [503]);
});

test('when offline, a stale cache miss fails immediately without hitting the network or retrying', async () => {
  process.env.VITE_TMDB_API_KEY = 'test-key';
  const core = await import('./tmdb.ts?offline');
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: false } });
  try {
    respondWith = () => json({ results: [] });
    await assert.rejects(core.searchMedia('offline-miss-query'), /offline/i);
    assert.equal(urls.length, 0, 'must not call fetch while navigator.onLine is false');
  } finally {
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
  }
});

test('a page for an Indian-language title does not wait for its suggestions', async () => {
  process.env.VITE_TMDB_API_KEY = 'test-key';
  const core = await import('./tmdb.ts?regional');
  respondWith = () => json(urls.at(-1)!.includes('/discover/')
    ? { results: [{ id: 12, title: 'Telugu film', original_language: 'te', poster_path: '/t.jpg', release_date: '2015-01-01' }] }
    : { id: 11, title: 'Baahubali', original_language: 'te', poster_path: '/b.jpg', release_date: '2015-07-10', genres: [{ id: 28 }], recommendations: { results: [] } });
  const details = await core.getMediaDetails(11, 'movie');
  assert.equal(urls.length, 1);
  assert.equal(core.hasRegionalSuggestions(details), true);
  assert.deepEqual((await core.getRecommendations(11, 'movie')).map(i => i.id), [12]);
});

test('where to watch follows a change of region', async () => {
  process.env.VITE_TMDB_API_KEY = 'test-key';
  const core = await import('./tmdb.ts?region');
  const nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')!;
  const speak = (language: string) => Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { language, onLine: true } });
  const entry = (name: string) => ({ link: 'l', flatrate: [{ provider_name: name }] });
  respondWith = () => json({ id: 31, title: 'Film', poster_path: '/f.jpg', release_date: '2015-01-01', 'watch/providers': { results: { IN: entry('Here'), US: entry('There') } } });
  try {
    speak('en-IN');
    assert.equal((await core.getMediaDetails(31, 'movie')).watchProviders?.providers[0].name, 'Here');
    speak('en-US');
    assert.equal((await core.getMediaDetails(31, 'movie')).watchProviders?.providers[0].name, 'There');
  } finally {
    Object.defineProperty(globalThis, 'navigator', nav);
  }
});
