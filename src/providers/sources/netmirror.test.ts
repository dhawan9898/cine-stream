// netmirror.test.ts - NetMirror's answer parsing and title matching, without the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isTeaserPlaylist, mobilePlaylist, apiBaseFromToken, episodeIdOf, matchingHits, numberIn, ottOrder, playableLink, postFits, seasonIdOf, splitDubMarker, splitLanguages, titleKey } from './netmirror.ts';
import { httpsOrigin, originFromToken, otherCookies, sessionExpiresAt, tokenIssuedMs, usableSession, SESSION_TTL_MS } from './netmirrorSession.ts';

test('NetMirror: discovery token names a plain https API host', () => {
  assert.equal(apiBaseFromToken(btoa('https://tv.imgcdn.kim/')), 'https://tv.imgcdn.kim');
  assert.equal(apiBaseFromToken(btoa('https://tv.example.cc/newtv')), 'https://tv.example.cc');
  assert.equal(apiBaseFromToken(btoa('http://tv.example.cc')), null);
  assert.equal(apiBaseFromToken(btoa('javascript:alert(1)')), null);
  assert.equal(apiBaseFromToken('%%%'), null);
  assert.equal(apiBaseFromToken(undefined), null);
});

test('NetMirror: only exact title hits count, original title too', () => {
  const answer = { searchResult: [
    { id: 1, t: 'Kalki 2898 AD (Hindi)' }, { id: 2, t: 'Kalki 2898-AD' }, { id: '3', t: 'Pushpa: The Rule' }, { id: 2, t: 'Kalki 2898 AD' }
  ] };
  assert.deepEqual(matchingHits(answer, ['Kalki 2898 AD']), [{ id: '1', language: 'Hindi' }, { id: '2' }]);
  assert.deepEqual(matchingHits(answer, ['Pushpa 2', 'Pushpa: The Rule']), [{ id: '3' }]);
  assert.deepEqual(matchingHits({ searchResult: [{ id: 9, t: 'Kalki 2898 AD (Director Cut)' }] }, ['Kalki 2898 AD']), [], 'only a language counts as a dub marker');
  assert.deepEqual(matchingHits(undefined, ['x']), []);
  assert.equal(titleKey('Fast & Furious'), titleKey('Fast and Furious'));
  assert.equal(titleKey('Amélie'), 'amelie');
});

test('NetMirror: a post fits by kind and year', () => {
  const movie = { title: 'Salaar', year: '2023' };
  const series = { title: 'Mirzapur', year: 2018, season: [{ s: 'Season 1', id: 'a' }, { s: 'Season 2', id: 'b' }] };
  assert.ok(postFits(movie, 'movie', 2023));
  assert.ok(postFits(movie, 'movie', 2024));
  assert.ok(!postFits(movie, 'movie', 2019));
  assert.ok(!postFits(movie, 'tv'));
  assert.ok(postFits(series, 'tv', 2018));
  assert.ok(postFits({ title: 'x' }, 'movie', 2020), 'no year on the post: kind decides');
  assert.equal(seasonIdOf(series, 2), 'b');
  assert.equal(seasonIdOf(series, 3), undefined);
});

test('NetMirror: episode by number', () => {
  const rows = [{ id: 'e1', ep: 'E1' }, { id: 'e2', ep: 'E2' }, { id: 'e10', ep: '10' }];
  assert.equal(episodeIdOf(rows, 2), 'e2');
  assert.equal(episodeIdOf(rows, 10), 'e10');
  assert.equal(episodeIdOf(rows, 3), undefined);
  assert.equal(numberIn('Season 12'), 12);
  assert.equal(numberIn(undefined), undefined);
});

test('NetMirror: the verification wall and the teaser stand-in are not streams', () => {
  assert.deepEqual(playableLink({ status: 'ok', video_link: 'https://cdn.x/hls/123.m3u8?in=abc', referer: 'https://net.x/' }), { url: 'https://cdn.x/hls/123.m3u8?in=abc', referer: 'https://net.x/' });
  assert.deepEqual(playableLink({ status: 'ok', video_link: '//cdn.x/a.m3u8' }), { url: 'https://cdn.x/a.m3u8', referer: undefined });
  assert.equal(playableLink({ status: 'otp', video_link: 'https://cdn.x/a.m3u8' }), null);
  assert.equal(playableLink({ status: 'ok', video_link: 'https://cdn.x/hls/220884.m3u8' }), null);
  assert.equal(playableLink({ status: 'ok', video_link: 'javascript:x' }), null);
  assert.equal(playableLink(undefined), null);
});

