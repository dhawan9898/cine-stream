// Offline checks for the provider benchmark: title lists, TMDB hit choice, outcome rules and the report.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HttpError } from '../src/providers/core/http.ts';
import { publicSources, SOURCES } from '../src/providers/sources/catalog.ts';
import { classify, failureOutcome, streamInfo } from './classify.ts';
import { buildReport, percentile, summarize, usable } from './report.ts';
import { pickHit } from './tmdb.ts';
import type { BenchRow, TitleSpec } from './types.ts';

const load = (set: string) => JSON.parse(readFileSync(new URL(`./titles/${set}.json`, import.meta.url), 'utf8')) as TitleSpec[];

test('title lists: hundreds of titles each, well formed, no duplicates, movies and series', () => {
  for (const set of ['regional', 'world']) {
    const list = load(set);
    assert.ok(list.length >= 200, `${set} has ${list.length} titles`);
    const keys = new Set<string>();
    for (const t of list) {
      assert.ok(t.title && Number.isInteger(t.year) && t.year > 1900, JSON.stringify(t));
      assert.ok(t.type === 'movie' || t.type === 'tv', JSON.stringify(t));
      assert.match(t.language, /^[a-z]{2}$/);
      const k = `${t.type}|${t.title}|${t.year}`;
      assert.ok(!keys.has(k), `duplicate ${k}`);
      keys.add(k);
    }
    assert.ok(list.some(t => t.type === 'tv') && list.some(t => t.type === 'movie'));
  }
  const regional = new Set(load('regional').map(t => t.language));
  for (const l of ['te', 'ta', 'hi', 'ml', 'kn']) assert.ok(regional.has(l), `regional list covers ${l}`);
  assert.ok(load('world').every(t => !['te', 'ta', 'ml', 'kn'].includes(t.language)));
});

test('the catalog lists every provider once; the benchmark skips self-hosted ones', () => {
  const ids = SOURCES.map(s => s.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const s of SOURCES) assert.equal(s.create().id, s.id);
  assert.ok(!publicSources().some(s => s.id === 'jellyfin'));
  assert.ok(!publicSources().some(s => s.id === 'publicdomain'));
  assert.equal(publicSources().length, SOURCES.length - 2);
});

test('TMDB hit: same original language and title beat a more popular namesake', () => {
  const spec: TitleSpec = { title: 'Drishyam', year: 2013, type: 'movie', language: 'ml' };
  const hit = pickHit(spec, [
    { id: 1, title: 'Drishyam', original_language: 'hi', release_date: '2015-07-31', popularity: 50 },
    { id: 2, title: 'Drishyam', original_language: 'ml', release_date: '2013-12-19', popularity: 10 }
  ]);
  assert.equal(hit?.id, 2);
  assert.equal(pickHit(spec, []), undefined);
});

test('outcomes: direct beats embed, embed beats none; firewall refusals and timeouts are told apart', () => {
  const direct = { url: 'https://cdn.example/a.m3u8', format: 'hls' as const };
  const embed = { url: 'https://site.example/embed/1', format: 'hls' as const, isFallbackEmbed: true };
  assert.equal(classify([embed, direct]).outcome, 'direct');
  assert.equal(classify([embed]).outcome, 'embed');
  assert.equal(classify([]).outcome, 'none');
  assert.equal(failureOutcome(new HttpError(403, true), false).outcome, 'blocked');
  assert.equal(failureOutcome(new HttpError(500), false).outcome, 'error');
  assert.equal(failureOutcome(new Error('aborted'), true).outcome, 'timeout');
  const info = streamInfo({ ...direct, headers: { Referer: 'https://x/' }, qualities: [{ quality: '1080p', url: 'a' }, { quality: '720p', url: 'b' }], subtitles: [{ url: 's', lang: 'en', label: 'English' }] });
  assert.deepEqual([info.host, info.qualities, info.needsHeaders, info.subtitles], ['cdn.example', 2, true, ['en']]);
});

const row = (p: Partial<BenchRow>): BenchRow => ({
  provider: 'a', set: 'world', title: 'T', year: 2000, type: 'movie', language: 'en', tmdbId: 1, outcome: 'none', ms: 1000, streams: 0, ...p
});

test('report: usable rate, speed and coverage per provider', () => {
  assert.equal(percentile([5, 1, 3], 50), 3);
  assert.equal(percentile([], 50), undefined);
  const stream = { format: 'hls' as const, host: 'cdn', playable: true, qualities: 3, audios: ['Hindi'], languages: ['Telugu'], subtitles: [], needsHeaders: false, height: 1080 };
  const rows = [
    row({ provider: 'fast', outcome: 'direct', ms: 500, streams: 1, stream }),
    row({ provider: 'fast', tmdbId: 2, set: 'regional', language: 'te', outcome: 'direct', ms: 900, streams: 1, stream: { ...stream, playable: false } }),
    row({ provider: 'slow', outcome: 'embed', ms: 300, sniff: { outcome: 'direct', ms: 4000 } }),
    row({ provider: 'slow', tmdbId: 2, set: 'regional', language: 'te', outcome: 'error', error: 'HTTP 500' })
  ];
  assert.equal(usable(rows[1]), false, 'a stream that does not load is not usable');
  assert.equal(usable(rows[2]), true, 'a sniffed embed is usable');
  const [fast, slow] = summarize(rows);
  assert.equal(fast.provider, 'fast');
  assert.deepEqual(fast.usableBySet, { regional: [0, 1], world: [1, 1] });
  assert.equal(fast.medianMs, 500);
  assert.equal(slow.medianMs, 4300, 'embed time includes the sniff');
  const md = buildReport(rows, { startedAt: 'now', durationMs: 1000, titles: 2, unresolved: ['Missing (1999)'], sniff: true });
  assert.match(md, /\| fast \| 50% \| 0% \| 100% \|/);
  assert.match(md, /Indian regional:\*\* 0% of 1 titles/);
  assert.match(md, /Missing \(1999\)/);
  assert.match(md, /slow:\*\* HTTP N \(1\)/);
});
