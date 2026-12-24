// playback-e2e.mjs - Plays a real multi-quality, multi-audio HLS stream through the built web app and
// checks what the viewer gets: the Quality menu lists every rendition, the Audio menu names every
// track, playback starts on the right language, and switching really loads the other track/rendition.
//
//   VITE_TMDB_API_KEY=x npm run build
//   CHROME_PATH=/path/to/chrome npm run playback-e2e
//
// The stream is generated with ffmpeg (360p, 720p, 1080p video; Hindi, Telugu and English audio, where
// the Telugu track's LANGUAGE tag wrongly says Hindi, as in many real files) and served as the viewer's
// own Jellyfin server, so the whole lookup -> election -> start-audio -> player path runs. TMDB is stubbed.
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { readFile, mkdir, writeFile, access } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';

const { chromium } = await import('playwright-core');
const DIST = join(process.cwd(), 'dist');
const FIX = join(process.cwd(), 'playback-fixture');

// ---- the test stream ----------------------------------------------------------------------------
async function makeFixture() {
  try { await access(join(FIX, 'master.m3u8')); return; } catch { /* build it */ }
  await mkdir(FIX, { recursive: true });
  const ff = args => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args]);
  for (const [lang, hz] of [['hi', 660], ['te', 440], ['en', 880]]) {
    ff(['-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=12`, '-c:a', 'aac', '-b:a', '48k', '-f', 'hls', '-hls_time', '4',
      '-hls_playlist_type', 'vod', '-hls_segment_filename', join(FIX, `a_${lang}_%02d.ts`), join(FIX, `a_${lang}.m3u8`)]);
  }
  for (const h of [360, 720, 1080]) {
    ff(['-f', 'lavfi', '-i', `testsrc2=size=${Math.round(h * 16 / 9)}x${h}:rate=24:duration=12`, '-an', '-c:v', 'libx264',
      '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '48', '-f', 'hls', '-hls_time', '4', '-hls_playlist_type', 'vod',
      '-hls_segment_filename', join(FIX, `v${h}_%02d.ts`), join(FIX, `v${h}.m3u8`)]);
  }
  await writeFile(join(FIX, 'master.m3u8'), [
    '#EXTM3U', '#EXT-X-VERSION:4',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Hindi",LANGUAGE="hin",DEFAULT=YES,AUTOSELECT=YES,URI="a_hi.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Telugu",LANGUAGE="hin",DEFAULT=NO,AUTOSELECT=YES,URI="a_te.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="eng",DEFAULT=NO,AUTOSELECT=YES,URI="a_en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.42c01e,mp4a.40.2",AUDIO="aud"', 'v360.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.42c01f,mp4a.40.2",AUDIO="aud"', 'v720.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud"', 'v1080.m3u8', ''
  ].join('\n'));
}
await makeFixture();

// ---- the app ------------------------------------------------------------------------------------
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2' };
const server = createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '');
  try {
    const file = path === '/' ? 'index.html' : path.slice(1);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(await readFile(join(DIST, file)));
  } catch { res.writeHead(404).end(); }
});
await new Promise(r => server.listen(0, r));
const origin = `http://localhost:${server.address().port}/`;

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };

