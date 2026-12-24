// regionalSources.test.ts - Page and answer parsing of the Indian-language sources added in 4.3.0
// (Moviezwap, MoviesDrive + HubCloud, Allmovieland, MovieBox), on the shapes their sites served on 2026-12-21.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileLink, parseFiles, parseSearch, releasesFor, searchWord } from './moviezwap.ts';
import { archiveFiles, hubCloudLink, postsFor } from './moviesdrive.ts';
import { generatorUrl, isHubCloudPage, pixeldrainFiles } from './hubcloud.ts';
import { languageServers, parseTitlePage, playerConfig, resultPages } from './allmovieland.ts';
import { splitTitle, titlesFor } from './moviebox.ts';

test('Moviezwap: search word, releases per language, files and the expiring link', () => {
  assert.equal(searchWord('Salaar: Part 1 – Ceasefire'), 'salaar');
  assert.equal(searchWord('The Family Man'), 'family');
  const html = `<div class='mylist'><a href='/movie/Salaar:-Cease-Fire-Part-1-(2023)-Telugu.html'>Salaar: Cease Fire Part 1 (2023) Telugu [Original HDRip] </a></div>
    <a href='/movie/Salaar-(2023)-Tamil.html'>Salaar: Cease Fire Part 1 (2023) Tamil [PreDVDRip]</a>
    <a href='/movie/Salaar-Hindi.html'>Salaar: Cease Fire Part 1 (2023) Hindi [HDRip]</a>
    <a href='/movie/Bheemadevarapally-(2023)-Telugu.html'>Bheemadevarapally Branchi (2023) Telugu [HDRip]</a>`;
  const hits = parseSearch(html);
  assert.equal(hits.length, 4);
  assert.deepEqual(hits[0], { path: '/movie/Salaar:-Cease-Fire-Part-1-(2023)-Telugu.html', title: 'Salaar: Cease Fire Part 1', year: 2023, language: 'Telugu', label: 'Salaar: Cease Fire Part 1 (2023) Telugu [Original HDRip]' });
  const releases = releasesFor(hits, { title: 'Salaar: Part 1 – Ceasefire', year: 2023 });
  assert.deepEqual(releases.map(r => r.language), ['Telugu', 'Hindi'], 'the theatre print (PreDVDRip) and the other film are left out');
  assert.deepEqual(releasesFor(hits, { title: 'Salaar: Part 1 – Ceasefire', year: 2019 }), [], 'another year is another film');

  const page = `<a href='/dwload.php?file=66790'>Salaar-(2023)-Telugu-HDRip-320p-HQ.mp4</a>
    <a href='/dwload.php?file=66792'>Salaar-(2023)-Telugu-HDRip-720p-HQ.mp4</a>
    <a href='/dwload.php?file=66791'>Salaar-(2023)-Telugu-HDRip-480p-HQ.mp4</a>
    <a href='/extlinks_66793.html'>Salaar-(2023)-Telugu-HDRip-1080p-HQ.mkv</a>`;
  assert.deepEqual(parseFiles(page).map(f => `${f.id}:${f.size}`), ['66792:720p', '66791:480p', '66790:320p']);
  assert.equal(fileLink(`<a href='https://10g1.moviezzwaphd.xyz/Telugu (2023) Movies/Salaar-720p-HQ.mp4?st=abc&e=1797933770'>`),
    'https://10g1.moviezzwaphd.xyz/Telugu%20(2023)%20Movies/Salaar-720p-HQ.mp4?st=abc&e=1797933770');
  assert.equal(fileLink(`<a href='http://x.example/a.mp4'>`), null);
});

