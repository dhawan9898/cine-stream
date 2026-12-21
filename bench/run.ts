// run.ts - Provider benchmark: every provider against every title in titles/*.json, live.
//
//   TMDB_API_KEY=... npx tsx bench/run.ts [--set regional|world|all] [--providers a,b] [--limit N]
//                                         [--concurrency 4] [--timeout 20000] [--sniff] [--sniff-sample 40] [--out dir]
//
// Each provider is asked for each title on its own (no race, no fallback), so the numbers say what a
// provider can do by itself: how often it has the title, how fast, and what its streams carry
// (format, qualities, audio languages, subtitles). Direct streams are loaded once to check they play.
// Writes results.json (one row per lookup) and report.md; in GitHub Actions the report is also the
// job summary. Runs from .github/workflows/provider-benchmark.yml.
import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { publicSources } from '../src/providers/sources/catalog.ts';
import type { ExtractedStream, StreamExtractor } from '../src/providers/core/types.ts';
import { HttpError, http } from '../src/providers/core/http.ts';
import { BaseExtractor } from '../src/providers/sources/base.ts';
import { restingSeconds, setTraceSink } from '../src/providers/core/trace.ts';
import { inspectStream } from '../src/providers/core/streamCheck.ts';
import { classify, failureOutcome, hostOf, streamInfo } from './classify.ts';
import { buildReport } from './report.ts';
import { Sniffer } from './sniff.ts';
import { TmdbResolver } from './tmdb.ts';
import type { BenchRow, ResolvedTitle, TitleSet, TitleSpec } from './types.ts';

const here = dirname(fileURLToPath(import.meta.url));

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : 'true';
}

const SET = (arg('set', 'all') as TitleSet | 'all');
const ONLY = arg('providers')?.split(',').map(s => s.trim()).filter(Boolean);
const LIMIT = Number(arg('limit', '0')) || 0;
const CONCURRENCY = Number(arg('concurrency', '4')) || 4;
const TIMEOUT_MS = Number(arg('timeout', '20000')) || 20000;
const SNIFF = arg('sniff') === 'true';
// Headless sniffs take up to 15 s each: only this many embed pages per provider and list are opened.
const SNIFF_SAMPLE = Number(arg('sniff-sample', '40')) || 40;
const OUT = resolve(arg('out', join(here, 'results'))!);
const PROBE_MS = 8000;

const apiKey = process.env.TMDB_API_KEY || process.env.VITE_TMDB_API_KEY || '';
if (!apiKey) {
  console.error('Set TMDB_API_KEY (or VITE_TMDB_API_KEY): the lists name titles, TMDB gives their ids.');
  process.exit(2);
}

/** Every Nth entry, so a --limit run still spreads over languages and kinds. */
function spread<T>(list: T[], n: number): T[] {
  if (!n || n >= list.length) return list;
  const step = list.length / n;
  return Array.from({ length: n }, (_, i) => list[Math.floor(i * step)]);
}

async function loadTitles(): Promise<{ titles: ResolvedTitle[]; unresolved: string[] }> {
  const sets: TitleSet[] = SET === 'all' ? ['regional', 'world'] : [SET];
  const tmdb = new TmdbResolver(apiKey, join(here, '.cache', 'tmdb-ids.json'));
  const titles: ResolvedTitle[] = [];
  const unresolved: string[] = [];
  for (const set of sets) {
    const specs = spread(JSON.parse(readFileSync(join(here, 'titles', `${set}.json`), 'utf8')) as TitleSpec[], LIMIT);
    await pool(specs, 8, async spec => {
      try {
        const t = await tmdb.resolve(spec, set);
        if (t) titles.push(t); else unresolved.push(`${spec.title} (${spec.year})`);
      } catch (e) {
        unresolved.push(`${spec.title} (${spec.year}): ${e instanceof Error ? e.message : e}`);
      }
    });
  }
  tmdb.save();
  return { titles, unresolved };
}

