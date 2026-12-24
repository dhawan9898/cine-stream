import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import {
  _resetErrorReporterForTests, anonymous, configureErrorReporter, errorReportsOn, fingerprintOf, flush,
  installGlobalErrorHandlers, recentProblems, reportError, scrubUrls, setErrorReportsOn
} from './errorReporter.ts';
import { _resetErrorCaptureForTests, describeRequest, startErrorCapture } from './errorCapture.ts';

afterEach(() => {
  _resetErrorCaptureForTests();
  _resetErrorReporterForTests();
});

function setup(opts: { ok?: boolean; online?: boolean } = {}) {
  const store = new Map<string, string>();
  const sent: Array<Record<string, unknown>[]> = [];
  const headers: Array<Record<string, string>> = [];
  let ok = opts.ok ?? true;
  configureErrorReporter({
    app: 'cinestream', url: 'https://project.supabase.test', anonKey: 'k'.repeat(40), version: '2.0.1', device: 'android (Android 17; SM-S928U1)',
    storage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); }, removeItem: k => { store.delete(k); } },
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      if (!ok) throw new Error('offline');
      sent.push(JSON.parse(String(init?.body)));
      headers.push(init?.headers as Record<string, string>);
      return new Response('', { status: 201 });
    }) as typeof fetch
  });
  return { store, sent, headers, setOk: (v: boolean) => { ok = v; } };
}

test('URLs lose their query strings, secrets in context are removed', async () => {
  assert.equal(scrubUrls('GET https://api.themoviedb.org/3/tv/1?api_key=abc&x=1 failed'), 'GET https://api.themoviedb.org/3/tv/1 failed');
  const { sent } = setup();
  reportError('network', new Error('timed out: https://host/x?token=SECRET'), { url: 'https://host/y?key=SECRET', password: 'p', nested: { authorization: 'Bearer x', ok: 1 } });
  await flush();
  const body = JSON.stringify(sent);
  assert.ok(!body.includes('SECRET') && !body.includes('Bearer x') && !body.includes('"p"'), body);
  assert.equal(sent[0][0].message, 'timed out: https://host/x');
});

test('the same error is sent once per session, later sightings are counted', async () => {
  const { sent } = setup();
  for (let i = 0; i < 5; i++) reportError('provider', new Error(`vidrock failed for title ${100 + i}`), { i });
  reportError('provider', new Error('a different problem'));
  await flush();
  assert.equal(sent[0].length, 2);
  assert.equal(sent[0][0].occurrences, 5);
  assert.equal(sent[0][0].app, 'cinestream');
  assert.equal(sent[0][0].kind, 'provider');
});

test('reports wait while offline and go out later, without an account', async () => {
  const { sent, store, setOk, headers } = setup({ ok: false });
  reportError('crash', new Error('boom'));
  await flush();
  assert.equal(sent.length, 0);
  assert.ok(store.get('cinestream_error_queue')?.includes('boom'), 'kept in storage for the next start');
  setOk(true);
  await flush();
  assert.equal(sent[0][0].message, 'boom');
  assert.equal(headers[0].Authorization, `Bearer ${'k'.repeat(40)}`);
  assert.equal(store.get('cinestream_error_queue'), undefined, 'queue emptied once sent');
});

test('fingerprints group variants that differ only in numbers and URLs', () => {
  assert.equal(fingerprintOf('network', 'HTTP 404 from https://a.com/tv/1?x=1'), fingerprintOf('network', 'HTTP 404 from https://a.com/tv/2'));
  assert.notEqual(fingerprintOf('network', 'HTTP 404 from https://a.com/tv/1'), fingerprintOf('network', 'HTTP 404 from https://b.com/tv/1'));
});

test('nothing is sent before the reporter is configured, and a reporting failure never throws', async () => {
  assert.doesNotThrow(() => reportError('error', new Error('before setup')));
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  setup();
  assert.doesNotThrow(() => reportError('error', circular as unknown as Error, circular));
});

test('a report does not say what was being watched', async () => {
  const { sent } = setup();
  reportError('provider', new Error('No stream for Some Film at https://site.example/watch/some-film-2024-1234/ep/7'), {
    title: 'Some Film', id: 1234, season: 1, episode: 7, provider: 'abc', url: 'https://api.themoviedb.org/3/tv/1234/season/1', nested: { title: 'Some Film', note: 'Some Film failed' }
  });
  await flush();
  const body = JSON.stringify(sent);
  assert.ok(!/Some Film|some-film|1234/.test(body), body);
  assert.equal(sent[0][0].message, 'No stream for [title] at https://site.example/watch/#/ep/#');
  assert.equal((sent[0][0].context as { provider: string }).provider, 'abc');
});

