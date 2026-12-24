import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); }, key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; }
};
const { removeUserAddon, setAddonEnabled, userAddons } = await import('./userAddons.ts');
const { addAddon, addonAddress, addonProblem } = await import('./addonManifest.ts');
const { ExtractorRegistry } = await import('../engine/registry.ts');
const { parseProviderConfig, setProviderConfig, DEFAULT_PROVIDER_CONFIG } = await import('../core/providerConfig.ts');
const { exportBackup } = await import('../../services/historyService.ts');

const good = { id: 'org.test', name: ' Test  Films ', types: ['movie'], resources: ['catalog', { name: 'stream', types: ['movie'], idPrefixes: ['tt'] }], idPrefixes: ['own:'] };
let answer: () => Response;
beforeEach(() => {
  userAddons().forEach(a => removeUserAddon(a.id));
  answer = () => new Response(JSON.stringify(good));
  globalThis.fetch = (async () => answer()) as unknown as typeof fetch;
});

test('takes the address with or without manifest.json, https only', () => {
  assert.equal(addonAddress(' https://a.test/key123/manifest.json '), 'https://a.test/key123');
  assert.equal(addonAddress('stremio://a.test/manifest.json'), 'https://a.test');
  assert.equal(addonAddress('https://a.test/'), 'https://a.test');
  for (const bad of ['', 'a.test', 'http://a.test/manifest.json', 'https://me:pw@a.test', 'javascript:alert(1)']) assert.equal(addonAddress(bad), null, bad);
});

test('says why an add-on cannot be used', () => {
  assert.equal(addonProblem(good), null);
  assert.match(addonProblem(null)!, /no Stremio add-on/);
  assert.match(addonProblem({ ...good, resources: ['catalog', 'subtitles'] })!, /no videos/);
  assert.match(addonProblem({ ...good, resources: ['stream'] })!, /own catalog/);
  assert.match(addonProblem({ ...good, resources: ['stream'], types: ['tv'] })!, /no films or series/);
  assert.match(addonProblem({ ...good, behaviorHints: { configurationRequired: true } })!, /own page first/);
});

test('an added add-on is used, and stops when switched off or removed', async () => {
  const registry = new ExtractorRegistry();
  const builtIn = registry.getAllExtractors().length;
  assert.deepEqual(userAddons(), [], 'none come with the app');
  assert.deepEqual(await addAddon('https://a.test/key123/manifest.json'), { ok: true, message: 'Test Films is added.' });
  const [addon] = userAddons();
  assert.ok(registry.isInUse(addon.id));
  assert.equal(registry.getAllExtractors().length, builtIn + 1);
  assert.ok(!addon.id.includes('key123'));
  assert.equal((await addAddon('https://a.test/key123')).ok, false, 'not twice');
  // A new config leaves it alone.
  setProviderConfig({ ...DEFAULT_PROVIDER_CONFIG, version: 9 });
  assert.ok(registry.isInUse(addon.id));
  setAddonEnabled(addon.id, false);
  assert.ok(!registry.isInUse(addon.id));
  setAddonEnabled(addon.id, true);
  assert.ok(new ExtractorRegistry().isInUse(addon.id), 'kept for the next start');
  removeUserAddon(addon.id);
  assert.equal(registry.getAllExtractors().length, builtIn);
});

test('nothing is added when the address does not answer or is a web page', async () => {
  answer = () => new Response('<html></html>');
  assert.match((await addAddon('https://b.test')).message, /no Stremio add-on/);
  answer = () => new Response('gone', { status: 404 });
  assert.match((await addAddon('https://c.test')).message, /did not answer/);
  assert.deepEqual(userAddons(), []);
});

test('the remote config cannot add one, and the address stays out of backups', async () => {
  const config = parseProviderConfig({ version: 1, stremioAddons: [{ id: 'pushed', name: 'Pushed', manifestUrl: 'https://p.test/manifest.json' }] });
  assert.ok(config && !('stremioAddons' in config));
  await addAddon('https://a.test/key123');
  assert.ok(!JSON.stringify(exportBackup()).includes('key123'));
});
