// http.ts - The one way the provider layer talks to the network.
//
// Every request goes through here: one transport per platform (CapacitorHttp on Android, so sites that
// refuse CORS still answer; fetch on the web), one per-host budget (hostLimiter.ts: token bucket, a 429
// closes the host for its Retry-After), one timeout and cancellation rule.
//
// A GET may also be memoised for a few seconds (`memoMs`): a provider checks that a stream's playlist
// answers, and the registry then reads the same playlist for its length, quality and languages - with
// the memo that is one network fetch, not two. Concurrent memoised GETs of one address share a single
// request; a caller that gives up only stops waiting, the shared request finishes for the others.
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { LimitedHttp } from '../../plugins/limitedHttpPlugin.ts';
import { hostLimiter, isBackground, retryAfterMs } from './hostLimiter.ts';

export const DEFAULT_TIMEOUT_MS = 5000;

/**
 * The one browser identity every request and every played stream uses. It used to be malformed
 * ("KHTML, Gecko" without "like"), which bot filters flag, and three sources each kept their own copy.
 */
export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** A non-2xx answer. The message keeps the "HTTP <status>" form callers match on (e.g. /\b429\b/). */
export class HttpError extends Error {
  readonly status: number;
  /**
   * The site's edge (Cloudflare) refused the client itself - a browser challenge or a block page -
   * rather than the site's API answering an error. That depends on the network asking (datacenter
   * addresses are often refused), so it says nothing about whether the source still works.
   */
  readonly edgeBlocked: boolean;
  /**
   * The refusal was a browser challenge (Cloudflare "Just a moment..."), which a real browser - the
   * app's WebView sniffer - can pass. A plain block page refuses browsers on that network too.
   */
  readonly edgeChallenge: boolean;
  constructor(status: number, edgeBlocked = false, edgeChallenge = false) {
    super(edgeBlocked ? `HTTP ${status} (${edgeChallenge ? 'browser challenge' : 'blocked'} by the site's firewall)` : `HTTP ${status}`);
    this.name = 'HttpError';
    this.status = status;
    this.edgeBlocked = edgeBlocked;
    this.edgeChallenge = edgeBlocked && edgeChallenge;
  }
}

/** A 403/503 that is a Cloudflare challenge or block page, not an answer from the site's own API. */
export function isEdgeBlock(status: number, headers: Record<string, string>): boolean {
  if (status !== 403 && status !== 503) return false;
  if (headerOf(headers, 'cf-mitigated')) return true;
  return /cloudflare/i.test(headerOf(headers, 'server') ?? '') && /text\/html/i.test(headerOf(headers, 'content-type') ?? '');
}

export interface RequestOptions {
  /** Counts as background work (yields to the user's own requests) even without a marked signal. */
  background?: boolean;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** GET only: reuse the answer for this long (and share a request already running). */
  memoMs?: number;
  /** Send only `headers` (no browser User-Agent / language): a cross-origin call on the web that
   *  must not trigger a CORS preflight. */
  bare?: boolean;
  /** Android: stop reading after this many bytes. By default a Range header's end (see readLimit). */
  maxBytes?: number;
}

type Body = { kind: 'text'; value: string } | { kind: 'bytes'; value: Uint8Array };

interface Raw { status: number; headers: Record<string, string>; body: Body }

const aborted = () => Object.assign(new Error('Request aborted'), { name: 'AbortError' });

function headerOf(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const key = Object.keys(headers).find(k => k.toLowerCase() === name);
  return key ? headers[key] : undefined;
}

function withTimeout(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  // AbortSignal.timeout is missing on older Android WebViews (before Chrome 103).
  const timeout = typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(timeoutMs)
    : (() => { const t = new AbortController(); setTimeout(() => t.abort(), timeoutMs); return t.signal; })();
  if (!signal) return timeout;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout]);
  const c = new AbortController();
  const abort = () => c.abort();
  if (signal.aborted) c.abort();
  signal.addEventListener('abort', abort, { once: true });
  timeout.addEventListener('abort', abort, { once: true });
  return c.signal;
}

/** More than any video segment or playlist that gets read here. */
const MAX_BYTES = 16 * 1024 * 1024;
export const PLAYLIST_MAX_BYTES = 8 * 1024 * 1024;

/**
 * How much of an answer to read at most; undefined for no limit. A Range header is only a wish: a
 * server that ignores it sends the whole film, which CapacitorHttp then holds in memory (and again
 * as base64), enough to crash the app.
 */
export function readLimit(headers: Record<string, string>, as: Body['kind'], maxBytes?: number): number | undefined {
  const end = headerOf(headers, 'range')?.match(/^bytes=\d+-(\d+)$/)?.[1];
  if (end !== undefined) return Math.min(Number(end) + 1, maxBytes ?? MAX_BYTES);
  return maxBytes ?? (as === 'bytes' ? MAX_BYTES : undefined);
}

const fromBase64 = (data: string) => Uint8Array.from(atob(data), c => c.charCodeAt(0));

