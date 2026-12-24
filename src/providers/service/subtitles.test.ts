import test from 'node:test';
import assert from 'node:assert/strict';

process.env.VITE_TMDB_API_KEY = 'test-tmdb-key';
const { fetchSubtitles } = await import('./subtitles.ts');

test('fetchSubtitles filters non-https URLs, dedupes, normalizes langs, and infers MIME type', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/external_ids')) {
      return new Response(JSON.stringify({ imdb_id: 'tt1234567' }), { status: 200 });
    }
    return new Response(JSON.stringify({
      subtitles: [
        { url: 'http://insecure.test/en.srt', lang: 'eng' },
        { url: 'javascript:alert(1)', lang: 'eng' },
        { url: 'https://subs.test/en1.vtt?token=1', lang: 'en-US' },
        { url: 'https://subs.test/en1.vtt?token=1', lang: 'ENG' },
        { url: 'https://subs.test/en2.ass', lang: 'eng' },
        { url: 'https://subs.test/en3.srt', lang: 'eng' },
        { url: 'https://subs.test/fr1.ssa', lang: 'fra' },
        { url: 'https://subs.test/de1.srt', lang: 'deu' },
        { url: 'https://subs.test/pt1.srt', lang: 'pt-BR' }
      ]
    }), { status: 200 });
  }) as typeof fetch;
  try {
    const subs = await fetchSubtitles({ id: 550, type: 'movie' });
    assert.deepEqual(subs, [
      { url: 'https://subs.test/en1.vtt?token=1', lang: 'eng', label: 'English', mimeType: 'text/vtt' },
      { url: 'https://subs.test/en2.ass', lang: 'eng', label: 'English 2', mimeType: 'text/x-ssa' },
      { url: 'https://subs.test/fr1.ssa', lang: 'fre', label: 'French', mimeType: 'text/x-ssa' },
      { url: 'https://subs.test/pt1.srt', lang: 'por', label: 'Portuguese', mimeType: 'application/x-subrip' },
      { url: 'https://subs.test/de1.srt', lang: 'ger', label: 'German', mimeType: 'application/x-subrip' }
    ]);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('fetchSubtitles honors an already-aborted signal without calling fetch', async () => {
  const realFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = (async () => {
    called = true;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  try {
    const ac = new AbortController();
    ac.abort();
    const subs = await fetchSubtitles({ id: 551, type: 'movie' }, ac.signal);
    assert.deepEqual(subs, []);
    assert.equal(called, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('fetchSubtitles forwards abort signal to subtitle addon fetch', async () => {
  const realFetch = globalThis.fetch;
  const ac = new AbortController();
  let addonAborted = false;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/external_ids')) {
      return new Response(JSON.stringify({ imdb_id: 'tt7654321' }), { status: 200 });
    }
    return new Promise<Response>((_resolve, reject) => {
      const sig = init?.signal;
      if (sig?.aborted) { addonAborted = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); return; }
      sig?.addEventListener('abort', () => { addonAborted = true; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); });
      setTimeout(() => ac.abort(), 10);
    });
  }) as typeof fetch;
  try {
    const subs = await fetchSubtitles({ id: 552, type: 'movie' }, ac.signal);
    assert.deepEqual(subs, []);
    assert.equal(addonAborted, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});
