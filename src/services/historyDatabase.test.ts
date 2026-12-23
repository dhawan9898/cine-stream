// History in the phone's database: the move from localStorage, more than 30 titles, a full phone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LibraryDb } from 'streamkit/core/libraryStore.ts';
import { savesFailing } from 'streamkit/core/storageAlert.ts';

const mem = new Map<string, string>();
let quota = false;
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => { if (quota) throw Object.assign(new Error('full'), { name: 'QuotaExceededError' }); mem.set(k, v); },
  removeItem: (k: string) => { mem.delete(k); }
};
let clock = 5_000_000;
Date.now = () => clock;

const rows = new Map<string, { at: number; data: string }>();
const db: LibraryDb = {
  load: async c => [...rows].filter(([k]) => k.startsWith(`${c}/`)).sort((a, b) => b[1].at - a[1].at).map(([, v]) => v.data),
  apply: async ops => {
    for (const op of ops) {
      op.remove?.forEach(id => rows.delete(`${op.collection}/${id}`));
      op.put?.forEach(r => rows.set(`${op.collection}/${r.id}`, { at: r.at, data: r.data }));
    }
  }
};
const entry = (id: number, at: number) => ({ id, type: 'movie' as const, title: `T${id}`, poster: '', backdrop: '', progressPercent: 10, lastWatchedAt: at });
const media = (id: number, mediaType: 'movie' | 'tv' = 'movie') => ({ id, title: `T${id}`, mediaType, poster: '', backdrop: '', overview: '', releaseDate: '', voteAverage: 0 });

// The app was updated: 30 titles in localStorage. The database has older ones from a sync, a newer
// copy of title 1, and one title that was removed while it could not be written.
mem.set('cinestream_watch_history', JSON.stringify(Array.from({ length: 30 }, (_, i) => entry(30 - i, 1030 - i))));
mem.set('cinestream_history_removed', JSON.stringify({ 'movie|99': 2000 }));
for (const e of [...Array.from({ length: 20 }, (_, i) => entry(200 + i, 500 + i)), entry(1, 1500), entry(99, 900)]) {
  rows.set(`history/movie|${e.id}`, { at: e.lastWatchedAt, data: JSON.stringify(e) });
}

const H = await import('./historyService.ts');

test('the newest titles are there at once, the rest when the database has opened', async () => {
  assert.equal(H.getWatchHistory().length, 30);
  let notified = 0;
  H.subscribeLibraryChanges(() => { notified++; });
  // Watched before the database is open.
  H.saveWatchProgress({ media: media(500), progressPercent: 5 });
  await H.openLibrary(db);
  assert.ok(notified >= 2);
  const ids = H.getWatchHistory().map(h => h.id);
  assert.equal(ids.length, 51);
  assert.deepEqual(ids.slice(0, 3), [500, 1, 30], 'newest first, with the newer copy of title 1');
  assert.ok(!ids.includes(99), 'a removed title does not come back');
  await H.libraryStored();
  assert.equal([...rows.keys()].filter(k => k.startsWith('history/')).length, 51);
  assert.equal(JSON.parse(mem.get('cinestream_watch_history')!).length, 30, 'the copy outside stays short');
});

test('watching, removing and clearing reach the database', async () => {
  clock += 1000;
  H.saveWatchProgress({ media: media(7, 'tv'), season: 1, episode: 2, progressPercent: 50, positionMs: 60_000, durationMs: 120_000 });
  await H.libraryStored();
  assert.ok(rows.has('history/tv|7') && rows.has('episodes/7|1|2'));
  H.removeWatchHistory(7, 'tv');
  await H.libraryStored();
  assert.ok(!rows.has('history/tv|7') && !rows.has('episodes/7|1|2'));
  H.clearWatchHistory();
  await H.libraryStored();
  assert.equal(rows.size, 0);
});

test('a full phone: the viewer is told, nothing is lost while the app is open, and it is saved later', async () => {
  quota = true;
  assert.equal(H.toggleBookmark(media(3)), true);
  assert.equal(savesFailing(), true);
  assert.equal(H.getBookmarks().length, 1);
  await assert.rejects(H.libraryStored(), /full/);
  quota = false;
  await H.libraryStored();
  assert.equal(savesFailing(), false);
  assert.equal(JSON.parse(mem.get('cinestream_bookmarks')!).length, 1);
});
