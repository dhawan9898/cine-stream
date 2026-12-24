// serverPicks.ts - The server the viewer picked by hand for a show, kept for its next episodes.
//
// Picking a server in the player's Servers tile used to last only while the player stayed open. A
// viewer who settled on one server for a series had to pick it again for every episode they opened
// later. The pick is now kept per show (not per episode) and the player asks for that server first.
// It is dropped when that server's stream fails, so a dead server is not asked first for ever.

const STORAGE_KEY = 'cinestream_server_picks_v1';
const MAX_SHOWS = 200;
const KEEP_MS = 60 * 24 * 60 * 60 * 1000;

export interface ShowRef { type: 'movie' | 'tv'; id: number }

type Picks = Record<string, { serverId: string; at: number }>;

const keyOf = (show: ShowRef) => `${show.type}|${show.id}`;

function storage(): Storage | undefined {
  try { return globalThis.localStorage; } catch { return undefined; }
}

function read(): Picks {
  try {
    const parsed: unknown = JSON.parse(storage()?.getItem(STORAGE_KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Picks = {};
    for (const [k, v] of Object.entries(parsed)) {
      const p = v as { serverId?: unknown; at?: unknown } | null;
      if (p && typeof p.serverId === 'string' && p.serverId && typeof p.at === 'number' && Number.isFinite(p.at)) {
        out[k] = { serverId: p.serverId, at: p.at };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function write(picks: Picks, now = Date.now()): void {
  // Newest first; drop expired picks and past the cap the oldest picks go.
  const kept = Object.entries(picks)
    .filter(([, p]) => now - p.at < KEEP_MS)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, MAX_SHOWS);
  try { storage()?.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(kept))); } catch { /* storage unavailable */ }
}

/** The viewer picked `serverId` for this show. */
export function rememberServerPick(show: ShowRef, serverId: string, now = Date.now()): void {
  if (!serverId) return;
  write({ ...read(), [keyOf(show)]: { serverId, at: now } }, now);
}

/** The server the viewer picked for this show, while the pick is recent enough to still mean something. */
export function serverPickFor(show: ShowRef, now = Date.now()): string | undefined {
  const pick = read()[keyOf(show)];
  return pick && now - pick.at < KEEP_MS ? pick.serverId : undefined;
}

/** Forgets every pick of a server that is no longer in use (removed, or switched off by the config). */
export function dropPicksOfUnusedServers(inUse: (serverId: string) => boolean): void {
  const picks = read();
  const kept = Object.entries(picks).filter(([, p]) => inUse(p.serverId));
  if (kept.length !== Object.keys(picks).length) write(Object.fromEntries(kept));
}

/** Forgets the show's pick (all of it, or only when it is `serverId`: that server's stream just failed). */
export function forgetServerPick(show: ShowRef, serverId?: string): void {
  const picks = read();
  const pick = picks[keyOf(show)];
  if (!pick || (serverId && pick.serverId !== serverId)) return;
  delete picks[keyOf(show)];
  write(picks);
}
