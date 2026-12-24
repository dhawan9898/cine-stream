import test from 'node:test';
import assert from 'node:assert/strict';
import { dashMinutes, heightOf, hlsMinutes, isWrongLength, tallestRendition } from './streamCheck.ts';
import { ExtractorRegistry } from '../engine/registry.ts';
import type { ExtractedStream, StreamExtractor } from './types.ts';

test('playlist length: HLS segments add up, DASH reads its duration', () => {
  assert.equal(hlsMinutes('#EXTM3U\n#EXTINF:30.0,\na.ts\n#EXTINF:30,\nb.ts\n#EXT-X-ENDLIST'), 1);
  assert.equal(hlsMinutes('#EXTM3U\n'), undefined);
  assert.equal(Math.round(dashMinutes('<MPD mediaPresentationDuration="PT2H51M39.5S">')! * 10) / 10, 171.7);
  assert.equal(dashMinutes('<MPD>'), undefined);
});

test('renditions and quality labels give a height', () => {
  assert.equal(tallestRendition('#EXT-X-STREAM-INF:RESOLUTION=1280x720\na\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080\nb'), 1080);
  assert.equal(tallestRendition('<Representation id="1" height="360"/><Representation height="720" />'), 720);
  assert.equal(heightOf('1080p'), 1080);
  assert.equal(heightOf('4K'), 2160);
  assert.equal(heightOf('HD'), undefined);
});

test('a stream far off the film\'s runtime is another title; small cut differences are not', () => {
  assert.equal(isWrongLength(108.7, 177), true); // the Devara case
  assert.equal(isWrongLength(171.5, 177), false);
  assert.equal(isWrongLength(166.9, 172), false);
  assert.equal(isWrongLength(300, 120), true);
  assert.equal(isWrongLength(undefined, 120), false);
  assert.equal(isWrongLength(100, undefined), false);
});

const stream = (serverId: string, extra: Partial<ExtractedStream> = {}): ExtractedStream => ({ url: `https://${serverId}.test/a.m3u8`, format: 'hls', serverId, ...extra });



test('a sharp stream beats a blurry one that would answer a little sooner', async () => {
  const reg = new ExtractorRegistry(true);
  const best = await reg.resolveBestStream({ id: 77, type: 'movie' }, [stream('rivestream', { height: 480 }), stream('movy', { height: 1080 })]);
  assert.equal(best?.serverId, 'movy');
});

test('the race drops a stream whose length does not fit the film', async () => {
  const reg = new ExtractorRegistry(false);
  const fake = (id: string, url: string): StreamExtractor => ({ id, name: id, mainUrl: `https://${id}`, manifest: { idKind: 'tmdb', costHint: 'api', priorMs: 100 }, extract: async () => ({ url, format: 'hls' }) });
  reg.register(fake('wrong', 'https://wrong.test/a.m3u8'));
  reg.register(fake('right', 'https://right.test/a.m3u8'));
  reg.setRuntimeLookup(async () => 177);
  reg.setStreamInspector(async s => ({ minutes: s.url.includes('wrong') ? 108 : 172 }));
  const out = await reg.resolveAllStreams({ id: 811941, type: 'movie', fresh: true, allowSniff: false });
  assert.deepEqual(out.map(s => s.serverId), ['right']);
});

test('requested language audio track is selected when available', async () => {
  const reg = new ExtractorRegistry(true);
  const dubbed = stream('vidrock', { url: 'https://vidrock.test/720/index.m3u8', audios: [
    { label: 'Telugu', language: 'Telugu', url: 'https://vidrock.test/720/index.m3u8' },
    { label: 'Hindi', language: 'Hindi', url: 'https://vidrock.test/hi/720/index.m3u8' }
  ], headers: { Referer: 'https://vidrock.test/' } });
  const mr = stream('movierulz', { audios: [{ label: 'Tamil', language: 'Tamil', url: 'https://mr.test/ta.m3u8' }] });
  const best = await reg.resolveBestStream({ id: 78, type: 'movie', language: 'te' }, [mr, dubbed, stream('movy', { height: 1080 })]);
  assert.equal(best?.serverId, 'vidrock', 'Telugu matching stream selected');
});

test('playlist audio languages: a NAME that says Telugu wins over a LANGUAGE left at Hindi; default first', async () => {
  const { playlistLanguages } = await import('./streamCheck.ts');
  const master = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Hindi",LANGUAGE="hin",DEFAULT=NO,URI="hi.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Telugu",LANGUAGE="hin",DEFAULT=YES,URI="te.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="aud-3",LANGUAGE="eng",URI="en.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud"', '360.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud"', '1080.m3u8'
  ].join('\n');
  assert.deepEqual(playlistLanguages(master), ['Telugu', 'Hindi', 'English']);
});

test('hlsMinutes ignores live and EVENT playlists without ENDLIST or VOD marker', () => {
  assert.equal(hlsMinutes('#EXTM3U\n#EXTINF:6,\na.ts\n#EXTINF:6,\nb.ts'), undefined);
  assert.equal(hlsMinutes('#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:60,\na.ts'), undefined);
  assert.equal(hlsMinutes('#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:60,\na.ts'), 1);
  assert.equal(hlsMinutes('#EXTM3U\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:60,\na.ts\n#EXT-X-ENDLIST'), 1);
});

test('inspectStream marks 403/404/410 and HTML non-manifest as dead, but not 503 or edge-blocked 403', async () => {
  const { inspectStream } = await import('./streamCheck.ts');
  const { clearHttpMemo } = await import('./http.ts');
  const realFetch = globalThis.fetch;
  try {
    for (const [status, headers, body, expectedDead] of [
      [404, {}, 'not found', true],
      [410, {}, 'gone', true],
      [403, { 'content-type': 'text/plain' }, 'forbidden', true],
      [403, { 'cf-mitigated': 'challenge', 'content-type': 'text/html' }, '<html>Just a moment</html>', undefined],
      [503, {}, 'unavailable', undefined],
      [200, { 'content-type': 'text/html' }, '<!DOCTYPE html><html>error</html>', true]
    ] as const) {
      clearHttpMemo();
      globalThis.fetch = (async () => new Response(body, { status, headers })) as typeof fetch;
      const facts = await inspectStream({ url: `https://chk-${status}-${expectedDead ? 'd' : 't'}.test/p.m3u8`, format: 'hls' });
      assert.equal(facts.dead, expectedDead, `status=${status} body=${body}`);
    }
  } finally {
    globalThis.fetch = realFetch;
    clearHttpMemo();
  }
});

