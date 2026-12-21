// allmovieland.ts - Allmovieland: films and series with Hindi, Tamil, Telugu (and other) audio, each
// language its own HLS stream. Flow learned from CSX CineStream (GPLv3, read only); our own code.
//   1. GET <site>/index.php?do=search&subaction=search&story=<title> -> /<n>-<slug>.html pages
//   2. GET a page: IndStreamPlayerConfigs.src = '<imdb id>', AwsIndStreamDomain = '<player host>',
//      and a second player (iframe data-src) used as an embed for the WebView sniffer
//   3. GET <player>/play/<imdb>                 -> script with { file, key } (key: CSRF token)
//   4. GET <player><file> (X-CSRF-TOKEN)       -> [{ title: "Hindi", file }] (series: seasons > episodes)
//   5. POST <player>/playlist/<file>.txt        -> the language's playlist URL
// The player host answers "Video Not Found" outside some regions; the embed is then the way in.
import { BaseExtractor } from './base.ts';
import type { AudioVariant, ExtractedStream, ExtractParams, SourceManifest } from '../core/types.ts';
import { imdbIdOf } from '../core/externalIds.ts';
import { LANGUAGE_NAMES, languageName } from '../core/language.ts';
import { traceNote } from '../core/trace.ts';
import { normalizeTitle } from './idMapper.ts';

const SITE = 'https://allmovieland.art';
const PAGE_TIMEOUT_MS = 5000;
const PAGES_CHECKED = 3;

interface Server { title?: string; id?: string; file?: string; episode?: string; folder?: Server[] }
export interface TitlePage { imdb?: string; player?: string; embed?: string }

// ---- pure (tested) ----------------------------------------------------------------------

/** Title pages among the search results whose address names the title. */
export function resultPages(html: string, base: string, title: string): string[] {
  const words = normalizeTitle(title).split(' ').filter(w => w.length >= 2);
  const out: string[] = [];
  for (const m of html.matchAll(/href="(https:\/\/[^"/]+\/(\d+)-([a-z0-9-]+)\.html)"/gi)) {
    const slugWords = m[3].toLowerCase().split('-');
    if (!m[1].startsWith(base) || !words.length || !slugWords.includes(words[0])) continue;
    if (!out.includes(m[1])) out.push(m[1]);
  }
  return out;
}

