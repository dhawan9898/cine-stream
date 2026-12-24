import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.TMDB_API_KEY = 'test-key';
const { imdbIdOf } = await import('./externalIds.ts');
const realFetch = globalThis.fetch;

afterEach(() => { globalThis.fetch = realFetch; });

test('imdbIdOf honors AbortSignal without cancelling the shared lookup', async () => {
  let calls = 0;
  let release!: (v: Response) => void;
  globalThis.fetch = (async () => {
    calls++;
    return new Promise<Response>(r => { release = r; });
  }) as typeof fetch;

  const ctl = new AbortController();
  const abortedCaller = imdbIdOf(1001, 'movie', ctl.signal);
  const stayingCaller = imdbIdOf(1001, 'movie');
  ctl.abort();
  assert.equal(await abortedCaller, null);
  release(new Response(JSON.stringify({ imdb_id: 'tt1234567' }), { status: 200 }));
  assert.equal(await stayingCaller, 'tt1234567');
  assert.equal(calls, 1);
});

test('imdbIdOf caches null results briefly instead of re-fetching immediately', async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    return new Response(JSON.stringify({}), { status: 200 });
  }) as typeof fetch;

  assert.equal(await imdbIdOf(2002, 'movie'), null);
  assert.equal(await imdbIdOf(2002, 'movie'), null);
  assert.equal(calls, 1);
});
