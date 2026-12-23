// healthCheck.ts - Settings > Sources > Provider Health Check: asks every provider for one title, on
// this device and network, and reports what each one gives.
//
// Unlike a normal lookup (registry.ts), nothing races and nothing is cut short when a good stream
// turns up: each provider is asked on its own, every stream it hands out is opened, and the report
// says for each one which qualities and audio languages it offers, and how fast its server sends
// video compared with what the video needs. Nothing here is recorded into the learned provider
// health, so a check never switches a provider off.
import { http, HttpError, PLAYLIST_MAX_BYTES } from '../core/http.ts';
import { languageName } from '../core/language.ts';
import { dashMinutes, hlsMinutes, heightOf, isWrongLength, nominalHeight, playlistLanguages } from '../core/streamCheck.ts';
import type { ExtractParams, ExtractedStream, StreamExtractor } from '../core/types.ts';
import { extractorRegistry } from '../engine/registry.ts';
import { SOURCES } from '../sources/catalog.ts';

/** How long one provider may take to answer the title. */
const LOOKUP_TIMEOUT_MS = 30_000;
/** How long the embed page of a provider may take to give its stream in the WebView. */
const SNIFF_TIMEOUT_MS = 20_000;
const PLAYLIST_TIMEOUT_MS = 8000;
/** The first video segment must arrive within this; a server slower than that cannot be watched. */
const SEGMENT_TIMEOUT_MS = 15_000;
/** Bytes asked of an MP4 file (from its start) to measure its server's speed. */
const MP4_PROBE_BYTES = 2 * 1024 * 1024;
/** Providers asked at the same time. */
const PARALLEL = 3;
/** Streams opened per provider (its best servers first). */
const STREAMS_PER_PROVIDER = 4;
/** Embed pages sniffed per provider. */
const SNIFFS_PER_PROVIDER = 2;

export type SpeedRating = 'excellent' | 'good' | 'fair' | 'slow' | 'unknown';
export type ProviderVerdict = 'checking' | 'working' | 'embed-only' | 'no-stream' | 'blocked' | 'error' | 'timeout' | 'off';

export interface StreamReport {
  server: string;
  format: ExtractedStream['format'];
  /** direct: the provider gave the stream; sniffed: found by loading its player page; embed: a player page nobody could open here. */
  kind: 'direct' | 'sniffed' | 'embed';
  /** Every quality offered, best first ("1080p", "720p"). */
  qualities: string[];
  /** Audio languages offered (the stream's own tracks and the provider's separate language releases). */
  audios: string[];
  subtitles: string[];
  minutes?: number;
  /** The stream's length does not fit the film's: probably another title. */
  wrongTitle?: boolean;
  /** Ms to read the stream's playlist (or the first bytes of a file): how quickly the server answers. */
  responseMs?: number;
  /** Measured download speed of the video, megabits per second. */
  downloadMbps?: number;
  /** What the best quality needs, megabits per second. */
  bitrateMbps?: number;
  speed: SpeedRating;
  /** Why something could not be measured, or the error the stream gave. */
  note?: string;
}

export interface ProviderReport {
  id: string;
  name: string;
  verdict: ProviderVerdict;
  /** Ms from asking the provider to its answer. */
  lookupMs?: number;
  streams: StreamReport[];
  error?: string;
}

export interface HealthCheckTitle extends ExtractParams {
  title: string;
  /** The film's runtime in minutes (TMDB), to tell a stream of another title by its length. */
  runtime?: number;
}

export interface HealthCheckOptions {
  signal?: AbortSignal;
  /** Called with every report (unfinished ones 'checking') whenever a provider is done, and once at the start. */
  onProgress?: (reports: ProviderReport[], done: number) => void;
  /** For tests: the providers to check, the turned-off ones, and the WebView sniffer. */
  extractors?: StreamExtractor[];
  off?: Array<{ id: string; name: string }>;
  sniff?: (embed: ExtractedStream, ms: number) => Promise<ExtractedStream | null>;
  fetchText?: (url: string, headers: Record<string, string> | undefined, signal?: AbortSignal) => Promise<string>;
  fetchBytes?: (url: string, headers: Record<string, string> | undefined, signal?: AbortSignal, range?: string) => Promise<Uint8Array>;
}

// ---------------------------------------------------------------- playlist reading (pure)

export interface Variant { height?: number; bandwidth?: number; url: string }