test('NetMirror: Hotstar first for Indian titles, Netflix first otherwise', () => {
  assert.deepEqual(ottOrder('te'), ['hs', 'pv', 'nf']);
  assert.deepEqual(ottOrder('en'), ['nf', 'pv', 'hs']);
  assert.deepEqual(ottOrder(undefined), ['nf', 'pv', 'hs']);
});

// The Netflix catalog's answer for "Salaar" on 2026-12-21: each dub is its own title.
const SALAAR_NF = { searchResult: [
  { id: '81754782', t: 'Salaar (English)' }, { id: '81754779', t: 'Salaar (Tamil)' }, { id: '81727155', t: 'Salaar (Telugu )' },
  { id: '81754780', t: 'Salaar (Malayalam)' }, { id: '81754781', t: 'Salaar (Kannada)' }
] };

test('NetMirror: dubs listed as titles become one film with audio choices', () => {
  assert.deepEqual(splitDubMarker('Salaar (Telugu )'), { title: 'Salaar', language: 'Telugu' });
  assert.deepEqual(splitDubMarker('Salaar: Part 1 - Ceasefire'), { title: 'Salaar: Part 1 - Ceasefire' });
  const hits = matchingHits(SALAAR_NF, ['Salaar']);
  assert.equal(hits.length, 5);
  const split = splitLanguages(hits, 'Telugu')!;
  assert.deepEqual(split.main, { id: '81727155', language: 'Telugu' });
  assert.deepEqual(split.others.map(h => h.language), ['English', 'Tamil', 'Malayalam', 'Kannada']);
  assert.equal(splitLanguages(hits, 'Hindi')!.main.language, 'English', 'no dub in the wanted language: the first');
  assert.deepEqual(splitLanguages([{ id: 'a' }, { id: 'b' }], 'Telugu'), { main: { id: 'a' }, others: [] });
  assert.equal(splitLanguages([], 'Telugu'), null);
});

test('NetMirror: the mobile playlist gives renditions best first and captions, never the teaser', () => {
  const answer = [{
    sources: [
      { file: '/hls/81727155.m3u8?q=480p&in=abc', label: 'Low HD' },
      { file: 'https://s1.cdn.x/files/81727155/1080p/1080p.m3u8?in=abc', label: 'Full HD' },
      { file: '//s1.cdn.x/files/220884/720p/720p.m3u8', label: 'Mid HD' }
    ],
    tracks: [{ file: '//s1.cdn.x/subs/81727155/eng.vtt', label: 'English', kind: 'captions' }, { file: 'https://s1.cdn.x/t.jpg', kind: 'thumbnails' }]
  }];
  const pl = mobilePlaylist(answer, 'https://net89.cc')!;
  assert.equal(pl.url, 'https://s1.cdn.x/files/81727155/1080p/1080p.m3u8?in=abc');
  assert.deepEqual(pl.qualities!.map(q => q.quality), ['1080p', '480p']);
  assert.equal(pl.qualities![1].url, 'https://net89.cc/hls/81727155.m3u8?q=480p&in=abc');
  assert.deepEqual(pl.subtitles, [{ url: 'https://s1.cdn.x/subs/81727155/eng.vtt', lang: 'English', label: 'English' }]);
  assert.equal(mobilePlaylist([{ sources: [{ file: 'https://x/files/220884/1080p.m3u8' }] }], 'https://net89.cc'), null);
  assert.equal(mobilePlaylist({}, 'https://net89.cc'), null);
});

test('NetMirror: the teaser playlist is recognised', () => {
  assert.ok(isTeaserPlaylist('#EXTM3U\nhttps://s0022.freecdn4.top/s21.freecdn4.top/files/220884/1080p/1080p.m3u8?in=unknown::su::t'));
  assert.ok(!isTeaserPlaylist('#EXTM3U\nhttps://s1.cdn.x/files/81727155/1080p/1080p.m3u8'));
});

