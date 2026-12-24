import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => { mem.set(k, v); },
  removeItem: (k: string) => { mem.delete(k); }
};
const { recordTiming, clearTimings, summarize, formatTimingReport, statsOf } = await import('./timings.ts');

beforeEach(() => clearTimings());

test('statsOf gives median, p90 and max', () => {
  const s = statsOf([100, 200, 300, 400, 1000]);
  assert.deepEqual([s.count, s.median, s.max], [5, 300, 1000]);
  assert.equal(s.p90, 400);
});

test('summary splits time to embed from time to stream, per provider', () => {
  recordTiming({ phase: 'extract', ms: 800, serverId: 'vega', outcome: 'embed' });
  recordTiming({ phase: 'extract', ms: 1200, serverId: 'vega', outcome: 'embed' });
  recordTiming({ phase: 'sniff', ms: 3000, serverId: 'vega', outcome: 'sniffed' });
  recordTiming({ phase: 'sniff', ms: 9000, serverId: 'vega', outcome: 'failed' });
  recordTiming({ phase: 'extract', ms: 400, serverId: 'flixeo', outcome: 'direct' });
  recordTiming({ phase: 'lookup', ms: 5200, outcome: 'ok', serverId: 'vega', title: 'Heat' });
  recordTiming({ phase: 'lookup', ms: 0, outcome: 'cache', title: 'Heat' });
  recordTiming({ phase: 'lookup', ms: 700, outcome: 'ok', background: true });
  const s = summarize();
  const vega = s.servers.find(x => x.serverId === 'vega')!;
  assert.equal(vega.extract.median, 800);
  assert.equal(vega.outcomes.embed, 2);
  assert.equal(vega.sniffed, 1);
  assert.equal(vega.sniffFailed, 1);
  assert.equal(s.lookups.stats.median, 5200);
  assert.equal(s.lookups.cache, 1);
  assert.equal(s.background.ok, 1);
  assert.match(formatTimingReport(s), /vega: median 0\.80s.*embed:2/);
});

test('summary splits a sniff into WebView ready, page load and stream request', () => {
  recordTiming({ phase: 'webview', ms: 420, serverId: 'vega', outcome: 'cold' });
  recordTiming({ phase: 'webview', ms: 5, serverId: 'vega', outcome: 'pooled' });
  recordTiming({ phase: 'page', ms: 900, serverId: 'vega', outcome: 'ok' });
  recordTiming({ phase: 'page', ms: 15000, serverId: 'vega', outcome: 'none' }); // never finished: not counted as a load time
  recordTiming({ phase: 'stream', ms: 1800, serverId: 'vega', outcome: 'ok' });
  const v = summarize().servers.find(s => s.serverId === 'vega')!;
  assert.equal(v.pooled, 1);
  assert.equal(v.cold, 1);
  assert.equal(v.page.count, 1);
  assert.equal(v.page.median, 900);
  assert.equal(v.stream.median, 1800);
});

test('clearTimings cancels a pending save timer', () => {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const cleared: unknown[] = [];
  let savedCallback: (() => void) | undefined;
  const fakeHandle = { id: 1 } as unknown as ReturnType<typeof setTimeout>;
  globalThis.setTimeout = ((cb: () => void) => { savedCallback = cb; return fakeHandle; }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: unknown) => { cleared.push(id); }) as typeof clearTimeout;
  try {
    recordTiming({ phase: 'extract', ms: 100, serverId: 'a', outcome: 'direct' });
    assert.ok(savedCallback);
    clearTimings();
    assert.deepEqual(cleared, [fakeHandle]);
    assert.equal(mem.get('cinestream_stream_timings_v1'), undefined);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});

test('load filters out non-finite ms values', async () => {
  mem.set('cinestream_stream_timings_v1', JSON.stringify([
    { at: 1, phase: 'extract', ms: 250, outcome: 'direct' },
    { at: 2, phase: 'extract', ms: null, outcome: 'direct' },
    { at: 3, phase: 'extract', ms: 'bad', outcome: 'direct' },
    { at: 4, phase: 'extract', ms: true, outcome: 'direct' },
    { at: 5, phase: 'extract', outcome: 'direct' }
  ]));
  const freshMod = await import('./timings.ts?nonfinite=1') as typeof import('./timings.ts');
  assert.deepEqual(freshMod.getTimings().map(e => e.ms), [250]);
});
