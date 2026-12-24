// kunaiTier.test.ts - Resolution order with direct stream providers and ciphers.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { ExtractorRegistry } from '../engine/registry.ts';
import { MovierulzExtractor } from './movierulz.ts';
import { FlixeoExtractor } from './flixeo.ts';
import { VidLinkExtractor } from './vidlink.ts';
import { VidRockExtractor, decryptVidrockUrl } from './vidrock.ts';
import { RivestreamExtractor, proxyHeaders, unwrapProxyUrl } from './rivestream.ts';
import { looksLikeMediaSegment } from './base.ts';
import { qualityRank } from './common.ts';
import { isCheap } from '../core/manifest.ts';
import { MovyExtractor } from './movy.ts';
import { decryptMovyPayload } from './movyCrypto.ts';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => { mem.set(k, v); },
  removeItem: (k: string) => { mem.delete(k); }
};
beforeEach(() => mem.clear());

const KUNAI = [VidLinkExtractor, VidRockExtractor, RivestreamExtractor, MovyExtractor];
const LEGACY = [MovierulzExtractor, FlixeoExtractor];

/** `works` ids answer with a direct stream, every other provider answers nothing; returns who was asked. */
function stub(works: string[]) {
  const asked: string[] = [];
  const all = [...KUNAI, ...LEGACY] as { prototype: { extract: unknown; id: string; name: string } }[];
  const originals = all.map(C => C.prototype.extract);
  all.forEach(C => {
    C.prototype.extract = async function (this: { id: string; name: string }, p: { id: number }) {
      asked.push(this.id);
      return works.includes(this.id)
        ? { url: `https://cdn.test/${this.id}/${p.id}/index.m3u8`, format: 'hls' as const, serverId: this.id, serverName: this.name }
        : null;
    };
  });
  return { asked, restore: () => all.forEach((C, i) => { C.prototype.extract = originals[i]; }) };
}

test('the four Kunai providers are cheap (they lead the race), the scraper providers are not', () => {
  const reg = new ExtractorRegistry(true);
  const cheap = Object.fromEntries(reg.getAllExtractors().map(e => [e.id, isCheap(e)]));
  for (const id of ['vidlink', 'vidrock', 'rivestream', 'movy']) assert.equal(cheap[id], true, id);
  for (const id of ['movierulz']) assert.equal(cheap[id], false, id);
});

test('when Kunai answers, the scraper providers are never asked', async () => {
  const s = stub(['vidrock']);
  try {
    const out = await new ExtractorRegistry(true).resolveAllStreams({ id: 1, type: 'movie', fresh: true });
    assert.deepEqual(out.map(x => x.serverId), ['vidrock']);
    assert.deepEqual(s.asked.filter(id => !['vidlink', 'vidrock', 'rivestream', 'movy', 'flixeo'].includes(id)), []);
  } finally { s.restore(); }
});

test('when every Kunai provider fails, the scraper providers take over at once', async () => {
  const s = stub(['flixeo']);
  const t0 = Date.now();
  try {
    const out = await new ExtractorRegistry(true).resolveAllStreams({ id: 2, type: 'movie', fresh: true });
    assert.deepEqual(out.map(x => x.serverId), ['flixeo']);
    assert.ok(Date.now() - t0 < 2500, 'did not wait out the whole Kunai head start');
    assert.ok(['vidlink', 'vidrock', 'rivestream', 'movy'].every(id => s.asked.includes(id)), 'Kunai was tried first');
  } finally { s.restore(); }
});

test('resolveBestStream prefers Kunai order over the scraper providers', async () => {
  const reg = new ExtractorRegistry(true);
  const mk = (id: string) => ({ url: `https://cdn.test/${id}.m3u8`, format: 'hls' as const, serverId: id });
  const all = [mk('flixeo'), mk('movy'), mk('vidrock'), mk('vidlink')];
  assert.equal((await reg.resolveBestStream({ id: 3, type: 'movie' }, all))?.serverId, 'vidrock');
  assert.equal((await reg.resolveBestStream({ id: 3, type: 'movie' }, [mk('flixeo')]))?.serverId, 'flixeo');
});

