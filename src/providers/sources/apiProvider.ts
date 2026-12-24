// apiProvider.ts - A provider that is a plain JSON API, described by config instead of code.
//
// For a source the user is entitled to use (their own server, a catalog they hold a key for): the
// config gives a URL template per kind of title, any request headers, and the dot path of the stream
// URL in the answer. The extractor fetches it and returns a DIRECT stream - never an embed page.
import { BaseExtractor } from './base.ts';
import type { ExtractedStream, ExtractParams } from '../core/types.ts';
import type { ApiProviderSpec } from '../core/providerConfig.ts';
import { formatOf } from './common.ts';
import { traceNote } from '../core/trace.ts';

function safeStreamUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return undefined;
  try {
    const u = new URL(value);
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

/** Reads `a.b.0.c` out of parsed JSON. */
export function readPath(data: unknown, path: string): unknown {
  let node: unknown = data;
  for (const part of path.split('.')) {
    if (node === null || typeof node !== 'object' || !Object.hasOwn(node, part)) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

export class ApiExtractor extends BaseExtractor {
  id: string;
  name: string;
  mainUrl: string;
  private spec: ApiProviderSpec;

  constructor(spec: ApiProviderSpec) {
    super();
    this.spec = spec;
    this.id = spec.id;
    this.name = spec.name;
    let origin = '';
    try { origin = new URL(spec.movieUrl.replace(/\{[a-zA-Z]+\}/g, '1')).origin; } catch { /* malformed template */ }
    this.mainUrl = origin;
  }

  private urlFor(p: { id: number; type: 'movie' | 'tv'; season?: number; episode?: number }): string | undefined {
    const template = p.type === 'tv' ? this.spec.tvUrl : this.spec.movieUrl;
    if (!template) return undefined;
    return template
      .replaceAll('{tmdbId}', String(p.id))
      .replaceAll('{season}', String(p.season ?? 1))
      .replaceAll('{episode}', String(p.episode ?? 1));
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    if (params.signal?.aborted) return null;
    const url = this.urlFor(params);
    if (!url) { traceNote(this.id, 'no url template'); return null; }
    try {
      const data = await this.httpGetJson<unknown>(url, { Accept: 'application/json', ...(this.spec.headers ?? {}) }, { signal: params.signal });
      const stream = readPath(data, this.spec.streamPath);
      const streamUrl = safeStreamUrl(typeof stream === 'string' ? stream : undefined);
      if (!streamUrl) { traceNote(this.id, 'api: no valid stream url'); return null; }
      return {
        url: streamUrl,
        format: this.spec.format ?? formatOf(streamUrl),
        headers: this.spec.streamHeaders,
        serverId: this.id,
        serverName: this.name
      };
    } catch (e) {
      if (!params.signal?.aborted) traceNote(this.id, `api: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
      return null;
    }
  }
}
