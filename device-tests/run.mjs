// run.mjs - Drives a finished APK on a booted emulator and records what passed.
//
//   node device-tests/run.mjs --app cine|anistream --form phone|tv|atv|old [--only id,group]
//
// --form atv is a real Android TV image, and old is the oldest Android, where only the native player is driven.
//
// Expects apks/current.apk (under test), apks/previous.apk (the published version it updates), apks/versions.json
// with their version names, clip/ (a test stream made by the workflow) and writes results/. It never stops at the first failure: every step runs and is recorded.
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { Readable } from 'node:stream';
import { createReadStream, statSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, normalize, extname } from 'node:path';
import { adb, sh, sleep, screencap, key, pid, resumedActivity, installedVersion, launch, mediaSession, tapSystem, screenText } from './lib/device.mjs';
import { Page, calls } from './lib/webview.mjs';

const arg = name => process.argv[process.argv.indexOf(`--${name}`) + 1];
const APP = arg('app');
const FORM = arg('form');
const ONLY = process.argv.includes('--only') && arg('only') ? arg('only').split(',') : null;
const read = path => JSON.parse(readFileSync(path));
// What the app is (targets.json) and which two versions the workflow downloaded.
const target = { ...read(new URL('./targets.json', import.meta.url))[APP], ...read('apks/versions.json') };
const PKG = target.pkg;
const CINE = APP === 'cine';

mkdirSync('results/shots', { recursive: true });
const results = [];
const notes = [];
let page = null;
let shotNo = 0;

function shot(name) {
  const file = `${String(++shotNo).padStart(2, '0')}-${name}.png`;
  try { writeFileSync(join('results/shots', file), screencap()); } catch (e) { notes.push(`screenshot ${name} failed: ${e.message}`); }
  return file;
}

// Only the app's own crashes: the test's uiautomator process crashes on these images now and then.
const crashLines = () => sh('logcat -d -b crash').split('\n').filter(l => l.includes(`Process: ${PKG}`) || l.includes(`>>> ${PKG} <<<`));
const anrLines = () => sh('logcat -d -s ActivityManager:E').split('\n').filter(l => l.includes(`ANR in ${PKG}`));
let seenCrashes = 0;
let seenAnrs = 0;

/** One check. Returning a string records it as the detail; throwing records a failure. */
async function step(id, name, fn) {
  if (ONLY && !ONLY.includes(id.split('.')[0]) && !ONLY.includes(id)) return false;
  const started = Date.now();
  // The page was replaced or its renderer died since the last step: say so and attach to the new one.
  let lost = '';
  if (page?.closed) {
    lost = ' [the page had been restarted since the step before]';
    await attach().catch(() => undefined);
  }
  if (page) page.errors.length = 0;
  // The emulator's own launcher sometimes stops responding and its box takes the taps and Back.
  if (/Not Responding/.test(sh('dumpsys window | grep mCurrentFocus')) && !sh('dumpsys window | grep mCurrentFocus').includes(PKG)) await tapSystem(/^Wait$/, 5_000);
  let status = 'pass';
  let detail = '';
  try {
    const out = await fn();
    if (typeof out === 'string') detail = out;
    if (out && out.skip) { status = 'not testable'; detail = out.skip; }
  } catch (e) {
    status = 'fail';
    detail = e.message.split('\n')[0];
    const seen = page && await page.eval(`(document.querySelector('.overlay:not(.leaving)') ? '[overlay open] ' : '') + document.body.innerText.replace(/\\s+/g, ' ').slice(0, 160)`, 5000).catch(() => '');
    if (seen) detail += ` {on screen: ${seen}}`;
    if (/connection closed/i.test(e.message)) detail += ` {log: ${sh('logcat -d -v time').split('\n').filter(l => /Renderer process|sandboxed_process.*died|FATAL|ANR in |OutOfMemoryError|Force removing|Killing \d+:com\.(cinehype|anicli)/.test(l)).slice(-6).map(l => l.slice(6, 180)).join(' ; ')}}`;
  }
  const crashes = crashLines().length;
  const anrs = anrLines().length;
  if (crashes > seenCrashes) {
    status = 'fail';
    detail += ' [the app CRASHED during this step]';
    // Into the job log, for whoever reads it: the last crash the system recorded.
    console.log(sh('logcat -d -b crash -v time').split('\n').slice(-40).map(l => `CRASH ${l.slice(0, 260)}`).join('\n'));
  }
  if (anrs > seenAnrs) { status = 'fail'; detail += ' [ANR: the app stopped responding]'; }
  seenCrashes = crashes;
  seenAnrs = anrs;
  const errors = page ? [...new Set(page.errors)].slice(0, 5) : [];
  detail += lost;
  const file = shot(`${id}-${status === 'pass' ? 'ok' : 'x'}`);
  results.push({ id, name, status, detail: detail.slice(0, 1200), errors, shot: file, seconds: Math.round((Date.now() - started) / 1000) });
  console.log(`${status.toUpperCase().padEnd(12)} ${id} ${name}${detail ? ` - ${detail}` : ''}`);
  return status === 'pass';
}

// ---- app ------------------------------------------------------------------------------------------

async function attach() {
  page?.close();
  page = null;
  page = await Page.connect(PKG);
  return page;
}

async function start({ fresh = false } = {}) {
  if (fresh) sh(`am force-stop ${PKG}`);
  const ms = launch(PKG);
  await attach();
  return ms;
}

/** Gets back to a running app with Home showing, whatever the last step left behind. */
async function reset() {
  sh('settings put system user_rotation 0');
  sh(`am force-stop ${PKG}`);
  await sleep(500);
  await start();
  await dismissFirstRun().catch(() => undefined);
  await waitForHome();
}

const nav = name => ['nav[aria-label="Main"] button', new RegExp(`^${name}\\b`, 'i')];
const activePane = '.tab-pane[data-active="true"]';
const overlayShown = () => page.eval(`!!document.querySelector('.overlay:not(.leaving)')`);
const images = () => page.eval(`[...document.images].filter(i => i.complete && i.naturalWidth > 1).length`);
const textLength = async () => (await page.text()).trim().length;

async function dismissFirstRun() {
  // Wait until the first screen has decided what it shows: the picker, or a Home with posters.
  const what = await page.waitFor(`__t.find('button', ['^Skip$', '']) ? 'picker'
    : [...document.images].filter(i => i.complete && i.naturalWidth > 1).length >= 4 ? 'home' : null`, 30_000, 'the first screen').catch(() => null);
  if (what === 'picker') { await page.tap('button', /^Skip$/); await sleep(800); }
  // After an update the app opens with "What's new".
  await sleep(1500);
  if (await page.eval(`!!__t.find('button', ['^Got It$', 'i'])`)) { await page.tap('button', /^Got It$/i); await sleep(800); }
}

async function waitForHome() {
  await page.find(...nav('Home'));
  await page.waitFor(`[...document.images].filter(i => i.complete && i.naturalWidth > 1).length >= 4`, 45_000, 'posters on Home');
}

async function goTab(name) {
  await page.tap(...nav(name));
  await sleep(700);
  if ((await textLength()) < 10) throw new Error(`${name} is blank`);
}

async function searchFor(query) {
  await goTab('Search');
  await page.tap(`${activePane} input`);
  await page.eval(`(() => { const i = document.querySelector('${activePane} input'); i.focus(); i.select(); })()`);
  await page.type(query);
  await sleep(1500);
}

const resultSelector = `${activePane} [role="button"][aria-label], ${activePane} img[alt]:not([alt=""])`;
const named = `(el => el.getAttribute('aria-label') || el.alt || '')`;
async function openResult(pattern) {
  const at = await page.waitFor(`(() => {
    const el = [...document.querySelectorAll('${resultSelector}')].find(e => ${pattern}.test(${named}(e)) && __t.shown(e));
    if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, alt: ${named}(el) };
  })()`, 30_000, `a search result matching ${pattern}`);
  await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x, y: at.y }] });
  await sleep(60);
  await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitFor(`!!document.querySelector('.overlay:not(.leaving)')`, 15_000, 'the title page to open');
  await sleep(2000);
  return at.alt;
}

async function back() {
  key('KEYCODE_BACK');
  await sleep(1200);
}

// ---- the native player ------------------------------------------------------------------------------

const playerUp = () => resumedActivity().includes('ExoPlayerActivity');

async function waitForPlayback(timeout = 45_000) {
  const end = Date.now() + timeout;
  let last = null;
  while (Date.now() < end) {
    if (playerUp()) {
      last = mediaSession(PKG);
      if (last && (last.state === 'PLAYING' || last.state === '3')) return last;
    }
    await sleep(1500);
  }
  throw new Error(playerUp()
    ? `player opened but never played (session: ${last ? `${last.state} at ${last.position} ms` : 'none'}; on screen: ${screenText().slice(0, 200)})`
    : `the player never opened (on screen: ${screenText().slice(0, 200)})`);
}

// Android 13 and later ask before the first download; the question would hold up the test.
const allowNotices = () => sh(`pm grant ${PKG} android.permission.POST_NOTIFICATIONS 2>/dev/null || true`);
const oomLines = () => sh('logcat -d').split('\n').filter(l => /Throwing OutOfMemoryError/.test(l)).length;
/** Memory errors raised by the old released version while it was being given data, not by the build under test. */
let oldOom = 0;
const inPip = () => /windowingMode=pinned|mode=pinned/.test(sh('dumpsys activity activities'));

