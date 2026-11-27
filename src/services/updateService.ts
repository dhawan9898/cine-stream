// updateService.ts - In-app APK updates from GitHub releases
import { Capacitor } from '@capacitor/core';
import { DownloadsPlugin } from '../plugins/downloadsPlugin.ts';

export interface UpdateInfo {
  version: string;
  tagName: string;
  releaseName: string;
  releaseNotes: string;
  apkUrl: string;
  size?: number;
  publishedAt: string;
  htmlUrl: string;
}

/**
 * Normalizes version strings ("v2.0.17" -> [2, 0, 17]) and compares them.
 * Returns > 0 if candidate is newer than current, < 0 if older, 0 if equal.
 */
export function compareSemver(candidate: string, current: string): number {
  const parse = (v: string) =>
    v.replace(/^v/i, '')
      .split(/[-+.]/)
      .map(part => {
        const num = parseInt(part, 10);
        return isNaN(num) ? 0 : num;
      });

  const p1 = parse(candidate);
  const p2 = parse(current);
  const len = Math.max(p1.length, p2.length);

  for (let i = 0; i < len; i++) {
    const a = p1[i] ?? 0;
    const b = p2[i] ?? 0;
    if (a > b) return 1;
    if (a < b) return -1;
  }
  return 0;
}

// A stalled connection must not leave the update check (or "What's new") waiting forever.
const REQUEST_TIMEOUT_MS = 15_000;
const timeoutSignal = (): AbortSignal | undefined =>
  typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(REQUEST_TIMEOUT_MS) : undefined;

/**
 * Queries GitHub releases API for the latest release asset and returns UpdateInfo
 * if a newer release is published with an APK asset.
 */
export async function checkForUpdate(
  repo = 'dhawan9898/cine-stream',
  currentVersion = (typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.0.0')
): Promise<UpdateInfo | null> {
  const url = `https://api.github.com/repos/${repo}/releases/latest`;
  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'CineStream-App'
    },
    signal: timeoutSignal()
  });

  if (!res.ok) {
    throw new Error(`GitHub update check failed with HTTP ${res.status}`);
  }

  const data = await res.json();
  const tagName = typeof data?.tag_name === 'string' ? data.tag_name : '';
  const version = tagName.replace(/^v/i, '');

  if (compareSemver(version, currentVersion) <= 0) {
    return null; // Already up to date
  }

  // Find APK asset
  const assets: Array<{ name?: string; browser_download_url?: string; size?: number }> = Array.isArray(data.assets) ? data.assets : [];
  const apkAsset = assets.find(a => typeof a?.name === 'string' && a.name.toLowerCase().endsWith('.apk') && typeof a.browser_download_url === 'string');

  if (!apkAsset) {
    return null; // Release exists but no APK asset
  }

  return {
    version,
    tagName,
    releaseName: data.name || tagName,
    releaseNotes: data.body || '',
    apkUrl: apkAsset.browser_download_url!,
    size: apkAsset.size,
    publishedAt: data.published_at || '',
    htmlUrl: data.html_url || `https://github.com/${repo}/releases`
  };
}

/**
 * Downloads and triggers Android package installation on native devices,
 * or opens the direct download URL in the browser.
 */
export async function installUpdate(
  apkUrl: string,
  onProgress?: (percent: number) => void,
  expectedSize?: number
): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    let handle: { remove: () => void } | null = null;
    if (onProgress) {
      handle = await DownloadsPlugin.addListener('apkUpdateProgress', e => {
        onProgress(e.percent);
      });
    }

    try {
      await DownloadsPlugin.downloadAndInstallApk({ url: apkUrl, expectedSize });
    } finally {
      handle?.remove();
    }
  } else {
    // Web / browser environment: trigger direct browser download
    window.open(apkUrl, '_blank');
  }
}

/**
 * The notes of the release that is installed (for "What's new" after an update), or null when they
 * cannot be fetched or the release has none.
 */
export async function fetchReleaseNotes(version: string, repo = 'dhawan9898/cine-stream'): Promise<string | null> {
  try {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/tags/v${version.replace(/^v/i, '')}`, {
      headers: { Accept: 'application/vnd.github.v3+json' },
      signal: timeoutSignal()
    });
    if (!res.ok) return null;
    const body = ((await res.json()) as { body?: unknown }).body;
    return typeof body === 'string' && body.trim() ? body.trim().slice(0, 4000) : null;
  } catch {
    return null;
  }
}
