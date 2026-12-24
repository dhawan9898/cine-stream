// The race on its own: a provider past its time is cancelled, and which failures are reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExtractParams, ExtractedStream, StreamExtractor } from '../core/types.ts';
import { RACE_LIMITS, Race, isExpectedProviderError } from './race.ts';
import { HttpError } from '../core/http.ts';
import { RateLimitedError } from '../core/hostLimiter.ts';

const deps = {
  check: async () => true,
  sniff: async () => null,
  recordResult: () => undefined,
  expectedMs: () => 1000,
  hedgeDelayMs: () => 1000
};

test('a provider past its time gets its signal cancelled, not only ignored', async () => {
  let seen: AbortSignal | undefined;
  const slow: StreamExtractor = {
    id: 'slow', name: 'slow', mainUrl: 'https://slow',
    extract(p: ExtractParams) {
      seen = p.signal;
      return new Promise<ExtractedStream | null>(() => undefined); // never answers
    }
  };
  const plan = { head: [slow], rest: [], headStartMs: 0, blockedEmbeds: new Set<string>() };
  const t0 = Date.now();
  const found = await new Race(plan, { id: 1, type: 'movie', allowSniff: false }, deps, { ...RACE_LIMITS, providerTimeoutMs: 50 }).run();
  assert.deepEqual(found, []);
  assert.ok(Date.now() - t0 < 1000, 'the race ends once the only provider timed out');
  assert.equal(seen?.aborted, true, 'the provider was told to stop');
});

test('rate limits, firewall refusals and cancellations are expected; a changed site is not', () => {
  assert.equal(isExpectedProviderError(new RateLimitedError('a.example', 'closed')), true);
  assert.equal(isExpectedProviderError(new HttpError(429)), true);
  assert.equal(isExpectedProviderError(new HttpError(403, true, true)), true);
  assert.equal(isExpectedProviderError(Object.assign(new Error('x'), { name: 'AbortError' })), true);
  assert.equal(isExpectedProviderError(new HttpError(404)), false);
  assert.equal(isExpectedProviderError(new SyntaxError('Unexpected token <')), false);
});

test('RateLimitedError does not record failure and releases claimed probe slot', async () => {
  const results: Array<[string, boolean]> = [];
  const released: string[] = [];
  const limited: StreamExtractor = {
    id: 'rl', name: 'rl', mainUrl: 'https://rl',
    extract: async () => { throw new RateLimitedError('rl', 'closed'); }
  };
  const plan = { mode: 'all' as const, head: [limited], rest: [], headStartMs: 0, blockedEmbeds: new Set<string>() };
  await new Race(plan, { id: 1, type: 'movie', allowSniff: false }, {
    ...deps,
    recordResult: (id, ok) => results.push([id, ok]),
    acquireProbe: () => true,
    releaseProbe: id => released.push(id)
  }).run();
  assert.deepEqual(results, []);
  assert.deepEqual(released, ['rl']);
});

test('multi-embed provider records outcome once with actual sniff ms (success if any succeeds; fail only if all fail)', async () => {
  const okResults: Array<[string, boolean, number | undefined]> = [];
  const multiOk: StreamExtractor = {
    id: 'multi', name: 'multi', mainUrl: 'https://multi',
    extract: async () => null,
    extractAll: async () => [
      { url: 'https://multi/e1', format: 'hls', isFallbackEmbed: true },
      { url: 'https://multi/e2', format: 'hls', isFallbackEmbed: true }
    ]
  };
  const plan = { mode: 'all' as const, head: [multiOk], rest: [], headStartMs: 0, blockedEmbeds: new Set<string>() };
  await new Race(plan, { id: 2, type: 'movie', allowSniff: true }, {
    ...deps,
    sniff: async e => {
      await new Promise(r => setTimeout(r, e.url.endsWith('e1') ? 10 : 40));
      return e.url.endsWith('e2') ? { url: 'https://cdn/ok.m3u8', format: 'hls', height: 1080 } : null;
    },
    recordResult: (id, ok, ms) => okResults.push([id, ok, ms])
  }).run();
  assert.equal(okResults.length, 1);
  assert.equal(okResults[0][0], 'multi');
  assert.equal(okResults[0][1], true);
  assert.ok((okResults[0][2] ?? 0) >= 25 && (okResults[0][2] ?? 9999) < 500, `expected sniff ms, got ${okResults[0][2]}`);

  const failResults: Array<[string, boolean]> = [];
  await new Race(plan, { id: 3, type: 'movie', allowSniff: true }, {
    ...deps,
    sniff: async () => null,
    recordResult: (id, ok) => failResults.push([id, ok])
  }).run();
  assert.deepEqual(failResults, [['multi', false]]);
});

