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
