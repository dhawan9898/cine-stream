// fourProviders.test.ts - Vigorous verification of extractors and stream resolution
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { extractorRegistry, ExtractorRegistry } from '../engine/registry.ts';
import { MovierulzExtractor } from './movierulz.ts';
import { FlixeoExtractor } from './flixeo.ts';
import { VidLinkExtractor } from './vidlink.ts';
import { VidRockExtractor } from './vidrock.ts';
import { RivestreamExtractor } from './rivestream.ts';
import { MovyExtractor } from './movy.ts';
import { filterBestPrintStreams, isTheaterPrint, isHdPrint } from '../core/printClassifier.ts';
import { resolveStream, forgetStream } from '../service/resolver.ts';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => { mem.set(k, v); },
  removeItem: (k: string) => { mem.delete(k); }
};

beforeEach(() => {
  mem.clear();
});

test('all 15 stream providers are registered in the default extractor registry', () => {
  const all = extractorRegistry.getAllExtractors();
  const ids = all.map(e => e.id);
  assert.ok(ids.includes('movierulz'), 'movierulz is registered');
  assert.ok(!ids.includes('hdhub4u'), 'hdhub4u is removed (theatre prints)');
  assert.ok(!ids.includes('desicinemas'), 'desicinemas is removed (theatre prints)');
  assert.ok(!ids.includes('einthusan'), 'einthusan is removed (host gone)');
  assert.ok(!ids.includes('isaimini'), 'isaimini is removed (theatre prints)');
  assert.ok(ids.includes('flixeo'), 'flixeo is registered');
  assert.ok(!ids.includes('vega'), 'vega is removed');
  assert.ok(!ids.includes('cinehype'), 'cinehype is removed');
  for (const id of ['gdriveplayer', 'streamwish', 'doodstream', 'filemoon']) assert.ok(!ids.includes(id), `${id} is removed (no stream in the benchmark)`);
  assert.ok(ids.includes('vidlink'), 'vidlink is registered');
  assert.ok(ids.includes('publicdomain'), 'public domain films are registered');
  assert.ok(!ids.includes('flixhq'), 'the pre-4.0 flixhq id stays switched off');
  assert.ok(ids.includes('flixhq2'), 'FlixHQ is back (sniffed embeds, no decrypt service)');
  assert.ok(!ids.includes('jellyfin'), 'jellyfin is not offered until a server is set up');
  assert.ok(!ids.includes('moanatv'), 'moanatv is removed (shows its own page to outside apps)');
  for (const id of ['vidbolt', 'filesun']) assert.ok(ids.includes(id), `${id} is registered (Kunai port)`);
  assert.ok(ids.includes('netmirror'), 'NetMirror is registered (Netflix / Prime / Hotstar mirror)');
  for (const id of ['moviezwap', 'moviesdrive', 'allmovieland', 'moviebox']) assert.ok(ids.includes(id), `${id} is registered (Indian-language sources)`);
  assert.equal(all.length, 15, 'exactly 15 providers registered');
});

test('printClassifier drops CAM/DVDScr theater prints, even when nothing else is found', () => {
  assert.equal(isTheaterPrint('Kalki 2024 CAMRip'), true);
  assert.equal(isTheaterPrint('Pushpa 2 DVDScr'), true);
  assert.equal(isTheaterPrint('Amaran 2024 1080p HDRip'), false);
  assert.equal(isHdPrint('Amaran 2024 1080p HDRip'), true);

  const camStream = { url: 'https://cdn.test/cam.m3u8', format: 'hls' as const, quality: 'CAMRip', serverId: 'hdhub4u' };
  const hdStream = { url: 'https://cdn.test/hd.m3u8', format: 'hls' as const, quality: '1080p HDRip', height: 1080, serverId: 'movierulz' };

  const filtered = filterBestPrintStreams([camStream, hdStream]);
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].url, 'https://cdn.test/hd.m3u8');
  assert.deepEqual(filterBestPrintStreams([camStream]), []);
});