test('MoviesDrive: exact IMDb match, files best for a phone first, HubCloud links', () => {
  const answer = { hits: [
    { document: { imdb_id: 'tt13927994', permalink: '/salaar-part-1-ceasefire-2023/', post_title: 'Salaar: Part 1 - Ceasefire (2023) DSNP WEB-DL [Hindi (DD5.1) & MULTI] 480p | 720p | 1080p' } },
    { document: { imdb_id: 'tt0000001', permalink: '/other/', post_title: 'Salaar Other (2023)' } },
    { document: { imdb_id: 'tt13927994', permalink: '/salaar-cam/', post_title: 'Salaar (2023) HDCAM' } }
  ] };
  assert.deepEqual(postsFor(answer, 'tt13927994').map(p => p.permalink), ['/salaar-part-1-ceasefire-2023/']);

  const page = `<h5>Salaar (2023) [ Hindi, Telugu, Tamil ] 720p WEB-DL</h5><a href="https://mdrive.lol/archive/4567/" target="_blank">720p [1.2GB]</a>
    <h5>Salaar 1080p WEB-DL x264</h5><a href="https://mdrive.lol/archive/4570/">1080p [2.5GB]</a>
    <h5>Salaar 1080p</h5><a href="https://mdrive.lol/archive/4572/">1080p [4.2GB]</a>
    <h5>Salaar NF WEB-DL AV1 1080p</h5><a href="https://hubcloud.ist/drive/search-recover.php?from_ac=x&amp;q=y">1080p [1.1GB]</a>
    <h5>4K</h5><a href="https://mdrive.lol/archive/4574/"><span>2160p 4K [16GB]</span></a>`;
  const files = archiveFiles(page);
  assert.deepEqual(files.map(f => `${f.quality} ${f.sizeGb}`), ['1080p 2.5', '720p 1.2'], 'too big, AV1 and 4K files are left out');
  assert.deepEqual(files[1].languages, ['Hindi', 'Telugu', 'Tamil']);
  assert.equal(hubCloudLink(`<a href="https://moviesdrives.mov/">x</a><a href="https://hubcloud.mov/drive/8r_sp0hc87fjvf_" target="_blank">`), 'https://hubcloud.mov/drive/8r_sp0hc87fjvf_');
});

test('HubCloud: generator page, then the pixeldrain file', () => {
  assert.ok(isHubCloudPage('https://hubcloud.mov/drive/wv1p8jyjcdtfoib'));
  assert.ok(isHubCloudPage('https://hubcloud.ist/drive/search-recover.php?from_ac=x'));
  assert.ok(!isHubCloudPage('https://hubcloud.mov/drive/admin/x'));
  assert.ok(!isHubCloudPage('https://evil.example/drive/abc'));
  assert.equal(generatorUrl(`var url = 'https://gamerxyt.com/hubcloud.php?host=hubcloud&id=wv1&token=abc='`), 'https://gamerxyt.com/hubcloud.php?host=hubcloud&id=wv1&token=abc=');
  assert.equal(generatorUrl(`var x = atob(atob('${btoa(btoa('https://gen.example/h.php?id=1'))}'))`), 'https://gen.example/h.php?id=1');
  assert.equal(generatorUrl('nothing'), null);
  assert.deepEqual(pixeldrainFiles(`<a href="https://pixeldrain.dev/u/negn6f" id="pxl-1">PixelServer</a><a href="https://hubcloud.mov/gpq/x">10Gbps</a>`), ['https://pixeldrain.dev/api/file/negn6f']);
});

test('Allmovieland: result pages, the title page, the player config and language servers', () => {
  const results = `<a href="https://allmovieland.art/4944-salaar-part-1-ceasefire.html">x</a><a href="https://allmovieland.art/10050-campus-beats.html">y</a><a href="https://evil.example/1-salaar.html">z</a>`;
  assert.deepEqual(resultPages(results, 'https://allmovieland.art', 'Salaar: Part 1 – Ceasefire'), ['https://allmovieland.art/4944-salaar-part-1-ceasefire.html']);
  const page = `const IndStreamPlayerConfigs = { width: 610, height: 370, id: 'IndStreamPlayer', src: 'tt13927994', tr: false };
    const AwsIndStreamDomain = 'https://luxki440das.com/';
    <iframe data-src="https://www.youtube.com/embed/4GPvYMKtrtI" class="lazyload"></iframe>
    <iframe data-src="https://watch.gxplayer.xyz/watch?v=FZY4S8T9" class="lazyload" frameborder="0"></iframe>`;
  assert.deepEqual(parseTitlePage(page), { imdb: 'tt13927994', player: 'https://luxki440das.com', embed: 'https://watch.gxplayer.xyz/watch?v=FZY4S8T9' });
  assert.deepEqual(playerConfig(`<script>let pc = new Playerjs({"id":"p","file":"\\/playlist\\/abc.txt","key":"k123","playlist":1});</script>`), { file: '/playlist/abc.txt', key: 'k123' });
  assert.equal(playerConfig('<script>nothing</script>'), null);
  assert.deepEqual(languageServers([{ title: 'Hindi', file: '~a' }, { title: 'Tamil', file: '~b' }, { title: 'x' }]), [{ language: 'Hindi', file: '~a' }, { language: 'Tamil', file: '~b' }]);
  const series = [{ id: '1', folder: [{ episode: '2', folder: [{ title: 'Telugu', file: '~e' }] }] }];
  assert.deepEqual(languageServers(series, 1, 2), [{ language: 'Telugu', file: '~e' }]);
  assert.deepEqual(languageServers(series, 1, 3), []);
});

