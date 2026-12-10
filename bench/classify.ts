// classify.ts - Turns one provider answer (or failure) into a benchmark row's outcome and stream facts.
import type { ExtractedStream } from '../src/providers/core/types.ts';
import { HttpError } from '../src/providers/core/http.ts';
import type { Outcome, StreamInfo } from './types.ts';

export function hostOf(url: string): string {
  try { return new URL(url).hostname; } catch { return '?'; }
}

/** The outcome of a call that threw: firewall refusal, timeout, or a real error. */
export function failureOutcome(e: unknown, timedOut: boolean): { outcome: Outcome; error: string } {
  const message = e instanceof Error ? e.message : String(e);
  if (timedOut) return { outcome: 'timeout', error: message || 'timed out' };
  if (e instanceof HttpError && e.edgeBlocked) return { outcome: 'blocked', error: message };
  return { outcome: 'error', error: message.slice(0, 200) };
}

/**
 * What a provider returned: the best direct stream wins; embed pages count only when there is no
 * direct stream; nothing is "none".
 */
export function classify(streams: ExtractedStream[]): { outcome: Outcome; best?: ExtractedStream; directs: ExtractedStream[]; embed?: ExtractedStream } {
  const directs = streams.filter(s => s && s.url && !s.isFallbackEmbed);
  const embed = streams.find(s => s && s.url && s.isFallbackEmbed);
  if (directs.length) return { outcome: 'direct', best: directs[0], directs, embed };
  if (embed) return { outcome: 'embed', directs, embed };
  return { outcome: 'none', directs };
}

/** The facts a row keeps about a direct stream (before the playlist is read). */
export function streamInfo(s: ExtractedStream): StreamInfo {
  const audios = (s.audios ?? []).map(a => a.label || a.language).filter(Boolean);
  return {
    format: s.format,
    host: hostOf(s.url),
    quality: s.quality,
    height: s.height,
    qualities: s.qualities?.length ?? 0,
    audios,
    languages: s.languages ?? [],
    subtitles: [...new Set((s.subtitles ?? []).map(x => x.lang || x.label))],
    releaseName: s.releaseName,
    needsHeaders: Boolean(s.headers && Object.keys(s.headers).some(h => /referer|origin|cookie|authorization/i.test(h)))
  };
}