test('links keep the site and the kind of page; stack traces stay readable', () => {
  assert.equal(anonymous('HTTP 404 from api.themoviedb.org/3/tv/12/season/1'), 'HTTP 404 from api.themoviedb.org/3/tv/#/season/#');
  assert.equal(anonymous('at x (https://localhost/assets/index-Bx12.js:10:2)'), 'at x (https://localhost/assets/index-Bx12.js:10:2)');
  assert.equal(anonymous('at com.cinehype.stream.ExoPlayerActivity.onCreate(ExoPlayerActivity.java:120)'), 'at com.cinehype.stream.ExoPlayerActivity.onCreate(ExoPlayerActivity.java:120)');
});

test('turned off in Settings: nothing is sent, and what was waiting is discarded', async () => {
  const { sent, store } = setup();
  reportError('error', new Error('one'));
  setErrorReportsOn(false);
  assert.equal(errorReportsOn(), false);
  reportError('error', new Error('two'));
  await flush();
  assert.equal(sent.length, 0);
  assert.ok(![...store.values()].some(v => v.includes('one')));
  setErrorReportsOn(true);
  reportError('error', new Error('three'));
  await flush();
  assert.deepEqual(sent[0].map(x => x.message), ['three']);
});

test('a server that never answers is given up on, and asked less and less often', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { store } = setup();
  let asked = 0;
  configureErrorReporter({
    app: 'cinestream', url: 'https://project.supabase.test', anonKey: 'k'.repeat(40), version: '1', device: 'test',
    fetchImpl: (() => { asked++; return new Promise(() => undefined); }) as unknown as typeof fetch,
    storage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); }, removeItem: k => { store.delete(k); } }
  });
  reportError('error', new Error('while away'));
  for (let s = 0; s < 3600; s += 5) {
    t.mock.timers.tick(5_000);
    for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(asked >= 2 && asked <= 9, `asked ${asked} times in an hour`);
  assert.ok([...store.values()].some(v => v.includes('while away')), 'kept for later');
});

test('scrubUrls redacts query strings on relative URLs (proxy mode)', () => {
  assert.equal(scrubUrls('GET /api-tmdb/3/tv/1?api_key=SECRET&x=1 failed'), 'GET /api-tmdb/3/tv/1 failed');
  assert.equal(scrubUrls('"/api-tmdb/3/movie/550?api_key=SECRET#frag"'), '"/api-tmdb/3/movie/550"');
  assert.equal(scrubUrls('either/or? maybe'), 'either/or? maybe');
});

const tag = (n: number): string => {
  let s = '';
  for (let x = n; ; ) {
    s = String.fromCharCode(97 + (x % 26)) + s;
    x = Math.floor(x / 26) - 1;
    if (x < 0) break;
  }
  return s;
};

test('queue removes sent items by identity even when new errors arrive or shift queue mid-flush', async () => {
  let release: () => void = () => undefined;
  const sent: Array<Record<string, unknown>[]> = [];
  const store = new Map<string, string>();
  configureErrorReporter({
    app: 'cinestream', url: 'https://project.supabase.test', anonKey: 'k'.repeat(40), version: '1', device: 'test',
    storage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); }, removeItem: k => { store.delete(k); } },
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      if (sent.length === 0) await new Promise<void>(r => { release = r; });
      sent.push(JSON.parse(String(init?.body)));
      return new Response('', { status: 201 });
    }) as typeof fetch
  });
  for (let i = 0; i < 60; i++) reportError('error', new Error(`initial-${tag(i)}`));
  const firstFlush = flush();
  // Push new errors while first batch (25 items) is in flight, causing queue splice-shift at MAX_QUEUED.
  for (let i = 0; i < 5; i++) reportError('error', new Error(`midflight-${tag(i)}`));
  release();
  await firstFlush;
  while (store.has('cinestream_error_queue')) await flush();
  const messages = sent.flat().map(r => r.message);
  for (let i = 0; i < 5; i++) assert.ok(messages.includes(`midflight-${tag(i)}`), `midflight-${tag(i)} must not be dropped`);
});

test('HTTP 429 and 408 are treated as retryable and not discarded', async () => {
  const statuses = [429, 408, 201];
  const sent: Array<Record<string, unknown>[]> = [];
  const store = new Map<string, string>();
  configureErrorReporter({
    app: 'cinestream', url: 'https://project.supabase.test', anonKey: 'k'.repeat(40), version: '1', device: 'test',
    storage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); }, removeItem: k => { store.delete(k); } },
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      const status = statuses.shift() ?? 201;
      if (status === 201) sent.push(JSON.parse(String(init?.body)));
      return new Response('', { status });
    }) as typeof fetch
  });
  reportError('network', new Error('rate limited once'));
  await flush(); // 429
  assert.ok(store.get('cinestream_error_queue')?.includes('rate limited once'));
  await flush(); // 408
  assert.ok(store.get('cinestream_error_queue')?.includes('rate limited once'));
  await flush(); // 201
  assert.equal(sent.length, 1);
  assert.equal(store.get('cinestream_error_queue'), undefined);
});

