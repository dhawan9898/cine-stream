// Behaviour of the provider race: early exit, health cooldown, remembered provider.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import type { StreamExtractor, ExtractedStream } from '../core/types.ts';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => { mem.set(k, v); },
  removeItem: (k: string) => { mem.delete(k); }
};

const { ExtractorRegistry } = await import('./registry.ts');

const direct = (url: string): ExtractedStream => ({ url, format: 'hls' });
const fake = (id: string, run: () => Promise<ExtractedStream | null>): StreamExtractor & { calls: number } => {
  const e = { id, name: id, mainUrl: `https://${id}`, calls: 0, extract() { e.calls++; return run(); } };
  return e;
};
const delay = <T,>(ms: number, v: T) => new Promise<T>(r => setTimeout(() => r(v), ms));
const params = { id: 1, type: 'movie' as const, allowSniff: false };

beforeEach(() => mem.clear());

test('returns as soon as a direct stream lands, without waiting for slow providers', async () => {
  const reg = new ExtractorRegistry(false);
  const fast = fake('fast', () => delay(10, direct('https://fast/a.m3u8')));
  const slow = fake('slow', () => delay(3000, direct('https://slow/a.m3u8')));
  reg.register(slow); reg.register(fast);
  const t0 = Date.now();
  const out = await reg.resolveAllStreams(params);
  assert.ok(Date.now() - t0 < 1500, 'early exit should not wait for the slow provider');
  assert.equal(out[0].serverId, 'fast');
});

test('a provider that fails 3 times in a row is put on cooldown', async () => {
  const reg = new ExtractorRegistry(false);
  const bad = fake('bad', async () => null);
  const good = fake('good', async () => direct('https://good/a.m3u8'));
  reg.register(bad); reg.register(good);
  for (let i = 0; i < 3; i++) await reg.resolveAllStreams({ ...params, id: i + 10, fresh: true });
  assert.equal(bad.calls, 3);
  await reg.resolveAllStreams({ ...params, id: 99, fresh: true });
  assert.equal(bad.calls, 3, 'cooling-down provider is skipped');
});


// ---- embed pages are sniffed as soon as their provider answers -------------

const embed = (id: string): ExtractedStream => ({ url: `https://${id}/embed/1`, format: 'hls', isFallbackEmbed: true, serverId: id });
const sniffParams = { id: 1, type: 'movie' as const, allowSniff: true };

test('an embed is sniffed at once, without waiting for the slowest provider', async () => {
  const reg = new ExtractorRegistry(false);
  reg.register(fake('quick', async () => embed('quick')));
  reg.register(fake('stuck', () => delay(5000, null)));
  reg.setSniffer(async e => (e.serverId === 'quick' ? direct('https://cdn/quick.m3u8') : null));
  const t0 = Date.now();
  const out = await reg.resolveAllStreams(sniffParams);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0}ms`);
  assert.equal(out.length, 1);
  assert.equal(out[0].url, 'https://cdn/quick.m3u8');
  assert.equal(out[0].serverId, 'quick');
});

test('two embeds are sniffed in parallel: a slow one does not hold up a fast one', async () => {
  const reg = new ExtractorRegistry(false);
  reg.register(fake('slowpage', async () => embed('slowpage')));
  reg.register(fake('fastpage', async () => embed('fastpage')));
  reg.setSniffer(async e => (e.serverId === 'slowpage' ? delay(3000, direct('https://cdn/slow.m3u8')) : delay(50, direct('https://cdn/fast.m3u8'))));
  const t0 = Date.now();
  const out = await reg.resolveAllStreams(sniffParams);
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0}ms`);
  assert.equal(out[0].serverId, 'fastpage');
});

test('health follows the sniff result, not the embed page', async () => {
  const reg = new ExtractorRegistry(false);
  const dead = fake('dead', async () => embed('dead'));
  const live = fake('live', async () => embed('live'));
  reg.register(dead); reg.register(live);
  reg.setSniffer(async e => (e.serverId === 'live' ? direct('https://cdn/live.m3u8') : null));
  for (let i = 0; i < 3; i++) await reg.resolveAllStreams({ ...sniffParams, id: 20 + i, fresh: true });
  assert.equal(dead.calls, 3);
  await reg.resolveAllStreams({ ...sniffParams, id: 30, fresh: true });
  assert.equal(dead.calls, 3, 'a provider whose embeds never sniff is benched');
  assert.equal(live.calls, 4, 'a provider whose embeds sniff fine is not');
});

