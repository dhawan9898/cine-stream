import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); }, key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; }
};
const { episodeOf, episodesAmong, findYouTubeSeries, namesShow, uploadOf } = await import('./youtubeSeries.ts');
const { setYouTubeKey } = await import('./youtubeKey.ts');

const AMRUTHAM = 'UCA5CrdjAOCpGrQLUYbsZR5w';
const show = { id: 1, titles: ['Amrutham'], runtime: 25, language: 'te' };
// Real titles from the official channel's playlist (2026-12-23).
const REAL: Array<[string, string, string]> = [
  ['Wcn8llWwN-M', 'Amrutham Serial Remastered | HD Audio & Video | EP 1 - Go Gruha Pravesam | Telugu Comedy Series', 'PT21M55S'],
  ['2xLD5DdOL_c', 'Amrutham Serial Remastered | Episode 2 - Bow Saagaram | HD Audio & Video | Telugu Comedy Series', 'PT24M38S'],
  ['RwhLOGoOOUM', 'Amrutham Serial Remastered | EP20 - April 1 Vidudala (Aagipoyindhi) | HD Audio,Video | Comedy Series', 'PT23M34S'],
  ['VQ3cIyNJFAw', 'ఆకలికి ఆగలేకపోతున్నా.. | Amrutham Remastered | EP 22 - Asatyagraham | Shorts', 'PT1M13S'],
  ['S9fzhvEiwK8', 'Amrutham Serial Remastered | Amrutham Cricket Episode | Episode 48 - Power Cut Cup Part 1 | HD', 'PT20M21S'],
  ['H50GDXNRHb8', 'Amrutham Serial Remastered | Episode 69 - Bowled Cup Part 1 | HD Audio & Video | Comedy Series', 'PT22M50S'],
  ['NLQoRzFB7Lk', 'Amrutham Serial Remastered | EP 70 - Crickettaya Namaha | HD Audio & Video | Telugu Comedy Series', 'PT21M35S'],
  ['GLjfBYdnvUk', 'Amrutham Serial Mega Episodes | EP 169 & 170 | Mouna Sangramam | HD Audio & Video | Comedy Series', 'PT39M46S']
];
const video = (id: string, title: string, duration: string, over: { channelId?: string; licensed?: boolean; blocked?: string[] } = {}) => ({
  id, snippet: { title, channelId: over.channelId ?? AMRUTHAM, channelTitle: 'A channel' },
  contentDetails: { duration, licensedContent: over.licensed ?? true, regionRestriction: over.blocked ? { blocked: over.blocked } : undefined },
  status: { embeddable: true, privacyStatus: 'public' }
});
const uploads = REAL.map(([videoId, title]) => ({ videoId, title, playlist: 0 }));
const videos = REAL.map(r => video(...r));

beforeEach(() => { store.clear(); setYouTubeKey('good-key'); });

test('reads the episode number from a title, and refuses several episodes in one', () => {
  assert.deepEqual(REAL.map(([, t]) => episodeOf(t)?.number), [1, 2, 20, 22, 48, 69, 70, undefined]);
  for (const t of ['Show | Episodes 236, 237, 238 - Name', 'Show | Episodes - 251, 252', 'Show Ep 1-3', 'Show | EP 106 &107', 'Show Ep 4 to 6', 'Show Season 2']) assert.equal(episodeOf(t), null, t);
  assert.deepEqual(episodeOf('Show S02 E05 - Name'), { season: 2, number: 5 });
  assert.deepEqual(episodeOf('Show | Season 3 | Episode 12'), { season: 3, number: 12 });
  assert.equal(episodeOf('Amrutham Serial Remastered | EP 88 - 12va Pette | HD')?.number, 88);
});

test('a show with a longer name is another show', () => {
  assert.ok(namesShow('Amrutham Serial Remastered | EP 1', ['Amrutham']));
  assert.ok(!namesShow('Amrutham Dhvitheeyam | Episode 1', ['Amrutham']));
});