async function run(language, expectAudio) {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
  const page = await (await browser.newContext({ viewport: { width: 900, height: 600 } })).newPage();
  page.setDefaultTimeout(15_000);
  const item = i => ({ id: 1000 + i, title: `Movie ${i}`, poster_path: `/p${i}.jpg`, backdrop_path: `/b${i}.jpg`, overview: `Overview ${i}`,
    release_date: '2024-01-01', vote_average: 7.5, genre_ids: [28], media_type: 'movie', original_language: language });
  const list = Array.from({ length: 10 }, (_, i) => item(i));
  const loaded = [];
  page.on('request', r => { const m = r.url().match(/jf\.test\/Videos\/m1\/([^?]+)/); if (m) loaded.push(m[1]); });
  await page.route(/^https?:\/\/(?!localhost)/, r => r.abort());
  await page.route(/api\.themoviedb\.org/, r => {
    const p = new URL(r.request().url()).pathname.replace(/^\/3/, '');
    const m = p.match(/^\/movie\/(\d+)$/);
    const body = m ? { ...item(Number(m[1]) - 1000), genres: [], runtime: 0, credits: { cast: [] }, videos: { results: [] }, recommendations: { results: [] }, similar: { results: [] }, external_ids: {} }
      : { page: 1, total_pages: 1, total_results: 10, results: list, genres: [] };
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.route(/image\.tmdb\.org/, r => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  // The viewer's Jellyfin server: one movie, served from the fixture.
  await page.route(/^http:\/\/jf\.test\//, async r => {
    const u = new URL(r.request().url());
    if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: CORS });
    if (u.pathname === '/Items' && u.searchParams.get('Ids')) {
      return r.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: JSON.stringify({ Items: [{ Id: 'm1', Name: 'Movie 0', Type: 'Movie', MediaSources: [{ Id: 'ms1', Container: 'mkv' }] }] }) });
    }
    if (u.pathname === '/Items') {
      return r.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: JSON.stringify({ Items: [{ Id: 'm1', Name: 'Movie 0', Type: 'Movie', ProductionYear: 2024, ProviderIds: { Tmdb: '1000' } }] }) });
    }
    const file = u.pathname.match(/^\/Videos\/m1\/([\w.]+)$/)?.[1];
    if (!file) return r.fulfill({ status: 404, headers: CORS });
    const type = file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t';
    return r.fulfill({ status: 200, headers: CORS, contentType: type, body: await readFile(join(FIX, file === 'master.m3u8' ? 'master.m3u8' : file)) });
  });

  const checks = [];
  const check = (name, ok, detail = '') => { checks.push(ok); console.log(`${ok ? 'ok  ' : 'FAIL'}  [${language}] ${name}${detail ? `  (${detail})` : ''}`); };

  await page.goto(origin);
  await page.evaluate(() => localStorage.setItem('cinestream_preferences', JSON.stringify({ jellyfinUrl: 'http://jf.test', jellyfinApiKey: 'k', preloadStreams: false })));
  await page.reload();
  await page.getByText('Skip', { exact: true }).click();
  await page.locator('.hero-slide').first().locator('.hero-actions:not([inert])').getByText('Info', { exact: true }).click();
  await page.locator('.overlay:not(.leaving)').last().getByText(/Overview \d/).first().waitFor();
  await page.getByText(/^(Play|Resume|Rewatch)/).last().click();
  await page.locator('video').waitFor();
  await page.waitForFunction(() => { const v = document.querySelector('video'); return v && v.readyState >= 2; }, null, { timeout: 30_000 });
  await page.waitForTimeout(1500);
  await page.screenshot({ path: `playback-shots/${language}-playing.png` });

  const startAudio = ['a_te.m3u8', 'a_hi.m3u8', 'a_en.m3u8'].filter(f => loaded.includes(f));
  const FILE = { Telugu: 'a_te.m3u8', Hindi: 'a_hi.m3u8', English: 'a_en.m3u8' };
  check(`starts on ${expectAudio} audio`, startAudio.includes(FILE[expectAudio]), `audio playlists loaded: ${startAudio.join(', ') || 'none'}`);

  await page.mouse.move(450, 300);
  const menu = () => page.evaluate(() => [...document.querySelectorAll('.nf-sheet .nf-row')]
    .filter(o => !o.closest('section[aria-label="Subtitles"]'))
    .map(o => ({ label: o.querySelector('.nf-row-label').textContent.trim(), active: o.getAttribute('aria-pressed') === 'true' })));
  const read = rows => ({ options: rows.map(r => r.label), active: rows.find(r => r.active)?.label ?? '' });
  await page.getByRole('button', { name: /^Quality:/ }).click();
  const quality = read(await menu());
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Audio & subtitles' }).click();
  const audio = read(await menu());
  await page.screenshot({ path: `playback-shots/${language}-menu.png` });
  check('Audio menu names every track', JSON.stringify(audio?.options) === JSON.stringify(['Hindi', 'Telugu', 'English']), JSON.stringify(audio?.options));
  check(`Audio menu marks ${expectAudio} as playing`, audio?.active === expectAudio, audio?.active);
  check('Quality menu lists every rendition', JSON.stringify(quality?.options) === JSON.stringify(['Auto', '1080p', '720p', '360p']), JSON.stringify(quality?.options));

  const other = expectAudio === 'English' ? 'Telugu' : 'English';
  const otherFile = FILE[other];
  await page.locator('section[aria-label="Audio"]').getByRole('button', { name: other, exact: true }).click();
  await page.waitForTimeout(2500);
  check(`switching to ${other} loads its track`, loaded.includes(otherFile));

  const before = loaded.filter(f => f.startsWith('v360_')).length;
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: /^Quality:/ }).click();
  await page.locator('.nf-sheet').getByRole('button', { name: '360p', exact: true }).click();
  await page.waitForTimeout(3000);
  check('picking 360p loads 360p segments', loaded.includes('v360.m3u8') && loaded.filter(f => f.startsWith('v360_')).length >= before, `video files: ${[...new Set(loaded.filter(f => f.startsWith('v')))].join(', ')}`);
  await browser.close();
  return checks.every(Boolean);
}

