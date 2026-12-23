// historyService.ts - Watch history, continue watching & watchlist persistence
import type { MediaItem, MediaType } from './tmdb.ts';
import { createChangeNotifier, parseValidatedList } from 'streamkit/core/library.ts';

export interface WatchHistoryItem {
  id: number;
  type: MediaType;
  title: string;
  poster: string;
  backdrop: string;
  // Kept so taste can be learned without refetching details.
  genreIds?: number[];
  language?: string;
  season?: number;
  episode?: number;
  episodeName?: string;
  progressPercent: number; // 0 to 100
  positionMs?: number;
  durationMs?: number;
  lastWatchedAt: number;
}

export interface UserPreferences {
  defaultServer: string;
  autoplayNext: boolean;
  theme: string;
  // Language code ('en', 'hi', ...) or '' for automatic / off.
  audioLanguage: string;
  subtitleLanguage: string;
  // Cap video at 720p on mobile data.
  dataSaver: boolean;
  // Highest video height (px) fetched by Downloads.
  downloadQuality: '1080' | '720' | '480';
  // Prepare the stream while a title page is open, so Play starts almost at once.
  preloadStreams: boolean;
  // 'Auto' or a rendition such as '720p' / '1080p', used when the stream offers it.
  defaultQuality: string;
  // The viewer's own Jellyfin server (Settings > Sources); empty when not set up.
  jellyfinUrl: string;
  jellyfinApiKey: string;
}

const HISTORY_KEY = 'cinestream_watch_history';
const BOOKMARKS_KEY = 'cinestream_bookmarks';
const PREFS_KEY = 'cinestream_preferences';

const DEFAULT_PREFS: UserPreferences = {
  defaultServer: 'vidsrc',
  autoplayNext: true,
  theme: 'dark',
  audioLanguage: '',
  subtitleLanguage: '',
  dataSaver: false,
  downloadQuality: '720',
  preloadStreams: true,
  defaultQuality: 'Auto',
  jellyfinUrl: '',
  jellyfinApiKey: ''
};

// In-Memory state caches to eliminate redundant JSON parsing on renders
let cachedHistory: WatchHistoryItem[] | null = null;
let cachedBookmarks: MediaItem[] | null = null;
let cachedPrefs: UserPreferences | null = null;

// Change notifications. Progress saves use notify(false), which is held back
// while the player is open (see setPlaybackActive) so screens underneath don't
// re-render on every save.
const library = createChangeNotifier();
const notify = library.notify;
export const subscribeLibraryChanges = library.subscribe;
export const setPlaybackActive = library.setPlaybackActive;

// Stored entries with the wrong shape (an interrupted write, an old build) are
// dropped one by one instead of crashing whichever screen renders them.
const isHistoryItem = (v: unknown): boolean => {
  const h = v as Partial<WatchHistoryItem> | null;
  return !!h && typeof h.id === 'number' && (h.type === 'movie' || h.type === 'tv') &&
    typeof h.title === 'string' && typeof h.progressPercent === 'number';
};
const isMediaItem = (v: unknown): boolean => {
  const m = v as Partial<MediaItem> | null;
  return !!m && typeof m.id === 'number' && (m.mediaType === 'movie' || m.mediaType === 'tv') && typeof m.title === 'string';
};

// Removals, kept so a removed title stays removed: "type|id" -> when it was removed, and "*" -> when
// the whole history was cleared. Synced between devices (cloudAccount.ts). Without them a sync that
// was running when the title was removed, or a device / cloud copy that still had it, wrote it back.
// An entry watched again after its removal is newer than the removal and is kept.
const REMOVED_KEY = 'cinestream_history_removed';
const REMOVED_MAX = 1000;
const ALL = '*';
export type RemovedLog = Record<string, number>;
let cachedRemoved: RemovedLog | null = null;

