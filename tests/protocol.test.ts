import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryCacheAdapter } from '../src/cache.js';
import type { AppConfig } from '../src/config.js';
import { JobGate, SubtitleTranslationModule } from '../src/translation.js';
import type { JsonModel } from '../src/types.js';
import type { OpenSubtitlesAdapter } from '../src/opensubtitles.js';

test('manifest, CORS and profile ordering follow Stremio HTTP transport', async (t) => {
  const config: AppConfig = {
    port: 0, geminiKey: 'test', translationModel: 'lite', contextModel: 'strong', repairModel: 'strong',
    opensubtitlesKey: 'test', opensubtitlesUsername: '', opensubtitlesPassword: '', opensubtitlesUserAgent: 'test',
    accessKey: '1234567890abcdef', cacheDir: '.', cacheTtlDays: 1, cacheMaxBytes: 1024,
    translationConcurrency: 3, maxActiveTranslations: 1, requestIntervalMs: 0, publicBaseUrl: '', missing: [],
  };
  const cache = new MemoryCacheAdapter();
  const model: JsonModel = { async generateJson<T>(): Promise<T> { throw new Error('must not translate while listing subtitles'); } };
  const translator = new SubtitleTranslationModule({ model, cache, policy: { contextModel: 'strong', translationModel: 'lite', repairModel: 'strong', concurrency: 3 } });
  const opensubtitles = { async search() { return [{ fileId: 7, fileName: 'movie.srt', release: 'Movie', downloads: 1, hearingImpaired: false }]; },
    async download() { throw new Error('must not pretranslate'); } } as unknown as OpenSubtitlesAdapter;
  const server = createApp({ config, opensubtitles, translator, cache, gate: new JobGate(1), logger: { info() {}, warn() {}, error() {} } });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing test address');
  const base = `http://127.0.0.1:${address.port}/1234567890abcdef`;
  const manifestResponse = await fetch(`${base}/manifest.json`);
  assert.equal(manifestResponse.status, 200); assert.equal(manifestResponse.headers.get('access-control-allow-origin'), '*');
  assert.equal((await manifestResponse.json() as { version: string }).version, '2.0.1');
  const catalogResponse = await fetch(`${base}/subtitles/movie/tt10872600.json`);
  const payload = await catalogResponse.json() as { subtitles: Array<{ lang: string; label: string; name: string; url: string }> };
  assert.equal(payload.subtitles.length, 3); assert.match(payload.subtitles[0]?.name ?? '', /Khuyến nghị/);
  assert.deepEqual(payload.subtitles.map((item) => item.label), [
    '🇻🇳 AI Cân bằng · Khuyến nghị', '🇻🇳 AI Nhanh', '🇻🇳 AI Tối đa',
  ]);
  assert.ok(payload.subtitles.every((item) => item.lang === 'vie'));
  assert.match(payload.subtitles[0]?.url ?? '', /balanced\.srt/); assert.match(payload.subtitles[2]?.url ?? '', /maximum\.srt/);
  const cors = await fetch(`${base}/manifest.json`, { method: 'OPTIONS' }); assert.equal(cors.status, 204);
});
