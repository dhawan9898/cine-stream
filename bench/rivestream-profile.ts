// rivestream-profile.ts - Where Rivestream's lookup time goes, service by service.
//
//   TMDB_API_KEY=... npx tsx bench/rivestream-profile.ts [--limit 60] [--set all] [--out dir]
//
// For each title it first times the real lookup (extract), then asks every Rivestream service on its
// own and times each step: the API answer, the playlist check, and the first-segment check (deepProbe).
// From those timings it replays the lookup under other strategies (order, batch size, hedging, probe
// depth) to see which one reaches a playable stream soonest. Writes profile.json and profile.md.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RivestreamExtractor } from '../src/providers/sources/rivestream.ts';
import type { ExtractedStream, ExtractParams } from '../src/providers/core/types.ts';
import { percentile } from './report.ts';
import { inspectStream } from '../src/providers/core/streamCheck.ts';
import { TmdbResolver } from './tmdb.ts';
import type { ResolvedTitle, TitleSet, TitleSpec } from './types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};
const LIMIT = Number(arg('limit', '60'));
const SET = arg('set', 'all') as TitleSet | 'all';
const OUT = resolve(arg('out', join(here, 'results')));
const ASK_TIMEOUT_MS = 8000;
const apiKey = process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY || '';
if (!apiKey) { console.error('Set TMDB_API_KEY'); process.exit(2); }

class Probe extends RivestreamExtractor {
  ask(service: string, base: string, signal?: AbortSignal) { return this.askService(service, base, signal); }
  check(s: ExtractedStream, deep: boolean, signal?: AbortSignal) { return this.probe(s, signal, deep); }
  list() { return this.orderedServices(); }
  base(p: ExtractParams) { return this.titleBase(p); }
}

interface ServiceRow {
  service: string;
  askMs: number;
  answer: 'stream' | 'empty' | 'error';
  playlistMs?: number;
  playlistOk?: boolean;
  segmentMs?: number;
  segmentOk?: boolean;
  quality?: string;
  host?: string;
  languages?: string[];
}
interface TitleRow { title: string; set: TitleSet; language: string; type: string; extractMs: number; extractOk: boolean; services: ServiceRow[] }

function spread<T>(list: T[], n: number): T[] {
  if (!n || n >= list.length) return list;
  return Array.from({ length: n }, (_, i) => list[Math.floor((i * list.length) / n)]);
}

const tmdb = new TmdbResolver(apiKey, join(here, '.cache', 'tmdb-ids.json'));
const titles: ResolvedTitle[] = [];
for (const set of (SET === 'all' ? ['regional', 'world'] : [SET]) as TitleSet[]) {
  const specs = spread(JSON.parse(readFileSync(join(here, 'titles', `${set}.json`), 'utf8')) as TitleSpec[], SET === 'all' ? Math.ceil(LIMIT / 2) : LIMIT);
  for (const spec of specs) { const t = await tmdb.resolve(spec, set).catch(() => null); if (t) titles.push(t); }
}
tmdb.save();

