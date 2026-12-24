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

test('validateSaved promotes only confirmed true alts and does not leak headers/tracks from the dead server', async () => {
  const realFetch = globalThis.fetch;
  const key = 'v16|movie|910|0|0|sub|';
  const deadMain = {
    url: 'https://dead.val.test/a.m3u8',
    format: 'hls' as const,
    serverId: 'vidlink',
    headers: { Referer: 'https://dead-referer.test' },
    audios: [{ label: 'Dead Audio', language: 'en', url: 'https://dead.val.test/aud.m3u8' }],
    qualities: [{ quality: '1080p', url: 'https://dead.val.test/1080.m3u8' }],
    availableServers: [{ serverId: 'vidlink', serverName: 'VidLink' }],
    subtitles: [{ url: 'https://subs.test/ext.srt', lang: 'eng', label: 'English', mimeType: 'application/x-subrip' }]
  };
  const unjudgedAlt = { url: 'https://slow500.val.test/b.m3u8', format: 'hls' as const, serverId: 'vidrock' };
  const confirmedAlt = { url: 'https://ok.val.test/c.m3u8', format: 'hls' as const, serverId: 'rivestream' };
  putStream(key, deadMain, [], { id: 910, type: 'movie' }, [deadMain, unjudgedAlt, confirmedAlt]);
  (getStreamRecord(key) as { checkedAt: number }).checkedAt = 0;
  for (const l of getStreamRecord(key)!.links!) l.checkedAt = 0;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input);
    if (u.includes('dead.val.test')) return new Response('', { status: 404 });
    if (u.includes('slow500.val.test')) return new Response('', { status: 500 });
    return new Response('', { status: 200 });
  }) as typeof fetch;
  try {
    const res = await resolveStream({ id: 910, type: 'movie', title: 'Val' });
    assert.equal(res.serverId, 'rivestream', 'confirmed true alt wins over unjudged undefined alt');
    assert.equal(res.headers, undefined, 'headers from dead server must not leak');
    assert.equal(res.audios, undefined, 'audios from dead server must not leak');
    assert.equal(res.qualities, undefined, 'qualities from dead server must not leak');
    assert.equal(res.subtitles?.length, 1, 'external subtitles are preserved');
    assert.equal(getStreamRecord(key)!.value.serverId, 'rivestream');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('validateSaved does not promote an unjudged alt when no alt confirms alive', async () => {
  const realFetch = globalThis.fetch;
  const key = 'v16|movie|911|0|0|sub|';
  const deadMain = { url: 'https://dead2.val.test/a.m3u8', format: 'hls' as const, serverId: 'vidlink' };
  const unjudgedAlt = { url: 'https://err500.val.test/b.m3u8', format: 'hls' as const, serverId: 'vidrock' };
  putStream(key, deadMain, [], { id: 911, type: 'movie' }, [deadMain, unjudgedAlt]);
  (getStreamRecord(key) as { checkedAt: number }).checkedAt = 0;
  for (const l of getStreamRecord(key)!.links!) l.checkedAt = 0;

  globalThis.fetch = (async (input: string | URL | Request) => {
    const u = String(input);
    return new Response('', { status: u.includes('dead2.val.test') ? 404 : 500 });
  }) as typeof fetch;
  try {
    const res = await resolveStream({ id: 911, type: 'movie', title: 'Unjudged' });
    assert.equal(res.serverId, 'vidrock');
    assert.equal(getStreamRecord(key)!.value.serverId, 'vidlink', 'unjudged alt must not be promoted');
    assert.equal(getStreamRecord(key)!.status, 'dead');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('validateSaved returns cleanly when record is evicted during checkLink', async () => {
  const realFetch = globalThis.fetch;
  const { dropRecordsWithout } = await import('./streamStore.ts');
  const key = 'v16|movie|912|0|0|sub|';
  const main = { url: 'https://evict.val.test/a.m3u8', format: 'hls' as const, serverId: 'vidlink' };
  const alt = { url: 'https://evict2.val.test/b.m3u8', format: 'hls' as const, serverId: 'vidrock' };
  putStream(key, main, [], { id: 912, type: 'movie' }, [main, alt]);
  (getStreamRecord(key) as { checkedAt: number }).checkedAt = 0;
  asked.length = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    // Evict record during the await of checkLink.
    dropRecordsWithout('v16|movie|999999|');
    const url = String(input);
    if (url.includes('evict')) return new Response('', { status: 404 });
    return new Response('#EXTM3U\n#EXTINF:60,\nseg.ts\n', { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
  }) as typeof fetch;
  try {
    const res = await resolveStream({ id: 912, type: 'movie', title: 'Evicted' });
    assert.ok(res.url);
    assert.ok(asked.length > 0, 'falls back to fresh lookup instead of throwing on null record');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('discoverMoreServers honors abort, prefs, dead exclusion, and swallows listener errors', async () => {
  const { discoverMoreServers, onServersChanged } = await import('./resolver.ts');
  const key = 'v16|movie|920|0|0|sub|';
  const vidlink = { url: 'https://cdn.test/vidlink/920/index.m3u8', format: 'hls' as const, serverId: 'vidlink' };
  const vidrock = { url: 'https://cdn.test/vidrock/920/index.m3u8', format: 'hls' as const, serverId: 'vidrock' };
  putStream(key, vidlink, [], { id: 920, type: 'movie' }, [vidlink, vidrock]);
  forgetStream({ id: 920, type: 'movie' }, 'vidrock');

  const aborted = new AbortController();
  aborted.abort();
  asked.length = 0;
  await discoverMoreServers({ id: 920, type: 'movie', title: 'Disc' }, aborted.signal);
  assert.deepEqual(asked, [], 'already-aborted signal returns immediately');

  saveUserPreferences({ dataSaver: true, preloadStreams: true });
  await discoverMoreServers({ id: 920, type: 'movie', title: 'Disc' });
  assert.deepEqual(asked, [], 'dataSaver blocks discoverMoreServers');

  saveUserPreferences({ dataSaver: false, preloadStreams: false });
  await discoverMoreServers({ id: 920, type: 'movie', title: 'Disc' });
  assert.deepEqual(asked, [], 'preloadStreams false blocks discoverMoreServers');

  saveUserPreferences({ dataSaver: false, preloadStreams: true });
  let listenerCalled = false;
  const off1 = onServersChanged({ id: 920, type: 'movie' }, () => { throw new Error('boom'); });
  const off2 = onServersChanged({ id: 920, type: 'movie' }, () => { listenerCalled = true; });
  const savedWarn = console.warn;
  console.warn = () => {};
  try {
    await discoverMoreServers({ id: 920, type: 'movie', title: 'Disc' });
    assert.ok(!asked.includes('vidrock'), 'dead server must stay excluded');
    assert.equal(listenerCalled, true, 'subsequent listener still runs when earlier listener throws');
    const rec = getStreamRecord(key)!;
    assert.equal(rec.links?.find(l => l.stream.serverId === 'vidrock')?.status, 'dead', 'dead server is not resurrected');
  } finally {
    console.warn = savedWarn;
    off1();
    off2();
  }
});

test('upgrade path does not start lookUpProviders if signal aborts while waiting for prior prefetch', async () => {
  const { extractorRegistry } = await import('../engine/registry.ts');
  const origResolveAll = extractorRegistry.resolveAllStreams.bind(extractorRegistry);
  let resolveAllCalls = 0;
  let rejectPrior!: (err: Error) => void;
  extractorRegistry.resolveAllStreams = (async (p: { id: number }) => {
    if (p.id === 930) {
      resolveAllCalls++;
      if (resolveAllCalls === 1) {
        return new Promise((_res, rej) => { rejectPrior = rej; });
      }
      return [{ url: 'https://cdn.test/vidlink/930/index.m3u8', format: 'hls' as const, serverId: 'vidlink', serverName: 'VidLink' }];
    }
    return origResolveAll(p);
  }) as typeof extractorRegistry.resolveAllStreams;
  try {
    const bg = resolveStream({ id: 930, type: 'movie', title: 'Up', prefetch: true }).catch(() => undefined);
    await new Promise(r => setTimeout(r, 10));
    const ac = new AbortController();
    const fg = resolveStream({ id: 930, type: 'movie', title: 'Up' }, { signal: ac.signal });
    ac.abort();
    await assert.rejects(fg, { name: 'AbortError' });
    await new Promise(r => setTimeout(r, 320));
    rejectPrior(new Error('prefetch failed'));
    await bg;
    await new Promise(r => setTimeout(r, 20));
    assert.equal(resolveAllCalls, 1, 'aborted upgrade must not invoke lookUpProviders after prior settles');
  } finally {
    extractorRegistry.resolveAllStreams = origResolveAll;
  }
});

test('Jellyfin: a failed original leaves its transcode, and a new lookup does not bring it back', async () => {
  const { JellyfinSource } = await import('../sources/jellyfin.ts');
  const direct = 'https://jf.test/Videos/m/stream.mkv?static=true';
  let session = 0;
  (JellyfinSource.prototype as { extractAll: unknown }).extractAll = async () => [
    { url: direct, format: 'mp4' as const, serverId: 'jellyfin' },
    { url: `https://jf.test/Videos/m/master.m3u8?a=1&PlaySessionId=${++session}&api_key=k`, format: 'hls' as const, serverId: 'jellyfin' }
  ];
  saveUserPreferences({ jellyfinUrl: 'https://jf.test', jellyfinApiKey: 'k' });
  const params = { id: 950, type: 'movie' as const, title: 'Mine', preferredServerId: 'jellyfin' };
  assert.equal((await resolveStream(params, { fresh: true })).url, direct);

  assert.equal(forgetStream(params, 'jellyfin', direct), true);
  assert.match((await resolveStream(params)).url, /master\.m3u8/);
  const again = await resolveStream(params, { fresh: true });
  assert.match(again.url, /master\.m3u8/);
  // The transcode fails too: nothing of this server is left to try.
  assert.equal(forgetStream(params, 'jellyfin', again.url), false);
});

test('changing the Jellyfin server drops the links saved for the old one', async () => {
  const key = 'v16|movie|951|0|0|sub|';
  const own = { url: 'https://jf.test/Videos/n/stream.mp4', format: 'mp4' as const, serverId: 'jellyfin' };
  const other = { url: 'https://cdn.test/vidlink/951.m3u8', format: 'hls' as const, serverId: 'vidlink' };
  putStream(key, other, [], { id: 951, type: 'movie' }, [other, own]);
  putStream('v16|movie|952|0|0|sub|', own, [], { id: 952, type: 'movie' }, [own]);
  saveUserPreferences({ jellyfinUrl: 'https://new.test', jellyfinApiKey: 'k' });
  await new Promise(r => setTimeout(r, 0));
  assert.deepEqual(getStreamRecord(key)!.links!.map(l => l.stream.serverId), ['vidlink']);
  assert.equal(getStreamRecord('v16|movie|952|0|0|sub|'), undefined);
});
