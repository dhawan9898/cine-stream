// sources.test.ts - Provider architecture v2: rate limits, id mapping, Jellyfin, alternates and the manifest-driven planner. No network.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => { mem.set(k, v); },
  removeItem: (k: string) => { mem.delete(k); }
};

const { HostRateLimiter, RateLimitedError, retryAfterMs } = await import('../core/hostLimiter.ts');
const { IdMapper, matchConfidence, normalizeTitle, titleSimilarity, searchMirrors } = await import('./idMapper.ts');
const { TtlStore } = await import('../core/ttlStore.ts');
const { JellyfinSource, streamsFor } = await import('./jellyfin.ts');
const { saveUserPreferences } = await import('../../services/historyService.ts');
const { setProviderConfig, DEFAULT_PROVIDER_CONFIG } = await import('../core/providerConfig.ts');
const { HttpError } = await import('../core/http.ts');
const { ExtractorRegistry } = await import('../engine/registry.ts');
const { pickAlternates } = await import('../service/resolver.ts');
import type { ExtractedStream, StreamExtractor } from '../core/types.ts';

beforeEach(() => {
  saveUserPreferences({ jellyfinUrl: '', jellyfinApiKey: '' });
  setProviderConfig(DEFAULT_PROVIDER_CONFIG);
});

// ---------------------------------------------------------------- host rate limiter

test('limiter: a 429 closes the host for everyone; other hosts are unaffected', async () => {
  const lim = new HostRateLimiter();
  await lim.acquire('https://api.a.test/x');
  lim.penalize('https://api.a.test/y', 30_000);
  await assert.rejects(lim.acquire('https://api.a.test/z'), (e: unknown) => e instanceof RateLimitedError && e.reason === 'closed');
  await lim.acquire('https://api.b.test/x');
});

test('limiter: background requests stop at half the budget, foreground ones wait for a token', async () => {
  // A frozen clock: no refill between the calls.
  const lim = new HostRateLimiter(() => 1_000);
  lim.configure('h.test', { rps: 20, burst: 4 });
  await lim.acquire('https://h.test/1', { background: true });
  await lim.acquire('https://h.test/2', { background: true });
  await assert.rejects(lim.acquire('https://h.test/3', { background: true }), (e: unknown) => e instanceof RateLimitedError && e.reason === 'busy');
  await lim.acquire('https://h.test/4');
  await lim.acquire('https://h.test/5');
  await assert.rejects(lim.acquire('https://h.test/6'), (e: unknown) => e instanceof RateLimitedError, 'empty, and no time passes: gives up instead of waiting forever');
  // A real clock: an empty bucket waits briefly for its next token.
  const live = new HostRateLimiter();
  live.configure('w.test', { rps: 20, burst: 1 });
  await live.acquire('https://w.test/1');
  const t0 = Date.now();
  await live.acquire('https://w.test/2'); // empty: waits ~50 ms for a token
  assert.ok(Date.now() - t0 >= 30);
});

test('Retry-After is read as seconds or as a date', () => {
  assert.equal(retryAfterMs('120'), 120_000);
  assert.equal(retryAfterMs(new Date(Date.now() + 10_000).toUTCString(), Date.now())! > 8_000, true);
  assert.equal(retryAfterMs(undefined), undefined);
});

// ---------------------------------------------------------------- id mapping

test('titles are compared without case, accents, punctuation or a leading article', () => {
  assert.equal(normalizeTitle('The Lord of the Rings: The Return of the King'), 'lord of the rings the return of the king');
  assert.equal(titleSimilarity('Amélie', 'Amelie'), 1);
  assert.equal(titleSimilarity('Fast & Furious', 'Fast and Furious'), 1);
  assert.ok(titleSimilarity('Dune', 'Dune: Part Two') < 0.8);
  assert.ok(titleSimilarity('John Wick', 'John Wick 2') < 0.8, 'sequel number mismatch penalized');
  assert.equal(matchConfidence({ siteId: 's2', title: 'John Wick 2', type: 'movie' }, { tmdbId: 1, type: 'movie', title: 'John Wick' }) < 0.8, true);
  assert.equal(titleSimilarity('X', 'X'), 1);
  assert.ok(titleSimilarity('X', 'XY') > 0 && titleSimilarity('X', 'XY') < 0.8);
  assert.equal(titleSimilarity('M', 'N'), 0);
});

test('a remake (year far off) or the wrong kind is never accepted', () => {
  const ref = { tmdbId: 1, type: 'movie' as const, title: 'Dune', year: 2021 };
  assert.ok(matchConfidence({ siteId: 'a', title: 'Dune', type: 'movie', year: 2021 }, ref) >= 0.99);
  assert.ok(matchConfidence({ siteId: 'b', title: 'Dune', type: 'movie', year: 1984 }, ref) <= 0.5);
  assert.equal(matchConfidence({ siteId: 'c', title: 'Dune', type: 'tv', year: 2021 }, ref), 0);
});

