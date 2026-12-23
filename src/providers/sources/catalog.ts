// catalog.ts - Every built-in stream source, in one place. The registry, the daily health check and
// the provider benchmark (bench/) all read this list, so a new provider is added here once.
import type { StreamExtractor } from '../core/types.ts';
import { VidLinkExtractor } from './vidlink.ts';
import { VidRockExtractor } from './vidrock.ts';
import { RivestreamExtractor } from './rivestream.ts';
import { MovyExtractor } from './movy.ts';
import { MovierulzExtractor } from './movierulz.ts';
import { FlixeoExtractor } from './flixeo.ts';
import { JellyfinSource } from './jellyfin.ts';
import { VidBoltExtractor } from './vidbolt.ts';
import { FileSunExtractor } from './filesun.ts';
import { FlixHQSource } from './flixhq.ts';
import { NetMirrorSource } from './netmirror.ts';
import { MoviezwapExtractor } from './moviezwap.ts';
import { MoviesDriveExtractor } from './moviesdrive.ts';
import { AllmovielandExtractor } from './allmovieland.ts';
import { MovieBoxExtractor } from './moviebox.ts';
import { PublicDomainSource } from './publicDomain.ts';

export interface SourceEntry {
  id: string;
  create: () => StreamExtractor;
  /** What it is for: international titles, Indian regional titles, or both. */
  focus: 'world' | 'regional' | 'both';
  /**
   * Expected to hand out a playable stream from plain requests. False for providers that mostly hand
   * their player page to the WebView sniffer (which only exists in the app).
   */
  direct: boolean;
  /** Proven on the live sites; unverified ones are ranked last. */
  verified: boolean;
  /** Needs a server the viewer sets up (not run by the health check or the benchmark). */
  selfHosted?: boolean;
  /** Carries only its own fixed list of films, so the live checks' test titles say nothing about it. */
  fixedList?: boolean;
}

// Registration order is the last tie-break in the election: proven providers first.
// Removed after the 2026-12-10 benchmark gave no stream on 402 titles: Einthusan (host gone) and the
// GDrivePlayer / StreamWish / DoodStream / FileMoon file hosts (they key files by code, not TMDB id).
// MoanaTV (4.2.0) was removed too: it answers outside apps with a "watch this on moanatv" video.
export const SOURCES: readonly SourceEntry[] = [
  // Public domain films on the Internet Archive: free to show, so it wins a tie.
  { id: 'publicdomain', create: () => new PublicDomainSource(), focus: 'world', direct: true, verified: true, fixedList: true },
  { id: 'vidlink', create: () => new VidLinkExtractor(), focus: 'world', direct: true, verified: true },
  { id: 'vidrock', create: () => new VidRockExtractor(), focus: 'world', direct: true, verified: true },
  { id: 'rivestream', create: () => new RivestreamExtractor(), focus: 'world', direct: true, verified: true },
  { id: 'movy', create: () => new MovyExtractor(), focus: 'world', direct: true, verified: true },
  { id: 'movierulz', create: () => new MovierulzExtractor(), focus: 'regional', direct: true, verified: true },
  { id: 'flixeo', create: () => new FlixeoExtractor(), focus: 'world', direct: false, verified: true },
  // Ported from Kunai in 4.2.0. Unverified until the benchmark has seen them on the live sites.
  { id: 'vidbolt', create: () => new VidBoltExtractor(), focus: 'world', direct: true, verified: false },
  { id: 'filesun', create: () => new FileSunExtractor(), focus: 'world', direct: true, verified: false },
  // Lobster's source, restored in 4.2.0: embeds only (sniffed in the app), theatre-print titles skipped.
  { id: 'flixhq2', create: () => new FlixHQSource(), focus: 'world', direct: false, verified: false },
  // Netflix / Prime Video / Hotstar mirror (OTT web releases, Indian audio tracks), added in 4.3.0.
  { id: 'netmirror', create: () => new NetMirrorSource(), focus: 'both', direct: true, verified: false },
  // Indian-language sources added in 4.3.0 (unverified until a phone test or the benchmark has seen them).
  { id: 'moviezwap', create: () => new MoviezwapExtractor(), focus: 'regional', direct: true, verified: false },
  { id: 'moviesdrive', create: () => new MoviesDriveExtractor(), focus: 'regional', direct: true, verified: false },
  { id: 'allmovieland', create: () => new AllmovielandExtractor(), focus: 'regional', direct: true, verified: false },
  { id: 'moviebox', create: () => new MovieBoxExtractor(), focus: 'both', direct: true, verified: false },
  // mov-cli's jellyplex idea: the viewer's own Jellyfin server, when they set one up (Settings).
  { id: 'jellyfin', create: () => new JellyfinSource(), focus: 'both', direct: true, verified: true, selfHosted: true }
];

/** The sources that live checks run against (not self-hosted servers, not fixed lists). */
export function publicSources(): SourceEntry[] {
  return SOURCES.filter(s => !s.selfHosted && !s.fixedList);
}