/** What a title page says: its IMDb id, its player host, its embed player. */
export function parseTitlePage(html: string): TitlePage {
  const imdb = html.match(/IndStreamPlayerConfigs\s*=\s*\{[\s\S]*?src:\s*['"](tt\d+)['"]/)?.[1];
  const player = html.match(/AwsIndStreamDomain\s*=\s*['"](https:\/\/[^'"/]+)\/?['"]/)?.[1];
  // The page's other player (its trailer is a YouTube iframe of the same kind).
  const embed = [...html.matchAll(/data-src="(https:\/\/[^"]+)"[^>]*class="lazyload"/g)].map(m => m[1]).find(u => !/youtube\.com|youtu\.be/.test(u));
  return { imdb, player, embed };
}

/** The { file, key } object in the player page's script. */
export function playerConfig(html: string): { file: string; key: string } | null {
  const script = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)].map(m => m[1]).find(s => s.includes('playlist'));
  const file = script?.match(/["']?file["']?\s*:\s*["']([^"']+)["']/)?.[1];
  const key = script?.match(/["']?key["']?\s*:\s*["']([^"']+)["']/)?.[1];
  return file && key ? { file: file.replace(/\\\//g, '/'), key } : null;
}

/** The language servers of a title (or of one episode of a series). */
export function languageServers(list: Server[] | undefined, season?: number, episode?: number): { language: string; file: string }[] {
  let rows = list ?? [];
  if (season !== undefined) {
    const s = rows.find(r => r.id === String(season));
    const e = s?.folder?.find(r => r.episode === String(episode));
    rows = e?.folder ?? [];
  }
  return rows.flatMap(r => (r.file && r.title ? [{ language: languageName(r.title) ?? r.title.trim(), file: r.file }] : []));
}

// ---- the source -------------------------------------------------------------------------

export class AllmovielandExtractor extends BaseExtractor {
  id = 'allmovieland';
  name = 'Allmovieland';
  mainUrl = SITE;
  manifest = {
    idKind: 'search', costHint: 'multi-hop', priorMs: 5000, trust: 'scraper',
    strongFor: { languages: ['hi', 'ta', 'te', 'ml', 'kn', 'bn'] }, linkTtlMs: 10 * 60_000,
    // The site answers 429 to parallel lookups (seen in the benchmark).
    maxConcurrent: 1
  } satisfies SourceManifest;

  private page(url: string, referer: string, signal?: AbortSignal): Promise<string> {
    return this.httpGet(url, { Referer: referer }, { signal, timeoutMs: PAGE_TIMEOUT_MS });
  }

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    return (await this.extractAll(params))[0] ?? null;
  }

  /** The language streams (when the player answers here), then the second player as an embed. */
  async extractAll(params: ExtractParams): Promise<ExtractedStream[]> {
    const { signal } = params;
    if (!params.title) return [];
    const imdb = await imdbIdOf(params.id, params.type);
    if (!imdb) traceNote(this.id, 'no IMDb id for the title');
    if (!imdb || signal?.aborted) return [];
    const base = this.mainUrl.replace(/\/+$/, '');

    const results = await this.page(`${base}/index.php?do=search&subaction=search&story=${encodeURIComponent(params.title)}`, `${base}/`, signal);
    let found: (TitlePage & { url: string }) | null = null;
    for (const url of resultPages(results, base, params.title).slice(0, PAGES_CHECKED)) {
      const page = parseTitlePage(await this.page(url, `${base}/`, signal));
      if (page.imdb === imdb) { found = { ...page, url }; break; }
    }
    if (!found) { traceNote(this.id, 'not on the site'); return []; }

    const out: ExtractedStream[] = [];
    if (found.player) {
      const stream = await this.languages(found.player, found.url, imdb, params).catch(e => {
        if (signal?.aborted) throw e;
        traceNote(this.id, `player: ${(e as Error).message}`);
        return null;
      });
      if (stream) out.push(stream);
    }
    if (found.embed) out.push({ ...this.embed(found.embed, { Referer: `${base}/` }), serverId: this.id, serverName: `${this.name} Player 2` });
    return out;
  }

  private async languages(player: string, pageUrl: string, imdb: string, params: ExtractParams): Promise<ExtractedStream | null> {
    const { type, season = 1, episode = 1, signal } = params;
    const headers = { Referer: `${player}/` };
    const config = playerConfig(await this.httpGet(`${player}/play/${imdb}`, { Referer: pageUrl }, { signal, timeoutMs: PAGE_TIMEOUT_MS }));
    if (!config) { traceNote(this.id, 'player has no playlist here (region?)'); return null; }
    const csrf = { ...headers, 'X-CSRF-TOKEN': config.key };
    const listUrl = config.file.startsWith('http') ? config.file : `${player}${config.file.startsWith('/') ? '' : '/'}${config.file}`;
    const list = JSON.parse((await this.httpGet(listUrl, csrf, { signal, timeoutMs: PAGE_TIMEOUT_MS })).replace(/,\s*\[\]/g, '')) as Server[];
    const servers = languageServers(list, type === 'tv' ? season : undefined, episode);
    if (!servers.length) return null;

    const playlists = await Promise.all(servers.map(async s => {
      try {
        const text = (await this.httpPostJson(`${player}/playlist/${s.file.replace(/^~/, '')}.txt`, {}, csrf, { signal, timeoutMs: PAGE_TIMEOUT_MS })).trim();
        return /^https:\/\//.test(text) ? text : null;
      } catch (e) {
        if (signal?.aborted) throw e;
        return null;
      }
    }));
    const wanted = params.language ? LANGUAGE_NAMES[params.language] : undefined;
    const idx = Math.max(0, servers.findIndex((s, i) => playlists[i] && s.language === wanted));
    const mainIdx = playlists[idx] ? idx : playlists.findIndex(Boolean);
    if (mainIdx === -1) return null;
    const stream: ExtractedStream = {
      url: playlists[mainIdx]!, format: 'hls', headers, languages: [servers[mainIdx].language],
      revalidateAfterMs: this.manifest.linkTtlMs, serverId: this.id, serverName: this.name
    };
    if (!(await this.probe(stream, signal))) return null;
    stream.audios = servers.flatMap((s, i): AudioVariant[] => (playlists[i] ? [{ label: s.language, language: s.language, url: playlists[i]!, headers }] : []));
    return stream;
  }
}
