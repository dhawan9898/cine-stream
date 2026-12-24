import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseRelease, parseReleases, releasesOf, slugOf, streamLinks } from './movierulzSite.ts';

const SITE = 'https://www.5movierulz.test';

test('a release address gives title, year, language and post number', () => {
  assert.deepEqual(parseRelease(`${SITE}/kalki-2898-ad-2024-telugu/movie-watch-online-free-3222.html`), {
    url: `${SITE}/kalki-2898-ad-2024-telugu/movie-watch-online-free-3222.html`, id: 3222, name: 'kalki-2898-ad', year: 2024, language: 'Telugu'
  });
  const dubbed = parseRelease(`${SITE}/avengers-endgame-encore-2026-hdrip-telugu-dubbed-7752.html`);
  assert.deepEqual([dubbed?.name, dubbed?.year, dubbed?.language, dubbed?.id], ['avengers-endgame-encore', 2026, 'Telugu', 7752]);
  // The year is the last one in the address.
  assert.equal(parseRelease(`${SITE}/blade-runner-2049-2017-hindi/movie-watch-online-free-12.html`)?.name, 'blade-runner-2049');
  assert.equal(parseRelease(`${SITE}/category/telugu-movies-2024`), null);
});

test('a category page is read from its list only, in page order', () => {
  const html = `
    <a href="${SITE}/latest-2026-hdrip-tamil-9000.html">side box</a>
    <div id="list" class="films">
      <a href="${SITE}/amaran-2024-tamil/movie-watch-online-free-3731.html">Amaran</a>
      <a href="${SITE}/amaran-2024-tamil/movie-watch-online-free-3731.html"><img></a>
      <a href="${SITE}/other-2024-tamil/movie-watch-online-free-3720.html">Other</a>
    </div><div class="pagination"><a href="${SITE}/category/tamil-movies-2024/page/2">2</a></div>
    <a href="${SITE}/footer-2026-hdrip-hindi-9001.html">footer box</a>`;
  assert.deepEqual(parseReleases(html, true).map(r => r.id), [3731, 3720]);
  assert.equal(parseReleases(html).length, 4);
});

test('the releases of a title: one per language, same year, exact title first', () => {
  const all = [
    'pushpa-2-the-rule-reloaded-2024-telugu/movie-watch-online-free-4163',
    'pushpa-2-the-rule-reloaded-2024-hindi/movie-watch-online-free-4165',
    'pushpa-the-rise-2021-telugu/movie-watch-online-free-900',
    'amaran-2024-tamil/movie-watch-online-free-3731',
    'amaran-2024-telugu/movie-watch-online-free-3850',
    'amaran-2-2024-tamil/movie-watch-online-free-3999',
    'amaran-2010-tamil/movie-watch-online-free-11'
  ].map(p => parseRelease(`${SITE}/${p}.html`)!);
  assert.equal(slugOf('Pushpa 2: The Rule'), 'pushpa-2-the-rule');
  assert.deepEqual(releasesOf(all, 'Pushpa 2: The Rule', 2024).map(r => r.language), ['Telugu', 'Hindi']);
  assert.deepEqual(releasesOf(all, 'Amaran', 2024).map(r => r.id), [3731, 3850]);
  assert.deepEqual(releasesOf(all, 'Unknown Film', 2024), []);
});

test('player links come from the stream buttons, cleaned of stray line breaks', () => {
  const html = `
    <a href="https://ww7.vcdnlare.test/v/\rabc?sid=1&amp;t=hls" class="stream-link-btn" target="_blank">Watch</a>
    <a class="stream-link-btn" href="https://minochinos.test/f/xyz">Watch</a>
    <a href="${SITE}/category/telugu-featured">Telugu</a>`;
  assert.deepEqual(streamLinks(html), ['https://ww7.vcdnlare.test/v/abc?sid=1&t=hls', 'https://minochinos.test/f/xyz']);
});

test('a bare file name in a player page is not taken for the stream', async () => {
  const { discover } = await import('../core/streamDiscovery.ts');
  const page = '<title>Kalki 2898 AD (2024) Telugu HQ HDRip - 700MB - ESub.mp4</title><script>var src="https://cdn.test/v/master.m3u8";</script>';
  assert.deepEqual(discover(page, 'https://player.test/v/abc').streams.map(s => s.url), ['https://cdn.test/v/master.m3u8']);
});

