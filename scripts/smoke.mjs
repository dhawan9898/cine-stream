// smoke.mjs - Walks the built web app in a headless browser and fails on any crash or blank screen.
//
//   VITE_TMDB_API_KEY=x npm run build
//   CHROME_PATH=/path/to/chrome npm run smoke      (CHROME_PATH is optional where Playwright's own
//                                                   Chromium is installed)
//
// TMDB, images, GitHub and every streaming host are stubbed, so it runs offline and deterministically.
// It walks first launch, every tab, Library's sections, search, a movie and a series title page, Play,
// and the "What's new" dialog after an update. Each step prints as it finishes; the run exits non-zero
// when a step fails, the page throws an uncaught error, or a screen renders nothing. Screenshots land in
// ./smoke-shots (CI uploads them when a run fails).
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

let chromium;
try { ({ chromium } = await import('playwright-core')); } catch {
  console.error('playwright-core is not installed: run `npm ci` first.');
  process.exit(2);
}

const DIST = join(process.cwd(), 'dist');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2', '.woff': 'font/woff' };
const server = createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  try {
    const file = path === '/' || path === '\\' ? 'index.html' : path.slice(1);
    const body = await readFile(join(DIST, file));
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(body);
  } catch { res.writeHead(404).end(); }
});
try { await readFile(join(DIST, 'index.html')); } catch {
  console.error('dist/index.html not found: run `VITE_TMDB_API_KEY=x npm run build` first.');
  process.exit(2);
}
await new Promise(r => server.listen(0, r));
const origin = `http://localhost:${server.address().port}/`;

// ---- stubbed network ----------------------------------------------------------------------------

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const item = i => ({
  id: 1000 + i, title: `Movie ${i}`, name: `Show ${i}`, poster_path: `/p${i}.jpg`, backdrop_path: `/b${i}.jpg`,
  overview: `Overview ${i}`, release_date: '2024-01-01', first_air_date: '2024-02-01', vote_average: 7.5,
  genre_ids: [28, 12], media_type: i % 2 ? 'tv' : 'movie', original_language: 'en'
});
const list = Array.from({ length: 20 }, (_, i) => item(i));
const details = id => ({
  ...item(id - 1000), id,
  genres: [{ id: 28, name: 'Action' }], runtime: 120, episode_run_time: [45], number_of_seasons: 2,
  seasons: [1, 2].map(n => ({ season_number: n, name: `Season ${n}`, episode_count: 3 })),
  credits: { cast: list.slice(0, 4).map(c => ({ id: c.id, name: `Actor ${c.id}`, character: 'Role' })) },
  videos: { results: [] }, recommendations: { results: list.slice(0, 8) }, similar: { results: list.slice(0, 8) },
  external_ids: { imdb_id: 'tt0000001' },
  'watch/providers': { results: Object.fromEntries(['IN', 'US'].map(r => [r, { link: 'https://www.themoviedb.org/watch', flatrate: [{ provider_name: 'Netflix', logo_path: '/nf.jpg', display_priority: 1 }] }])) }
});
const tmdb = pathname => {
  const p = pathname.replace(/^\/3/, '');
  let m;
  if (/\/season\/\d+/.test(p)) {
    return { episodes: [1, 2, 3].map(n => ({ id: n, episode_number: n, season_number: 1, air_date: '2024-02-01', name: `Episode ${n}`, overview: 'x', runtime: 45, still_path: `/s${n}.jpg` })) };
  }
  if (p.endsWith('/external_ids')) return { imdb_id: 'tt0000001' };
  if ((m = p.match(/^\/(movie|tv)\/(\d+)$/))) return details(Number(m[2]));
  return { page: 1, total_pages: 5, total_results: 100, results: list, genres: [{ id: 28, name: 'Action' }] };
};
const RELEASE_NOTES = '## CineStream v0.0.2\n\n### What\'s changed\n#### Faster start\n\nPlay starts sooner.';