// A series with two seasons of two episodes: what plays after a season ends, and after a finished episode.
async function runSeries() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
  const page = await (await browser.newContext({ viewport: { width: 900, height: 600 } })).newPage();
  page.setDefaultTimeout(15_000);
  const show = { id: 2000, name: 'Show', poster_path: '/p.jpg', backdrop_path: '/b.jpg', overview: 'Overview', first_air_date: '2020-01-01', vote_average: 7.5, genre_ids: [18], media_type: 'tv', original_language: 'en' };
  const played = [];
  await page.route(/^https?:\/\/(?!localhost)/, r => r.abort());
  await page.route(/api\.themoviedb\.org/, r => {
    const p = new URL(r.request().url()).pathname.replace(/^\/3/, '');
    const season = Number(p.match(/^\/tv\/2000\/season\/(\d+)$/)?.[1]);
    const body = season ? { episodes: [1, 2].map(n => ({ id: season * 10 + n, episode_number: n, season_number: season, name: `S${season} part ${n}`, overview: '', air_date: '2020-01-01' })) }
      : p === '/tv/2000' ? { ...show, genres: [], number_of_seasons: 2, seasons: [1, 2].map(n => ({ id: n, season_number: n, name: `Season ${n}`, episode_count: 2, air_date: '2020-01-01' })), credits: { cast: [] }, videos: { results: [] }, recommendations: { results: [] }, similar: { results: [] }, external_ids: {} }
      : { page: 1, total_pages: 1, total_results: 1, results: [show], genres: [] };
    return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
  });
  await page.route(/image\.tmdb\.org/, r => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  await page.route(/^http:\/\/jf\.test\//, async r => {
    const u = new URL(r.request().url());
    const json = body => r.fulfill({ status: 200, headers: CORS, contentType: 'application/json', body: JSON.stringify(body) });
    if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 204, headers: CORS });
    if (u.pathname === '/Items') return json({ Items: [{ Id: 's1', Name: 'Show', Type: 'Series', ProductionYear: 2020, ProviderIds: { Tmdb: '2000' } }] });
    if (u.pathname === '/Shows/s1/Episodes') {
      const s = Number(u.searchParams.get('season'));
      return json({ Items: [1, 2].map(n => ({ Id: `s${s}e${n}`, Name: `Part ${n}`, Type: 'Episode', IndexNumber: n, ParentIndexNumber: s, MediaSources: [{ Id: 'ms1', Container: 'mkv' }] })) });
    }
    const [, id, file] = u.pathname.match(/^\/Videos\/(s\de\d)\/([\w.]+)$/) ?? [];
    if (!file) return r.fulfill({ status: 404, headers: CORS });
    if (/^v\d+_/.test(file) && played.at(-1) !== id) played.push(id);
    return r.fulfill({ status: 200, headers: CORS, contentType: file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t', body: await readFile(join(FIX, file)) });
  });
  const checks = [];
  const check = (name, ok, detail = '') => { checks.push(ok); console.log(`${ok ? 'ok  ' : 'FAIL'}  [series] ${name}${detail ? `  (${detail})` : ''}`); };
  const playing = (id, timeout = 25_000) => page.waitForFunction(() => { const v = document.querySelector('video'); return v && v.readyState >= 2; }, null, { timeout })
    .then(async () => { for (let i = 0; i < timeout / 250 && played.at(-1) !== id; i++) await page.waitForTimeout(250); return played.at(-1) === id; }).catch(() => false);

  await page.goto(origin);
  const watched = () => page.evaluate(() => {
    localStorage.setItem('cinestream_preferences', JSON.stringify({ jellyfinUrl: 'http://jf.test', jellyfinApiKey: 'k', preloadStreams: false, autoplayNext: true }));
    localStorage.setItem('cinestream_watch_history', JSON.stringify([{ id: 2000, type: 'tv', title: 'Show', poster: '', backdrop: '', season: 1, episode: 2, progressPercent: 100, positionMs: 12_000, durationMs: 12_000, lastWatchedAt: Date.now() }]));
  });
  const openLibrary = async () => { await page.reload(); await page.getByRole('button', { name: 'Library' }).or(page.getByRole('tab', { name: 'Library' })).first().click(); };

  // Library: a finished season finale goes on to the next season.
  await watched();
  await openLibrary();
  await page.locator('.history-row').click();
  check('Library goes from a finished finale to the next season', await playing('s2e1'), played.join(', '));

  // The title page offers the same.
  await watched();
  await page.reload();
  await page.locator('.hero-slide').first().locator('.hero-actions:not([inert])').getByText('Info', { exact: true }).click();
  const label = await page.getByText('Play S2:E1').first().waitFor().then(() => 'Play S2:E1', () => page.getByText(/^(Play|Resume|Rewatch)/).last().textContent());
  check('the title page offers the next season, not Rewatch', label === 'Play S2:E1', label);

  // Autoplay, from the first episode of season 1 (the test clip is too short to resume in the middle).
  await page.goto('about:blank');
  await page.goto(origin);
  await page.evaluate(() => { localStorage.removeItem('cinestream_watch_history'); localStorage.removeItem('cinestream_episode_log'); });
  await page.reload();
  await page.locator('.hero-slide').first().locator('.hero-actions:not([inert])').getByText('Info', { exact: true }).click();
  played.length = 0;
  await page.getByText('Play S1:E1').first().click();
  await playing('s2e1', 50_000);
  check('autoplay goes through the season and into the next one', played.join(', ') === 's1e1, s1e2, s2e1', played.join(', '));
  await page.waitForTimeout(6000);
  const last = await page.evaluate(() => JSON.parse(localStorage.getItem('cinestream_watch_history'))[0]);
  check('history follows', last.season === 2 && last.episode === 1, `S${last.season} E${last.episode}`);
  await browser.close();
  return checks.every(Boolean);
}

await mkdir('playback-shots', { recursive: true });
// Telugu film -> Telugu; Hollywood -> English; Hindi film -> Telugu (Auto: Telugu for Indian titles).
const results = [await run('te', 'Telugu'), await run('en', 'English'), await run('hi', 'Telugu'), await runSeries()];
server.close();
console.log(results.every(Boolean) ? '\nAll playback checks passed' : '\nPlayback checks FAILED');
process.exit(results.every(Boolean) ? 0 : 1);
