// check-bundle-size.mjs - Fails when the built web bundle grows past its budget (gzip sizes).
//
//   VITE_TMDB_API_KEY=x npm run build && node scripts/check-bundle-size.mjs
//
// The first screen waits for the main chunk, and the player for its own chunk (hls.js), so those two
// matter most on a slow phone. Raising a budget is fine when the growth is worth it: change it here
// in the same commit, so the reason sits next to the number.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const KB = 1024;
const FILM_LISTS = /^(publicDomainFilms|youtubeFilmList)-.*\.js$/;
const BUDGETS = [
  // 155 -> 157: slow-network fallback for the catalog, stalled-answer timeouts and safer account sync.
  // 157 -> 162: history in the phone's database and merging between devices, both needed at launch.
  // 162 -> 170: provider hardening (rate-limit/breaker isolation, safe JSON/abort handling, cache bounds), Stremio add-ons, offline poster store, and error-reporter reliability.
  // 170 -> 172: focus handling for TV remotes and screen readers, status bar icons per theme, per-host request limits.
  { name: 'Main chunk (first screen)', match: /^index-.*\.js$/, maxGzip: 172 * KB },
  { name: 'Web player chunk (hls.js)', match: /^WebPlayer-.*\.js$/, maxGzip: 205 * KB },
  { name: 'Main stylesheet', match: /^index-.*\.css$/, maxGzip: 12 * KB }, // 9 before the redesign: light, rows and transitions are plain CSS (stage.css)
  // The film lists are data, loaded when a film's page or lookup needs them, so they have their own budget.
  { name: 'Free film lists', match: FILM_LISTS, maxGzip: 50 * KB, total: true },
  { name: 'All other JavaScript', match: /\.js$/, except: FILM_LISTS, maxGzip: 420 * KB, total: true }
];

const dir = join(process.cwd(), 'dist', 'assets');
let files;
try { files = readdirSync(dir); } catch {
  console.error('dist/assets not found: build first (VITE_TMDB_API_KEY=x npm run build).');
  process.exit(2);
}
const gz = f => gzipSync(readFileSync(join(dir, f)), { level: 9 }).length;
const fmt = n => `${(n / KB).toFixed(1)} kB`;

let failed = 0;
for (const b of BUDGETS) {
  const matched = files.filter(f => b.match.test(f) && !b.except?.test(f));
  if (!matched.length) { console.log(`?     ${b.name}: no file matches ${b.match}`); failed++; continue; }
  const sizes = matched.map(gz);
  const size = b.total ? sizes.reduce((a, c) => a + c, 0) : Math.max(...sizes);
  const over = size > b.maxGzip;
  if (over) failed++;
  console.log(`${over ? 'OVER ' : 'ok   '} ${b.name}: ${fmt(size)} gzip (budget ${fmt(b.maxGzip)})`);
}
if (failed) console.log(`\n${failed} budget(s) exceeded. Make it smaller, or raise the budget in scripts/check-bundle-size.mjs with the reason.`);
process.exit(failed ? 1 : 0);