// ---- browser ------------------------------------------------------------------------------------

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
// One action never waits longer than this: a step that cannot act fails fast instead of hanging.
page.setDefaultTimeout(10_000);
const problems = [];
page.on('pageerror', e => problems.push(`uncaught: ${e.message.split('\n')[0]}`));
// Playwright tries the most recently added route first: the catch-all must be added first.
await page.route(/^https?:\/\/(?!localhost)/, r => r.abort());
await page.route(/api\.themoviedb\.org/, r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(tmdb(new URL(r.request().url()).pathname)) }));
// YouTube's API knows one upload on an official channel, named after whatever film is searched for.
let ytTitle = '';
let ytShow = '';
await page.route(/www\.googleapis\.com\/youtube\/v3\//, r => {
  const url = new URL(r.request().url());
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
  const json = (status, body) => r.fulfill({ status, headers, contentType: 'application/json', body: JSON.stringify(body) });
  if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 200, headers });
  if (r.request().headers()['x-goog-api-key'] !== 'good-key') return json(400, { error: { message: 'API key not valid. Please pass a valid API key.' } });
  const channelId = 'UCyoXW-Dse7fURq30EWl_CUA';
  // A show has one official playlist, with an upload for each of its first two episodes.
  if (url.searchParams.get('type') === 'playlist') {
    ytShow = url.searchParams.get('q').replace(/ all episodes$/, '');
    return json(200, { items: [{ id: { playlistId: 'PLshow' }, snippet: { channelId, title: `${ytShow} Serial | All Episodes` } }] });
  }
  if (url.pathname.endsWith('/playlistItems')) return json(200, { items: ['ccccccccccc', 'ddddddddddd'].map((videoId, i) => ({ snippet: { title: `${ytShow} Serial | EP ${i + 1} - Name`, resourceId: { videoId }, videoOwnerChannelId: channelId } })) });
  if (url.searchParams.get('id')?.startsWith('ccc')) return json(200, { items: ['ccccccccccc', 'ddddddddddd'].map((id, i) => ({ id, snippet: { channelId, title: `${ytShow} Serial | EP ${i + 1} - Name` }, contentDetails: { duration: 'PT44M' }, status: { embeddable: true, privacyStatus: 'public' } })) });
  if (url.pathname.endsWith('/search')) { ytTitle = url.searchParams.get('q').replace(/ full movie$/, ''); return json(200, { items: [{ id: { videoId: 'aaaaaaaaaaa' }, snippet: { channelId } }] }); }
  return json(200, { items: ytTitle ? [{ id: 'aaaaaaaaaaa', snippet: { channelId, title: `${ytTitle} | Hindi Dubbed Full Movie | ${list.slice(0, 4).map(c => `Actor ${c.id}`).join(', ')}` }, contentDetails: { duration: 'PT1H58M' }, status: { embeddable: true, privacyStatus: 'public' } }] : [] });
});
// An add-on the viewer adds: it has one video for every film.
const addonAsked = [];
await page.route('https://addon.test/**', r => {
  const { pathname } = new URL(r.request().url());
  addonAsked.push(pathname);
  const body = pathname.endsWith('/manifest.json') ? { id: 'test', name: 'Test Films', types: ['movie'], resources: ['stream'], idPrefixes: ['tt'] } : { streams: [{ name: '1080p', url: 'https://addon.test/film.mp4' }] };
  return r.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }, contentType: 'application/json', body: JSON.stringify(body) });
});
// The app's own film list, with an upload for every film of this test.
await page.route(/\/assets\/youtubeFilmList-.*\.js$/, r => r.fulfill({ status: 200, contentType: 'text/javascript',
  body: `export default ${JSON.stringify(Object.fromEntries(list.map(i => [i.id, [['bbbbbbbbbbb', 'ta', 130, 'Studio']]])))}` }));
