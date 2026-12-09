import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_CATEGORIES, GENRES, LANGUAGES, categorySource, categorySupports, genreCategoryForId, getCategory } from './categories.ts';

test('category keys are unique and every one can be looked up', () => {
  const keys = ALL_CATEGORIES.map(c => c.key);
  assert.equal(new Set(keys).size, keys.length);
  for (const c of ALL_CATEGORIES) assert.equal(getCategory(c.key), c);
  assert.equal(getCategory('nope'), undefined);
});

test('every category supports at least one kind of title', () => {
  for (const c of ALL_CATEGORIES) assert.equal(categorySupports(c, 'all'), true, c.key);
});

test('movie-only and TV-only genres are not offered for the other kind', () => {
  const horror = getCategory('horror')!, kids = getCategory('kids')!, comedy = getCategory('comedy')!;
  assert.equal(categorySupports(horror, 'tv'), false);
  assert.equal(categorySupports(horror, 'movie'), true);
  assert.equal(categorySupports(kids, 'movie'), false);
  assert.equal(categorySupports(comedy, 'tv'), true);
});

test('TMDB genre ids map back to a genre, and unknown ids map to nothing', () => {
  assert.equal(genreCategoryForId(28)?.key, 'action');
  assert.equal(genreCategoryForId(10759)?.key, 'action');
  assert.equal(genreCategoryForId(878)?.key, 'scifi');
  assert.equal(genreCategoryForId(-1), undefined);
});

test('languages carry a language code and are not genres', () => {
  for (const l of LANGUAGES) assert.match(l.language ?? '', /^[a-z]{2}$/);
  for (const g of GENRES) assert.equal(g.language, undefined);
});

test('source keys and titles reflect the type filter and language', () => {
  const action = getCategory('action')!, te = getCategory('lang-te')!;
  assert.equal(categorySource(action, 'movie').title, 'Action Movies');
  assert.equal(categorySource(action, 'tv').title, 'Action TV Shows');
  assert.equal(categorySource(action).title, 'Action');
  assert.equal(categorySource(te).title, 'Telugu Movies & Shows');
  const both = categorySource(action, 'all', { language: te });
  assert.equal(both.title, 'Telugu Action');
  assert.notEqual(both.key, categorySource(action, 'all').key);
  assert.deepEqual(both.category, { key: 'action', filter: 'all' });
});

test('a type the category does not have loads an empty list without a request', async () => {
  const horror = getCategory('horror')!;
  assert.deepEqual(await categorySource(horror, 'tv').load(1, 'popularity.desc'), []);
});