test('servers that just failed are skipped, unless that leaves none', async () => {
  const reg = new ExtractorRegistry(false);
  const a = fake('a', async () => direct('https://a/x.m3u8'));
  const b = fake('b', async () => direct('https://b/x.m3u8'));
  reg.register(a); reg.register(b);
  const out = await reg.resolveAllStreams({ ...params, fresh: true, exclude: ['a'] });
  assert.equal(a.calls, 0);
  assert.equal(out[0].serverId, 'b');
  const all = await reg.resolveAllStreams({ ...params, fresh: true, exclude: ['a', 'b'] });
  assert.equal(all.length > 0, true, 'excluding every provider falls back to using them all');
});

test('a failed server does not come back through another provider handing out its player page', async () => {
  const reg = new ExtractorRegistry(false);
  const page = 'https://shared/embed/1';
  const owner = { ...fake('owner', async () => null), embedUrl: () => page };
  // A second provider falls back to the first one's page.
  reg.register(owner);
  reg.register(fake('borrower', async () => ({ url: page, format: 'hls', isFallbackEmbed: true })));
  const sniffed: string[] = [];
  const seen: string[] = [];
  reg.setSniffer(async e => { sniffed.push(e.url); return direct('https://cdn/shared.m3u8'); });
  const out = await reg.resolveAllStreams({ ...sniffParams, fresh: true, exclude: ['owner'], onEmbed: e => seen.push(e.url) });
  assert.deepEqual(out, [], 'the excluded server\'s stream is not offered again');
  assert.deepEqual(sniffed, []);
  assert.deepEqual(seen, [], 'nor saved for a later revive');
});


// ---- faster start: early sniffs and a head start instead of an exclusive turn ------------------

test('an embed the provider can name is sniffed at once, not after its static attempt gives up', async () => {
  const reg = new ExtractorRegistry(false);
  const slowStatic = Object.assign(fake('named', () => delay(4000, embed('named'))), {
    embedUrl: () => 'https://named/embed/1'
  });
  reg.register(slowStatic);
  reg.setSniffer(async e => delay(100, direct(`https://cdn/${e.serverId}.m3u8`)));
  const t0 = Date.now();
  const out = await reg.resolveAllStreams(sniffParams);
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0}ms`);
  assert.equal(out[0].url, 'https://cdn/named.m3u8');
});



test('the best two embeds are sniffed side by side from the start', async () => {
  const reg = new ExtractorRegistry(false);
  const started: number[] = [];
  const t0 = Date.now();
  reg.register(Object.assign(fake('x', () => delay(3000, null)), { embedUrl: () => 'https://x/e' }));
  reg.register(Object.assign(fake('y', () => delay(3000, null)), { embedUrl: () => 'https://y/e' }));
  reg.setSniffer(async e => { started.push(Date.now() - t0); return e.serverId === 'y' ? delay(300, direct('https://cdn/y.m3u8')) : delay(2000, null); });
  const out = await reg.resolveAllStreams({ ...sniffParams, id: 40, fresh: true });
  assert.equal(out[0].serverId, 'y');
  assert.equal(started.length, 2);
  assert.ok(started.every(t => t < 100), `both sniffs started immediately: ${started}`);
});

test('an external abort ends the race at once and aborts every running extractor', async () => {
  const reg = new ExtractorRegistry(false);
  let seen: AbortSignal | undefined;
  const hanging: StreamExtractor = {
    id: 'hang', name: 'hang', mainUrl: 'https://hang',
    extract(p: { signal?: AbortSignal }) { seen = p.signal; return delay(5000, direct('https://hang/a.m3u8')); }
  } as StreamExtractor;
  reg.register(hanging);
  const ctl = new AbortController();
  const t0 = Date.now();
  const pending = reg.resolveAllStreams({ ...params, signal: ctl.signal });
  setTimeout(() => ctl.abort(), 50);
  const out = await pending;
  assert.ok(Date.now() - t0 < 1000, 'abort should not wait for the provider deadline');
  assert.deepEqual(out, []);
  assert.equal(seen?.aborted, true, 'the extractor is told to stop');
});

test('an already aborted signal starts nothing', async () => {
  const reg = new ExtractorRegistry(false);
  const e = fake('x', async () => direct('https://x/a.m3u8'));
  reg.register(e);
  const ctl = new AbortController();
  ctl.abort();
  assert.deepEqual(await reg.resolveAllStreams({ ...params, signal: ctl.signal }), []);
  assert.equal(e.calls, 0);
});

// Strong for Telugu like Movierulz: slower, but has the other language releases.
const regional = (run: () => Promise<ExtractedStream | null>) => Object.assign(fake('regional', run), {
  manifest: { idKind: 'search' as const, costHint: 'multi-hop' as const, priorMs: 5000, strongFor: { languages: ['te', 'hi'] } }
});
const withAudios = (url: string): ExtractedStream => ({
  url, format: 'hls', audios: [{ label: 'Telugu', language: 'Telugu', url }, { label: 'Hindi', language: 'Hindi', url: url + '?hi' }]
});

test('a Telugu title plays the stream that has Telugu when it answers within the usual grace', async () => {
  const reg = new ExtractorRegistry(false);
  const fast = fake('fast', () => delay(10, direct('https://fast/a.m3u8')));
  const slow = regional(() => delay(400, withAudios('https://regional/te.m3u8')));
  reg.register(fast); reg.register(slow);
  const all = await reg.resolveAllStreams({ ...params, language: 'te' });
  const best = await reg.resolveBestStream({ ...params, language: 'te' }, all);
  assert.equal(best?.serverId, 'regional');
  assert.equal(best?.audios?.length, 2);
});

test('a regional provider that comes up empty does not delay the others', async () => {
  const reg = new ExtractorRegistry(false);
  reg.register(fake('fast', () => delay(10, direct('https://fast/a.m3u8'))));
  reg.register(regional(() => delay(300, null)));
  const t0 = Date.now();
  const out = await reg.resolveAllStreams({ ...params, language: 'te', id: 2 });
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0}ms`);
  assert.equal(out[0].serverId, 'fast');
});

