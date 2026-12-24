// flixhq.test.ts - FlixHQ (lobster's source), restored in 4.2.0: parsing of recorded markup, and the
// lookup with no decrypt service (every embed goes back to the registry to be sniffed). No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage ??= {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => { mem.set(k, v); },
  removeItem: (k: string) => { mem.delete(k); }
};
const flix = await import('./flixhq.ts');

const SEARCH_HTML = `
<div class="film_list-wrap">
<div class="flw-item">
  <div class="film-poster"><img data-src="https://img.test/p1.jpg" class="film-poster-img lazyload" title="Breaking Bad" alt="Breaking Bad">
  <a href="/tv/watch-breaking-bad-39506" class="film-poster-ahref flw-item-tip" title="Breaking Bad"><i class="fa fa-play"></i></a></div>
  <div class="film-detail"><h2 class="film-name"><a href="/tv/watch-breaking-bad-39506" title="Breaking Bad">Breaking Bad</a></h2>
  <div class="fd-infor"><span class="fdi-item">SS 5</span><span class="dot"></span><span class="fdi-item">EPS 9</span><span class="float-right fdi-type">TV</span></div></div>
</div>
<div class="flw-item">
  <div class="film-poster"><img data-src="https://img.test/p2.jpg" title="El Camino: A Breaking Bad Movie">
  <a href="/movie/watch-el-camino-a-breaking-bad-movie-39507" class="film-poster-ahref" title="El Camino: A Breaking Bad Movie"></a></div>
  <div class="film-detail"><div class="fd-infor"><span class="fdi-item">2019</span><span class="dot"></span><span class="fdi-item fdi-duration">122m</span></div></div>
</div>
<div class="flw-item"><a href="/movie/watch-tom-amp-jerry-1" title="Tom &amp; Jerry"></a><span class="fdi-item">2021</span></div>
</div>`;

test('FlixHQ search cards: id, kind, title (entities decoded), year when shown', () => {
  const r = flix.parseSearch(SEARCH_HTML);
  assert.deepEqual(r.map(x => [x.siteId, x.type, x.title, x.year]), [
    ['39506', 'tv', 'Breaking Bad', undefined],
    ['39507', 'movie', 'El Camino: A Breaking Bad Movie', 2019],
    ['1', 'movie', 'Tom & Jerry', 2021]
  ]);
  assert.equal(r[0].extra?.path, 'tv/watch-breaking-bad-39506');
  assert.equal(flix.searchSlug('Tom & Jerry: The Movie!'), 'tom-jerry-the-movie');
});

const SEASONS_HTML = `<div class="dropdown-menu"><a data-id="16078" class="dropdown-item ss-item" href="javascript:;">Season 1</a>
<a data-id="16079" class="dropdown-item ss-item" href="javascript:;">Season 2</a><a class="x" href="/tv/x-16080">Season 3</a></div>`;
const EPISODES_HTML = `<ul class="nav"><li class="nav-item"><a id="episode-111" data-id="111" class="nav-link eps-item" href="javascript:;" title="Eps 1: Pilot"><strong>Eps 1:</strong> Pilot</a></li>
<li class="nav-item"><a title="Eps 2: Cat's in the Bag..." class="nav-link eps-item" data-id="112" href="javascript:;">x</a></li></ul>`;
const TV_SERVERS_HTML = `<ul class="nav"><li class="nav-item"><a data-id="900" id="watch-900" class="nav-link link-item" title="Server UpCloud"><span>UpCloud</span></a></li>
<li class="nav-item"><a data-id="901" id="watch-901" class="nav-link link-item" title="Server Vidcloud"><span>Vidcloud</span></a></li>
<li class="nav-item"><a data-id="902" class="nav-link link-item" title="Server Voe"><span>Voe</span></a></li></ul>`;
const MOVIE_SERVERS_HTML = `<ul class="nav"><li class="nav-item"><a data-linkid="4829525" class="nav-link link-item" href="/watch-movie/watch-el-camino-39507.4829525" title="UpCloud"><span>UpCloud</span></a></li>
<li class="nav-item"><a class="nav-link link-item" href="/watch-movie/watch-el-camino-39507.4829526" title="Vidcloud"><span>Vidcloud</span></a></li></ul>`;

test('FlixHQ seasons, episodes and servers parse whatever the attribute order', () => {
  assert.deepEqual(flix.parseSeasons(SEASONS_HTML), { 1: '16078', 2: '16079', 3: '16080' });
  assert.deepEqual(flix.parseEpisodes(EPISODES_HTML), { 1: '111', 2: '112' });
  assert.deepEqual(flix.parseTvServers(TV_SERVERS_HTML).map(s => [s.id, s.name]), [['900', 'UpCloud'], ['901', 'Vidcloud'], ['902', 'Voe']]);
  assert.deepEqual(flix.parseMovieServers(MOVIE_SERVERS_HTML).map(s => [s.id, s.name]), [['4829525', 'UpCloud'], ['4829526', 'Vidcloud']]);
  assert.deepEqual(flix.orderServers(flix.parseTvServers(TV_SERVERS_HTML)).map(s => s.name), ['Vidcloud', 'UpCloud', 'Voe']);
});

