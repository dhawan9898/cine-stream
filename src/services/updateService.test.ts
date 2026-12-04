import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkForUpdate, compareSemver, pickUpdate } from './updateService.ts';

test('compareSemver handles basic version numbers', () => {
  assert.equal(compareSemver('2.0.2', '2.0.1'), 1);
  assert.equal(compareSemver('2.0.1', '2.0.2'), -1);
  assert.equal(compareSemver('2.0.1', '2.0.1'), 0);
});

test('compareSemver handles v prefix', () => {
  assert.equal(compareSemver('v2.1.0', '2.0.9'), 1);
  assert.equal(compareSemver('v10.15', '10.1.0'), 1);
  assert.equal(compareSemver('v10.1', '10.10.0'), -1);
});

test('compareSemver handles different length version parts', () => {
  assert.equal(compareSemver('2.0.1.1', '2.0.1'), 1);
  assert.equal(compareSemver('2.1', '2.1.0'), 0);
  assert.equal(compareSemver('3', '2.9.9'), 1);
});

// ---- update channel -----------------------------------------------------------------------------


const rel = (tag: string, extra: Record<string, unknown> = {}) => ({
  tag_name: tag, name: `CineStream ${tag}`, body: 'notes', html_url: `https://github.com/x/y/releases/${tag}`,
  assets: [{ name: `CineStream-${tag}.apk`, browser_download_url: `https://example.test/${tag}.apk`, size: 10 }],
  ...extra
});

test('pickUpdate offers the newest release with an APK, pre-releases included', () => {
  const info = pickUpdate([rel('v3.0.50', { prerelease: true }), rel('v3.0.48'), rel('v3.0.49', { prerelease: true })], '3.0.47', 'x/y');
  assert.equal(info?.version, '3.0.50');
  assert.equal(info?.prerelease, true);
  assert.equal(info?.apkUrl, 'https://example.test/v3.0.50.apk');
});

test('pickUpdate skips drafts and releases without an APK', () => {
  const info = pickUpdate([rel('v3.0.52', { draft: true }), rel('v3.0.51', { assets: [] }), rel('v3.0.49')], '3.0.47', 'x/y');
  assert.equal(info?.version, '3.0.49');
});

test('pickUpdate returns null when nothing is newer than the installed version', () => {
  assert.equal(pickUpdate([rel('v3.0.47'), rel('v3.0.40')], '3.0.47', 'x/y'), null);
  assert.equal(pickUpdate([], '3.0.47', 'x/y'), null);
});

const stubFetch = (body: unknown, seen: string[]) => (async (url: string) => {
  seen.push(String(url));
  return new Response(JSON.stringify(body), { status: 200 });
}) as unknown as typeof fetch;

test('stable channel asks only for the latest (non-pre-release) release', async () => {
  const seen: string[] = [];
  const info = await checkForUpdate('x/y', '3.0.47', 'stable', stubFetch(rel('v3.0.48'), seen));
  assert.match(seen[0], /\/releases\/latest$/);
  assert.equal(info?.version, '3.0.48');
  assert.equal(info?.prerelease, false);
});

test('beta channel looks through recent releases, pre-releases included', async () => {
  const seen: string[] = [];
  const info = await checkForUpdate('x/y', '3.0.47', 'beta', stubFetch([rel('v3.0.49', { prerelease: true }), rel('v3.0.48')], seen));
  assert.match(seen[0], /\/releases\?per_page=10$/);
  assert.equal(info?.version, '3.0.49');
  assert.equal(info?.prerelease, true);
});

test('a failed update check throws with the HTTP status', async () => {
  const failing = (async () => new Response('', { status: 403 })) as unknown as typeof fetch;
  await assert.rejects(checkForUpdate('x/y', '3.0.47', 'stable', failing), /HTTP 403/);
});

test('the update card gets the changes as plain bullet lines, not the raw release body', () => {
  const info = pickUpdate([rel('v3.0.50', { body: "## CineStream v3.0.50\n\n### What's changed\n#### Faster start\n\nDetails.\n\n### Install\nDownload it." })], '3.0.47', 'x/y');
  assert.equal(info?.releaseNotes, '• Faster start');
});
