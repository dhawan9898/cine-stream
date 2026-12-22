import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeFullFilm, matchScore, pickFilm, titleCandidates, uploadLanguage, type Film, type Upload } from './youtubeMatch.ts';

const up = (title: string, minutes = 150, description = ''): Upload => ({ videoId: 'abcdefghijk', title, minutes, description });
const sarrainodu: Film = { id: 1, titles: ['Sarrainodu', 'సరైనోడు'], year: 2016, runtime: 160, people: ['Allu Arjun', 'Rakul Preet Singh', 'Boyapati Srinu'] };

test('reads the film name out of common upload titles', () => {
  assert.equal(titleCandidates('Sarrainodu Full Hindi Dubbed Movie | Allu Arjun, Rakul Preet Singh')[0], 'Sarrainodu');
  assert.equal(titleCandidates('Khaleja Telugu Full Length Movie || Mahesh Babu, Anushka')[0], 'Khaleja');
  assert.equal(titleCandidates('Superhit Telugu Full Movie - Athadu (4K)')[0], 'Athadu');
  assert.ok(titleCandidates('Hindi Medium Full Movie | Irrfan Khan').includes('Hindi Medium'));
  assert.equal(titleCandidates('సరైనోడు Full Movie')[0], 'సరైనోడు');
});

test('clips, songs, collections and short uploads are not films', () => {
  assert.ok(looksLikeFullFilm(up('Sarrainodu Full Movie')));
  assert.ok(!looksLikeFullFilm(up('Sarrainodu Full Movie', 12)));
  for (const t of ['Sarrainodu Back To Back Scenes', 'Allu Arjun Hit Movies', 'Best Songs Jukebox', 'Sarrainodu Movie Part 2']) assert.ok(!looksLikeFullFilm(up(t)), t);
});

test('language: the dub first, never the subtitles, else the channel', () => {
  assert.equal(uploadLanguage('Sarrainodu Full Hindi Dubbed Movie', 'te'), 'hi');
  assert.equal(uploadLanguage('New Telugu Movie Dubbed In Hindi', 'hi'), 'hi');
  assert.equal(uploadLanguage('Khaleja Full Movie With English Subtitles', 'te'), 'te');
  assert.equal(uploadLanguage('Khaleja Telugu Full Movie', 'hi'), 'te');
});

test('a name match alone is not enough', () => {
  assert.equal(matchScore(up('Sarrainodu Full Movie'), sarrainodu), 0);
  assert.ok(matchScore(up('Sarrainodu Full Movie | Allu Arjun'), sarrainodu) > 0);
  assert.ok(matchScore(up('Sarrainodu (2016) Full Movie'), sarrainodu) > 0);
  assert.equal(matchScore(up('Sarrainodu Full Movie | Allu Arjun', 75), sarrainodu), 0, 'far too short');
  assert.equal(matchScore(up('Sarrainodu 2 Full Movie | Allu Arjun'), sarrainodu), 0, 'another title');
});

test('namesakes are told apart by cast, and a tie picks neither', () => {
  const don78: Film = { id: 78, titles: ['Don'], year: 1978, runtime: 166, people: ['Amitabh Bachchan', 'Zeenat Aman'] };
  const don06: Film = { id: 6, titles: ['Don'], year: 2006, runtime: 168, people: ['Shah Rukh Khan', 'Priyanka Chopra'] };
  assert.equal(pickFilm(up('Don Full Movie | Amitabh Bachchan', 165), [don06, don78])?.id, 78);
  assert.equal(pickFilm(up('Don Full Movie', 165), [don06, don78]), null);
  assert.equal(pickFilm(up('Don Full Movie | Amitabh Bachchan', 165), [don78, { ...don78, id: 79 }]), null);
});