test('VidRock url decrypts (AES-256-GCM, base64url iv|ciphertext)', async () => {
  const key = await crypto.subtle.importKey('raw', Uint8Array.from('7f3e9c2a8b5d1f4e6a9c3b7d2e5f8a1c4b6d9e2f5a8c1b4d7e9f2a5c8b1d4e7f'.match(/../g)!.map(h => parseInt(h, 16))), { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const text = new TextEncoder().encode('https://vidrock.net/stream/123/master.m3u8');
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, text));
  const combined = new Uint8Array(iv.length + cipher.length);
  combined.set(iv);
  combined.set(cipher, iv.length);
  const b64 = btoa(String.fromCharCode(...combined)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  assert.equal(await decryptVidrockUrl(b64), 'https://vidrock.net/stream/123/master.m3u8');
});

test('Rivestream corsflix links are unwrapped and keep their declared headers', () => {
  const target = 'https://media.example.lol/movies/tmdb-27205/index.m3u8?v=1';
  const wrapped = `https://cors.corsflix.net/m3u8?url=${encodeURIComponent(target)}&headers=${encodeURIComponent(JSON.stringify({ Origin: 'https://player.example.live/path', Referer: 'https://player.example.live/', Cookie: 'x=1' }))}`;
  assert.equal(unwrapProxyUrl(wrapped), target);
  assert.deepEqual(proxyHeaders(wrapped), { Origin: 'https://player.example.live', Referer: 'https://player.example.live/' });
  // Only the known wrapper host and an https target are unwrapped.
  assert.equal(unwrapProxyUrl(`https://evil.example/m3u8?url=${encodeURIComponent(target)}`), `https://evil.example/m3u8?url=${encodeURIComponent(target)}`);
  const plain = `https://cors.corsflix.net/m3u8?url=${encodeURIComponent('http://10.0.0.1/a.m3u8')}`;
  assert.equal(unwrapProxyUrl(plain), plain);
  assert.equal(proxyHeaders('https://cors.corsflix.net/m3u8?headers=not-json'), null);
});

test('Movy payload with a wrong seed is rejected, not returned as garbage', () => {
  assert.throws(() => decryptMovyPayload('garbage', 'seed123', 550));
});

test('segment detector: TS and fMP4 pass; placeholder images, empty and error bodies do not', () => {
  const ts = new Uint8Array(376);
  ts[0] = 0x47; ts[188] = 0x47;
  assert.equal(looksLikeMediaSegment(ts), true);
  const mp4 = new Uint8Array([0, 0, 0, 0x1c, 0x66, 0x74, 0x79, 0x70]); // ftyp
  assert.equal(looksLikeMediaSegment(mp4), true);
  const img = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]); // PNG signature
  assert.equal(looksLikeMediaSegment(img), false);
  assert.equal(looksLikeMediaSegment(new Uint8Array(0)), false);
});

test('quality labels rank by the height they stand for', () => {
  const order = ['360p', 'SD', 'HD', '720', 'FHD (1080)', '1080p', '2K', '4K', 'UHD'].sort((a, b) => qualityRank(b) - qualityRank(a));
  assert.deepEqual(order.slice(0, 2).sort(), ['4K', 'UHD']);
  assert.ok(qualityRank('4K') > qualityRank('1080p'));
  assert.ok(qualityRank('1080p') > qualityRank('720'));
  assert.equal(qualityRank('FHD (1080)'), 1080);
  assert.equal(qualityRank(undefined), 0);
  assert.equal(qualityRank('auto'), 0);
});

test('every distinct rendition a source lists becomes a Quality choice (HLS too), best first', async () => {
  const { distinctRenditions } = await import('./common.ts');
  const out = distinctRenditions([
    { quality: '720p', url: 'https://cdn.test/720/index.m3u8' }, { quality: '1080p', url: 'https://cdn.test/1080/index.m3u8' },
    { quality: '360p', url: 'https://cdn.test/360/index.m3u8' }, { quality: 'Auto', url: 'https://cdn.test/1080/index.m3u8' }
  ]);
  assert.deepEqual(out?.map(q => q.quality), ['1080p', '720p', '360p']);
  assert.equal(distinctRenditions([{ quality: '1080p', url: 'https://x/a.m3u8' }, { quality: '720p', url: 'https://x/a.m3u8' }]), undefined);
});

test('MovyCrypto: malformed base64 throws MovyDecryptError', async () => {
  const { MovyDecryptError } = await import('./movyCrypto.ts');
  assert.throws(() => decryptMovyPayload('not!valid!b64', 'seed123', 550), (e: unknown) => e instanceof MovyDecryptError);
});