const p = new Probe();
const services = await p.list();
console.log(`${titles.length} titles × ${services.length} services: ${services.join(', ')}`);
const rows: TitleRow[] = [];
for (const [n, t] of titles.entries()) {
  const params: ExtractParams = { id: t.tmdbId, type: t.type, ...(t.type === 'tv' ? { season: 1, episode: 1 } : {}) };
  const t0 = Date.now();
  const got = await p.extract({ ...params, signal: AbortSignal.timeout(30_000) }).catch(() => null);
  const extractMs = Date.now() - t0;
  // Let the per-host budget refill before the sweep.
  await new Promise(r => setTimeout(r, 1500));
  const base = p.base(params);
  const sweep = await Promise.all(services.map(async (service): Promise<ServiceRow> => {
    const a0 = Date.now();
    let s: ExtractedStream | null = null;
    let answer: ServiceRow['answer'] = 'empty';
    try { s = await p.ask(service, base, AbortSignal.timeout(ASK_TIMEOUT_MS)); answer = s ? 'stream' : 'empty'; } catch { answer = 'error'; }
    const row: ServiceRow = { service, askMs: Date.now() - a0, answer };
    if (!s) return row;
    row.quality = s.quality;
    try { row.host = new URL(s.url).hostname; } catch { /* */ }
    const b0 = Date.now();
    row.playlistOk = await p.check(s, false, AbortSignal.timeout(ASK_TIMEOUT_MS));
    row.playlistMs = Date.now() - b0;
    if (row.playlistOk) {
      // The playlist is memoised, so this times only the step into the rendition and its first segment.
      const c0 = Date.now();
      row.segmentOk = await p.check(s, true, AbortSignal.timeout(ASK_TIMEOUT_MS));
      row.segmentMs = Date.now() - c0;
      // What the stream says it carries (fromService reads the same memoised playlist).
      if (s.format !== 'mp4') {
        const facts = await inspectStream(s, AbortSignal.timeout(ASK_TIMEOUT_MS)).catch(() => ({} as { languages?: string[] }));
        if (facts.languages?.length) row.languages = facts.languages;
      }
    }
    return row;
  }));
  rows.push({ title: t.title, set: t.set, language: t.language, type: t.type, extractMs, extractOk: Boolean(got), services: sweep });
  const ok = sweep.filter(r => r.segmentOk).length;
  console.log(`${String(n + 1).padStart(3)}/${titles.length} ${t.title.slice(0, 30).padEnd(30)} extract ${(extractMs / 1000).toFixed(1)}s ${got ? 'ok' : '--'}  playable services ${ok}/${services.length}`);
  await new Promise(r => setTimeout(r, 1500));
}

// ---- replay -------------------------------------------------------------------------------------
// Time from the start of a lookup to a service's verdict (playable or not) under a probe depth.
function verdict(r: ServiceRow, deep: boolean): { ms: number; ok: boolean } {
  if (r.answer !== 'stream') return { ms: Math.min(r.askMs, 6000), ok: false };
  const ms = r.askMs + (r.playlistMs ?? 0) + (deep && r.playlistOk ? r.segmentMs ?? 0 : 0);
  return { ms, ok: deep ? Boolean(r.segmentOk) : Boolean(r.playlistOk) };
}

/**
 * Replays one title: services in `order`, `batch` at a time. The next batch starts when the current
 * one has all its verdicts, or after `hedgeMs` (whichever is first). Returns ms to the first playable
 * stream, or undefined.
 */
function replay(t: TitleRow, order: string[], batch: number, hedgeMs: number, deep: boolean): number | undefined {
  const by = new Map(t.services.map(s => [s.service, s]));
  let start = 0;
  let best: number | undefined;
  for (let i = 0; i < order.length; i += batch) {
    if (best !== undefined && best <= start) break;
    const vs = order.slice(i, i + batch).map(s => by.get(s)).filter(Boolean).map(r => verdict(r!, deep));
    for (const v of vs) if (v.ok) best = Math.min(best ?? Infinity, start + v.ms);
    const done = Math.max(0, ...vs.map(v => v.ms));
    start += Math.min(done, hedgeMs);
  }
  return best;
}

const stat = (s: string) => {
  const mine = rows.map(r => r.services.find(x => x.service === s)!).filter(Boolean);
  return {
    service: s,
    stream: mine.filter(r => r.answer === 'stream').length,
    error: mine.filter(r => r.answer === 'error').length,
    playlist: mine.filter(r => r.playlistOk).length,
    playable: mine.filter(r => r.segmentOk).length,
    askMs: percentile(mine.map(r => r.askMs), 50),
    askHitMs: percentile(mine.filter(r => r.answer === 'stream').map(r => r.askMs), 50),
    probeMs: percentile(mine.filter(r => r.playlistOk).map(r => (r.playlistMs ?? 0) + (r.segmentMs ?? 0)), 50),
    regional: rows.filter(r => r.set === 'regional' && r.services.find(x => x.service === s)?.segmentOk).length,
    placeholder: mine.filter(r => r.playlistOk && r.segmentOk === false).length,
    multiAudio: mine.filter(r => r.segmentOk && (r.languages?.length ?? 0) > 1).length,
    titleLang: rows.filter(r => { const x = r.services.find(y => y.service === s); return x?.segmentOk && x.languages?.some(l => l.toLowerCase().startsWith(({ te: 'tel', ta: 'tam', hi: 'hin', ml: 'mal', kn: 'kan' } as Record<string, string>)[r.language] ?? '#')); }).length,
    hosts: [...new Set(mine.filter(r => r.segmentOk).map(r => r.host))].slice(0, 2).join(' ')
  };
};
const stats = services.map(stat).sort((a, b) => b.playable - a.playable || (a.askHitMs ?? 1e9) - (b.askHitMs ?? 1e9));
const learned = stats.map(s => s.service);
const fastest = [...stats].filter(s => s.playable > 0).sort((a, b) => ((a.askHitMs ?? 0) + (a.probeMs ?? 0)) - ((b.askHitMs ?? 0) + (b.probeMs ?? 0))).map(s => s.service);
const fastOrder = [...fastest, ...learned.filter(s => !fastest.includes(s))];

