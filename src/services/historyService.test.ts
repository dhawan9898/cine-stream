// Core library flows: watch history, resume, episode progress, My List, preferences, backup round trip.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => { mem.set(k, v); },
  removeItem: (k: string) => { mem.delete(k); }
};

const H = await import('./historyService.ts');

let clock = 5_000_000;
Date.now = () => clock;
const tick = (ms = 1000) => { clock += ms; };

const mk = (id: number, mediaType: 'movie' | 'tv' = 'movie') =>
  ({ id, title: `T${id}`, mediaType, poster: '', backdrop: '', overview: '', releaseDate: '', voteAverage: 0 });

beforeEach(() => {
  mem.clear();
  H.clearWatchHistory();
  H.clearBookmarks();
  H.importBackup(JSON.stringify({ app: 'CineStream', history: [], bookmarks: [], episodeLog: {} }));
  H.saveUserPreferences({ dataSaver: false, autoplayNext: true, audioLanguage: '', downloadQuality: '720', defaultQuality: 'Auto' });
  tick();
});

test('progress is clamped to 0..100 and positions are rounded', () => {
  H.saveWatchProgress({ media: mk(1), progressPercent: 140, positionMs: 1000.6, durationMs: 2000.4 });
  const h = H.getWatchHistory()[0];
  assert.equal(h.progressPercent, 100);
  assert.equal(h.positionMs, 1001);
  H.saveWatchProgress({ media: mk(1), progressPercent: -5 });
  assert.equal(H.getWatchHistory()[0].progressPercent, 0);
});

test('a NaN progress (unknown duration) is stored as a number, so the entry survives a restart', () => {
  H.saveWatchProgress({ media: mk(2), progressPercent: NaN, positionMs: NaN, durationMs: 0 });
  const stored = JSON.parse(mem.get('cinestream_watch_history')!);
  assert.equal(typeof stored[0].progressPercent, 'number');
  assert.equal(Number.isFinite(stored[0].progressPercent), true);
  assert.equal(stored[0].positionMs === undefined || Number.isFinite(stored[0].positionMs), true);
});

test('re-watching moves a title to the front and keeps one entry', () => {
  H.saveWatchProgress({ media: mk(1), progressPercent: 10 }); tick();
  H.saveWatchProgress({ media: mk(2), progressPercent: 10 }); tick();
  H.saveWatchProgress({ media: mk(1), progressPercent: 50 });
  assert.deepEqual(H.getWatchHistory().map(h => h.id), [1, 2]);
  assert.equal(H.getWatchHistory()[0].progressPercent, 50);
});

test('a movie and a show with the same id are separate entries', () => {
  H.saveWatchProgress({ media: mk(7, 'movie'), progressPercent: 10 });
  H.saveWatchProgress({ media: mk(7, 'tv'), season: 1, episode: 1, progressPercent: 10 });
  assert.equal(H.getWatchHistory().length, 2);
  H.removeWatchHistory(7, 'movie');
  assert.deepEqual(H.getWatchHistory().map(h => h.type), ['tv']);
});

test('history keeps the 1000 most recent titles', () => {
  for (let i = 1; i <= 1005; i++) { H.saveWatchProgress({ media: mk(i), progressPercent: 5 }); tick(); }
  const ids = H.getWatchHistory().map(h => h.id);
  assert.equal(ids.length, 1000);
  assert.equal(ids[0], 1005);
  assert.equal(ids.includes(1), false);
});

test('genres and language learned earlier are kept when a later save has none', () => {
  H.saveWatchProgress({ media: { ...mk(3), genreIds: [28], language: 'hi' }, progressPercent: 10 }); tick();
  H.saveWatchProgress({ media: mk(3), progressPercent: 20 });
  const h = H.getWatchHistory()[0];
  assert.deepEqual(h.genreIds, [28]);
  assert.equal(h.language, 'hi');
});

