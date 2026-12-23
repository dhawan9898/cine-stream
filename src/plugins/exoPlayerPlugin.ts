// exoPlayerPlugin.ts - Bridge to the native Media3 ExoPlayer screen
// (ExoPlayerActivity), the same player AniStream uses.
import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export interface PlayerSubtitle {
  src: string;
  label: string;
  default?: boolean;
}

export interface QualityOption {
  quality: string;
  url: string;
}

export interface AudioOption {
  label: string;
  url: string;
  headers?: Record<string, string>;
  qualities?: QualityOption[];
}

export interface PlayEpisodeOption {
  id: string;
  number: string;
  // For the player's Netflix-style episode list; any of them may be missing.
  title?: string;
  synopsis?: string;
  thumbnail?: string;
}

export interface EpisodeEvent {
  title: string;
  episode: string;
  // The season the event is about, as given to play() (missing on older native builds).
  seasonPrefix?: string;
}

export interface EpisodeSelectedEvent extends EpisodeEvent {
  selectedNumber: string;
}

export interface NextEpisodeStartedEvent extends EpisodeEvent {
  url: string;
}

export interface ProgressUpdateEvent extends EpisodeEvent {
  positionMs: number;
  durationMs: number;
}

// The stream failed with an HTTP error; JS resolves it again and play()s it at positionMs.
/** The native player hit a playback error (it fails over by itself; this is for error reporting). */
export interface PlaybackErrorEvent {
  title?: string;
  episode?: string;
  mode?: string;
  serverId?: string;
  /** Host of the stream that failed. */
  host?: string;
  /** Media3 error code name, e.g. ERROR_CODE_IO_BAD_HTTP_STATUS. */
  code?: string;
  message: string;
}

export interface ReloadRequestedEvent extends EpisodeEvent {
  positionMs: number;
}

// The player gave up on a stream and switched to one of the alternates it was handed, by itself.
export interface ServerSwitchedEvent extends EpisodeEvent {
  failedServerId?: string;
  serverId?: string;
  url: string;
}

// Another server's stream for the same title, for local failover (see AlternateStream).
export interface PlayerAlternate {
  url: string;
  headers?: Record<string, string>;
  serverId?: string;
  serverName?: string;
}

/** A server that returned a stream for this title, for the player's Servers tile (see ServerOption). */
export interface PlayerServer {
  serverId: string;
  serverName: string;
  audioTracks: number;
  qualities: string[];
  /** 0-100, higher is better. */
  health: number;
  /** Ms the lookup took to find this server's stream. */
  resolveMs?: number;
  playing: boolean;
  recommended: boolean;
}

// The viewer picked an audio track or a subtitle (label absent: subtitles off).
export interface TrackChoiceEvent {
  kind: 'audio' | 'subtitle';
  label?: string;
}

// The viewer picked another server in the player's Servers tile.
export interface ServerSelectedEvent extends EpisodeEvent {
  serverId: string;
  positionMs: number;
}

export type PlayOptions = Parameters<ExoPlayerPluginInterface['play']>[0];

export interface ExoPlayerPluginInterface {
  play(options: {
    url: string;
    title?: string;
    /** A wide picture of the title, shown until the video starts. */
    art?: string;
    episode?: string;
    // "S1:" in front of the episode number; empty for a movie.
    seasonPrefix?: string;
    referer?: string;
    headers?: Record<string, string>;
    subtitles?: PlayerSubtitle[];
    qualities?: QualityOption[];
    audios?: AudioOption[];
    // What the source calls the stream ("720p | Telugu") and the languages it lists, so the player can
    // tell when the file's own language tag says something else.
    streamName?: string;
    streamLanguages?: string;
    // Language code to start with when the stream has several audio tracks.
    preferredAudio?: string;
    // Cap video at 720p on metered (mobile) networks.
    dataSaver?: boolean;
    // Settings -> Default Quality ("Auto", "1080p", ...): a height cap for adaptive streams.
    defaultQuality?: string;
    episodes?: PlayEpisodeOption[];
    intro?: { start: number; end: number };
    outro?: { start: number; end: number };
    startPositionMs?: number;
    spriteVtt?: string;
    autoSkipIntro?: boolean;
    autoPlayNext?: boolean;
    hasDub?: boolean;
    isFallback?: boolean;
    mode?: string;
    // The stream is a download: read it from the offline store.
    offline?: boolean;
    // The server this stream came from, and backups on other servers: on a dead stream the player
    // switches to the next one itself instead of asking the app for a new lookup.
    serverId?: string;
    alternates?: PlayerAlternate[];
    // Every server that has a stream for this title, for the Servers tile (omitted: no tile).
    servers?: PlayerServer[];
  }): Promise<{ success: boolean }>;

  setNextEpisode(options: PlayOptions & { afterEpisode: string }): Promise<void>;

  // What follows the last episode of a season (missing on older native builds).
  setNextSeason(options: { title: string; afterSeasonPrefix: string; seasonPrefix: string; episode: string }): Promise<void>;

  // Opens the player in its loading state while the stream is resolved.
  open(options: { title?: string; episode?: string; seasonPrefix?: string; mode?: string; art?: string }): Promise<void>;

  // Loads an embed page in a hidden WebView and returns the first real
  // media request (.m3u8/.mpd/.mp4) it makes. found=false if none appears.
  sniffStream(options: { url: string; referer?: string; timeoutMs?: number; id?: string; background?: boolean }): Promise<{
    found: boolean;
    // A background sniff is refused while a foreground one runs or no WebView is free.
    busy?: boolean;
    cancelled?: boolean;
    url?: string;
    referer?: string;
    headers?: Record<string, string>;
    // Where the time went; -1 when a phase never happened.
    timing?: { pooled: boolean; acquireMs: number; pageMs: number; streamMs: number; totalMs: number };
  }>;

  // A longer server list, found while the stream plays (missing on older native builds).
  updateServers(options: { servers: PlayerServer[] }): Promise<void>;

  // Stops a sniff started with the same id and frees its WebView (another server already won).
  cancelSniff(options: { id: string }): Promise<void>;

  // Shows a playback error inside the open player.
  fail(options: { message: string }): Promise<void>;

  /** Enhance settings as JSON, for syncing between devices (native only). */
  getEnhancePrefs(): Promise<{ json: string }>;
  setEnhancePrefs(options: { json: string }): Promise<void>;
  /** Clears the WebView's disk cache (Settings > Clear Cache). Missing on older native builds. */
  clearWebCache(): Promise<void>;

  /** "Open Downloads" on the player's offline message; the player closes by itself. */
  addListener(eventName: 'openDownloads', fn: () => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'playerClosed', fn: () => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'nextEpisodeRequested', fn: (e: EpisodeEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'episodeSelected', fn: (e: EpisodeSelectedEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'reloadRequested', fn: (e: ReloadRequestedEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'nextEpisodeStarted', fn: (e: NextEpisodeStartedEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'progressUpdate', fn: (e: ProgressUpdateEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'serverSwitched', fn: (e: ServerSwitchedEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'trackChoice', fn: (e: TrackChoiceEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'serverSelected', fn: (e: ServerSelectedEvent) => void): Promise<PluginListenerHandle>;
  addListener(eventName: 'playbackError', fn: (e: PlaybackErrorEvent) => void): Promise<PluginListenerHandle>;
}

export const ExoPlayerPlugin = registerPlugin<ExoPlayerPluginInterface>('ExoPlayerPlugin');