test('id mapper: searches once, then serves the cached match; a failed search is not remembered', async () => {
  const mapper = new IdMapper('t_map_1', new TtlStore('t_map_1'));
  const ref = { tmdbId: 10, type: 'movie' as const, title: 'Heat', year: 1995 };
  let searches = 0;
  const failing = async () => { searches++; throw new Error('offline'); };
  assert.equal(await mapper.map('s', ref, failing), null);
  assert.equal(mapper.cached('s', ref), undefined, 'a network failure caches nothing');
  const search = async () => { searches++; return [{ siteId: '7', title: 'Heat', type: 'movie' as const, year: 1995 }]; };
  const [a, b] = await Promise.all([mapper.map('s', ref, search), mapper.map('s', ref, search)]);
  assert.equal(a?.siteId, '7');
  assert.equal(b?.siteId, '7');
  assert.equal(searches, 2, 'two concurrent lookups share one search');
  assert.equal((await mapper.map('s', ref, search))?.siteId, '7');
  assert.equal(searches, 2, 'cached');
});

test('id mapper: one caller aborting does not poison another concurrent caller sharing the lookup', async () => {
  const mapper = new IdMapper('t_map_iso', new TtlStore('t_map_iso'));
  const ref = { tmdbId: 14, type: 'movie' as const, title: 'Inception', year: 2010 };
  const ctl1 = new AbortController();
  const ctl2 = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  const search = async () => {
    await gate;
    return [{ siteId: '42', title: 'Inception', type: 'movie' as const, year: 2010 }];
  };
  const p1 = mapper.map('s', ref, search, ctl1.signal);
  const p2 = mapper.map('s', ref, search, ctl2.signal);
  ctl1.abort();
  assert.equal(await p1, null);
  release();
  assert.equal((await p2)?.siteId, '42');
});

test('id mapper: no confident match is remembered as absent; the original title is tried too', async () => {
  const mapper = new IdMapper('t_map_2', new TtlStore('t_map_2'));
  const queries: string[] = [];
  const ref = { tmdbId: 11, type: 'movie' as const, title: 'Spirited Away', originalTitle: 'Sen to Chihiro no Kamikakushi', year: 2001 };
  const found = await mapper.map('s', ref, async q => {
    queries.push(q);
    return q.startsWith('Sen') ? [{ siteId: '9', title: 'Sen to Chihiro no Kamikakushi', type: 'movie' as const, year: 2001 }] : [];
  });
  assert.equal(found?.siteId, '9');
  assert.deepEqual(queries, ['Spirited Away', 'Sen to Chihiro no Kamikakushi']);
  const none = { tmdbId: 12, type: 'movie' as const, title: 'Nothing Here' };
  assert.equal(await mapper.map('s', none, async () => [{ siteId: 'x', title: 'Something Else', type: 'movie' as const }]), null);
  assert.equal(mapper.cached('s', none), null, 'remembered as absent');
});

test('id mapper: a search cut short by a cancelled lookup, or one query failing, caches no "absent"', async () => {
  const mapper = new IdMapper('t_map_3', new TtlStore('t_map_3'));
  const ref = { tmdbId: 13, type: 'movie' as const, title: 'Drishyam', originalTitle: 'Drishyam 2', year: 2015 };
  const ctl = new AbortController();
  const found = await mapper.map('s', ref, async () => { ctl.abort(); return []; }, ctl.signal);
  assert.equal(found, null);
  assert.equal(mapper.cached('s', ref), undefined, 'cancelled: nothing remembered');
  let n = 0;
  await mapper.map('s', ref, async () => { if (n++ === 0) return []; throw new Error('timeout'); });
  assert.equal(mapper.cached('s', ref), undefined, 'second query failed: nothing remembered');
});

test('searchMirrors: [] only when a mirror answered; throws when none did or AbortError when cancelled', async () => {
  const hit = [{ siteId: '1', title: 'A', type: 'movie' as const }];
  assert.deepEqual(await searchMirrors(['a', 'b'], async b => (b === 'b' ? hit : [])), hit);
  assert.deepEqual(await searchMirrors(['a', 'b'], async b => { if (b === 'a') throw new Error('down'); return []; }), []);
  await assert.rejects(searchMirrors(['a', 'b'], async () => { throw new Error('down'); }));
  const ctl = new AbortController();
  await assert.rejects(
    searchMirrors(['a', 'b'], async () => { ctl.abort(); throw new Error('aborted'); }, ctl.signal),
    (e: unknown) => e instanceof Error && e.name === 'AbortError'
  );
});

