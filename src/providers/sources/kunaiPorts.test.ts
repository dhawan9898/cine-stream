// kunaiPorts.test.ts - The page and payload parsing of the providers ported from Kunai in 4.2.0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filesunCaptions, filesunPlaylist } from './filesun.ts';
import { moanaAbsolute, unwrapValhalla } from './moanatv.ts';
import { vidboltWatchPage } from './vidbolt.ts';
import { restingNote, restingSeconds } from '../core/trace.ts';

test('FileSuN: takes the player playlist only from its own CDN', () => {
  assert.equal(filesunPlaylist(`player.setup({ sources: [{ file: "https://a1.vmpx.online/hls/x/master.m3u8" }] })`), 'https://a1.vmpx.online/hls/x/master.m3u8');
  assert.equal(filesunPlaylist(`sources: [{file:'https://evil.example/x.m3u8'}]`), undefined);
  assert.equal(filesunPlaylist(`sources: [{file:'http://a1.vmpx.online/x.m3u8'}]`), undefined);
});

test('FileSuN: caption tracks from vidmoly only', () => {
  const html = `var baseTracks = [{file: "https://srt.vidmoly.me/a/en.vtt", label: "English", kind: "captions"}, {file: "https://x.example/b.vtt", label: "X", kind: "captions"}, {file: "https://srt.vidmoly.me/t.jpg", kind: "thumbnails"}];`;
  assert.deepEqual(filesunCaptions(html), [{ url: 'https://srt.vidmoly.me/a/en.vtt', lang: 'English', label: 'English' }]);
});

test('MoanaTV: site-relative links become absolute; the Valhalla proxy is unwrapped', () => {
  assert.equal(moanaAbsolute('/api/v/p/abc'), 'https://moanatv.live/api/v/p/abc');
  assert.equal(moanaAbsolute('javascript:x'), null);
  assert.equal(unwrapValhalla('https://proxy.valhallastream.com/p?url=https%3A%2F%2Fcdn.example%2Fa.m3u8'), 'https://cdn.example/a.m3u8');
  assert.equal(unwrapValhalla('https://cdn.example/a.m3u8'), 'https://cdn.example/a.m3u8');
});

test('VidBolt: player page per title', () => {
  assert.equal(vidboltWatchPage('movie', 550), 'https://vidbolt.pro/embed/movie/550');
  assert.equal(vidboltWatchPage('tv', 1399, 2, 3), 'https://vidbolt.pro/embed/tv/1399/2/3');
});

test('trace: a resting note carries its seconds back to the benchmark', () => {
  assert.equal(restingSeconds(`nothing: ${restingNote('api', 41_200)}`), 42);
  assert.equal(restingSeconds('nothing: lane: no sources'), null);
});