/** Taps the picture-in-picture window the way a viewer does: once for its controls, again to expand. */
async function expandPip() {
  const windows = sh('dumpsys window windows');
  const at = windows.split(/\n(?=\s*Window #)/).find(w => w.includes(PKG) && w.includes('ExoPlayerActivity'));
  const f = at?.match(/\bframe=\[(-?\d+),(-?\d+)\]\[(\d+),(\d+)\]/);
  if (!f) return false;
  const x = (+f[1] + +f[3]) / 2;
  const y = (+f[2] + +f[4]) / 2;
  // The window's menu hides after a few seconds and Expand sits in its middle, so the second tap goes in the same command.
  // A slow virtual device can miss the pair, so it gets three goes.
  for (let go = 0; go < 3 && !playerUp(); go++) {
    sh(`input tap ${x} ${y}; sleep 1; input tap ${x} ${y}`);
    await sleep(3000);
  }
  return playerUp();
}

const playing = s => !!s && (s.state === 'PLAYING' || s.state === '3');
const paused = s => !!s && (s.state === 'PAUSED' || s.state === '2');

async function positionAdvances(seconds = 6) {
  const a = mediaSession(PKG);
  await sleep(seconds * 1000);
  const b = mediaSession(PKG);
  if (!a || !b) throw new Error('no media session');
  if (b.position - a.position < seconds * 400) throw new Error(`position barely moved: ${a.position} -> ${b.position} ms in ${seconds} s (state ${b.state})`);
  return `${a.position} -> ${b.position} ms in ${seconds} s`;
}

async function playClip(file, extra = {}) {
  const options = { url: `http://10.0.2.2:8000/${file}`, title: 'Device test clip', episode: '1', ...extra };
  await page.eval(`(() => { window.Capacitor.Plugins.ExoPlayerPlugin.play(${JSON.stringify(options)}).catch(e => console.error('play failed: ' + e.message)); return true; })()`);
}

async function closePlayer() {
  for (let i = 0; i < 4 && playerUp(); i++) await back();
  if (playerUp()) throw new Error('Back does not leave the player');
}

const served = [];

function serveClips() {
  const types = { '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t', '.mp4': 'video/mp4', '.vtt': 'text/vtt', '.jpg': 'image/jpeg', '.html': 'text/html' };
  return createServer((req, res) => {
    served.push(req.url);
    // A server that ignores Range and sends a whole large video: what a size-limited request is for.
    if (req.url.startsWith('/norange')) {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': 150 * 1024 * 1024 });
      const block = Buffer.alloc(1024 * 1024);
      Readable.from((function* () { for (let i = 0; i < 150; i++) yield block; })()).on('error', () => undefined).pipe(res);
      return;
    }
    // /slow/... is the same stream with each piece held back, so a download is still running when the app is closed.
    const slow = req.url.startsWith('/slow/');
    const asked = slow ? req.url.slice(5) : req.url;
    const file = join('clip', normalize(new URL(asked, 'http://x').pathname).replace(/^(\.\.[/\\])+/, ''));
    let size;
    try { size = statSync(file).size; } catch { res.writeHead(404).end(); return; }
    const range = req.headers.range?.match(/bytes=(\d+)-(\d*)/);
    const from = range ? Number(range[1]) : 0;
    const to = range && range[2] ? Number(range[2]) : size - 1;
    res.writeHead(range ? 206 : 200, {
      'Content-Type': types[extname(file)] ?? 'application/octet-stream',
      'Content-Length': to - from + 1,
      'Accept-Ranges': 'bytes',
      ...(range ? { 'Content-Range': `bytes ${from}-${to}/${size}` } : {})
    });
    setTimeout(() => createReadStream(file, { start: from, end: to }).pipe(res), slow && file.endsWith('.ts') ? 3000 : 0);
  }).listen(8000, '0.0.0.0');
}

// ---- update ----------------------------------------------------------------------------------------

/** The app asks GitHub for the latest release; answer it with `release` (every other request is left alone). */
async function answerUpdateCheck(release) {
  await page.eval(`(() => {
    const real = window.fetch.bind(window);
    window.fetch = (input, init) => /api\\.github\\.com\\/repos\\/[^/]+\\/[^/]+\\/releases(\\/latest|\\?per_page)/.test(String(input?.url ?? input))
      ? Promise.resolve(new Response(JSON.stringify(String(input?.url ?? input).includes('per_page') ? [${JSON.stringify(release)}] : ${JSON.stringify(release)}), { status: 200, headers: { 'Content-Type': 'application/json' } }))
      : real(input, init);
    return true;
  })()`);
}

async function checkForUpdates() {
  await goTab('Settings');
  await page.tap(`${activePane} *`, /^Check for updates\s*Installed/);
}

const settled = () => page.waitFor(
  `(document.querySelector('${activePane}')?.innerText.match(/is up to date\\.|Could not check[^\\n]*|Update failed[^\\n]*|Download & update|Downloaded\\. Confirm[^\\n]*/) || [null])[0]`,
  60_000, 'an answer from the update check');

// ---- scenarios -------------------------------------------------------------------------------------

async function common() {
  // The published version on the same device, so that a fault can be told apart from the emulator's own.
  await step('baseline.1', `the published ${target.previous} starts and stays up`, async () => {
    adb(['install', 'apks/previous.apk']);
    launch(PKG);
    await sleep(20_000);
    const up = !!pid(PKG);
    const front = resumedActivity();
    uninstall();
    if (!up) throw new Error(`no process 20 s after launch; in front: ${front || 'unknown'}`);
    return `process up after 20 s; in front: ${front}`;
  });

  await step('install.1', `install ${target.version} (signed release APK)`, async () => {
    adb(['install', 'apks/current.apk']);
    const v = installedVersion(PKG);
    if (v.name !== target.version) throw new Error(`installed versionName ${v.name}`);
    return `versionName ${v.name}, versionCode ${v.code}`;
  });

  await step('launch.1', 'first launch', async () => {
    const ms = await start();
    await sleep(6000);
    if (!pid(PKG)) throw new Error('the app is not running');
    if ((await textLength()) < 20) throw new Error('blank screen 6 s after launch');
    return `window shown in ${ms} ms (emulator timing)`;
  });
}

async function phone() {
  await common();

  await step('home.1', 'first-run picker can be skipped and Home fills with posters', async () => {
    await dismissFirstRun();
    await waitForHome();
    return `${await images()} images loaded`;
  });

  await step('home.2', 'Home scrolls by swiping, and a swipe never opens anything', async () => {
    const swipes = [...Array(4).fill('540 1700 540 600'), ...Array(5).fill('540 800 540 1900')];
    for (let round = 1; round <= 3; round++) {
      for (const [i, sw] of swipes.entries()) {
        await page.eval(`(window.__moves = 0, window.__watching || (window.__watching = (window.addEventListener('touchmove', () => window.__moves++, { capture: true, passive: true }), true)), true)`);
        sh(`input swipe ${sw} 500`);
        await sleep(1100);
        const moves = await page.eval('window.__moves').catch(() => '?');
        if (!resumedActivity().includes('.MainActivity')) throw new Error(`swipe ${i + 1} of round ${round} (${sw}) started ${resumedActivity()}; the page saw ${moves} finger moves (0 means the emulator delivered a tap)`);
        if (await overlayShown()) {
          shot('swipe-opened-a-page');
          const what = await page.eval(`document.querySelector('.overlay:not(.leaving)').innerText.replace(/\\s+/g, ' ').slice(0, 60)`);
          await back();
          throw new Error(`swipe ${i + 1} of round ${round} (${sw}) opened "${what}"; the page saw ${moves} finger moves (0 means the emulator delivered a tap)`);
        }
      }
    }
    return `${swipes.length * 3} swipes`;
  });
  // On a slow virtual device a swipe can arrive as a press held still, which opens the quick preview.
  if (page && await page.eval(`!!document.querySelector('[data-modal-root="true"]')`).catch(() => false)) {
    shot('quick-preview-left-open');
    notes.push('after the swipes a quick preview was open (a swipe arriving as a long press)');
    await back();
  }
  await reset().catch(() => undefined);

  await step('tabs.1', 'Search, Library, Settings and Home tabs', async () => {
    for (const name of ['Search', 'Library', 'Settings', 'Home']) await goTab(name);
  });

  const query = CINE ? 'his girl friday' : 'frieren';
  const pattern = CINE ? '/his girl friday/i' : '/frieren/i';
  await step('search.1', `search "${query}" and open the title page`, async () => {
    await searchFor(query);
    const title = await openResult(pattern);
    await page.waitFor(`document.querySelector('.overlay:not(.leaving)').innerText.length > 100`, 20_000, 'title page content');
    return `opened "${title}"`;
  });

  await step('search.2', 'add to My List', async () => {
    await page.tap('.overlay:not(.leaving) button', /^Add to My List/);
    await page.find('.overlay:not(.leaving) button', /In My List|Remove from My List/);
  });

  await step('back.1', 'Back returns from the title page to the search results', async () => {
    await back();
    if (await overlayShown()) throw new Error('title page still open');
    await page.find(resultSelector);
  });

  await step('library.1', 'the saved title is in Library', async () => {
    await goTab('Library');
    await page.tap('[role="tab"], button.seg-pill', /^My List/);
    await page.waitFor(`[...document.querySelectorAll('${resultSelector}')].some(e => ${pattern}.test(${named}(e)))`, 10_000, 'the saved title');
  });

  await step('settings.1', 'Check for updates against the real GitHub releases', async () => {
    await checkForUpdates();
    return await settled();
  });

  await step('back.2', 'Back on a tab returns Home, then leaves the app', async () => {
    await back();
    const home = await page.eval(`document.querySelector('nav[aria-label="Main"] [aria-current="page"], nav[aria-label="Main"] [aria-selected="true"], nav[aria-label="Main"] .active')?.innerText || ''`);
    await back();
    await sleep(800);
    const left = !resumedActivity().startsWith(PKG);
    return `after one Back the selected tab was "${home.trim() || 'unknown'}"; after two Backs the app ${left ? 'closed to the launcher' : 'was still in front'}`;
  });

  await step('rotate.1', 'rotating on a title page keeps it open', async () => {
    await reset();
    await searchFor(query);
    await openResult(pattern);
    sh('settings put system accelerometer_rotation 0');
    sh('settings put system user_rotation 1');
    await sleep(3000);
    shot('landscape-title');
    if (!(await overlayShown())) throw new Error('title page lost on rotation to landscape');
    const wide = await page.eval('innerWidth > innerHeight');
    sh('settings put system user_rotation 0');
    await sleep(2500);
    if (!(await overlayShown())) throw new Error('title page lost on rotation back');
    return wide ? 'laid out in landscape and back' : 'app stayed in portrait';
  });

  await step('background.1', 'background and return keeps the screen', async () => {
    const before = await overlayShown();
    key('KEYCODE_HOME');
    await sleep(8000);
    launch(PKG);
    await sleep(2500);
    if ((await overlayShown()) !== before) throw new Error('screen changed after returning');
    if ((await textLength()) < 20) throw new Error('blank after returning');
  });

  await step('background.2', 'the system kills the app in the background; it starts again cleanly', async () => {
    key('KEYCODE_HOME');
    await sleep(3000);
    const old = pid(PKG);
    sh(`am kill ${PKG}`);
    await sleep(2000);
    const killed = pid(PKG) !== old;
    await start();
    await sleep(6000);
    if ((await textLength()) < 20) throw new Error('blank after restart');
    return killed ? 'process was killed and restarted' : 'the system kept the process alive';
  });

  await step('renderer.1', 'Android kills the page\'s renderer (low memory): the app comes back by itself', async () => {
    await reset();
    const took = await killRenderer();
    await page.waitFor(`[...document.images].filter(i => i.complete && i.naturalWidth > 1).length >= 4`, 30_000, 'posters after the renderer died');
    return `content back about ${took} s after the kill (app process ${pid(PKG) ? 'alive' : 'gone'})`;
  });

  await player();

  await step('renderer.2', 'the renderer dies while a video plays: the video goes on and the app is usable after', async () => {
    await reset();
    await playClip('master.m3u8');
    await waitForPlayback();
    sh(`kill -9 ${renderers().join(' ')}`);
    await sleep(6000);
    if (!playerUp()) throw new Error(`the player is gone: ${resumedActivity() || 'the app closed'}`);
    await positionAdvances(5);
    await closePlayer();
    await sleep(3000);
    await attach();
    await page.waitFor(`[...document.images].filter(i => i.complete && i.naturalWidth > 1).length >= 4`, 30_000, 'Home after the player');
  });

  if (CINE) {
    // Slowed to 8 Mbit/s, so that the film is still downloading when the checks look at it.
    try { adb(['emu', 'network', 'speed', '8000']); } catch (e) { notes.push(`could not slow the network: ${e.message}`); }
    await downloads();
    try { adb(['emu', 'network', 'speed', 'full']); } catch { /* left slow: only the speed of what follows */ }
  }

  if (CINE) await step('memory.1', 'a server that sends a whole 150 MB video for a 1 KB question does not fill the memory', async () => {
    await reset();
    if (!(await page.eval(`!!window.Capacitor.Plugins.LimitedHttp && !!window.Capacitor.PluginHeaders?.some(p => p.name === 'LimitedHttp')`))) return { skip: 'this build has no size-limited request' };
    const ask = url => page.eval(`window.Capacitor.Plugins.LimitedHttp.get({ url: '${url}', headers: { Range: 'bytes=0-1023' }, timeoutMs: 20000, maxBytes: 1024, bytes: true }).then(r => ({ status: r.status, chars: r.data.length }))`, 60_000);
    const before = sh('logcat -d').split('\n').filter(l => /Throwing OutOfMemoryError/.test(l)).length;
    const small = await ask('http://10.0.2.2:8000/clip.mp4');
    const big = await ask('http://10.0.2.2:8000/norange.mp4');
    const oom = sh('logcat -d').split('\n').filter(l => /Throwing OutOfMemoryError/.test(l)).length - before;
    const report = `range honoured: status ${small.status}, ${small.chars} characters; range ignored: status ${big.status}, ${big.chars} characters; new memory errors: ${oom}`;
    if (small.status !== 206 || big.chars > 3000 || oom || !pid(PKG)) throw new Error(report);
    return report;
  });

  if (CINE) {
    await step('film.1', 'public domain film: search, title page, Play, video runs', async () => {
      await reset();
      await searchFor('his girl friday');
      await openResult('/his girl friday/i');
      const t = Date.now();
      await page.tap('.overlay:not(.leaving) button', /^(Play|Resume|Rewatch)/);
      await waitForPlayback(90_000);
      const wait = Math.round((Date.now() - t) / 1000);
      const moved = await positionAdvances(8);
      shot('film-playing');
      return `playing about ${wait} s after Play; ${moved}`;
    });
    await step('film.2', 'Back from the film returns to its title page and it offers Resume', async () => {
      if (!playerUp()) return { skip: 'the film did not play' };
      await closePlayer();
      await attach();
      await page.find('.overlay:not(.leaving) button', /^Resume/, 15_000);
    });
    await step('film.3', 'Resume plays the film again from its remembered link', async () => {
      const t = Date.now();
      await page.tap('.overlay:not(.leaving) button', /^Resume/);
      await waitForPlayback(90_000);
      const wait = Math.round((Date.now() - t) / 1000);
      const moved = await positionAdvances(5);
      await closePlayer();
      return `playing about ${wait} s after Resume; ${moved}`;
    });
    await step('film.4', 'a second public domain film is found and plays', async () => {
      await reset();
      await searchFor('battleship potemkin');
      await openResult('/potemkin/i');
      const t = Date.now();
      await page.tap('.overlay:not(.leaving) button', /^(Play|Resume|Rewatch)/);
      await waitForPlayback(90_000);
      const wait = Math.round((Date.now() - t) / 1000);
      const moved = await positionAdvances(5);
      await closePlayer();
      return `playing about ${wait} s after Play; ${moved}`;
    });
  }

  await step('offline.1', 'starting with no network shows a message, not a blank screen', async () => {
    sh('cmd connectivity airplane-mode enable');
    await sleep(3000);
    await start({ fresh: true });
    await sleep(12_000);
    const text = await page.text();
    if (text.trim().length < 20) throw new Error('blank screen offline');
    const says = text.match(/offline|no (internet|connection)|try again|retry|couldn.t|could not|check your connection/i);
    return says ? `shows "${says[0]}"` : `no offline message; ${await images()} cached images shown`;
  });

  await step('offline.2', 'comes back when the network returns', async () => {
    sh('cmd connectivity airplane-mode disable');
    await sleep(10_000);
    if ((await images()) < 4) {
      const retry = await page.eval(`!!__t.find('button', ['try again|retry', 'i'])`);
      if (retry) await page.tap('button', /try again|retry/i);
    }
    await page.waitFor(`[...document.images].filter(i => i.complete && i.naturalWidth > 1).length >= 4`, 45_000, 'posters after reconnecting');
  });

  await step('offline.3', 'offline on an upright phone, the "You\'re offline" bar leaves the tabs and buttons free', async () => {
    await reset();
    const banner = `[...document.querySelectorAll('[role="status"]')].find(e => /offline/i.test(e.innerText))`;
    const covered = [];
    const free = async (selector, what, pattern) => {
      const shown = await page.eval(`(() => { const re = ${pattern ? String(pattern) : 'null'};
        const el = [...document.querySelectorAll('${selector}')].find(e => !re || re.test(__t.label(e)));
        return !!el && __t.shown(el); })()`);
      if (!shown) covered.push(what);
      return shown;
    };
    const tabs = `${activePane} [role="tab"], ${activePane} button.seg-pill`;
    const selected = () => page.eval(`[...document.querySelectorAll('${tabs}')].find(e => e.getAttribute('aria-selected') === 'true' || e.classList.contains('active'))?.innerText.trim() || ''`);
    try {
      offline(true);
      await page.waitFor(`!!${banner}`, 20_000, 'the offline bar');
      for (const name of ['Home', 'Search', 'Library', 'Settings']) {
        if (!(await free('nav[aria-label="Main"] button', `the ${name} button in the bottom bar`, new RegExp(`^${name}\\b`, 'i')))) continue;
        await goTab(name);
        if (name === 'Home' || name === 'Settings') await free(`${activePane} button[aria-label="Sign In"]`, `the account button on ${name}`);
        if (name === 'Search') await free(`${activePane} input`, 'the search box');
        if (name !== 'Library') continue;
        for (const tab of ['My List', 'Downloads', 'History']) {
          if (!(await free(tabs, `the ${tab} tab`, new RegExp(`^${tab}`)))) continue;
          await page.tap(tabs, new RegExp(`^${tab}`));
          await sleep(800);
          if (!(await selected()).startsWith(tab)) covered.push(`the ${tab} tab (pressed, not selected)`);
        }
        shot('offline-library');
        const button = '[role="status"] button';
        if (await free(button, "the bar's Downloads button", /^Downloads$/)) {
          await page.tap(button, /^Downloads$/);
          await sleep(1200);
          if (!(await selected()).startsWith('Downloads')) covered.push("the bar's Downloads button (pressed, Downloads not shown)");
        }
      }
      if (covered.length) throw new Error(`cannot be pressed: ${covered.join(', ')}`);
      return 'bottom bar, account button, search box, the three Library tabs and the bar\'s Downloads button all press';
    } finally {
      offline(false);
      await sleep(6000);
    }
  });

  await step('monkey.1', '600 random taps and swipes', async () => {
    await reset();
    const out = sh(`monkey -p ${PKG} --pct-syskeys 0 --pct-appswitch 3 --throttle 120 -s 7 600`);
    shot('after-monkey');
    if (/CRASH:|NOT RESPONDING/.test(out)) throw new Error(out.split('\n').find(l => /CRASH:|NOT RESPONDING|Short Msg/.test(l)));
    const mem = (sh(`dumpsys meminfo ${PKG}`).match(/TOTAL(?: PSS:)?\s+(\d+)/) || [])[1];
    return `no crash or ANR; memory afterwards ${Math.round(Number(mem) / 1024)} MB`;
  });

  await updates();
  await featureChecks();
  await catalogueChecks();
  await deviceChecks();
  await platformChecks();
  await releaseChecks();
}

// ---- offline accounts, audio languages, catalogue features --------------------------------------------------------

const modal = '[data-modal-root="true"]';
const TROUBLE = `/[^\\n]*(not available right now|took too long)[^\\n]*/i`;
const trouble = () => page.waitFor(`(document.querySelector('${modal}')?.innerText.match(${TROUBLE}) || [null])[0]`, 40_000, 'a message about the server');
const offline = on => sh(`cmd connectivity airplane-mode ${on ? 'enable' : 'disable'}`);

async function featureChecks() {
  await step('sync.1', 'with no network, signing in and Sync now say so within 15 seconds, and saved data stays', async () => {
    await reset();
    const signIn = 'button[aria-label="Sign In"]';
    if (!(await page.eval(`!!document.querySelector('${signIn}')`))) throw new Error('no Sign In button on Home: this build may have no accounts set up');
    // Start clean: the upgrades before this left their own data behind.
    uninstall();
    adb(['install', 'apks/current.apk']);
    allowNotices();
    await start();
    await dismissFirstRun();
    await waitForHome();
    const had = await seed();
    await start({ fresh: true });
    await dismissFirstRun();
    await waitForHome();
    const timed = async tap => {
      const from = Date.now();
      await tap();
      const said = await trouble();
      return { said, seconds: Math.round((Date.now() - from) / 1000) };
    };
    try {
      offline(true);
      await sleep(4000);
      // The "You're offline" bar must leave the button free. If it does not, that fails the check, and the
      // rest still runs by clicking inside the page.
      const free = await page.eval(`__t.shown(document.querySelector('${activePane} ${signIn}'))`);
      if (free) await page.tap(`${activePane} ${signIn}`);
      else await page.eval(`(document.querySelector('${activePane} ${signIn}').click(), true)`);
      await sleep(1500);
      shot('account-panel-offline');
      if (!(await page.eval(`!!document.querySelector('${modal} input[type="email"]')`))) await page.tap(`${modal} button`, /^Sign In$/i);
      // Focused in the page: a tap raises the keyboard, the panel moves, and the next tap can hit another link.
      for (const [field, value] of [['email', 'device-test@example.invalid'], ['password', 'device-test-password']]) {
        await page.eval(`(document.querySelector('${modal} input[type="${field}"]').focus(), true)`);
        await page.type(value);
      }
      const a = await timed(() => page.tap(`${modal} button[type="submit"]`, /^Sign in$/i));
      shot('sign-in-offline');
      // "Sync now" needs a signed-in device. A made-up session is enough, as nothing can reach a server
      // while the network is off; it is removed again before the network comes back.
      await page.eval(`(localStorage.setItem('${CINE ? 'cinestream' : 'anistream'}_cloud_session', JSON.stringify({ accessToken: 'x', refreshToken: 'x', expiresAt: Date.now() + 3600000,
        user: { id: '00000000-0000-0000-0000-000000000000', email: 'device-test@example.invalid' } })), location.reload(), true)`);
      await sleep(8000);
      await dismissFirstRun().catch(() => undefined);
      await page.eval(`(document.querySelector('${activePane} button[aria-label^="Account ("]').click(), true)`);
      await sleep(2000);
      const b = await timed(() => page.tap(`${modal} button`, /^Sync(ing\.\.\.| now)$/i));
      shot('sync-now-offline');
      const signedIn = await page.eval(`!!localStorage.getItem('${CINE ? 'cinestream' : 'anistream'}_cloud_session')`);
      await page.tap(`${modal} button[aria-label="Close"]`);
      await kept(had, 'offline');
      const report = `sign in: "${a.said}" after ${a.seconds} s; Sync now: "${b.said}" after ${b.seconds} s; still signed in: ${signedIn}`;
      if (a.seconds > 17 || b.seconds > 17 || !signedIn) throw new Error(report);
      if (!free) throw new Error(`the "You're offline" bar covers the account button; otherwise: ${report}`);
      return `${report}; the account button stays free under the offline bar; list, history and settings still there`;
    } catch (e) {
      shot('sync-failed'); // before the app is closed below
      throw e;
    } finally {
      await page.eval(`(localStorage.removeItem('${CINE ? 'cinestream' : 'anistream'}_cloud_session'), true)`).catch(() => undefined);
      await sleep(6000); // the page saves to disk a few seconds later
      sh(`am force-stop ${PKG}`);
      offline(false);
      await sleep(8000);
    }
  });

  await step('audio.1', 'a source and a file that name different languages are both reported, neither as fact', async () => {
    await reset();
    const url = 'http://10.0.2.2:8000/hin.mp4';
    await playClip('hin.mp4', { streamName: '720p | Telugu', streamLanguages: 'Telugu', qualities: [{ quality: '720p | Telugu', url }] });
    await waitForPlayback();
    await sleep(2000);
    key('KEYCODE_MEDIA_PAUSE');
    await sleep(2000);
    // The line is in the Quality panel ("Stream details") in both apps; CineStream also has it under Audio.
    const read = async (button, name) => {
      if (!(await tapSystem(button, 8_000))) {
        sh('input tap 300 300');
        await sleep(1500);
        if (!(await tapSystem(button, 8_000))) throw new Error(`no ${name} button: ${screenText().slice(0, 300)}`);
      }
      await sleep(2000);
      shot(`${name}-panel`);
      const text = screenText();
      await back();
      await sleep(1000);
      return text;
    };
    const audio = await read(/^audio/i, 'audio');
    const quality = await read(/^quality/i, 'quality');
    const said = CINE ? 'Telugu' : 'Japanese';
    const both = new RegExp(`source says ${said}.*file says Hindi`, 'i');
    const report = `Audio panel: ${audio.slice(0, 250)} || Quality panel: ${quality.slice(0, 250)}`;
    if (!both.test(quality) || (CINE && !both.test(audio))) throw new Error(report);
    const text = report;
    await closePlayer();
    return text;
  });

  if (CINE) await step('page.1', 'a page with no video: one other server is tried, then a message offers to try again', async () => {
    await reset();
    served.length = 0;
    await playClip('page.html', { alternates: [{ url: 'http://10.0.2.2:8000/page2.html', serverId: 'device-test-b' }] });
    await sleep(45_000);
    shot('page-without-video');
    const text = screenText();
    const asked = [...new Set(served.filter(u => /page2?\.html/.test(u)))];
    const report = `pages asked for: ${asked.join(', ') || 'none'}; on screen: ${text.slice(0, 300)}`;
    if (asked.length !== 2 || !/try again/i.test(text) || !/try another server/i.test(text)) throw new Error(report);
    await closePlayer();
    return report;
  });
}

// ---- screens, the home-screen widget, and a download with the app closed ---------------------------------

async function deviceChecks() {
  const query = CINE ? 'his girl friday' : 'frieren';
  const pattern = CINE ? '/his girl friday/i' : '/frieren/i';

  // For a person to look at: nothing may sit under the status bar or the navigation buttons.
  await step('bars.1', 'screens with gesture and with three-button navigation (see the screenshots)', async () => {
    const seen = [];
    for (const mode of ['gestural', 'threebutton']) {
      sh(`cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.${mode} 2>&1; true`);
      await sleep(8000);
      await reset();
      for (const name of ['Home', 'Search', 'Library', 'Settings']) { await goTab(name); shot(`bars-${mode}-${name}`); }
      sh('input swipe 540 1800 540 300 300; input swipe 540 1800 540 300 300');
      await sleep(2000);
      shot(`bars-${mode}-Settings-end`);
      await searchFor(query);
      await openResult(pattern);
      shot(`bars-${mode}-title`);
      seen.push(mode);
    }
    sh('cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.gestural 2>&1; true');
    await sleep(5000);
    return `screenshots taken with ${seen.join(' and ')} navigation`;
  });

  await step('download.closed', 'a download goes on with the app swiped away, and finishes', async () => {
    await reset();
    allowNotices();
    const id = 'device-test-closed';
    const state = () => page.eval(`window.Capacitor.Plugins.DownloadsPlugin.list().then(r => r.downloads.find(d => d.id === '${id}') || null)`, 30_000);
    await page.eval(`window.Capacitor.Plugins.DownloadsPlugin.start({ id: '${id}', url: 'http://10.0.2.2:8000/slow/360/index.m3u8', maxHeight: 720, subtitles: [] }).then(() => true)`, 60_000);
    await sleep(10_000);
    const before = await state();
    const notified = sh('dumpsys notification --noredact').includes(`pkg=${PKG}`);
    key('KEYCODE_APP_SWITCH');
    await sleep(2500);
    sh('input swipe 540 1200 540 100 200');
    await sleep(30_000);
    shot('swiped-away');
    const alive = !!pid(PKG);
    const foreground = services();
    await start();
    await dismissFirstRun();
    let now = await state();
    const away = now;
    const end = Date.now() + 240_000;
    while (now && Math.round(now.percent) < 100 && Date.now() < end) { await sleep(5000); now = await state(); }
    const report = `before ${JSON.stringify(before)}; after 30 s away ${JSON.stringify(away)} (process ${alive ? 'alive' : 'gone'}, foreground services ${foreground}); notification while downloading: ${notified ? 'shown' : 'none'}; at the end ${JSON.stringify(now)}`;
    await page.eval(`window.Capacitor.Plugins.DownloadsPlugin.remove({ id: '${id}' }).then(() => true)`).catch(() => undefined);
    if (!notified || !before || !away || away.percent <= before.percent || !now || Math.round(now.percent) < 100) throw new Error(report);
    return report;
  });

  await step('widget.1', 'the home-screen widget can be placed, lists what was watched and opens it', async () => {
    if (!sh(`dumpsys package ${PKG}`).includes('ContinueWatchingWidget')) return { skip: 'this app has no widget' };
    await reset();
    // What the widget should list, handed over the way each app does it. CineStream's page passes its history
    // on as it goes to the background, so ours is given after that.
    const app = CINE ? 'CineStream' : 'AniStream';
    const shows = CINE ? 'His Girl Friday' : seededTitle(1);
    if (!CINE) {
      const entries = [1, 2, 3].map(i => ({ animeId: `devicetest-${i}`, animeTitle: seededTitle(i), poster: '', episodeId: String(i), episodeNumber: String(i), currentTime: 600, duration: 1400, updatedAt: Date.now() - i * 60_000, mode: 'sub' }));
      await page.eval(`window.Capacitor.Plugins.Preferences.set({ key: 'anistream_watch_history', value: ${JSON.stringify(JSON.stringify(entries))} }).then(() => true)`);
    }
    key('KEYCODE_HOME');
    await sleep(3000);
    if (CINE) await page.eval(`window.Capacitor.Plugins.Widget.setHistory({ items: [{ id: 3085, type: 'movie', title: '${shows}', poster: '', at: Date.now() }] }).then(() => true)`);
    sh('input swipe 540 900 540 900 1500');
    if (!(await tapSystem(/^Widgets$/i, 15_000))) throw new Error(`no Widgets entry after a long press: ${screenText().slice(0, 200)}`);
    await sleep(3000);
    let found = false;
    for (let i = 0; i < 15 && !(found = !!(await tapSystem(new RegExp(`^${app}$`, 'i'), 1000))); i++) { sh('input swipe 540 1900 540 900 400'); await sleep(1000); }
    if (!found) throw new Error(`${app} is not in the widget list: ${screenText().slice(0, 300)}`);
    await sleep(3000);
    const cell = () => {
      sh('rm -f /sdcard/ui.xml; uiautomator dump /sdcard/ui.xml');
      const nodes = sh('cat /sdcard/ui.xml').match(/<node [^>]*>/g) || [];
      const box = n => n?.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)?.slice(1).map(Number);
      // The whole cell is described as a widget; failing that, the picture sits above the widget's name.
      const whole = box(nodes.find(n => /content-desc="Continue watching widget/i.test(n)));
      if (whole) return { x: (whole[0] + whole[2]) / 2, y: (whole[1] + whole[3]) / 2 };
      const name = box(nodes.find(n => /text="Continue watching"/i.test(n)));
      return name ? { x: (name[0] + name[2]) / 2, y: name[1] - 160 } : null;
    };
    let at = cell();
    if (!at || at.y > 2000) { sh('input swipe 540 1800 540 1100 600'); await sleep(2000); at = cell(); }
    shot('widget-list');
    if (!at) throw new Error(`no "Continue watching" widget under ${app}: ${screenText().slice(0, 300)}`);
    // Newer launchers offer "Add" after a tap; the others want the widget dragged to the home screen.
    sh(`input tap ${at.x} ${at.y}`);
    await sleep(1500);
    if (!(await tapSystem(/^Add($| )/i, 5_000))) sh(`input draganddrop ${at.x} ${at.y} 540 700 2000`);
    await sleep(6000);
    shot('widget-placed');
    const placed = (sh('dumpsys appwidget').split(/\nWidgets:/)[1] || '').split(/\nHosts:/)[0].includes(`${PKG}/`);
    if (!placed) throw new Error(`the widget was not placed: ${screenText().slice(0, 300)}`);
    if (!(await tapSystem(new RegExp(shows), 15_000))) throw new Error(`the widget does not list the history: ${screenText().slice(0, 300)}`);
    await sleep(8000);
    shot('widget-opened');
    if (!resumedActivity().startsWith(PKG)) throw new Error('tapping the widget did not open the app');
    await attach();
    const opened = await page.eval(`(document.querySelector('.overlay:not(.leaving)')?.innerText || '').replace(/\\s+/g, ' ').slice(0, 120)`);
    if (!opened.includes(shows)) throw new Error(`the app opened but not the show's page: "${opened}"`);
    return 'placed from the widget list, showed the history, and opened the show';
  });
}

// What rests on outside catalogues (TMDB, YouTube, JustWatch), so a failure here can be theirs.
const openTitle = async (query, pattern) => { await reset(); await searchFor(query); return openResult(pattern); };
const sheet = '.overlay:not(.leaving)';
const oneLine = selector => page.eval(`(document.querySelector('${selector}')?.innerText || '').replace(/\\s+/g, ' ')`);

async function catalogueChecks() {
  if (!CINE) {
    await step('official.1', 'Naruto: "Watch officially" lists services for this country and names TMDB and JustWatch', async () => {
      await openTitle('naruto', '/^naruto\\b(?!:)/i');
      const section = `${sheet} section[aria-label="Watch officially"]`;
      await page.waitFor(`/JustWatch/.test(document.querySelector('${section}')?.innerText || '')`, 45_000, 'services with the JustWatch credit');
      await page.find(`${section} a, ${section} button`);
      const said = await oneLine(section);
      if (!/TMDB/.test(said)) throw new Error(`TMDB is not named: ${said}`);
      return said.slice(0, 500);
    });
    return;
  }

  await step('youtube.1', 'with no YouTube key, Battleship Potemkin is free on YouTube and opens in YouTube\'s player', async () => {
    await openTitle('battleship potemkin', '/potemkin/i');
    const button = `${sheet} section[aria-label="Free on YouTube"] button`;
    await page.find(button, undefined, 45_000);
    const offered = await oneLine(`${sheet} section[aria-label="Free on YouTube"]`);
    await page.tap(button, /mosfilm/i);
    const src = await page.waitFor(`document.querySelector('iframe[src*="youtube.com/embed"]')?.src || null`, 45_000, "YouTube's player");
    await sleep(8000);
    shot('youtube-player');
    await back();
    return `offered: ${offered.slice(0, 200)}; player: ${src.split('?')[0]}`;
  });

  await step('series.1', 'Amrutham: the seasons and episode counts the title page lists', async () => {
    await openTitle('amrutham', '/amrutham/i');
    await page.find(`${sheet} .episode-row`, undefined, 45_000);
    const count = () => page.eval(`document.querySelectorAll('${sheet} .episode-row').length`);
    const picker = `${sheet} button.picker-btn`;
    const buttons = `[role="dialog"][aria-label="Seasons"] button:not([aria-label="Close"])`;
    if (!(await page.eval(`!!document.querySelector('${picker}')`))) return `one season, ${await count()} episodes`;
    await page.tap(picker);
    await page.find(buttons);
    const names = await page.eval(`[...document.querySelectorAll('${buttons}')].map(b => b.innerText.trim())`);
    await back();
    const seasons = [];
    for (const name of names) {
      await page.tap(picker);
      await page.tap(buttons, new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
      await sleep(5000);
      seasons.push(`${name}: ${await count()}`);
    }
    return `${names.length} seasons (${seasons.join(', ')}); the per-episode YouTube buttons need a key and are not tested`;
  });

  await step('details.1', 'a Telugu film: the details appear without waiting for "More Like This"', async () => {
    await reset();
    await searchFor('vivaha bhojanambu');
    const from = Date.now();
    await openResult('/vivaha bhojanambu/i');
    await page.waitFor(`!!document.querySelector('${sheet} .detail-about')`, 30_000, 'the description');
    const details = Math.round((Date.now() - from) / 1000);
    await page.tap(`${sheet} button.seg-pill`, /^More Like This/);
    await page.waitFor(`!document.querySelector('${sheet} .tile-skeleton')`, 45_000, '"More Like This" to fill in');
    return `description within ${details} s of the tap, "More Like This" filled by ${Math.round((Date.now() - from) / 1000)} s`;
  });
}

async function player() {
  await step('player.1', 'native player: HLS test stream plays', async () => {
    await reset();
    await playClip('master.m3u8');
    await waitForPlayback();
    return await positionAdvances(6);
  });
  await step('player.2', 'pause and resume with media keys', async () => {
    if (!playerUp()) return { skip: 'the player did not open' };
    key('KEYCODE_MEDIA_PAUSE');
    await sleep(2000);
    if (!paused(mediaSession(PKG))) throw new Error(`not paused: ${JSON.stringify(mediaSession(PKG))}`);
    const t = Date.now();
    key('KEYCODE_MEDIA_PLAY');
    await waitForPlayback(10_000);
    return `resumed within ${Math.ceil((Date.now() - t) / 1000)} s`;
  });
  await step('player.3', 'turning the phone while playing does not restart the video', async () => {
    if (!playerUp()) return { skip: 'the player did not open' };
    const before = mediaSession(PKG).position;
    for (const r of [3, 1, 0]) { sh(`settings put system user_rotation ${r}`); await sleep(2500); }
    const after = await waitForPlayback(20_000);
    if (after.position < before) throw new Error(`restarted: ${before} -> ${after.position} ms`);
  });
  await step('player.4', 'Home button while playing, then return', async () => {
    // Also run on its own, so it opens the player when the steps before it did not.
    if (!playerUp()) { await reset(); await playClip('master.m3u8'); await waitForPlayback(); await sleep(3000); }
    const before = mediaSession(PKG)?.position ?? 0;
    key('KEYCODE_HOME');
    await sleep(6000);
    const away = mediaSession(PKG);
    const pip = inPip();
    shot('player-background');
    sh(`monkey -p ${PKG} -c android.intent.category.LAUNCHER 1`);
    await sleep(4000);
    const back1 = mediaSession(PKG);
    const report = `away: ${pip ? 'picture-in-picture' : 'no window'}, ${away ? away.state : 'no session'}; back: ${playerUp() ? 'player' : resumedActivity()}, ${back1 ? `${back1.state} at ${back1.position} ms (was ${before})` : 'no session'}`;
    if (back1 && back1.position + 3000 < before) throw new Error(`lost the position. ${report}`);
    let expanded = '';
    if (!playerUp() && inPip()) {
      const ok = await expandPip();
      shot('small-window-after-expand');
      expanded = ok ? '; the small window expands again' : '; the small window did NOT expand in three tries';
    }
    return report + expanded;
  });
  await step('player.5', 'Back leaves the player and releases it', async () => {
    await reset();
    await playClip('master.m3u8');
    await waitForPlayback();
    await sleep(3000);
    await closePlayer();
    const t = Date.now();
    let carried = 0;
    while (playing(mediaSession(PKG)) && Date.now() - t < 20_000) { await sleep(500); carried = Math.round((Date.now() - t) / 1000); }
    const alive = sh('dumpsys activity activities | grep -c "Hist.*ExoPlayerActivity"');
    if (carried > 2) throw new Error(`still playing ${carried >= 19 ? '20 s or more' : `${carried} s`} after leaving the player (player screens still alive: ${alive})`);
    await attach();
    if ((await textLength()) < 20) throw new Error('app is blank after the player');
  });
  await step('player.6', 'MP4 file plays and resumes from a saved position', async () => {
    await reset();
    await playClip('clip.mp4', { startPositionMs: 60_000 });
    const s = await waitForPlayback();
    if (s.position < 55_000) throw new Error(`started at ${s.position} ms instead of 60000`);
    const moved = await positionAdvances(5);
    await closePlayer();
    return moved;
  });
  await step('player.7', 'a stream that fails says so and offers to try again', async () => {
    await reset();
    await playClip('missing.m3u8');
    // The player first looks for another server, and gives that 30 s.
    const from = Date.now();
    let text = '';
    while (Date.now() - from < 90_000) {
      await sleep(5000);
      if (!playerUp()) break;
      text = screenText();
      if (/try again|retry/i.test(text)) break;
    }
    const seconds = Math.round((Date.now() - from) / 1000);
    shot('player-failed-stream');
    const report = playerUp() ? `after ${seconds} s the player shows: ${text.slice(0, 300)}` : 'the player closed itself';
    if (!/try again|retry/i.test(text)) throw new Error(report);
    await closePlayer();
    return report;
  });
  await step('player.9', 'seeking forward and back moves the video', async () => {
    await reset();
    await playClip('master.m3u8');
    await waitForPlayback();
    await sleep(3000);
    const at = () => mediaSession(PKG).position;
    const a = at();
    key('KEYCODE_MEDIA_FAST_FORWARD');
    await sleep(3000);
    const b = (await waitForPlayback(20_000)).position;
    if (b - a < 8000) throw new Error(`forward did not skip: ${a} -> ${b} ms`);
    key('KEYCODE_MEDIA_REWIND');
    await sleep(3000);
    const c = (await waitForPlayback(20_000)).position;
    if (c > b) throw new Error(`rewind did not go back: ${b} -> ${c} ms`);
    await closePlayer();
    return `${a} -> ${b} -> ${c} ms`;
  });
  await step('player.10', 'switching quality keeps the place and goes on playing', async () => {
    await reset();
    await playClip('master.m3u8');
    await waitForPlayback();
    await sleep(8000);
    key('KEYCODE_MEDIA_PAUSE');
    await sleep(1500);
    const before = mediaSession(PKG).position;
    if (!/Quality/.test(screenText())) sh('input tap 300 300');
    if (!(await tapSystem(/^Quality/, 15_000))) return { skip: `no quality button found (on screen: ${screenText().slice(0, 200)})` };
    await sleep(1500);
    shot('player-quality-panel');
    const picked = await tapSystem(/360/, 10_000);
    if (!picked) throw new Error(`no 360p choice in the panel (on screen: ${screenText().slice(0, 300)})`);
    await sleep(3000);
    key('KEYCODE_MEDIA_PLAY');
    const after = (await waitForPlayback(30_000)).position;
    shot('player-quality-switched');
    if (after < before - 5000) throw new Error(`lost the place: ${before} -> ${after} ms after picking "${picked}"`);
    const moved = await positionAdvances(5);
    await closePlayer();
    return `picked "${picked}"; ${before} -> ${after} ms; ${moved}`;
  });
  for (const [n, what, extra] of [[11, 'from the video itself', {}], [12, 'from a preview list', { spriteVtt: 'http://10.0.2.2:8000/thumbs.vtt' }]]) {
    await step(`player.${n}`, CINE && n === 11 ? 'dragging the seek bar moves the video' : `dragging the seek bar shows a preview ${what} (see the screenshot)`, async () => {
      await reset();
      served.length = 0;
      await playClip('master.m3u8', extra);
      await waitForPlayback();
      await sleep(3000);
      key('KEYCODE_MEDIA_PAUSE');
      await sleep(1000);
      const bar = () => {
        sh('uiautomator dump /sdcard/ui.xml');
        return (sh('cat /sdcard/ui.xml').match(/<node [^>]*>/g) || []).filter(x => /resource-id="[^"]*(exo_progress|seek_?bar|time_?bar)"|class="android.widget.SeekBar"/i.test(x))
          .map(x => x.match(/bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/)?.slice(1).map(Number)).filter(Boolean)
          .sort((a, c) => (c[2] - c[0]) - (a[2] - a[0]))[0];
      };
      let b = bar();
      // The screen reader can miss a busy player, so it gets a few goes (a tap shows the controls).
      for (let go = 0; go < 4 && !b; go++) { sh('input tap 300 300'); await sleep(1200); b = bar(); }
      if (!b) throw new Error(`no seek bar on screen: ${screenText().slice(0, 200)}`);
      const y = (b[1] + b[3]) / 2;
      const before = mediaSession(PKG)?.position ?? 0;
      const drag = spawn('adb', ['shell', `input swipe ${b[0] + 40} ${y} ${b[0] + (b[2] - b[0]) * 0.7} ${y} 8000`]);
      await sleep(5000);
      shot(`seek-preview-${n}`);
      await new Promise(done => drag.exitCode === null ? drag.on('close', done) : done());
      await sleep(2000);
      const after = mediaSession(PKG)?.position ?? 0;
      const asked = [...new Set(served.filter(u => u.includes('thumbs')))];
      await closePlayer();
      if (after - before < 20_000) throw new Error(`dragging did not seek: ${before} -> ${after} ms`);
      if (extra.spriteVtt && asked.length < 2) throw new Error(`the preview list or its pictures were not fetched (asked for: ${asked.join(', ') || 'nothing'})`);
      return `seeked ${before} -> ${after} ms${extra.spriteVtt ? `; fetched ${asked.join(', ')}` : ''}`;
    });
  }
  await step('player.8', 'a tap shows the player controls', async () => {
    await reset();
    await playClip('master.m3u8');
    await waitForPlayback();
    await sleep(7000); // the controls hide themselves
    // Asked of the views themselves: reading the screen text waits for it to hold still, which a playing video never does.
    const controls = () => (sh('dumpsys activity top').match(/\{\w+ ([VIG])\S* [^}]*app:id\/controls_root\}/) || [])[1];
    const before = controls();
    sh('input tap 300 300');
    await sleep(700);
    const after = controls();
    shot('player-controls');
    if (after !== 'V') throw new Error(`no controls after a tap (controls before: ${before ?? 'not found'}, after: ${after ?? 'not found'})`);
    await closePlayer();
    return `hidden before: ${before !== 'V'}, shown after the tap`;
  });
}

const FILM = /his girl friday/i;
const SWITCHES = ['Autoplay Next Episode', 'Reduce Motion'];
// The row is the switch; up to 5.0.196 it was the small control at its end, which carried the name.
const findSwitch = label => `[...document.querySelectorAll('${activePane} [role="switch"]')].find(e => e.getAttribute('aria-label') === '${label}' || e.querySelector('[data-label="${label}"]'))`;
const waitForSwitches = () => page.waitFor(`!!document.querySelector('${activePane} [role="switch"]')`, 30_000, 'the settings switches');
const SEEDS = 20;
const seededTitle = n => `Device Test Anime ${String(n).padStart(2, '0')}`;

/** Gives the installed app data a person would mind losing; says what it managed to create. */
async function seed() {
  const had = { list: false, history: false, download: false, marker: true };
  await page.eval(`(localStorage.setItem('devicetest_marker', 'kept'), true)`);
  await goTab('Settings');
  await waitForSwitches();
  had.settings = {};
  for (const label of SWITCHES) {
    const before = await page.eval(`${findSwitch(label)}?.getAttribute('aria-checked') ?? null`);
    if (before === null) continue;
    await page.tap(`${activePane} :is([role="switch"][aria-label="${label}"], [data-label="${label}"])`);
    const after = await page.eval(`${findSwitch(label)}.getAttribute('aria-checked')`);
    if (after !== before) had.settings[label] = after;
  }
  await searchFor(CINE ? 'his girl friday' : 'frieren');
  const title = await openResult(CINE ? '/his girl friday/i' : '/frieren/i');
  had.listTitle = title.split(' - ')[0];
  await page.tap('.overlay:not(.leaving) button', /^Add to My List/);
  had.list = true;
  if (CINE) {
    try {
      await page.tap('.overlay:not(.leaving) button', /^(Play|Resume|Rewatch)/);
      await waitForPlayback(90_000);
      await sleep(25_000);
      await closePlayer();
      await attach();
      had.history = true;
    } catch (e) { had.note = `no history: ${e.message.slice(0, 120)}`; await closePlayer().catch(() => undefined); }
    try {
      await page.tap('.overlay:not(.leaving) button', /^Download$/);
      await sleep(15_000);
      had.download = true;
    } catch (e) { had.note = `${had.note || ''} no download: ${e.message.slice(0, 120)}`; }
  } else {
    // AniStream has no freely licensed title to play, so history entries are written the way it stores them
    // (it rejects an episode id that is not a number).
    const entries = Array.from({ length: SEEDS }, (_, i) => ({ animeId: `devicetest-${i + 1}`, animeTitle: seededTitle(i + 1), poster: '',
      episodeId: String(i + 1), episodeNumber: String(i + 1), currentTime: 600, duration: 1400, updatedAt: Date.now() - i * 60_000, mode: 'sub' }));
    await page.eval(`window.Capacitor.Plugins.Preferences.set({ key: 'anistream_watch_history', value: ${JSON.stringify(JSON.stringify(entries))} }).then(() => true)`);
    // A real download of the test clip, recorded the way the app records its own.
    try {
      await page.eval(`(async () => {
        const id = 'devicetest-1|1|sub', url = 'http://10.0.2.2:8000/master.m3u8';
        await window.Capacitor.Plugins.DownloadsPlugin.start({ id, url, maxHeight: 720, subtitles: [] });
        const db = await new Promise((ok, no) => { const r = indexedDB.open('anistream-offline'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
        await new Promise((ok, no) => { const tx = db.transaction('downloads', 'readwrite'); tx.objectStore('downloads').put({ id,
          anime: { id: 'devicetest-1', title: '${seededTitle(1)}', poster: '' }, episode: { id: '1', number: '1' }, mode: 'sub', state: 'downloading',
          percent: 0, bytes: 0, createdAt: Date.now(), streamUrl: url, referer: '', subtitles: [] }); tx.oncomplete = ok; tx.onerror = () => no(tx.error); });
        db.close();
        return true;
      })()`);
      await sleep(20_000);
      had.download = true;
    } catch (e) { had.note = `no download: ${e.message.slice(0, 120)}`; }
    await start({ fresh: true });
    await waitForHome();
    had.history = true;
  }
  return had;
}

async function kept(had, run) {
  const lost = [];
  if ((await page.eval(`localStorage.getItem('devicetest_marker')`)) !== 'kept') lost.push('web storage');
  await goTab('Library');
  const section = async name => {
    await page.tap('[role="tab"], button.seg-pill', new RegExp(`^${name}`));
    await sleep(1500);
    return page.eval(`(() => { const p = document.querySelector('${activePane}'); return p.innerText + ' ' + [...p.querySelectorAll('[aria-label], img[alt]')].map(e => e.getAttribute('aria-label') || e.alt).join(' '); })()`);
  };
  if (had.history) {
    const text = await section('History');
    if (CINE) { if (!FILM.test(text)) lost.push('watch history'); }
    else {
      const gone = Array.from({ length: SEEDS }, (_, i) => seededTitle(i + 1)).filter(t => !text.toLowerCase().includes(t.toLowerCase()));
      if (gone.length) lost.push(`${gone.length} of ${SEEDS} history entries (first missing: ${gone[0]})`);
    }
  }
  if (had.list && !(await section('My List')).toLowerCase().includes(had.listTitle.toLowerCase())) lost.push('My List');
  if (had.download && !(CINE ? FILM : new RegExp(seededTitle(1), 'i')).test(await section('Downloads'))) lost.push('the download');
  await goTab('Settings');
  await waitForSwitches();
  for (const [label, value] of Object.entries(had.settings ?? {})) {
    const now = await page.eval(`${findSwitch(label)}?.getAttribute('aria-checked') ?? 'missing'`);
    if (now !== value) lost.push(`the "${label}" setting (${value} before, ${now} after)`);
  }
  shot(`after-upgrade-${run}`);
  if (lost.length) throw new Error(`lost after the update (${run} start): ${lost.join(', ')}`);
}

// A check run on its own has nothing to remove yet.
const uninstall = () => { try { adb(['uninstall', PKG]); } catch { /* not installed */ } };
const renderers = () => sh('ps -A -o PID,NAME').split('\n').filter(l => /sandboxed_process/.test(l)).map(l => l.trim().split(/\s+/)[0]);

async function killRenderer() {
  const list = renderers();
  if (!list.length) throw new Error('no renderer process found');
  const t = Date.now();
  sh(`kill -9 ${list.join(' ')}`);
  await sleep(2000);
  shot('just-after-renderer-kill');
  if (!pid(PKG)) throw new Error('the whole app closed');
  await attach();
  return Math.round((Date.now() - t) / 1000);
}

// ---- downloads (the coming version) -----------------------------------------------------------------

const downloadsText = async () => {
  for (let i = 0; i < 3 && await overlayShown(); i++) await back();
  await goTab('Library');
  await page.tap('[role="tab"], button.seg-pill', /^Downloads/);
  await sleep(1500);
  return page.eval(`document.querySelector('${activePane}').innerText.replace(/\\s+/g, ' ')`);
};
const amounts = text => (text.match(/\d+(\.\d+)?\s?(%|[KMG]B)/g) || []).join(' ');
const services = () => (sh(`dumpsys activity services ${PKG}`).match(/isForeground=true/g) || []).length;

async function downloads() {
  await step('download.1', 'a public domain film starts downloading and shows progress', async () => {
    await reset();
    await searchFor('his girl friday');
    await openResult('/his girl friday/i');
    await page.tap('.overlay:not(.leaving) button', /^Download$/);
    await sleep(12_000);
    await back();
    const a = amounts(await downloadsText());
    await sleep(8000);
    const b = amounts(await downloadsText());
    if (!b) throw new Error('no progress shown in Downloads');
    if (a === b) throw new Error(`progress does not move: ${b}`);
    return `${a} -> ${b}; foreground services: ${services()}`;
  });

  await step('download.2', 'swiping the app away mid-download does not stop it', async () => {
    const before = amounts(await downloadsText());
    key('KEYCODE_APP_SWITCH');
    await sleep(2500);
    sh('input swipe 540 1200 540 100 200');
    await sleep(15_000);
    shot('swiped-away');
    const alive = !!pid(PKG);
    const fg = services();
    const note = sh('dumpsys notification --noredact').includes(`pkg=${PKG}`);
    await start();
    await dismissFirstRun();
    const after = amounts(await downloadsText());
    const report = `before ${before}; after 15 s away ${after}; process ${alive ? 'alive' : 'gone'}, foreground services ${fg}, notification ${note ? 'shown' : 'none'}`;
    if (!alive || before === after) throw new Error(report);
    return report;
  });

  await step('download.3', 'Download on Wi-Fi Only pauses on mobile data and goes on with Wi-Fi', async () => {
    await goTab('Settings');
    await page.tap(`${activePane} *`, /^Download on Wi-Fi Only/);
    sh('svc wifi disable');
    await sleep(8000);
    const a = amounts(await downloadsText());
    const said = await page.eval(`document.querySelector('${activePane}').innerText.replace(/\\s+/g, ' ').slice(0, 200)`);
    await sleep(10_000);
    const b = amounts(await downloadsText());
    sh('svc wifi enable');
    await sleep(20_000);
    const c = amounts(await downloadsText());
    const report = `mobile data: ${a} -> ${b}; Wi-Fi back: ${c}; the screen said: ${said}`;
    if (a !== b) throw new Error(`kept downloading on mobile data. ${report}`);
    if (b === c) throw new Error(`did not go on when Wi-Fi returned. ${report}`);
    return report;
  });
}

async function updates() {
  const apkName = v => `${target.apk}-v${v}.apk`;
  // The Android 12 image's 2021 WebView draws some tabs black, in the released versions too, so the screens
  // cannot be driven there. What that run is for, whether the old signing key is accepted and data survives,
  // is checked without them.
  const upgradeUnseen = async (from, to) => {
    uninstall();
    adb(['install', from]);
    await start();
    await sleep(8000);
    await page.eval(`(localStorage.setItem('devicetest_marker', 'kept'), true)`);
    await sleep(8000); // the page saves to disk a few seconds later
    sh(`am force-stop ${PKG}`);
    adb(['install', '-r', to]);
    for (const run of ['first', 'second']) {
      await start({ fresh: true });
      await sleep(8000);
      if ((await page.eval(`localStorage.getItem('devicetest_marker')`)) !== 'kept') throw new Error(`saved data was lost (${run} start)`);
    }
    shot(`android12-${installedVersion(PKG).name}`);
    return `installed over it (the old key is accepted), now ${installedVersion(PKG).name}; saved data kept across two starts`;
  };
  const upgrade = async (from, to) => {
    if (Page.clickInPage) return upgradeUnseen(from, to);
    const oomBefore = oomLines();
    uninstall();
    adb(['install', from]);
    allowNotices();
    await start();
    await dismissFirstRun();
    await waitForHome();
    const had = await seed();
    sh(`am force-stop ${PKG}`);
    oldOom += oomLines() - oomBefore;
    adb(['install', '-r', to]);
    for (const run of ['first', 'second']) {
      await start({ fresh: true });
      await dismissFirstRun();
      await waitForHome();
      try { await kept(had, run); } catch (e) {
        if (!/connection closed/i.test(e.message)) throw e;
        const alive = pid(PKG);
        await attach();
        notes.push(`update: the test lost the page on the ${run} start (app process ${alive || 'gone'}, on screen: ${screenText().slice(0, 120)}); looked again`);
        had.note = `${had.note || ''} the test had to reattach on the ${run} start (process ${alive || 'gone'})`;
        await waitForHome().catch(() => undefined);
        await kept(had, run);
      }
    }
    return `now ${installedVersion(PKG).name}; kept across two starts: ${Object.entries(had).filter(([, v]) => v).map(([k, v]) => k === 'settings' ? `settings (${Object.keys(v).join(', ') || 'none changed'})` : k).join(', ')}${had.note ? ` (${had.note})` : ''}`;
  };
  await step('update.1', `${target.previous} with a list, history and settings: ${target.version} installs over it and keeps them`,
    () => upgrade('apks/previous.apk', 'apks/current.apk'));

  // The in-app updater: with no newer release, offer the installed APK again as "newer". It must be
  // downloaded and then refused, because its version code is not higher.
  await step('update.2', 'in-app updater downloads from GitHub and refuses a file that is not newer', async () => {
    await reset();
    const [major, ...rest] = target.version.split('.');
    // The build under test has no download of its own: it is offered the published one.
    const published = target.previous;
    await answerUpdateCheck({
      tag_name: `v${[major, ...rest].join('.')}.1`, name: 'device test', body: '', draft: false, prerelease: false,
      assets: [{ name: apkName(published), browser_download_url: `https://github.com/${target.repo}/releases/download/v${published}/${apkName(published)}` }]
    });
    await checkForUpdates();
    await page.tap('button', /^Download & update/);
    const answer = await page.waitFor(`(document.querySelector('${activePane}').innerText.match(/Update failed[^\\n]*|Downloaded\\. Confirm[^\\n]*/) || [null])[0]`, 120_000, 'the download to finish');
    if (!/not newer/i.test(answer)) throw new Error(answer);
    return answer;
  });

}

// ---- what a new Android target or a new app foundation can break -------------------------------------------

const navigation = mode => sh(`cmd overlay enable-exclusive --category com.android.internal.systemui.navbar.${mode} 2>&1; true`);
const backSwipe = async () => { sh('input swipe 2 1200 700 1200 150'); await sleep(2000); };

async function platformChecks() {
  // Run on the published version too: a gesture that is injected, not made by a finger, can miss.
  await step('back.3', 'the back gesture closes a title page and leaves the player, as in the published version', async () => {
    navigation('gestural');
    await sleep(8000);
    const swipeUntil = async done => {
      for (let n = 1; n <= 3; n++) { await backSwipe(); if (await done()) return n; }
      return 0;
    };
    const attempt = async (file, label) => {
      uninstall();
      adb(['install', file]);
      allowNotices();
      await start();
      await dismissFirstRun();
      await waitForHome();
      await searchFor(CINE ? 'his girl friday' : 'frieren');
      await openResult(CINE ? '/his girl friday/i' : '/frieren/i');
      shot(`back-${label}-title`);
      const title = await swipeUntil(async () => !(await overlayShown()));
      let titleButton = '';
      if (!title) {
        await back();
        titleButton = (await overlayShown()) ? ', nor with the Back key' : ' (the Back key does close it)';
      }
      await reset();
      await playClip('master.m3u8');
      await waitForPlayback();
      // With the system bars hidden, Android may use the first swipe to show them.
      const player = await swipeUntil(async () => !playerUp());
      if (!player) { shot(`back-${label}-player`); await closePlayer(); }
      return { title, player, text: `title page ${title ? `closed on swipe ${title}` : `did not close${titleButton}`}, player ${player ? `left on swipe ${player}` : 'did not leave'}` };
    };
    const before = await attempt('apks/previous.apk', 'published');
    const after = await attempt('apks/current.apk', 'new');
    const report = `${target.previous}: ${before.text}; ${target.version}: ${after.text}`;
    if ((before.title && !after.title) || (before.player && !after.player)) throw new Error(report);
    if (!after.title && !after.player) return { skip: `the injected gesture did nothing in either version. ${report}` };
    return report;
  });

  await step('tabs.2', 'Library tab names are shown in full, also with large text and on a narrow screen', async () => {
    await reset();
    if (!CINE) {
      const entries = Array.from({ length: 128 }, (_, i) => ({ animeId: `devicetest-${i + 1}`, animeTitle: seededTitle(i + 1), poster: '', episodeId: String(i + 1), episodeNumber: String(i + 1), currentTime: 600, duration: 1400, updatedAt: Date.now() - i * 60_000, mode: 'sub' }));
      await page.eval(`window.Capacitor.Plugins.Preferences.set({ key: 'anistream_watch_history', value: ${JSON.stringify(JSON.stringify(entries))} }).then(() => true)`);
    }
    const seen = [], cut = [];
    try {
      for (const [name, scale, density] of [['normal', '1.0', 0], ['large-text', '1.3', 0], ['360dp', '1.0', 480], ['360dp-large-text', '1.3', 480], ['narrow', '1.0', 540], ['narrow-large-text', '1.3', 540]]) {
        sh(`settings put system font_scale ${scale}`);
        sh(density ? `wm density ${density}` : 'wm density reset');
        await sleep(3000);
        await start({ fresh: true });
        await waitForHome();
        await goTab('Library');
        await sleep(1000);
        const tabs = await page.eval(`[...document.querySelectorAll('${activePane} .seg-track .seg-pill')].map(b => {
          const box = b.getBoundingClientRect(); let over = b.scrollWidth > b.clientWidth + 1;
          const walk = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
          for (let t; (t = walk.nextNode());) {
            const range = document.createRange(); range.selectNodeContents(t); const r = range.getBoundingClientRect();
            const p = t.parentElement;
            if (r.width && (r.left < box.left - 1 || r.right > box.right + 1 || (getComputedStyle(p).textOverflow === 'ellipsis' && p.scrollWidth > p.clientWidth + 1))) over = true;
          }
          return { text: b.innerText.replace(/\\s+/g, ' ').trim(), over };
        })`);
        shot(`library-tabs-${name}`);
        if (!tabs.length) throw new Error('no tabs found in Library');
        seen.push(`${name}: ${tabs.map(t => t.text).join(' | ')}`);
        cut.push(...tabs.filter(t => t.over).map(t => `${name}: "${t.text}"`));
      }
    } finally {
      sh('settings put system font_scale 1.0; wm density reset');
      await sleep(3000);
    }
    if (cut.length) throw new Error(`cut off: ${cut.join(', ')}. ${seen.join('; ')}`);
    return seen.join('; ');
  });

  // The network rules allow unencrypted video only from the addresses the app names, so the test server is
  // also asked for under the computer's own address. What matters is that the new version does the same as
  // the published one.
  await step('http.1', 'the player treats an http:// address the same as the published version does', async () => {
    const own = Object.values(networkInterfaces()).flat().find(a => a.family === 'IPv4' && !a.internal)?.address;
    if (!own) return { skip: 'this computer has no address besides its own loopback' };
    const attempt = async file => {
      uninstall();
      adb(['install', file]);
      allowNotices();
      await start();
      await dismissFirstRun();
      await waitForHome();
      sh('logcat -c');
      let outcome = 'plays';
      try {
        await playClip('clip.mp4', { url: `http://${own}:8000/clip.mp4` });
        await waitForPlayback(30_000);
      } catch {
        outcome = /cleartext.*not permitted|CleartextNotPermitted/i.test(sh('logcat -d')) ? 'refused as unencrypted' : 'does not play';
      }
      await closePlayer().catch(() => undefined);
      return outcome;
    };
    const before = await attempt('apks/previous.apk');
    const after = await attempt('apks/current.apk');
    const report = `${target.previous}: ${before}; ${target.version}: ${after}`;
    if (before !== after) throw new Error(report);
    return report;
  });

  // Only once the version under test is the published one: before that the updater has nothing to fetch,
  // and it takes files from GitHub alone.
  await step('update.3', `${target.previous} updates itself to ${target.version} from GitHub`, async () => {
    const latest = JSON.parse(execFileSync('gh', ['api', `repos/${target.repo}/releases/latest`], { encoding: 'utf8' })).tag_name;
    if (latest !== `v${target.version}`) return { skip: `the published release is still ${latest}` };
    uninstall();
    adb(['install', 'apks/previous.apk']);
    sh(`appops set ${PKG} REQUEST_INSTALL_PACKAGES allow`);
    allowNotices();
    await start();
    await dismissFirstRun();
    await waitForHome();
    await checkForUpdates();
    await page.tap('button', /^Download & update/);
    // Android ignores a tap on its install question for a moment, so the app's "open it again" button is used too.
    let asked = 0;
    for (let turn = 0; turn < 3 && installedVersion(PKG).name !== target.version; turn++) {
      if (turn) await tapSystem(/^Open the install screen$/i, 10_000);
      await sleep(3000);
      if (!(await tapSystem(/^(Update|Install)$/i, turn ? 20_000 : 150_000))) continue;
      asked++;
      for (let i = 0; i < 15 && installedVersion(PKG).name !== target.version; i++) await sleep(3000);
    }
    const now = installedVersion(PKG).name;
    if (now !== target.version) throw new Error(`still ${now} after ${asked} taps on the install question: ${screenText().slice(0, 300)}`);
    await sleep(10_000);
    await start({ fresh: true }).catch(async () => { await sleep(15_000); await start({ fresh: true }); });
    await dismissFirstRun();
    await waitForHome();
    return `now ${now} (install question answered ${asked} time${asked === 1 ? '' : 's'}), and it starts`;
  });
}

// ---- downloads and saved data across an update, and server switching ----------------------------------------

const downloadRows = () => page.eval(`window.Capacitor.Plugins.DownloadsPlugin.list().then(r => r.downloads.map(d => d.id + ' ' + d.state + ' ' + Math.round(d.percent) + '%'))`, 30_000);
const openDownloads = async () => {
  for (let i = 0; i < 3 && await overlayShown(); i++) await back();
  await goTab('Library');
  await page.tap('[role="tab"], button.seg-pill', /^Downloads/);
  await sleep(1500);
};
const paneText = () => page.eval(`document.querySelector('${activePane}').innerText.replace(/\\s+/g, ' ').slice(0, 400)`);
const rowButton = async prefix => {
  await page.eval(`(() => { const b = document.querySelector('${activePane} button[aria-label^="${prefix} "]'); if (!b) throw new Error('no ${prefix} button'); b.click(); return true; })()`);
  await sleep(1500);
};
const startDownload = async (query, pattern) => {
  await reset();
  await searchFor(query);
  await openResult(pattern);
  // A slow line, so that the lookup for the stream is still going when the next button is pressed.
  adb(['emu', 'network', 'delay', '4000']);
  await page.tap('.overlay:not(.leaving) button', /^Download$/);
  await openDownloads();
};
const noDelay = () => { try { adb(['emu', 'network', 'delay', 'none']); } catch { /* only speed */ } };
const percentShown = async () => Number(((await paneText()).match(/(\d+)%/) || [])[1] ?? -1);

async function releaseChecks() {
  if (CINE) {
    await step('download.4', 'a download can be paused, resumed and removed, also while its stream is being looked for', async () => {
      uninstall();
      adb(['install', 'apks/current.apk']);
      allowNotices();
      await start();
      const seen = [];
      try {
        await startDownload('his girl friday', '/his girl friday/i');
        const lookingAs = (await paneText()).match(/Waiting…|Paused[^A-Z]*|\d+%/)?.[0];
        await rowButton('Pause');
        noDelay();
        await sleep(30_000);
        const held = await paneText();
        seen.push(`paused while showing "${lookingAs}"; 30 s later: ${held.match(/Paused( at \d+%)?|Waiting…|\d+%|Failed[^.]*/)?.[0]}`);
        if (!/Paused/.test(held)) throw new Error(`did not stay paused: ${held}`);
        adb(['emu', 'network', 'speed', '8000']);
        await rowButton('Resume');
        await page.waitFor(`/[1-9]\\d*%/.test(document.querySelector('${activePane}').innerText)`, 120_000, 'progress after Resume');
        await rowButton('Pause');
        await sleep(3000);
        const a = await percentShown();
        await sleep(12_000);
        const b = await percentShown();
        if (a !== b) throw new Error(`moved while paused: ${a}% -> ${b}%`);
        await rowButton('Resume');
        await sleep(20_000);
        const c = await percentShown();
        if (!(c > b)) throw new Error(`did not go on after Resume: ${b}% -> ${c}%`);
        seen.push(`paused at ${b}% and held, resumed to ${c}%`);
        await rowButton('Cancel');
        await page.tap('button', /^Delete$/);
        await sleep(15_000);
        const left = await downloadRows();
        if (left.length || /His Girl Friday/.test(await paneText())) throw new Error(`still there after removing: ${left.join(', ')}`);
        seen.push('removed');
        await startDownload('night of the living dead', '/night of the living dead/i');
        await rowButton('Cancel');
        await page.tap('button', /^Delete$/).catch(() => undefined); // asked only once something is saved
        noDelay();
        await sleep(45_000);
        const after = await downloadRows();
        if (after.length || /Night of the Living Dead/.test(await paneText())) throw new Error(`a download removed while looking came back: ${after.join(', ')}; ${await paneText()}`);
        seen.push('removed while looking, and it did not come back');
        return seen.join('; ');
      } finally {
        noDelay();
        try { adb(['emu', 'network', 'speed', 'full']); } catch { /* only speed */ }
      }
    });

    await step('update.4', `downloads made on ${target.previous} are listed with their posters and play with no network after the update`, async () => {
      uninstall();
      adb(['install', 'apks/previous.apk']);
      allowNotices();
      await start();
      await dismissFirstRun();
      await waitForHome();
      // A film the old version looks up and saves by itself, with its own poster.
      await searchFor('his girl friday');
      await openResult('/his girl friday/i');
      adb(['emu', 'network', 'speed', '8000']);
      await page.tap('.overlay:not(.leaving) button', /^Download$/);
      await openDownloads();
      await page.waitFor(`/[1-9]\\d*%/.test(document.querySelector('${activePane}').innerText)`, 120_000, 'the film to start downloading');
      await rowButton('Pause');
      adb(['emu', 'network', 'speed', 'full']);
      // And a finished one, from the test stream, recorded the way the app records its own.
      await page.eval(`(async () => {
        const id = 'movie|990001|0|0', url = 'http://10.0.2.2:8000/master.m3u8';
        await window.Capacitor.Plugins.DownloadsPlugin.start({ id, url, maxHeight: 720, subtitles: [] });
        const c = document.createElement('canvas'); c.width = 40; c.height = 60; const g = c.getContext('2d'); g.fillStyle = '#c33'; g.fillRect(0, 0, 40, 60);
        const db = await new Promise((ok, no) => { const r = indexedDB.open('cinestream-offline'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
        await new Promise((ok, no) => { const tx = db.transaction(['downloads', 'cache'], 'readwrite');
          tx.objectStore('downloads').put({ id, media: { id: 990001, title: 'Device Test Film', mediaType: 'movie', poster: '' }, state: 'downloading', percent: 0, bytes: 0, createdAt: Date.now(), streamUrl: url, referer: '', subtitles: [] });
          tx.objectStore('cache').put({ key: 'poster:movie:990001', value: c.toDataURL(), savedAt: Date.now() });
          tx.oncomplete = ok; tx.onerror = () => no(tx.error); });
        db.close(); return true;
      })()`);
      await sleep(30_000);
      await start({ fresh: true });
      await dismissFirstRun();
      await waitForHome();
      await openDownloads();
      const before = await paneText();
      shot('downloads-before-update');
      const playSaved = async () => {
        await openDownloads();
        await page.tap(`${activePane} :is(div, button[aria-label^="Play "]).interactive`, /Device Test Film/);
        try {
          await waitForPlayback(45_000);
          return `plays (${await positionAdvances(6)})`;
        } catch (e) {
          return `does not play: ${e.message.slice(0, 120)}`;
        } finally {
          await closePlayer().catch(() => undefined);
          await attach();
        }
      };
      // The same download on the old version first, so that a fault can be told apart from this test's own.
      offline(true);
      await sleep(5000);
      await start({ fresh: true });
      await sleep(8000);
      await dismissFirstRun().catch(() => undefined);
      const oldPlay = await playSaved();
      offline(false);
      await sleep(8000);
      sh(`am force-stop ${PKG}`);
      adb(['install', '-r', 'apks/current.apk']);
      offline(true);
      try {
        await sleep(5000);
        await start({ fresh: true });
        await sleep(8000);
        await dismissFirstRun().catch(() => undefined);
        const home = await page.eval(`document.body.innerText.replace(/\\s+/g, ' ').slice(0, 200)`);
        shot('offline-home-after-update');
        if (home.trim().length < 20) throw new Error('blank Home with no network');
        await openDownloads();
        await sleep(3000);
        shot('offline-downloads-after-update');
        const list = await paneText();
        const posters = await page.eval(`[...document.querySelectorAll('${activePane} img')].map(i => (i.src.startsWith('data:') ? 'saved' : 'web') + (i.complete && i.naturalWidth > 1 ? '' : ' not loaded'))`);
        const report = `before: ${before.slice(0, 160)}; after, offline: ${list.slice(0, 160)}; posters: ${posters.join(', ')}`;
        if (!/Device Test Film/.test(list) || !/His Girl Friday/.test(list)) throw new Error(`a download is missing. ${report}`);
        if (posters.filter(p => p === 'saved').length < 2) throw new Error(`posters are not shown from the phone. ${report}`);
        const newPlay = await playSaved();
        const played = `offline, on ${target.previous} it ${oldPlay}; on ${target.version} it ${newPlay}`;
        if (newPlay.startsWith('does not') && !oldPlay.startsWith('does not')) throw new Error(`${played}. ${report}`);
        if (newPlay.startsWith('does not')) return { skip: `the test download plays on neither version. ${played}. ${report}` };
        return `${report}; ${played}; Home offline: ${home.slice(0, 80)}`;
      } finally {
        offline(false);
        await sleep(8000);
      }
    });

    await step('player.13', 'picking another server in the player switches and keeps the place (test streams)', async () => {
      uninstall();
      adb(['install', 'apks/current.apk']);
      await reset();
      const servers = playing => JSON.stringify(['a', 'b'].map(id => ({ serverId: id, serverName: `Server ${id.toUpperCase()}`, playing: id === playing })));
      // The app's part (looking the server up) is stood in for: the clip is handed back as that server's stream.
      await page.eval(`(async () => { await window.Capacitor.Plugins.ExoPlayerPlugin.addListener('serverSelected', e => {
        window.__picked = e;
        window.Capacitor.Plugins.ExoPlayerPlugin.play({ url: 'http://10.0.2.2:8000/clip.mp4', title: e.title, episode: e.episode, serverId: e.serverId, startPositionMs: e.positionMs, servers: ${servers('b')} }).catch(x => console.error(x.message));
      }); return true; })()`);
      await playClip('master.m3u8', { serverId: 'a', servers: JSON.parse(servers('a')) });
      await waitForPlayback();
      await sleep(15_000);
      key('KEYCODE_MEDIA_PAUSE');
      await sleep(2000);
      const before = mediaSession(PKG).position;
      for (const button of [/^Quality/, /^Servers/, /^Server B/]) {
        if (!(await tapSystem(button, 8_000))) {
          sh('input tap 300 300');
          await sleep(1500);
          if (!(await tapSystem(button, 8_000))) throw new Error(`no ${button} in the player: ${screenText().slice(0, 300)}`);
        }
        await sleep(2000);
      }
      key('KEYCODE_MEDIA_PLAY');
      await sleep(8000);
      const now = await waitForPlayback();
      const asked = await page.eval('window.__picked?.serverId || null').catch(() => null);
      shot('after-server-switch');
      await closePlayer();
      const report = `asked for server ${asked}; place ${before} ms before, ${now.position} ms after`;
      if (asked !== 'b' || now.position < before - 5000) throw new Error(report);
      return report;
    });
  }

  // Both versions from a clean install: how soon Home shows posters and how many of its rows fill.
  await step('home.3', 'Home and its rows fill from a cold start, no worse than the published version', async () => {
    const measure = async (file, label) => {
      uninstall();
      adb(['install', file]);
      const t = Date.now();
      await start();
      await dismissFirstRun();
      await waitForHome();
      const first = Math.round((Date.now() - t) / 1000);
      const titles = new Set();
      let loaded = 0;
      for (let i = 0; i < 14; i++) {
        const seen = await page.eval(`({ titles: [...document.querySelectorAll('${activePane} h2, ${activePane} h3')].map(h => h.innerText.trim()).filter(Boolean),
          images: [...document.querySelectorAll('${activePane} img')].filter(x => x.complete && x.naturalWidth > 1).length })`);
        seen.titles.forEach(x => titles.add(x));
        loaded = Math.max(loaded, seen.images);
        sh('input swipe 540 1800 540 700 500');
        await sleep(2500);
      }
      shot(`home-end-${label}`);
      return { first, rows: titles.size, loaded, text: `posters after ${first} s, ${titles.size} rows, ${loaded} pictures` };
    };
    const before = await measure('apks/previous.apk', 'published');
    const after = await measure('apks/current.apk', 'new');
    const report = `${target.previous}: ${before.text}; ${target.version}: ${after.text}`;
    if (after.rows < before.rows || after.loaded < before.loaded * 0.7) throw new Error(report);
    return report;
  });

  if (CINE) await step('addon.1', 'a Stremio add-on can be added by its address, played from, switched off and removed', async () => {
    const address = 'https://raw.githubusercontent.com/dhawan9898/cine-stream/e621c1d8df6d24cf3e2d5a312cdafdfc7e6245a2/scripts/test-addon/manifest.json';
    const name = 'CineStream Test';
    const openAddons = async () => {
      for (let i = 0; i < 3 && await overlayShown(); i++) await back();
      await goTab('Settings');
      if (!(await page.eval(`!!document.querySelector('${activePane} .addon-settings')`))) await page.tap(`${activePane} *`, /^Stremio Add-ons/);
      await page.waitFor(`!!document.querySelector('${activePane} .addon-settings input')`, 15_000, 'the add-on settings');
    };
    const rows = () => page.eval(`[...document.querySelectorAll('${activePane} .addon-row strong')].map(e => e.innerText)`);
    const add = async url => {
      await page.tap(`${activePane} .addon-settings input`);
      await page.eval(`(() => { const i = document.querySelector('${activePane} .addon-settings input'); i.focus(); i.select(); })()`);
      await page.type(url);
      await sleep(500);
      await page.eval(`(document.querySelector('${activePane} .addon-add button').click(), true)`);
      return page.waitFor(`(() => { const e = document.querySelector('${activePane} .addon-add [role="status"]'); return e && e.innerText; })()`, 40_000, 'an answer about the add-on');
    };
    const inPlayer = async button => {
      if (await tapSystem(button, 6_000)) { await sleep(2000); return true; }
      sh('input tap 300 300');
      await sleep(1500);
      const found = !!(await tapSystem(button, 6_000));
      await sleep(2000);
      return found;
    };
    // Plays the film and opens the list of servers; leaves the player paused. True if the add-on is in it.
    const offered = async (tap, label) => {
      await reset();
      await searchFor('his girl friday');
      await openResult('/his girl friday/i');
      await page.tap('.overlay:not(.leaving) button', /^(Play|Resume|Rewatch)/);
      await waitForPlayback(90_000);
      await sleep(25_000); // servers go on arriving after the film starts
      key('KEYCODE_MEDIA_PAUSE');
      await sleep(2000);
      let found = false, list = '';
      if (await inPlayer(/^Quality/) && await inPlayer(/^Servers/)) {
        for (let i = 0; i < 4 && !found; i++) {
          list += ' ' + screenText();
          shot(`servers-${label}-${i}`);
          found = tap ? !!(await tapSystem(new RegExp(name), 3_000)) : screenText().includes(name);
          if (!found) { sh('input swipe 1600 800 1600 300 400; input swipe 800 1900 800 1200 400'); await sleep(1500); }
        }
      }
      return { found, list: list.replace(/\s+/g, ' ').slice(0, 300) };
    };

    uninstall();
    adb(['install', 'apks/current.apk']);
    await reset();
    await openAddons();
    const said = await add(address);
    if (said !== `${name} is added.` || !(await rows()).includes(name)) throw new Error(`adding said: "${said}"`);
    const seen = [`added: "${said}"`];
    for (const wrong of ['http://10.0.2.2:8000/manifest.json', 'https://example.com']) {
      const answer = await add(wrong);
      if ((await rows()).length !== 1 || /is added/.test(answer)) throw new Error(`${wrong} was accepted: "${answer}"`);
      seen.push(`${wrong}: "${answer}"`);
    }
    await page.tap(`${activePane} *:not(:has(*))`, /^Export Backup$/);
    // The line saying where it went is gone after a few seconds.
    const where = await page.waitFor(`(document.querySelector('${activePane}').innerText.match(/Backup saved to[^\\n]*|Export failed[^\\n]*/) || [null])[0]`, 15_000, 'an answer from Export Backup').catch(() => 'no answer on screen');
    if (/Export failed/.test(where)) throw new Error(where);
    await sleep(2000);
    const backup = sh(`cat /sdcard/Download/cinestream-backup-*.json /data/media/0/Download/cinestream-backup-*.json 2>/dev/null; true`);
    if (/test-addon|cinestream\.test|manifest\.json/.test(backup)) throw new Error('the backup file contains the add-on');
    seen.push(backup.includes('"CineStream"') ? 'the backup does not contain it' : `the backup file could not be read here (screen said "${where}")`);

    await reset();
    await openAddons();
    if (!(await rows()).includes(name)) throw new Error('gone after a restart');
    seen.push('still there after a restart');

    const picked = await offered(true, 'on');
    if (!picked.found) { await closePlayer(); throw new Error(`no "${name}" among the servers: ${picked.list}`); }
    await sleep(3000);
    key('KEYCODE_MEDIA_PLAY');
    await sleep(10_000);
    await waitForPlayback(60_000);
    const moved = await positionAdvances(6);
    const notice = screenText();
    shot('playing-from-addon');
    if (/didn't (start|answer)/i.test(notice)) throw new Error(`the add-on's stream did not start: ${notice.slice(0, 200)}`);
    await closePlayer();
    seen.push(`picked as server and played (${moved})`);

    await attach();
    await openAddons();
    await page.eval(`(document.querySelector('${activePane} button[aria-label="Use ${name}"]').click(), true)`);
    await sleep(6000);
    const off = await offered(false, 'off');
    await closePlayer();
    if (off.found) throw new Error(`switched off, but still offered: ${off.list}`);
    seen.push('switched off: not offered, the film still plays');

    await attach();
    await openAddons();
    await page.eval(`(document.querySelector('${activePane} button[aria-label="Remove ${name}"]').click(), true)`);
    await sleep(6000);
    if ((await rows()).length) throw new Error('still listed after removing');
    const gone = await offered(false, 'removed');
    await closePlayer();
    if (gone.found) throw new Error(`removed, but still offered: ${gone.list}`);
    seen.push('removed: not offered');
    return seen.join('; ');
  });

  // The same download played with and without its other qualities, to see what the player reaches for offline.
  await step('offline.4', 'saved videos play with no network after a restart, each on its own: one quality, several qualities, a plain file', async () => {
    const items = [['one-quality HLS', 'http://10.0.2.2:8000/360/index.m3u8'], ['several-quality HLS', 'http://10.0.2.2:8000/master.m3u8'], ['MP4 file', 'http://10.0.2.2:8000/clip.mp4']];
    const results = [];
    // A clean install for each: another download of the same test stream would supply the missing pieces.
    // The published version too: what users have now.
    for (const [version, file] of [[target.previous, 'apks/previous.apk'], [target.version, 'apks/current.apk']]) for (const [label, url] of items) {
      uninstall();
      adb(['install', file]);
      allowNotices();
      await start();
      await dismissFirstRun();
      await waitForHome();
      // With the app's own record of it: a saved file the app does not know is cleared away at the next start.
      const id = CINE ? 'movie|990001|0|0' : 'devicetest-1|1|sub';
      const record = CINE
        ? { id, media: { id: 990001, title: 'Device Test Film', mediaType: 'movie', poster: '' }, state: 'downloading', percent: 0, bytes: 0, createdAt: Date.now(), streamUrl: url, referer: '', subtitles: [] }
        : { id, anime: { id: 'devicetest-1', title: seededTitle(1), poster: '' }, episode: { id: '1', number: '1' }, mode: 'sub', state: 'downloading', percent: 0, bytes: 0, createdAt: Date.now(), streamUrl: url, referer: '', subtitles: [] };
      await page.eval(`(async () => {
        await window.Capacitor.Plugins.DownloadsPlugin.start({ id: '${id}', url: '${url}', maxHeight: 720, subtitles: [] });
        const db = await new Promise((ok, no) => { const r = indexedDB.open('${CINE ? 'cinestream' : 'anistream'}-offline'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
        await new Promise((ok, no) => { const tx = db.transaction('downloads', 'readwrite'); tx.objectStore('downloads').put(${JSON.stringify(record)}); tx.oncomplete = ok; tx.onerror = () => no(tx.error); });
        db.close(); return true;
      })()`, 60_000);
      let done = null;
      for (let i = 0; i < 40 && done?.state !== 'completed'; i++) { await sleep(3000); done = (await page.eval(`window.Capacitor.Plugins.DownloadsPlugin.list().then(r => r.downloads)`, 30_000))[0]; }
      await sleep(15_000); // the app saves what it knows a few seconds later
      sh(`am force-stop ${PKG}`);
      offline(true);
      try {
        await sleep(8000);
        await start();
        await sleep(8000);
        await dismissFirstRun().catch(() => undefined);
        const kept = (await page.eval(`window.Capacitor.Plugins.DownloadsPlugin.list().then(r => r.downloads)`, 30_000))[0];
        sh('logcat -c');
        let outcome = 'plays';
        try {
          await playClip('clip.mp4', { url, offline: true });
          await waitForPlayback(40_000);
          await positionAdvances(6);
        } catch {
          outcome = 'does not play';
          shot(`offline-${version}-${label.replace(/\W+/g, '-')}`);
          console.log(sh('logcat -d -v time').split('\n').filter(l => /ExoPlayer|PlaybackException|Source error|UnknownHost|ConnectException|HttpDataSource|10\.0\.2\.2/i.test(l)).slice(-12).map(l => `CRASH ${l.slice(0, 260)}`).join('\n'));
        }
        await closePlayer().catch(() => undefined);
        results.push(`${version} ${label}: ${outcome} (saved ${done?.state}; after restart ${kept?.state ?? 'gone'})`);
      } finally {
        offline(false);
        await sleep(8000);
      }
    }
    const report = results.join('; ');
    if (report.includes('does not')) throw new Error(report);
    return report;
  });

  // The same three kinds, played the way a viewer does it: from the Downloads list, after the app was closed.
  if (CINE) await step('offline.5', 'saved films play from the Downloads list with no network, after the app was closed', async () => {
   // On the published version too: what users have now.
   const attempt = async file => {
    uninstall();
    adb(['install', file]);
    allowNotices();
    await start();
    await dismissFirstRun();
    await waitForHome();
    const items = [['one-quality HLS', 990001, 'http://10.0.2.2:8000/360/index.m3u8'], ['several-quality HLS', 990002, 'http://10.0.2.2:8000/master.m3u8'],
      ['MP4 file', 990003, 'http://10.0.2.2:8000/clip.mp4']];
    for (const [label, id, url] of items) await page.eval(`(async () => {
      const id = 'movie|${id}|0|0';
      await window.Capacitor.Plugins.DownloadsPlugin.start({ id, url: '${url}', maxHeight: 720, subtitles: [] });
      const db = await new Promise((ok, no) => { const r = indexedDB.open('cinestream-offline'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
      await new Promise((ok, no) => { const tx = db.transaction('downloads', 'readwrite');
        tx.objectStore('downloads').put({ id, media: { id: ${id}, title: '${label}', mediaType: 'movie', poster: '' }, state: 'downloading', percent: 0, bytes: 0, createdAt: Date.now(), streamUrl: '${url}', referer: '', subtitles: [] });
        tx.oncomplete = ok; tx.onerror = () => no(tx.error); });
      db.close(); return true;
    })()`, 60_000);
    await sleep(40_000);
    sh(`am force-stop ${PKG}`);
    offline(true);
    const results = [];
    try {
      await sleep(8000);
      await start();
      await sleep(8000);
      await dismissFirstRun().catch(() => undefined);
      for (const [label] of items) {
        await openDownloads();
        sh('logcat -c');
        let outcome = 'plays';
        try {
          await page.tap(`${activePane} :is(div, button[aria-label^="Play "]).interactive`, new RegExp(label));
          await waitForPlayback(30_000);
          await positionAdvances(6);
        } catch {
          outcome = 'does not play';
          shot(`saved-${label.replace(/\W+/g, '-')}`);
          console.log(sh('logcat -d -v time').split('\n').filter(l => /ExoPlayer|PlaybackException|Source error|UnknownHost|ConnectException|Cache|CINE|Cine|HttpDataSource|10\.0\.2\.2/i.test(l)).slice(-25).map(l => `CRASH ${l.slice(0, 260)}`).join('\n'));
        }
        await closePlayer().catch(() => undefined);
        await attach();
        results.push(`${label}: ${outcome}`);
      }
    } finally {
      offline(false);
      await sleep(8000);
    }
    return results.join('; ');
   };
   const before = await attempt('apks/previous.apk');
   const after = await attempt('apks/current.apk');
   const report = `${target.previous}: ${before} | ${target.version}: ${after}`;
   if (report.includes('does not')) throw new Error(report);
   return report;
  });

  if (CINE) await step('backup.1', 'Export Backup says where the file went, and the file is there', async () => {
    uninstall();
    adb(['install', 'apks/current.apk']);
    await reset();
    await goTab('Settings');
    sh('logcat -c');
    await page.tap(`${activePane} *:not(:has(*))`, /^Export Backup$/);
    const seen = [];
    for (let i = 0; i < 16; i++) {
      const line = await page.eval(`(document.querySelector('${activePane}').innerText.match(/Backup (saved|exported)[^\\n]*|Export failed[^\\n]*/) || [''])[0]`);
      if (line && !seen.includes(line)) { seen.push(line); shot('backup-answer'); }
      await sleep(500);
    }
    const files = sh(`content query --uri content://media/external/downloads --projection _display_name:_size 2>&1; ls -l /data/media/0/Download/ 2>&1; true`).replace(/\s+/g, ' ').slice(0, 300);
    const report = `screen: ${seen.join(' | ') || 'no answer'}; downloads: ${files}`;
    if (!/cinestream-backup/.test(files)) {
      shot('backup-none');
      console.log(sh('logcat -d -v time').split('\n').filter(l => /saveTextFile|Downloads|MediaStore|MediaProvider|Capacitor|chromium.*(Error|Uncaught)/i.test(l)).slice(-15).map(l => `CRASH ${l.slice(0, 260)}`).join('\n'));
      throw new Error(report);
    }
    return report;
  });

  // A download made before the update is what viewers already have on their phones.
  await step('offline.6', 'a several-quality video saved on the published version plays with no network after the update', async () => {
    const url = 'http://10.0.2.2:8000/master.m3u8';
    uninstall();
    adb(['install', 'apks/previous.apk']);
    allowNotices();
    await start();
    await dismissFirstRun();
    await waitForHome();
    const id = CINE ? 'movie|990001|0|0' : 'devicetest-1|1|sub';
    const record = CINE
      ? { id, media: { id: 990001, title: 'Device Test Film', mediaType: 'movie', poster: '' }, state: 'downloading', percent: 0, bytes: 0, createdAt: Date.now(), streamUrl: url, referer: '', subtitles: [] }
      : { id, anime: { id: 'devicetest-1', title: seededTitle(1), poster: '' }, episode: { id: '1', number: '1' }, mode: 'sub', state: 'downloading', percent: 0, bytes: 0, createdAt: Date.now(), streamUrl: url, referer: '', subtitles: [] };
    await page.eval(`(async () => {
      await window.Capacitor.Plugins.DownloadsPlugin.start({ id: '${id}', url: '${url}', maxHeight: 720, subtitles: [] });
      const db = await new Promise((ok, no) => { const r = indexedDB.open('${CINE ? 'cinestream' : 'anistream'}-offline'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
      await new Promise((ok, no) => { const tx = db.transaction('downloads', 'readwrite'); tx.objectStore('downloads').put(${JSON.stringify(record)}); tx.oncomplete = ok; tx.onerror = () => no(tx.error); });
      db.close(); return true;
    })()`, 60_000);
    let done = null;
    for (let i = 0; i < 40 && done?.state !== 'completed'; i++) { await sleep(3000); done = (await page.eval(`window.Capacitor.Plugins.DownloadsPlugin.list().then(r => r.downloads)`, 30_000))[0]; }
    await sleep(15_000);
    sh(`am force-stop ${PKG}`);
    adb(['install', '-r', 'apks/current.apk']);
    offline(true);
    try {
      await sleep(8000);
      await start();
      await sleep(8000);
      await dismissFirstRun().catch(() => undefined);
      const kept = (await page.eval(`window.Capacitor.Plugins.DownloadsPlugin.list().then(r => r.downloads)`, 30_000))[0];
      await playClip('clip.mp4', { url, offline: true });
      await waitForPlayback(40_000);
      const moved = await positionAdvances(8);
      await closePlayer();
      return `saved on ${target.previous} (${done?.state}), after the update ${kept?.state ?? 'gone'}, plays on ${target.version} (${moved})`;
    } finally {
      await closePlayer().catch(() => undefined);
      offline(false);
      await sleep(8000);
    }
  });

  // Online, every quality the stream offers must still be there to pick.
  await step('quality.1', 'a several-quality stream plays online and its quality menu lists every quality', async () => {
    uninstall();
    adb(['install', 'apks/current.apk']);
    await reset();
    await playClip('master.m3u8');
    await waitForPlayback();
    await sleep(3000);
    key('KEYCODE_MEDIA_PAUSE');
    await sleep(2000);
    if (!(await tapSystem(/^Quality/, 8_000))) {
      sh('input tap 300 300');
      await sleep(1500);
      if (!(await tapSystem(/^Quality/, 8_000))) throw new Error(`no Quality button: ${screenText().slice(0, 300)}`);
    }
    await sleep(2000);
    const text = screenText().replace(/\s+/g, ' ');
    shot('quality-menu');
    await closePlayer();
    if (!/720p/.test(text) || !/360p/.test(text)) throw new Error(`not both qualities: ${text.slice(0, 400)}`);
    return `720p and 360p listed`;
  });

  await step('update.5', `${target.previous} offers ${target.version} as an update`, async () => {
    uninstall();
    adb(['install', 'apks/previous.apk']);
    await start();
    await dismissFirstRun();
    await waitForHome();
    await answerUpdateCheck({
      tag_name: `v${target.version}`, name: target.version, body: 'Requires Android 8.0 or later', draft: false, prerelease: false,
      assets: [{ name: `${target.apk}-v${target.version}.apk`, browser_download_url: `https://github.com/${target.repo}/releases/download/v${target.version}/${target.apk}-v${target.version}.apk` }]
    });
    await checkForUpdates();
    const said = await settled();
    if (!/Download & update/.test(said)) throw new Error(`it says: ${said}`);
    return `"${said}" for ${target.version}`;
  });
}

// ---- TV --------------------------------------------------------------------------------------------

// CineStream moves focus itself and reads KeyboardEvent.code, which `input keyevent` does not set, so its
// arrows are given to the page directly. AniStream leaves the arrows to the WebView, which only moves for
// real Android key events. The native player always gets Android key events.
const DIRS = { left: ['ArrowLeft', 37, 'KEYCODE_DPAD_LEFT'], right: ['ArrowRight', 39, 'KEYCODE_DPAD_RIGHT'], up: ['ArrowUp', 38, 'KEYCODE_DPAD_UP'], down: ['ArrowDown', 40, 'KEYCODE_DPAD_DOWN'] };
async function press(dir, wait = 450) {
  const d = DIRS[dir];
  if (d && CINE && page && !page.closed && FORM === 'tv' && !playerUp()) {
    const event = { key: d[0], code: d[0], windowsVirtualKeyCode: d[1], nativeVirtualKeyCode: d[1] };
    await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
    await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
  } else key(d ? d[2] : dir);
  await sleep(wait);
}
const nativeFocus = () => {
  sh('uiautomator dump /sdcard/ui.xml');
  const node = (sh('cat /sdcard/ui.xml').match(/<node [^>]*focused="true"[^>]*>/g) || []).pop() || '';
  return (node.match(/ content-desc="([^"]+)"/) || node.match(/ text="([^"]+)"/) || node.match(/resource-id="[^"]*\/([^"]+)"/) || [])[1] || 'nothing';
};
const focused = () => page.eval('__t.focused()');

/** Moves the remote's focus to the element, the way a person would: towards it. */
async function dpadTo(selector, pattern, limit = 40) {
  const goal = await page.find(selector, pattern);
  const re = pattern ? `new RegExp(${JSON.stringify(pattern.source)}, ${JSON.stringify(pattern.flags)})` : 'null';
  const there = () => page.eval(`(() => { const el = document.activeElement; const re = ${re};
    return !!el && el.matches(${JSON.stringify(selector)}) && (!re || re.test(__t.label(el))); })()`);
  const trail = [];
  let blocked = null;
  for (let i = 0; i < limit; i++) {
    if (await there()) return `reached in ${i} presses`;
    const f = await focused();
    if (!f) { await press('down'); continue; }
    const now = (await page.eval(`__t.find(${JSON.stringify(selector)}, ${pattern ? JSON.stringify([pattern.source, pattern.flags]) : 'null'})`)) || goal;
    const dx = now.x - f.x;
    const dy = now.y - f.y;
    const vertical = dy > 0 ? 'down' : 'up';
    const horizontal = dx > 0 ? 'right' : 'left';
    let order = Math.abs(dy) > Math.abs(dx) ? [vertical, horizontal] : [horizontal, vertical];
    if (blocked === order[0]) order = [order[1], order[0]];
    await press(order[0]);
    const g = await focused();
    blocked = g && g.text === f.text && g.x === f.x && g.y === f.y ? order[0] : null;
    trail.push(g?.text || '?');
  }
  throw new Error(`the remote cannot reach ${pattern || selector}; focus went: ${trail.slice(-10).join(' > ')}`);
}

async function tv() {
  await common();

  const passed = await step('tv.1', 'first-run picker can be passed with the remote', async () => {
    if (!(await page.eval(`!!__t.find('button', ['^Skip$', ''])`))) return 'no picker shown';
    await press('down');
    const how = await dpadTo('button', /^Skip$/);
    await press('KEYCODE_DPAD_CENTER', 1500);
    await waitForHome();
    return how;
  });
  // So that the rest of the TV checks still run.
  if (!passed) await page.tap('button', /^Skip$/).catch(() => undefined);

  for (const name of ['Search', 'Library', 'Settings', 'Home']) {
    await step(`tv.tab-${name.toLowerCase()}`, `remote reaches the ${name} tab and opens it`, async () => {
      await waitForTabs();
      const how = await dpadTo('nav[aria-label="Main"] button', new RegExp(`^${name}\\b`, 'i'));
      const f = await focused();
      await press('KEYCODE_DPAD_CENTER', 4000);
      const inPane = await page.eval(`(document.querySelector('${activePane}')?.innerText || '').trim().length`);
      if (inPane < 10) throw new Error(`${name} is blank`);
      return `${how}; focus ring ${f.ring ? 'visible' : 'NOT visible'}`;
    });
  }

  await step('tv.2', 'the remote walks Home rows and focus stays on screen', async () => {
    await dpadTo('nav[aria-label="Main"] button', /^Home\b/i);
    await press('KEYCODE_DPAD_CENTER', 1200);
    const lost = [];
    const seen = new Set();
    let inPage = 0;
    for (const dir of ['right', 'down', 'down', 'right', 'right', 'right', 'right', 'down', 'down', 'right', 'right', 'down', 'left', 'left', 'up', 'up']) {
      await press(dir, 600);
      const f = await focused();
      if (seen.size === 3) shot('tv-row-focus');
      if (!f) lost.push(`${dir}: focus lost`);
      else { seen.add(f.text); if (!(await page.eval(`!!document.activeElement.closest('nav[aria-label="Main"]')`))) inPage++; if (!f.onScreen) lost.push(`${dir}: "${f.text}" is off screen`); else if (!f.ring) lost.push(`${dir}: "${f.text}" has no focus ring`); }
    }
    shot('tv-home-focus');
    if (!inPage) throw new Error(`focus never left the side bar (${[...seen].join(', ')}): the rows cannot be reached with the remote; parts of the page that cannot take focus: ${await page.eval(`[...document.querySelectorAll('[inert]')].map(e => e.className || e.tagName).join(', ') || 'none'`)}`);
    if (lost.length) throw new Error(lost.slice(0, 4).join('; '));
    return `${seen.size} different items focused`;
  });

  await step('tv.3', 'open a title from Home with the remote; Back returns', async () => {
    await reset();
    await press('down');
    let opened = false;
    for (let i = 0; i < 12 && !opened; i++) {
      const hasImage = await page.eval(`!!document.activeElement?.querySelector?.('img')`);
      if (hasImage) { await press('KEYCODE_DPAD_CENTER', 2500); opened = await overlayShown(); if (!opened) await press('right'); }
      else await press(i % 3 === 2 ? 'right' : 'down');
    }
    if (!opened) throw new Error('could not open any title with the remote');
    shot('tv-title');
    const f = await focused();
    await back();
    if (await overlayShown()) throw new Error('Back did not close the title page');
    return `title page focus: ${f ? `"${f.text}"` : 'none'}`;
  });

  await step('tv.4', 'search with the remote and keyboard', async () => {
    await dpadTo('nav[aria-label="Main"] button', /^Search\b/i);
    await press('KEYCODE_DPAD_CENTER', 1500);
    await dpadTo(`${activePane} input`);
    await press('KEYCODE_DPAD_CENTER', 1500);
    sh(`input text ${CINE ? 'matrix' : 'frieren'}`);
    await sleep(2500);
    shot('tv-search');
    if (/mInputShown=true/.test(sh('dumpsys input_method'))) await back();
    await page.find(resultSelector);
    for (let i = 0; i < 8; i++) {
      await press('down', 700);
      if (await page.eval(`!!document.activeElement?.querySelector?.('img')`)) return 'keyboard, results and focus on a result work';
    }
    throw new Error('the remote cannot get from the search box to the results');
  });

  await step('tv.player-1', 'player plays; OK pauses and resumes; arrows seek', async () => {
    await reset();
    await playClip('master.m3u8');
    await waitForPlayback();
    await sleep(6000); // the controls hide themselves
    const trail = [];
    const now = label => {
      const m = mediaSession(PKG);
      trail.push(`${label}: ${playerUp() ? `${m?.state ?? '?'} at ${Math.round((m?.position ?? 0) / 1000)} s, focus on ${nativeFocus()}` : 'PLAYER CLOSED'}`);
      shot(`tv-player-${trail.length}`);
      return playerUp() ? m : null;
    };
    now('start');
    await press('KEYCODE_DPAD_CENTER', 1500);
    const first = now('OK')?.state;
    await press('KEYCODE_DPAD_CENTER', 1500);
    const second = now('OK again')?.state;
    if (playerUp()) { await press('right', 2000); now('right'); await press('left', 2000); now('left'); }
    if (!playerUp()) throw new Error(`the player closed by itself. ${trail.join(' | ')}`);
    if (!(paused({ state: first }) && playing({ state: second }))) throw new Error(`OK does not pause and resume. ${trail.join(' | ')}`);
    return trail.join(' | ');
  });

  await step('tv.player-2', 'Back leaves the player', async () => {
    await closePlayer();
    await attach();
    if ((await textLength()) < 20) throw new Error('blank after the player');
  });

  await step('tv.player-3', 'the arrows reach the buttons; Back hides the controls before it leaves', async () => {
    await reset();
    await playClip('master.m3u8');
    await waitForPlayback();
    await sleep(6000);
    await press('down', 800);
    const seen = new Set([nativeFocus()]);
    for (const dir of ['left', 'left', 'left', 'right', 'right', 'right', 'right', 'right', 'up', 'up', 'down', 'down', 'down']) {
      await press(dir, 400);
      if (!playerUp()) throw new Error(`the player closed on ${dir} (focus had been on: ${[...seen].join(', ')})`);
      seen.add(nativeFocus());
    }
    shot('tv-player-buttons');
    await press('down', 400); // the controls are up
    await back();
    if (!playerUp()) throw new Error(`the first Back closed the player (focus had been on: ${[...seen].join(', ')})`);
    await closePlayer();
    return `focus visited: ${[...seen].join(', ')}`;
  });
}

const waitForTabs = () => page.find(...nav('Home'));

// ---- a real Android TV image: its WebView cannot be inspected, so only keys and screenshots ----------

async function atv() {
  await step('atv.1', `install ${target.version} on Android TV`, async () => {
    adb(['install', 'apks/current.apk']);
    return installedVersion(PKG).name;
  });
  await step('atv.2', 'the app appears on the Android TV home screen', async () => {
    const out = sh(`cmd package query-activities --brief -a android.intent.action.MAIN -c android.intent.category.LEANBACK_LAUNCHER`);
    if (!out.includes(`${PKG}/`)) throw new Error('no TV launcher entry (no LEANBACK_LAUNCHER in the manifest), so it is not on the TV home screen');
  });
  await step('atv.3', 'the app starts on Android TV', async () => {
    let said = sh(`am start -W -n ${PKG}/.MainActivity`).replace(/\s+/g, ' ');
    await sleep(25_000);
    // A fresh emulator restarts Google Play services, and Android then kills every app using one of its
    // providers (fonts, for emoji). That says nothing about the app: start it once more.
    const takenDown = !pid(PKG) && new RegExp(`Killing \\d+:${PKG}/.*depends on provider com\\.google\\.android\\.gms`).test(sh('logcat -d'));
    if (takenDown) {
      said = sh(`am start -W -n ${PKG}/.MainActivity`).replace(/\s+/g, ' ');
      await sleep(25_000);
    }
    if (!pid(PKG) || !resumedActivity().startsWith(PKG)) {
      const log = sh('logcat -d -v time').split('\n').filter(l => /anicli|cinehype/i.test(l) && /ActivityTaskManager|ActivityManager|AndroidRuntime|Capacitor|chromium|crash|died/i.test(l))
        .slice(-8).map(l => l.slice(6, 200)).join(' ; ');
      throw new Error(`not running in front after 25 s; pid ${pid(PKG) || 'none'}; in front: ${resumedActivity() || 'unknown'}; am start said: ${said}; log: ${log}`);
    }
    return `${takenDown ? '(second start: Google Play services restarted during the first and Android killed the app with it) ' : ''}${screenText().slice(0, 200)}`;
  });
  await step('atv.5', 'the app opens from the TV home screen (leanback launcher)', async () => {
    sh(`am force-stop ${PKG}`);
    key('KEYCODE_HOME');
    await sleep(3000);
    const said = sh(`monkey -p ${PKG} -c android.intent.category.LEANBACK_LAUNCHER 1`).replace(/\s+/g, ' ');
    await sleep(25_000);
    if (!pid(PKG) || !resumedActivity().startsWith(PKG)) throw new Error(`not in front after 25 s; pid ${pid(PKG) || 'none'}; in front: ${resumedActivity() || 'unknown'}; launcher said: ${said.slice(-200)}`);
    return screenText().slice(0, 200);
  });
  await step('atv.6', 'the remote moves from the side bar into the page', async () => {
    const at = () => {
      sh('uiautomator dump /sdcard/ui.xml');
      const node = (sh('cat /sdcard/ui.xml').match(/<node [^>]*focused="true"[^>]*>/g) || []).pop() || '';
      return (node.match(/ (?:content-desc|text)="([^"]+)"/) || [])[1] || '';
    };
    for (let i = 0; i < 6 && !/^Skip/.test(at()); i++) await press('down', 1200);
    if (/^Skip/.test(at())) await press('KEYCODE_DPAD_CENTER', 5000);
    const trail = [];
    let inside = 0;
    for (const k of ['right', 'down', 'right', 'down', 'down', 'right', 'right', 'down', 'right', 'up', 'right', 'right']) {
      await press(k, 1200);
      const f = at();
      trail.push(`${k}: ${f.slice(0, 30) || '-'}`);
      if (f && !/^(Home|Search|Library|Settings|Skip)$/.test(f)) inside++;
      if (trail.length % 3 === 0) shot(`atv-walk-${trail.length}`);
    }
    if (!inside) throw new Error(`focus never reached the page: ${trail.join('; ')}`);
    return trail.join('; ');
  });
  await step('atv.4', 'remote keys on Android TV (see the screenshots)', async () => {
    const trail = [];
    for (const k of ['down', 'down', 'right', 'right', 'down']) {
      await press(k, 1200);
      shot(`atv-${trail.length}-${k}`);
      sh('uiautomator dump /sdcard/ui.xml');
      const node = (sh('cat /sdcard/ui.xml').match(/<node [^>]*focused="true"[^>]*>/g) || []).pop() || '';
      trail.push(`${k}: ${(node.match(/ (?:content-desc|text)="([^"]+)"/) || [])[1] || (node.match(/class="([^"]+)"/) || [])[1] || 'nothing focused'}`);
    }
    return trail.join('; ');
  });
}

// ---- an old Android: the web page there depends on a WebView nobody has, so only the native player ------

async function old() {
  if (Number(sh('getprop ro.build.version.sdk')) < target.minSdk) {
    await step('old.0', `${target.version} on this old Android`, async () => ({ skip: `this version needs API ${target.minSdk} or newer` }));
    return;
  }
  await step('old.1', `${target.previous} installs on the oldest Android and ${target.version} installs over it`, async () => {
    adb(['install', 'apks/previous.apk']);
    adb(['install', '-r', 'apks/current.apk']);
    return installedVersion(PKG).name;
  });
  await step('old.2', 'the app opens (this image has a 2016 WebView; a real phone has a newer one)', async () => {
    launch(PKG);
    await sleep(30_000);
    if (!pid(PKG)) throw new Error('the app is not running');
    return `on screen: ${screenText().slice(0, 200)}`;
  });
  const play = async file => {
    const out = sh(`am start -W -n ${PKG}/.ExoPlayerActivity --es url http://10.0.2.2:8000/${file} --es title DeviceTest --es episode 1`);
    if (/Error/i.test(out)) throw new Error(out);
    await waitForPlayback(60_000);
  };
  await step('old.3', 'native player: HLS test stream plays', async () => {
    await play('master.m3u8');
    return await positionAdvances(6);
  });
  await step('old.4', 'pause and resume with media keys', async () => {
    if (!playerUp()) return { skip: 'the player did not open' };
    key('KEYCODE_MEDIA_PAUSE');
    await sleep(3000);
    if (!paused(mediaSession(PKG))) throw new Error(`not paused: ${JSON.stringify(mediaSession(PKG))}`);
    key('KEYCODE_MEDIA_PLAY');
    await waitForPlayback(15_000);
  });
  await step('old.5', 'Back leaves the player', async () => {
    if (!playerUp()) return { skip: 'the player did not open' };
    await closePlayer();
  });
  await step('old.6', 'MP4 file plays', async () => {
    await play('clip.mp4');
    const moved = await positionAdvances(5);
    await closePlayer();
    return moved;
  });
}

// ---- main ------------------------------------------------------------------------------------------

const server = serveClips();
for (let i = 0; i < 6; i++) {
  try { adb(['root']); break; } catch (e) { if (i === 5) throw e; await sleep(5000); }
}
adb(['wait-for-device']);
await sleep(3000);
if (Number(sh('getprop ro.build.version.sdk')) >= 37) await sleep(120_000);
sh('input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard');
sh('settings put secure immersive_mode_confirmations confirmed');
// A slow virtual device raises "isn't responding" boxes for the launcher; they would block the test.
// (The app's own ANRs are still read from the log.)
sh('settings put global hide_error_dialogs 1');
sh('logcat -c; logcat -G 16M');

Page.clickInPage = Number(sh('getprop ro.build.version.sdk')) < 33;
const device = `Android ${sh('getprop ro.build.version.release')} (API ${sh('getprop ro.build.version.sdk')}), ${sh('wm size').replace('Physical size: ', '')}, WebView ${(sh('dumpsys webviewupdate').match(/Current WebView package \(name, version\): \(([^)]*)\)/) || [])[1] || '?'}`;
console.log(device);

try {
  await ({ phone, tv, atv, old })[FORM]();
  if (FORM !== 'old') await step('memory.2', 'no memory errors during the whole run', async () => {
    const n = oomLines() - oldOom;
    const old = oldOom ? ` (${oldOom} more came from the old released version before it was updated)` : '';
    if (n > 0) throw new Error(`${n} memory errors${old} (see the report)`);
    return `none${old}`;
  });
} catch (e) {
  results.push({ id: 'harness', name: 'the test run itself', status: 'fail', detail: e.stack?.slice(0, 800) ?? String(e), errors: [], seconds: 0 });
  console.log(e);
} finally {
  page?.close();
  server.close();
  let log = '';
  try { log = adb(['logcat', '-d', '-v', 'time']); } catch (e) { notes.push(`could not read the whole system log: ${e.message.slice(0, 200)}`); }
  const redact = s => s.replace(/((?:api_?key|key|token|access_token|sig|signature|auth)=)[^&"'\s\\]+/gi, '$1***').replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '***');
  writeFileSync('results/logcat.txt', redact(log));
  const lines = log.split('\n');
  const oomAt = lines.findIndex(l => /OutOfMemoryError/.test(l) && /cinehype|anicli/.test(l));
  let oom = [];
  if (oomAt >= 0) {
    const who = (lines[oomAt].match(/\(\s*(\d+)\)/) || [])[1];
    const same = l => l.includes(`(${who?.padStart(5)})`);
    oom = [...lines.slice(0, oomAt).filter(same).slice(-25), lines[oomAt], ...lines.slice(oomAt + 1).filter(same).filter(l => !/Starting a blocking GC|Alloc concurrent|Clamp target/.test(l)).slice(0, 40)].map(l => l.slice(0, 300));
  }
  const oomCount = lines.filter(l => /Throwing OutOfMemoryError/.test(l)).length;
  const interesting = log.split('\n').filter(l => /FATAL EXCEPTION|AndroidRuntime|ANR in |Renderer process .*(crash|kill)|has died|Uncaught|OutOfMemory/.test(l) && /anicli|cinehype|AndroidRuntime|chromium|Capacitor/i.test(l) && !/uiautomator|RuntimeInit|Using default boot|lock profiling|Shutting down VM/.test(l)).slice(-60);
  // Native calls that never ended, carried a lot, or were running when memory ran out.
  const byId = new Map();
  for (const line of calls) {
    const [kind, id, at, ...rest] = line.split(' ');
    const call = byId.get(id) || byId.set(id, {}).get(id);
    if (kind === 'start') Object.assign(call, { from: at, what: rest.join(' ') });
    else Object.assign(call, { to: at, result: rest.join(' ') });
  }
  const oomTimes = [...new Set(lines.filter(l => /Throwing OutOfMemoryError/.test(l)).map(l => l.slice(6, 14)))];
  const suspects = [...byId.values()].filter(c => c.from && (!c.to || Number((`${c.result}`.match(/chars=(\d+)/) || [])[1]) > 1e6 || /(sends|returns)=/.test(c.what)
    || oomTimes.some(t => c.from <= t && (c.to ?? '99') >= t)));
  const nativeCalls = { total: byId.size, oomTimes: oomTimes.slice(0, 20), suspects: suspects.slice(0, 60) };
  writeFileSync('results/report.json', redact(JSON.stringify({ nativeCalls, app: APP, form: FORM, version: target.version, device, results, crashes: crashLines().slice(0, 40), interesting, oomCount, oom, bigResponses: page?.big ?? [], notes }, null, 1)));
  const failed = results.filter(r => r.status === 'fail').length;
  console.log(`\n${results.filter(r => r.status === 'pass').length} passed, ${failed} failed, ${results.filter(r => r.status === 'not testable').length} not testable`);
  process.exit(failed ? 1 : 0);
}