/** The renditions an HLS master playlist lists, tallest first. */
export function hlsVariants(master: string, base: string): Variant[] {
  const lines = master.split('\n').map(l => l.trim());
  const out: Variant[] = [];
  lines.forEach((line, i) => {
    if (!line.startsWith('#EXT-X-STREAM-INF')) return;
    const uri = lines.slice(i + 1).find(l => l && !l.startsWith('#'));
    if (!uri) return;
    const res = line.match(/RESOLUTION=(\d+)x(\d+)/i);
    const bw = Number(line.match(/[:,]BANDWIDTH=(\d+)/i)?.[1] ?? 0);
    let url: string;
    try { url = new URL(uri, base).toString(); } catch { return; }
    out.push({ height: res ? nominalHeight(Number(res[1]), Number(res[2])) : undefined, bandwidth: bw > 0 ? bw : undefined, url });
  });
  return out.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
}

/** The video heights a DASH manifest offers, tallest first, with the bandwidth of the tallest. */
export function dashVariants(mpd: string): Array<{ height: number; bandwidth?: number }> {
  const out: Array<{ height: number; bandwidth?: number }> = [];
  for (const m of mpd.matchAll(/<Representation\b([^>]*)>/gi)) {
    const h = Number(m[1].match(/\bheight="(\d+)"/i)?.[1] ?? 0);
    const w = Number(m[1].match(/\bwidth="(\d+)"/i)?.[1] ?? 0);
    const bw = Number(m[1].match(/\bbandwidth="(\d+)"/i)?.[1] ?? 0);
    if (h > 0) out.push({ height: nominalHeight(w, h), bandwidth: bw > 0 ? bw : undefined });
  }
  return out.sort((a, b) => b.height - a.height || (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
}

/** The first media segment of an HLS media playlist, with its length in seconds. */
export function firstSegment(media: string, base: string): { url: string; seconds?: number; range?: string } | undefined {
  const lines = media.split('\n').map(l => l.trim());
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXTINF')) continue;
    const seconds = Number(lines[i].match(/#EXTINF:\s*([\d.]+)/)?.[1] ?? 0) || undefined;
    let range: string | undefined;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l) continue;
      const br = l.match(/^#EXT-X-BYTERANGE:\s*(\d+)(?:@(\d+))?/);
      if (br) { const start = Number(br[2] ?? 0); range = `bytes=${start}-${start + Number(br[1]) - 1}`; continue; }
      if (l.startsWith('#')) continue;
      try { return { url: new URL(l, base).toString(), seconds, range }; } catch { return undefined; }
    }
  }
  return undefined;
}

/** "1080p", "4K"; undefined for no height. */
export function qualityLabel(height: number | undefined): string | undefined {
  if (!height) return undefined;
  return height >= 2160 ? '4K' : height >= 1440 ? '1440p' : `${height}p`;
}

/** How a server's download speed compares with what the video needs. */
export function rateSpeed(downloadMbps: number | undefined, bitrateMbps: number | undefined): SpeedRating {
  if (!downloadMbps) return 'unknown';
  if (!bitrateMbps) return downloadMbps >= 25 ? 'excellent' : downloadMbps >= 10 ? 'good' : downloadMbps >= 4 ? 'fair' : 'slow';
  const headroom = downloadMbps / bitrateMbps;
  return headroom >= 3 ? 'excellent' : headroom >= 1.5 ? 'good' : headroom >= 1 ? 'fair' : 'slow';
}

const SPEED_RANK: Record<SpeedRating, number> = { excellent: 0, good: 1, fair: 2, slow: 3, unknown: 4 };

function uniq(list: Array<string | undefined>): string[] {
  return [...new Set(list.filter((x): x is string => Boolean(x)))];
}

function sortQualities(list: string[]): string[] {
  return uniq(list).sort((a, b) => (heightOf(b) ?? 0) - (heightOf(a) ?? 0));
}

// ---------------------------------------------------------------- one stream

function audioOf(stream: ExtractedStream): string[] {
  return uniq([
    ...(stream.languages ?? []),
    ...(stream.audios ?? []).map(a => languageName(a.language) ?? languageName(a.label) ?? a.label)
  ]);
}

function errorText(e: unknown): string {
  if (e instanceof HttpError) return e.message;
  if (e instanceof Error) {
    if (e.name === 'AbortError' || /timed? ?out|abort/i.test(e.message)) return 'timed out';
    if (/fetch failed|failed to fetch|network|ENOTFOUND|ECONNRE/i.test(e.message)) return `could not reach the site (${e.message})`;
    return e.message;
  }
  return String(e);
}

async function inspect(stream: ExtractedStream, kind: StreamReport['kind'], title: HealthCheckTitle, io: Required<Pick<HealthCheckOptions, 'fetchText' | 'fetchBytes'>>, signal?: AbortSignal): Promise<StreamReport> {
  const report: StreamReport = {
    server: stream.serverName ?? stream.serverId ?? 'server',
    format: stream.format,
    kind,
    qualities: sortQualities([stream.quality, qualityLabel(stream.height), ...(stream.qualities ?? []).map(q => q.quality)].filter(q => q && heightOf(q)) as string[]),
    audios: audioOf(stream),
    subtitles: uniq((stream.subtitles ?? []).map(s => languageName(s.lang) ?? s.label ?? s.lang)),
    speed: 'unknown'
  };
  const headers = stream.headers;
  const timed = async <T>(fn: () => Promise<T>): Promise<[T, number]> => { const t0 = Date.now(); const v = await fn(); return [v, Date.now() - t0]; };
  let bitrate: number | undefined; // bits per second
  let segment: { url: string; seconds?: number; range?: string } | undefined;
  try {
    if (stream.format === 'mp4') {
      segment = { url: stream.url, range: `bytes=0-${MP4_PROBE_BYTES - 1}` };
    } else {
      const [body, ms] = await timed(() => io.fetchText(stream.url, headers, signal));
      report.responseMs = ms;
      if (/<MPD\b/i.test(body)) {
        const v = dashVariants(body);
        report.qualities = sortQualities([...report.qualities, ...v.map(x => qualityLabel(x.height)!)]);
        report.audios = uniq([...playlistLanguages(body), ...report.audios]);
        report.minutes = dashMinutes(body);
        bitrate = v[0]?.bandwidth;
        report.note = 'DASH: download speed not measured';
      } else if (!body.trimStart().startsWith('#EXTM3U')) {
        report.note = 'the link does not give a playlist';
      } else if (body.includes('#EXT-X-STREAM-INF')) {
        const variants = hlsVariants(body, stream.url);
        report.qualities = sortQualities([...report.qualities, ...variants.map(v => qualityLabel(v.height)).filter((q): q is string => Boolean(q))]);
        report.audios = uniq([...playlistLanguages(body), ...report.audios]);
        const best = variants[0];
        if (best) {
          bitrate = best.bandwidth;
          const media = await io.fetchText(best.url, headers, signal);
          report.minutes = hlsMinutes(media);
          segment = firstSegment(media, best.url);
        }
      } else {
        report.minutes = hlsMinutes(body);
        segment = firstSegment(body, stream.url);
      }
    }
    if (segment) {
      const [bytes, ms] = await timed(() => io.fetchBytes(segment!.url, headers, signal, segment!.range));
      if (stream.format === 'mp4') report.responseMs = ms;
      if (bytes.length > 0 && ms > 0) report.downloadMbps = Math.round((bytes.length * 8 / (ms / 1000) / 1e6) * 10) / 10;
      // The video's own rate, from the segment when the playlist does not name it.
      if (!bitrate && segment.seconds && bytes.length > 0 && !segment.range) bitrate = bytes.length * 8 / segment.seconds;
    }
  } catch (e) {
    const text = errorText(e);
    report.note = segment ? `video did not load: ${text}` : `playlist did not load: ${text}`;
    if (segment && text === 'timed out') report.speed = 'slow';
  }
  if (bitrate) report.bitrateMbps = Math.round(bitrate / 1e5) / 10;
  if (report.downloadMbps) report.speed = rateSpeed(report.downloadMbps, report.bitrateMbps);
  if (title.type === 'movie' && isWrongLength(report.minutes, title.runtime)) report.wrongTitle = true;
  return report;
}

// ---------------------------------------------------------------- one provider

function withTimeout(parent: AbortSignal | undefined, ms: number): { signal: AbortSignal; done: () => void } {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  const onAbort = () => ac.abort();
  parent?.addEventListener('abort', onAbort, { once: true });
  return { signal: ac.signal, done: () => { clearTimeout(timer); parent?.removeEventListener('abort', onAbort); } };
}

async function checkProvider(e: StreamExtractor, title: HealthCheckTitle, opts: HealthCheckOptions, io: Required<Pick<HealthCheckOptions, 'fetchText' | 'fetchBytes' | 'sniff'>>): Promise<ProviderReport> {
  const report: ProviderReport = { id: e.id, name: e.name || e.id, verdict: 'no-stream', streams: [] };
  const { signal, done } = withTimeout(opts.signal, LOOKUP_TIMEOUT_MS);
  const params: ExtractParams = { ...title, signal };
  let found: ExtractedStream[] = [];
  const t0 = Date.now();
  try {
    const lookup = (async () => (e.extractAll ? await e.extractAll(params) : [await e.extract(params)].filter((s): s is ExtractedStream => Boolean(s))))();
    const timeout = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('timed out'), { name: 'AbortError' })), { once: true }));
    found = await Promise.race([lookup, timeout]);
    report.lookupMs = Date.now() - t0;
  } catch (err) {
    report.lookupMs = Date.now() - t0;
    report.error = errorText(err);
    report.verdict = err instanceof HttpError && err.edgeBlocked ? 'blocked' : report.error === 'timed out' ? 'timeout' : 'error';
    return report;
  } finally {
    done();
  }
  if (opts.signal?.aborted) return report;
  for (const s of found) if (!s.serverId) s.serverId = e.id;

  const directs = found.filter(s => !s.isFallbackEmbed).slice(0, STREAMS_PER_PROVIDER);
  const embeds = found.filter(s => s.isFallbackEmbed);
  const sniffed: ExtractedStream[] = [];
  const unopened: ExtractedStream[] = [];
  // Player pages are opened only when the provider gave nothing direct (as in a normal lookup).
  if (!directs.length) {
    for (const embed of embeds.slice(0, SNIFFS_PER_PROVIDER)) {
      if (opts.signal?.aborted) break;
      const s = await io.sniff(embed, SNIFF_TIMEOUT_MS).catch(() => null);
      if (s?.url) sniffed.push({ ...s, serverId: embed.serverId, serverName: embed.serverName });
      else unopened.push(embed);
    }
    unopened.push(...embeds.slice(SNIFFS_PER_PROVIDER));
  }
  const inspected = await Promise.all([
    ...directs.map(s => inspect(s, 'direct', title, io, opts.signal)),
    ...sniffed.map(s => inspect(s, 'sniffed', title, io, opts.signal))
  ]);
  report.streams = [
    ...inspected.sort((a, b) => (heightOf(b.qualities[0]) ?? 0) - (heightOf(a.qualities[0]) ?? 0) || SPEED_RANK[a.speed] - SPEED_RANK[b.speed]),
    ...unopened.map((s): StreamReport => ({
      server: s.serverName ?? s.serverId ?? 'player page', format: s.format, kind: 'embed', qualities: [], audios: [], subtitles: [], speed: 'unknown',
      note: 'player page only; the stream inside could not be opened here'
    }))
  ];
  const playable = inspected.filter(r => !r.wrongTitle && !/did not load|does not give/.test(r.note ?? ''));
  report.verdict = playable.length ? 'working' : unopened.length ? 'embed-only' : 'no-stream';
  if (!playable.length && inspected.length) report.error = inspected.every(r => r.wrongTitle) ? 'gave a different title' : 'streams did not load';
  return report;
}