await page.route(/www\.youtube\.com\/embed\//, r => r.fulfill({ status: 200, contentType: 'text/html', body: '<body style="background:#222">YouTube player</body>' }));
await page.route(/www\.youtube\.com\/iframe_api/, r => r.fulfill({ status: 200, contentType: 'text/javascript', body: `
  window.YT = { Player: function (el, o) { window.__yt = o.events; this.getCurrentTime = () => 600; this.getDuration = () => 7000; this.pauseVideo = () => { window.__ytPaused = true; }; setTimeout(() => o.events.onReady({}), 0); } };
  window.onYouTubeIframeAPIReady();` }));
await page.route(/image\.tmdb\.org/, r => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
await page.route(/api\.github\.com\/repos\/[^/]+\/[^/]+\/releases\/tags\//, r => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ body: RELEASE_NOTES }) }));
await page.route(/api\.github\.com\/repos\/[^/]+\/[^/]+\/releases\/latest/, r => r.fulfill({ status: 404, contentType: 'application/json', body: '{}' }));
await mkdir('smoke-shots', { recursive: true });

let failed = 0;
let shotNo = 0;
async function step(name, fn) {
  const before = problems.length;
  let error = null;
  try { await fn(); await page.waitForTimeout(500); } catch (e) { error = e; }
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  await page.screenshot({ path: `smoke-shots/${String(++shotNo).padStart(2, '0')}-${slug}.png` }).catch(() => undefined);
  if (error) problems.push(`${name}: ${error.message.split('\n')[0]}`);
  // What a click or a wait was held up by.
  if (error?.message.includes('\n')) console.log(error.message.split('\n').slice(1, 14).join('\n'));
  const added = problems.length - before;
  if (added) failed++;
  console.log(`${added ? 'FAIL' : 'ok  '}  ${name}${added ? `  (${problems.slice(before).join('; ')})` : ''}`);
}
const visibleText = async () => (await page.evaluate(() => document.body.innerText)).trim().length;
const expectNotBlank = async () => { if ((await visibleText()) < 20) throw new Error('screen is blank'); };
const tab = name => page.locator('nav[aria-label="Main"]').getByRole('button', { name, exact: true });
const goTab = async name => { await tab(name).click(); await page.waitForTimeout(900); await expectNotBlank(); };
// Tabs stay mounted (hidden) when left, so look only inside the visible one.
const activePane = () => page.locator('.tab-pane[data-active="true"]');
// Title and browse pages slide over the tabs as overlays.
const titlePage = () => page.locator('.overlay:not(.leaving)').last().getByText(/Overview \d/).first();
const back = async () => { await page.goBack(); await page.waitForTimeout(700); };

await step('first launch shows the genre picker', async () => {
  await page.goto(origin, { waitUntil: 'load' });
  await page.getByText('Skip', { exact: true }).waitFor();
});
await step('skipping the genre picker reaches Home', async () => {
  await page.getByText('Skip', { exact: true }).click();
  await page.locator('img').first().waitFor();
  await page.getByText('Skip', { exact: true }).waitFor({ state: 'hidden' });
  await expectNotBlank();
});

for (const name of ['Search', 'Library', 'Settings', 'Home']) {
  await step(`tab ${name}`, () => goTab(name));
}

await step('Library sections: History, My List, Downloads', async () => {
  await goTab('Library');
  for (const section of ['My List', 'Downloads', 'History']) {
    await page.getByRole('tab', { name: new RegExp(`^${section}`) }).first().click();
    await page.waitForTimeout(400);
    await expectNotBlank();
  }
});

// Offline, a bar floats over every screen: each control must still be able to scroll clear of it.
const expectClearOfOfflineBar = async (where, root) => {
  await page.locator('.offline-bar').waitFor();
  const covered = await page.evaluate(sel => [...document.querySelectorAll(`${sel} :is(button, a, input, [role="tab"])`)].filter(el => {
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const own = el.getBoundingClientRect();
    const bar = document.querySelector('.offline-bar').getBoundingClientRect();
    if (!own.width || own.bottom <= bar.top || own.top >= bar.bottom) return false;
    // Still under it where "nearest" left it: scroll on, as a finger would.
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    return el.getBoundingClientRect().bottom > bar.top && el.getBoundingClientRect().top < bar.bottom;
  }).map(el => (el.getAttribute('aria-label') || el.innerText || el.tagName).slice(0, 40)), root);
  if (covered.length) throw new Error(`${where}: under the offline bar: ${covered.join(', ')}`);
};
await step('offline: the bar covers no control on any tab', async () => {
  await ctx.setOffline(true);
  try {
    for (const name of ['Home', 'Search', 'Library', 'Settings']) {
      await goTab(name);
      await expectClearOfOfflineBar(name, '.tab-pane[data-active="true"]');
      await page.screenshot({ path: `smoke-shots/offline-${name.toLowerCase()}.png` });
    }
  } finally { await ctx.setOffline(false); }
});

await step('Settings scrolls to the About section', async () => {
  await goTab('Settings');
  await page.getByText('Check for updates').scrollIntoViewIfNeeded();
  await page.getByText('Check for updates').waitFor();
});

await step('Settings: a YouTube key is tested and kept', async () => {
  await page.getByText('YouTube Films', { exact: true }).click();
  const box = page.getByLabel('YouTube API key');
  await box.fill('bad-key');
  await page.getByRole('button', { name: 'Save and Test' }).click();
  await page.getByText('does not know this key').waitFor();
  await box.fill('good-key');
  await page.getByRole('button', { name: 'Save and Test' }).click();
  await page.getByText('The key works.').waitFor();
  if (await page.evaluate(() => localStorage.getItem('cinestream_youtube_api_key')) !== 'good-key') throw new Error('key not kept');
});

await step('Settings: an add-on is refused, added, switched off and removed', async () => {
  const pane = activePane();
  await pane.getByText('Stremio Add-ons', { exact: true }).click();
  const box = pane.getByLabel('Add-on address');
  const add = pane.getByRole('button', { name: 'Add', exact: true });
  await box.fill('http://addon.test/manifest.json');
  await add.click();
  await pane.getByText('It must start with https://').waitFor();
  await box.fill('https://addon.test/token123/manifest.json');
  await add.click();
  await pane.getByText('Test Films is added.').waitFor();
  if ((await pane.innerText()).includes('token123')) throw new Error('the private part of the address is shown');
  await add.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'smoke-shots/add-ons.png' });
  const use = pane.getByRole('button', { name: 'Use Test Films' });
  await use.click();
  if (await use.getAttribute('aria-pressed') !== 'false') throw new Error('still on');
  await use.click();
});

await step('Settings: Get Beta Updates switches on and off', async () => {
  const row = page.getByText('Get Beta Updates', { exact: true }).first();
  await row.scrollIntoViewIfNeeded();
  await row.click();
  if (await page.evaluate(() => localStorage.getItem('cinestream_update_channel')) !== 'beta') throw new Error('beta not saved');
  await row.click();
  if (await page.evaluate(() => localStorage.getItem('cinestream_update_channel')) !== null) throw new Error('stable not saved');
});

await step('Settings: Default Quality offers 360p up to 4K and saves the pick', async () => {
  const pane = activePane();
  const pill = pane.getByRole('button', { name: '360p', exact: true });
  await pill.scrollIntoViewIfNeeded();
  for (const q of ['Auto', '4K', '1440p', '1080p', '720p', '480p']) await pane.getByRole('button', { name: q, exact: true }).first().waitFor();
  await pill.click();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('cinestream_preferences') || '{}').defaultQuality);
  if (saved !== '360p') throw new Error(`saved ${saved}`);
  await pane.getByRole('button', { name: 'Auto', exact: true }).first().click();
});

