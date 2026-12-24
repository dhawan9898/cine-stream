// Shared source helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { byQualityDesc, formatOf, isPreviewClip, setBounded, titlePath, toSubtitles, unlessAborted } from './common.ts';

test('titlePath: movie and episode paths', () => {
  assert.equal(titlePath({ id: 550, type: 'movie' }), 'movie/550');
  assert.equal(titlePath({ id: 66732, type: 'tv', season: 2, episode: 3 }), 'tv/66732/2/3');
  assert.equal(titlePath({ id: 66732, type: 'tv' }), 'tv/66732/1/1');
});

test('isPreviewClip: previews, trailers, teasers and samples with bounded tokens, not films', () => {
  assert.equal(isPreviewClip('https://cdn/x/preview.m3u8'), true);
  assert.equal(isPreviewClip('https://cdn/x_trailer/index.m3u8'), true);
  assert.equal(isPreviewClip('https://cdn/trailers/clip.mp4'), true);
  assert.equal(isPreviewClip('https://cdn/movie-trailer.mp4'), true);
  assert.equal(isPreviewClip('https://cdn/teaser/index.m3u8'), true);
  assert.equal(isPreviewClip('https://cdn/sample.mp4'), true);
  assert.equal(isPreviewClip('https://cdn/film/master.m3u8'), false);
  assert.equal(isPreviewClip('https://cdn/the-sampler-2024/master.m3u8'), false);
});

test('formatOf: recognizes mkv, webm, and m3u8 hint', () => {
  assert.equal(formatOf('https://cdn/video.mkv?t=1'), 'mp4');
  assert.equal(formatOf('https://cdn/video.webm'), 'mp4');
  assert.equal(formatOf('https://cdn/stream', 'm3u8'), 'hls');
  assert.equal(formatOf('https://cdn/stream.mpd'), 'dash');
});

test('byQualityDesc: best first', () => {
  const rows = [{ quality: '360' }, { quality: '4K' }, { quality: '1080p' }, {}];
  assert.deepEqual(rows.sort(byQualityDesc).map(r => r.quality), ['4K', '1080p', '360', undefined]);
});

test('setBounded: keeps the newest entries, a rewrite counts as new', () => {
  const m = new Map<number, string>();
  for (let i = 1; i <= 4; i++) setBounded(m, i, String(i), 3);
  assert.deepEqual([...m.keys()], [2, 3, 4]);
  setBounded(m, 2, 'again', 3);
  setBounded(m, 5, '5', 3);
  assert.deepEqual([...m.keys()], [4, 2, 5]);
});

test('toSubtitles: normalizes //, allows case-insensitive http(s), deduplicates by URL', () => {
  assert.deepEqual(toSubtitles([
    { url: 'HTTPS://s/a.vtt' },
    { url: 'HTTPS://s/a.vtt', label: 'Duplicate' },
    { file: '//s/b.vtt', language: 'English' },
    { url: '/relative.vtt' }
  ]), [
    { url: 'HTTPS://s/a.vtt', lang: 'und', label: 'Subtitle' },
    { url: 'https://s/b.vtt', lang: 'English', label: 'English' }
  ]);
});

test('unlessAborted: stops waiting on abort without cancelling the shared work', async () => {
  let finished = false;
  const work = new Promise<string | null>(r => setTimeout(() => { finished = true; r('done'); }, 30));
  const ctl = new AbortController();
  const waiting = unlessAborted(work, ctl.signal);
  ctl.abort();
  assert.equal(await waiting, null);
  assert.equal(await unlessAborted(work), 'done');
  assert.equal(finished, true);
});
