import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => { mem.set(k, v); },
  removeItem: (k: string) => { mem.delete(k); }
};
const { languageCodeOf, rememberAudioChoice, rememberSubtitleChoice } = await import('./playerChoices.ts');
const { getUserPreferences } = await import('./historyService.ts');

beforeEach(() => mem.clear());

test('languageCodeOf: one known language only', () => {
  assert.equal(languageCodeOf('Telugu'), 'te');
  assert.equal(languageCodeOf('hindi dubbed'), 'hi');
  assert.equal(languageCodeOf('Hindi + Telugu'), undefined);
  assert.equal(languageCodeOf('Track 2'), undefined);
  assert.equal(languageCodeOf(null), undefined);
});

test('an audio pick becomes the preferred audio; an unknown label changes nothing', () => {
  rememberAudioChoice('Tamil');
  assert.equal(getUserPreferences().audioLanguage, 'ta');
  rememberAudioChoice('Track 3');
  assert.equal(getUserPreferences().audioLanguage, 'ta');
});

test('a subtitle pick is kept, and Off is kept too', () => {
  rememberSubtitleChoice('English');
  assert.equal(getUserPreferences().subtitleLanguage, 'en');
  rememberSubtitleChoice(null);
  assert.equal(getUserPreferences().subtitleLanguage, '');
});
