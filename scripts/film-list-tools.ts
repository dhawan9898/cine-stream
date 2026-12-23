// film-list-tools.ts - What the scripts that build the free film lists share (run by hand, not part of the app).
import { writeFileSync } from 'node:fs';

const HEADERS = { 'User-Agent': 'public-domain-film-list/1.0', Accept: 'application/json' };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** JSON from an address, trying again after the pause the server asks for. `form`: sent as a POST. */
export async function getJson<T>(url: string, form?: Record<string, string>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(90_000), ...(form ? { method: 'POST', body: new URLSearchParams(form) } : {}) }).catch((e: Error) => e);
    if (res instanceof Response && res.ok) return await res.json() as T;
    if (attempt === 10) throw new Error(`${new URL(url).hostname}: ${res instanceof Response ? res.status : res.message}`);
    await sleep((Number(res instanceof Response && res.headers.get('retry-after')) || attempt * 3) * 1000);
  }
}

/** Rows of a Wikidata query, each as plain text values. */
export async function wikidata(query: string): Promise<Array<Record<string, string | undefined>>> {
  const answer = await getJson<{ results: { bindings: Array<Record<string, { value: string }>> } }>('https://query.wikidata.org/sparql', { query, format: 'json' });
  return answer.results.bindings.map(b => Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.value])));
}

/** Runs `work` on every item, `atOnce` at a time. */
export async function each<T>(items: T[], atOnce: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: atOnce }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  }));
}

/** Writes a list keyed by TMDB id, one film a line. `path` is relative to the repository. */
export function writeFilms(path: string, films: Map<number, unknown>): void {
  const lines = [...films].sort(([a], [b]) => a - b).map(([id, f]) => `  "${id}": ${JSON.stringify(f)}`);
  writeFileSync(new URL(`../${path}`, import.meta.url), `{\n${lines.join(',\n')}\n}\n`);
}
