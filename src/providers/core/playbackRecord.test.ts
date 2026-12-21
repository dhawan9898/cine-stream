// What the player reports about each provider's streams, and when a provider is demoted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MIN_OUTCOMES, PlaybackRecord } from './playbackRecord.ts';

const memory = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => { m.set(k, v); } };
};

test('a provider is demoted only after enough plays, when failures outnumber good plays', () => {
  const r = new PlaybackRecord(memory());
  r.failed('a'); r.failed('a'); r.failed('a');
  assert.equal(r.demoted('a'), false, 'three failures are not enough to judge');
  r.failed('a');
  assert.equal(MIN_OUTCOMES, 4);
  assert.equal(r.demoted('a'), true);
  r.played('b'); r.played('b'); r.failed('b'); r.failed('b');
  assert.equal(r.demoted('b'), false, 'as many good plays as failures is not demoted');
  assert.equal(r.demoted(undefined), false);
});

test('a demoted provider comes back after a few good plays', () => {
  const r = new PlaybackRecord(memory());
  for (let i = 0; i < 5; i++) r.failed('a');
  assert.equal(r.demoted('a'), true);
  for (let i = 0; i < 6; i++) r.played('a');
  assert.equal(r.demoted('a'), false);
});

test('recent plays outweigh old ones (counts are halved past the cap)', () => {
  const r = new PlaybackRecord(memory());
  for (let i = 0; i < 20; i++) r.played('a');
  for (let i = 0; i < 12; i++) r.failed('a');
  assert.equal(r.demoted('a'), true, 'a long good past does not hide a bad present');
});

test('the record survives a restart', () => {
  const store = memory();
  const first = new PlaybackRecord(store);
  for (let i = 0; i < 4; i++) first.failed('a');
  assert.equal(new PlaybackRecord(store).demoted('a'), true);
  assert.equal(new PlaybackRecord(store).successRate('a'), 0);
});
