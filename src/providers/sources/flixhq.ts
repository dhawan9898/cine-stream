// flixhq.ts - FlixHQ, the site lobster (github.com/justchokingaround/lobster) and flix-cli
// (github.com/DemonKingSwarn/flix-cli) both scrape - ported once, as one source.
//
//   search    GET /search/<title-slug>                        -> cards: /movie|tv/watch-<slug>-<id>, title, year
//   seasons   GET /ajax/v2/tv/seasons/<id>                    -> "Season N" -> season id
//   episodes  GET /ajax/v2/season/episodes/<seasonId>        -> "Eps N: ..." -> episode data-id
//   servers   GET /ajax/v2/episode/servers/<dataId>  (tv)     -> data-id + "Server UpCloud"
//             GET /ajax/movie/episodes/<id>          (movie)  -> href ...-<id>.<serverId> + title "UpCloud"
//   source    GET /ajax/episode/sources/<serverId>            -> { "link": <embed url> }
//
// What the CLIs redo on every run is cached here: the title match (idMapper, 30 days) and each show's
// season/episode ids (1 day), so a later episode of a show is servers -> source only.
//
// Restored in 4.2.0 (removed in 4.0 for theatre prints), with two safeguards:
//  - A title whose search card is badged as a theatre print (CAM, TS, ...) is never matched.
//  - No third-party decrypt service: lobster posts every embed URL to one, which also learns the viewer's
//    IP. Each embed goes back to the registry instead, which sniffs it in the native WebView like any
//    other provider's player page (so FlixHQ gives nothing on the web build).
import { BaseExtractor } from './base.ts';
import type { ExtractedStream, ExtractParams, SourceManifest } from '../core/types.ts';
import { idMapper, type SiteTitle } from './idMapper.ts';
import { TtlStore } from '../core/ttlStore.ts';
import { isTheaterPrint } from '../core/printClassifier.ts';
import { traceNote } from '../core/trace.ts';

const SHOW_TTL_MS = 24 * 60 * 60 * 1000;
const HOP_TIMEOUT_MS = 3000;
const MAX_SERVERS = 3;
// Servers whose embeds the sniffer handles best; others (if any) go last.
const PREFERRED_SERVERS = ['vidcloud', 'upcloud', 'megacloud', 'akcloud'];

export interface FlixServer { id: string; name: string }

const decode = (s: string) => s
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));

