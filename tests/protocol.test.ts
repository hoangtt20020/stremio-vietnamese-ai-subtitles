import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryCacheAdapter } from '../src/cache.js';
import type { AppConfig } from '../src/config.js';
import { JobGate, SubtitleTranslationModule } from '../src/translation.js';
import type { OpenSubtitlesAdapter } from '../src/opensubtitles.js';

class TrackingMemoryCache extends MemoryCacheAdapter {
  readonly writes: Array<{ key: string; value: string }> = [];
  override async set(key: string, value: string): Promise<void> {
    this.writes.push({ key, value });
    await super.set(key, value);
  }
}

test('manifest, CORS and profile ordering eagerly prefetch one deduplicated Balanced job', async (t) => {
  const config: AppConfig = {
    port: 0, geminiKey: 'test', translationModel: 'lite', contextModel: 'strong', repairModel: 'strong',
    opensubtitlesKey: 'test', opensubtitlesUsername: '', opensubtitlesPassword: '', opensubtitlesUserAgent: 'test',
    accessKey: '1234567890abcdef', cacheDir: '.', cacheTtlDays: 1, cacheMaxBytes: 1024,
    translationConcurrency: 3, maxActiveTranslations: 1, requestIntervalMs: 0, clientDeadlineMs: 750,
    publicBaseUrl: '', missing: [],
  };
  const cache = new TrackingMemoryCache();
  const translatedProfiles: string[] = [];
  let releaseTranslation!: () => void;
  const translationBlocked = new Promise<void>((resolve) => { releaseTranslation = resolve; });
  const translator = {
    async translate(request: { profile: string }) {
      translatedProfiles.push(request.profile);
      await translationBlocked;
      return { srt: '1\n00:00:00,000 --> 00:00:01,000\nXong\n', requestedProfile: 'balanced',
        effectiveProfile: 'balanced', sourceHash: 'hash', cacheHit: false,
        metrics: { totalMs: 60, analysisMs: 10, translationMs: 50, repairMs: 0, modelCalls: 1,
          cacheHits: 0, cacheMisses: 1, chunks: 1, repairedChunks: 0 } };
    },
  } as unknown as SubtitleTranslationModule;
  let downloads = 0;
  const opensubtitles = { async search() { return [{ fileId: 7, fileName: 'movie.srt', release: 'Movie', downloads: 1, hearingImpaired: false }]; },
    async download() { downloads += 1; return '1\n00:00:00,000 --> 00:00:01,000\nHello\n'; } } as unknown as OpenSubtitlesAdapter;
  const server = createApp({ config, opensubtitles, translator, cache, gate: new JobGate(1), logger: { info() {}, warn() {}, error() {} } });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing test address');
  const base = `http://127.0.0.1:${address.port}/1234567890abcdef`;
  const manifestResponse = await fetch(`${base}/manifest.json`);
  assert.equal(manifestResponse.status, 200); assert.equal(manifestResponse.headers.get('access-control-allow-origin'), '*');
  assert.equal((await manifestResponse.json() as { version: string }).version, '2.2.0');
  const [catalogResponse, duplicateCatalogResponse] = await Promise.all([
    fetch(`${base}/subtitles/movie/tt10872600.json`),
    fetch(`${base}/subtitles/movie/tt10872600.json`),
  ]);
  const payload = await catalogResponse.json() as { subtitles: Array<{ lang: string; label: string; name: string; url: string }> };
  await duplicateCatalogResponse.json();
  assert.equal(payload.subtitles.length, 3); assert.match(payload.subtitles[0]?.name ?? '', /Khuyến nghị/);
  assert.deepEqual(payload.subtitles.map((item) => item.label), [
    '🇻🇳 AI Cân bằng · Khuyến nghị', '🇻🇳 AI Nhanh', '🇻🇳 AI Tối đa',
  ]);
  assert.ok(payload.subtitles.every((item) => item.lang === 'vie'));
  assert.match(payload.subtitles[0]?.url ?? '', /balanced\.srt/); assert.match(payload.subtitles[2]?.url ?? '', /maximum\.srt/);
  const cors = await fetch(`${base}/manifest.json`, { method: 'OPTIONS' }); assert.equal(cors.status, 204);

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(translatedProfiles, ['balanced']);
  assert.equal(downloads, 1);
  releaseTranslation();
  await new Promise((resolve) => setImmediate(resolve));
});

test('subtitle route returns before its client deadline while translation continues in background', async (t) => {
  const config: AppConfig = {
    port: 0, geminiKey: 'test', translationModel: 'lite', contextModel: 'strong', repairModel: 'strong',
    opensubtitlesKey: 'test', opensubtitlesUsername: '', opensubtitlesPassword: '', opensubtitlesUserAgent: 'test',
    accessKey: '1234567890abcdef', cacheDir: '.', cacheTtlDays: 1, cacheMaxBytes: 1024,
    translationConcurrency: 2, maxActiveTranslations: 1, requestIntervalMs: 0, clientDeadlineMs: 15,
    publicBaseUrl: '', missing: [],
  };
  const cache = new TrackingMemoryCache();
  let completed = false;
  const translator = {
    async translate() {
      await new Promise((resolve) => setTimeout(resolve, 60));
      completed = true;
      return { srt: '1\n00:00:00,000 --> 00:00:01,000\nXong\n', requestedProfile: 'balanced',
        effectiveProfile: 'balanced', sourceHash: 'hash', cacheHit: false,
        metrics: { totalMs: 60, analysisMs: 0, translationMs: 60, repairMs: 0, modelCalls: 1,
          cacheHits: 0, cacheMisses: 1, chunks: 1, repairedChunks: 0 } };
    },
  } as unknown as SubtitleTranslationModule;
  const opensubtitles = { async search() { return []; }, async download() {
    return '1\n00:00:00,000 --> 00:00:01,000\nHello\n';
  } } as unknown as OpenSubtitlesAdapter;
  const server = createApp({ config, opensubtitles, translator, cache, gate: new JobGate(1),
    logger: { info() {}, warn() {}, error() {} } });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing test address');

  const started = Date.now();
  const response = await fetch(`http://127.0.0.1:${address.port}/1234567890abcdef/subtitle/7/balanced.srt?type=movie&imdbId=tt1`);
  const body = await response.text();
  assert.ok(Date.now() - started < 55);
  assert.match(body, /Đang dịch phụ đề Tiếng Việt/);
  assert.match(body, /Tiến trình đang xử lý trên Railway/);
  assert.match(body, /00:00:01,000 --> 00:00:15,000/);
  assert.match(body, /00:00:15,500 --> 00:00:30,000/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-subtitle-status'), 'processing');
  assert.ok(cache.writes.every(({ value }) => !value.includes('Tiến trình đang xử lý trên Railway')));

  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(completed, true);
});
