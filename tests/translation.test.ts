import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCacheAdapter } from '../src/cache.js';
import { SubtitleTranslationModule } from '../src/translation.js';
import type { JsonModel, JsonModelRequest, JsonModelResult } from '../src/types.js';

const smallSrt = '1\n00:00:01,000 --> 00:00:02,000\nAre you coming with me?\n\n2\n00:00:03,000 --> 00:00:04,000\nYes, Peter.';

function ok<T>(value: T, attempts = 1, rateLimitCount = 0): JsonModelResult<T> {
  return { value, usage: { actualAttempts: attempts, rateLimitCount } };
}

function targetFrom(prompt: string, marker = 'TARGET='): Array<{ index: number; text: string }> {
  const line = prompt.split('\n').find((part) => part.startsWith(marker)) ?? `${marker}[]`;
  return JSON.parse(line.slice(marker.length)) as Array<{ index: number; text: string }>;
}

function bible() {
  return { tone: ['thân mật'], relationships: [], glossary: [] };
}

function moduleWith(model: JsonModel, cache = new MemoryCacheAdapter()): SubtitleTranslationModule {
  return new SubtitleTranslationModule({ model, cache, policy: {
    contextModel: 'strong', translationModel: 'lite', repairModel: 'strong', concurrency: 3,
    contextTimeoutMs: 15_000, maxChunks: 5,
  } });
}

function longSrt(cues: number, repeated = 'dialogue '.repeat(18)): string {
  return Array.from({ length: cues }, (_, index) => {
    const cue = index + 1;
    return `${cue}\n00:00:${String(index % 60).padStart(2, '0')},000 --> 00:00:${String(index % 60).padStart(2, '0')},900\nLine ${cue} ${repeated}`;
  }).join('\n\n');
}

test('Balanced uses a 15 second compact context call and records actual attempts', async () => {
  let contextTimeout = 0; let contextAttempts: number | undefined;
  const model: JsonModel = { async generateJson<T>({ prompt, timeoutMs, maxAttempts }: JsonModelRequest) {
    if (prompt.startsWith('Create a compact')) {
      contextTimeout = timeoutMs ?? 0; contextAttempts = maxAttempts; return ok(bible() as T, 1);
    }
    return ok(targetFrom(prompt).map((item) => ({ index: item.index, text: `Bản dịch ${item.index}` })) as T, 1);
  } };
  const result = await moduleWith(model).translate({ sourceId: '1', sourceText: smallSrt,
    media: { type: 'movie', imdbId: 'tt1' }, profile: 'balanced', queueWaitMs: 7 });
  assert.equal(contextTimeout, 15_000); assert.equal(contextAttempts, 1);
  assert.equal(result.metrics.queueWaitMs, 7); assert.equal(result.metrics.actualGeminiAttempts, 2);
  assert.equal(result.effectiveProfile, 'balanced');
});

test('Balanced falls back immediately to Fast when compact context fails', async () => {
  let calls = 0;
  const model: JsonModel = { async generateJson<T>({ prompt, maxAttempts }: JsonModelRequest) {
    calls += 1;
    if (prompt.startsWith('Create a compact')) {
      assert.equal(maxAttempts, 1);
      const error = new Error('Gemini 429') as Error & { usage: { actualAttempts: number; rateLimitCount: number } };
      error.usage = { actualAttempts: 1, rateLimitCount: 1 }; throw error;
    }
    return ok(targetFrom(prompt).map((item) => ({ index: item.index, text: 'Dịch nhanh' })) as T);
  } };
  const result = await moduleWith(model).translate({ sourceId: '1', sourceText: smallSrt,
    media: { type: 'movie', imdbId: 'tt1' }, profile: 'balanced' });
  assert.equal(result.effectiveProfile, 'fast'); assert.equal(result.metrics.fallbackReason, 'context-analysis-failed');
  assert.equal(result.metrics.rateLimitCount, 1); assert.equal(calls, 2);
});

test('Fast uses Soft Reconciliation with no recovery and no repair', async () => {
  const model: JsonModel = { async generateJson<T>({ prompt }: JsonModelRequest) {
    const target = targetFrom(prompt);
    return ok((target[0] ? [{ index: target[0].index, text: 'Đi cùng không?' }] : []) as T);
  } };
  const result = await moduleWith(model).translate({ sourceId: 'fast', sourceText: smallSrt,
    media: { type: 'movie', imdbId: 'tt1' }, profile: 'fast' });
  assert.match(result.srt, /Đi cùng không\?/); assert.match(result.srt, /Yes, Peter\./);
  assert.equal(result.metrics.translationCalls, 1); assert.equal(result.metrics.recoveryCalls, 0);
  assert.equal(result.metrics.repairCalls, 0); assert.equal(result.metrics.fallbackReason, 'partial-output-fallback');
});