const strategies: Array<[string, string[], number, number, boolean]> = [
  ['Today: list order, 7 at a time, wait for the batch, deep probe', services, 7, Infinity, true],
  ['List order, 7 at a time, next batch after 1.5 s', services, 7, 1500, true],
  ['By hit rate, 7 at a time, wait for the batch', learned, 7, Infinity, true],
  ['By hit rate, 4 at a time, next batch after 1.5 s', learned, 4, 1500, true],
  ['By hit rate, 7 at a time, next batch after 1.5 s', learned, 7, 1500, true],
  ['By speed of hits, 7 at a time, next batch after 1.5 s', fastOrder, 7, 1500, true],
  ['All services at once, deep probe', services, services.length, Infinity, true],
  ['By hit rate, 7 at a time, next batch after 1.5 s, playlist-only probe', learned, 7, 1500, false]
];

const secs = (ms: number | undefined) => (ms === undefined ? '–' : `${(ms / 1000).toFixed(1)}s`);
const md: string[] = ['# Rivestream profile', '', `${rows.length} titles × ${services.length} services`, ''];
const realOk = rows.filter(r => r.extractOk);
md.push(`**Real lookup today:** ${realOk.length}/${rows.length} found a stream; median ${secs(percentile(realOk.map(r => r.extractMs), 50))}, p90 ${secs(percentile(realOk.map(r => r.extractMs), 90))}.`, '');
md.push('## Replayed strategies', '', '| Strategy | Found | Median | p90 | Requests per title (median) |', '|---|---|---|---|---|');
for (const [name, order, batch, hedge, deep] of strategies) {
  const times = rows.map(r => replay(r, order, batch, hedge, deep));
  const found = times.filter((x): x is number => x !== undefined);
  // Requests: services started before the stream was found.
  const asked = rows.map((r, i) => {
    const hit = times[i];
    let start = 0; let n = 0;
    const by = new Map(r.services.map(s => [s.service, s]));
    for (let j = 0; j < order.length; j += batch) {
      if (hit !== undefined && start >= hit) break;
      const vs = order.slice(j, j + batch).map(s => by.get(s)).filter(Boolean).map(x => verdict(x!, deep));
      n += vs.length;
      start += Math.min(Math.max(0, ...vs.map(v => v.ms)), hedge);
    }
    return n;
  });
  md.push(`| ${name} | ${found.length}/${rows.length} | ${secs(percentile(found, 50))} | ${secs(percentile(found, 90))} | ${percentile(asked, 50)} |`);
}
md.push('', '## Services', '', '| Service | Lists a stream | Playlist loads | Playable (segment) | Placeholder segments | Regional playable | Several audio languages | Has the Indian title's language | API median | API median (hits) | Probe median | Errors | Hosts |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const s of stats) md.push(`| ${s.service} | ${s.stream} | ${s.playlist} | ${s.playable} | ${s.placeholder} | ${s.regional} | ${s.multiAudio} | ${s.titleLang} | ${secs(s.askMs)} | ${secs(s.askHitMs)} | ${secs(s.probeMs)} | ${s.error} | ${s.hosts} |`);
md.push('', `Order by hit rate: ${learned.join(', ')}`, '');
const report = md.join('\n');

mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'profile.json'), JSON.stringify({ services, rows }, null, 1));
writeFileSync(join(OUT, 'profile.md'), report);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
console.log(`\n${report}`);
process.exit(0);
