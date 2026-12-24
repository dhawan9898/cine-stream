// hubcloud.ts - HubCloud, the file host behind MoviesDrive (and VegaMovies, 4KHDHub and others):
// turns a HubCloud file page into a direct file link. Flow learned from vega-providers (ISC); our own code.
//   1. GET https://hubcloud.<tld>/drive/<id>   -> var url = 'https://<gen>/hubcloud.php?...'
//   2. GET that page                           -> server buttons: PixelServer (pixeldrain), 10Gbps, ...
//   3. pixeldrain.<tld>/u/<id>                 -> https://pixeldrain.<tld>/api/file/<id> (the file itself)
// Only the PixelServer button is used: it is a plain file API that serves ranges, which the player needs.

function decodeB64(value: string): string | null {
  try {
    return atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    return null;
  }
}

/** The generator page a HubCloud file page sends the browser to, or null. */
export function generatorUrl(html: string): string | null {
  const plain = html.match(/\b(?:var|let|const)\s+url\s*=\s*['"](https:\/\/[^'"]+)['"]/)?.[1]
    ?? html.match(/(?:window\.)?location(?:\.href)?\s*=\s*['"](https:\/\/[^'"]+)['"]/)?.[1];
  if (plain) return plain;
  const doubled = html.match(/atob\(\s*atob\(\s*['"]([A-Za-z0-9+/=_-]+)['"]\s*\)\s*\)/)?.[1];
  if (doubled) {
    const first = decodeB64(doubled);
    const url = first ? decodeB64(first) : null;
    if (url && /^https:\/\//.test(url)) return url;
  }
  const single = html.match(/(?:=|\bhref\s*=)\s*atob\(\s*['"]([A-Za-z0-9+/=_-]+)['"]\s*\)/)?.[1]
    ?? html.match(/atob\(\s*['"]([A-Za-z0-9+/=_-]+)['"]\s*\)/)?.[1];
  if (single) {
    const url = decodeB64(single);
    if (url && /^https:\/\//.test(url)) return url;
  }
  return null;
}

/** Pixeldrain file links among the generator page's buttons, as direct file URLs. */
export function pixeldrainFiles(html: string): string[] {
  const out: string[] = [];
  for (const m of html.matchAll(/href=["'](https:\/\/(pixeldrain\.[a-z]+(?:\.[a-z]+)*)\/(?:u|api\/file)\/([A-Za-z0-9]+))[^"']*["']/gi)) {
    const url = `https://${m[2].toLowerCase()}/api/file/${m[3]}`;
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

/** Is this a HubCloud file page (any of its rotating domains)? */
export function isHubCloudPage(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:'
      && /(^|\.)hubcloud\.[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(u.hostname)
      && /^\/(?:drive|video|f)\/(?:[A-Za-z0-9_-]+\/?|search-recover\.php)$/.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * The direct file of a HubCloud page, or null. `get` fetches a page with the given referer (the
 * source's own HTTP helper, so host limits and cancellation apply).
 */
export async function resolveHubCloud(page: string, get: (url: string, referer: string) => Promise<string>): Promise<string | null> {
  if (!isHubCloudPage(page)) return null;
  const generator = generatorUrl(await get(page, new URL(page).origin + '/'));
  if (!generator) return null;
  return pixeldrainFiles(await get(generator, new URL(page).origin + '/'))[0] ?? null;
}