/** True for a plain `{}` object, false for null, arrays and primitives. */
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function readRemoved(): RemovedLog {
  if (cachedRemoved) return cachedRemoved;
  try {
    const parsed = JSON.parse(localStorage.getItem(REMOVED_KEY) || '{}');
    cachedRemoved = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    cachedRemoved = {};
  }
  return cachedRemoved!;
}

function writeRemoved(log: RemovedLog): void {
  const keys = Object.keys(log).filter(k => k !== ALL);
  if (keys.length > REMOVED_MAX) {
    keys.sort((a, b) => log[a] - log[b]).slice(0, keys.length - REMOVED_MAX).forEach(k => delete log[k]);
  }
  cachedRemoved = log;
  try { localStorage.setItem(REMOVED_KEY, JSON.stringify(log)); } catch { /* storage full */ }
}

const removedAt = (log: RemovedLog, type: string, id: number) => Math.max(Number(log[`${type}|${id}`]) || 0, Number(log[ALL]) || 0);

/** History entries and episode progress that were removed after they were saved are left out. */
export function withoutRemoved(history: WatchHistoryItem[], episodeLog: EpisodeLog, log: RemovedLog): { history: WatchHistoryItem[]; episodeLog: EpisodeLog } {
  const keptHistory = history.filter(h => (Number(h.lastWatchedAt) || 0) > removedAt(log, h.type, h.id));
  const keptLog: EpisodeLog = {};
  for (const [k, v] of Object.entries(episodeLog)) {
    const id = Number(k.split('|')[0]);
    if ((Number(v?.at) || 0) > removedAt(log, 'tv', id)) keptLog[k] = v;
  }
  return { history: keptHistory, episodeLog: keptLog };
}

// NaN and Infinity serialise to null, which would make a saved entry fail validation on the next start.
const finiteOr0 = (n: number): number => (Number.isFinite(n) ? n : 0);

// 1. Watch History
export function getWatchHistory(): WatchHistoryItem[] {
  if (cachedHistory !== null) return cachedHistory;
  try {
    cachedHistory = parseValidatedList<WatchHistoryItem>(localStorage.getItem(HISTORY_KEY), isHistoryItem);
    return cachedHistory;
  } catch {
    cachedHistory = [];
    return cachedHistory;
  }
}

export function getMediaWatchHistory(id: number, type: MediaType): WatchHistoryItem | undefined {
  return getWatchHistory().find(h => h.id === id && h.type === type);
}

export function getResumePositionMs(
  id: number,
  type: MediaType,
  season?: number,
  episode?: number
): number {
  const item = getMediaWatchHistory(id, type);
  if (!item) return 0;
  if (type === 'tv') {
    const targetSeason = season ?? 1;
    const targetEpisode = episode ?? 1;
    if ((item.season ?? 1) !== targetSeason || (item.episode ?? 1) !== targetEpisode) {
      return 0;
    }
  }
  if (item.progressPercent >= 96) return 0;
  return item.positionMs && item.positionMs > 0 ? Math.round(item.positionMs) : 0;
}

export function saveWatchProgress(item: {
  media: MediaItem;
  season?: number;
  episode?: number;
  episodeName?: string;
  progressPercent: number;
  positionMs?: number;
  durationMs?: number;
}): void {
  try {
    const history = getWatchHistory().slice();
    const existingIndex = history.findIndex(h => h.id === item.media.id && h.type === item.media.mediaType);

    const record: WatchHistoryItem = {
      id: item.media.id,
      type: item.media.mediaType,
      title: item.media.title,
      poster: item.media.poster,
      backdrop: item.media.backdrop,
      genreIds: item.media.genreIds?.length ? item.media.genreIds : history[existingIndex]?.genreIds,
      language: item.media.language ?? history[existingIndex]?.language,
      season: item.season,
      episode: item.episode,
      episodeName: item.episodeName,
      progressPercent: Math.min(100, Math.max(0, finiteOr0(item.progressPercent))),
      positionMs: Number.isFinite(item.positionMs) ? Math.max(0, Math.round(item.positionMs!)) : undefined,
      durationMs: Number.isFinite(item.durationMs) ? Math.max(0, Math.round(item.durationMs!)) : undefined,
      lastWatchedAt: Date.now()
    };

    if (existingIndex !== -1) {
      history.splice(existingIndex, 1);
    }
    history.unshift(record);

    // Keep top 30 history items
    const trimmed = history.slice(0, 30);
    cachedHistory = trimmed;
    localStorage.setItem(HISTORY_KEY, JSON.stringify(trimmed));
    if (item.media.mediaType === 'tv' && item.positionMs !== undefined && item.durationMs !== undefined) {
      recordEpisode(item.media.id, item.season ?? 1, item.episode ?? 1, item.positionMs, item.durationMs);
    }
    notify(false);
  } catch {}
}