async function transport(method: 'GET' | 'POST', url: string, headers: Record<string, string>, as: Body['kind'], timeoutMs: number, signal: AbortSignal | undefined, body?: unknown, maxBytes?: number): Promise<Raw> {
  if (Capacitor.isNativePlatform()) {
    const limit = method === 'GET' ? readLimit(headers, as, maxBytes) : undefined;
    if (limit !== undefined) {
      const r = await LimitedHttp.get({ url, headers, timeoutMs, maxBytes: limit, bytes: as === 'bytes' });
      return { status: r.status, headers: r.headers, body: as === 'bytes' ? { kind: 'bytes', value: fromBase64(r.data) } : { kind: 'text', value: r.data.replace(/\r\n?/g, '\n') } };
    }
    const call = { url, headers, connectTimeout: timeoutMs, readTimeout: timeoutMs };
    const r = method === 'POST' ? await CapacitorHttp.post({ ...call, data: body }) : await CapacitorHttp.get(call);
    const data = r.data as unknown;
    return { status: r.status, headers: r.headers ?? {}, body: { kind: 'text', value: typeof data === 'string' ? data : JSON.stringify(data) } };
  }
  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: withTimeout(signal, timeoutMs)
  });
  const out: Record<string, string> = {};
  res.headers?.forEach?.((v, k) => { out[k] = v; });
  return {
    status: res.status,
    headers: out,
    body: as === 'bytes' ? { kind: 'bytes', value: new Uint8Array(await res.arrayBuffer()) } : { kind: 'text', value: await res.text() }
  };
}

async function send(method: 'GET' | 'POST', url: string, as: Body['kind'], opts: RequestOptions, body?: unknown): Promise<Body> {
  if (opts.signal?.aborted) throw aborted();
  const headers = opts.bare ? { ...opts.headers } : {
    'User-Agent': BROWSER_UA,
    ...(method === 'GET' && as === 'text' ? { 'Accept-Language': 'en-US,en;q=0.9' } : {}),
    ...(body !== undefined ? { 'Content-Type': 'application/json', Accept: 'application/json' } : {}),
    ...opts.headers
  };
  // One budget per host for every provider; throws at once when the host is closed or busy.
  await hostLimiter.acquire(url, { signal: opts.signal, background: opts.background ?? isBackground(opts.signal) });
  const r = await transport(method, url, headers, as, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, opts.signal, body, opts.maxBytes);
  if (r.status === 429) hostLimiter.penalize(url, retryAfterMs(headerOf(r.headers, 'retry-after')));
  if (r.status < 200 || r.status >= 300) throw new HttpError(r.status, isEdgeBlock(r.status, r.headers), /challenge/i.test(headerOf(r.headers, 'cf-mitigated') ?? ''));
  return r.body;
}

// ---- memo -----------------------------------------------------------------------------

const MEMO_MAX = 64;
const memo = new Map<string, { until: number; value: Promise<string> }>();

function memoKey(url: string, opts: RequestOptions): string {
  // Accept / UA / language do not change a playlist; anything that could (Referer, tokens,
  // bare header mode, byte cap) is in the key.
  const relevant = Object.entries(opts.headers ?? {})
    .filter(([k]) => !/^(accept|accept-language|user-agent)$/i.test(k))
    .sort(([a], [b]) => a.localeCompare(b));
  return `${url}\n${opts.bare ? '1' : '0'}\n${opts.maxBytes ?? ''}\n${JSON.stringify(relevant)}`;
}

function race<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(aborted());
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      v => { signal.removeEventListener('abort', onAbort); resolve(v); },
      e => { signal.removeEventListener('abort', onAbort); reject(e); }
    );
  });
}

function memoText(url: string, opts: RequestOptions & { memoMs: number }): Promise<string> {
  const key = memoKey(url, opts);
  const now = Date.now();
  const hit = memo.get(key);
  if (hit && hit.until > now) return race(hit.value, opts.signal);
  // Shared by everyone who asks meanwhile, so it is not tied to the first caller's signal; it keeps
  // the background flag (a speculative lookup still yields to the user's own requests).
  const shared = send('GET', url, 'text', { ...opts, signal: undefined, background: isBackground(opts.signal) }).then(b => b.value as string);
  memo.set(key, { until: now + opts.memoMs, value: shared });
  shared.catch(() => { if (memo.get(key)?.value === shared) memo.delete(key); });
  while (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value as string);
  return race(shared, opts.signal);
}

/** A 429, or a request refused because its host is closed / out of budget after one. */
export function isRateLimited(e: unknown): boolean {
  return (e instanceof HttpError && e.status === 429) || (e instanceof Error && e.name === 'RateLimitedError');
}

/** Forgets memoised answers (Settings > Clear Cache, tests). */
export function clearHttpMemo(): void {
  memo.clear();
}

// ---- API ------------------------------------------------------------------------------

export const http = {
  /** GET as text. Throws HttpError on a non-2xx answer, RateLimitedError when the host is closed. */
  text(url: string, opts: RequestOptions = {}): Promise<string> {
    if (opts.memoMs && opts.memoMs > 0) return memoText(url, opts as RequestOptions & { memoMs: number });
    return send('GET', url, 'text', opts).then(b => b.value as string);
  },
  /** GET and parse JSON. */
  async json<T>(url: string, opts: RequestOptions = {}): Promise<T> {
    return JSON.parse(await http.text(url, { ...opts, headers: { Accept: 'application/json', ...opts.headers } })) as T;
  },
  /** GET as bytes (e.g. the first bytes of a segment, with a Range header). */
  bytes(url: string, opts: RequestOptions = {}): Promise<Uint8Array> {
    return send('GET', url, 'bytes', opts).then(b => b.value as Uint8Array);
  },
  /** POST a JSON body; the answer as text. */
  postJson(url: string, body: unknown, opts: RequestOptions = {}): Promise<string> {
    return send('POST', url, 'text', opts, body).then(b => b.value as string);
  }
};
