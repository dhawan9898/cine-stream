import { test } from 'node:test';
import assert from 'node:assert/strict';
import films from './publicDomainFilms.json' with { type: 'json' };
import { archiveFileUrl, PublicDomainSource } from './publicDomain.ts';

test('a listed film gives its Internet Archive file, anything else nothing', async () => {
  const source = new PublicDomainSource();
  const [id, film] = Object.entries(films)[0];
  const [item, file, height] = film as [string, string, number];
  const stream = await source.extract({ id: Number(id), type: 'movie' });
  assert.equal(stream?.url, archiveFileUrl(item, file));
  assert.equal(stream?.height, height);
  assert.equal(await source.extract({ id: Number(id), type: 'tv', season: 1, episode: 1 }), null);
  assert.equal(await source.extract({ id: 999999999, type: 'movie' }), null);
});

test('file names with spaces and folders make a valid address', () => {
  assert.equal(archiveFileUrl('item', 'disc 1/The Film #1.mp4'), 'https://archive.org/download/item/disc%201/The%20Film%20%231.mp4');
});

test('every entry on the list is complete', () => {
  for (const [id, film] of Object.entries(films)) {
    assert.match(id, /^\d+$/);
    assert.ok(typeof film[0] === 'string' && /\.mp4$/i.test(String(film[1])) && Number(film[2]) >= 240, `film ${id}`);
  }
});