await step('search finds titles', async () => {
  await goTab('Search');
  await activePane().locator('input').first().fill('movie');
  await activePane().getByText(/Movie \d|Show \d/).first().waitFor();
});

await step('search result opens its title page', async () => {
  await activePane().getByText(/Movie \d|Show \d/).first().click();
  await titlePage().waitFor();
  await back();
});

await step('an episode on an official YouTube channel plays from its row', async () => {
  await activePane().getByText('Movie 1', { exact: true }).first().click() /* a series */;
  await titlePage().waitFor();
  const overlay = page.locator('.overlay:not(.leaving)').last();
  const episode = overlay.getByRole('button', { name: /Play episode 1 on YouTube/ });
  await episode.waitFor();
  await episode.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'smoke-shots/youtube-episodes.png' });
  if (await overlay.getByRole('button', { name: /on YouTube/ }).count() !== 2) throw new Error('an episode without an upload is offered');
  await episode.click();
  await page.locator('.yt-player iframe[src*="/embed/ccccccccccc"]').waitFor();
  await page.getByRole('button', { name: 'Close player' }).click();
  await page.locator('.yt-player').waitFor({ state: 'detached' });
  await back();
});

await step('hero Info opens a title page', async () => {
  await goTab('Home');
  // The carousel holds still while the pointer is over it, so the Info button is stable to click.
  // The first title: only the slide on screen can be clicked, and the carousel may have moved on.
  await page.locator('.hero-dot').first().click();
  await page.waitForFunction(() => document.querySelector('.hero-slide').parentElement.scrollLeft < 1);
  await page.locator('.hero-slide').first().locator('.hero-actions:not([inert])').getByText('Info', { exact: true }).click();
  await titlePage().waitFor();
});

