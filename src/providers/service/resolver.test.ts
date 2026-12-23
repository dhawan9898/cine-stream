// The resolver serves picked servers, failovers and repeat visits from one saved record per title.
import test from 'node:test';
import assert from 'node:assert/strict';

const mem = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); }
};

const { VidLinkExtractor } = await import('../sources/vidlink.ts');
const { VidRockExtractor } = await import('../sources/vidrock.ts');
const { RivestreamExtractor } = await import('../sources/rivestream.ts');
const { MovyExtractor } = await import('../sources/movy.ts');
const { MovierulzExtractor } = await import('../sources/movierulz.ts');
const { FlixeoExtractor } = await import('../sources/flixeo.ts');
const { resolveStream, forgetStream, prefetchStream } = await import('./resolver.ts');
const { DEFAULT_PROVIDER_CONFIG, setProviderConfig } = await import('../core/providerConfig.ts');
const { saveUserPreferences } = await import('../../services/historyService.ts');
const { rememberServerPick, serverPickFor } = await import('./serverPicks.ts');
const { allStreamRecords, dropRecordsWithout, getStreamRecord, putStream, streamStoreReady } = await import('./streamStore.ts');

const ALL = [VidLinkExtractor, VidRockExtractor, RivestreamExtractor, MovyExtractor, MovierulzExtractor, FlixeoExtractor];
const asked: string[] = [];
const WORKS = ['vidlink', 'vidrock', 'rivestream'];
// Titles whose providers wait until the test releases them.
const gates = new Map<number, Promise<void>>();
ALL.forEach(C => {
  (C.prototype as { extract: unknown }).extract = async function (this: { id: string; name: string }, p: { id: number }) {
    asked.push(this.id);
    await gates.get(p.id);
    return WORKS.includes(this.id) ? { url: `https://cdn.test/${this.id}/${p.id}/index.m3u8`, format: 'hls' as const, serverId: this.id, serverName: this.name } : null;
  };
});
await streamStoreReady;
const recordsOf = (id: number) => allStreamRecords().filter(r => (r.params as { id?: number } | undefined)?.id === id);

test('one lookup saves one record per title holding every server\'s link', async () => {
  const first = await resolveStream({ id: 901, type: 'movie', title: 'Film' }, { fresh: true });
  assert.ok(WORKS.includes(first.serverId!));
  const records = recordsOf(901);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].links?.map(l => l.stream.serverId).sort(), [...WORKS].sort());
  assert.ok((first.alternates ?? []).length >= 2, 'the other servers are the player\'s alternates');
});

test('picking a server, or the same title asked with other wording, is served from the record', async () => {
  asked.length = 0;
  for (const id of WORKS) assert.equal((await resolveStream({ id: 901, type: 'movie', title: 'Film', preferredServerId: id })).serverId, id);
  assert.ok((await resolveStream({ id: 901, type: 'movie', title: 'Film (1999)' })).url);
  assert.deepEqual(asked, [], 'no provider was asked again');
});

test('a failed server\'s link is forgotten alone: the other servers stay saved', async () => {
  const main = await resolveStream({ id: 901, type: 'movie', title: 'Film' });
  const other = WORKS.find(id => id !== main.serverId)!;
  forgetStream({ id: 901, type: 'movie' }, other);
  const links = getStreamRecord(recordsOf(901)[0].key)!.links!;
  assert.equal(links.find(l => l.stream.serverId === other)?.status, 'dead');
  assert.equal(links.filter(l => l.status === 'dead').length, 1);
  asked.length = 0;
  assert.equal((await resolveStream({ id: 901, type: 'movie' })).serverId, main.serverId, 'still served from the record');
  assert.deepEqual(asked, []);
  // The dead server picked explicitly: a new lookup, not the dead link.
  const again = await resolveStream({ id: 901, type: 'movie', preferredServerId: other });
  assert.equal(again.serverId, other);
  assert.ok(asked.length > 0);
});

test('records of an older format are dropped', () => {
  putStream('v1|movie|5|0|0|sub||Old|', { url: 'https://old.test/a.m3u8' });
  assert.ok(dropRecordsWithout('v16|') >= 1);
  assert.equal(getStreamRecord('v1|movie|5|0|0|sub||Old|'), undefined);
  assert.ok(recordsOf(901).length === 1, 'current ones kept');
});

test('a lookup still running when its link is reported dead does not save the link back', async () => {
  let release!: () => void;
  gates.set(902, new Promise<void>(r => { release = r; }));
  const running = resolveStream({ id: 902, type: 'movie', title: 'Late' }, { fresh: true });
  await new Promise(r => setTimeout(r, 20));
  forgetStream({ id: 902, type: 'movie', title: 'Late' });
  release();
  const res = await running;
  assert.ok(res.url, 'its caller still gets the stream');
  assert.equal(recordsOf(902).length, 0, 'but the overtaken result is not saved');
  gates.delete(902);
});

test('a provider that is removed or switched off stops playing for titles saved earlier', async () => {
  const link = (serverId: string) => ({ url: `https://cdn.test/${serverId}/saved.m3u8`, format: 'hls' as const, serverId });
  putStream('v16|movie|9001|0|0|sub|', link('moanatv'), [], undefined, [link('moanatv'), link('vidrock')]);
  putStream('v16|movie|9002|0|0|sub|', link('vidrock'), [link('moanatv')], undefined, [link('vidrock'), link('moanatv'), link('vidlink')]);
  rememberServerPick({ type: 'tv', id: 9001 }, 'moanatv');
  rememberServerPick({ type: 'tv', id: 9002 }, 'vidrock');
  try {
    setProviderConfig({ version: 9, providers: { vidlink: { enabled: false } }, apiProviders: [] });
    await streamStoreReady;
    assert.equal(getStreamRecord('v16|movie|9001|0|0|sub|'), undefined, 'it would have played the removed provider');
    const kept = getStreamRecord('v16|movie|9002|0|0|sub|')!;
    assert.deepEqual(kept.links?.map(l => l.stream.serverId), ['vidrock']);
    assert.deepEqual(kept.embeds, []);
    assert.equal(serverPickFor({ type: 'tv', id: 9001 }), undefined);
    assert.equal(serverPickFor({ type: 'tv', id: 9002 }), 'vidrock');
  } finally {
    setProviderConfig(DEFAULT_PROVIDER_CONFIG);
  }
});

test('nothing is prepared in the background with Data Saver on or Faster Start off', async () => {
  asked.length = 0;
  // Priority 0 skips the queue, so an allowed one starts at once.
  const prepare = async (id: number) => { prefetchStream({ id, type: 'movie', title: 'Film' }, { priority: 0 }); await new Promise(r => setTimeout(r, 20)); };
  saveUserPreferences({ dataSaver: true });
  await prepare(951);
  saveUserPreferences({ dataSaver: false, preloadStreams: false });
  await prepare(952);
  assert.deepEqual(asked, []);
  saveUserPreferences({ preloadStreams: true });
  await prepare(953);
  assert.ok(asked.length > 0);
});