// ---------------------------------------------------------------- the whole check

const defaultIO = {
  fetchText: (url: string, headers: Record<string, string> | undefined, signal?: AbortSignal) =>
    http.text(url, { headers: { Accept: '*/*', ...(headers ?? {}) }, signal, timeoutMs: PLAYLIST_TIMEOUT_MS, maxBytes: PLAYLIST_MAX_BYTES }),
  fetchBytes: (url: string, headers: Record<string, string> | undefined, signal?: AbortSignal, range?: string) =>
    http.bytes(url, { headers: { Accept: '*/*', ...(headers ?? {}), ...(range ? { Range: range } : {}) }, signal, timeoutMs: SEGMENT_TIMEOUT_MS }),
  sniff: (embed: ExtractedStream, ms: number) => extractorRegistry.sniffEmbed(embed, ms)
};

/** Asks every provider for the title and reports what each one gives, best first. */
export async function runHealthCheck(title: HealthCheckTitle, opts: HealthCheckOptions = {}): Promise<ProviderReport[]> {
  const extractors = opts.extractors ?? extractorRegistry.getAllExtractors();
  const off = opts.off ?? SOURCES.filter(s => !extractors.some(e => e.id === s.id)).map(s => ({ id: s.id, name: s.id }));
  const io = {
    fetchText: opts.fetchText ?? defaultIO.fetchText,
    fetchBytes: opts.fetchBytes ?? defaultIO.fetchBytes,
    sniff: opts.sniff ?? defaultIO.sniff
  };
  const reports: ProviderReport[] = extractors.map(e => ({ id: e.id, name: e.name || e.id, verdict: 'checking', streams: [] }));
  let done = 0;
  const offReports = off.map((o): ProviderReport => ({ id: o.id, name: o.name, verdict: 'off', streams: [], error: 'turned off (provider config) or not set up' }));
  const publish = () => opts.onProgress?.([...reports, ...offReports], done);
  publish();
  let next = 0;
  const worker = async () => {
    while (next < extractors.length && !opts.signal?.aborted) {
      const i = next++;
      reports[i] = await checkProvider(extractors[i], title, opts, io);
      done++;
      publish();
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, extractors.length) }, worker));
  return sortReports([...reports, ...offReports]);
}