test('resume: movies resume, finished titles restart, other episodes start at 0', () => {
  H.saveWatchProgress({ media: mk(1), progressPercent: 40, positionMs: 600_000, durationMs: 1_500_000 });
  assert.equal(H.getResumePositionMs(1, 'movie'), 600_000);
  H.saveWatchProgress({ media: mk(1), progressPercent: 97, positionMs: 1_455_000, durationMs: 1_500_000 });
  assert.equal(H.getResumePositionMs(1, 'movie'), 0);
  H.saveWatchProgress({ media: mk(9, 'tv'), season: 2, episode: 3, progressPercent: 30, positionMs: 90_000, durationMs: 300_000 });
  assert.equal(H.getResumePositionMs(9, 'tv', 2, 3), 90_000);
  assert.equal(H.getResumePositionMs(9, 'tv', 2, 4), 0);
  assert.equal(H.getResumePositionMs(9, 'tv', 1, 3), 0);
  assert.equal(H.getResumePositionMs(404, 'movie'), 0);
});

test('episode progress is kept for every episode, and finished / partial states are right', () => {
  const show = mk(5, 'tv');
  H.saveWatchProgress({ media: show, season: 1, episode: 1, progressPercent: 99, positionMs: 1_490_000, durationMs: 1_500_000 }); tick();
  H.saveWatchProgress({ media: show, season: 1, episode: 2, progressPercent: 30, positionMs: 450_000, durationMs: 1_500_000 }); tick();
  H.saveWatchProgress({ media: show, season: 1, episode: 3, progressPercent: 1, positionMs: 5_000, durationMs: 1_500_000 });
  const p = H.getEpisodeProgress(5);
  assert.deepEqual(Object.keys(p).sort(), ['1|1', '1|2', '1|3']);
  assert.equal(H.episodeWatchState(p['1|1']), 'finished');
  assert.equal(H.episodeWatchState(p['1|2']), 'partial');
  assert.equal(H.episodeWatchState(p['1|3']), 'unwatched');
  assert.equal(H.episodeWatchState(undefined), 'unwatched');
  assert.deepEqual(H.getEpisodeProgress(55), {}, 'another title with the same id prefix is not mixed in');
});

test('isEpisodeFinished: last 30 seconds, 95 percent, or percent only', () => {
  assert.equal(H.isEpisodeFinished({ positionMs: 570_000, durationMs: 600_000 }), true);
  assert.equal(H.isEpisodeFinished({ positionMs: 100_000, durationMs: 600_000 }), false);
  assert.equal(H.isEpisodeFinished({ progressPercent: 95 }), true);
  assert.equal(H.isEpisodeFinished({ progressPercent: 50 }), false);
  assert.equal(H.isEpisodeFinished({}), false);
});

test('removing a show clears its episode progress but not another show', () => {
  H.saveWatchProgress({ media: mk(5, 'tv'), season: 1, episode: 1, progressPercent: 50, positionMs: 1, durationMs: 2 });
  H.saveWatchProgress({ media: mk(6, 'tv'), season: 1, episode: 1, progressPercent: 50, positionMs: 1, durationMs: 2 });
  H.removeWatchHistory(5, 'tv');
  assert.deepEqual(H.getEpisodeProgress(5), {});
  assert.deepEqual(Object.keys(H.getEpisodeProgress(6)), ['1|1']);
});

test('My List: toggle adds to the front, removes, and reports the new state', () => {
  assert.equal(H.toggleBookmark(mk(1)), true);
  assert.equal(H.toggleBookmark(mk(2)), true);
  assert.deepEqual(H.getBookmarks().map(b => b.id), [2, 1]);
  assert.equal(H.isBookmarked(1, 'movie'), true);
  assert.equal(H.isBookmarked(1, 'tv'), false);
  assert.equal(H.toggleBookmark(mk(1)), false);
  assert.equal(H.isBookmarked(1, 'movie'), false);
  H.clearBookmarks();
  assert.deepEqual(H.getBookmarks(), []);
});