async function pool<T>(items: T[], size: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

/** Does the stream load with the provider's headers? (HLS/DASH: the manifest; MP4: the first bytes.) */
async function playable(s: ExtractedStream): Promise<boolean> {
  try {
    if (s.format === 'mp4') {
      const bytes = await http.bytes(s.url, { headers: { ...s.headers, Range: 'bytes=0-1023' }, timeoutMs: PROBE_MS });
      return bytes.length > 0;
    }
    const body = await http.text(s.url, { headers: { ...s.headers, Accept: '*/*' }, timeoutMs: PROBE_MS });
    return s.format === 'dash' ? body.includes('<MPD') : body.trimStart().startsWith('#EXTM3U');
  } catch {
    return false;
  }
}

// Most providers swallow their request errors and answer null, which would read as "does not have
// the title". Every request a provider makes during a lookup is watched, so a null answer after
// failed requests is reported as the firewall refusal or error it really was.
interface Seen { edge: number; other: number; last?: string; note?: string }
const watch = new AsyncLocalStorage<Seen>();
// A provider's own reason for answering nothing (see src/providers/core/trace.ts).
setTraceSink((_provider, note) => { const seen = watch.getStore(); if (seen) seen.note = note.slice(0, 120); });
for (const name of ['httpGet', 'httpGetBytes', 'httpPostJson'] as const) {
  const proto = BaseExtractor.prototype as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const original = proto[name];
  proto[name] = async function (this: unknown, ...args: unknown[]) {
    try { return await original.apply(this, args); } catch (e) {
      const seen = watch.getStore();
      if (seen && !(e instanceof Error && e.name === 'AbortError')) {
        if (e instanceof HttpError && e.edgeBlocked) seen.edge++; else seen.other++;
        seen.last = `${hostOf(String(args[0]))}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200);
      }
      throw e;
    }
  };
}

const sniffed = new Map<string, number>();

async function lookup(e: StreamExtractor, t: ResolvedTitle, sniffer?: Sniffer): Promise<BenchRow> {
  const base = { provider: e.id, set: t.set, title: t.title, year: t.year, type: t.type, language: t.language, tmdbId: t.tmdbId };
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, TIMEOUT_MS);
  const t0 = Date.now();
  const params = {
    id: t.tmdbId, type: t.type, title: t.title, originalTitle: t.originalTitle, year: t.year, language: t.language,
    ...(t.type === 'tv' ? { season: t.season ?? 1, episode: t.episode ?? 1 } : {}),
    signal: ac.signal
  };
  let streams: ExtractedStream[];
  const seen: Seen = { edge: 0, other: 0 };
  try {
    const answer = await watch.run(seen, () => e.extractAll ? e.extractAll(params) : e.extract(params));
    streams = Array.isArray(answer) ? answer : answer ? [answer] : [];
  } catch (err) {
    return { ...base, ms: Date.now() - t0, streams: 0, ...failureOutcome(err, timedOut) };
  } finally {
    clearTimeout(timer);
  }
  const ms = Date.now() - t0;
  // Some providers swallow the abort and answer null.
  if (timedOut && !streams.length) return { ...base, ms, streams: 0, outcome: 'timeout', error: 'timed out' };

  const { outcome, best, directs, embed } = classify(streams);
  const row: BenchRow = { ...base, outcome, ms, streams: directs.length };
  if (outcome === 'none' && (seen.edge || seen.other)) {
    row.outcome = seen.other ? 'error' : 'blocked';
    row.error = seen.last;
  } else if (outcome === 'none' && seen.note) {
    row.error = `nothing: ${seen.note}`;
  } else if (outcome === 'embed' && seen.last) {
    // The page could not be read by plain requests either: noted, the embed still counts.
    row.error = seen.last;
  }
  if (best) {
    row.stream = streamInfo(best);
    const [ok, facts] = await Promise.all([playable(best), inspectStream(best, AbortSignal.timeout(PROBE_MS)).catch(() => ({}))]);
    row.stream.playable = ok;
    const f = facts as { height?: number; minutes?: number; languages?: string[] };
    if (f.height) row.stream.height = f.height;
    if (f.minutes) row.stream.minutes = Math.round(f.minutes);
    if (f.languages?.length) row.stream.languages = f.languages;
  } else if (embed) {
    row.embedHost = hostOf(embed.url);
    const key = `${e.id}|${t.set}`;
    const taken = sniffed.get(key) ?? 0;
    if (sniffer && taken < SNIFF_SAMPLE) {
      sniffed.set(key, taken + 1);
      row.sniff = await sniffer.sniff(embed.url, embed.headers);
    }
  }
  return row;
}

// A provider whose host is resting after a 429 answers nothing at once, for every title, until the
// rest ends: without waiting, one 429 turned the rest of the run into "not found". Short rests are
// waited out and the title asked again; a long one counts as blocked (rate limited), not as a miss.
const MAX_REST_WAIT_S = 90;
async function lookupThroughRests(e: StreamExtractor, t: ResolvedTitle, sniffer?: Sniffer): Promise<BenchRow> {
  let row = await lookup(e, t, sniffer);
  for (let tries = 0; tries < 3; tries++) {
    const secs = row.outcome === 'none' && row.error ? restingSeconds(row.error) : null;
    if (secs === null) return row;
    if (secs > MAX_REST_WAIT_S) break;
    await new Promise(r => setTimeout(r, (secs + 1) * 1000));
    row = await lookup(e, t, sniffer);
  }
  if (row.outcome === 'none' && row.error && restingSeconds(row.error) !== null) row = { ...row, outcome: 'blocked', error: `rate limited (${row.error.replace(/^nothing: /, '')})` };
  return row;
}

const startedAt = new Date().toISOString();
const t0 = Date.now();
const { titles, unresolved } = await loadTitles();
const sources = publicSources().filter(s => !ONLY || ONLY.includes(s.id));
console.log(`${titles.length} titles (${unresolved.length} not found on TMDB) × ${sources.length} providers: ${sources.map(s => s.id).join(', ')}`);

mkdirSync(OUT, { recursive: true });
// One line per lookup as it finishes, so a run that is stopped still leaves its data.
const live = join(OUT, 'results.jsonl');
writeFileSync(live, '');
let finished = false;
function finish() {
  if (finished) return;
  finished = true;
  writeFileSync(join(OUT, 'results.json'), JSON.stringify({ startedAt, titles: titles.length, unresolved, rows }, null, 1));
  const report = buildReport(rows, { startedAt, durationMs: Date.now() - t0, titles: titles.length, unresolved, sniff: SNIFF });
  writeFileSync(join(OUT, 'report.md'), report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  console.log(`\n${report}\nWrote ${join(OUT, 'results.json')} and report.md`);
}
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => { console.log(`\n${sig}: writing a partial report`); finish(); process.exit(1); });

const sniffer = SNIFF ? new Sniffer(6, 15_000) : undefined;
await sniffer?.start();
const rows: BenchRow[] = [];
await Promise.all(sources.map(async source => {
  const extractor = source.create();
  let done = 0;
  // A provider whose API throttles bursts is asked no faster than it allows (the app asks one at a time).
  const concurrency = Math.min(CONCURRENCY, extractor.manifest?.maxConcurrent ?? CONCURRENCY);
  await pool(titles, concurrency, async t => {
    const row = await lookupThroughRests(extractor, t, sniffer);
    rows.push(row);
    appendFileSync(live, JSON.stringify(row) + '\n');
    if (++done % 25 === 0 || done === titles.length) {
      const mine = rows.filter(r => r.provider === source.id);
      console.log(`${source.id.padEnd(12)} ${done}/${titles.length}  direct ${mine.filter(r => r.outcome === 'direct').length}  embed ${mine.filter(r => r.outcome === 'embed').length}`);
    }
  });
}));
await sniffer?.stop();

finish();
// Background timers in provider code (rate limiters, caches) must not hold the run open.
process.exit(0);
