// common.ts - Small helpers shared by the site sources: walking lanes and servers, reading the rows a
// site lists (formats, qualities, subtitles), and the few rules every source applies the same way.
// The walk helpers started in the Kunai ports (github.com/KitsuneKode/kunai, MIT).
import { qualityHeight } from 'streamkit/core/quality.ts';
import type { ExtractParams, ExtractorSubtitle, QualityVariant, StreamFormat } from '../core/types.ts';

/**
 * A preview clip, sample or trailer rather than the film. Some lanes hand these out in place of the full
 * title; playing one cuts the film off after a few minutes, so they are never used.
 */
export function isPreviewClip(url: string): boolean {
  return /(?:^|[^a-z0-9])(?:previews?|trailers?|teasers?|samples?)(?:[^a-z0-9]|$)/i.test(url);
}

/** The path most TMDB-keyed APIs and player pages use: `movie/<id>` or `tv/<id>/<season>/<episode>`. */
export function titlePath(params: Pick<ExtractParams, 'id' | 'type' | 'season' | 'episode'>): string {
  const { id, type, season = 1, episode = 1 } = params;
  return type === 'tv' ? `tv/${id}/${season}/${episode}` : `movie/${id}`;
}

/** Sorts rows that carry a quality label best first ("4K" before "1080p" before "360"). */
export function byQualityDesc<T extends { quality?: string }>(a: T, b: T): number {
  return qualityRank(b.quality) - qualityRank(a.quality);
}

/**
 * Stores `value` under `key` as the newest entry and drops the oldest ones past `max`. For the small
 * per-title caches sources keep for the session, which would otherwise grow with every title opened.
 */
export function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value as K);
}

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
 * `work`, or null as soon as `signal` aborts. For work shared by several lookups (a site's address,
 * a listing page): one caller leaving must not cancel it for the others, but it stops waiting.
 */
export function unlessAborted<T>(work: Promise<T | null>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return work;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise(resolve => {
    const onAbort = () => resolve(null);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(v => resolve(v), () => resolve(null)).finally(() => signal.removeEventListener('abort', onAbort));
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
      if (timer) { clearTimeout(timer); timer = undefined; }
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
      if (next < items.length) timer = setTimeout(launch, opts.hedgeMs);
    };
    if (opts.signal?.aborted) return finish(null);
    launch();
  });
}

export function formatOf(url: string, hint?: string): StreamFormat {
  const h = (hint ?? '').toLowerCase();
  const u = url.toLowerCase();
  if (h === 'dash' || /\.mpd(?:[?#]|$)/.test(u)) return 'dash';
  if (h === 'hls' || h === 'm3u8' || /\.m3u8(?:[?#]|$)/.test(u) || u.includes('type=hls')) return 'hls';
  if (h === 'mp4' || h === 'file' || h === 'mkv' || h === 'webm' || /\.(?:mp4|mkv|webm)(?:[?#]|$)/.test(u)) return 'mp4';
  return 'hls';
}

export function toSubtitles(list: { url?: string; file?: string; lang?: string; language?: string; label?: string }[] | undefined): ExtractorSubtitle[] {
  const out: ExtractorSubtitle[] = [];
  const seen = new Set<string>();
  for (const s of list ?? []) {
    let url = (s.url || s.file || '').trim();
    if (url.startsWith('//')) url = `https:${url}`;
    if (!url || !/^https?:/i.test(url) || seen.has(url)) continue;
    seen.add(url);
    const lang = s.lang || s.language || 'und';
    out.push({ url, lang, label: s.label || (lang === 'und' ? 'Subtitle' : lang) });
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
    .sort(byQualityDesc);
  return out.length > 1 ? out : undefined;
}
