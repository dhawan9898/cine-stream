import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMasterPlaylist } from './flixeo.ts';

const page = (fhd: boolean) => `<script>
  window.video = {"id":1234,"name":"Inception"};
  window.masterPlaylist = {
      params: {
          'token': 'abc123DEF',
          'expires': '1794400000',
          'asn': '',
      },
      url: 'https://vixsrc.to/playlist/1234?b=1',
  }
  window.canPlayFHD = ${fhd}
</script>`;

test('the stream address is read from the player page', () => {
  assert.equal(parseMasterPlaylist(page(true)), 'https://vixsrc.to/playlist/1234?b=1&token=abc123DEF&expires=1794400000&h=1');
  assert.equal(parseMasterPlaylist(page(false)), 'https://vixsrc.to/playlist/1234?b=1&token=abc123DEF&expires=1794400000');
});

test('a page without a playlist (challenge page, layout change) gives nothing', () => {
  assert.equal(parseMasterPlaylist('<title>Just a moment...</title>'), null);
  assert.equal(parseMasterPlaylist("window.masterPlaylist = { url: 'https://vixsrc.to/playlist/1' }"), null, 'no token');
});

test('FlixeoExtractor exposes embedUrl, sets User-Agent header, and records traceNote on HTTP errors', async () => {
  const { FlixeoExtractor } = await import('./flixeo.ts');
  const { setTraceSink } = await import('../core/trace.ts');
  const ext = new FlixeoExtractor();
  assert.equal(ext.embedUrl({ id: 550, type: 'movie' }), 'https://vixsrc.to/movie/550');
  assert.equal(ext.embedUrl({ id: 1399, type: 'tv', season: 2, episode: 3 }), 'https://vixsrc.to/tv/1399/2/3');

  (ext as unknown as { httpGet: () => Promise<string> }).httpGet = async () => page(true);
  const stream = await ext.extract({ id: 1234, type: 'movie' });
  assert.ok(stream?.headers?.['User-Agent']);

  const notes: string[] = [];
  setTraceSink((id, note) => { if (id === 'flixeo') notes.push(note); });
  try {
    (ext as unknown as { httpGet: () => Promise<string> }).httpGet = async () => { throw new Error('HTTP 502'); };
    assert.equal(await ext.extract({ id: 1234, type: 'movie' }), null);
    assert.deepEqual(notes, ['HTTP 502']);
  } finally {
    setTraceSink(null);
  }
});
