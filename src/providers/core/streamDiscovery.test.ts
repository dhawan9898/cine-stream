import test from 'node:test';
import assert from 'node:assert/strict';
import { discover, pickBest, unpackJs } from './streamDiscovery.ts';

test('pickBest ranks 4K, UHD and 2160p above 1080p', () => {
  const best4k = pickBest([
    { url: 'https://cdn.test/1080.m3u8', format: 'hls', quality: '1080p' },
    { url: 'https://cdn.test/4k.m3u8', format: 'hls', quality: '4K' }
  ]);
  assert.equal(best4k?.url, 'https://cdn.test/4k.m3u8');

  const bestUhd = pickBest([
    { url: 'https://cdn.test/1080.m3u8', format: 'hls', quality: '1080p' },
    { url: 'https://cdn.test/uhd.m3u8', format: 'hls', quality: 'UHD' }
  ]);
  assert.equal(bestUhd?.url, 'https://cdn.test/uhd.m3u8');

  const best2160 = pickBest([
    { url: 'https://cdn.test/1080.m3u8', format: 'hls', quality: '1080p' },
    { url: 'https://cdn.test/2160.m3u8', format: 'hls', quality: '2160' }
  ]);
  assert.equal(best2160?.url, 'https://cdn.test/2160.m3u8');
});

test('discover leaves %-encoded signed query tokens intact and still decodes percent-encoded URLs', () => {
  const signed = 'https://cdn.test/play.m3u8?token=a%2Fb%2Bc%3D&sig=1';
  const rawFound = discover(`<script>var src="${signed}";</script>`, 'https://player.test/');
  assert.deepEqual(rawFound.streams.map(s => s.url), [signed]);

  const encoded = encodeURIComponent('https://cdn.test/enc.m3u8?a=1&b=2');
  const encFound = discover(`<script>var u="${encoded}";</script>`, 'https://player.test/');
  assert.deepEqual(encFound.streams.map(s => s.url), ['https://cdn.test/enc.m3u8?a=1&b=2']);
});

test('unpackJs does not expand $& or $$ replacement patterns', () => {
  const packed = `eval(function(p,a,c,k,e,d){return p}('0',1,1,'a$&b$$c'.split('|')))`;
  assert.deepEqual(unpackJs(packed), ['a$&b$$c']);
});