// Per-episode progress, kept for every episode watched (the history list above
// holds only the latest episode per title), so the episode list can show what
// has been seen and what is half-finished.
const EPISODE_LOG_KEY = 'cinestream_episode_log';
const EPISODE_LOG_MAX = 600;
export interface EpisodeProgress { positionMs: number; durationMs: number }
type EpisodeLog = Record<string, EpisodeProgress & { at: number }>;
let cachedEpisodeLog: EpisodeLog | null = null;
const episodeKey = (id: number, season: number, episode: number) => `${id}|${season}|${episode}`;

/** Keeps only well-formed episode entries (a null or odd entry from an old build or a bad backup is dropped). */
function cleanEpisodeLog(v: unknown): EpisodeLog {
  const out: EpisodeLog = {};
  if (!isPlainObject(v)) return out;
  for (const [k, e] of Object.entries(v)) {
    if (!isPlainObject(e)) continue;
    const { positionMs, durationMs, at } = e as Record<string, unknown>;
    if (typeof positionMs !== 'number' || typeof durationMs !== 'number' || !Number.isFinite(positionMs) || !Number.isFinite(durationMs)) continue;
    out[k] = { positionMs, durationMs, at: typeof at === 'number' && Number.isFinite(at) ? at : 0 };
  }
  return out;
}

function readEpisodeLog(): EpisodeLog {
  if (cachedEpisodeLog) return cachedEpisodeLog;
  try {
    cachedEpisodeLog = cleanEpisodeLog(JSON.parse(localStorage.getItem(EPISODE_LOG_KEY) || '{}'));
  } catch {
    cachedEpisodeLog = {};
  }
  return cachedEpisodeLog!;
}

function recordEpisode(id: number, season: number, episode: number, positionMs: number, durationMs: number): void {
  if (!(durationMs > 0)) return;
  const log = { ...readEpisodeLog(), [episodeKey(id, season, episode)]: { positionMs, durationMs, at: Date.now() } };
  const keys = Object.keys(log);
  if (keys.length > EPISODE_LOG_MAX) {
    keys.sort((a, b) => log[a].at - log[b].at).slice(0, keys.length - EPISODE_LOG_MAX).forEach(k => delete log[k]);
  }
  cachedEpisodeLog = log;
  localStorage.setItem(EPISODE_LOG_KEY, JSON.stringify(log));
}

/** How far the viewer got in each episode of a title, keyed `season|episode`. */
export function getEpisodeProgress(id: number): Record<string, EpisodeProgress> {
  const out: Record<string, EpisodeProgress> = {};
  const prefix = `${id}|`;
  for (const [k, v] of Object.entries(readEpisodeLog())) {
    if (k.startsWith(prefix)) out[k.slice(prefix.length)] = { positionMs: v.positionMs, durationMs: v.durationMs };
  }
  return out;
}

export function isEpisodeFinished(p: { positionMs?: number; durationMs?: number; progressPercent?: number }): boolean {
  if (p.durationMs && p.durationMs > 0 && p.positionMs !== undefined) {
    return p.durationMs - p.positionMs <= 30_000 || p.positionMs / p.durationMs >= 0.95;
  }
  return (p.progressPercent ?? 0) >= 95;
}