test('queueKnownEmbed honors blockedEmbeds and preferredServerId goes to the front of SniffQueue', async () => {
  const sniffOrder: string[] = [];
  const blocked: StreamExtractor = {
    id: 'blocked', name: 'blocked', mainUrl: 'https://blocked',
    extract: async () => null,
    embedUrl: () => 'https://shared.test/blocked'
  };
  const other: StreamExtractor = {
    id: 'other', name: 'other', mainUrl: 'https://other',
    extract: async () => null,
    embedUrl: () => 'https://other.test/embed'
  };
  const preferred: StreamExtractor = {
    id: 'pref', name: 'pref', mainUrl: 'https://pref',
    extract: async () => null,
    embedUrl: () => 'https://pref.test/embed'
  };
  const plan = { mode: 'preferred' as const, head: [blocked, other, preferred], rest: [], headStartMs: 0, blockedEmbeds: new Set(['https://shared.test/blocked']) };
  await new Race(
    plan,
    { id: 4, type: 'movie', allowSniff: true, preferredServerId: 'pref' },
    {
      ...deps,
      expectedMs: id => (id === 'other' ? 100 : 9000),
      sniff: async e => { sniffOrder.push(e.serverId ?? ''); return null; }
    },
    { ...RACE_LIMITS, sniffConcurrency: 1, unhedgedSniffs: 1 }
  ).run();
  assert.deepEqual(sniffOrder, ['pref', 'other']);
});

test('a 1080p stream arriving after a 480p stream shortens the grace timer to earlyExitGraceMs', async () => {
  const low: StreamExtractor = {
    id: 'low', name: 'low', mainUrl: 'https://low',
    extract: async () => ({ url: 'https://low/480.m3u8', format: 'hls', height: 480 })
  };
  const hd: StreamExtractor = {
    id: 'hd', name: 'hd', mainUrl: 'https://hd',
    extract: async () => {
      await new Promise(r => setTimeout(r, 40));
      return { url: 'https://hd/1080.m3u8', format: 'hls', height: 1080 };
    }
  };
  const slow: StreamExtractor = {
    id: 'slow', name: 'slow', mainUrl: 'https://slow',
    extract: () => new Promise<ExtractedStream | null>(() => undefined)
  };
  const plan = { mode: 'all' as const, head: [low, hd, slow], rest: [], headStartMs: 0, blockedEmbeds: new Set<string>() };
  const t0 = Date.now();
  const out = await new Race(
    plan,
    { id: 5, type: 'movie', allowSniff: false },
    deps,
    { ...RACE_LIMITS, qualityWaitMs: 2000, earlyExitGraceMs: 60, deadlineMs: 5000 }
  ).run();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 600, `expected shortened grace exit, took ${elapsed}ms`);
  assert.ok(out.some(s => s.serverId === 'hd'));
});

test('aborted providers after race ends do not record extract none timings', async () => {
  const { clearTimings, getTimings } = await import('../service/timings.ts');
  clearTimings();
  let releaseHang!: () => void;
  const fast: StreamExtractor = {
    id: 'fast-t', name: 'fast-t', mainUrl: 'https://fast-t',
    extract: async () => ({ url: 'https://fast-t/1080.m3u8', format: 'hls', height: 1080 })
  };
  const hang: StreamExtractor = {
    id: 'hang-t', name: 'hang-t', mainUrl: 'https://hang-t',
    extract: () => new Promise<ExtractedStream | null>(r => { releaseHang = () => r(null); })
  };
  const plan = { mode: 'all' as const, head: [fast, hang], rest: [], headStartMs: 0, blockedEmbeds: new Set<string>() };
  await new Race(plan, { id: 6, type: 'movie', allowSniff: false }, deps, { ...RACE_LIMITS, earlyExitGraceMs: 30 }).run();
  releaseHang();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(getTimings().some(e => e.serverId === 'hang-t' && e.phase === 'extract' && e.outcome === 'none'), false);
});


test('a partial catalog is not failed by an empty answer, only by an error or a time-out', async () => {
  const run = async (extract: StreamExtractor['extract']) => {
    const results: boolean[] = [];
    const own: StreamExtractor = {
      id: 'own', name: 'own', mainUrl: '', extract,
      manifest: { idKind: 'tmdb', costHint: 'instant', trust: 'self-hosted', partialCatalog: true }
    };
    const plan = { head: [own], rest: [], headStartMs: 0, blockedEmbeds: new Set<string>() };
    await new Race(plan, { id: 1, type: 'movie', allowSniff: false }, { ...deps, recordResult: (_id, ok) => results.push(ok) }, { ...RACE_LIMITS, providerTimeoutMs: 30 }).run();
    return results;
  };
  assert.deepEqual(await run(async () => null), []);
  assert.deepEqual(await run(async () => { throw new HttpError(401); }), [false]);
  assert.deepEqual(await run(() => new Promise(() => undefined)), [false]);
});
