import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ProviderStats } from './providerStats.ts';

const clock = () => { let t = 1_000_000; return { now: () => t, tick: (ms: number) => { t += ms; } }; };

test('breaker opens after repeated failures, then lets exactly one probe through', () => {
  const c = clock();
  const s = new ProviderStats({ now: c.now, store: undefined, failsToOpen: 3, baseBackoffMs: 30_000 });
  for (let i = 0; i < 3; i++) s.record('a', false);
  assert.equal(s.state('a'), 'open');
  assert.equal(s.tryAcquire('a'), false);
  c.tick(30_001);
  assert.equal(s.state('a'), 'half-open');
  assert.equal(s.tryAcquire('a'), true);   // the probe
  assert.equal(s.tryAcquire('a'), false);  // others wait for its result
  s.record('a', true, 800);
  assert.equal(s.state('a'), 'closed');
  assert.equal(s.tryAcquire('a'), true);
});

test('a failed probe doubles the backoff, capped', () => {
  const c = clock();
  const s = new ProviderStats({ now: c.now, failsToOpen: 1, baseBackoffMs: 1000, maxBackoffMs: 3000 });
  s.record('a', false);                      // open, 1s
  c.tick(1001); assert.equal(s.tryAcquire('a'), true); s.record('a', false); // probe failed -> 2s
  c.tick(1500); assert.equal(s.state('a'), 'open');
  c.tick(600);  assert.equal(s.state('a'), 'half-open');
  assert.equal(s.tryAcquire('a'), true); s.record('a', false);               // -> 3s (cap)
  c.tick(2900); assert.equal(s.state('a'), 'open');
  c.tick(200);  assert.equal(s.state('a'), 'half-open');
});

test('ranking prefers fast and reliable providers; unknown ones sit in the middle', () => {
  const s = new ProviderStats({});
  for (let i = 0; i < 5; i++) { s.record('fast', true, 600); s.record('slow', true, 6000); s.record('flaky', i === 0, 700); }
  const order = s.rank([{ id: 'slow' }, { id: 'unknown' }, { id: 'flaky' }, { id: 'fast' }]).map(x => x.id);
  assert.equal(order[0], 'fast');
  assert.equal(order.indexOf('slow') > order.indexOf('fast'), true);
  assert.equal(order.indexOf('flaky') > order.indexOf('unknown'), true);
});

test('rank bias lets a title-specific preference (regional) nudge the order', () => {
  const s = new ProviderStats({});
  s.record('a', true, 500); s.record('b', true, 900);
  assert.equal(s.rank([{ id: 'a' }, { id: 'b' }])[0].id, 'a');
  assert.equal(s.rank([{ id: 'a' }, { id: 'b' }], id => (id === 'b' ? 5000 : 0))[0].id, 'b');
});

test('hedge delay follows the typical time, within bounds', () => {
  const s = new ProviderStats({});
  for (let i = 0; i < 4; i++) { s.record('fast', true, 100); s.record('slow', true, 9000); s.record('flaky', i % 2 === 0, 500); }
  assert.equal(s.hedgeDelayMs('fast'), 400);
  assert.equal(s.hedgeDelayMs('slow'), 2500);
  assert.equal(s.hedgeDelayMs('flaky'), 0);   // not reliable enough to wait for
  assert.equal(s.hedgeDelayMs('unknown'), 0); // nothing known: start the alternative at once
});

test('state survives a restart; an in-flight probe does not', () => {
  const mem = new Map<string, string>();
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } };
  const a = new ProviderStats({ storageKey: 'k', store });
  a.record('x', true, 700);
  const b = new ProviderStats({ storageKey: 'k', store });
  assert.equal(b.snapshot().x.samples, 1);
  assert.ok(b.expectedMs('x') < 4000);
});

test('a breaker saved while the clock was far ahead is clamped on load; damaged saves are ignored', () => {
  const c = clock();
  const mem = new Map<string, string>();
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); } };
  mem.set('ps', JSON.stringify({ a: { ms: 1, rate: 0, samples: 3, fails: 3, nextProbeAt: c.now() + 5 * 24 * 3600_000, backoffMs: 600_000, probeAt: 0 } }));
  const s = new ProviderStats({ now: c.now, store, storageKey: 'ps', maxBackoffMs: 600_000 });
  assert.equal(s.state('a'), 'open');
  c.tick(600_001);
  assert.equal(s.state('a'), 'half-open', 'open for at most the longest backoff');
  mem.set('ps2', 'null');
  assert.equal(new ProviderStats({ now: c.now, store, storageKey: 'ps2' }).state('x'), 'closed');
});

test('canAdmit is pure; acquireProbe and releaseProbe manage the half-open slot', () => {
  const c = clock();
  const s = new ProviderStats({ now: c.now, failsToOpen: 1, baseBackoffMs: 1000 });
  s.record('p', false);
  c.tick(1001);
  assert.equal(s.state('p'), 'half-open');
  assert.equal(s.canAdmit('p'), true);
  assert.equal(s.canAdmit('p'), true, 'canAdmit does not consume the probe slot');
  assert.equal(s.acquireProbe('p'), true);
  assert.equal(s.canAdmit('p'), false);
  assert.equal(s.acquireProbe('p'), false);
  s.releaseProbe('p');
  assert.equal(s.canAdmit('p'), true);
  assert.equal(s.acquireProbe('p'), true);
  assert.equal(s.acquireProbe('closed'), false, 'closed providers do not claim a probe slot');
});

test('first success ms seeds cleanly even after prior failures', () => {
  const s = new ProviderStats({});
  s.record('p', false);
  s.record('p', false);
  s.record('p', true, 250);
  assert.equal(s.snapshot().p.ms, 250);
  s.record('p', true, 550);
  assert.equal(s.snapshot().p.ms, 340);
});

test('debounced persistence coalesces writes and flush persists immediately', () => {
  let writes = 0;
  const mem = new Map<string, string>();
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { writes++; mem.set(k, v); } };
  const s = new ProviderStats({ storageKey: 'deb', store, saveDebounceMs: 200 });
  s.record('a', true, 100);
  s.record('b', true, 200);
  assert.equal(writes, 0);
  assert.equal(s.snapshot().a.ms, 100, 'in-memory state is immediately visible');
  s.flush();
  assert.equal(writes, 1);
  assert.equal(new ProviderStats({ storageKey: 'deb', store }).snapshot().b.ms, 200);
});