export function episodeWatchState(p: EpisodeProgress | undefined): 'finished' | 'partial' | 'unwatched' {
  if (!p) return 'unwatched';
  if (isEpisodeFinished(p)) return 'finished';
  return p.positionMs >= 15_000 ? 'partial' : 'unwatched';
}

export function removeWatchHistory(id: number, type: MediaType): void {
  try {
    writeRemoved({ ...readRemoved(), [`${type}|${id}`]: Date.now() });
    const history = getWatchHistory().filter(h => !(h.id === id && h.type === type));
    cachedHistory = history;
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));

    // Also remove per-episode progress log for this title so episodes don't stay marked as watched
    // (the log is kept for series only, so a movie with the same id has none).
    const log = { ...readEpisodeLog() };
    const prefix = `${id}|`;
    let changed = false;
    for (const key of Object.keys(log)) {
      if (type === 'tv' && key.startsWith(prefix)) {
        delete log[key];
        changed = true;
      }
    }
    if (changed) {
      cachedEpisodeLog = log;
      localStorage.setItem(EPISODE_LOG_KEY, JSON.stringify(log));
    }
    notify();
  } catch {}
}

export function clearWatchHistory(): void {
  try {
    // One mark for everything saved until now (it replaces the per-title ones it covers).
    writeRemoved({ [ALL]: Date.now() });
    cachedHistory = [];
    cachedEpisodeLog = {};
    localStorage.removeItem(HISTORY_KEY);
    localStorage.removeItem(EPISODE_LOG_KEY);
    notify();
  } catch {}
}

export function getEpisodeLogCount(): number {
  return Object.keys(readEpisodeLog()).length;
}

// 2. Bookmarks / Watchlist
export function getBookmarks(): MediaItem[] {
  if (cachedBookmarks !== null) return cachedBookmarks;
  try {
    cachedBookmarks = parseValidatedList<MediaItem>(localStorage.getItem(BOOKMARKS_KEY), isMediaItem);
    return cachedBookmarks;
  } catch {
    cachedBookmarks = [];
    return cachedBookmarks;
  }
}

export function isBookmarked(id: number, type: MediaType): boolean {
  const bookmarks = getBookmarks();
  return bookmarks.some(b => b.id === id && b.mediaType === type);
}

export function toggleBookmark(media: MediaItem): boolean {
  try {
    const bookmarks = getBookmarks().slice();
    const index = bookmarks.findIndex(b => b.id === media.id && b.mediaType === media.mediaType);
    let bookmarked = false;

    if (index !== -1) {
      bookmarks.splice(index, 1);
    } else {
      bookmarks.unshift(media);
      bookmarked = true;
    }

    cachedBookmarks = bookmarks;
    localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(bookmarks));
    notify();
    return bookmarked;
  } catch {
    return false;
  }
}

// 3. User Preferences
/** Saved settings of the wrong type (an old build, a hand-edited backup) fall back to the defaults. */
function cleanPrefs(v: Record<string, unknown>): Partial<UserPreferences> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(DEFAULT_PREFS) as (keyof UserPreferences)[]) {
    const val = v[key];
    if (val === undefined || typeof val !== typeof DEFAULT_PREFS[key]) continue;
    if (key === 'downloadQuality' && !['1080', '720', '480'].includes(val as string)) continue;
    out[key] = val;
  }
  return out as Partial<UserPreferences>;
}

export function getUserPreferences(): UserPreferences {
  if (cachedPrefs !== null) return cachedPrefs;
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    const saved: unknown = raw ? JSON.parse(raw) : null;
    cachedPrefs = isPlainObject(saved) ? { ...DEFAULT_PREFS, ...cleanPrefs(saved) } : DEFAULT_PREFS;
    return cachedPrefs!;
  } catch {
    cachedPrefs = DEFAULT_PREFS;
    return cachedPrefs;
  }
}

export function saveUserPreferences(prefs: Partial<UserPreferences>): void {
  try {
    const current = getUserPreferences();
    const updated = { ...current, ...prefs };
    cachedPrefs = updated;
    localStorage.setItem(PREFS_KEY, JSON.stringify(updated));
    notify();
  } catch {}
}

