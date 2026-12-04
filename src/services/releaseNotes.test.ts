import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plainText, userFacingNotes } from './releaseNotes.ts';

const BODY = `## CineStream v3.0.57 (beta)

Built from commit \`abc1234\` on 2026-12-04 09:00 UTC.

### What's changed
#### Faster start for titles nobody prepared

The sniffer now starts two providers side by side.
More detail about **internals**.

#### Player: pause when earbuds come out

Co-Authored-By: Someone <x@y.z>

#### Faster start for titles nobody prepared

### Install
Download **CineStream-v3.0.57.apk** below.`;

test('lists commit subjects only, without headings, bodies, trailers or install text', () => {
  const { items, more } = userFacingNotes(BODY);
  assert.deepEqual(items, ['Faster start for titles nobody prepared', 'Player: pause when earbuds come out']);
  assert.equal(more, 0);
});

test('falls back to bullet points, then to prose', () => {
  assert.deepEqual(userFacingNotes('- New **Library** tab\n- Fixed `crash`').items, ['New Library tab', 'Fixed crash']);
  assert.deepEqual(userFacingNotes('Small fixes and improvements.').items, ['Small fixes and improvements.']);
});

test('caps the list and says how many more there are', () => {
  const body = "### What's changed\n" + Array.from({ length: 11 }, (_, i) => `#### Change ${i}`).join('\n');
  const { items, more } = userFacingNotes(body);
  assert.equal(items.length, 8);
  assert.equal(more, 3);
});

test('empty or missing body gives nothing', () => {
  assert.deepEqual(userFacingNotes(null), { items: [], more: 0 });
  assert.deepEqual(userFacingNotes(''), { items: [], more: 0 });
});

test('plainText strips links, code and emphasis', () => {
  assert.equal(plainText('See [the docs](https://x.y) for `npm test` and **bold** or _it_'), 'See the docs for npm test and bold or it');
});