test('Balanced aggregates all missing cues into at most one recovery call', async () => {
  let recoveryCalls = 0;
  const model: JsonModel = { async generateJson<T>({ prompt }: JsonModelRequest) {
    if (prompt.startsWith('Create a compact')) return ok(bible() as T);
    if (prompt.startsWith('Recover all missing')) {
      recoveryCalls += 1;
      return ok(targetFrom(prompt).map((item) => ({ index: item.index, text: `Khôi phục ${item.index}` })) as T);
    }
    const target = targetFrom(prompt);
    return ok(target.slice(0, -1).map((item) => ({ index: item.index, text: `Bản dịch ${item.index}` })) as T);
  } };
  const result = await moduleWith(model).translate({ sourceId: 'long', sourceText: longSrt(420),
    media: { type: 'movie', imdbId: 'tt2' }, profile: 'balanced' });
  assert.ok(result.metrics.chunkCount > 1 && result.metrics.chunkCount <= 5);
  assert.equal(result.metrics.recoveryCalls, 1); assert.equal(recoveryCalls, 1);
  assert.ok(result.metrics.modelCalls <= 7);
});

test('Balanced performs at most one whole-title repair call', async () => {
  let repairCalls = 0;
  const model: JsonModel = { async generateJson<T>({ prompt }: JsonModelRequest) {
    if (prompt.startsWith('Create a compact')) return ok(bible() as T);
    if (prompt.startsWith('Repair suspicious')) {
      repairCalls += 1;
      return ok(targetFrom(prompt, 'VIETNAMESE=').map((item) => ({ index: item.index, text: `Bản sửa ${item.index}` })) as T);
    }
    const target = targetFrom(prompt);
    return ok(target.map((item) => ({ index: item.index, text: item.text })) as T);
  } };
  const result = await moduleWith(model).translate({ sourceId: 'repair', sourceText: longSrt(320),
    media: { type: 'movie', imdbId: 'tt3' }, profile: 'balanced' });
  assert.equal(result.metrics.repairCalls, 1); assert.equal(repairCalls, 1);
});

test('a full Balanced title never exceeds eight logical model calls', async () => {
  const model: JsonModel = { async generateJson<T>({ prompt }: JsonModelRequest) {
    if (prompt.startsWith('Create a compact')) return ok(bible() as T);
    if (prompt.startsWith('Recover all missing')) {
      return ok(targetFrom(prompt).map((item) => ({ index: item.index, text: item.text })) as T);
    }
    if (prompt.startsWith('Repair suspicious')) {
      return ok(targetFrom(prompt, 'VIETNAMESE=').map((item) => ({ index: item.index, text: `Bản sửa ${item.index}` })) as T);
    }
    const target = targetFrom(prompt);
    return ok(target.slice(0, -1).map((item) => ({ index: item.index, text: item.text })) as T);
  } };
  const result = await moduleWith(model).translate({ sourceId: 'budget', sourceText: longSrt(900),
    media: { type: 'movie', imdbId: 'tt4' }, profile: 'balanced' });
  assert.equal(result.metrics.chunkCount, 5); assert.equal(result.metrics.recoveryCalls, 1);
  assert.equal(result.metrics.repairCalls, 1); assert.ok(result.metrics.modelCalls <= 8);
});

test('a cached Balanced result satisfies a later Fast request without new model calls', async () => {
  let calls = 0; const cache = new MemoryCacheAdapter();
  const model: JsonModel = { async generateJson<T>({ prompt }: JsonModelRequest) {
    calls += 1; if (prompt.startsWith('Create a compact')) return ok(bible() as T);
    return ok(targetFrom(prompt).map((item) => ({ index: item.index, text: 'Đã dịch' })) as T);
  } };
  const translator = moduleWith(model, cache);
  await translator.translate({ sourceId: 'cache', sourceText: smallSrt, media: { type: 'movie', imdbId: 'tt5' }, profile: 'balanced' });
  const afterBalanced = calls;
  const fast = await translator.translate({ sourceId: 'cache', sourceText: smallSrt, media: { type: 'movie', imdbId: 'tt5' }, profile: 'fast' });
  assert.equal(calls, afterBalanced); assert.equal(fast.cacheHit, true); assert.equal(fast.effectiveProfile, 'balanced');
});
