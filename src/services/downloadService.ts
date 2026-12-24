// downloadService.ts - Offline downloads of movies and episodes (Android app only).
//
// The native DownloadsPlugin owns the video files; the shared download queue keeps what the UI needs
// about each download and finds each one's stream in turn (streamkit/core/downloadQueue.ts). This
// file says what a CineStream download is and how its stream is found.
//
// Only streams that resolve to a real HLS / DASH / MP4 file can be saved:
// provider embed pages (the web-view fallback) are not downloadable.
import { Capacitor } from '@capacitor/core';
import { DownloadsPlugin } from '../plugins/downloadsPlugin.ts';
import type { MediaItem, MediaType } from './tmdb.ts';
import { chooseStartAudio, subtitlesForPlayer } from './playbackPrefs.ts';
import { getUserPreferences } from './historyService.ts';
import { idbDelete, idbPut, idbReadAll, posterDelete, posterGet, posterPut } from './offlineStore.ts';
import { forgetStream, resolveStream, type ResolvedStream } from '../providers/index.ts';
import { fetchTimed } from 'streamkit/core/http.ts';
import { createDownloadQueue, type DownloadSettings, type DownloadState, type QueueRecord } from 'streamkit/core/downloadQueue.ts';

export type { DownloadState };

// The part of a title worth keeping with a download (enough to list and play it).
export type DownloadedMedia = Pick<MediaItem, 'id' | 'title' | 'mediaType' | 'poster' | 'backdrop' | 'overview' | 'releaseDate' | 'voteAverage' | 'language'>;

export interface DownloadRecord extends QueueRecord {
  media: DownloadedMedia;
  season?: number;
  episode?: number;
  episodeName?: string;
}

export const downloadsSupported = (): boolean => Capacitor.isNativePlatform();

export const downloadId = (type: MediaType, mediaId: number, season?: number, episode?: number): string =>
  `${type}|${mediaId}|${season ?? 0}|${episode ?? 0}`;

// ------------------------------------------------------------------- queue

const lookup = (rec: DownloadRecord) => ({
  id: rec.media.id,
  type: rec.media.mediaType,
  season: rec.season,
  episode: rec.episode,
  language: rec.media.language,
  title: rec.media.title
});

const isDownloadable = (url: string): boolean => /^https?:\/\//i.test(url) && /\.(m3u8|mpd|mp4)(\?|$)/i.test(url);

/**
 * The address to save of a resolved stream. The viewer's own Jellyfin server offers originals the
 * downloader cannot read (MKV, WebM): its HLS transcode is saved instead.
 */
export function downloadable(stream: Pick<ResolvedStream, 'url' | 'serverId' | 'headers' | 'alternates'>, url: string): { url: string; headers?: Record<string, string> } | null {
  if (isDownloadable(url)) return { url, headers: stream.headers };
  if (stream.serverId !== 'jellyfin') return null;
  const other = stream.alternates?.find(a => a.serverId === 'jellyfin' && isDownloadable(a.url));
  return other ? { url: other.url, headers: other.headers } : null;
}

async function findStream(rec: DownloadRecord, signal?: AbortSignal) {
  // A fresh, live link: a remembered one may have expired.
  forgetStream(lookup(rec));
  const prefs = getUserPreferences();
  const resolved = await resolveStream({ ...lookup(rec), fresh: true }, { fresh: true, signal });
  // The same language playback would start in (see chooseStartAudio).
  const url = chooseStartAudio(resolved, prefs.audioLanguage, rec.media.language).url;
  const found = resolved.isFallbackEmbed ? null : downloadable(resolved, url);
  if (!found) {
    throw new Error('This title only has an embedded player right now, which can\'t be downloaded.');
  }
  return {
    url: found.url,
    referer: found.headers?.Referer || found.headers?.referer || '',
    headers: found.headers,
    subtitles: subtitlesForPlayer(resolved.subtitles, prefs.subtitleLanguage)
  };
}

const queue = createDownloadQueue<DownloadRecord>({
  supported: () => Capacitor.isNativePlatform(),
  bridge: DownloadsPlugin,
  store: {
    all: () => idbReadAll<DownloadRecord>('downloads'),
    put: rec => idbPut('downloads', rec),
    delete: id => idbDelete('downloads', id)
  },
  resolve: findStream,
  quality: async () => Number(getUserPreferences().downloadQuality || '720'),
  settingsKey: 'cinestream_download_settings',
  started: rec => { void savePoster(rec.media); },
  failed: rec => { forgetStream(lookup(rec)); },
  removed: async (rec, rest) => {
    // The poster is only needed while something of the title is stored.
    if (!rest.some(r => r.media.id === rec.media.id && r.media.mediaType === rec.media.mediaType)) {
      await posterDelete(`poster:${rec.media.mediaType}:${rec.media.id}`);
    }
  }
});

