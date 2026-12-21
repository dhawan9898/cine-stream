// The race on its own: a provider past its time is cancelled, and which failures are reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExtractParams, ExtractedStream, StreamExtractor } from '../core/types.ts';
import { RACE_LIMITS, Race, isExpectedProviderError } from './race.ts';
import { HttpError } from '../core/http.ts';
import { RateLimitedError } from '../core/hostLimiter.ts';

const deps = {
  check: async () => true,
  sniff: async () => null,
  recordResult: () => undefined,
  expectedMs: () => 1000,
  hedgeDelayMs: () => 1000
};

test('a provider past its time gets its signal cancelled, not only ignored', async () => {
  let seen: AbortSignal | undefined;
  const slow: StreamExtractor = {
    id: 'slow', name: 'slow', mainUrl: 'https://slow',
    extract(p: ExtractParams) {
      seen = p.signal;
      return new Promise<ExtractedStream | null>(() => undefined); // never answers
    }
  };
  const plan = { head: [slow], rest: [], headStartMs: 0, blockedEmbeds: new Set<string>() };
  const t0 = Date.now();
  const found = await new Race(plan, { id: 1, type: 'movie', allowSniff: false }, deps, { ...RACE_LIMITS, providerTimeoutMs: 50 }).run();
  assert.deepEqual(found, []);
  assert.ok(Date.now() - t0 < 1000, 'the race ends once the only provider timed out');
  assert.equal(seen?.aborted, true, 'the provider was told to stop');
});

test('rate limits, firewall refusals and cancellations are expected; a changed site is not', () => {
  assert.equal(isExpectedProviderError(new RateLimitedError('a.example', 'closed')), true);
  assert.equal(isExpectedProviderError(new HttpError(429)), true);
  assert.equal(isExpectedProviderError(new HttpError(403, true, true)), true);
  assert.equal(isExpectedProviderError(Object.assign(new Error('x'), { name: 'AbortError' })), true);
  assert.equal(isExpectedProviderError(new HttpError(404)), false);
  assert.equal(isExpectedProviderError(new SyntaxError('Unexpected token <')), false);
});