test('MovieBox: each dub is its own title', () => {
  assert.deepEqual(splitTitle('Salaar [Telugu]'), { title: 'Salaar', language: 'Telugu' });
  assert.deepEqual(splitTitle('Mirzapur [Hindi] S1-S3'), { title: 'Mirzapur', language: 'Hindi' });
  assert.deepEqual(splitTitle('Salaar'), { title: 'Salaar', language: 'Original' });
  const items = [
    { subjectId: '1', title: 'Salaar: Part 1 – Ceasefire', releaseDate: '2023-12-22' },
    { subjectId: '2', title: 'Salaar: Part 1 – Ceasefire [Hindi]', releaseDate: '2023-12-22' },
    { subjectId: '3', title: 'Salaar: Part 1 – Ceasefire [Hindi]', releaseDate: '2023-12-22' },
    { subjectId: '4', title: 'Something Else [Hindi]', releaseDate: '2023-01-01' }
  ];
  assert.deepEqual(titlesFor(items, { type: 'movie', title: 'Salaar: Part 1 – Ceasefire', year: 2023 }).map(t => `${t.id}:${t.language}`), ['1:Original', '2:Hindi']);
});

test('Allmovieland: 1-char tokens, lazyload attr order, numeric episode matching, fallback title match, NotJsonError, and cache', async () => {
  assert.deepEqual(resultPages(`<a href="https://allmovieland.art/10-f1.html">F1</a>`, 'https://allmovieland.art', 'F1'), ['https://allmovieland.art/10-f1.html']);
  assert.deepEqual(resultPages(`<a href='https://allmovieland.art/11-x.html'>X</a>`, 'https://allmovieland.art', 'X'), ['https://allmovieland.art/11-x.html']);
  const reversed = `<iframe class="lazyload foo" data-src='https://watch.gxplayer.xyz/watch?v=REV'></iframe>`;
  assert.equal(parseTitlePage(reversed).embed, 'https://watch.gxplayer.xyz/watch?v=REV');
  const paddedSeries = [{ id: '01', folder: [{ episode: '02', folder: [{ title: 'Hindi', file: '~h' }] }] }];
  assert.deepEqual(languageServers(paddedSeries, 1, 2), [{ language: 'Hindi', file: '~h' }]);

  const { AllmovielandExtractor } = await import('./allmovieland.ts');
  const { NotJsonError } = await import('./base.ts');
  const { TtlStore } = await import('../core/ttlStore.ts');
  TtlStore.clearAll();

  const ext = new AllmovielandExtractor();
  let searches = 0;
  (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
    if (u.includes('do=search')) {
      searches++;
      if (u.includes('Kantara')) return `<a href="https://allmovieland.art/99-kantara-a-legend.html">Kantara</a>`;
      return '';
    }
    if (u.endsWith('/99-kantara-a-legend.html')) {
      return `<h1>Kantara (2022)</h1><script>const AwsIndStreamDomain = 'https://player.test/';</script><iframe class="lazyload" data-src="https://embed.test/k"></iframe>`;
    }
    if (u.includes('/play/')) return `<script>let pc = {"file":"/list.json","key":"k1","playlist":1};</script>`;
    if (u.endsWith('/list.json')) return '<html>Blocked</html>';
    throw new Error('unexpected ' + u);
  };
  // Without IMDb id (tmdbId with no key/network), fallback matches by title+year and originalTitle; embed still returns, and second call hits TtlStore cache.
  const out1 = await ext.extractAll({ id: 987654321, type: 'movie', title: 'English Title', originalTitle: 'Kantara', year: 2022 });
  assert.equal(out1.length, 1);
  assert.equal(out1[0].url, 'https://embed.test/k');
  assert.equal(searches, 2);
  await ext.extractAll({ id: 987654321, type: 'movie', title: 'English Title', originalTitle: 'Kantara', year: 2022 });
  assert.equal(searches, 2, 'cached in TtlStore');

  await assert.rejects(
    (ext as unknown as { languages: (p: string, u: string, i: string, params: unknown) => Promise<unknown> }).languages('https://player.test', 'https://allmovieland.art/99.html', 'tt123', { id: 1, type: 'movie' }),
    (e: unknown) => e instanceof NotJsonError
  );
});

