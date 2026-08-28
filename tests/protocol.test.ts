import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { MemoryCacheAdapter } from '../src/cache.js';
import type { AppConfig } from '../src/config.js';
import { JobGate, SubtitleTranslationModule } from '../src/translation.js';
import type { OpenSubtitlesAdapter } from '../src/opensubtitles.js';
import type { DirectSubtitleAdapter } from '../src/direct-subtitles.js';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class TrackingMemoryCache extends MemoryCacheAdapter {
  readonly writes: Array<{ key: string; value: string }> = [];
  override async set(key: string, value: string): Promise<void> {
    this.writes.push({ key, value });
    await super.set(key, value);
  }
}

function testConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 0, geminiKey: 'test', translationModel: 'lite', contextModel: 'strong', repairModel: 'strong',
    opensubtitlesKey: 'test', opensubtitlesUsername: '', opensubtitlesPassword: '', opensubtitlesUserAgent: 'test',
    accessKey: '1234567890abcdef', cacheDir: '.', cacheTtlDays: 1, cacheMaxBytes: 1024,
    translationConcurrency: 3, maxActiveTranslations: 1, requestIntervalMs: 0, geminiCooldownMs: 1,
    clientDeadlineMs: 180_000, prefetchDelayMs: 30, publicBaseUrl: '', missing: [], ...overrides,
  };
}

function artifact(srt: string, profile: 'balanced' | 'fast') {
  return { srt, requestedProfile: profile, effectiveProfile: profile, sourceHash: 'hash', cacheHit: false,
    metrics: { totalMs: 1, queueWaitMs: 0, analysisMs: 0, translationMs: 1, repairMs: 0,
      modelCalls: 1, translationCalls: 1, recoveryCalls: 0, repairCalls: 0, actualGeminiAttempts: 1,
      rateLimitCount: 0, cacheHits: 0, cacheMisses: 1, chunkCount: 1 } };
}

async function listen(server: ReturnType<typeof createApp>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing test address');
  return `http://127.0.0.1:${address.port}/1234567890abcdef`;
}

test('manifest lists two profiles and starts one delayed Balanced prefetch', async (t) => {
  const cache = new TrackingMemoryCache(); const translatedProfiles: string[] = []; let downloads = 0;
  const translator = { async translate(request: { profile: 'balanced' | 'fast' }) {
    translatedProfiles.push(request.profile); return artifact('1\n00:00:00,000 --> 00:00:01,000\nXong\n', request.profile);
  } } as unknown as SubtitleTranslationModule;
  const opensubtitles = { async search() { return [{ fileId: 7, fileName: 'movie.srt', release: 'Movie', downloads: 1, hearingImpaired: false }]; },
    async download() { downloads += 1; return '1\n00:00:00,000 --> 00:00:01,000\nHello\n'; } } as unknown as OpenSubtitlesAdapter;
  const server = createApp({ config: testConfig(), opensubtitles, translator, cache, gate: new JobGate(1),
    logger: { info() {}, warn() {}, error() {} } });
  const base = await listen(server); t.after(() => server.close());

  const manifestResponse = await fetch(`${base}/manifest.json`);
  assert.equal(manifestResponse.status, 200); assert.equal(manifestResponse.headers.get('access-control-allow-origin'), '*');
  assert.equal((await manifestResponse.json() as { version: string }).version, '2.3.0');
  const [first, second] = await Promise.all([
    fetch(`${base}/subtitles/movie/tt10872600.json`), fetch(`${base}/subtitles/movie/tt10872600.json`),
  ]);
  const payload = await first.json() as { subtitles: Array<{ lang: string; label: string; url: string }> };
  await second.json();
  assert.equal(payload.subtitles.length, 2);
  assert.deepEqual(payload.subtitles.map((item) => item.label), ['🇻🇳 AI Cân bằng · Khuyến nghị', '🇻🇳 AI Nhanh']);
  assert.ok(payload.subtitles.every((item) => item.lang === 'vie'));
  assert.deepEqual(translatedProfiles, []); assert.equal(downloads, 0);

  await delay(55);
  assert.deepEqual(translatedProfiles, ['balanced']); assert.equal(downloads, 1);
  const cors = await fetch(`${base}/manifest.json`, { method: 'OPTIONS' }); assert.equal(cors.status, 204);
});

test('an explicit Fast selection cancels delayed Balanced prefetch', async (t) => {
  const cache = new TrackingMemoryCache(); const translatedProfiles: string[] = [];
  const translator = { async translate(request: { profile: 'balanced' | 'fast' }) {
    translatedProfiles.push(request.profile); return artifact('1\n00:00:00,000 --> 00:00:01,000\nNhanh\n', request.profile);
  } } as unknown as SubtitleTranslationModule;
  const opensubtitles = { async search() { return [{ fileId: 8, fileName: 'movie.srt', release: 'Movie', downloads: 1, hearingImpaired: false }]; },
    async download() { return '1\n00:00:00,000 --> 00:00:01,000\nHello\n'; } } as unknown as OpenSubtitlesAdapter;
  const server = createApp({ config: testConfig({ prefetchDelayMs: 40 }), opensubtitles, translator, cache,
    gate: new JobGate(1), logger: { info() {}, warn() {}, error() {} } });
  const base = await listen(server); t.after(() => server.close());
  const listing = await fetch(`${base}/subtitles/movie/tt1.json`);
  const payload = await listing.json() as { subtitles: Array<{ url: string }> };
  const response = await fetch(payload.subtitles[1]?.url ?? ''); assert.match(await response.text(), /Nhanh/);
  await delay(60);
  assert.deepEqual(translatedProfiles, ['fast']);
});

