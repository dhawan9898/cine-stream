// youtube-films.ts - Builds the list of films known to be on official YouTube channels, for viewers without a key.
//
//   npx tsx scripts/youtube-films.ts        (about 3 minutes; run by hand, then commit the list)
//
// Wikidata records which uploads are which film. Kept: uploads on a channel of OFFICIAL_CHANNELS
// (src/services/youtubeFilms.ts) that are as long as the film and that YouTube lets other apps play. They go in
// src/services/youtubeFilmList.json, and YouTube's own player plays them.
import { OFFICIAL_CHANNELS } from '../src/services/youtubeFilms.ts';
import { each, wikidata, writeFilms } from './film-list-tools.ts';

const MIN_SECONDS = 40 * 60;
const TRAILER = 'http://www.wikidata.org/entity/Q622550';
const AT_ONCE = 5;

const channels = Object.keys(OFFICIAL_CHANNELS);
const rows = (await wikidata(`SELECT ?tmdb ?video ?channel (MAX(?s) AS ?seconds) (MAX(?r) AS ?runtime) (SAMPLE(?l) AS ?language) (SAMPLE(?role) AS ?as) WHERE {
  VALUES ?channel { ${channels.map(c => `"${c}"`).join(' ')} }
  ?st pq:P2397 ?channel; ps:P1651 ?video; pqv:P2047/wikibase:quantityNormalized/wikibase:quantityAmount ?s.
  ?f p:P1651 ?st; wdt:P4947 ?tmdb.
  OPTIONAL { ?f p:P2047/psn:P2047/wikibase:quantityAmount ?r }
  OPTIONAL { ?st pq:P407/wdt:P218 ?l }
  OPTIONAL { ?st pq:P3831 ?role }
} GROUP BY ?tmdb ?video ?channel`)).map(r => ({
  tmdb: Number(r.tmdb), video: r.video ?? '', channel: r.channel ?? '', seconds: Number(r.seconds), runtime: Number(r.runtime ?? 0), language: r.language, trailer: r.as === TRAILER
}));
const uploadsOf = Map.groupBy(rows, r => `${r.tmdb}:${r.channel}`);
// Without the film's length, several uploads are most likely its parts.
const full = rows.filter(r => /^[\w-]{11}$/.test(r.video) && !r.trailer && r.seconds >= MIN_SECONDS
  && (r.runtime ? r.seconds >= r.runtime * 0.85 && r.seconds <= r.runtime * 1.25 : uploadsOf.get(`${r.tmdb}:${r.channel}`)?.length === 1));

const films = new Map<number, Array<[video: string, language: string, minutes: number, channel: string]>>();
const refused = new Map<number, number>();
let unreachable = 0;
await each(full, AT_ONCE, async r => {
  // Answers 401 when the channel does not let other apps play it, 403 or 404 when it is gone.
  const res = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${r.video}`)}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
  if (!res || res.status === 429 || res.status >= 500) { unreachable++; return; }
  if (!res.ok) { refused.set(res.status, (refused.get(res.status) ?? 0) + 1); return; }
  const channel = OFFICIAL_CHANNELS[r.channel];
  if (channel) films.set(r.tmdb, [...(films.get(r.tmdb) ?? []), [r.video, r.language ?? channel.language, Math.round(r.seconds / 60), channel.name]]);
});
console.log(`${rows.length} uploads known, ${full.length} are full films, ${films.size} films can be played; refused: ${JSON.stringify([...refused])}, ${unreachable} not checked`);
if (unreachable > full.length * 0.05 || films.size === 0) { console.error('Too many failures: the list was not changed.'); process.exit(1); }
for (const list of films.values()) list.sort((a, b) => b[2] - a[2] || a[0].localeCompare(b[0]));
writeFilms('src/services/youtubeFilmList.json', films);