test('keepalive batches are capped at 5 entries and under 48 KB', async () => {
  const { sent } = setup();
  for (let i = 0; i < 8; i++) reportError('error', new Error(`small-${tag(i)}`));
  await flush(true);
  assert.equal(sent[0].length, 5);

  _resetErrorReporterForTests();
  const large = setup();
  for (let i = 0; i < 4; i++) reportError('error', Object.assign(new Error(`big-${tag(i)}`), { stack: 'x'.repeat(15_000) }));
  await flush(true);
  assert.ok(large.sent[0].length >= 1 && large.sent[0].length <= 3, `expected 1..3 entries, got ${large.sent[0].length}`);
  assert.ok(Buffer.byteLength(JSON.stringify(large.sent[0])) < 48_000);
});

test('rememberProblem stores anonymized and scrubbed message locally', () => {
  const prev = (globalThis as { localStorage?: unknown }).localStorage;
  const mem = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }
  };
  try {
    reportError('provider', new Error('No stream for Secret Movie at https://site.example/watch/secret-1234/ep/2?token=ABC'), { title: 'Secret Movie' });
    const list = recentProblems();
    assert.equal(list.length, 1);
    assert.equal(list[0].message, 'No stream for [title] at https://site.example/watch/#/ep/#');
    assert.ok(!list[0].message.includes('Secret Movie') && !list[0].message.includes('ABC'));
  } finally {
    (globalThis as { localStorage?: unknown }).localStorage = prev;
  }
});

test('when more reports remain after a successful flush, the next batch runs after 250ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sent } = setup();
  for (let i = 0; i < 30; i++) reportError('error', new Error(`batch-${tag(i)}`));
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].length, 25);
  t.mock.timers.tick(250);
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 2);
  assert.equal(sent[1].length, 5);
});

test('installGlobalErrorHandlers registers listeners only once', () => {
  const prevW = (globalThis as { window?: unknown }).window;
  const prevD = (globalThis as { document?: unknown }).document;
  const counts: Record<string, number> = {};
  (globalThis as { window?: unknown }).window = { addEventListener: (ev: string) => { counts[ev] = (counts[ev] ?? 0) + 1; } };
  (globalThis as { document?: unknown }).document = { addEventListener: (ev: string) => { counts[ev] = (counts[ev] ?? 0) + 1; }, visibilityState: 'visible' };
  try {
    installGlobalErrorHandlers();
    installGlobalErrorHandlers();
    installGlobalErrorHandlers();
    assert.deepEqual(counts, { error: 1, unhandledrejection: 1, visibilitychange: 1 });
  } finally {
    (globalThis as { window?: unknown }).window = prevW;
    (globalThis as { document?: unknown }).document = prevD;
  }
});

test('errorCapture strips relative URL queries, guards offline, suppresses scraper 403/404/429, and is idempotent', async () => {
  assert.equal(describeRequest('/api-tmdb/3/tv/1?api_key=SECRET#top', 500), 'HTTP 500 from /api-tmdb/3/tv/1');
  assert.equal(describeRequest('/api-tmdb/3/tv/1?api_key=SECRET', undefined, 'request timed out after 12000ms: /api-tmdb/3/tv/1?api_key=SECRET'), 'request timed out after 12000ms from /api-tmdb/3/tv/1');

  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const setOnline = (onLine: boolean) => Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: '', onLine } });
  try {
    startErrorCapture();
    const mock = setup(); // reconfigure with test fetchImpl
    startErrorCapture(); // must be a no-op and not overwrite mock config
    const { request } = await import('streamkit/core/http.ts');
    const prevFetch = globalThis.fetch;
    try {
      setOnline(false);
      globalThis.fetch = (async () => new Response('', { status: 500 })) as typeof fetch;
      await assert.rejects(request('https://api.themoviedb.org/3/movie/1', undefined, { retries: 0 }));
      await flush();
      assert.equal(mock.sent.length, 0, 'offline network failures must not be reported');

      setOnline(true);
      globalThis.fetch = (async () => new Response('', { status: 404 })) as typeof fetch;
      await assert.rejects(request('https://scraper.example/movie/1', undefined, { retries: 0 }));
      globalThis.fetch = (async () => new Response('', { status: 403 })) as typeof fetch;
      await assert.rejects(request('https://scraper.example/movie/2', undefined, { retries: 0 }));
      globalThis.fetch = (async () => new Response('', { status: 429 })) as typeof fetch;
      await assert.rejects(request('https://scraper.example/movie/3', undefined, { retries: 0 }));
      await flush();
      assert.equal(mock.sent.length, 0, 'expected scraper 403/404/429 must be suppressed');

      globalThis.fetch = (async () => new Response('', { status: 500 })) as typeof fetch;
      await assert.rejects(request('https://api.themoviedb.org/3/movie/99', undefined, { retries: 0 }));
      await flush();
      assert.equal(mock.sent.length, 1);
      assert.match(String(mock.sent[0][0].message), /HTTP 500 from api\.themoviedb\.org/);
    } finally {
      globalThis.fetch = prevFetch;
    }
  } finally {
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
  }
});