// ---------------------------------------------------------------- Jellyfin

test('Jellyfin is unavailable until a server is set up', () => {
  assert.equal(new JellyfinSource().available(), false);
  saveUserPreferences({ jellyfinUrl: 'ftp://nope', jellyfinApiKey: 'k' });
  assert.equal(new JellyfinSource().available(), false);
  saveUserPreferences({ jellyfinUrl: 'http://192.168.1.5:8096/', jellyfinApiKey: 'k' });
  assert.equal(new JellyfinSource().available(), true);
});

test('Jellyfin: the TMDB id decides the match; the stream is a transcode on the web, the file itself natively', async () => {
  saveUserPreferences({ jellyfinUrl: 'https://jf.test', jellyfinApiKey: 'secret' });
  const src = new JellyfinSource();
  const seen: string[] = [];
  (src as unknown as { httpGet: (u: string, h?: Record<string, string>) => Promise<string> }).httpGet = async (u, headers) => {
    seen.push(u);
    assert.equal(headers?.Authorization, 'MediaBrowser Token="secret"');
    if (u.includes('searchTerm=Dune')) return JSON.stringify({ Items: [
      { Id: 'old', Name: 'Dune', Type: 'Movie', ProductionYear: 1984, ProviderIds: { Tmdb: '841' } },
      { Id: 'm1', Name: 'Dune', Type: 'Movie', ProductionYear: 2021, ProviderIds: { Tmdb: '438631' } }
    ] });
    if (u.includes('/Items?Ids=m1')) return JSON.stringify({ Items: [{ Id: 'm1', MediaSources: [{ Id: 'ms1', Container: 'mkv', MediaStreams: [
      { Type: 'Subtitle', Index: 2, Codec: 'subrip', Language: 'eng', DisplayTitle: 'English' },
      { Type: 'Subtitle', Index: 3, Codec: 'PGSSUB', Language: 'eng' }
    ] }] }] });
    throw new Error('unexpected ' + u);
  };
  const out = await src.extractAll({ id: 438631, type: 'movie', title: 'Dune', year: 2021 });
  assert.equal(out.length, 1);
  assert.match(out[0].url, /^https:\/\/jf\.test\/Videos\/m1\/master\.m3u8\?MediaSourceId=ms1.*ApiKey=secret/);
  assert.deepEqual(out[0].subtitles?.map(s => s.url), ['https://jf.test/Videos/m1/ms1/Subtitles/2/0/Stream.vtt?ApiKey=secret']);
  const native = streamsFor({ url: 'https://jf.test', apiKey: 'secret' }, { Id: 'm1', MediaSources: [{ Id: 'ms1', Container: 'mkv' }] }, true);
  assert.equal(native[0].url, 'https://jf.test/Videos/m1/stream.mkv?static=true&MediaSourceId=ms1&ApiKey=secret');
  assert.equal(native[1].format, 'hls');
});

// ---------------------------------------------------------------- alternates and the planner

test('alternates: other servers first, no duplicates, no embeds, at most four', () => {
  const s = (serverId: string, n: number, embed = false): ExtractedStream => ({ url: `https://${serverId}/${n}.m3u8`, format: 'hls', serverId, isFallbackEmbed: embed });
  const chosen = s('a', 1);
  const alts = pickAlternates(chosen, [chosen, s('a', 2), s('b', 1), s('b', 1), s('c', 1, true), s('d', 1), s('e', 1), s('f', 1)]);
  assert.deepEqual(alts.map(a => a.url), ['https://b/1.m3u8', 'https://d/1.m3u8', 'https://e/1.m3u8', 'https://f/1.m3u8']);
});

test('election order: the provider that suits the title (kind / original language)', async () => {
  const reg = new ExtractorRegistry(true);
  const mk = (id: string) => ({ url: `https://cdn.test/${id}.m3u8`, format: 'hls' as const, serverId: id });
  assert.equal((await reg.resolveBestStream({ id: 30, type: 'movie' }, [mk('vidlink'), mk('rivestream'), mk('flixeo')]))?.serverId, 'rivestream');
  assert.equal((await reg.resolveBestStream({ id: 31, type: 'movie', language: 'en' }, [mk('movierulz'), mk('vidlink')]))?.serverId, 'vidlink');
  // On a regional title Movierulz competes like everyone else; with nothing else to tell them apart
  // it wins for being strong for Telugu...
  assert.equal((await reg.resolveBestStream({ id: 32, type: 'movie', language: 'te' }, [mk('vidlink'), mk('movierulz')]))?.serverId, 'movierulz');
  // ...but is not preferred on an English one.
  assert.equal((await reg.resolveBestStream({ id: 35, type: 'movie', language: 'en' }, [mk('movierulz'), mk('vidlink')]))?.serverId, 'vidlink');
  // ...and it still plays when nobody else has the title.
  assert.equal((await reg.resolveBestStream({ id: 34, type: 'movie', language: 'te' }, [mk('movierulz')]))?.serverId, 'movierulz');
  assert.equal((await reg.resolveBestStream({ id: 33, type: 'tv' }, [mk('vidlink'), mk('flixeo')]))?.serverId, 'flixeo');
});