test('releasesOf does not match Vikram to Vikram Vedha', () => {
  const hits = [
    parseRelease(`${SITE}/vikram-vedha-2022-hindi/movie-watch-online-free-501.html`)!,
    parseRelease(`${SITE}/vikram-2022-tamil/movie-watch-online-free-502.html`)!
  ];
  assert.deepEqual(releasesOf([hits[0]], 'Vikram', 2022), []);
  assert.deepEqual(releasesOf([hits[1]], 'Vikram Vedha', 2022), []);
  assert.deepEqual(releasesOf(hits, 'Vikram', 2022).map(r => r.id), [502]);
});

test('Movierulz: abort isolation in playerLinks, audio headers, preview clip filtering, and traceNote', async () => {
  const { MovierulzExtractor } = await import('./movierulz.ts');
  const { setTraceSink } = await import('../core/trace.ts');
  const ext = new MovierulzExtractor();
  ext.applyConfig({ mainUrl: 'https://www.5movierulz.test', mirrors: ['https://www.5movierulz.test'] });
  const notes: string[] = [];
  setTraceSink((id, note) => { if (id === 'movierulz') notes.push(note); });

  let releasePageFetch!: (v: string) => void;
  let pageFetches = 0;
  try {
    (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
      if (u === 'https://www.5movierulz.test/') return `<a href="https://www.5movierulz.test/category/telugu-movies-2024">Telugu</a>`;
      if (u.includes('/search_movies')) {
        return `<a href="https://www.5movierulz.test/kalki-2024-telugu/movie-watch-online-free-101.html">Te</a>
          <a href="https://www.5movierulz.test/kalki-2024-hindi/movie-watch-online-free-102.html">Hi</a>`;
      }
      if (u.includes('101.html')) {
        pageFetches++;
        return new Promise<string>(r => { releasePageFetch = r; });
      }
      if (u.includes('102.html')) {
        return `<a href="https://ww7.vcdnlare.test/v/hi" class="stream-link-btn">Watch</a>`;
      }
      if (u.includes('vcdnlare.test/v/te')) {
        return `<script>var s="https://cdn.test/te/master.m3u8";</script>`;
      }
      if (u.includes('vcdnlare.test/v/hi')) {
        return `<script>var s="https://cdn.test/hi/master_trailer.m3u8";</script>`;
      }
      throw new Error('HTTP 502');
    };
    (ext as unknown as { probe: () => Promise<boolean> }).probe = async () => true;

    const ctl = new AbortController();
    const p1 = ext.extract({ id: 1, type: 'movie', title: 'Kalki', year: 2024, language: 'te', signal: ctl.signal });
    const p2 = ext.extract({ id: 1, type: 'movie', title: 'Kalki', year: 2024, language: 'te' });
    await new Promise(r => setTimeout(r, 10));
    ctl.abort();
    assert.equal(await p1, null);
    releasePageFetch(`<a href="https://ww7.vcdnlare.test/v/te" class="stream-link-btn">Watch</a>`);
    const s2 = await p2;
    assert.equal(pageFetches, 1, 'playerLinks shared without abort poisoning');
    assert.equal(s2?.url, 'https://cdn.test/te/master.m3u8');
    assert.deepEqual(s2?.audios?.map(a => a.url), ['https://cdn.test/te/master.m3u8'], 'preview trailer filtered out');
    assert.equal(s2?.audios?.[0].headers?.Referer, 'https://ww7.vcdnlare.test/');

    ext.applyConfig({ mainUrl: 'https://www.5movierulz.test' });
    (ext as unknown as { httpGet: () => Promise<string> }).httpGet = async () => { throw new Error('HTTP 503'); };
    const fallback = await ext.extract({ id: 2, type: 'movie', title: 'Missing Film', year: 2024 });
    assert.equal(fallback?.isFallbackEmbed, true);
    assert.ok(notes.some(n => n.includes('site unreachable') || n.includes('HTTP 503')));
  } finally {
    setTraceSink(null);
  }
});
