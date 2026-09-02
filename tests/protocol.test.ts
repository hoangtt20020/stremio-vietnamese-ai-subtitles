import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryCacheAdapter } from '../src/cache.js';
import type { AppConfig } from '../src/config.js';
import { JobGate, SubtitleTranslationModule } from '../src/translation.js';
import type { OpenSubtitlesAdapter } from '../src/opensubtitles.js';
import type { DirectSubtitleAdapter } from '../src/direct-subtitles.js';

class TrackingMemoryCache extends MemoryCacheAdapter {
  readonly writes: Array<{ key: string; value: string }> = [];
  override async set(key: string, value: string): Promise<void> {
    this.writes.push({ key, value });
    await super.set(key, value);
  }
}

test('manifest and listing keep Balanced first without starting a translation job', async (t) => {
  const config: AppConfig = {
    port: 0, geminiKey: 'test', translationModel: 'lite', contextModel: 'strong', repairModel: 'strong',
    opensubtitlesKey: 'test', opensubtitlesUsername: '', opensubtitlesPassword: '', opensubtitlesUserAgent: 'test',
    accessKey: '1234567890abcdef', cacheDir: '.', cacheTtlDays: 1, cacheMaxBytes: 1024,
    translationConcurrency: 3, maxActiveTranslations: 1, geminiWindowMs: 60_000, geminiWindowMaxCalls: 12,
    geminiBurstThreshold: 10, geminiBurstIntervalMs: 1_750, geminiSafeIntervalMs: 4_100,
    gemini429PauseMs: 15_000, clientDeadlineMs: 180_000,
    publicBaseUrl: '', missing: [],
  };
  const cache = new TrackingMemoryCache();
  const translatedProfiles: string[] = [];
  const translator = {
    async translate(request: { profile: string }) {
      translatedProfiles.push(request.profile);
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
  const rootResponse = await fetch(`http://127.0.0.1:${address.port}/`);
  const rootText = await rootResponse.text();
  assert.doesNotMatch(rootText, /1234567890abcdef|manifest\.json/);
  const manifestResponse = await fetch(`${base}/manifest.json`);
  assert.equal(manifestResponse.status, 200); assert.equal(manifestResponse.headers.get('access-control-allow-origin'), '*');
  const balancedManifest = await manifestResponse.json() as { version: string; name: string; id: string };
  assert.equal(balancedManifest.version, '2.2.2');
  assert.equal(balancedManifest.name, 'Vietnamese AI · Cân bằng');
  const fastManifestResponse = await fetch(`${base}/fast/manifest.json`);
  const fastManifest = await fastManifestResponse.json() as { name: string; id: string };
  assert.equal(fastManifest.name, 'Vietnamese AI · Nhanh');
  assert.notEqual(fastManifest.id, balancedManifest.id);
  const [catalogResponse, duplicateCatalogResponse] = await Promise.all([
    fetch(`${base}/subtitles/movie/tt10872600.json`),
    fetch(`${base}/subtitles/movie/tt10872600.json`),
  ]);
  const payload = await catalogResponse.json() as { subtitles: Array<{ lang: string; label: string; name: string; url: string }> };
  await duplicateCatalogResponse.json();
  assert.equal(payload.subtitles.length, 1); assert.match(payload.subtitles[0]?.name ?? '', /Khuyến nghị/);
  assert.deepEqual(payload.subtitles.map((item) => item.label), ['🇻🇳 AI Cân bằng · Khuyến nghị']);
  assert.ok(payload.subtitles.every((item) => item.lang === 'vie'));
  assert.match(payload.subtitles[0]?.url ?? '', /balanced\.srt/);
  const fastListing = await fetch(`${base}/fast/subtitles/movie/tt10872600.json`);
  const fastPayload = await fastListing.json() as { subtitles: Array<{ label: string; url: string }> };
  assert.deepEqual(fastPayload.subtitles.map((item) => item.label), ['🇻🇳 AI Nhanh']);
  assert.match(fastPayload.subtitles[0]?.url ?? '', /fast\.srt/);
  const cors = await fetch(`${base}/manifest.json`, { method: 'OPTIONS' }); assert.equal(cors.status, 204);

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(translatedProfiles, []);
  assert.equal(downloads, 0);

  const selected = await fetch(payload.subtitles[0]?.url ?? '');
  assert.match(await selected.text(), /Xong/);
  assert.deepEqual(translatedProfiles, ['balanced']);
  assert.equal(downloads, 1);
});

test('one subtitle selection waits for and returns the completed SRT', async (t) => {
  const config: AppConfig = {
    port: 0, geminiKey: 'test', translationModel: 'lite', contextModel: 'strong', repairModel: 'strong',
    opensubtitlesKey: 'test', opensubtitlesUsername: '', opensubtitlesPassword: '', opensubtitlesUserAgent: 'test',
    accessKey: '1234567890abcdef', cacheDir: '.', cacheTtlDays: 1, cacheMaxBytes: 1024,
    translationConcurrency: 2, maxActiveTranslations: 1, geminiWindowMs: 60_000, geminiWindowMaxCalls: 12,
    geminiBurstThreshold: 10, geminiBurstIntervalMs: 1_750, geminiSafeIntervalMs: 4_100,
    gemini429PauseMs: 15_000, clientDeadlineMs: 180_000,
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
  assert.ok(Date.now() - started >= 50);
  assert.match(body, /Xong/);
  assert.doesNotMatch(body, /Đang dịch|chọn lại|Tiến trình đang xử lý/);
  assert.equal(response.headers.get('cache-control'), 'public, max-age=2592000');
  assert.equal(response.headers.get('x-subtitle-status'), 'ready');
  assert.equal(completed, true);
});

test('an explicit English stream subtitle is cached and preferred over OpenSubtitles', async (t) => {
  const config: AppConfig = {
    port: 0, geminiKey: 'test', translationModel: 'lite', contextModel: 'strong', repairModel: 'strong',
    opensubtitlesKey: 'test', opensubtitlesUsername: '', opensubtitlesPassword: '', opensubtitlesUserAgent: 'test',
    accessKey: '1234567890abcdef', cacheDir: '.', cacheTtlDays: 1, cacheMaxBytes: 1024,
    translationConcurrency: 2, maxActiveTranslations: 1, geminiWindowMs: 60_000, geminiWindowMaxCalls: 12,
    geminiBurstThreshold: 10, geminiBurstIntervalMs: 1_750, geminiSafeIntervalMs: 4_100,
    gemini429PauseMs: 15_000, clientDeadlineMs: 180_000,
    publicBaseUrl: '', missing: [],
  };
  const cache = new TrackingMemoryCache(); let searches = 0; let openSubtitleDownloads = 0; let directDownloads = 0;
  const opensubtitles = {
    async search() { searches += 1; return []; },
    async download() { openSubtitleDownloads += 1; return 'unexpected'; },
  } as unknown as OpenSubtitlesAdapter;
  const directSubtitles = { async download() {
    directDownloads += 1; return '1\n00:00:00,000 --> 00:00:01,000\nDirect English\n';
  } } as unknown as DirectSubtitleAdapter;
  const translator = { async translate(request: { sourceId: string; sourceText: string; profile: string }) {
    assert.match(request.sourceId, /^direct-/); assert.match(request.sourceText, /Direct English/);
    return { srt: '1\n00:00:00,000 --> 00:00:01,000\nTiếng Việt trực tiếp\n', requestedProfile: request.profile,
      effectiveProfile: request.profile, sourceHash: 'hash', cacheHit: false,
      metrics: { totalMs: 1, analysisMs: 0, translationMs: 1, repairMs: 0, modelCalls: 1,
        cacheHits: 0, cacheMisses: 1, chunks: 1, repairedChunks: 0 } };
  } } as unknown as SubtitleTranslationModule;
  const server = createApp({ config, opensubtitles, directSubtitles, translator, cache, gate: new JobGate(1),
    logger: { info() {}, warn() {}, error() {} } });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); t.after(() => server.close());
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing test address');
  const base = `http://127.0.0.1:${address.port}/1234567890abcdef`;
  const extra = `videoId=tt123:1:2&englishSubtitleUrl=${encodeURIComponent('https://cdn.example/episode.vtt')}&filename=episode.mkv`;
  const listing = await fetch(`${base}/subtitles/series/tt123/${encodeURIComponent(extra)}.json`);
  const payload = await listing.json() as { subtitles: Array<{ url: string }> };
  assert.equal(payload.subtitles.length, 1); assert.match(payload.subtitles[0]?.url ?? '', /subtitle\/direct-/);
  const response = await fetch(payload.subtitles[0]?.url ?? ''); assert.match(await response.text(), /Tiếng Việt trực tiếp/);
  assert.equal(searches, 0); assert.equal(openSubtitleDownloads, 0); assert.equal(directDownloads, 1);
});
