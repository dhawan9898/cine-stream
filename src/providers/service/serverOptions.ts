// serverOptions.ts - The player's server list: one row per provider that really returned a playable
// stream for this title, with what the stream offers (audio tracks, qualities) and a health index.
// Providers that found nothing, only an embed page, or a link now known dead are not listed.
//
// Pure (no storage, no network): resolver.ts#serverOptionsFor feeds it the title's saved links.
import { heightOf } from '../core/streamCheck.ts';
import type { ExtractedStream } from '../core/types.ts';

export interface ServerOption {
  serverId: string;
  serverName: string;
  /** Audio tracks the stream offers: the languages in the file plus the other languages it lists. */
  audioTracks: number;
  /** Language names when known ("Hindi"), else empty. */
  audioLanguages: string[];
  /** Qualities offered, tallest first ("1080p", "720p"). Empty when the stream does not say. */
  qualities: string[];
  /** 0-100: how fast the stream was found, weighed by how often the provider delivers. */
  health: number;
  /** Ms from the start of the lookup to the stream; absent for a link saved by an older version. */
  resolveMs?: number;
  /** The stream playing now. */
  playing: boolean;
  /** The fastest-and-sharpest of the list (set on at most one row, and only when there is a choice). */
  recommended: boolean;
}

/** At or under this the stream came back as fast as a provider can answer. */
const FAST_MS = 800;
/** At or over this (the race deadline) a stream is as slow as a lookup allows. */
const SLOW_MS = 14_000;
const MIN_LATENCY_SCORE = 10;
/** A provider with no measured time yet is shown as middling rather than as healthy. */
const UNMEASURED_HEALTH = 50;

/**
 * 0-100 from how long the stream took to be found (800 ms or less: 100; the race deadline: 10) and,
 * when the app has learned it, how often the provider succeeds (rate 0-1: a provider that always
 * fails scores half). Higher is better.
 */
export function healthIndex(resolveMs: number | undefined, successRate?: number): number {
  if (resolveMs === undefined || !Number.isFinite(resolveMs) || resolveMs < 0) return UNMEASURED_HEALTH;
  const t = Math.min(1, Math.max(0, (resolveMs - FAST_MS) / (SLOW_MS - FAST_MS)));
  const latency = 100 - (100 - MIN_LATENCY_SCORE) * t;
  const rate = successRate === undefined ? 1 : Math.min(1, Math.max(0, successRate));
  return Math.round(latency * (0.5 + 0.5 * rate));
}

/** "Excellent" / "Good" / "Fair" / "Slow" for a health index. */
export function healthLabel(health: number): 'Excellent' | 'Good' | 'Fair' | 'Slow' {
  return health >= 80 ? 'Excellent' : health >= 60 ? 'Good' : health >= 35 ? 'Fair' : 'Slow';
}

const norm = (s: string) => s.trim().toLowerCase();

function audioOf(s: ExtractedStream): { count: number; languages: string[] } {
  const own = (s.languages ?? []).filter(Boolean);
  const seen = new Set(own.map(norm));
  const languages = [...own];
  for (const a of s.audios ?? []) {
    const label = a.label?.trim();
    if (!label || seen.has(norm(label))) continue;
    seen.add(norm(label));
    languages.push(label);
  }
  // A stream that names no language still has one audio track.
  return { count: Math.max(1, languages.length), languages };
}

function qualitiesOf(s: ExtractedStream): string[] {
  const byHeight = new Map<number, string>();
  const unnamed: string[] = [];
  const seenUnnamed = new Set<string>();
  const add = (q: string | number | undefined) => {
    const h = heightOf(q);
    if (h === undefined) {
      const trimmed = typeof q === 'string' ? q.trim() : '';
      if (trimmed && !seenUnnamed.has(norm(trimmed))) {
        seenUnnamed.add(norm(trimmed));
        unnamed.push(trimmed);
      }
      return;
    }
    if (!byHeight.has(h)) byHeight.set(h, h >= 2160 ? '4K' : `${h}p`);
  };
  add(s.height);
  add(s.quality);
  for (const q of s.qualities ?? []) add(q.quality);
  return [...[...byHeight.entries()].sort((a, b) => b[0] - a[0]).map(([, label]) => label), ...unnamed];
}

const tallest = (s: ExtractedStream) => Math.max(s.height ?? 0, ...(s.qualities ?? []).map(q => heightOf(q.quality) ?? 0), heightOf(s.quality) ?? 0);

/**
 * One option per server that has a playable link. `links` are the title's saved links (the caller
 * leaves out dead ones); a server with several links shows its fastest, sharpest one. `rates` is each
 * provider's learned success rate (0-1), optional. Best health first; the playing server is marked.
 */
export function buildServerOptions(
  links: readonly ExtractedStream[],
  playingServerId?: string,
  rates: Readonly<Record<string, number>> = {}
): ServerOption[] {
  const best = new Map<string, ExtractedStream>();
  for (const s of links) {
    if (!s || !s.url || s.isFallbackEmbed || !s.serverId) continue;
    const have = best.get(s.serverId);
    if (!have || tallest(s) > tallest(have) || (tallest(s) === tallest(have) && (s.resolveMs ?? Infinity) < (have.resolveMs ?? Infinity))) {
      best.set(s.serverId, s);
    }
  }
  const options: ServerOption[] = [...best.values()].map(s => {
    const audio = audioOf(s);
    return {
      serverId: s.serverId!,
      serverName: s.serverName || s.serverId!,
      audioTracks: audio.count,
      audioLanguages: audio.languages,
      qualities: qualitiesOf(s),
      health: healthIndex(s.resolveMs, rates[s.serverId!]),
      resolveMs: s.resolveMs,
      playing: s.serverId === playingServerId,
      recommended: false
    };
  });
  options.sort((a, b) => b.health - a.health || a.serverName.localeCompare(b.serverName));
  if (options.length > 1 && options[0].resolveMs !== undefined) options[0].recommended = true;
  return options;
}
