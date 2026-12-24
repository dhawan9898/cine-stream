// addonManifest.ts - Checks the address of a Stremio add-on (its manifest.json) and adds it.
// Loaded when the viewer adds one.
import { http } from '../core/http.ts';
import { addUserAddon, MAX_ADDONS, userAddons } from './userAddons.ts';

interface Manifest {
  name?: unknown;
  types?: unknown;
  resources?: unknown;
  idPrefixes?: unknown;
  behaviorHints?: { configurationRequired?: unknown };
}
interface Resource { name?: unknown; types?: unknown; idPrefixes?: unknown }

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 1_000_000;

/** The add-on's address without "/manifest.json"; null when it is not a plain https address. */
export function addonAddress(input: string): string | null {
  let url: URL;
  try { url = new URL(input.trim().replace(/^stremio:\/\//i, 'https://')); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.href.length > 2000) return null;
  return `${url.origin}${url.pathname}`.replace(/\/manifest\.json$/i, '').replace(/\/+$/, '');
}

const has = (list: unknown, wanted: string[]) => !Array.isArray(list) || list.some(v => wanted.includes(String(v)));

/** Why this add-on cannot be used here, for the viewer; null when it can. */
export function addonProblem(manifest: Manifest | null): string | null {
  if (!manifest || typeof manifest.name !== 'string' || !manifest.name.trim() || !Array.isArray(manifest.resources)) return 'There is no Stremio add-on at this address.';
  if (manifest.behaviorHints?.configurationRequired === true) return 'Set this add-on up on its own page first, then paste the address it gives you.';
  const stream = (manifest.resources as Array<string | Resource>).find(r => (typeof r === 'string' ? r : r?.name) === 'stream');
  if (!stream) return 'This add-on has no videos to play.';
  const own: Resource = typeof stream === 'string' ? {} : stream;
  if (!has(own.types ?? manifest.types, ['movie', 'series'])) return 'This add-on has no films or series.';
  // Titles are asked for by their IMDb id.
  if (!has(own.idPrefixes ?? manifest.idPrefixes, ['t', 'tt'])) return 'This add-on only works with its own catalog, which CineStream does not show.';
  return null;
}

export async function addAddon(input: string): Promise<{ ok: boolean; message: string }> {
  const address = addonAddress(input);
  if (!address) return { ok: false, message: 'Enter the add-on\'s full address. It must start with https://' };
  const added = userAddons();
  if (added.some(a => a.address === address)) return { ok: false, message: 'You already added this one.' };
  if (added.length >= MAX_ADDONS) return { ok: false, message: `You can have ${MAX_ADDONS} add-ons. Remove one first.` };
  let body: string;
  try {
    body = await http.text(`${address}/manifest.json`, { headers: { Accept: 'application/json' }, timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES });
  } catch { return { ok: false, message: 'The add-on did not answer. Check the address and your connection.' }; }
  let manifest: Manifest | null = null;
  try { manifest = JSON.parse(body) as Manifest | null; } catch { /* a web page: not an add-on */ }
  const problem = addonProblem(manifest);
  if (problem) return { ok: false, message: problem };
  const name = String(manifest!.name).replace(/\s+/g, ' ').trim().slice(0, 40);
  return addUserAddon(name, address) ? { ok: true, message: `${name} is added.` } : { ok: false, message: 'This device has no room to save it.' };
}