test('Amrutham: season 1 episode 1 is the official upload', () => {
  const episodes = episodesAmong(uploads, ['Amrutham Remastered Version All Episodes'], videos, show, 'IN');
  assert.deepEqual(episodes.map(e => e.number), [1, 2, 20, 48, 69, 70]);
  assert.equal(uploadOf(episodes, [{ seasonNumber: 1, episodeCount: 313 }], { season: 1, episode: 1 })?.videoId, 'Wcn8llWwN-M');
  // Numbers count on when the catalog splits the show into seasons.
  const split = [{ seasonNumber: 1, episodeCount: 69 }, { seasonNumber: 2, episodeCount: 48 }];
  assert.equal(uploadOf(episodes, split, { season: 2, episode: 1 })?.videoId, 'NLQoRzFB7Lk');
  assert.equal(uploadOf(episodes, split, { season: 2, episode: 2 }), undefined);
  // The name decides when the catalog counts differently.
  assert.equal(uploadOf(episodes, split, { season: 1, episode: 3, name: 'Bow Saagaram' })?.videoId, '2xLD5DdOL_c');
});

test('a season playlist that starts again at 1 counts within its season', () => {
  const list = [1, 2].flatMap(season => [1, 2, 3].map(n => ({ videoId: `s${season}e${n}`, title: `Show Episode ${n}`, playlist: season - 1 })));
  const episodes = episodesAmong(list, ['Show Season 1', 'Show Season 2'], list.map(u => video(u.videoId, u.title, 'PT25M')), { ...show, titles: ['Show'] }, 'IN');
  assert.equal(uploadOf(episodes, [], { season: 2, episode: 1 })?.videoId, 's2e1');
  assert.equal(uploadOf(episodes, [], { season: 1, episode: 1 })?.videoId, 's1e1');
});

test('copies by others, blocked uploads and lone uploads on unknown channels are left out', () => {
  const unknown = (over: object) => episodesAmong(uploads, ['Amrutham'], REAL.map(r => video(...r, { channelId: 'UCsomeone', ...over })), show, 'IN');
  assert.equal(unknown({ licensed: false }).length, 0);
  assert.equal(unknown({ blocked: ['IN'] }).length, 0);
  assert.equal(unknown({}).length, 6);
  assert.equal(episodesAmong(uploads.slice(0, 1), ['Amrutham'], [video(...REAL[0], { channelId: 'UCsomeone' })], show, 'IN').length, 0);
});

test('a show takes one search, reads every page of its playlist, and is kept', async () => {
  const asked: string[] = [];
  globalThis.fetch = (async (input: string) => {
    const url = new URL(input);
    const path = url.pathname.split('/').pop()!;
    asked.push(path);
    const second = url.searchParams.get('pageToken') === 'two';
    const body = path === 'search' ? { items: [
      { id: { playlistId: 'PLsongs' }, snippet: { title: 'Amrutham Songs', channelId: AMRUTHAM } },
      { id: { playlistId: 'PLall' }, snippet: { title: 'Amrutham Remastered Version All Episodes', channelId: AMRUTHAM } }] }
      : path === 'playlistItems' ? { nextPageToken: second ? undefined : 'two', items: REAL.slice(second ? 4 : 0, second ? 8 : 4).map(([videoId, title]) => ({ snippet: { title, resourceId: { videoId }, videoOwnerChannelId: AMRUTHAM } })) }
      : { items: videos };
    return new Response(JSON.stringify(body));
  }) as unknown as typeof fetch;
  assert.deepEqual((await findYouTubeSeries(show, 'IN'))?.episodes.map(e => e.number), [1, 2, 20, 48, 69, 70]);
  assert.deepEqual(asked, ['search', 'playlistItems', 'playlistItems', 'videos']);
  assert.equal((await findYouTubeSeries(show, 'IN'))?.episodes.length, 6);
  assert.equal(asked.length, 4, 'the second visit asks nothing');
  setYouTubeKey('');
  assert.equal(await findYouTubeSeries({ ...show, id: 2 }, 'IN'), null);
});

test('an answer cut short by a failed request is not kept', async () => {
  let failing = true;
  globalThis.fetch = (async (input: string) => {
    const path = new URL(input).pathname.split('/').pop()!;
    if (path === 'playlistItems' && failing) return new Response('{}', { status: 500 });
    const body = path === 'search' ? { items: [{ id: { playlistId: 'PLall' }, snippet: { title: 'Amrutham All Episodes', channelId: AMRUTHAM } }] }
      : path === 'playlistItems' ? { items: REAL.map(([videoId, title]) => ({ snippet: { title, resourceId: { videoId }, videoOwnerChannelId: AMRUTHAM } })) }
      : { items: videos };
    return new Response(JSON.stringify(body));
  }) as unknown as typeof fetch;
  assert.equal((await findYouTubeSeries({ ...show, id: 7 }, 'IN'))?.episodes.length, 0);
  failing = false;
  assert.equal((await findYouTubeSeries({ ...show, id: 7 }, 'IN'))?.episodes.length, 6);
});
