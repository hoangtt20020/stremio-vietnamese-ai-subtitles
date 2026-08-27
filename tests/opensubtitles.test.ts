import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenSubtitlesAdapter } from '../src/opensubtitles.js';

function jwt(exp: number, suffix: string): string {
  return `header.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.${suffix}`;
}

test('authenticated downloads reuse a bearer token and refresh it once after 401', async () => {
  const first = jwt(Math.floor(Date.now() / 1000) + 3600, 'one');
  const second = jwt(Math.floor(Date.now() / 1000) + 3600, 'two');
  const calls: Array<{ url: string; authorization: string | null; body?: string }> = [];
  let logins = 0; let downloads = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input); const headers = new Headers(init?.headers);
    calls.push({ url, authorization: headers.get('authorization'), ...(typeof init?.body === 'string' ? { body: init.body } : {}) });
    if (url.endsWith('/login')) {
      logins += 1;
      return Response.json({ token: logins === 1 ? first : second });
    }
    if (url.endsWith('/download')) {
      downloads += 1;
      if (downloads === 1) return Response.json({ message: 'token expired' }, { status: 401 });
      return Response.json({ link: 'https://cdn.example/subtitle.srt' });
    }
    return new Response('1\n00:00:00,000 --> 00:00:01,000\nHello\n');
  };
  const adapter = new OpenSubtitlesAdapter({ apiKey: 'key', userAgent: 'agent', username: 'user', password: 'pass', fetchImpl });
  assert.match(await adapter.download(42), /Hello/);
  assert.equal(logins, 2);
  assert.equal(downloads, 2);
  const loginBody = JSON.parse(calls[0]?.body ?? '{}') as Record<string, string>;
  assert.deepEqual(loginBody, { username: 'user', password: 'pass' });
  assert.equal(calls.find((call) => call.url.endsWith('/download'))?.authorization, `Bearer ${first}`);
  assert.equal(calls.filter((call) => call.url.endsWith('/download'))[1]?.authorization, `Bearer ${second}`);
});

test('API-key mode remains available when credentials are absent', async () => {
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input); calls.push({ url, authorization: new Headers(init?.headers).get('authorization') });
    if (url.endsWith('/download')) return Response.json({ link: 'https://cdn.example/subtitle.srt' });
    return new Response('subtitle');
  };
  const adapter = new OpenSubtitlesAdapter({ apiKey: 'key', userAgent: 'agent', fetchImpl });
  assert.equal(await adapter.download(7), 'subtitle');
  assert.equal(calls.some((call) => call.url.endsWith('/login')), false);
  assert.ok(calls.every((call) => call.authorization === null));
});