const VERDICT_RANK: Record<ProviderVerdict, number> = { checking: 7, working: 0, 'embed-only': 1, 'no-stream': 2, blocked: 3, timeout: 4, error: 5, off: 6 };

/** Working providers first, the best quality and fastest server among them first. */
export function sortReports(reports: ProviderReport[]): ProviderReport[] {
  const best = (r: ProviderReport) => r.streams.find(s => s.kind !== 'embed' && !s.wrongTitle);
  return [...reports].sort((a, b) =>
    VERDICT_RANK[a.verdict] - VERDICT_RANK[b.verdict] ||
    (heightOf(best(b)?.qualities[0]) ?? 0) - (heightOf(best(a)?.qualities[0]) ?? 0) ||
    SPEED_RANK[best(a)?.speed ?? 'unknown'] - SPEED_RANK[best(b)?.speed ?? 'unknown'] ||
    (a.lookupMs ?? Infinity) - (b.lookupMs ?? Infinity));
}

export const VERDICT_LABELS: Record<ProviderVerdict, string> = {
  checking: 'Checking…',
  working: 'Working',
  'embed-only': 'Player page only',
  'no-stream': 'No stream',
  blocked: 'Blocked by site',
  timeout: 'Timed out',
  error: 'Error',
  off: 'Off'
};

