import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HostRateLimiter, retryAfterMs } from './hostLimiter.ts';

test('configure() preserves active closedUntil penalty and tokens=0 while closed', async () => {
  let t = 1_000_000;
  const limiter = new HostRateLimiter(() => t);
  limiter.penalize('https://api.example/x', 30_000);
  assert.equal(limiter.isClosed('https://api.example/x'), true);
  assert.equal(limiter.closedForMs('https://api.example/x'), 30_000);

  limiter.configure('api.example', { rps: 100, burst: 100 });
  assert.equal(limiter.isClosed('https://api.example/x'), true);
  assert.equal(limiter.closedForMs('https://api.example/x'), 30_000);

  t += 30_001;
  assert.equal(limiter.isClosed('https://api.example/x'), false);
  await limiter.acquire('https://api.example/x');
});

test('Retry-After: 0 and past HTTP-dates do not trigger the 60s default penalty', () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0);
  const limiter = new HostRateLimiter(() => now);
  assert.equal(retryAfterMs('0', now), 0);
  assert.equal(retryAfterMs(new Date(now - 5_000).toUTCString(), now), 0);

  limiter.penalize('https://zero.example/a', retryAfterMs('0', now));
  assert.equal(limiter.isClosed('https://zero.example/a'), false);
  assert.equal(limiter.closedForMs('https://zero.example/a'), 0);

  limiter.penalize('https://past.example/a', retryAfterMs(new Date(now - 10_000).toUTCString(), now));
  assert.equal(limiter.isClosed('https://past.example/a'), false);
  assert.equal(limiter.closedForMs('https://past.example/a'), 0);

  limiter.penalize('https://missing.example/a', retryAfterMs(undefined, now));
  assert.equal(limiter.closedForMs('https://missing.example/a'), 60_000);
});

test('acquire() rejects with AbortError name when signal is already aborted', async () => {
  const limiter = new HostRateLimiter();
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(
    limiter.acquire('https://abort.example/a', { signal: ctl.signal }),
    (err: unknown) => err instanceof Error && err.name === 'AbortError'
  );
});
