// kunaiPorts.test.ts - The page and payload parsing of the providers ported from Kunai in 4.2.0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FileSunExtractor, filesunCaptions, filesunPlaylist } from './filesun.ts';
import { VidBoltExtractor, vidboltWatchPage } from './vidbolt.ts';
import { BaseExtractor, NotJsonError } from './base.ts';
import { HttpError } from '../core/http.ts';
import { restingNote, restingSeconds, setTraceSink } from '../core/trace.ts';

test('FileSuN: takes the player playlist only from its own CDN', () => {
  assert.equal(filesunPlaylist(`player.setup({ sources: [{ file: "https://a1.vmpx.online/hls/x/master.m3u8" }] })`), 'https://a1.vmpx.online/hls/x/master.m3u8');
  assert.equal(filesunPlaylist(`sources: [{file:'https://evil.example/x.m3u8'}]`), undefined);
  assert.equal(filesunPlaylist(`sources: [{file:'http://a1.vmpx.online/x.m3u8'}]`), undefined);
});

test('FileSuN: caption tracks from vidmoly only', () => {
  const html = `var baseTracks = [{file: "https://srt.vidmoly.me/a/en.vtt", label: "English", kind: "captions"}, {file: "https://x.example/b.vtt", label: "X", kind: "captions"}, {file: "https://srt.vidmoly.me/t.jpg", kind: "thumbnails"}];`;
  assert.deepEqual(filesunCaptions(html), [{ url: 'https://srt.vidmoly.me/a/en.vtt', lang: 'English', label: 'English' }]);
});

test('FileSuN: falls back to originalTitle, catches HttpError/NotJsonError with traceNote, and sends User-Agent', async () => {
  const ext = new FileSunExtractor();
  const calls: string[] = [];
  let probedHeaders: Record<string, string> | undefined;
  (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
    calls.push(u);
    if (u.includes('title=English')) return JSON.stringify({ found: false, embeds: [] });
    if (u.includes('title=Original')) return JSON.stringify({ found: true, embeds: [{ name: 'FileSuN', url: 'https://embedsun.cc/embed-abc123.html' }] });
    return `player.setup({ sources: [{ file: "https://a1.vmpx.online/hls/x/master.m3u8" }] })`;
  };
  (ext as unknown as { probe: (s: { headers?: Record<string, string> }) => Promise<boolean> }).probe = async s => {
    probedHeaders = s.headers;
    return true;
  };
  const stream = await ext.extract({ id: 1, type: 'movie', title: 'English', originalTitle: 'Original', year: 2024 });
  assert.equal(stream?.url, 'https://a1.vmpx.online/hls/x/master.m3u8');
  assert.ok(Boolean(probedHeaders?.['User-Agent']), 'User-Agent included in playback headers');
  assert.ok(calls.some(c => c.includes('title=Original')));

  const notes: string[] = [];
  setTraceSink((id, n) => { if (id === 'filesun') notes.push(n); });
  try {
    (ext as unknown as { httpGet: () => Promise<string> }).httpGet = async () => { throw new HttpError(404); };
    assert.equal(await ext.extract({ id: 1, type: 'movie', title: 'X', year: 2024 }), null);
    (ext as unknown as { httpGet: () => Promise<string> }).httpGet = async () => { throw new NotJsonError('pal.hls.lol', '<html>'); };
    assert.equal(await ext.extract({ id: 1, type: 'movie', title: 'X', year: 2024 }), null);
    assert.equal(notes.length, 2);
  } finally { setTraceSink(null); }
});

test('VidBolt: player page per title', () => {
  assert.equal(vidboltWatchPage('movie', 550), 'https://vidbolt.pro/embed/movie/550');
  assert.equal(vidboltWatchPage('tv', 1399, 2, 3), 'https://vidbolt.pro/embed/tv/1399/2/3');
});

test('VidBolt: edgeChallenge returns embed, HttpError returns null with traceNote, steps capped to 3, requires https', async () => {
  const ext = new VidBoltExtractor();
  ext.applyConfig({ mainUrl: 'https://vb.test/' });
  (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
    if (u.includes('/embed/')) return '';
    throw new HttpError(403, true, true);
  };
  const emb = await ext.extract({ id: 550, type: 'movie' });
  assert.equal(emb?.isFallbackEmbed, true);
  assert.equal(emb?.url, 'https://vb.test/embed/movie/550');

  const notes: string[] = [];
  setTraceSink((id, n) => { if (id === 'vidbolt') notes.push(n); });
  try {
    (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
      if (u.includes('/embed/')) return '';
      throw new HttpError(500);
    };
    assert.equal(await ext.extract({ id: 550, type: 'movie' }), null);
    assert.ok(notes.some(n => n.includes('500')));

    let resolveCalls = 0;
    (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
      if (u.includes('/embed/')) return `<script>window.__vbTok="tok_12345678"</script>`;
      resolveCalls++;
      return JSON.stringify({ stream: { server: `s${resolveCalls}`, sources: [{ url: 'http://insecure/x.m3u8' }] } });
    };
    assert.equal(await ext.extract({ id: 550, type: 'movie' }), null);
    assert.equal(resolveCalls, 3, 'capped at MAX_SERVER_STEPS = 3');
  } finally { setTraceSink(null); }
});

test('trace: a resting note carries its seconds back to the benchmark', () => {
  assert.equal(restingSeconds(`nothing: ${restingNote('api', 41_200)}`), 42);
  assert.equal(restingSeconds('nothing: lane: no sources'), null);
});
void BaseExtractor;