test('Fast hooks into an in-flight Balanced prefetch for the same source', async (t) => {
  const cache = new TrackingMemoryCache(); const translatedProfiles: string[] = [];
  let release!: () => void; const blocked = new Promise<void>((resolve) => { release = resolve; });
  const translator = { async translate(request: { profile: 'balanced' | 'fast' }) {
    translatedProfiles.push(request.profile); await blocked;
    return artifact('1\n00:00:00,000 --> 00:00:01,000\nDùng chung Balanced\n', request.profile);
  } } as unknown as SubtitleTranslationModule;
  const opensubtitles = { async search() { return [{ fileId: 9, fileName: 'movie.srt', release: 'Movie', downloads: 1, hearingImpaired: false }]; },
    async download() { return '1\n00:00:00,000 --> 00:00:01,000\nHello\n'; } } as unknown as OpenSubtitlesAdapter;
  const server = createApp({ config: testConfig({ prefetchDelayMs: 10 }), opensubtitles, translator, cache,
    gate: new JobGate(1), logger: { info() {}, warn() {}, error() {} } });
  const base = await listen(server); t.after(() => server.close());
  const listing = await fetch(`${base}/subtitles/movie/tt1.json`);
  const payload = await listing.json() as { subtitles: Array<{ url: string }> };
  await delay(30); assert.deepEqual(translatedProfiles, ['balanced']);
  const fastResponse = fetch(payload.subtitles[1]?.url ?? ''); await delay(5);
  assert.deepEqual(translatedProfiles, ['balanced']);
  release(); assert.match(await (await fastResponse).text(), /Dùng chung Balanced/);
});

test('one subtitle selection waits for and returns the completed SRT', async (t) => {
  const cache = new TrackingMemoryCache(); let completed = false;
  const translator = { async translate() { await delay(60); completed = true;
    return artifact('1\n00:00:00,000 --> 00:00:01,000\nXong\n', 'balanced');
  } } as unknown as SubtitleTranslationModule;
  const opensubtitles = { async search() { return []; }, async download() {
    return '1\n00:00:00,000 --> 00:00:01,000\nHello\n';
  } } as unknown as OpenSubtitlesAdapter;
  const server = createApp({ config: testConfig(), opensubtitles, translator, cache, gate: new JobGate(1),
    logger: { info() {}, warn() {}, error() {} } });
  const base = await listen(server); t.after(() => server.close());
  const started = Date.now();
  const response = await fetch(`${base}/subtitle/7/balanced.srt?type=movie&imdbId=tt1`); const body = await response.text();
  assert.ok(Date.now() - started >= 50); assert.match(body, /Xong/); assert.equal(completed, true);
  assert.equal(response.headers.get('x-subtitle-status'), 'ready');
});

test('an explicit English stream subtitle is cached and preferred over OpenSubtitles', async (t) => {
  const cache = new TrackingMemoryCache(); let searches = 0; let openSubtitleDownloads = 0; let directDownloads = 0;
  const opensubtitles = { async search() { searches += 1; return []; }, async download() {
    openSubtitleDownloads += 1; return 'unexpected';
  } } as unknown as OpenSubtitlesAdapter;
  const directSubtitles = { async download() {
    directDownloads += 1; return '1\n00:00:00,000 --> 00:00:01,000\nDirect English\n';
  } } as unknown as DirectSubtitleAdapter;
  const translator = { async translate(request: { sourceId: string; sourceText: string; profile: 'balanced' | 'fast' }) {
    assert.match(request.sourceId, /^direct-/); assert.match(request.sourceText, /Direct English/);
    return artifact('1\n00:00:00,000 --> 00:00:01,000\nTiếng Việt trực tiếp\n', request.profile);
  } } as unknown as SubtitleTranslationModule;
  const server = createApp({ config: testConfig(), opensubtitles, directSubtitles, translator, cache, gate: new JobGate(1),
    logger: { info() {}, warn() {}, error() {} } });
  const base = await listen(server); t.after(() => server.close());
  const extra = `videoId=tt123:1:2&englishSubtitleUrl=${encodeURIComponent('https://cdn.example/episode.vtt')}&filename=episode.mkv`;
  const listing = await fetch(`${base}/subtitles/series/tt123/${encodeURIComponent(extra)}.json`);
  const payload = await listing.json() as { subtitles: Array<{ url: string }> };
  assert.equal(payload.subtitles.length, 2); assert.match(payload.subtitles[0]?.url ?? '', /subtitle\/direct-/);
  const response = await fetch(payload.subtitles[0]?.url ?? ''); assert.match(await response.text(), /Tiếng Việt trực tiếp/);
  assert.equal(searches, 0); assert.equal(openSubtitleDownloads, 0); assert.equal(directDownloads, 1);
});
