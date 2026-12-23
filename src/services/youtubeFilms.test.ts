import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); }, key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; }
};
const { filmsAmong, findYouTubeFilms, getYouTubeKey, minutesOf, saveYouTubePosition, setYouTubeKey, testYouTubeKey, youTubePosition } = await import('./youtubeFilms.ts');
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

beforeEach(() => { setYouTubeKey(''); setYouTubeKey('my-key'); });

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

test('without a key nothing is asked', async () => {
  setYouTubeKey('');
  finds([video('hindidubbed')]);
  assert.deepEqual(await findYouTubeFilms(film(10), 'IN'), []);
  assert.equal(asked.length, 0);
});

test('a film costs one search, and none the next time; the key is in no address', async () => {
  finds([video('hindidubbed')]);
  for (let visit = 0; visit < 2; visit++) assert.deepEqual((await findYouTubeFilms(film(11), 'IN')).map(f => f.videoId), ['hindidubbed']);
  assert.deepEqual(asked.map(a => a.url.pathname.split('/').pop()), ['search', 'videos']);
  assert.ok(asked.every(a => a.key === 'my-key' && !a.url.href.includes('my-key')));
});

test('a used-up key stops asking and is not remembered as "no film"; a new key asks again', async () => {
  youTube(() => ({ status: 403, body: { error: { errors: [{ reason: 'quotaExceeded' }] } } }));
  assert.deepEqual(await findYouTubeFilms(film(12), 'IN'), []);
  await findYouTubeFilms(film(13), 'IN');
  assert.equal(asked.length, 1);
  finds([video('hindidubbed')]);
  setYouTubeKey('another-key');
  assert.equal((await findYouTubeFilms(film(12), 'IN')).length, 1);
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
