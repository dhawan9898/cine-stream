// updateService.ts - Finds newer versions on GitHub releases and installs them
import { Capacitor } from '@capacitor/core';
import { DownloadsPlugin } from '../plugins/downloadsPlugin.ts';
import { userFacingNotes } from './releaseNotes.ts';
import { onInstallHoldChange, updateInstallerOpened } from 'streamkit/core/appUpdate.ts';

/** The release's changes as "• " lines for the update card in Settings. */
function notesForUpdateCard(body: string | undefined): string {
  const { items, more } = userFacingNotes(body);
  return [...items.map(i => `• ${i}`), ...(more ? [`…and ${more} more`] : [])].join('\n');
}

export interface UpdateInfo {
  version: string;
  tagName: string;
  releaseName: string;
  releaseNotes: string;
  apkUrl: string;
  size?: number;
  publishedAt: string;
  htmlUrl: string;
  /** A beta build (GitHub pre-release). */
  prerelease?: boolean;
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

// ---- update channel ------------------------------------------------------------------------
//
// Every push to main is published as a pre-release (beta). A stable release is a beta that was promoted
// by hand (.github/workflows/promote-release.yml). Stable is the default: GitHub's "latest release"
// never points at a pre-release, so stable devices only ever see promoted builds.

export type UpdateChannel = 'stable' | 'beta';
const CHANNEL_KEY = 'cinestream_update_channel';

export function getUpdateChannel(): UpdateChannel {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(CHANNEL_KEY) === 'beta' ? 'beta' : 'stable';
  } catch {
    return 'stable';
  }
}

export function setUpdateChannel(channel: UpdateChannel): void {
  try {
    if (channel === 'beta') localStorage.setItem(CHANNEL_KEY, 'beta');
    else localStorage.removeItem(CHANNEL_KEY);
  } catch { /* storage unavailable: stays on stable */ }
}

type GitHubAsset = { name?: string; browser_download_url?: string; size?: number };
type GitHubRelease = {
  tag_name?: unknown; name?: string; body?: string; draft?: boolean; prerelease?: boolean;
  assets?: unknown; published_at?: string; html_url?: string;
};

const apkOf = (release: GitHubRelease): GitHubAsset | undefined => {
  const assets: GitHubAsset[] = Array.isArray(release.assets) ? release.assets : [];
  return assets.find(a => typeof a?.name === 'string' && a.name.toLowerCase().endsWith('.apk') && typeof a.browser_download_url === 'string');
};
const versionOf = (release: GitHubRelease) => (typeof release.tag_name === 'string' ? release.tag_name : '').replace(/^v/i, '');

/** The release to offer, or null when none is newer than `currentVersion` or it carries no APK. */
export function pickUpdate(releases: GitHubRelease[], currentVersion: string, repo: string): UpdateInfo | null {
  let best: GitHubRelease | null = null;
  for (const r of releases) {
    if (!r || r.draft || !versionOf(r) || !apkOf(r)) continue;
    if (!best || compareSemver(versionOf(r), versionOf(best)) > 0) best = r;
  }
  if (!best || compareSemver(versionOf(best), currentVersion) <= 0) return null;
  const apk = apkOf(best)!;
  const tagName = best.tag_name as string;
  return {
    version: versionOf(best),
    tagName,
    releaseName: best.name || tagName,
    releaseNotes: notesForUpdateCard(best.body),
    apkUrl: apk.browser_download_url!,
    size: apk.size,
    publishedAt: best.published_at || '',
    htmlUrl: best.html_url || `https://github.com/${repo}/releases`,
    prerelease: !!best.prerelease
  };
}

/**
 * Asks GitHub for a newer release with an APK. Stable: the latest release (never a pre-release). Beta:
 * the newest of the recent releases, pre-releases included.
 */
export async function checkForUpdate(
  repo = 'dhawan9898/cine-stream',
  currentVersion = (typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : '1.0.0'),
  channel: UpdateChannel = getUpdateChannel(),
  fetchImpl: typeof fetch = (...args) => fetch(...args)
): Promise<UpdateInfo | null> {
  const url = channel === 'beta'
    ? `https://api.github.com/repos/${repo}/releases?per_page=10`
    : `https://api.github.com/repos/${repo}/releases/latest`;
  const res = await fetchImpl(url, {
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
  const releases: GitHubRelease[] = Array.isArray(data) ? data : data && typeof data === 'object' ? [data] : [];
  return pickUpdate(releases, currentVersion, repo);
}

/**
 * Downloads the new version inside the app and opens Android's installer, which asks to confirm. The
 * native side refuses a file that is not a newer version of this app from the same developer.
 */
export async function installUpdate(apkUrl: string, onProgress: (percent: number) => void, expectedSize?: number): Promise<{ opened: boolean }> {
  if (!Capacitor.isNativePlatform()) {
    await openUpdate(apkUrl);
    return { opened: true };
  }
  const progress = await DownloadsPlugin.addListener('updateProgress', e => onProgress(e.percent));
  watchInstaller ??= DownloadsPlugin.addListener('updateInstallerOpened', updateInstallerOpened);
  try {
    return await DownloadsPlugin.installUpdate({ url: apkUrl, expectedSize });
  } finally {
    void progress.remove();
  }
}
let watchInstaller: Promise<unknown> | undefined;

// While a video plays (see holdUpdateInstall) a downloaded update does not open the installer.
if (Capacitor.isNativePlatform()) {
  onInstallHoldChange(hold => { DownloadsPlugin.setInstallHold({ hold }).catch(() => undefined); });
}

/** Opens the new version's APK in the phone's browser: the way out when the in-app update fails. */
export async function openUpdate(apkUrl: string): Promise<void> {
  if (Capacitor.isNativePlatform()) await DownloadsPlugin.openUpdate({ url: apkUrl });
  else window.open(apkUrl, '_blank');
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
