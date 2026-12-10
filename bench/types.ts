// types.ts - What the provider benchmark reads (title lists) and writes (one row per provider x title).

export type TitleSet = 'regional' | 'world';

/** One entry of titles/regional.json or titles/world.json. */
export interface TitleSpec {
  title: string;
  year: number;
  type: 'movie' | 'tv';
  /** Original language (ISO 639-1). */
  language: string;
  /** For series: the episode asked for (default S1E1). */
  season?: number;
  episode?: number;
}

/** A title once TMDB has given its id. */
export interface ResolvedTitle extends TitleSpec {
  set: TitleSet;
  tmdbId: number;
  originalTitle?: string;
}

export type Outcome =
  | 'direct'   // a direct stream (HLS / DASH / MP4) from plain requests
  | 'embed'    // only a player page, which the app's WebView sniffer would have to open
  | 'none'     // the provider answered: no stream for this title
  | 'blocked'  // refused by the site's firewall (Cloudflare) from this network
  | 'error'    // the provider failed (HTTP error, changed API, exception)
  | 'timeout'; // no answer within the time limit

export interface StreamInfo {
  format: 'hls' | 'dash' | 'mp4';
  host: string;
  /** The playlist (or file) loaded with the provider's headers. */
  playable?: boolean;
  quality?: string;
  height?: number;
  minutes?: number;
  qualities: number;
  audios: string[];
  languages: string[];
  subtitles: string[];
  releaseName?: string;
  needsHeaders: boolean;
}

export interface BenchRow {
  provider: string;
  set: TitleSet;
  title: string;
  year: number;
  type: 'movie' | 'tv';
  language: string;
  tmdbId: number;
  outcome: Outcome;
  /** Ms from the request to the provider's answer. */
  ms: number;
  /** How many streams the provider returned (extractAll), direct ones only. */
  streams: number;
  stream?: StreamInfo;
  embedHost?: string;
  /** Embed pages only, with --sniff: what a headless browser captured from the page. */
  sniff?: { outcome: 'direct' | 'none' | 'error'; ms: number; format?: string; host?: string };
  error?: string;
}
