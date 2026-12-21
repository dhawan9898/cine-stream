// apiProvider.ts - A provider that is a plain JSON API, described by config instead of code.
//
// For a source the user is entitled to use (their own server, a catalog they hold a key for): the
// config gives a URL template per kind of title, any request headers, and the dot path of the stream
// URL in the answer. The extractor fetches it and returns a DIRECT stream - never an embed page.
import { BaseExtractor } from './base.ts';
import type { ExtractedStream, ExtractParams } from '../core/types.ts';
import { safeUrl, type ApiProviderSpec } from '../core/providerConfig.ts';
import { formatOf } from './common.ts';

/** Reads `a.b.0.c` out of parsed JSON. */
export function readPath(data: unknown, path: string): unknown {
  let node: unknown = data;
  for (const part of path.split('.')) {
    if (node === null || typeof node !== 'object') return undefined;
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
    this.mainUrl = new URL(spec.movieUrl.replace(/\{[a-zA-Z]+\}/g, '1')).origin;
  }

  private urlFor(p: { id: number; type: 'movie' | 'tv'; season?: number; episode?: number }): string | undefined {
    const template = p.type === 'tv' ? this.spec.tvUrl : this.spec.movieUrl;
    if (!template) return undefined;
    return template
      .replace('{tmdbId}', String(p.id))
      .replace('{season}', String(p.season ?? 1))
      .replace('{episode}', String(p.episode ?? 1));
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    if (params.signal?.aborted) return null;
    const url = this.urlFor(params);
    if (!url) return null;
    try {
      const data = await this.httpGetJson<unknown>(url, { Accept: 'application/json', ...(this.spec.headers ?? {}) }, { signal: params.signal });
      const stream = readPath(data, this.spec.streamPath);
      const streamUrl = safeUrl(typeof stream === 'string' ? stream : undefined);
      if (!streamUrl) return null;
      return {
        url: streamUrl,
        format: this.spec.format ?? formatOf(streamUrl),
        headers: this.spec.streamHeaders,
        serverId: this.id,
        serverName: this.name
      };
    } catch {
      return null;
    }
  }
}