await step('title page shows Where to watch with the official service', async () => {
  const where = page.locator('.overlay:not(.leaving)').last().getByRole('region', { name: 'Where to watch' });
  await where.getByText('Netflix', { exact: true }).waitFor();
});

await step('offline: the bar covers no control on a title page', async () => {
  await ctx.setOffline(true);
  try {
    await expectClearOfOfflineBar('title page', '.overlay:not(.leaving) .detail-screen');
    await page.screenshot({ path: 'smoke-shots/offline-title.png' });
  } finally { await ctx.setOffline(false); }
});

await step('a film on the app\'s own YouTube list is offered, next to what a search finds', async () => {
  const row = page.locator('.overlay:not(.leaving)').last().getByRole('region', { name: 'Free on YouTube' });
  await row.getByRole('button', { name: /Tamil.*Studio/ }).waitFor();
  await row.getByRole('button', { name: /Hindi/ }).waitFor();
  await row.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'smoke-shots/youtube-row.png' });
});

await step('a film on an official YouTube channel plays in YouTube\'s player and resumes', async () => {
  const film = page.locator('.overlay:not(.leaving)').last().getByRole('region', { name: 'Free on YouTube' }).getByRole('button', { name: /Hindi/ });
  await film.click();
  const frame = page.locator('.yt-player iframe');
  await frame.waitFor();
  await page.waitForFunction(() => window.__yt);
  await page.waitForTimeout(200);
  await page.waitForTimeout(700);
  await page.screenshot({ path: 'smoke-shots/youtube-player.png' });
  if (await page.locator('.yt-player a').count()) throw new Error('a link out of the app on the player');
  // On its side the video fills the height, and nothing lies over it.
  const upright = page.viewportSize();
  await page.setViewportSize({ width: 915, height: 412 });
  await page.waitForTimeout(300);
  await page.screenshot({ path: 'smoke-shots/youtube-player-landscape.png' });
  const video = await frame.boundingBox();
  const button = await page.getByRole('button', { name: 'Close player' }).boundingBox();
  await page.setViewportSize(upright);
  if (video.height !== 412 || video.width < 412 * 16 / 9 || button.x + button.width > video.x) throw new Error(`landscape layout ${JSON.stringify({ video, button })}`);
  // Back closes the player onto the film's page, with the film paused.
  await page.evaluate(() => window.__cinestreamBack());
  await frame.waitFor({ state: 'detached' });
  if (!(await page.evaluate(() => window.__ytPaused))) throw new Error('not paused on close');
  await film.waitFor();
  await film.click();
  if (!(await frame.getAttribute('src')).includes('start=600')) throw new Error('did not resume');
  await page.evaluate(() => window.__yt.onError({ data: 100 }));
  await page.getByText('taken down from YouTube').waitFor();
  await page.getByRole('button', { name: 'Close player' }).click();
});

await step('Play ends in a player or a clear error, never a blank page', async () => {
  await page.getByText(/^(Play|Resume|Rewatch)\b/).last().click();
  await page.waitForTimeout(5000);
  if ((await visibleText()) < 10) throw new Error('blank after Play');
  if (!addonAsked.some(p => p === '/token123/stream/movie/tt0000001.json')) throw new Error(`the add-on was not asked: ${addonAsked}`);
});

