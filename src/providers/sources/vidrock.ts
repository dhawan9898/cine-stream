// vidrock.ts - VidRock through its JSON API, as Kunai does it (MIT, github.com/KitsuneKode/kunai).
// GET vidrock.net/api/movie/<tmdb> | tv/<tmdb>/<s>/<e> answers { <lane>: { url: <AES-256-GCM, base64url(iv|ct)>, language, type } };
// each lane's url decrypts with a fixed key to an HLS master (or a JSON list of renditions).
import { BaseExtractor } from './base.ts';
import type { AudioVariant, ExtractedStream, QualityVariant, SourceManifest, ExtractParams } from '../core/types.ts';
import { base64UrlToBytes, byQualityDesc, firstSuccess, formatOf, isPreviewClip, titlePath } from './common.ts';
import { LANGUAGE_NAMES, languageName } from '../core/language.ts';
import { traceNote } from '../core/trace.ts';
import { BROWSER_UA, HttpError } from '../core/http.ts';

const ORIGIN = 'https://vidrock.net';
const KEY_HEX = '7f3e9c2a8b5d1f4e6a9c3b7d2e5f8a1c4b6d9e2f5a8c1b4d7e9f2a5c8b1d4e7f';
const IV_LEN = 12;
const MAX_LANES = 6;
let keyPromise: Promise<CryptoKey> | undefined;

function gcmKey(): Promise<CryptoKey> {
  keyPromise ??= crypto.subtle.importKey('raw', Uint8Array.from(KEY_HEX.match(/../g)!.map(h => parseInt(h, 16))), { name: 'AES-GCM' }, false, ['decrypt'])
    .catch(err => { keyPromise = undefined; throw err; });
  return keyPromise;
}

export async function decryptVidrockUrl(ciphertext: string): Promise<string> {
  const bytes = base64UrlToBytes(ciphertext);
  if (bytes.length < IV_LEN + 16) throw new Error('ciphertext too short');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, IV_LEN) }, await gcmKey(), bytes.slice(IV_LEN));
  return new TextDecoder().decode(plain);
}

/** VidRock's own player page for a title (what a browser opens). */
export function vidrockWatchPage(type: 'movie' | 'tv', id: number, season = 1, episode = 1): string {
  return `${ORIGIN}/${titlePath({ id, type, season, episode })}`;
}

interface Lane { url?: string | null; language?: string | null; type?: string }

export class VidRockExtractor extends BaseExtractor {
  id = 'vidrock';
  name = 'VidRock';
  mainUrl = ORIGIN;
  // Each request gets a different CDN lane; some serve placeholder images as segments.
  manifest = { idKind: 'tmdb', costHint: 'api', priorMs: 800, linkTtlMs: 2 * 60 * 1000, deepProbe: true, trust: 'api' } satisfies SourceManifest;