/** Each <a ...> tag's attributes, in document order (attribute order inside a tag does not matter). */
function anchors(html: string): Array<Record<string, string>> {
  const out: Array<Record<string, string>> = [];
  for (const m of html.matchAll(/<a\b([^>]*)>/gi)) {
    const attrs: Record<string, string> = {};
    for (const a of m[1].matchAll(/([a-zA-Z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      attrs[a[1].toLowerCase()] = decode(a[2] ?? a[3] ?? '');
    }
    out.push(attrs);
  }
  return out;
}

export function searchSlug(q: string): string {
  return q.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Search page -> titles (lobster: the cards split on class="flw-item"). Theatre-print cards are left out. */
export function parseSearch(html: string): SiteTitle[] {
  const out: SiteTitle[] = [];
  for (const card of html.split(/class=["']flw-item["']/).slice(1)) {
    const cardAnchors = anchors(card);
    let linkMatch: RegExpMatchArray | null = null;
    let title = '';
    for (const a of cardAnchors) {
      const m = a.href?.match(/^\/((tv|movie)\/watch-[^/?#]*?-(\d+))$/);
      if (!m) continue;
      linkMatch ??= m;
      if (a.title?.trim()) { linkMatch = m; title = a.title.trim(); break; }
    }
    if (!linkMatch || !title) continue;
    // The poster badge: HD, SD, or a print kind (CAM, TS, ...). A print is never offered.
    const badge = card.match(/film-poster-quality[^>]*>\s*([^<]*?)\s*</)?.[1];
    if (isTheaterPrint(badge)) continue;
    const year = [...card.matchAll(/class=["']fdi-item[^"']*["'][^>]*>\s*([^<]*?)\s*</g)].map(m => m[1]).find(t => /^\d{4}$/.test(t));
    out.push({
      siteId: linkMatch[3],
      type: linkMatch[2] as 'movie' | 'tv',
      title,
      year: year ? Number(year) : undefined,
      extra: { path: linkMatch[1] }
    });
  }
  return out;
}

/** Seasons list -> season number -> season id. Accepts data-id or an id at the end of the href. */
export function parseSeasons(html: string): Record<number, string> {
  const out: Record<number, string> = {};
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = m[1];
    const label = m[2].replace(/<[^>]+>/g, ' ');
    const n = label.match(/(\d+)/);
    const id = attrs.match(/data-id\s*=\s*["'](\d+)["']/i)?.[1] ?? attrs.match(/href\s*=\s*["'][^"']*-(\d+)["']/i)?.[1];
    if (n && id) out[Number(n[1])] = id;
  }
  return out;
}

/** Episodes list -> episode number -> data-id ("Eps 3: ..." titles; list position when unnumbered). */
export function parseEpisodes(html: string): Record<number, string> {
  const out: Record<number, string> = {};
  let index = 0;
  for (const a of anchors(html)) {
    if (!/^\d+$/.test(a['data-id'] ?? '') || a.title === undefined) continue;
    index++;
    const n = a.title.match(/Eps?\s*(\d+)/i)?.[1];
    out[n ? Number(n) : index] = a['data-id'];
  }
  return out;
}

/** TV servers list: data-id + title="Server UpCloud". */
export function parseTvServers(html: string): FlixServer[] {
  const out: FlixServer[] = [];
  for (const a of anchors(html)) {
    if (!/^\d+$/.test(a['data-id'] ?? '') || !a.title) continue;
    out.push({ id: a['data-id'], name: a.title.replace(/^Server\s+/i, '').trim() });
  }
  return out;
}

/** Movie servers list: href ".../watch-<slug>-<id>.<serverId>" + title="UpCloud" (or a data-linkid). */
export function parseMovieServers(html: string): FlixServer[] {
  const out: FlixServer[] = [];
  for (const a of anchors(html)) {
    const id = (/^\d+$/.test(a['data-linkid'] ?? '') ? a['data-linkid'] : undefined) ?? a.href?.match(/-\d+\.(\d+)$/)?.[1];
    if (a.title && id) out.push({ id, name: a.title.replace(/^Server\s+/i, '').trim() });
  }
  return out;
}

export function orderServers(servers: FlixServer[]): FlixServer[] {
  const rank = (s: FlixServer) => {
    const i = PREFERRED_SERVERS.indexOf(s.name.toLowerCase().replace(/\s+/g, ''));
    return i < 0 ? PREFERRED_SERVERS.length : i;
  };
  return [...servers].sort((a, b) => rank(a) - rank(b));
}

export class FlixHQSource extends BaseExtractor {
  // Not 'flixhq': provider-config.json keeps that id switched off for pre-4.0 apps, whose FlixHQ had no
  // theatre-print guard. This id is only in 4.2.0 and later.
  id = 'flixhq2';
  name = 'FlixHQ';
  mainUrl = 'https://flixhq.to';
  // Several requests per title (fewer once the title and show are cached), then a WebView sniff.
  manifest = { idKind: 'search', costHint: 'multi-hop', priorMs: 6000, trust: 'scraper' } satisfies SourceManifest;
  private mirrors: string[] = [];
  private show = new TtlStore<Record<number, string>>('cinestream_flixhq_show_v2', 1500);

  applyConfig(override: { mainUrl?: string; mirrors?: string[] }): void {
    super.applyConfig(override);
    this.mirrors = override.mirrors ?? [];
  }

  private get ajaxHeaders() {
    return { Referer: `${this.mainUrl}/`, 'X-Requested-With': 'XMLHttpRequest' };
  }

  /** The search page, from the main host or the first mirror that answers (which then becomes the host). */
  private async search(query: string, signal?: AbortSignal): Promise<SiteTitle[]> {
    const slug = searchSlug(query);
    if (!slug) return [];
    let lastError: unknown;
    for (const base of [this.mainUrl, ...this.mirrors.filter(m => m !== this.mainUrl)]) {
      try {
        const html = await this.httpGet(`${base}/search/${slug}`, { Referer: `${base}/` }, { signal, timeoutMs: HOP_TIMEOUT_MS });
        const results = parseSearch(html);
        if (results.length > 0 && base !== this.mainUrl) this.mainUrl = base;
        return results;
      } catch (e) {
        lastError = e;
        if (signal?.aborted) break;
      }
    }
    throw lastError ?? new Error('FlixHQ search failed');
  }

  private async cachedMap(key: string, fetchMap: () => Promise<Record<number, string>>): Promise<Record<number, string>> {
    const hit = this.show.get(key);
    if (hit.has && hit.value) return hit.value;
    const map = await fetchMap();
    if (Object.keys(map).length > 0) this.show.set(key, map, SHOW_TTL_MS);
    return map;
  }

  private async episodeDataId(siteId: string, season: number, episode: number, signal?: AbortSignal): Promise<string | null> {
    const seasons = await this.cachedMap(`s|${siteId}`, async () =>
      parseSeasons(await this.httpGet(`${this.mainUrl}/ajax/v2/tv/seasons/${siteId}`, this.ajaxHeaders, { signal, timeoutMs: HOP_TIMEOUT_MS })));
    const seasonId = seasons[season];
    if (!seasonId) return null;
    const episodes = await this.cachedMap(`e|${seasonId}`, async () =>
      parseEpisodes(await this.httpGet(`${this.mainUrl}/ajax/v2/season/episodes/${seasonId}`, this.ajaxHeaders, { signal, timeoutMs: HOP_TIMEOUT_MS })));
    return episodes[episode] ?? null;
  }

  private async servers(site: SiteTitle, params: ExtractParams): Promise<FlixServer[]> {
    const { signal } = params;
    if (site.type === 'movie') {
      return parseMovieServers(await this.httpGet(`${this.mainUrl}/ajax/movie/episodes/${site.siteId}`, this.ajaxHeaders, { signal, timeoutMs: HOP_TIMEOUT_MS }));
    }
    const dataId = await this.episodeDataId(site.siteId, params.season ?? 1, params.episode ?? 1, signal);
    if (!dataId) return [];
    return parseTvServers(await this.httpGet(`${this.mainUrl}/ajax/v2/episode/servers/${dataId}`, this.ajaxHeaders, { signal, timeoutMs: HOP_TIMEOUT_MS }));
  }

  private async embedLink(server: FlixServer, signal?: AbortSignal): Promise<string | null> {
    const body = await this.httpGet(`${this.mainUrl}/ajax/episode/sources/${server.id}`, this.ajaxHeaders, { signal, timeoutMs: HOP_TIMEOUT_MS });
    try {
      const link = (JSON.parse(body) as { link?: unknown }).link;
      return typeof link === 'string' && /^https?:\/\//.test(link) ? link : null;
    } catch {
      return body.match(/"link":"([^"]+)"/)?.[1]?.replace(/\\\//g, '/') ?? null;
    }
  }

  async extractAll(params: ExtractParams): Promise<ExtractedStream[]> {
    const { signal } = params;
    if (signal?.aborted || !params.title) return [];
    const ref = { tmdbId: params.id, type: params.type, title: params.title, originalTitle: params.originalTitle, year: params.year };
    let searchErr: string | undefined;
    const site = await idMapper.map(this.id, ref, async q => {
      try {
        return await this.search(q, signal);
      } catch (e) {
        searchErr = (e as Error).message;
        throw e;
      }
    }, signal).catch(e => { searchErr = (e as Error).message; return null; });
    if (!site || signal?.aborted) {
      if (!signal?.aborted) traceNote(this.id, searchErr ? `search: ${searchErr}` : 'title not on the site');
      return [];
    }

    let servers: FlixServer[];
    try {
      servers = orderServers(await this.servers(site, params)).slice(0, MAX_SERVERS);
    } catch (e) {
      if (!signal?.aborted) traceNote(this.id, `servers: ${(e as Error).message}`);
      return [];
    }
    if (servers.length === 0) { traceNote(this.id, 'no servers'); return []; }

    // Every server at once: its embed link, returned for the registry to sniff.
    let sourceErr: string | undefined;
    const results = await Promise.all(servers.map(async (server): Promise<ExtractedStream | null> => {
      let link: string | null;
      try { link = await this.embedLink(server, signal); } catch (e) {
        if (!signal?.aborted) sourceErr = (e as Error).message;
        return null;
      }
      if (!link) return null;
      return { url: link, format: 'hls', isFallbackEmbed: true, serverId: this.id, serverName: `${this.name} ${server.name}` };
    }));
    const found = results.filter((r): r is ExtractedStream => r !== null);
    if (found.length === 0 && !signal?.aborted) traceNote(this.id, sourceErr ? `sources: ${sourceErr}` : 'no embed link from any server');
    return found;
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const all = await this.extractAll(params);
    return all.find(s => !s.isFallbackEmbed) ?? all[0] ?? null;
  }
}