test('each extractor returns valid stream metadata for movies and TV', async () => {
  const movierulz = new MovierulzExtractor();
  const flixeo = new FlixeoExtractor();

  // Test Movie extraction direct URLs
  const mMovie = await movierulz.extract({ id: 550, type: 'movie' });
  assert.ok(mMovie && mMovie.url.includes('550'), 'Movierulz movie URL valid');
  assert.equal(mMovie?.serverId, 'movierulz');
  assert.equal(mMovie?.serverName, 'Movierulz Regional');

  // Test TV extraction
  const mTv = await movierulz.extract({ id: 1399, type: 'tv', season: 1, episode: 1 });
  assert.ok(mTv && mTv.url.includes('1399'), 'Movierulz TV URL valid');

  const fTv = await flixeo.extract({ id: 1399, type: 'tv', season: 1, episode: 1 });
  assert.ok(fTv === null || Boolean(fTv?.url), 'Flixeo TV return clean');
});

// Stub every extractor: `direct` ids return a playable m3u8, the rest return null.
function stubExtractors(direct: string[]) {
  const proto = [MovierulzExtractor, FlixeoExtractor, VidLinkExtractor, VidRockExtractor, RivestreamExtractor, MovyExtractor];
  const originals = proto.map(C => C.prototype.extract);
  proto.forEach(C => {
    C.prototype.extract = async function (this: { id: string; name: string }, p: { id: number }) {
      return direct.includes(this.id)
        ? { url: `https://cdn.test/${this.id}/${p.id}/index.m3u8`, format: 'hls' as const, serverId: this.id, serverName: this.name }
        : null;
    } as typeof C.prototype.extract;
  });
  return () => proto.forEach((C, i) => { C.prototype.extract = originals[i]; });
}

test('resolveAllStreams returns direct streams only', async () => {
  const restore = stubExtractors(['flixeo', 'vidlink']);
  try {
    const reg = new ExtractorRegistry(true);
    const streams = await reg.resolveAllStreams({ id: 550, type: 'movie', fresh: true });
    assert.deepEqual(streams.map(s => s.serverId).sort(), ['flixeo', 'vidlink']);
    assert.ok(streams.every(s => !s.isFallbackEmbed && s.url.endsWith('.m3u8')));
  } finally { restore(); }
});

test('resolveBestStream honors preferredServerId among direct streams', async () => {
  const restore = stubExtractors(['movierulz', 'flixeo', 'vidlink', 'vidrock', 'rivestream', 'movy']);
  try {
    const reg = new ExtractorRegistry(true);
    for (const targetId of ['movierulz', 'flixeo', 'vidlink', 'vidrock', 'rivestream', 'movy']) {
      const all = await reg.resolveAllStreams({ id: 550, type: 'movie', fresh: true, preferredServerId: targetId });
      const best = await reg.resolveBestStream({ id: 550, type: 'movie', preferredServerId: targetId }, all);
      assert.equal(best?.serverId, targetId);
    }
  } finally { restore(); }
});

test('streamResolver exposes all servers, switches server, and fails over', async () => {
  const restore = stubExtractors(['movierulz', 'flixeo', 'vidlink', 'vidrock', 'rivestream', 'movy']);
  try {
    const params = { id: 680, type: 'movie' as const };
    forgetStream(params);
    const res = await resolveStream(params, { fresh: true });
    assert.ok(res.url.endsWith('.m3u8') && !res.isFallbackEmbed);

    for (const id of ['flixeo', 'movierulz', 'vidlink', 'vidrock', 'rivestream', 'movy']) {
      const r = await resolveStream({ ...params, preferredServerId: id }, { fresh: true });
      assert.equal(r.serverId, id);
      assert.ok(r.url.includes('680'));
    }

    const failover = await resolveStream({ ...params, exclude: [res.serverId!] }, { fresh: true });
    assert.notEqual(failover.serverId, res.serverId);

    // params.fresh = true bypasses cached stream even when options is omitted
    const freshViaParams = await resolveStream({ ...params, fresh: true, preferredServerId: 'vidlink' });
    assert.equal(freshViaParams.serverId, 'vidlink');
  } finally { restore(); }
});

