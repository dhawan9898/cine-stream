import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); }, key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; }
};
const { filmsAmong, findYouTubeFilms, minutesOf, newYouTubeFilms, testYouTubeKey } = await import('./youtubeFilms.ts');
const { getYouTubeKey, saveYouTubePosition, setYouTubeKey, youTubePosition } = await import('./youtubeKey.ts');
const { exportBackup } = await import('./historyService.ts');

const GOLDMINES = 'UCyoXW-Dse7fURq30EWl_CUA';
const SRI_BALAJI = 'UCoy3dQzEdq1y2zMnT4pdj3Q';
const film = (id = 1) => ({ id, titles: ['Sarrainodu'], year: 2016, runtime: 160, people: ['Allu Arjun'] });
const video = (id: string, over: { channelId?: string; title?: string; region?: object; embeddable?: boolean } = {}) => ({
  id,
  snippet: { title: over.title ?? 'Sarrainodu Full Hindi Dubbed Movie | Allu Arjun', channelId: over.channelId ?? GOLDMINES },
  contentDetails: { duration: 'PT2H31M', regionRestriction: over.region },
  status: { embeddable: over.embeddable ?? true, privacyStatus: 'public' }
});

let asked: Array<{ url: URL; key: string | null }> = [];
function youTube(answer: (path: string) => { status?: number; body: unknown }) {
  asked = [];
  globalThis.fetch = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    asked.push({ url, key: new Headers(init.headers).get('X-Goog-Api-Key') });
    const { status = 200, body } = answer(url.pathname.split('/').pop()!);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}
const finds = (videos: ReturnType<typeof video>[]) => youTube(path => ({
  body: { items: path === 'search' ? videos.map(v => ({ id: { videoId: v.id }, snippet: { channelId: v.snippet.channelId } })) : videos }
}));

beforeEach(() => setYouTubeKey('my-key'));

test('only official uploads of this film that play in the region, the original language first', () => {
  const videos = [
    video('hindidubbed'),
    video('telugufilm1', { channelId: SRI_BALAJI, title: 'Sarrainodu Telugu Full Movie | Allu Arjun' }),
    video('someoneelse', { channelId: 'UCsomeone' }),
    video('blockedhere', { region: { blocked: ['IN'] } }),
    video('onlyintheus', { region: { allowed: ['US'] } }),
    video('notembedded', { embeddable: false }),
    video('otherfilm11', { title: 'Khaleja Full Movie | Mahesh Babu' })
  ];
  assert.deepEqual(filmsAmong(videos, film(), 'IN', 'te').map(f => [f.videoId, f.language, f.channel]), [['telugufilm1', 'te', 'SriBalajiMovies'], ['hindidubbed', 'hi', 'Goldmines']]);
  assert.equal(minutesOf('PT2H31M5S'), 151);
});

// The search answer for this film on 2026-12-23, as far as the rules read it.
test('Vivaha Bhojanambu (2021): Sony LIV Telugu first, licensed uploads after it, copies and namesakes never', () => {
  const wedding = { id: 2, titles: ['Vivaha Bhojanambu', 'వివాహ భోజనంబు'], year: 2021, runtime: 122, people: ['Satya Akkala', 'Sundeep Kishan', 'Aarjavee Raaj'] };
  const upload = (id: string, title: string, channelId: string, duration: string, licensedContent: boolean) => ({
    id, snippet: { title, channelId, channelTitle: channelId }, contentDetails: { duration, licensedContent }, status: { embeddable: true, privacyStatus: 'public' }
  });
  const found = filmsAmong([
    upload('32oe_cKPRYM', 'Vivaha Bhojanambu Full Length Telugu Movie || Rajendra Prasad, Ashwini', 'Telugu Movies', 'PT2H22M46S', true),
    upload('YNALEtgSA3w', 'New Telugu Movie..Vivaha Bhojanambu.', 'Mohammed Salman', 'PT2H1M27S', false),
    upload('copyofafilm', 'Vivaha Bhojanambu | Full Movie | Sundeep Kishan', 'Someone', 'PT2H1M27S', false),
    upload('jcg3aqG1TJ4', 'Vivaha Bhojanambu Latest Full Movie 4K | Satya | Sundeep Kishan | Hindi Dubbed | Indian Video Guru', 'Indian Video Guru', 'PT2H6M32S', true),
    upload('AwucEgasL64', 'Vivaha Bhojanambu | Full Movie | Satya Akkala, Sundeep Kishan, Dayanand Reddy, Harsha Chemudu', 'UC-ybzIsgchcx7PHqOSxn5OQ', 'PT2H1M32S', true)
  ], wedding, 'IN', 'te');
  assert.deepEqual(found.map(f => [f.videoId, f.language, f.channel]), [['AwucEgasL64', 'te', 'Sony LIV Telugu'], ['jcg3aqG1TJ4', 'hi', 'Indian Video Guru']]);
});