test('NetMirror session: well-formed, unexpired, never a failed check', () => {
  const now = 1_766_300_000_000;
  const ok = { origin: 'https://net89.cc', token: 'abc::def', userAgent: 'UA', at: now - 1000 };
  assert.deepEqual(usableSession(ok, now), ok);
  assert.equal(usableSession({ ...ok, at: now - SESSION_TTL_MS - 1 }, now), null);
  assert.equal(usableSession({ ...ok, token: 'x::99' }, now), null, 'the site marks a failed check with ::99');
  assert.equal(usableSession({ ...ok, token: 'a; other=1' }, now), null, 'no cookie injection');
  assert.equal(usableSession({ ...ok, origin: 'http://net89.cc' }, now), null);
  assert.equal(usableSession({ ...ok, origin: 'https://net89.cc/path' }, now), null);
  assert.equal(usableSession(null, now), null);
  // A token the site issued long ago is not made young by our record of it.
  const issued = Math.floor((now - SESSION_TTL_MS - 5000) / 1000);
  assert.equal(tokenIssuedMs(`a::b::${issued}`), issued * 1000);
  assert.equal(usableSession({ ...ok, token: `a::b::${issued}` }, now), null);
  assert.equal(sessionExpiresAt(ok), ok.at + SESSION_TTL_MS);
  assert.equal(originFromToken(btoa('https://net89.cc/mobile/home?app=1')), 'https://net89.cc');
  assert.equal(originFromToken(btoa('http://net89.cc')), null);
});

test('NetMirror session: the site that set the cookie, and its other cookies', () => {
  // The check on net89.cc hands the viewer on to the current domain; the session is that site's.
  assert.equal(httpsOrigin('https://net11.cc'), 'https://net11.cc');
  assert.equal(httpsOrigin('https://net11.cc/home?x=1'), 'https://net11.cc');
  assert.equal(httpsOrigin('http://net11.cc'), null);
  assert.equal(httpsOrigin(undefined), null);
  assert.equal(otherCookies('t_hash_t=abc::1; cf_clearance=Xy_z.1-2; hd=on; ott=nf; user_token=9'), 'cf_clearance=Xy_z.1-2; user_token=9');
  assert.equal(otherCookies('bad cookie=1; a=b, c=d; ok=1'), 'ok=1');
  assert.equal(otherCookies(undefined), '');
  const now = 1_766_300_000_000;
  const ok = { origin: 'https://net11.cc', token: 'abc::def', userAgent: 'UA', at: now - 1000, siteCookies: 'cf_clearance=x' };
  assert.deepEqual(usableSession(ok, now), ok);
  assert.equal(usableSession({ ...ok, siteCookies: 'a=1\r\nX: y' }, now), null, 'no header injection');
});

test('NetMirror fixes: season-filtered episodeIdOf, multi-word dub markers, date-string year extraction, and lowercased cookie names', async () => {
  const multiSeasonEps = [{ id: 's1e1', ep: 'E1', s: 'S1' }, { id: 's2e1', ep: 'E1', s: 'S2' }];
  assert.equal(episodeIdOf(multiSeasonEps, 1, 2), 's2e1');
  assert.equal(episodeIdOf(multiSeasonEps, 1, 3), undefined);

  assert.deepEqual(splitDubMarker('Salaar (Hindi Dubbed)'), { title: 'Salaar', language: 'Hindi' });
  assert.deepEqual(splitDubMarker('Salaar (Director Cut)'), { title: 'Salaar (Director Cut)' });

  const datePost = { title: 'Salaar', year: '12 Mar 2023' };
  assert.ok(postFits(datePost, 'movie', 2023));
  assert.ok(!postFits(datePost, 'movie', 2019));

  assert.equal(otherCookies('T_HASH_T=abc; HD=on; OTT=nf; cf_clearance=val 123'), 'cf_clearance=val 123');

  const { NetMirrorSource } = await import('./netmirror.ts');
  const { HttpError } = await import('../core/http.ts');
  const src = new NetMirrorSource();
  let searchCalls = 0;
  (src as unknown as { httpGet: (u: string) => Promise<string> }).httpGet = async (u: string) => {
    if (u.includes('mobiledetects.com') || u.includes('mobiledetect.app') || u.includes('mobidetect.art')) throw new Error('down');
    if (u.includes('mobidetect.cc')) return JSON.stringify({ token_hash: btoa('https://tv.fast.test') });
    if (u.includes('/newtv/search.php')) {
      searchCalls++;
      throw new HttpError(403, true, false);
    }
    throw new Error('unexpected ' + u);
  };
  await src.extractAll({ id: 1, type: 'movie', title: 'Test' });
  const callsAfterFirst = searchCalls;
  assert.ok(callsAfterFirst >= 1);
  // Cooldown prevents spamming 3 more catalog requests on next title
  await src.extractAll({ id: 2, type: 'movie', title: 'Test 2' });
  assert.equal(searchCalls, callsAfterFirst);
});
