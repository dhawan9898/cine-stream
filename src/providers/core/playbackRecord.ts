// playbackRecord.ts - What actually playing each provider's streams has shown.
//
// The lookup judges a stream before it plays: it answers, its playlist is the right length, its
// resolution. Some providers pass all of that and still fail once playing (a CDN that drops after a
// few minutes, segments that stop loading). Only the player sees that, so it reports here:
//   - played: the viewer watched a few minutes of the provider's stream without a failure;
//   - failed: the player gave up on the provider's stream (a reload, or a switch to another server).
// A provider whose streams fail more often than they play is "demoted": the election ranks it after
// the others of the same print and language (see election.ts). The counts are small and recent ones
// weigh more (they are halved past a cap), so a provider that recovers is restored after a few plays.

import type { KeyValueStore } from './providerStats.ts';

const STORAGE_KEY = 'cinestream_playback_record_v1';
/** Outcomes needed before a provider can be demoted: one bad evening must not bury it. */
export const MIN_OUTCOMES = 4;
/** Past this many outcomes both counts are halved, so recent plays outweigh old ones. */
const CAP = 20;

interface Tally { played: number; failed: number }

export class PlaybackRecord {
  private tallies: Record<string, Tally> = {};
  private readonly store?: KeyValueStore;

  constructor(store: KeyValueStore | undefined = (() => { try { return globalThis.localStorage; } catch { return undefined; } })()) {
    this.store = store;
    try {
      const raw = store?.getItem(STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) as Record<string, Tally> : {};
      for (const [id, t] of Object.entries(parsed ?? {})) {
        if (t && Number.isFinite(t.played) && Number.isFinite(t.failed)) this.tallies[id] = { played: t.played, failed: t.failed };
      }
    } catch { /* unreadable: start over */ }
  }

  private note(serverId: string | undefined, ok: boolean): void {
    if (!serverId) return;
    const t = this.tallies[serverId] ?? { played: 0, failed: 0 };
    if (ok) t.played++; else t.failed++;
    if (t.played + t.failed > CAP) { t.played /= 2; t.failed /= 2; }
    this.tallies[serverId] = t;
    try { this.store?.setItem(STORAGE_KEY, JSON.stringify(this.tallies)); } catch { /* storage unavailable */ }
  }

  /** The viewer watched a few minutes of this provider's stream. */
  played(serverId: string | undefined): void { this.note(serverId, true); }

  /** The player gave up on this provider's stream. */
  failed(serverId: string | undefined): void { this.note(serverId, false); }

  /** Its streams fail more often than they play, over enough plays to say so. */
  demoted(serverId: string | undefined): boolean {
    const t = serverId ? this.tallies[serverId] : undefined;
    if (!t || t.played + t.failed < MIN_OUTCOMES) return false;
    return t.failed > t.played;
  }

  /** Share of plays that went fine, for diagnostics and the Servers tile; undefined before any. */
  successRate(serverId: string): number | undefined {
    const t = this.tallies[serverId];
    return t && t.played + t.failed > 0 ? t.played / (t.played + t.failed) : undefined;
  }

  clear(): void {
    this.tallies = {};
    try { this.store?.setItem(STORAGE_KEY, '{}'); } catch { /* storage unavailable */ }
  }
}

export const playbackRecord = new PlaybackRecord();
