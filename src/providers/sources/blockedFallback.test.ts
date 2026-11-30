// When a site's firewall refuses the plain request, Flixeo, Movy and VidRock hand their page to the WebView
// sniffer (a real browser on the phone) when the refusal is a browser challenge; a plain block page
// or any other failure still gives nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BaseExtractor } from './base.ts';
import { FlixeoExtractor } from './flixeo.ts';
import { MovyExtractor, movyWatchPage } from './movy.ts';
import { VidRockExtractor, vidrockWatchPage } from './vidrock.ts';
import { HttpError } from '../core/http.ts';

type Get = (url: string) => Promise<string>;
function stubGet(fn: Get) {
  const proto = BaseExtractor.prototype as unknown as { httpGet: Get };
  const original = proto.httpGet;
  proto.httpGet = fn;
  return () => { proto.httpGet = original; };
}

test('Flixeo behind a firewall challenge offers its page to the sniffer', async () => {
  const restore = stubGet(async () => { throw new HttpError(403, true, true); });
  try {
    const s = await new FlixeoExtractor().extract({ id: 550, type: 'movie' });
    assert.equal(s?.isFallbackEmbed, true);
    assert.equal(s?.url, 'https://vixsrc.to/movie/550');
    const tv = await new FlixeoExtractor().extract({ id: 66732, type: 'tv', season: 2, episode: 3 });
    assert.equal(tv?.url, 'https://vixsrc.to/tv/66732/2/3');
  } finally { restore(); }
});

test('Flixeo gives nothing on a block page or an ordinary error, and plays a playlist it can read', async () => {
  for (const err of [new HttpError(500), new HttpError(403, true, false)]) {
    const r = stubGet(async () => { throw err; });
    try { assert.equal(await new FlixeoExtractor().extract({ id: 550, type: 'movie' }), null); } finally { r(); }
  }
  let restore: () => void;
  restore = stubGet(async () => `<script>window.masterPlaylist = { params: { 'token': 'T', 'expires': '9' }, url: 'https://cdn.example/playlist/1?b=1' }</script>`);
  try {
    const s = await new FlixeoExtractor().extract({ id: 550, type: 'movie' });
    assert.equal(s?.isFallbackEmbed, undefined);
    assert.equal(s?.url, 'https://cdn.example/playlist/1?b=1&token=T&expires=9');
  } finally { restore(); }
});

test('Movy behind a browser challenge offers movy.sx\'s player page, asking the API once', async () => {
  let calls = 0;
  const restore = stubGet(async () => { calls++; throw new HttpError(403, true, true); });
  try {
    const s = await new MovyExtractor().extract({ id: 1550, type: 'tv', season: 1, episode: 2, title: 'X' });
    assert.equal(s?.isFallbackEmbed, true);
    assert.equal(s?.url, 'https://www.movy.sx/tv/1550/1/2?play=true');
    assert.equal(calls, 1);
  } finally { restore(); }
  assert.equal(movyWatchPage('movie', 550), 'https://www.movy.sx/movie/550?play=true');
});

test('Movy gives nothing on a plain block page or an ordinary error', async () => {
  for (const err of [new HttpError(403, true, false), new HttpError(502)]) {
    const restore = stubGet(async () => { throw err; });
    try { assert.equal(await new MovyExtractor().extract({ id: 2550, type: 'movie', title: 'Y' }), null); } finally { restore(); }
  }
});

test('VidRock behind a browser challenge offers its player page; other failures still throw', async () => {
  let restore = stubGet(async () => { throw new HttpError(403, true, true); });
  try {
    const s = await new VidRockExtractor().extract({ id: 66732, type: 'tv', season: 2, episode: 5 });
    assert.equal(s?.isFallbackEmbed, true);
    assert.equal(s?.url, 'https://vidrock.net/tv/66732/2/5');
  } finally { restore(); }
  assert.equal(vidrockWatchPage('movie', 550), 'https://vidrock.net/movie/550');
  for (const err of [new HttpError(403, true, false), new HttpError(500)]) {
    restore = stubGet(async () => { throw err; });
    try { await assert.rejects(new VidRockExtractor().extract({ id: 550, type: 'movie' })); } finally { restore(); }
  }
});
