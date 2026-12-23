// youtubeKey.ts - The viewer's YouTube API key, and where they stopped in each film. Small and free of
// imports, because the first screen needs it; the lookups (youtubeFilms.ts) load when there is a key.

// ---- the viewer's key -------------------------------------------------------------------------------

/** Fired on `window` when the key is added, changed or removed. */
export const YOUTUBE_KEY_EVENT = 'cinestream:youtube-key';
const KEY = 'cinestream_youtube_api_key';

export function getYouTubeKey(): string {
  try { return localStorage.getItem(KEY) ?? ''; } catch { return ''; }
}

export function setYouTubeKey(key: string): void {
  const next = key.trim();
  if (next === getYouTubeKey()) return;
  try { if (next) localStorage.setItem(KEY, next); else localStorage.removeItem(KEY); } catch { /* storage unavailable */ }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(YOUTUBE_KEY_EVENT));
}

// ---- where the viewer stopped ---------------------------------------------------------------------

const POSITIONS_KEY = 'cinestream_youtube_positions_v1';
const MAX_POSITIONS = 100;

function positions(): Array<[string, number]> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(POSITIONS_KEY) || '[]');
    return Array.isArray(v) ? v.filter((p): p is [string, number] => Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'number') : [];
  } catch { return []; }
}

export function youTubePosition(videoId: string): number {
  return positions().find(([id]) => id === videoId)?.[1] ?? 0;
}

/** Remembers the second reached; the first minute and the end credits count as not started. */
export function saveYouTubePosition(videoId: string, seconds: number, duration: number): void {
  const rest = positions().filter(([id]) => id !== videoId);
  const keep = seconds > 60 && (!duration || seconds < duration * 0.96);
  const next = keep ? [[videoId, Math.floor(seconds)] as [string, number], ...rest] : rest;
  try { localStorage.setItem(POSITIONS_KEY, JSON.stringify(next.slice(0, MAX_POSITIONS))); } catch { /* storage unavailable */ }
}