export function clearBookmarks(): void {
  try {
    cachedBookmarks = [];
    localStorage.removeItem(BOOKMARKS_KEY);
    notify();
  } catch {}
}

export interface BackupData {
  version: number;
  app: 'CineStream';
  exportedAt: number;
  history: WatchHistoryItem[];
  bookmarks: MediaItem[];
  preferences?: Partial<UserPreferences>;
  episodeLog?: EpisodeLog;
  /** Removed titles (see REMOVED_KEY); only cloud sync uses it. */
  historyRemoved?: RemovedLog;
}

/**
 * Settings that may leave the phone. The Jellyfin key is a password to the viewer's own server, and
 * backups (a plain file in Downloads) and the cloud copy both start here, so it stays behind.
 * Restoring or syncing keeps the key already on the device.
 */
function shareablePrefs(): Partial<UserPreferences> {
  const { jellyfinApiKey: _key, ...rest } = getUserPreferences();
  return rest;
}

export function exportBackup(): string {
  const data: BackupData = {
    version: 1,
    app: 'CineStream',
    exportedAt: Date.now(),
    history: getWatchHistory(),
    bookmarks: getBookmarks(),
    preferences: shareablePrefs(),
    episodeLog: readEpisodeLog(),
    historyRemoved: readRemoved()
  };
  return JSON.stringify(data, null, 2);
}

/**
 * Applies a cloud sync's merged state. Unlike importBackup (a file the viewer chose to restore),
 * removals win here: a title removed on this or another device is not brought back by a copy that
 * still had it.
 */
export function applySyncedState(data: Partial<BackupData>): void {
  // The later removal of each title wins (a removal made here while the sync ran is kept).
  const log = { ...readRemoved() };
  for (const [k, v] of Object.entries(data.historyRemoved ?? {})) log[k] = Math.max(Number(v) || 0, Number(log[k]) || 0);
  writeRemoved(log);
  const kept = withoutRemoved(
    Array.isArray(data.history) ? data.history : getWatchHistory(),
    isPlainObject(data.episodeLog) ? (data.episodeLog as EpisodeLog) : readEpisodeLog(),
    log
  );
  importBackup(JSON.stringify({ app: 'CineStream', ...data, history: kept.history, episodeLog: kept.episodeLog, historyRemoved: undefined }), { keepRemovals: true });
}

export function importBackup(jsonStr: string, options: { keepRemovals?: boolean } = {}): boolean {
  try {
    const data = JSON.parse(jsonStr) as Partial<BackupData>;
    if (!isPlainObject(data)) return false;
    if (data.app && data.app !== 'CineStream') {
      throw new Error(`Invalid backup file: created by ${data.app}`);
    }

    // Restoring a backup file brings its titles back, even ones removed since.
    if (!options.keepRemovals && Array.isArray(data.history)) writeRemoved({});

    if (Array.isArray(data.history)) {
      const valid = data.history.filter(isHistoryItem);
      cachedHistory = valid;
      localStorage.setItem(HISTORY_KEY, JSON.stringify(valid));
    }

    if (Array.isArray(data.bookmarks)) {
      const valid = data.bookmarks.filter(isMediaItem);
      cachedBookmarks = valid;
      localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(valid));
    }

    if (isPlainObject(data.preferences)) {
      const current = getUserPreferences();
      const updated = { ...current, ...cleanPrefs(data.preferences) };
      cachedPrefs = updated;
      localStorage.setItem(PREFS_KEY, JSON.stringify(updated));
    }

    if (isPlainObject(data.episodeLog)) {
      const clean = cleanEpisodeLog(data.episodeLog);
      cachedEpisodeLog = clean;
      localStorage.setItem(EPISODE_LOG_KEY, JSON.stringify(clean));
    }

    notify();
    return true;
  } catch (err) {
    console.error('Failed to import backup:', err);
    throw err;
  }
}