test('preferences: partial saves merge over defaults and persist', () => {
  H.saveUserPreferences({ dataSaver: true });
  H.saveUserPreferences({ audioLanguage: 'hi' });
  const p = H.getUserPreferences();
  assert.equal(p.dataSaver, true);
  assert.equal(p.audioLanguage, 'hi');
  assert.equal(p.autoplayNext, true);
  assert.equal(JSON.parse(mem.get('cinestream_preferences')!).dataSaver, true);
});

test('backup round trip restores history, My List, preferences and episode progress', () => {
  H.saveWatchProgress({ media: mk(5, 'tv'), season: 1, episode: 2, progressPercent: 50, positionMs: 100_000, durationMs: 200_000 });
  H.toggleBookmark(mk(8));
  H.saveUserPreferences({ downloadQuality: '480' });
  const file = H.exportBackup();
  H.clearWatchHistory(); H.clearBookmarks(); H.saveUserPreferences({ downloadQuality: '1080' });
  assert.equal(H.importBackup(file), true);
  assert.deepEqual(H.getWatchHistory().map(h => h.id), [5]);
  assert.deepEqual(H.getBookmarks().map(b => b.id), [8]);
  assert.equal(H.getUserPreferences().downloadQuality, '480');
  assert.deepEqual(Object.keys(H.getEpisodeProgress(5)), ['1|2']);
});

test('the Jellyfin key never leaves the device, and a restore keeps the one it has', () => {
  H.saveUserPreferences({ jellyfinUrl: 'https://jf.test', jellyfinApiKey: 'secret-key' });
  const file = H.exportBackup();
  assert.ok(!file.includes('secret-key'));
  assert.equal(JSON.parse(file).preferences.jellyfinUrl, 'https://jf.test');
  H.importBackup(file);
  assert.equal(H.getUserPreferences().jellyfinApiKey, 'secret-key');
  H.saveUserPreferences({ jellyfinUrl: '', jellyfinApiKey: '' });
});

test('import rejects other apps, junk and non-objects without touching saved data', () => {
  H.toggleBookmark(mk(1));
  assert.throws(() => H.importBackup(JSON.stringify({ app: 'Other', bookmarks: [] })));
  assert.throws(() => H.importBackup('not json'));
  assert.equal(H.importBackup('null'), false);
  assert.equal(H.importBackup('[1,2]'), false);
  assert.equal(H.getBookmarks().length, 1);
});

test('import drops malformed entries one by one', () => {
  H.importBackup(JSON.stringify({
    app: 'CineStream',
    history: [null, 3, { id: 'x' }, { id: 1, type: 'movie', title: 'ok', progressPercent: 10 }],
    bookmarks: [null, { id: 1 }, mk(2)]
  }));
  assert.deepEqual(H.getWatchHistory().map(h => h.id), [1]);
  assert.deepEqual(H.getBookmarks().map(b => b.id), [2]);
});

test('a backup with null episode entries does not crash the episode list', () => {
  H.importBackup(JSON.stringify({ app: 'CineStream', episodeLog: { '5|1|1': null, '5|1|2': 7, '5|1|3': { positionMs: 5, durationMs: 10, at: 1 } } }));
  assert.doesNotThrow(() => H.getEpisodeProgress(5));
  assert.deepEqual(Object.keys(H.getEpisodeProgress(5)), ['1|3']);
  assert.doesNotThrow(() => H.saveWatchProgress({ media: mk(5, 'tv'), season: 1, episode: 4, progressPercent: 5, positionMs: 1, durationMs: 2 }));
  assert.equal(H.getEpisodeLogCount() >= 1, true);
});

test('a backup with wrongly typed preferences keeps the defaults for them', () => {
  H.importBackup(JSON.stringify({ app: 'CineStream', preferences: { dataSaver: 'yes', downloadQuality: '4k', defaultQuality: 5, autoplayNext: false } }));
  const p = H.getUserPreferences();
  assert.equal(p.dataSaver, false);
  assert.equal(p.downloadQuality, '720');
  assert.equal(p.defaultQuality, 'Auto');
  assert.equal(p.autoplayNext, false, 'a valid value is still applied');
});