  async extract(params: ExtractParams): Promise<ExtractedStream | null> {
    const { id, type, season = 1, episode = 1, language, signal } = params;
    const path = titlePath(params);
    const headers = { Origin: this.mainUrl, Referer: `${this.mainUrl}/`, 'User-Agent': BROWSER_UA };
    let body: string;
    try {
      body = await this.httpGet(`${this.mainUrl}/api/${path}`, headers, { signal, timeoutMs: 5000 });
    } catch (e) {
      // The API sits behind a Cloudflare browser challenge on some networks (it challenged every
      // request from CI). The site's own player page is handed to the WebView sniffer, a real
      // browser that passes the challenge and captures the playlist the player asks for.
      if (e instanceof HttpError && e.edgeChallenge && !signal?.aborted) {
        return this.embed(vidrockWatchPage(type, id, season, episode));
      }
      if (!signal?.aborted) traceNote(this.id, `api: ${e instanceof Error ? e.message.slice(0, 80) : 'failed'}`);
      throw e;
    }
    let data: Record<string, Lane | undefined>;
    try { data = JSON.parse(body); } catch { traceNote(this.id, 'api: answer is not JSON'); return null; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null;

    // Every lane decrypted side by side (each is its own AES-GCM call). A lane that will not decrypt,
    // or that is a preview clip, is left out.
    const rawLanes = Object.values(data).filter((l): l is Lane => Boolean(l?.url));
    const decrypted = (await Promise.all(rawLanes.map(async lane => {
      try {
        const url = await decryptVidrockUrl(lane.url!);
        return /^https:\/\//i.test(url) && !isPreviewClip(url) ? { lane, url } : null;
      } catch {
        return null;
      }
    }))).filter((d): d is { lane: Lane; url: string } => d !== null);

    if (decrypted.length === 0) { traceNote(this.id, rawLanes.length ? 'lanes did not decrypt' : 'no lanes'); return null; }

    // Lanes come in several languages (Interstellar: two English, two Tamil). Racing them all and
    // playing whichever answered first made the language a coin toss. Each language is resolved on
    // its own: the title's language plays, the others are offered under Audio.
    const nameOf = (lane: Lane) => languageName(lane.language) ?? '';
    const wantedName = languageName(language) ?? LANGUAGE_NAMES[(language || '').toLowerCase().split('-')[0]] ?? '';
    const byLanguage = new Map<string, Array<{ lane: Lane; url: string }>>();
    for (const d of decrypted) {
      const name = nameOf(d.lane);
      const list = byLanguage.get(name) ?? [];
      if (list.length < MAX_LANES) {
        list.push(d);
        byLanguage.set(name, list);
      }
    }

    const resolveLane = async ({ lane, url }: { lane: Lane; url: string }): Promise<ExtractedStream | null> => {
      let found: ExtractedStream | null = null;
      if (url.includes('/playlist/')) {
        // A JSON list of renditions: [{ url, resolution }]
        try {
          const list = JSON.parse(await this.httpGet(url, headers, { signal, timeoutMs: 4000 })) as { url?: string; resolution?: string }[];
          const qualities: QualityVariant[] = list
            .filter(i => typeof i?.url === 'string' && /^https:\/\//i.test(i.url) && !isPreviewClip(i.url))
            .map(i => ({ quality: String(i.resolution ?? ''), url: String(i.url) }))
            .sort(byQualityDesc);
          if (qualities.length === 0) return null;
          found = { url: qualities[0].url, quality: qualities[0].quality, format: formatOf(qualities[0].url), headers, qualities, serverId: this.id, serverName: this.name };
        } catch { return null; }
      } else {
        found = { url, format: formatOf(url, lane.type), headers, serverId: this.id, serverName: this.name };
      }
      return (await this.probe(found, signal)) ? found : null;
    };

    // Every language at once (each its first working lane), so this takes no longer than before.
    const languages = [...byLanguage.keys()];
    const results = await Promise.all(languages.map(name => firstSuccess(byLanguage.get(name)!.map(resolveLane))));
    const working = languages.map((name, i) => ({ name, stream: results[i] })).filter((w): w is { name: string; stream: ExtractedStream } => w.stream !== null);
    if (working.length === 0) return null;

    // The title's own language first, then English, then a labelled lane over an unlabelled one.
    const rank = (name: string) => (name && name === wantedName ? 0 : name === 'English' ? 1 : name ? 2 : 3);
    working.sort((a, b) => rank(a.name) - rank(b.name));
    const primary = working[0].stream;
    const labelled = working.filter(w => w.name);
    const audios: AudioVariant[] = labelled.map(w => ({ label: w.name, language: w.name, url: w.stream.url, qualities: w.stream.qualities }));
    // The lane's own language field names what plays, even when it is the only working lane.
    const playing = languageName(working[0].name);
    return { ...primary, languages: playing ? [playing] : undefined, audios: audios.length > 1 ? audios : undefined };
  }
}