test('a slow regional provider does not hold up an English title', async () => {
  const reg = new ExtractorRegistry(false);
  reg.register(fake('fast', () => delay(10, direct('https://fast/a.m3u8'))));
  reg.register(regional(() => delay(3000, withAudios('https://regional/x.m3u8'))));
  const t0 = Date.now();
  const out = await reg.resolveAllStreams({ ...params, language: 'en', id: 3 });
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0}ms`);
  assert.equal(out[0].serverId, 'fast');
});

test('preferredServerId comparator is symmetric when multiple streams match preferredServerId', async () => {
  const reg = new ExtractorRegistry(false);
  const multi: StreamExtractor = {
    id: 'pref', name: 'pref', mainUrl: 'https://pref',
    extract: async () => null,
    extractAll: async () => [
      { url: 'https://pref/480.m3u8', format: 'hls', height: 480 },
      { url: 'https://pref/1080.m3u8', format: 'hls', height: 1080 }
    ]
  };
  const other = fake('other', async () => ({ url: 'https://other/1080.m3u8', format: 'hls', height: 1080 }));
  reg.register(multi);
  reg.register(other);
  const out = await reg.resolveAllStreams({ ...params, preferredServerId: 'pref', fresh: true });
  assert.deepEqual(out.map(s => `${s.serverId}:${s.height}`), ['pref:1080', 'pref:480', 'other:1080']);
});

test('runtimeLookup is not awaited when the stream has no duration', async () => {
  const reg = new ExtractorRegistry(false);
  reg.register(fake('mp4src', async () => ({ url: 'https://mp4src/v.mp4', format: 'mp4', height: 1080 })));
  reg.setStreamInspector(async () => ({ height: 1080 }));
  reg.setRuntimeLookup(() => new Promise(() => undefined)); // never responds
  const t0 = Date.now();
  const out = await reg.resolveAllStreams({ ...params, id: 777, fresh: true });
  assert.equal(out.length, 1);
  assert.ok(Date.now() - t0 < 1000, `should not wait for 2s runtime timeout, took ${Date.now() - t0}ms`);
});

test('sniffEmbed passes ms timeout to the sniffer wrapper', async () => {
  const reg = new ExtractorRegistry(false);
  let seenMs: number | undefined;
  reg.setSniffer(async (_e, _s, _bg, ms) => { seenMs = ms; return null; });
  await reg.sniffEmbed(embed('x'), 1234);
  assert.equal(seenMs, 1234);
});

test('an aborted lookup before launch does not consume a half-open probe slot', async () => {
  const reg = new ExtractorRegistry(false);
  const e = fake('flaky', async () => null);
  reg.register(e);
  const stats = (reg as unknown as { stats: { record(id: string, ok: boolean): void; canAdmit(id: string): boolean; state(id: string): string } }).stats;
  for (let i = 0; i < 3; i++) stats.record('flaky', false);
  // Move nextProbeAt into the past so breaker is half-open.
  ((stats as unknown as { stats: Record<string, { nextProbeAt: number }> }).stats.flaky).nextProbeAt = Date.now() - 1;
  assert.equal(stats.state('flaky'), 'half-open');
  const ctl = new AbortController();
  ctl.abort();
  await reg.resolveAllStreams({ ...params, signal: ctl.signal });
  assert.equal(stats.canAdmit('flaky'), true, 'probe slot was not consumed when nothing launched');
});


