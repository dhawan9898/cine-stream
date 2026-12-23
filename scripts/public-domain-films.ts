// public-domain-films.ts - Builds the list of public domain films the app plays from the Internet Archive.
//
//   npx tsx scripts/public-domain-films.ts        (about 2 minutes; run by hand, then commit the list)
//
// Which films: Wikidata must say the film is in the public domain and name its Archive copy. The Archive does
// not vouch for its uploads and "public domain" is a per-country fact, so the dates must agree as well:
//   - India: 60 years after release, so only films up to 60 full years old;
//   - United States: any film over 95 years old, or a younger one that is purely American (their
//     copyrights could lapse; foreign ones were restored in 1996).
// Which copy: a file open to everyone, playable by every phone (H.264 MP4), as long as the film is, and not
// under a licence that limits its use. Copies named as rips of a commercial release are left out: a restored
// edition can carry rights of its own. The best one per film goes in src/providers/sources/publicDomainFilms.json.
import { writeFileSync } from 'node:fs';

const YEAR = new Date().getFullYear();
const INDIA_UP_TO = YEAR - 61;
const US_UP_TO = YEAR - 96;
const USA = 'http://www.wikidata.org/entity/Q30';
const MIN_SECONDS = 40 * 60;
const MAX_BITS_PER_SECOND = 6_000_000;
const AT_ONCE = 5;
const HEADERS = { 'User-Agent': 'public-domain-film-list/1.0' };

const QUERY = `SELECT ?tmdb ?ia (MIN(YEAR(?d)) AS ?year) (MAX(?s) AS ?seconds) (GROUP_CONCAT(DISTINCT ?c) AS ?countries) WHERE {
  ?f wdt:P724 ?ia; wdt:P4947 ?tmdb; wdt:P6216 wd:Q19652; wdt:P577 ?d; p:P2047/psn:P2047/wikibase:quantityAmount ?s.
  OPTIONAL { ?f wdt:P495 ?c }
} GROUP BY ?tmdb ?ia`;

interface ArchiveFile { name: string; format?: string; length?: string; height?: string; size?: string; private?: string }
interface ArchiveItem { is_dark?: boolean; metadata?: { mediatype?: string; licenseurl?: string; 'access-restricted-item'?: string }; files?: ArchiveFile[] }

async function getJson<T>(url: string): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { headers: { ...HEADERS, Accept: 'application/json' }, signal: AbortSignal.timeout(60_000) }).catch((e: Error) => e);
    if (res instanceof Response && res.ok) return await res.json() as T;
    if (attempt === 4) throw new Error(`${new URL(url).hostname}: ${res instanceof Response ? res.status : res.message}`);
    await new Promise(r => setTimeout(r, attempt * 3000));
  }
}

const COMMERCIAL_RIP = /web-?dl|web-?rip|blu-?ray|b[dr]-?rip|dvd-?rip|hdtv|criterion|\bx26[45]\b|yify|\byts\b/i;

/** "1:02:03" or "3723.4" in seconds. */
const secondsOf = (t = '') => t.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);

function bestFile(id: string, item: ArchiveItem, filmSeconds: number): { name: string; height: number } | null {
  const m = item.metadata;
  if (item.is_dark || m?.mediatype !== 'movies' || m['access-restricted-item'] === 'true') return null;
  if (m.licenseurl && !/publicdomain|\/licenses\/by(-sa)?\//.test(m.licenseurl)) return null;
  if (COMMERCIAL_RIP.test(id)) return null;
  return (item.files ?? [])
    .filter(f => /\.mp4$/i.test(f.name) && /h\.264|mpeg4/i.test(f.format ?? '') && f.private !== 'true' && !COMMERCIAL_RIP.test(f.name))
    .map(f => ({ name: f.name, height: Number(f.height ?? 0), seconds: secondsOf(f.length), size: Number(f.size ?? 0) }))
    .filter(f => f.height >= 240 && f.height <= 1080 && f.seconds > filmSeconds * 0.88 && f.seconds < filmSeconds * 1.12 && f.size * 8 / f.seconds <= MAX_BITS_PER_SECOND)
    .sort((a, b) => b.height - a.height || b.size - a.size)[0] ?? null;
}

const answer = await getJson<{ results: { bindings: Array<Record<string, { value: string } | undefined>> } }>(
  `https://query.wikidata.org/sparql?${new URLSearchParams({ query: QUERY, format: 'json' })}`);
const rows = answer.results.bindings.map(b => ({
  tmdb: Number(b.tmdb?.value), item: b.ia?.value ?? '', year: Number(b.year?.value), seconds: Number(b.seconds?.value), countries: b.countries?.value ?? ''
})).filter(r => r.item && r.tmdb && r.seconds >= MIN_SECONDS && r.year <= INDIA_UP_TO && (r.year <= US_UP_TO || r.countries === USA));

const best = new Map<number, { item: string; file: string; height: number }>();
const queue = [...rows];
let unreachable = 0;
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  for (let r = queue.shift(); r; r = queue.shift()) {
    try {
      const file = bestFile(r.item, await getJson<ArchiveItem>(`https://archive.org/metadata/${encodeURIComponent(r.item)}`), r.seconds);
      if (file && file.height > (best.get(r.tmdb)?.height ?? 0)) best.set(r.tmdb, { item: r.item, file: file.name, height: file.height });
    } catch (e) { unreachable++; console.error((e as Error).message); }
  }
}));
console.log(`${new Set(rows.map(r => r.tmdb)).size} films qualify, ${best.size} have a playable copy, ${unreachable} copies could not be checked`);
if (unreachable > rows.length * 0.05 || best.size === 0) { console.error('Too many failures: the list was not changed.'); process.exit(1); }
const lines = [...best].sort(([a], [b]) => a - b).map(([id, f]) => `  "${id}": ${JSON.stringify([f.item, f.file, f.height])}`);
writeFileSync(new URL('../src/providers/sources/publicDomainFilms.json', import.meta.url), `{\n${lines.join(',\n')}\n}\n`);
