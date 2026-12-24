// cloudAccount.ts - CineStream's account: what is synced between devices, and when.
import { Capacitor } from '@capacitor/core';
import { createTextStore, libraryDb } from 'streamkit/core/libraryStore.ts';
import { createCloudSync } from './cloudSync.ts';
import { sameCollection, type CollectionSpec } from './cloudMerge.ts';
import { ExoPlayerPlugin } from '../plugins/exoPlayerPlugin.ts';
import {
  applySyncedState, libraryInDatabase, librarySnapshot, libraryStored, openLibrary, subscribeLibraryChanges, withoutRemoved, type RemovedLog, type WatchHistoryItem,
  EPISODES_MAX, EPISODES_MAX_OLD, HISTORY_MAX, HISTORY_MAX_OLD
} from './historyService.ts';
import { applyTheme, isTheme } from './themeService.ts';

const env = (typeof import.meta !== 'undefined' && import.meta.env) || ({} as Record<string, string | undefined>);

// The player's Enhance settings live in native preferences; on the web there are none.
async function readEnhance(): Promise<string | undefined> {
  if (!Capacitor.isNativePlatform()) return undefined;
  try { return (await ExoPlayerPlugin.getEnhancePrefs()).json; } catch { return undefined; }
}

async function writeEnhance(json: string): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  try { await ExoPlayerPlugin.setEnhancePrefs({ json }); } catch { /* an older native build: ignore */ }
}

const collections: Record<string, CollectionSpec> = {
  // Continue Watching: one entry per title, the newest progress wins.
  history: { type: 'list', key: i => `${i.type}|${i.id}`, stamp: i => Number(i.lastWatchedAt), max: HISTORY_MAX, oldCap: HISTORY_MAX_OLD },
  bookmarks: { type: 'list', key: i => `${i.mediaType}|${i.id}` },
  // Progress of every episode watched, keyed "id|season|episode".
  episodeLog: { type: 'map', stamp: v => Number((v as { at?: number } | null)?.at), max: EPISODES_MAX, oldCap: EPISODES_MAX_OLD },
  // Titles removed from history ("type|id", "*" for a cleared history) -> when: a removal on
  // one device removes the title everywhere, and no copy that still has it brings it back.
  historyRemoved: { type: 'map', stamp: v => Number(v) },
  preferences: { type: 'settings' },
  // Player Enhance settings (sharpening, glow, colour, audio, subtitle look), native only.
  enhance: { type: 'settings', json: true }
};

const db = libraryDb();
const texts = createTextStore(db, 'cloud-base:');

let applyingSync = false;

export const cloud = createCloudSync({
  app: 'cinestream',
  url: env.VITE_SUPABASE_URL as string | undefined,
  anonKey: env.VITE_SUPABASE_ANON_KEY as string | undefined,
  collections,
  // With the history itself, and only used with it: a base without its history would make every
  // title look removed.
  largeBase: db ? {
    kinds: ['history', 'episodeLog'],
    load: async kind => { await openLibrary(); if (!libraryInDatabase()) throw new Error('No database'); return texts.load(kind); },
    save: async (kind, text) => {
      if (text === null) return texts.save(kind, null);
      if (!libraryInDatabase()) return;
      // Never ahead of the history: that has to be in the database (again) first.
      await libraryStored();
      await texts.save(kind, text);
    }
  } : undefined,
  read: async () => {
    // Before the database is open only the newest titles are here; the rest must not look removed.
    await openLibrary();
    await libraryStored();
    const enhance = await readEnhance();
    const state: Record<string, unknown> = librarySnapshot();
    if (enhance !== undefined) state.enhance = enhance;
    return state;
  },
  // What is pushed and written has the removed titles taken out.
  reconcile: state => {
    const removed = (state.historyRemoved ?? {}) as RemovedLog;
    const kept = withoutRemoved(
      Array.isArray(state.history) ? state.history as WatchHistoryItem[] : [],
      (state.episodeLog && typeof state.episodeLog === 'object' ? state.episodeLog : {}) as Parameters<typeof withoutRemoved>[1],
      removed
    );
    const next: Record<string, unknown> = { ...state, history: kept.history, episodeLog: kept.episodeLog };
    // The key to the viewer's own server stays on the device (see shareablePrefs); earlier app
    // versions uploaded it, and this takes it out of the cloud again.
    if (state.preferences && typeof state.preferences === 'object') {
      const { jellyfinApiKey: _key, ...shared } = state.preferences as Record<string, unknown>;
      next.preferences = shared;
    }
    return next;
  },
  write: async (state, seen) => {
    const { enhance, ...rest } = state;
    const now: Record<string, unknown> = librarySnapshot();
    if (Object.keys(rest).some(kind => !sameCollection(collections[kind], now[kind], seen[kind]))) return false;
    // The theme is applied, not only saved, when it was changed on another device. First, so that
    // Settings finds it when it hears about the new state.
    const themeOf = (s: Record<string, unknown>) => (s.preferences as { theme?: unknown } | undefined)?.theme;
    const theme = themeOf(state);
    if (theme !== themeOf(seen) && isTheme(theme)) applyTheme(theme);
    applyingSync = true;
    try {
      applySyncedState(rest as Parameters<typeof applySyncedState>[0]);
    } finally {
      applyingSync = false;
    }
    if (typeof enhance === 'string' && !sameCollection(collections.enhance, enhance, seen.enhance)) await writeEnhance(enhance);
    await libraryStored();
    return true;
  }
});

let started = false;
/** Syncs at launch, when the app comes back to the front or online, and a few seconds after anything changes. */
export function startCloudSync(): void {
  if (started || !cloud.getStatus().configured) return;
  started = true;
  subscribeLibraryChanges(() => { if (!applyingSync) cloud.schedule(); });
  // On Android the page always counts as visible (KeepAliveWebView): the app sends its own event when
  // it comes back to the front, also after the player closes.
  window.addEventListener('streamkit:resume', () => void cloud.syncNow());
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void cloud.syncNow(); });
  window.addEventListener('online', () => void cloud.syncNow());
  void cloud.syncNow();
}