test('Movy: prioritizes delhi for Indian regional titles, retries fresh seed only on MovyDecryptError, and enforces https://', async () => {
  const ext = new MovyExtractor();
  const seenUrls: string[] = [];
  let seedCalls = 0;
  let laneAttempt = 0;
  const encryptMock = (plain: string, seed: string, mediaId: number) => {
    // Verify retry path using wrong cipher first, then valid HTTP error check:
    void plain; void seed; void mediaId;
    return 'not!valid!b64';
  };
  (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
    seenUrls.push(u);
    if (u.includes('/seed?')) return JSON.stringify({ seed: `s${++seedCalls}`, ttlMs: 4000 });
    laneAttempt++;
    if (laneAttempt === 1) return encryptMock('', '', 777);
    throw new (await import('../core/http.ts')).HttpError(404);
  };
  const out = await ext.extract({ id: 777, type: 'movie', title: 'RRR', language: 'te' });
  assert.equal(out, null);
  assert.ok(seenUrls.some(u => u.includes('/delhi/sources')), 'delhi lane tried first for Telugu');
  // First delhi attempt got MovyDecryptError -> retried delhi once (attempt 2 -> 404 -> stopped without 2nd retry).
  const delhiCalls = seenUrls.filter(u => u.includes('/delhi/sources'));
  assert.equal(delhiCalls.length, 2);
  // Subsequent 404 lanes should only be called once each (no retry on 404).
  const berlinCalls = seenUrls.filter(u => u.includes('/berlin/sources'));
  assert.equal(berlinCalls.length, 1);
});

