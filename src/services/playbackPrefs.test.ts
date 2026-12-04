// playbackPrefs.test.ts - The start audio: Telugu for Indian titles, English for others, the viewer's choice first.
import test from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); }
};

const { audioLanguageFor, chooseStartAudio, defaultAudioLanguage } = await import('./playbackPrefs.ts');

test('Auto audio: Telugu for Indian titles, English for Hollywood and everything else', () => {
  for (const lang of ['te', 'hi', 'ta', 'ml', 'kn', 'TE']) assert.equal(defaultAudioLanguage(lang), 'te', lang);
  for (const lang of ['en', 'ko', 'ja', 'es', '', undefined]) assert.equal(defaultAudioLanguage(lang), 'en', String(lang));
});

test('the viewer\'s Preferred Audio wins over the default', () => {
  assert.equal(audioLanguageFor('hi', 'te'), 'hi');
  assert.equal(audioLanguageFor('', 'ta'), 'te');
  assert.equal(audioLanguageFor('', 'en'), 'en');
});

const hls = (url: string, extra: Record<string, unknown> = {}) => ({ url, format: 'hls' as const, ...extra });
const other = (language: string, url: string) => ({ label: language, language, url, otherSource: true });
const same = (language: string, url: string) => ({ label: language, language, url });

test('Hollywood title on a multi-audio file: stays on the file and asks the player for its English track', () => {
  const s = hls('https://a.test/master.m3u8', { languages: ['Hindi', 'English'] });
  const start = chooseStartAudio(s, '', 'en');
  assert.equal(start.url, s.url);
  assert.deepEqual(start.languages, ['en']);
});

test('Telugu film whose elected stream has no language label is not swapped for another source on a guess', () => {
  const s = hls('https://a.test/best.m3u8', { audios: [same('', 'https://a.test/best.m3u8'), other('Telugu', 'https://mr.test/te.m3u8')] });
  const start = chooseStartAudio(s, '', 'te');
  assert.equal(start.url, s.url);
  assert.deepEqual(start.languages, ['te']);
});

test('Telugu film whose elected stream is known to be Hindi switches to the Telugu release', () => {
  const s = hls('https://a.test/hi.m3u8', { languages: ['Hindi'], audios: [same('Hindi', 'https://a.test/hi.m3u8'), other('Telugu', 'https://mr.test/te.m3u8')] });
  assert.equal(chooseStartAudio(s, '', 'te').url, 'https://mr.test/te.m3u8');
});

test('Hindi film: Telugu when the release has it, else Hindi (the player is told both, in order)', () => {
  const withTe = hls('https://a.test/hi.m3u8', { languages: ['Hindi'], audios: [same('Hindi', 'https://a.test/hi.m3u8'), same('Telugu', 'https://a.test/te.m3u8')] });
  const a = chooseStartAudio(withTe, '', 'hi');
  assert.equal(a.url, 'https://a.test/te.m3u8');
  assert.deepEqual(a.languages, ['te', 'hi']);
  const multi = hls('https://a.test/master.m3u8', { languages: ['Hindi', 'Tamil'] });
  const b = chooseStartAudio(multi, '', 'hi');
  assert.equal(b.url, multi.url);
  assert.deepEqual(b.languages, ['hi']);
});

test('Korean film without an English release stays on the elected stream; English then Korean is asked of the player', () => {
  const s = hls('https://a.test/ko.m3u8', { audios: [same('', 'https://a.test/ko.m3u8'), other('English', 'https://c.test/en.m3u8')] });
  const start = chooseStartAudio(s, '', 'ko');
  assert.equal(start.url, s.url);
  assert.deepEqual(start.languages, ['en', 'ko']);
});

test('a language chosen in Settings is taken from another source; when none has it, the original language', () => {
  const s = hls('https://a.test/te.m3u8', { languages: ['Telugu'], audios: [same('Telugu', 'https://a.test/te.m3u8'), other('Tamil', 'https://b.test/ta.m3u8')] });
  assert.equal(chooseStartAudio(s, 'ta', 'te').url, 'https://b.test/ta.m3u8');
  const noTamil = hls('https://a.test/hi.m3u8', { languages: ['Hindi'], audios: [same('Hindi', 'https://a.test/hi.m3u8'), same('Telugu', 'https://a.test/te.m3u8')] });
  const start = chooseStartAudio(noTamil, 'ta', 'te');
  assert.equal(start.url, 'https://a.test/te.m3u8');
  assert.deepEqual(start.languages, ['te']);
});