await step('leaving the player returns to the title page', async () => {
  await back();
  await titlePage().waitFor();
  await back();
});

// A remote or keyboard: the new page takes the focus, the screens under it are out of reach.
await step('a title page takes focus, opens once, and Back returns to the poster', async () => {
  await goTab('Home');
  const poster = activePane().locator('.tile[role="button"], .tile [role="button"]:not(.resume-open)').first();
  await poster.focus();
  await poster.evaluate(el => { window.__opener = el; });
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.overlay:not(.leaving)')?.contains(document.activeElement));
  if (await page.locator('.overlay').count() !== 1) throw new Error('two pages opened');
  if (await page.locator('.tab-pane:not([inert])').count()) throw new Error('a covered tab can still be reached');
  await back();
  await page.waitForFunction(() => document.activeElement === window.__opener);
});

// Downloads exist only in the Android app: a second window that says it is one.
await step('a finished download is a button for a keyboard or TV remote', async () => {
  const app = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    await app.addInitScript(() => { window.CapacitorCustomPlatform = { name: 'smoke' }; });
    const phone = await app.newPage();
    phone.setDefaultTimeout(10_000);
    await phone.route(/^https?:\/\/(?!localhost)/, r => r.abort());
    await phone.goto(origin, { waitUntil: 'load' });
    await phone.getByText('Skip', { exact: true }).click();
    await phone.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open('cinestream-offline');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction('downloads', 'readwrite');
        tx.objectStore('downloads').put({ id: 'movie|1000|0|0', state: 'completed', percent: 100, bytes: 5e6, createdAt: 1, streamUrl: 'https://cdn.test/film.mp4', referer: '', subtitles: [],
          media: { id: 1000, title: 'Saved Film', mediaType: 'movie', poster: '', backdrop: '', overview: '', releaseDate: '2024-01-01', voteAverage: 7 } });
        tx.oncomplete = () => { open.result.close(); resolve(); };
      };
    }));
    await phone.reload({ waitUntil: 'load' });
    await phone.locator('nav[aria-label="Main"]').getByRole('button', { name: 'Library', exact: true }).click();
    await phone.getByRole('tab', { name: /^Downloads/ }).click();
    const play = phone.getByRole('button', { name: /^Play Saved Film/ });
    await play.focus();
    if (await play.locator('button').count()) throw new Error('buttons inside the play button');
    await phone.screenshot({ path: 'smoke-shots/downloads.png' });
  } finally { await app.close(); }
});

await step('"What\'s new" shows once after an update, readable in the Light theme', async () => {
  await page.evaluate(() => { localStorage.setItem('cinestream_last_seen_version', '0.0.1'); localStorage.setItem('cinestream_theme', 'light'); });
  await page.reload({ waitUntil: 'load' });
  await page.getByText(/What's New in v/).waitFor();
  await page.getByRole('dialog').getByText('Faster start', { exact: true }).waitFor();
  if (await page.getByRole('dialog').getByText(/#|What's changed/).count()) throw new Error('raw release notes shown');
  const fill = await page.locator('.whats-new-panel').evaluate(el => getComputedStyle(el).backgroundColor);
  if (fill !== 'rgb(255, 255, 255)') throw new Error(`panel is ${fill}`);
  await page.getByText('Got It', { exact: true }).click();
  await page.getByText(/What's New in v/).waitFor({ state: 'hidden' });
  await page.reload({ waitUntil: 'load' });
  await page.locator('img').first().waitFor();
  if (await page.getByText(/What's New in v/).count()) throw new Error('shown again after dismissing');
});

await browser.close();
server.close();
if (problems.length) console.log('\nProblems:\n' + [...new Set(problems)].map(p => `  - ${p}`).join('\n'));
console.log(failed ? `\n${failed} step(s) failed` : '\nAll smoke steps passed');
process.exit(problems.length ? 1 : 0);
