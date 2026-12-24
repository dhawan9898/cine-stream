// The pure decisions of getting a stream going again, shared by both players.

/** How old the next episode's link may get before it is renewed: the native player drops it at 15 minutes. */
export const NEXT_LINK_RENEW_MS = 12 * 60 * 1000;

export const nextEpisodeLinkIsAging = (sentAt: number, now: number): boolean =>
  sentAt > 0 && now - sentAt >= NEXT_LINK_RENEW_MS;

/**
 * The server to blame when the player asks for a new stream: the loaded one's, unless that stream
 * belongs to another episode (the wanted one never arrived). `wanted` is left out for a movie.
 */
export function failedServerOf(
  loaded: { season?: number; episode?: number; serverId?: string } | null,
  wanted?: { season: number; episode: number }
): string | undefined {
  if (!loaded || (wanted && (loaded.season !== wanted.season || loaded.episode !== wanted.episode))) return undefined;
  return loaded.serverId;
}

/** Tries an HLS stream again. Without a parsed manifest there is nothing to resume: load it afresh. */
export function retryLoad(
  hls: { levels: unknown[]; startLoad: (position: number) => void; loadSource: (url: string) => void },
  url: string,
  positionSec: number
): void {
  if (hls.levels.length === 0) hls.loadSource(url);
  else hls.startLoad(Math.max(0, positionSec));
}