const delay = <T,>(ms: number, v: T) => new Promise<T>(r => setTimeout(() => r(v), ms));
function fake(id: string, manifest: StreamExtractor['manifest'], run: () => Promise<ExtractedStream | null>): StreamExtractor & { startedAt: number } {
  const e = { id, name: id, mainUrl: `https://${id}`, manifest, startedAt: 0, extract() { e.startedAt = Date.now(); return run(); } };
  return e;
}

test('planner: expensive providers join after the cheap ones\' usual time, not a fixed 3.5 s', async () => {
  const reg = new ExtractorRegistry(false);
  const t0 = Date.now();
  reg.register(fake('k1', { idKind: 'tmdb', costHint: 'api', priorMs: 400 }, () => delay(4000, null)));
  reg.register(fake('k2', { idKind: 'tmdb', costHint: 'api', priorMs: 900 }, () => delay(4000, null)));
  const slow = fake('emb', { idKind: 'tmdb', costHint: 'sniff' }, async () => ({ url: 'https://emb/x.m3u8', format: 'hls' }));
  reg.register(slow);
  const out = await reg.resolveAllStreams({ id: 40, type: 'movie', fresh: true, allowSniff: false });
  assert.equal(out[0].serverId, 'emb');
  const joinedAfter = slow.startedAt - t0;
  assert.ok(joinedAfter >= 1200 && joinedAfter < 1800, `expensive tier joined after ${joinedAfter} ms (expected ~1.35 s)`);
});

test('a provider that reports every server hands all of them over, embeds included', async () => {
  const reg = new ExtractorRegistry(false);
  reg.register({
    id: 'multi', name: 'Multi', mainUrl: 'https://multi',
    extract: async () => null,
    extractAll: async () => [
      { url: 'https://multi/a.m3u8', format: 'hls', serverName: 'Multi A' },
      { url: 'https://multi/b.m3u8', format: 'hls', serverName: 'Multi B' },
      { url: 'https://multi/embed/1', format: 'hls', isFallbackEmbed: true }
    ]
  });
  const embeds: string[] = [];
  const out = await reg.resolveAllStreams({ id: 41, type: 'movie', fresh: true, allowSniff: false, onEmbed: e => embeds.push(e.url) });
  assert.deepEqual(out.map(s => s.url), ['https://multi/a.m3u8', 'https://multi/b.m3u8']);
  assert.ok(out.every(s => s.serverId === 'multi'));
  assert.deepEqual(embeds, ['https://multi/embed/1']);
});

test('Jellyfin: a server that cannot answer is an error, a missing title is not, and a miss is kept only minutes', async () => {
  saveUserPreferences({ jellyfinUrl: 'https://jf-err.test', jellyfinApiKey: 'secret' });
  const src = new JellyfinSource();
  const answer = (get: Get) => { (src as unknown as { httpGet: Get }).httpGet = get; };
  const ask = (id: number) => src.extractAll({ id, type: 'movie', title: 'Dune', year: 2021 });
  answer(async () => { throw new HttpError(401); });
  await assert.rejects(ask(1), /401/);
  answer(async () => { throw new TypeError('Failed to fetch'); });
  await assert.rejects(ask(2), /Failed to fetch/);
  answer(async () => { throw new HttpError(404); });
  assert.deepEqual(await ask(3), []);
  answer(async () => JSON.stringify({ Items: [] }));
  assert.deepEqual(await ask(4), []);
  const saved = JSON.parse(mem.get('cinestream_id_map_v1')!) as Record<string, { at: number; exp: number }>;
  const miss = saved['jellyfin:https://jf-err.test|movie|4'];
  assert.equal(miss.exp - miss.at, 5 * 60_000);
});

test('alternates: the viewer\'s own server keeps its transcode as the first backup', () => {
  const s = (serverId: string, n: number): ExtractedStream => ({ url: `https://${serverId}/${n}.m3u8`, format: 'hls', serverId });
  const chosen = s('jellyfin', 1);
  const alts = pickAlternates(chosen, [chosen, s('b', 1), s('c', 1), s('d', 1), s('e', 1), s('jellyfin', 2)]);
  assert.equal(alts[0].url, 'https://jellyfin/2.m3u8');
});
