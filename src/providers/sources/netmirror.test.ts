// netmirror.test.ts - NetMirror's answer parsing and title matching, without the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apiBaseFromToken, episodeIdOf, matchingHits, numberIn, ottOrder, playableLink, postFits, seasonIdOf, titleKey } from './netmirror.ts';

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
  assert.deepEqual(matchingHits(answer, ['Kalki 2898 AD']), ['2']);
  assert.deepEqual(matchingHits(answer, ['Pushpa 2', 'Pushpa: The Rule']), ['3']);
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
