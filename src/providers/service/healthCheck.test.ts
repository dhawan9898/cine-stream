import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dashVariants, firstSegment, formatHealthReport, hlsVariants, qualityLabel, rateSpeed, runHealthCheck } from './healthCheck.ts';
import type { ExtractedStream, StreamExtractor } from '../core/types.ts';
import { HttpError } from '../core/http.ts';

const MASTER = [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Telugu",LANGUAGE="tel",DEFAULT=YES,URI="te.m3u8"',
  '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Hindi",LANGUAGE="hin",URI="hi.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=1400000,RESOLUTION=1280x720,AUDIO="a"',
  '720/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x800,AUDIO="a"',
  '1080/index.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=854x480,AUDIO="a"',
  '480/index.m3u8'
].join('\n');
const MEDIA = ['#EXTM3U', '#EXT-X-TARGETDURATION:6', '#EXTINF:6.0,', 'seg0.ts', ...Array.from({ length: 1499 }, () => '#EXTINF:6.0,\nseg.ts'), '#EXT-X-ENDLIST'].join('\n');

test('reads the renditions of a master playlist, tallest first', () => {
  const v = hlsVariants(MASTER, 'https://cdn.example/x/master.m3u8');
  assert.deepEqual(v.map(x => x.height), [1080, 720, 480]);
  assert.equal(v[0].bandwidth, 4_000_000);
  assert.equal(v[0].url, 'https://cdn.example/x/1080/index.m3u8');
});

test('reads DASH representations and the first HLS segment', () => {
  const mpd = '<MPD><AdaptationSet contentType="video"><Representation width="3840" height="1600" bandwidth="15000000"/><Representation width="1280" height="720" bandwidth="3000000"/></AdaptationSet></MPD>';
  assert.deepEqual(dashVariants(mpd).map(v => v.height), [2160, 720]);
  assert.deepEqual(firstSegment(MEDIA, 'https://cdn.example/x/1080/index.m3u8'), { url: 'https://cdn.example/x/1080/seg0.ts', seconds: 6, range: undefined });
  const ranged = '#EXTM3U\n#EXTINF:4,\n#EXT-X-BYTERANGE:1000@500\nfile.mp4';
  assert.equal(firstSegment(ranged, 'https://a.b/p.m3u8')?.range, 'bytes=500-1499');
});

test('rates a server by its speed against what the video needs', () => {
  assert.equal(rateSpeed(20, 4), 'excellent');
  assert.equal(rateSpeed(7, 4), 'good');
  assert.equal(rateSpeed(4.5, 4), 'fair');
  assert.equal(rateSpeed(2, 4), 'slow');
  assert.equal(rateSpeed(undefined, 4), 'unknown');
  assert.equal(rateSpeed(12, undefined), 'good');
  assert.equal(qualityLabel(2160), '4K');
  assert.equal(qualityLabel(720), '720p');
});

function provider(id: string, fn: () => Promise<ExtractedStream[]>): StreamExtractor {
  return { id, name: id.toUpperCase(), mainUrl: 'https://x', extract: async () => null, extractAll: fn };
}

test('checks every provider and reports qualities, audio, speed and failures', async () => {
  const providers = [
    provider('good', async () => [{ url: 'https://cdn.example/x/master.m3u8', format: 'hls', serverName: 'Main', subtitles: [{ url: 's', lang: 'en', label: 'English' }] }]),
    provider('embed', async () => [{ url: 'https://embed.example/e/1', format: 'hls', isFallbackEmbed: true, serverName: 'Player' }]),
    provider('sniffy', async () => [{ url: 'https://embed.example/e/2', format: 'hls', isFallbackEmbed: true }]),
    provider('blocked', async () => { throw new HttpError(403, true); }),
    provider('empty', async () => []),
    provider('wrong', async () => [{ url: 'https://short.example/index.m3u8', format: 'hls' }])
  ];
  const progress: number[] = [];
  const reports = await runHealthCheck({ id: 1, type: 'movie', title: 'Kalki', year: 2024, runtime: 150 }, {
    extractors: providers,
    off: [{ id: 'flixhq2', name: 'flixhq2' }],
    onProgress: (_r, done) => progress.push(done),
    sniff: async e => (e.url.endsWith('/2') ? { url: 'https://cdn.example/x/master.m3u8', format: 'hls' } : null),
    fetchText: async url => {
      if (url.endsWith('master.m3u8')) return MASTER;
      if (url.startsWith('https://short.example')) return '#EXTM3U\n#EXTINF:600,\nseg.ts\n#EXT-X-ENDLIST';
      return MEDIA;
    },
    fetchBytes: async () => { await new Promise(r => setTimeout(r, 20)); return new Uint8Array(400_000); }
  });
  assert.deepEqual(progress, [0, 1, 2, 3, 4, 5, 6]);
  const by = Object.fromEntries(reports.map(r => [r.id, r]));
  assert.equal(by.good.verdict, 'working');
  const s = by.good.streams[0];
  assert.deepEqual(s.qualities, ['1080p', '720p', '480p']);
  assert.deepEqual(s.audios, ['Telugu', 'Hindi']);
  assert.deepEqual(s.subtitles, ['English']);
  assert.equal(s.bitrateMbps, 4);
  assert.ok(s.downloadMbps && s.downloadMbps > 0);
  assert.notEqual(s.speed, 'unknown');
  assert.equal(Math.round(s.minutes!), 150);
  assert.equal(by.sniffy.verdict, 'working');
  assert.equal(by.sniffy.streams[0].kind, 'sniffed');
  assert.equal(by.embed.verdict, 'embed-only');
  assert.equal(by.blocked.verdict, 'blocked');
  assert.equal(by.empty.verdict, 'no-stream');
  assert.equal(by.wrong.verdict, 'no-stream');
  assert.equal(by.wrong.streams[0].wrongTitle, true);
  assert.equal(by.flixhq2.verdict, 'off');
  assert.equal(reports[0].verdict, 'working');
  assert.equal(reports.at(-1)!.verdict, 'off');
  const text = formatHealthReport({ id: 1, type: 'movie', title: 'Kalki', year: 2024 }, reports);
  assert.match(text, /2 of 6 providers working/);
  assert.match(text, /qualities 1080p, 720p, 480p · audio Telugu, Hindi/);
});

test('a provider that never answers times out without holding up the others', async () => {
  const ac = new AbortController();
  const hang = provider('hang', () => new Promise(() => {}));
  const quick = provider('quick', async () => []);
  setTimeout(() => ac.abort(), 30);
  const reports = await runHealthCheck({ id: 1, type: 'movie', title: 'X' }, { extractors: [hang, quick], off: [], signal: ac.signal });
  assert.equal(reports.find(r => r.id === 'quick')!.verdict, 'no-stream');
  assert.equal(reports.find(r => r.id === 'hang')!.verdict, 'timeout');
});
