import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildServerOptions, healthIndex, healthLabel } from './serverOptions.ts';
import type { ExtractedStream } from '../core/types.ts';

const s = (serverId: string, extra: Partial<ExtractedStream> = {}): ExtractedStream =>
  ({ url: `https://${serverId}.test/a.m3u8`, format: 'hls', serverId, serverName: serverId.toUpperCase(), ...extra });

test('healthIndex: fast is 100, the race deadline is low, unmeasured is middling', () => {
  assert.equal(healthIndex(300), 100);
  assert.equal(healthIndex(800), 100);
  assert.equal(healthIndex(14_000), 10);
  assert.equal(healthIndex(60_000), 10);
  assert.equal(healthIndex(undefined), 50);
  assert.ok(healthIndex(2000) > healthIndex(5000));
});

test('healthIndex: a provider that often fails scores lower than a reliable one at the same speed', () => {
  assert.ok(healthIndex(1000, 0.2) < healthIndex(1000, 1));
  assert.equal(healthIndex(500, 0), 50);
});

test('healthLabel bands', () => {
  assert.deepEqual([95, 70, 40, 10].map(healthLabel), ['Excellent', 'Good', 'Fair', 'Slow']);
});

test('only servers with a playable direct stream are listed', () => {
  const out = buildServerOptions([
    s('a', { resolveMs: 500 }),
    s('b', { isFallbackEmbed: true }),
    { url: '', format: 'hls', serverId: 'c' },
    { url: 'https://x.test/y.m3u8', format: 'hls' }
  ]);
  assert.deepEqual(out.map(o => o.serverId), ['a']);
});

test('audio tracks: languages in the file plus other listed languages; none named is one track', () => {
  const [multi, plain] = buildServerOptions([
    s('multi', { languages: ['Hindi', 'English'], audios: [{ label: 'Tamil', language: 'ta', url: 'u' }, { label: 'hindi', language: 'hi', url: 'u2' }], resolveMs: 400 }),
    s('plain', { resolveMs: 900 })
  ]);
  assert.equal(multi.audioTracks, 3);
  assert.deepEqual(multi.audioLanguages, ['Hindi', 'English', 'Tamil']);
  assert.equal(plain.audioTracks, 1);
  assert.deepEqual(plain.audioLanguages, []);
});

test('qualities: deduped, tallest first, from height, quality and renditions', () => {
  const [o] = buildServerOptions([
    s('a', { height: 1080, quality: '1080p', qualities: [{ quality: '720p', url: 'u' }, { quality: '1080p', url: 'v' }, { quality: '4K', url: 'w' }] })
  ]);
  assert.deepEqual(o.qualities, ['4K', '1080p', '720p']);
});

test('qualities: unnamed labels are deduped case-insensitively', () => {
  const [o] = buildServerOptions([
    s('a', { quality: 'Auto', qualities: [{ quality: 'auto', url: 'u' }, { quality: ' AUTO ', url: 'v' }, { quality: 'Source', url: 'w' }] })
  ]);
  assert.deepEqual(o.qualities, ['Auto', 'Source']);
});

test('one row per server: its sharpest, then fastest, link; best health first; one recommended', () => {
  const out = buildServerOptions([
    s('slow', { resolveMs: 9000, height: 1080 }),
    s('fast', { resolveMs: 600, height: 720 }),
    s('fast', { url: 'https://fast.test/b.m3u8', resolveMs: 700, height: 1080 })
  ], 'slow');
  assert.deepEqual(out.map(o => o.serverId), ['fast', 'slow']);
  assert.equal(out[0].resolveMs, 700);
  assert.deepEqual(out[0].qualities, ['1080p']);
  assert.deepEqual(out.map(o => o.playing), [false, true]);
  assert.deepEqual(out.map(o => o.recommended), [true, false]);
});

test('a single server is not "recommended" (there is no choice)', () => {
  assert.equal(buildServerOptions([s('a', { resolveMs: 500 })])[0].recommended, false);
});

test('learned success rate lowers a flaky provider below a steadier, slightly slower one', () => {
  const out = buildServerOptions([s('flaky', { resolveMs: 700 }), s('steady', { resolveMs: 1500 })], undefined, { flaky: 0.1, steady: 1 });
  assert.equal(out[0].serverId, 'steady');
});
