// netmirrorSession.ts - The viewer's NetMirror session. NetMirror plays only for sessions that passed
// its "are you human" page; the viewer passes it themselves (Settings > Sources > NetMirror), the
// app keeps the session cookie the site set, and the provider sends it until the site stops taking
// it. Nothing here solves or skips the check.
import { Capacitor } from '@capacitor/core';
import { SiteSession } from '../../plugins/siteSessionPlugin.ts';
import { http } from '../core/http.ts';
import { firstSuccess } from './common.ts';

export interface NetMirrorSession {
  /** The site's address the session belongs to (https origin). */
  origin: string;
  /** The `t_hash_t` cookie value. */
  token: string;
  /** The WebView's User-Agent when the check was passed (the session may be tied to it). */
  userAgent: string;
  /** When the check was passed (ms). */
  at: number;
  /**
   * The site's other cookies from the check (e.g. its Cloudflare clearance, which is tied to the
   * same User-Agent), sent with every request so the site sees the same browser. "name=value; …".
   */
  siteCookies?: string;
}

const STORAGE_KEY = 'cinestream_netmirror_session_v1';
/** The site's sessions last 12 h; an older one is not offered. */
export const SESSION_TTL_MS = 12 * 60 * 60_000;
const DISCOVERY = ['https://mobiledetects.com', 'https://mobiledetect.app', 'https://mobidetect.art', 'https://mobidetect.cc'];
const DEFAULT_ORIGIN = 'https://net89.cc';
const COOKIE = 't_hash_t';

// ---- pure (tested) ----------------------------------------------------------------------

/** The https origin a discovery answer names, or null. */
export function originFromToken(tokenHash: string | undefined): string | null {
  if (!tokenHash) return null;
  try {
    const u = new URL(atob(tokenHash.trim().replace(/-/g, '+').replace(/_/g, '/')).trim());
    return u.protocol === 'https:' && !u.username && !u.password ? u.origin : null;
  } catch {
    return null;
  }
}

/**
 * When the site's token says it was issued ("…::…::<unix seconds>…"), or undefined. A token can
 * be older than our record of it (a session the WebView already had).
 */
export function tokenIssuedMs(token: string): number | undefined {
  let t = token;
  try { t = decodeURIComponent(token); } catch { /* keep as is */ }
  const stamp = t.split('::')[2];
  return stamp && /^\d{10}$/.test(stamp) ? Number(stamp) * 1000 : undefined;
}

/** Cookies the provider sets itself, never taken from the WebView. */
const OWN_COOKIES = new Set([COOKIE, 'hd', 'ott']);

/** The WebView's cookie header for the site, minus the ones the provider sets, as "a=1; b=2". */
export function otherCookies(all: string | undefined): string {
  if (!all) return '';
  return all
    .split(';')
    .map((p) => p.trim())
    .filter((p) => /^[A-Za-z0-9_\-.]+=[^;\r\n,]*$/.test(p) && !OWN_COOKIES.has(p.slice(0, p.indexOf('=')).toLowerCase()))
    .join('; ');
}

/** The https origin of a value the WebView reported, or null. */
export function httpsOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password ? u.origin : null;
  } catch {
    return null;
  }
}

/** A stored session if it is well-formed and not past its lifetime. */
export function usableSession(raw: unknown, now = Date.now()): NetMirrorSession | null {
  if (!raw || typeof raw !== 'object') return null;
  const s = raw as Partial<NetMirrorSession>;
  if (typeof s.origin !== 'string' || typeof s.token !== 'string' || typeof s.userAgent !== 'string' || typeof s.at !== 'number') return null;
  if (!/^https:\/\/[^/]+$/.test(s.origin) || !s.token || s.token.includes('::99') || /[;\r\n]/.test(s.token)) return null;
  if (s.siteCookies !== undefined && (typeof s.siteCookies !== 'string' || otherCookies(s.siteCookies) !== s.siteCookies)) return null;
  const issued = Math.min(s.at, tokenIssuedMs(s.token) ?? s.at);
  return now - issued < SESSION_TTL_MS ? (s as NetMirrorSession) : null;
}

/** When the session runs out (ms), for Settings. */
export function sessionExpiresAt(s: NetMirrorSession): number {
  return Math.min(s.at, tokenIssuedMs(s.token) ?? s.at) + SESSION_TTL_MS;
}

// ---- store ------------------------------------------------------------------------------

export function getNetMirrorSession(): NetMirrorSession | null {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    return raw ? usableSession(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

function saveSession(s: NetMirrorSession | null): void {
  try {
    if (s) globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(s));
    else globalThis.localStorage?.removeItem(STORAGE_KEY);
  } catch { /* storage unavailable */ }
}

/** The site no longer takes the session (it served its teaser): the viewer has to verify again. */
export function forgetNetMirrorSession(): void {
  saveSession(null);
}

// ---- verify -----------------------------------------------------------------------------

async function mobileOrigin(): Promise<string> {
  const origin = await firstSuccess(DISCOVERY.map(async site => {
    try {
      const body = await http.text(`${site}/check.php`, { headers: { Accept: 'application/json' }, timeoutMs: 3500 });
      return originFromToken((JSON.parse(body) as { token_hash?: string }).token_hash);
    } catch {
      return null;
    }
  }));
  return origin ?? DEFAULT_ORIGIN;
}

export type VerifyOutcome = { ok: true; session: NetMirrorSession } | { ok: false; reason: 'unsupported' | 'cancelled' | 'timedOut' | 'failed' };

/**
 * Settings > Sources > NetMirror "Verify": the site's check page, full screen, for the viewer to
 * pass. Resolves once the site has set its session cookie, or when the viewer closes the page.
 */
export async function verifyNetMirror(): Promise<VerifyOutcome> {
  if (!Capacitor.isNativePlatform()) return { ok: false, reason: 'unsupported' };
  try {
    const origin = await mobileOrigin();
    const res = await SiteSession.verify({ url: `${origin}/verify`, cookieName: COOKIE, title: 'Verify NetMirror', timeoutMs: 10 * 60_000 });
    if (res.cancelled) return { ok: false, reason: 'cancelled' };
    if (res.timedOut) return { ok: false, reason: 'timedOut' };
    // The site sends the viewer on to its current domain after the check; the session is that site's.
    const site = httpsOrigin(res.origin) ?? origin;
    const session = usableSession({
      origin: site,
      token: res.value ?? '',
      userAgent: res.userAgent ?? '',
      at: Date.now(),
      siteCookies: otherCookies(res.cookies)
    });
    if (!session) return { ok: false, reason: 'failed' };
    saveSession(session);
    return { ok: true, session };
  } catch {
    return { ok: false, reason: 'failed' };
  }
}
