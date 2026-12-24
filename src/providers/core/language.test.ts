import test from 'node:test';
import assert from 'node:assert/strict';
import { languageName, languagesIn } from './language.ts';

test('languageName recognizes codes, prefixes, and full names without false-matching arbitrary 2-letter tokens', () => {
  assert.equal(languageName('te'), 'Telugu');
  assert.equal(languageName('te-IN'), 'Telugu');
  assert.equal(languageName('hi dub'), 'Hindi');
  assert.equal(languageName('1 - Telugu'), 'Telugu');
  assert.equal(languageName('Original Telugu'), 'Telugu');
  assert.equal(languageName('English (HI)'), 'English');
  assert.equal(languageName('CC (HI)'), undefined);
  assert.equal(languageName('SDH - HI'), undefined);
  assert.equal(languageName('Movie (Mr. Right)'), undefined);
  assert.equal(languageName('Audio (PA)'), undefined);
});

test('languagesIn extracts release languages while ignoring the film title', () => {
  assert.deepEqual(languagesIn('Kalki 2898 AD (2024) Telugu + Hindi HDRip', 'Kalki 2898 AD'), ['Telugu', 'Hindi']);
  assert.deepEqual(languagesIn('English Vinglish (2012) Hindi', 'English Vinglish'), ['Hindi']);
});
