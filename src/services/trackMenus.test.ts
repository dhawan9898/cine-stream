// trackMenus.test.ts - Quality and Audio menus built from an HLS master playlist, and the quality cap.
import test from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); }
};

const { audioChoices, capLevelIndex, levelChoices, maxHeightFor, preferredAudioTrack, qualityLabel } = await import('./trackMenus.ts');

const LADDER = [
  { height: 360, bitrate: 800e3 }, { height: 480, bitrate: 1.4e6 }, { height: 720, bitrate: 2.8e6 },
  { height: 720, bitrate: 3.2e6 }, { height: 1080, bitrate: 5e6 }, { height: 1440, bitrate: 9e6 }, { height: 2160, bitrate: 16e6 }
];

test('every rendition from 360p to 2160p is listed once, tallest first, best bitrate per height', () => {
  const c = levelChoices(LADDER);
  assert.deepEqual(c.map(x => x.label), ['2160p (4K)', '1440p (2K)', '1080p', '720p', '480p', '360p']);
  assert.equal(c.find(x => x.height === 720)?.level, 3);
  assert.deepEqual(levelChoices([{ bitrate: 1 }, { height: 0 }]), []);
  assert.equal(qualityLabel(1080), '1080p');
});

test('the cap picks the tallest allowed level, the smallest when all are taller, none for Auto', () => {
  assert.equal(capLevelIndex(LADDER, 720), 3);
  assert.equal(capLevelIndex(LADDER, 480), 1);
  assert.equal(capLevelIndex(LADDER, 0), -1);
  assert.equal(capLevelIndex([{ height: 1080 }, { height: 720 }], 360), 1);
});

test('Default Quality and Data Saver (on mobile data) cap the height; the lower one wins', () => {
  assert.equal(maxHeightFor('Auto', false, true), 0);
  assert.equal(maxHeightFor('480p', false, false), 480);
  assert.equal(maxHeightFor('Auto', true, true), 720);
  assert.equal(maxHeightFor('Auto', true, false), 0);
  assert.equal(maxHeightFor('360p', true, true), 360);
  assert.equal(maxHeightFor('2160p', true, true), 720);
});

test('in-stream audio tracks are labelled by language and the preferred one is found', () => {
  const tracks = [{ name: 'aud-1', lang: 'eng' }, { name: 'Telugu', lang: '' }, { name: 'stereo', lang: 'hi' }, { name: '', lang: '' }, { name: 'Tamil 5.1', lang: 'ta' }];
  assert.deepEqual(audioChoices(tracks).map(c => c.label), ['English', 'Telugu', 'Hindi', 'Track 4', 'Tamil']);
  assert.equal(preferredAudioTrack(tracks, 'te'), 1);
  assert.equal(preferredAudioTrack(tracks, 'en'), 0);
  assert.equal(preferredAudioTrack(tracks, 'ta'), 4);
  assert.equal(preferredAudioTrack(tracks, 'ml'), -1);
  assert.equal(preferredAudioTrack(tracks, ''), -1);
});

test('a track named Telugu is Telugu even when its LANGUAGE says Hindi; a list of wanted languages is tried in order', () => {
  const tracks = [{ name: 'Hindi', lang: 'hi' }, { name: 'Telugu', lang: 'hi' }, { name: 'English', lang: 'en' }];
  assert.deepEqual(audioChoices(tracks).map(c => c.label), ['Hindi', 'Telugu', 'English']);
  assert.equal(preferredAudioTrack(tracks, 'te,hi'), 1);
  assert.equal(preferredAudioTrack(tracks, 'ta,en'), 2);
  assert.equal(preferredAudioTrack(tracks, 'ta,ml'), -1);
});

test('a default language code shared by tracks that name no language is not a language', () => {
  const tracks = [{ name: 'aud-1', lang: 'hin' }, { name: 'aud-2', lang: 'hin' }, { name: 'Telugu', lang: 'hin' }];
  assert.deepEqual(audioChoices(tracks).map(c => c.label), ['aud-1', 'aud-2', 'Telugu']);
  assert.equal(preferredAudioTrack(tracks, 'hi'), -1);
  assert.equal(preferredAudioTrack(tracks, 'te'), 2);
  // A code that is unique to a track still names it.
  assert.deepEqual(audioChoices([{ name: 'aud-1', lang: 'tel' }, { name: 'Hindi', lang: 'hin' }]).map(c => c.label), ['Telugu', 'Hindi']);
});
