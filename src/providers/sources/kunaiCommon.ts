// kunaiCommon.ts - Small helpers shared by the extractors ported from Kunai (github.com/KitsuneKode/kunai, MIT).
import { qualityHeight } from 'streamkit/core/quality.ts';
import type { ExtractorSubtitle, QualityVariant, StreamFormat } from '../core/types.ts';

export const KUNAI_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/** The first promise to give a non-null value wins; null only when every one gave null or failed. */
export function firstSuccess<T>(tasks: Promise<T | null>[]): Promise<T | null> {
  return new Promise(resolve => {
    let left = tasks.length;
    if (left === 0) return resolve(null);
    for (const t of tasks) {
      t.then(v => { if (v != null) resolve(v); }, () => undefined).finally(() => { if (--left === 0) resolve(null); });
    }
  });
}

/**
 * Tries `items` in order, `batch` at a time, and gives the first non-null answer. The next batch
 * starts as soon as the current one has all answered, or after `hedgeMs` if it is still waiting
 * (a slow service must not hold up the ones behind it). Null when every item gave null or failed,
 * or when `signal` aborts.
 */
export function hedgedWalk<I, T>(items: I[], run: (item: I) => Promise<T | null>, opts: { batch: number; hedgeMs: number; signal?: AbortSignal; stop?: () => boolean }): Promise<T | null> {
  return new Promise(resolve => {
    let next = 0;
    let running = 0;
    let latest = 0;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (v: T | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(v);
    };
    const onAbort = () => finish(null);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const launch = () => {
      if (timer) clearTimeout(timer);
      if (settled) return;
      if (opts.signal?.aborted || opts.stop?.() || next >= items.length) {
        if (running === 0 || opts.signal?.aborted || opts.stop?.()) finish(null);
        return;
      }
      const id = ++latest;
      const group = items.slice(next, next + opts.batch);
      next += group.length;
      let left = group.length;
      running += group.length;
      for (const item of group) {
        Promise.resolve().then(() => run(item)).then(v => { if (v != null) finish(v); }, () => undefined).finally(() => {
          running--;
          left--;
          if (settled) return;
          if (left === 0 && id === latest) launch();
          else if (running === 0 && next >= items.length) finish(null);
        });
      }
      timer = setTimeout(launch, opts.hedgeMs);
    };
    if (opts.signal?.aborted) return finish(null);
    launch();
  });
}

export function formatOf(url: string, hint?: string): StreamFormat {
  const h = (hint ?? '').toLowerCase();
  const u = url.toLowerCase();
  if (h === 'dash' || /\.mpd(?:[?#]|$)/.test(u)) return 'dash';
  if (h === 'hls' || /\.m3u8(?:[?#]|$)/.test(u) || u.includes('type=hls')) return 'hls';
  if (h === 'mp4' || h === 'file' || /\.mp4(?:[?#]|$)/.test(u)) return 'mp4';
  return 'hls';
}

export function toSubtitles(list: { url?: string; file?: string; lang?: string; language?: string; label?: string }[] | undefined): ExtractorSubtitle[] {
  const out: ExtractorSubtitle[] = [];
  for (const s of list ?? []) {
    const url = s.url || s.file;
    if (!url || !/^https?:/.test(url)) continue;
    const lang = s.lang || s.language || 'und';
    out.push({ url, lang, label: s.label || lang });
  }
  return out;
}

/** Height a quality label stands for ("4K" = 2160), for sorting best first. Shared with the player. */
export function qualityRank(q: string | undefined): number {
  return qualityHeight(q);
}

export function base64UrlToBytes(payload: string): Uint8Array {
  const b64 = payload.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 2 ? '==' : b64.length % 4 === 3 ? '=' : '';
  return Uint8Array.from(atob(b64 + pad), c => c.charCodeAt(0));
}

/**
 * The renditions a source listed, as Quality choices: one per URL (first label wins), best first.
 * Undefined when fewer than two different files are left - one file under several labels is no choice.
 */
export function distinctRenditions(rows: QualityVariant[]): QualityVariant[] | undefined {
  const seen = new Set<string>();
  const out = rows.filter(r => r.url && !seen.has(r.url) && Boolean(seen.add(r.url)))
    .sort((a, b) => qualityRank(b.quality) - qualityRank(a.quality));
  return out.length > 1 ? out : undefined;
}
