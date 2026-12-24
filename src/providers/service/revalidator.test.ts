import test from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null,
  setItem: (k: string, v: string) => { mem.set(k, v); },
  removeItem: (k: string) => { mem.delete(k); }
};

const { saveUserPreferences } = await import('../../services/historyService.ts');
const { checkLink, runRevalidationCycle, setStreamPlaying } = await import('./revalidator.ts');
const { allStreamRecords, getStreamRecord, putStream, streamStoreReady } = await import('./streamStore.ts');

await streamStoreReady;

const record = (host: string) => ({
  key: `reval-${host}`,
  value: { url: `https://${host}/stream.m3u8` },
  embeds: [],
  savedAt: 0,
  checkedAt: 0,
  status: 'alive' as const
});

test('checkLink only treats 401, non-edge 403, 404, and 410 as dead', async () => {
  const realFetch = globalThis.fetch;
  const cases: Array<{ host: string; status: number; headers?: Record<string, string>; expected: boolean | undefined }> = [
    { host: 's401.reval.test', status: 401, expected: false },
    { host: 's403.reval.test', status: 403, expected: false },
    { host: 's403edge.reval.test', status: 403, headers: { 'cf-mitigated': 'challenge' }, expected: undefined },
    { host: 's403cf.reval.test', status: 403, headers: { server: 'cloudflare', 'content-type': 'text/html' }, expected: undefined },
    { host: 's404.reval.test', status: 404, expected: false },
    { host: 's410.reval.test', status: 410, expected: false },
    { host: 's400.reval.test', status: 400, expected: undefined },
    { host: 's405.reval.test', status: 405, expected: undefined },
    { host: 's408.reval.test', status: 408, expected: undefined },
    { host: 's416.reval.test', status: 416, expected: undefined },
    { host: 's429.reval.test', status: 429, expected: undefined },
    { host: 's500.reval.test', status: 500, expected: undefined },
    { host: 's200.reval.test', status: 200, expected: true }
  ];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const host = new URL(String(input)).host;
    const hit = cases.find(c => c.host === host)!;
    return new Response('', { status: hit.status, headers: hit.headers });
  }) as typeof fetch;
  try {
    for (const c of cases) {
      assert.equal(await checkLink(record(c.host)), c.expected, `status ${c.status} on ${c.host}`);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('runRevalidationCycle respects dataSaver and preloadStreams preferences', async () => {
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => { fetches++; return new Response('', { status: 200 }); }) as typeof fetch;
  putStream('pref-due', { url: 'https://prefs.reval.test/a.m3u8' });
  (getStreamRecord('pref-due') as { checkedAt: number }).checkedAt = 0;
  const realNow = Date.now;
  Date.now = () => realNow() + 60_000;
  setStreamPlaying(false);
  try {
    saveUserPreferences({ dataSaver: true, preloadStreams: true });
    assert.equal(await runRevalidationCycle(1), 0);
    saveUserPreferences({ dataSaver: false, preloadStreams: false });
    assert.equal(await runRevalidationCycle(1), 0);
    assert.equal(fetches, 0);
  } finally {
    saveUserPreferences({ dataSaver: false, preloadStreams: true });
    Date.now = realNow;
    globalThis.fetch = realFetch;
  }
});

test('runRevalidationCycle guards against re-entrant concurrent runs', async () => {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  for (const r of allStreamRecords()) (r as { checkedAt: number }).checkedAt = realNow();
  putStream('reentrant-1', { url: 'https://reentrant.reval.test/a.m3u8' });
  (getStreamRecord('reentrant-1') as { checkedAt: number }).checkedAt = 0;
  let release!: () => void;
  let calls = 0;
  globalThis.fetch = (() => {
    calls++;
    return new Promise<Response>(r => { release = () => r(new Response('', { status: 200 })); });
  }) as typeof fetch;
  setStreamPlaying(false);
  Date.now = () => realNow() + 120_000;
  try {
    const first = runRevalidationCycle(1);
    await new Promise(r => setTimeout(r, 15));
    const second = await runRevalidationCycle(1);
    assert.equal(second, 0, 'concurrent cycle must exit immediately');
    assert.equal(calls, 1);
    release();
    assert.equal(await first, 1);
  } finally {
    Date.now = realNow;
    globalThis.fetch = realFetch;
  }
});
