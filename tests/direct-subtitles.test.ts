import assert from 'node:assert/strict';
import test from 'node:test';
import { DirectSubtitleAdapter, normalizeSubtitle } from '../src/direct-subtitles.js';

test('WebVTT input is normalized into SRT without changing cue times', () => {
  const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.500 align:start\nHello\n\n00:00:03.000 --> 00:00:04.000\nWorld\n';
  assert.equal(normalizeSubtitle(vtt), '1\n00:00:01,000 --> 00:00:02,500\nHello\n\n2\n00:00:03,000 --> 00:00:04,000\nWorld\n');
});

test('direct subtitle downloader accepts public HTTPS and blocks private hosts', async () => {
  let fetches = 0;
  const fetchImpl: typeof fetch = async () => { fetches += 1; return new Response('1\n00:00:00,000 --> 00:00:01,000\nHello\n'); };
  const publicLookup = (async () => [{ address: '93.184.216.34', family: 4 }]) as unknown as typeof import('node:dns/promises').lookup;
  const adapter = new DirectSubtitleAdapter(fetchImpl, publicLookup);
  assert.match(await adapter.download('https://subtitles.example/english.srt'), /Hello/);
  await assert.rejects(adapter.download('https://127.0.0.1/private.srt'), /not public/);
  assert.equal(fetches, 1);
});

