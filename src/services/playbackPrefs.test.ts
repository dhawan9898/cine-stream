// playbackPrefs.test.ts - The start audio: Telugu for Indian titles, English for others, the viewer's choice first.
import test from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); }
};

const { audioLanguageFor, defaultAudioLanguage, mayUseOtherSourceAudio, pickAudio } = await import('./playbackPrefs.ts');

test('Auto audio: Telugu for Indian titles, English for Hollywood and everything else', () => {
  for (const lang of ['te', 'hi', 'ta', 'ml', 'kn', 'TE']) assert.equal(defaultAudioLanguage(lang), 'te', lang);
  for (const lang of ['en', 'ko', 'ja', 'es', '', undefined]) assert.equal(defaultAudioLanguage(lang), 'en', String(lang));
});

test('the viewer\'s Preferred Audio wins over the default', () => {
  assert.equal(audioLanguageFor('hi', 'te'), 'hi');
  assert.equal(audioLanguageFor('', 'ta'), 'te');
  assert.equal(audioLanguageFor('', 'en'), 'en');
});

test('only the Telugu default (or a chosen language) may switch to another provider\'s release', () => {
  assert.equal(mayUseOtherSourceAudio('', 'te'), true);
  assert.equal(mayUseOtherSourceAudio('', 'en'), false);
  assert.equal(mayUseOtherSourceAudio('', 'ko'), false);
  assert.equal(mayUseOtherSourceAudio('ta', 'en'), true);
});

test('a Hindi title starts on its Telugu track; a Korean one stays on the best stream without English', () => {
  const hindi = {
    url: 'https://a.test/hi.m3u8', format: 'hls' as const, languages: ['Hindi'],
    audios: [{ label: 'Hindi', language: 'Hindi', url: 'https://a.test/hi.m3u8' }, { label: 'Telugu', language: 'Telugu', url: 'https://b.test/te.m3u8', otherSource: true }]
  };
  assert.equal(pickAudio(hindi, audioLanguageFor('', 'hi'), { allowOtherSource: mayUseOtherSourceAudio('', 'hi') }).url, 'https://b.test/te.m3u8');
  const korean = {
    url: 'https://a.test/ko.m3u8', format: 'hls' as const, languages: ['Korean'],
    audios: [{ label: 'English', language: 'English', url: 'https://c.test/en.m3u8', otherSource: true }]
  };
  assert.equal(pickAudio(korean, audioLanguageFor('', 'ko'), { allowOtherSource: mayUseOtherSourceAudio('', 'ko') }).url, 'https://a.test/ko.m3u8');
});