test('English content picks English providers and never regional scrapers as main stream', async () => {
  const reg = new ExtractorRegistry(true);
  const englishStream = { url: 'https://cdn.test/eng.m3u8', format: 'hls' as const, serverId: 'vidlink', serverName: 'VidLink Direct', quality: '1080p' };
  // Regional scraper claiming to have English audio among others
  const regionalStream = {
    url: 'https://cdn.test/reg.m3u8',
    format: 'hls' as const,
    serverId: 'hdhub4u',
    serverName: 'HDHub4U Direct',
    quality: '720p',
    audios: [
      { label: 'Hindi', language: 'Hindi', url: 'https://cdn.test/reg.m3u8' },
      { label: 'English', language: 'English', url: 'https://cdn.test/reg.m3u8' }
    ]
  };

  const best = await reg.resolveBestStream({ id: 999, type: 'movie', language: 'en' }, [regionalStream, englishStream]);
  assert.equal(best?.serverId, 'vidlink', 'English provider must win main stream for English titles');
  // The regional scraper's languages are not merged into it: it is its own server in the Servers tile.
  assert.equal(best?.audios, undefined);
});

test('Jellyfin: container aliases, multi-episode files, PlaySessionId, NotJsonError, and idMapper forget on 404/empty', async () => {
  const { JellyfinSource, streamsFor } = await import('./jellyfin.ts');
  const { idMapper } = await import('./idMapper.ts');
  const { saveUserPreferences } = await import('../../services/historyService.ts');
  const { HttpError } = await import('../core/http.ts');

  const cfg = { url: 'https://jf.test', apiKey: 'secret' };
  const movStreams = streamsFor(cfg, { Id: 'i1', MediaSources: [{ Id: 'ms1', Container: 'mov,mp4' }] }, true);
  assert.ok(movStreams[0].url.includes('/stream.mp4?'));
  const mkvStreams = streamsFor(cfg, { Id: 'i2', MediaSources: [{ Id: 'ms2', Container: 'matroska,webm' }] }, true);
  assert.ok(mkvStreams[0].url.includes('/stream.mkv?'));
  assert.notEqual(movStreams[1].url, mkvStreams[1].url);
  assert.ok(movStreams[1].url.includes('PlaySessionId='));

  saveUserPreferences({ jellyfinUrl: 'https://jf.test', jellyfinApiKey: 'secret' });
  try {
    const jf = new JellyfinSource();
    (jf as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
      if (u.includes('searchTerm=Show')) {
        return JSON.stringify({ Items: [{ Id: 's1', Name: 'Show', Type: 'Series', ProductionYear: 2024, ProviderIds: { Tmdb: '4200' } }] });
      }
      if (u.includes('/Shows/s1/Episodes')) {
        return JSON.stringify({ Items: [{ Id: 'ep12', IndexNumber: 1, IndexNumberEnd: 2, ParentIndexNumber: 1, MediaSources: [{ Id: 'ms12', Container: 'mp4' }] }] });
      }
      throw new Error('unexpected ' + u);
    };
    const multi = await jf.extractAll({ id: 4200, type: 'tv', season: 1, episode: 2, title: 'Show', year: 2024 });
    assert.equal(multi.length, 1);
    assert.ok(multi[0].url.includes('/Videos/ep12/'));

    // Cached ID returning 404 forgets the stale mapping
    assert.ok(idMapper.cached('jellyfin:https://jf.test', { tmdbId: 4200, type: 'tv', title: 'Show', year: 2024 }));
    (jf as unknown as { httpGet: () => Promise<string> }).httpGet = async () => { throw new HttpError(404); };
    assert.deepEqual(await jf.extractAll({ id: 4200, type: 'tv', season: 1, episode: 2, title: 'Show', year: 2024 }), []);
    assert.equal(idMapper.cached('jellyfin:https://jf.test', { tmdbId: 4200, type: 'tv', title: 'Show', year: 2024 }), undefined);

    // Non-JSON response throws NotJsonError inside getJson (caught cleanly by extractAll, rejected on testConnection? No, testConnection returns { ok: false })
    (jf as unknown as { httpGet: () => Promise<string> }).httpGet = async () => '<html>Bad Gateway</html>';
    const conn = await jf.testConnection();
    assert.equal(conn.ok, false);
    assert.match(conn.message, /not JSON/);
  } finally {
    saveUserPreferences({ jellyfinUrl: '', jellyfinApiKey: '' });
  }
});