export const SPEED_LABELS: Record<SpeedRating, string> = {
  excellent: 'Excellent', good: 'Good', fair: 'Fair', slow: 'Slow', unknown: 'Not measured'
};

/** The report as plain text, to copy or share. */
export function formatHealthReport(title: HealthCheckTitle, reports: ProviderReport[], at: Date = new Date()): string {
  const what = title.type === 'tv' ? `${title.title} S${title.season ?? 1}E${title.episode ?? 1}` : `${title.title}${title.year ? ` (${title.year})` : ''}`;
  const working = reports.filter(r => r.verdict === 'working').length;
  const lines = [`CineStream provider health check: ${what}`, at.toLocaleString(), `${working} of ${reports.filter(r => r.verdict !== 'off').length} providers working`, ''];
  for (const r of reports) {
    lines.push(`${VERDICT_LABELS[r.verdict].toUpperCase()}  ${r.name}${r.lookupMs !== undefined ? `  (answered in ${(r.lookupMs / 1000).toFixed(1)}s)` : ''}${r.error ? `  ${r.error}` : ''}`);
    for (const s of r.streams) {
      const parts = [
        s.kind === 'embed' ? 'player page' : s.format.toUpperCase() + (s.kind === 'sniffed' ? ' (from player page)' : ''),
        s.qualities.length ? `qualities ${s.qualities.join(', ')}` : 'quality unknown',
        s.audios.length ? `audio ${s.audios.join(', ')}` : '',
        s.subtitles.length ? `${s.subtitles.length} subtitles` : '',
        s.kind !== 'embed' ? `speed ${SPEED_LABELS[s.speed]}${s.downloadMbps ? ` ${s.downloadMbps} Mbps` : ''}${s.bitrateMbps ? ` (needs ${s.bitrateMbps})` : ''}` : '',
        s.responseMs !== undefined ? `responds in ${s.responseMs} ms` : '',
        s.wrongTitle ? `WRONG TITLE (${Math.round(s.minutes ?? 0)} min)` : '',
        s.note ?? ''
      ].filter(Boolean);
      lines.push(`   - ${s.server}: ${parts.join(' · ')}`);
    }
  }
  return lines.join('\n');
}