test('MovieBox: splitTitle metadata, theater-print filtering, no detail call, originalTitle fallback, rendition probe fallback, and NotJsonError', async () => {
  assert.deepEqual(splitTitle('Salaar [Hindi] (2023)'), { title: 'Salaar', language: 'Hindi' });
  assert.deepEqual(splitTitle('Mirzapur [Hindi] Season 1'), { title: 'Mirzapur', language: 'Hindi' });
  assert.deepEqual(splitTitle('Mirzapur (2018) [Hindi]'), { title: 'Mirzapur', language: 'Hindi' });
  const camItems = [
    { subjectId: '1', title: 'Pushpa 2 [Hindi] HDCAM', releaseDate: '2024-12-05' },
    { subjectId: '2', title: 'Pushpa 2 [Hindi]', releaseDate: '2024-12-05' }
  ];
  assert.deepEqual(titlesFor(camItems, { type: 'movie', title: 'Pushpa 2', year: 2024 }).map(t => t.id), ['2']);

  const { MovieBoxExtractor } = await import('./moviebox.ts');
  const { NotJsonError } = await import('./base.ts');
  const ext = new MovieBoxExtractor();
  const urls: string[] = [];
  (ext as unknown as { httpPostJson: (u: string, b: { keyword: string }) => Promise<string> }).httpPostJson = async (u, b) => {
    urls.push(u);
    if (b.keyword === 'English Alias') return JSON.stringify({ data: { items: [] } });
    return JSON.stringify({ data: { items: [{ subjectId: '10', title: 'Original Film [Hindi]', releaseDate: '2024-01-01' }] } });
  };
  (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
    urls.push(u);
    if (u.includes('/subject/detail')) throw new Error('subject/detail should not be called');
    if (u.includes('/subject/download')) {
      return JSON.stringify({ data: { downloads: [{ url: 'https://cdn.test/1080.mp4', resolution: 1080 }, { url: 'https://cdn.test/720.mp4', resolution: 720 }] } });
    }
    throw new Error('unexpected ' + u);
  };
  (ext as unknown as { probe: (s: { url: string }) => Promise<boolean> }).probe = async s => s.url.includes('720.mp4');

  const stream = await ext.extract({ id: 501, type: 'movie', title: 'English Alias', originalTitle: 'Original Film', year: 2024 });
  assert.equal(stream?.url, 'https://cdn.test/720.mp4');
  assert.equal(stream?.quality, '720p');
  assert.ok(!urls.some(u => u.includes('/subject/detail')));

  (ext as unknown as { httpPostJson: () => Promise<string> }).httpPostJson = async () => '<html>Cloudflare</html>';
  await assert.rejects(ext.extract({ id: 502, type: 'movie', title: 'Test' }), (e: unknown) => e instanceof NotJsonError);
});

test('MoviesDrive & HubCloud: fallback title match, quotes, /archives/, generator variants, and rendition probe fallback', async () => {
  const noImdbAnswer = { hits: [{ document: { permalink: '/kalki-2024/', post_title: 'Kalki 2898 AD (2024) WEB-DL Hindi 1080p' } }] };
  assert.deepEqual(postsFor(noImdbAnswer, null, { title: 'Kalki 2898 AD', year: 2024 }).map(p => p.permalink), ['/kalki-2024/']);
  const sqHtml = `<h5>720p [1.4GB] Telugu</h5><a href='https://mdrive.lol/archives/999'>Download</a>`;
  assert.deepEqual(archiveFiles(sqHtml), [{ url: 'https://mdrive.lol/archives/999', quality: '720p', sizeGb: 1.4, languages: ['Telugu'] }]);
  assert.equal(hubCloudLink(`<a href='https://hubcloud.co.in/video/abc_123'>HC</a>`), 'https://hubcloud.co.in/video/abc_123');

  assert.equal(generatorUrl(`const url = 'https://gen.test/h.php?1'`), 'https://gen.test/h.php?1');
  assert.equal(generatorUrl(`window.location.href = "https://gen.test/h.php?2"`), 'https://gen.test/h.php?2');
  assert.equal(generatorUrl(`let x = atob('${btoa('https://gen.test/h.php?3')}')`), 'https://gen.test/h.php?3');
  assert.deepEqual(pixeldrainFiles(`<a href="https://pixeldrain.co.uk/u/AbC12">PX</a>`), ['https://pixeldrain.co.uk/api/file/AbC12']);
  assert.ok(isHubCloudPage('https://hubcloud.co.in/f/xyz_9'));
  assert.ok(isHubCloudPage('https://hubcloud.mov/video/xyz_9'));

  const { MoviesDriveExtractor } = await import('./moviesdrive.ts');
  const { setTraceSink } = await import('../core/trace.ts');
  const ext = new MoviesDriveExtractor();
  const notes: string[] = [];
  setTraceSink((id, note) => { if (id === 'moviesdrive') notes.push(note); });
  try {
    (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
      if (u.includes('/search.php')) {
        return JSON.stringify({ hits: [{ document: { permalink: '/post-1/', post_title: 'Fallback Film (2024) Hindi' } }] });
      }
      if (u.endsWith('/post-1/')) {
        return `<a href="https://hubcloud.mov/drive/f1080">1080p [2.0GB]</a><a href="https://hubcloud.mov/drive/f720">720p [1.0GB]</a>`;
      }
      if (u.endsWith('/drive/f1080')) return `let url = 'https://gen.test/g1080'`;
      if (u.endsWith('/drive/f720')) return `let url = 'https://gen.test/g720'`;
      if (u.endsWith('/g1080')) return `<a href="https://pixeldrain.dev/u/bad1080">P</a>`;
      if (u.endsWith('/g720')) return `<a href="https://pixeldrain.dev/u/good720">P</a>`;
      throw new Error('unexpected ' + u);
    };
    (ext as unknown as { probe: (s: { url: string }) => Promise<boolean> }).probe = async s => s.url.includes('good720');
    const stream = await ext.extract({ id: 777, type: 'movie', title: 'Fallback Film', year: 2024 });
    assert.equal(stream?.url, 'https://pixeldrain.dev/api/file/good720');
    assert.equal(stream?.quality, '720p');

    // Trace non-abort HTTP errors instead of swallowing as "no file on HubCloud"
    (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
      if (u.includes('/search.php')) return JSON.stringify({ hits: [{ document: { permalink: '/post-2/', post_title: 'Fallback Film (2024) Hindi' } }] });
      if (u.endsWith('/post-2/')) return `<a href="https://hubcloud.mov/drive/f1080">1080p [2.0GB]</a>`;
      throw new Error('HTTP 503');
    };
    await ext.extract({ id: 778, type: 'movie', title: 'Fallback Film', year: 2024 });
    assert.ok(notes.some(n => n.includes('HTTP 503')));
  } finally {
    setTraceSink(null);
  }
});

