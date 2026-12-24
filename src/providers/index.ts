// index.ts - What the rest of the app may use from the provider layer. Nothing outside src/providers
// imports a file inside it directly, so the layers below can change without touching the screens.
//
//   core/     types, manifests, the HTTP client and per-host limits, stream facts, language/print rules,
//             remote config
//   sources/  one file per site (how to get a stream for a title there)
//   engine/   the registry, the lookup planner and race, the sniffer queue, the stream election
//   service/  the resolver (this API), saved links, background scheduling, speculation, revalidation,
//             subtitles, timings
import { clearHttpMemo } from './core/http.ts';
import { TtlStore } from './core/ttlStore.ts';
import { clearResolvedStreams } from './service/resolver.ts';
import { clearStreamStore } from './service/streamStore.ts';
import { JellyfinSource } from './sources/jellyfin.ts';
import { playbackRecord } from './core/playbackRecord.ts';

export {
  Priority, discoverMoreServers, forgetStream, onServersChanged, prefetchStream, prefetchUpcomingEpisodes, refreshSavedStream, resolveStream, serverOptionsFor, warmStreams,
  type ResolvedStream, type StreamParams
} from './service/resolver.ts';
export { healthLabel, type ServerOption } from './service/serverOptions.ts';
export { streamStoreSize } from './service/streamStore.ts';
export { setStreamPlaying, startStreamRevalidator } from './service/revalidator.ts';
export { initSpeculation } from './service/speculation.ts';
export { clearTimings, formatTimingReport, getTimings, summarize } from './service/timings.ts';
export { removeUserAddon, setAddonEnabled, subscribeUserAddons, type UserAddon } from './service/userAddons.ts';
export { loadProviderConfig } from './core/providerConfig.ts';
export {
  formatHealthReport, runHealthCheck, sortReports, SPEED_LABELS, VERDICT_LABELS,
  type HealthCheckTitle, type ProviderReport, type ProviderVerdict, type SpeedRating, type StreamReport
} from './service/healthCheck.ts';
export { forgetNetMirrorSession, getNetMirrorSession, sessionExpiresAt, verifyNetMirror, type NetMirrorSession } from './sources/netmirrorSession.ts';
export { forgetServerPick, rememberServerPick, serverPickFor } from './service/serverPicks.ts';
export { LANGUAGE_NAMES, languageName } from './core/language.ts';
export type { ExtractedStream, ExtractorSubtitle } from './core/types.ts';

/**
 * Forgets everything the provider layer keeps only to be faster (Settings > Clear Cache): saved links,
 * lookups in memory, title-id maps and search results of the scraping sources, memoised requests. The learned provider health stays: it is not a copy of any content.
 */
export async function clearProviderCaches(): Promise<void> {
  clearResolvedStreams();
  clearHttpMemo();
  TtlStore.clearAll();
  await clearStreamStore();
}

/** Settings > Sources > Stremio Add-ons: checks the address and adds the add-on, or says what is wrong. */
export async function addAddon(address: string): Promise<{ ok: boolean; message: string }> {
  return (await import('./service/addonManifest.ts')).addAddon(address);
}

/** Settings > Sources > Jellyfin "Test": the server's name, or what went wrong. */
export function testJellyfinConnection(): Promise<{ ok: boolean; message: string }> {
  return new JellyfinSource().testConnection();
}

/**
 * What the player saw of a provider's stream: `ok` after a few minutes watched without a failure,
 * not ok when it gave up on the stream (a reload, a switch to another server). Providers whose
 * streams keep failing once playing are then picked after the others (see core/playbackRecord.ts).
 */
export function reportPlayback(serverId: string | undefined, ok: boolean): void {
  if (ok) playbackRecord.played(serverId);
  else playbackRecord.failed(serverId);
}
