import test from 'node:test';
import assert from 'node:assert/strict';

process.env.VITE_TMDB_API_KEY = 'test-tmdb-key';
const { languagesFromLabel, qualityFromLabel, StremioAddonSource } = await import('./stremioAddon.ts');
const { parseProviderConfig } = await import('../core/providerConfig.ts');

test('languagesFromLabel detects Indian regional languages, Korean, and English dub tags', () => {
  assert.deepEqual(languagesFromLabel('Kalki 2898-AD [Telugu + Hindi] 1080p'), ['Telugu', 'Hindi']);
  assert.deepEqual(languagesFromLabel('తెలుగు 4K HDR'), ['Telugu']);
  assert.deepEqual(languagesFromLabel('தமிழ் 1080p'), ['Tamil']);
  assert.deepEqual(languagesFromLabel('മലയാളം WEB-DL'), ['Malayalam']);
  assert.deepEqual(languagesFromLabel('Squid Game S01E01 [Korean / Eng Dub] 1080p'), ['English', 'Korean']);
  assert.deepEqual(languagesFromLabel('한국어 720p'), ['Korean']);
});

test('qualityFromLabel normalizes 4K/UHD/2K/p labels', () => {
  assert.equal(qualityFromLabel('Film 4K WEB-DL'), '2160p');
  assert.equal(qualityFromLabel('Film UHD'), '2160p');
  assert.equal(qualityFromLabel('Film 1080p BluRay'), '1080p');
  assert.equal(qualityFromLabel('Film 720p'), '720p');
  assert.equal(qualityFromLabel('Film'), undefined);
});

test('parseProviderConfig validates stremioAddons (https-only, language codes)', () => {
  const cfg = parseProviderConfig({
    version: 4,
    stremioAddons: [
      { id: 'einthusan-addon', name: 'Einthusan', manifestUrl: 'https://addon.example.com/manifest.json', languages: ['te', 'ta', 'hi', 'ko', 'BAD'] },
      { id: 'http-bad', name: 'Bad', manifestUrl: 'http://insecure.example.com/manifest.json' }
    ]
  });
  assert.ok(cfg);
  assert.equal(cfg.stremioAddons?.length, 1);
  assert.deepEqual(cfg.stremioAddons?.[0].languages, ['te', 'ta', 'hi', 'ko']);
});

test('StremioAddonSource filters torrents, http links, CAM prints, and keeps proxyHeaders + subs', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/external_ids')) {
      return new Response(JSON.stringify({ imdb_id: 'tt10919420' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (url === 'https://addon.example.com/stream/series/tt10919420%3A1%3A2.json') {
      return new Response(JSON.stringify({
        streams: [
          { name: 'CAM 720p', title: 'Hindi HDCAM', url: 'https://cdn.example.com/cam.m3u8' },
          { name: 'Torrent', infoHash: 'deadbeef', url: 'https://cdn.example.com/t.mp4' },
          { name: 'HTTP', url: 'http://cdn.example.com/plain.mp4' },
          {
            name: 'HD 1080p',
            title: 'Squid Game S01E02 Korean Eng Dub 1080p WEB-DL',
            url: 'https://cdn.example.com/s01e02.m3u8',
            behaviorHints: { proxyHeaders: { request: { Referer: 'https://cdn.example.com/', Host: 'evil.example' } } },
            subtitles: [{ url: 'https://subs.example.com/en.vtt', lang: 'en' }]
          }
        ]
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  try {
    const src = new StremioAddonSource({
      id: 'my-addon',
      name: 'MyAddon',
      manifestUrl: 'https://addon.example.com/manifest.json',
      languages: ['ko', 'en', 'te']
    });
    const out = await src.extractAll({ id: 93405, type: 'tv', season: 1, episode: 2, title: 'Squid Game' });
    assert.equal(out.length, 1);
    assert.equal(out[0].url, 'https://cdn.example.com/s01e02.m3u8');
    assert.equal(out[0].format, 'hls');
    assert.equal(out[0].quality, '1080p');
    assert.deepEqual(out[0].languages, ['English', 'Korean']);
    assert.deepEqual(out[0].headers, { Referer: 'https://cdn.example.com/' });
    assert.equal(out[0].subtitles?.length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});