test('without a key nothing is asked', async () => {
  setYouTubeKey('');
  finds([video('hindidubbed')]);
  assert.equal(await findYouTubeFilms(film(10), 'IN'), null);
  assert.deepEqual(await newYouTubeFilms('IN'), []);
  assert.equal(asked.length, 0);
});

test('a film costs one search, and none the next time; the key is in no address', async () => {
  finds([video('hindidubbed')]);
  for (let visit = 0; visit < 2; visit++) assert.deepEqual((await findYouTubeFilms(film(11), 'IN'))!.films.map(f => f.videoId), ['hindidubbed']);
  assert.deepEqual(asked.map(a => a.url.pathname.split('/').pop()), ['search', 'videos']);
  assert.ok(asked.every(a => a.key === 'my-key' && !a.url.href.includes('my-key')));
});

test('a used-up key stops asking and is not remembered as "no film"; a new key asks again', async () => {
  youTube(() => ({ status: 403, body: { error: { errors: [{ reason: 'quotaExceeded' }] } } }));
  for (const id of [12, 13]) assert.match((await findYouTubeFilms(film(id), 'IN'))!.problem ?? '', /daily limit/);
  assert.equal(asked.length, 1);
  finds([video('hindidubbed')]);
  assert.equal((await findYouTubeFilms(film(12), 'IN'))!.films.length, 0);
  assert.equal(asked.length, 0);
  setYouTubeKey('another-key');
  assert.equal((await findYouTubeFilms(film(12), 'IN'))!.films.length, 1);
  // The same key again, once a test shows that it works.
  setYouTubeKey('my-key');
  assert.equal((await testYouTubeKey()).ok, true);
  assert.equal((await findYouTubeFilms(film(13), 'IN'))!.films.length, 1);
});

test("Home's row: new full films only, at most 4 per channel, kept for the next visit", async () => {
  const many = Array.from({ length: 6 }, (_, i) => video(`goldmines0${i}`));
  const clip = video('justascene1', { title: 'Sarrainodu Best Scene | Allu Arjun' });
  const items = [clip, ...many].map((v, i) => ({ ...v, snippet: { ...v.snippet, publishedAt: `2026-12-0${i + 1}`, thumbnails: { medium: { url: `https://i.ytimg.com/${v.id}.jpg` } } } }));
  youTube(path => ({ body: { items: path === 'playlistItems' ? (asked.length === 1 ? items.map(v => ({ contentDetails: { videoId: v.id } })) : []) : items } }));
  const films = await newYouTubeFilms('IN');
  assert.deepEqual(films.map(f => f.videoId), ['goldmines05', 'goldmines04', 'goldmines03', 'goldmines02']);
  assert.ok(!asked.some(a => a.url.pathname.endsWith('/search')));
  const before = asked.length;
  assert.equal((await newYouTubeFilms('IN')).length, 4);
  assert.equal(asked.length, before);
});

test('Test Key says what is wrong', async () => {
  youTube(() => ({ body: { items: [] } }));
  assert.equal((await testYouTubeKey()).ok, true);
  assert.equal(asked[0].url.pathname, '/youtube/v3/videos');
  youTube(() => ({ status: 400, body: { error: { message: 'API key not valid. Please pass a valid API key.' } } }));
  assert.match((await testYouTubeKey()).message, /does not know this key/);
  youTube(() => ({ status: 403, body: { error: { details: [{ reason: 'SERVICE_DISABLED' }] } } }));
  assert.match((await testYouTubeKey()).message, /Turn on/);
  assert.equal((await testYouTubeKey(' ')).ok, false);
});

test('the key is trimmed, and is in no backup or synced copy', () => {
  setYouTubeKey('  secret-youtube-key \n');
  assert.equal(getYouTubeKey(), 'secret-youtube-key');
  assert.ok(!exportBackup().includes('secret-youtube-key'));
});

test('resumes a film, but not from its first minute or its end credits', () => {
  saveYouTubePosition('hindidubbed', 1200.7, 7000);
  assert.equal(youTubePosition('hindidubbed'), 1200);
  saveYouTubePosition('hindidubbed', 6900, 7000);
  assert.equal(youTubePosition('hindidubbed'), 0);
});