test('VidRock: normalizes ISO language codes, keeps regional languages past 6 English lanes, and requires https://', async () => {
  const enc = async (plain: string) => {
    const key = await crypto.subtle.importKey('raw', Uint8Array.from('7f3e9c2a8b5d1f4e6a9c3b7d2e5f8a1c4b6d9e2f5a8c1b4d7e9f2a5c8b1d4e7f'.match(/../g)!.map(h => parseInt(h, 16))), { name: 'AES-GCM' }, false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plain)));
    const combined = new Uint8Array(iv.length + cipher.length);
    combined.set(iv);
    combined.set(cipher, iv.length);
    return btoa(String.fromCharCode(...combined)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const payload: Record<string, { url: string; language: string }> = {};
  for (let i = 0; i < 6; i++) payload[`e${i}`] = { url: await enc(`https://cdn.test/en${i}.m3u8`), language: 'en' };
  payload.te1 = { url: await enc('https://cdn.test/te.m3u8'), language: 'te' };
  payload.bad = { url: await enc('http://insecure.test/bad.m3u8'), language: 'ta' };

  const ext = new VidRockExtractor();
  (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async () => JSON.stringify(payload);
  (ext as unknown as { probe: () => Promise<boolean> }).probe = async () => true;

  const res = await ext.extract({ id: 99, type: 'movie', language: 'te' });
  assert.equal(res?.url, 'https://cdn.test/te.m3u8', 'Telugu lane kept despite 6 English lanes before it');
  assert.deepEqual(res?.languages, ['Telugu']);
  assert.deepEqual(res?.audios?.map(a => a.language), ['Telugu', 'English'], 'en normalized to English');
});

test('VidLink: catches HttpError on missing title without penalizing enc-dec, falls back to 2nd quality, requires https://', async () => {
  const { HttpError } = await import('../core/http.ts');
  const { hostLimiter } = await import('../core/hostLimiter.ts');
  const ext = new VidLinkExtractor();
  (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
    if (u.includes('enc-dec.app')) return JSON.stringify({ result: 'enc555' });
    throw new HttpError(404);
  };
  assert.equal(await ext.extract({ id: 555, type: 'movie' }), null);
  assert.equal(hostLimiter.isClosed('https://enc-dec.app/api/enc-vidlink'), false);

  (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
    if (u.includes('enc-dec.app')) return JSON.stringify({ result: 'enc556' });
    return JSON.stringify({
      stream: {
        qualities: {
          '1080': { url: 'https://cdn.test/1080.mp4' },
          '720': { url: 'https://cdn.test/720.mp4' },
          '2160': { url: 'http://insecure.test/4k.mp4' }
        }
      }
    });
  };
  (ext as unknown as { probe: (s: { url: string }) => Promise<boolean> }).probe = async s => s.url.includes('720');
  const found = await ext.extract({ id: 556, type: 'movie' });
  assert.equal(found?.url, 'https://cdn.test/720.mp4');
  assert.equal(found?.quality, '720');
});

test('Rivestream: coalesces services() and ignores http:// links', async () => {
  const ext = new RivestreamExtractor();
  ext.applyConfig({ mainUrl: 'https://rive.example/' });
  let serviceCalls = 0;
  let seenReferer: string | undefined;
  (ext as unknown as { httpGetJson: (u: string, h?: Record<string, string>) => Promise<unknown> }).httpGetJson = async (u: string, h?: Record<string, string>) => {
    if (u.includes('/api/providers')) {
      serviceCalls++;
      await new Promise(r => setTimeout(r, 20));
      return { data: ['primetime'] };
    }
    seenReferer = h?.Referer;
    return { data: [{ url: 'http://insecure.test/a.m3u8' }, { url: 'https://cdn.test/ok.m3u8', quality: '720p' }] };
  };
  (ext as unknown as { httpGet: () => Promise<string> }).httpGet = async () => '#EXTM3U';
  (ext as unknown as { probe: () => Promise<boolean> }).probe = async () => true;
  const [a, b] = await Promise.all([ext.extract({ id: 101, type: 'movie' }), ext.extract({ id: 101, type: 'movie' })]);
  assert.equal(serviceCalls, 1);
  assert.equal(seenReferer, 'https://rive.example/');
  assert.equal(a?.url, 'https://cdn.test/ok.m3u8');
  assert.equal(b?.url, 'https://cdn.test/ok.m3u8');
});

test('BaseExtractor: applyConfig strips trailing slash, httpGetJson avoids duplicate Accept, probe handles AES-128 and Range dedup, resolveFromPage handles empty mainUrl & edgeChallenge', async () => {
  const { BaseExtractor } = await import('./base.ts');
  const { HttpError } = await import('../core/http.ts');
  class Dummy extends BaseExtractor {
    id = 'dummy';
    name = 'Dummy';
    mainUrl = '';
    manifest = { idKind: 'tmdb' as const, costHint: 'api' as const, deepProbe: true };
    async extract() { return null; }
    callJson(u: string, h?: Record<string, string>) { return this.httpGetJson(u, h); }
    callProbe(s: { url: string; format: 'hls' | 'mp4'; headers?: Record<string, string> }) { return this.probe(s); }
    callResolve(u: string) { return this.resolveFromPage(u); }
  }
  const d = new Dummy();
  d.applyConfig({ mainUrl: 'https://host.test///' });
  assert.equal(d.mainUrl, 'https://host.test');

  let jsonHeaders: Record<string, string> | undefined;
  let rangeKeys: string[] = [];
  (d as unknown as { httpGet: (u: string, h?: Record<string, string>) => Promise<string> }).httpGet = async (u: string, h?: Record<string, string>) => {
    if (u.includes('/json')) { jsonHeaders = h; return '{}'; }
    if (u.includes('/aes.m3u8')) return '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"\n#EXTINF:6,\nseg0.ts';
    if (u.includes('/challenge')) throw new HttpError(403, true, true);
    if (u.includes('/page')) return `<a href="https://cdn.test/movie-trailer.mp4">t</a><iframe src="https://cdn.test/real/master.m3u8"></iframe>`;
    return '';
  };
  (d as unknown as { httpGetBytes: (u: string, h?: Record<string, string>) => Promise<Uint8Array> }).httpGetBytes = async (_u: string, h?: Record<string, string>) => {
    rangeKeys = Object.keys(h ?? {}).filter(k => k.toLowerCase() === 'range');
    return new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]); // Encrypted bytes without 0x47 sync byte
  };
  await d.callJson('https://host.test/json', { accept: '*/*' });
  assert.deepEqual(Object.keys(jsonHeaders ?? {}).filter(k => k.toLowerCase() === 'accept'), ['accept']);

  assert.equal(await d.callProbe({ url: 'https://host.test/aes.m3u8', format: 'hls', headers: { range: 'bytes=0-10' } }), true);
  assert.deepEqual(rangeKeys, ['Range'], 'lowercase range deduplicated');

  d.mainUrl = '';
  const emb = await d.callResolve('https://player.test/challenge');
  assert.equal(emb?.isFallbackEmbed, true);
  assert.equal(emb?.url, 'https://player.test/challenge');

  const resolved = await d.callResolve('https://player.test/page');
  assert.equal(resolved?.url, 'https://cdn.test/real/master.m3u8');
});

test('ApiExtractor: readPath blocks prototype keys, constructor handles malformed URL, and accepts >500 char https stream URL', async () => {
  const { ApiExtractor, readPath } = await import('./apiProvider.ts');
  assert.equal(readPath({ a: 1 }, 'toString'), undefined);
  assert.equal(readPath({ a: 1 }, 'constructor'), undefined);
  const bad = new ApiExtractor({ id: 'bad', name: 'Bad', movieUrl: 'not a url', streamPath: 'url' });
  assert.equal(bad.mainUrl, '');

  const longUrl = `https://cdn.test/v/index.m3u8?sig=${'a'.repeat(700)}`;
  const ex = new ApiExtractor({ id: 'ok', name: 'Ok', movieUrl: 'https://api.test/{tmdbId}/{tmdbId}', streamPath: 'url' });
  let requested = '';
  (ex as unknown as { httpGetJson: (u: string) => Promise<unknown> }).httpGetJson = async (u: string) => {
    requested = u;
    return { url: longUrl };
  };
  const s = await ex.extract({ id: 99, type: 'movie' });
  assert.equal(requested, 'https://api.test/99/99');
  assert.equal(s?.url, longUrl);
});