test('FlixHQ search: a card badged as a theatre print is never a match', () => {
  const html = `<div class="flw-item"><div class="pick film-poster-quality">CAM</div><a href="/movie/watch-new-film-5" title="New Film"></a><span class="fdi-item">2026</span></div>
<div class="flw-item"><div class="pick film-poster-quality">HD</div><a href="/movie/watch-old-film-6" title="Old Film"></a><span class="fdi-item">2020</span></div>`;
  assert.deepEqual(flix.parseSearch(html).map(x => x.title), ['Old Film']);
});

type Get = (url: string) => Promise<string>;
function flixWith(get: Get) {
  const src = new flix.FlixHQSource();
  const requests: string[] = [];
  (src as unknown as { httpGet: Get }).httpGet = async (u: string) => { requests.push(u); return get(u); };
  (src as unknown as { httpPostJson: Get }).httpPostJson = async (u: string) => { throw new Error('no decrypt service may be called: ' + u); };
  return { src, requests };
}
const flixSite: Get = async u => {
  if (u.includes('/search/breaking-bad')) return SEARCH_HTML;
  if (u.endsWith('/ajax/v2/tv/seasons/39506')) return SEASONS_HTML;
  if (u.endsWith('/ajax/v2/season/episodes/16078')) return EPISODES_HTML;
  if (/\/ajax\/v2\/episode\/servers\/11[12]$/.test(u)) return TV_SERVERS_HTML;
  const src = u.match(/\/ajax\/episode\/sources\/(\d+)$/);
  if (src) return JSON.stringify({ type: 'iframe', link: `https://megacloud.test/embed-2/e-1/${src[1]}?z=` });
  throw new Error('unexpected ' + u);
};

test('FlixHQ: the embeds go back to the registry to be sniffed, best server first; a later episode skips search and seasons', async () => {
  const { src, requests } = flixWith(flixSite);
  const out = await src.extractAll({ id: 1396, type: 'tv', season: 1, episode: 1, title: 'Breaking Bad' });
  assert.ok(out.length >= 2 && out.every(s => s.isFallbackEmbed && s.serverId === 'flixhq2'));
  assert.equal(out[0].serverName, 'FlixHQ Vidcloud');
  assert.equal(out[0].url, 'https://megacloud.test/embed-2/e-1/901?z=');

  requests.length = 0;
  await src.extractAll({ id: 1396, type: 'tv', season: 1, episode: 2, title: 'Breaking Bad' });
  assert.ok(!requests.some(r => r.includes('/search/') || r.includes('/seasons/') || r.includes('/season/episodes/')), requests.join('\n'));
  assert.ok(requests.some(r => r.endsWith('/ajax/v2/episode/servers/112')));
});

test('FlixHQ: a title that is not on the site gives nothing (and is not searched again right away)', async () => {
  const { src, requests } = flixWith(async u => (u.includes('/search/') ? '<div class="film_list-wrap"></div>' : flixSite(u)));
  assert.deepEqual(await src.extractAll({ id: 77, type: 'movie', title: 'Not On The Site', year: 2001 }), []);
  const before = requests.length;
  await src.extractAll({ id: 77, type: 'movie', title: 'Not On The Site', year: 2001 });
  assert.equal(requests.length, before);
});

test('FlixHQ fixes: single quotes, title before href, nested season tags, mainUrl unchanged on empty mirror, and search error traceNote', async () => {
  const card = `<div class='flw-item'><a title='Reversed Film' href='/movie/watch-reversed-film-99'></a><span class='fdi-item'>2023</span></div>`;
  assert.deepEqual(flix.parseSearch(card).map(x => [x.siteId, x.title, x.year]), [['99', 'Reversed Film', 2023]]);

  const nestedSeasons = `<a data-id='123' href='javascript:;'><i></i><span>Season 4</span></a>`;
  assert.deepEqual(flix.parseSeasons(nestedSeasons), { 4: '123' });

  const { setTraceSink } = await import('../core/trace.ts');
  const notes: string[] = [];
  setTraceSink((id, note) => { if (id === 'flixhq2') notes.push(note); });
  try {
    const src = new flix.FlixHQSource();
    src.applyConfig({ mainUrl: 'https://primary.test', mirrors: ['https://mirror.test'] });
    (src as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async u => {
      if (u.startsWith('https://primary.test')) throw new Error('timeout');
      return '<div class="film_list-wrap"></div>';
    };
    await src.extractAll({ id: 88, type: 'movie', title: 'Empty Mirror Film', year: 2024 });
    assert.equal(src.mainUrl, 'https://primary.test', 'mainUrl must not mutate on empty results');

    const errSrc = new flix.FlixHQSource();
    (errSrc as unknown as { httpGet: () => Promise<string> }).httpGet = async () => { throw new Error('HTTP 503'); };
    await errSrc.extractAll({ id: 89, type: 'movie', title: 'Errored Film', year: 2024 });
    assert.ok(notes.some(n => n.includes('HTTP 503') && !n.includes('not on the site')));
  } finally {
    setTraceSink(null);
  }
});
