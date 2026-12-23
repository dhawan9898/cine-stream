import { test } from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeFullFilm, matchScore, namesFilm, uploadLanguage, type Film, type Upload } from './youtubeMatch.ts';

const up = (title: string, minutes = 150, description = ''): Upload => ({ videoId: 'abcdefghijk', title, minutes, description });
const sarrainodu: Film = { id: 1, titles: ['Sarrainodu', 'సరైనోడు'], year: 2016, runtime: 160, people: ['Allu Arjun', 'Rakul Preet Singh', 'Boyapati Srinu'] };

// Titles as the channels write them (read from YouTube, December 2026).
test('finds the film name in real upload titles', () => {
  const yes: Array<[string, string]> = [
    ['Sarrainodu (4K ULTRA HD) Full Hindi Dubbed Movie | Allu Arjun, Rakul Preet Singh, Catherine Tresa', 'Sarrainodu'],
    ['Ajay Devgan Ki Romantic Comedy Movie DE DE PYAAR DE | Full Movie (4K) | Tabu, Rakul Preet Singh', 'De De Pyaar De'],
    ['Rohit Shetty Ki Superhit COMEDY MOVIE | Golmaal - Fun Unlimited (HD) | Ajay Devgan, Arshad Warsi', 'Golmaal: Fun Unlimited'],
    ['Comedy Movie Golmaal Fun Unlimited | Arshad Warsi - Sharman Joshi', 'Golmaal: Fun Unlimited'],
    ['हार्ट अटैक (Heart Attack) - साउथ रोमांटिक कॉमेडी हिंदी डब्ड मूवी इन 4K ULTRA HD | अदा शर्मा', 'Heart Attack'],
    ['बॉबी देओल, प्रियंका और बिपाशा की सुपरहिट फिल्म | BARSAAT | Full Movie (HD) | Bobby Deol', 'Barsaat'],
    ['Bhagam Bhag Full Comedy Movie- Akshay Kumar, Govinda, Jacky Shroff', 'Bhagam Bhag'],
    ['KGF Chapter 1 Full Movie | Yash', 'K.G.F: Chapter 1'],
    ['సరైనోడు Full Movie', 'సరైనోడు'],
    ['Movie 43 | Full Comedy Movie', 'Movie 43']
  ];
  for (const [title, name] of yes) assert.ok(namesFilm(title, name), `${name} in ${title}`);
  const no: Array<[string, string]> = [
    ['WELCOME BACK | Full Movie (4K) | Nana Patekar, Anil Kapoor', 'Welcome'],
    ['Phir Hera Pheri Full Movie | Akshay Kumar', 'Hera Pheri'],
    ['Heart Attack 2 (Gunde Jaari Gallanthayyinde) Hindi Dubbed Full Movie | Nithin', 'Heart Attack'],
    ['Golmaal Returns Full Movie | Ajay Devgn', 'Golmaal'],
    ['Khaleja Full Movie | Mahesh Babu', 'Sarrainodu']
  ];
  for (const [title, name] of no) assert.ok(!namesFilm(title, name), `${name} not in ${title}`);
});

test('clips, songs, collections and short uploads are not films', () => {
  assert.ok(looksLikeFullFilm(up('Sarrainodu Full Movie')));
  assert.ok(looksLikeFullFilm(up('Izzat Ki Roti (4K) Full Hindi Movie | Sunny Deol | 90s Action Movies')));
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

test('without a name or year, only a length that fits to the minute counts', () => {
  assert.ok(matchScore(up('Sarrainodu Full Movie', 160), sarrainodu) > 0);
  assert.equal(matchScore(up('Don Full Movie', 166), { id: 78, titles: ['Don'], runtime: 166, people: [] }), 0, 'too short a name');
});

test('namesakes are told apart by cast', () => {
  const don78: Film = { id: 78, titles: ['Don'], year: 1978, runtime: 166, people: ['Amitabh Bachchan', 'Zeenat Aman'] };
  const don06: Film = { id: 6, titles: ['Don'], year: 2006, runtime: 168, people: ['Shah Rukh Khan', 'Priyanka Chopra'] };
  const upload = up('Don Full Movie | Amitabh Bachchan', 165);
  assert.ok(matchScore(upload, don78) > 0);
  assert.equal(matchScore(upload, don06), 0);
});