export const subscribeDownloads = queue.subscribe;
export const getDownloadsSnapshot = queue.snapshot;

/** Loads saved downloads and starts following the native side. Safe to call repeatedly. */
export const initDownloads = queue.init;

// ------------------------------------------------------------------ queries

export const findDownload = (type: MediaType, mediaId: number, season?: number, episode?: number): DownloadRecord | undefined =>
  queue.get(downloadId(type, mediaId, season, episode));

/** A finished download of this movie / episode, if there is one. */
export function findCompletedDownload(type: MediaType, mediaId: number, season?: number, episode?: number): DownloadRecord | undefined {
  const rec = findDownload(type, mediaId, season, episode);
  return rec?.state === 'completed' ? rec : undefined;
}

/** Finished downloaded episodes of one series, ordered by season then episode. */
export function completedEpisodes(mediaId: number): DownloadRecord[] {
  return queue.snapshot()
    .filter(r => r.media.id === mediaId && r.media.mediaType === 'tv' && r.state === 'completed')
    .sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0));
}

// ------------------------------------------------------------------ actions

const trimMedia = (m: DownloadedMedia): DownloadedMedia => ({
  id: m.id, title: m.title, mediaType: m.mediaType, poster: m.poster, backdrop: m.backdrop,
  overview: m.overview, releaseDate: m.releaseDate, voteAverage: m.voteAverage, language: m.language
});

// Cover art is kept as a data URL so the Downloads list still shows it offline.
async function savePoster(media: DownloadedMedia): Promise<void> {
  const key = `poster:${media.mediaType}:${media.id}`;
  if (!media.poster || await posterGet(key)) return;
  try {
    // Timed: a stalled image server must not hold the download's last step open.
    const res = await fetchTimed(media.poster, undefined, 10_000);
    if (!res.ok) return;
    const blob = await res.blob();
    if (blob.size > 600_000 || blob.type.startsWith('text/')) return; // an error page, not art
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    await posterPut(key, dataUrl);
  } catch {
    // Best effort: the list falls back to the remote URL.
  }
}

export async function getOfflinePoster(type: MediaType, mediaId: number): Promise<string | null> {
  return posterGet(`poster:${type}:${mediaId}`);
}

const newRecord = (media: DownloadedMedia, season?: number, episode?: number, episodeName?: string): DownloadRecord => ({
  id: downloadId(media.mediaType, media.id, season, episode),
  media: trimMedia(media), season, episode, episodeName,
  state: 'queued', percent: 0, bytes: 0, createdAt: Date.now(),
  streamUrl: '', referer: '', subtitles: []
});

/** Queues one download; rejects when it cannot be downloaded. */
export async function startDownload(media: DownloadedMedia, season?: number, episode?: number, episodeName?: string): Promise<void> {
  if (!downloadsSupported()) throw new Error('Downloads are only available in the Android app.');
  await queue.start(newRecord(media, season, episode, episodeName));
}

const stillNeeded = (id: string): boolean => {
  const r = queue.get(id);
  return !r || r.state === 'failed';
};

/** Queues a season's episodes. Done or waiting ones are skipped; the queue outlives a restart. */
export async function downloadEpisodes(media: DownloadedMedia, episodes: { seasonNumber: number; episodeNumber: number; name?: string }[]): Promise<void> {
  if (!downloadsSupported()) return;
  const handedOver = await queue.add(episodes.map(ep => newRecord(media, ep.seasonNumber, ep.episodeNumber, ep.name)));
  // Failures show on the episode itself.
  handedOver.forEach(p => { p.catch(err => console.warn('[downloads] could not start:', err)); });
}

/** How many of `episodes` still need downloading. */
export function episodesToDownload(mediaId: number, episodes: { seasonNumber: number; episodeNumber: number }[]): number {
  return episodes.filter(ep => stillNeeded(downloadId('tv', mediaId, ep.seasonNumber, ep.episodeNumber))).length;
}

export const removeDownload = queue.remove;
export const removeAllDownloads = queue.removeAll;
export const pauseDownload = queue.pause;
export const resumeDownload = queue.resume;
export const downloadNext = queue.downloadNext;
export const pauseAllDownloads = queue.pauseAll;
export const getDownloadSettings = (): DownloadSettings => queue.getSettings();
export const setDownloadSettings = queue.setSettings;

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 / 1024)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