test('Moviezwap: stop-word searchWord, abort isolation, applyConfig clear, originalTitle fallback, and preview clip filtering', async () => {
  assert.equal(searchWord('Into the Wild'), 'wild');
  assert.equal(searchWord('For Your Eyes Only'), 'eyes');

  const { MoviezwapExtractor } = await import('./moviezwap.ts');
  const ext = new MoviezwapExtractor();
  let searchCalls = 0;
  let releaseSearch!: (v: string) => void;
  (ext as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
    if (u.includes('/search.php')) {
      searchCalls++;
      if (u.includes('q=alias')) return '';
      if (u.includes('q=kantara')) return `<a href='/movie/Kantara-(2022)-Telugu.html'>Kantara (2022) Telugu [HDRip]</a><a href='/movie/Kantara-(2022)-Tamil.html'>Kantara (2022) Tamil [HDRip]</a>`;
      return new Promise<string>(r => { releaseSearch = r; });
    }
    if (u.includes('Kantara-(2022)-Telugu')) return `<a href='/dwload.php?file=1'>Kantara-720p.mp4</a>`;
    if (u.includes('Kantara-(2022)-Tamil')) return `<a href='/dwload.php?file=2'>Kantara-720p.mp4</a>`;
    if (u.includes('file=1')) return `<a href='https://cdn.test/kantara-te.mp4'>dl</a>`;
    if (u.includes('file=2')) return `<a href='https://cdn.test/kantara_trailer.mp4'>dl</a>`;
    return '';
  };
  (ext as unknown as { probe: () => Promise<boolean> }).probe = async () => true;

  // Abort first caller while second waits on same shared search
  const ctl = new AbortController();
  const p1 = ext.extract({ id: 1, type: 'movie', title: 'Pending Film', year: 2024, signal: ctl.signal });
  const p2 = ext.extract({ id: 1, type: 'movie', title: 'Pending Film', year: 2024 });
  ctl.abort();
  assert.equal(await p1, null);
  releaseSearch(`<a href='/movie/Pending-Film-(2024)-Telugu.html'>Pending Film (2024) Telugu [HDRip]</a>`);
  // Wait for p2; resolves after download page (here empty -> null) without re-searching
  await p2;
  assert.equal(searchCalls, 1);

  ext.applyConfig({ mainUrl: 'https://www.moviezwap.test' });
  const stream = await ext.extract({ id: 2, type: 'movie', title: 'Alias', originalTitle: 'Kantara', year: 2022 });
  assert.equal(stream?.url, 'https://cdn.test/kantara-te.mp4');
  assert.deepEqual(stream?.audios?.map(a => a.url), ['https://cdn.test/kantara-te.mp4'], 'preview trailer filtered out of audios');
});
