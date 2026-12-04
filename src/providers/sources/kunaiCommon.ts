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
