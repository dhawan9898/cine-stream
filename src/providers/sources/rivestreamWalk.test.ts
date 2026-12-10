// Rivestream's service order and the hedged walk that asks them (see bench/rivestream-profile.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { hedgedWalk } from './kunaiCommon.ts';
import { RivestreamExtractor, rankServices } from './rivestream.ts';

const delay = <T>(ms: number, v: T) => new Promise<T>(r => setTimeout(() => r(v), ms));

test('services: proven ones first, unknown after them, dead and demoted ones last', () => {
  const order = rankServices(['savannah', 'faye', 'newone', 'astron', 'primetime', 'citadel'], new Map());
  assert.deepEqual(order, ['primetime', 'citadel', 'astron', 'newone', 'faye', 'savannah']);
});

test('services: what this device saw moves a service, but one miss does not sink a strong one', () => {
  const failing = new Map([['primetime', { tries: 12, hits: 0 }]]);
  assert.notEqual(rankServices(['primetime', 'citadel'], failing)[0], 'primetime');
  const once = new Map([['primetime', { tries: 1, hits: 0 }]]);
  assert.equal(rankServices(['primetime', 'citadel'], once)[0], 'primetime');
});

test('walk: the first answer wins without waiting for the slow ones', async () => {
  const t0 = Date.now();
  const got = await hedgedWalk(['slow', 'fast', 'c'], s => s === 'fast' ? delay(20, 'fast') : delay(2000, null), { batch: 3, hedgeMs: 5000 });
  assert.equal(got, 'fast');
  assert.ok(Date.now() - t0 < 500);
});

test('walk: a slow batch starts the next one after the hedge delay', async () => {
  const started: string[] = [];
  const t0 = Date.now();
  const got = await hedgedWalk(['a', 'b', 'c'], s => {
    started.push(s);
    return s === 'c' ? delay(10, 'c') : delay(3000, null);
  }, { batch: 2, hedgeMs: 100 });
  assert.equal(got, 'c');
  assert.deepEqual(started, ['a', 'b', 'c']);
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0}ms`);
});

test('walk: a batch that answers fast moves on at once; null when nobody has it', async () => {
  const t0 = Date.now();
  assert.equal(await hedgedWalk([1, 2, 3, 4, 5], () => delay(5, null), { batch: 2, hedgeMs: 5000 }), null);
  assert.ok(Date.now() - t0 < 500);
  assert.equal(await hedgedWalk([], () => delay(5, 'x'), { batch: 2, hedgeMs: 10 }), null);
});

test('walk: failures count as no answer; abort and stop end it', async () => {
  assert.equal(await hedgedWalk(['x', 'y'], s => s === 'x' ? Promise.reject(new Error('boom')) : delay(5, 'y'), { batch: 1, hedgeMs: 1000 }), 'y');
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 20);
  assert.equal(await hedgedWalk(['a'], () => delay(2000, 'late'), { batch: 1, hedgeMs: 1000, signal: ac.signal }), null);
  let asked = 0;
  assert.equal(await hedgedWalk(['a', 'b'], () => { asked++; return delay(5, null); }, { batch: 1, hedgeMs: 1000, stop: () => asked > 0 }), null);
  assert.equal(asked, 1);
});

class Fake extends RivestreamExtractor {
  constructor(private answers: Record<string, { ms: number; languages?: string[] } | null>) { super(); }
  protected async orderedServices() { return Object.keys(this.answers); }
  protected async fromService(service: string, _base: string, signal?: AbortSignal) {
    const a = this.answers[service];
    if (!a) return delay(5, null);
    await delay(a.ms, null);
    if (signal?.aborted) return null;
    return { url: `https://cdn.test/${service}.m3u8`, format: 'hls' as const, languages: a.languages, serverId: 'rivestream', serverName: service };
  }
}

test('audio: a non-English title waits briefly for a stream in its language', async () => {
  const p = new Fake({ fast: { ms: 10, languages: ['English'] }, telugu: { ms: 200, languages: ['Telugu', 'Hindi'] } });
  assert.equal((await p.extract({ id: 1, type: 'movie', language: 'te' }))?.serverName, 'telugu');
});

test('audio: an English title takes the first stream; a missing language costs at most the grace', async () => {
  const en = new Fake({ fast: { ms: 10, languages: ['English'] }, telugu: { ms: 200, languages: ['Telugu'] } });
  const t0 = Date.now();
  assert.equal((await en.extract({ id: 1, type: 'movie', language: 'en' }))?.serverName, 'fast');
  assert.ok(Date.now() - t0 < 150);
  const none = new Fake({ fast: { ms: 10, languages: ['English'] }, slow: { ms: 5000, languages: ['English'] } });
  const t1 = Date.now();
  assert.equal((await none.extract({ id: 1, type: 'movie', language: 'ta' }))?.serverName, 'fast');
  assert.ok(Date.now() - t1 < 2500, `took ${Date.now() - t1}ms`);
});
