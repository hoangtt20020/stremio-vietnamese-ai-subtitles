import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCacheAdapter } from '../src/cache.js';
import { SubtitleTranslationModule } from '../src/translation.js';
import type { JsonModel } from '../src/types.js';

const srt = '1\n00:00:01,000 --> 00:00:02,000\nAre you coming with me?\n\n2\n00:00:03,000 --> 00:00:04,000\nYes, Peter.';
class FakeModel implements JsonModel {
  calls: string[] = [];
  contextMaxAttempts: number | undefined;
  constructor(private readonly failContext = false) {}
  async generateJson<T>({ prompt, maxAttempts }: { model: string; prompt: string; schema: Record<string, unknown>; temperature?: number; maxAttempts?: number }): Promise<T> {
    this.calls.push(prompt);
    if (prompt.startsWith('Create a compact')) {
      this.contextMaxAttempts = maxAttempts;
      if (this.failContext) throw new Error('Gemini 429');
      return { tone: 'thân mật', characters: [] } as T;
    }
    const marker = prompt.includes('TARGET=') ? 'TARGET=' : 'ENGLISH=';
    const line = prompt.split('\n').find((part) => part.startsWith(marker)) ?? `${marker}[]`;
    const items = JSON.parse(line.slice(marker.length)) as Array<{ index: number }>;
    return items.map((item) => ({ index: item.index, text: item.index === 0 ? 'Đi cùng không?' : 'Được, Peter.' })) as T;
  }
}
function moduleWith(model: JsonModel): SubtitleTranslationModule {
  return new SubtitleTranslationModule({ model, cache: new MemoryCacheAdapter(), policy: {
    contextModel: 'strong', translationModel: 'lite', repairModel: 'strong', concurrency: 3,
  } });
}

test('Balanced builds context and translates without generic pronouns', async () => {
  const model = new FakeModel();
  const result = await moduleWith(model).translate({ sourceId: '1', sourceText: srt, media: { type: 'movie', imdbId: 'tt1' }, profile: 'balanced' });
  assert.equal(result.effectiveProfile, 'balanced'); assert.match(result.srt, /Đi cùng không\?/); assert.ok(model.calls.some((p) => p.startsWith('Create a compact')));
});

test('Balanced automatically falls back to Fast when context analysis fails', async () => {
  const model = new FakeModel(true);
  const result = await moduleWith(model).translate({ sourceId: '1', sourceText: srt, media: { type: 'movie', imdbId: 'tt1' }, profile: 'balanced' });
  assert.equal(result.effectiveProfile, 'fast'); assert.equal(result.metrics.fallbackReason, 'context-analysis-failed');
  assert.equal(model.contextMaxAttempts, 1);
});

test('incomplete Gemini output preserves valid translations and falls back per missing cue', async () => {
  let translationCalls = 0;
  const model: JsonModel = {
    async generateJson<T>({ prompt }: { model: string; prompt: string; schema: Record<string, unknown>; temperature?: number }): Promise<T> {
      if (!prompt.includes('TARGET=')) return [] as T;
      translationCalls += 1;
      const targetLine = prompt.split('\n').find((line) => line.startsWith('TARGET=')) ?? 'TARGET=[]';
      const target = JSON.parse(targetLine.slice('TARGET='.length)) as Array<{ index: number }>;
      return translationCalls === 1 && target[0]
        ? [{ index: target[0].index, text: 'Đi cùng không?' }] as T
        : [] as T;
    },
  };

  const result = await moduleWith(model).translate({ sourceId: '1', sourceText: srt,
    media: { type: 'movie', imdbId: 'tt1' }, profile: 'fast' });

  assert.match(result.srt, /Đi cùng không\?/);
  assert.match(result.srt, /Yes, Peter\./);
  assert.equal(result.metrics.fallbackReason, 'partial-output-fallback');
});

test('translation schema stays open and relies on soft reconciliation for missing cues', async () => {
  const schemas: Record<string, unknown>[] = [];
  const model: JsonModel = {
    async generateJson<T>({ prompt, schema }: { model: string; prompt: string; schema: Record<string, unknown> }): Promise<T> {
      if (!prompt.includes('TARGET=')) return [] as T;
      schemas.push(schema);
      const targetLine = prompt.split('\n').find((line) => line.startsWith('TARGET=')) ?? 'TARGET=[]';
      const target = JSON.parse(targetLine.slice('TARGET='.length)) as Array<{ index: number }>;
      return target[0] ? [{ index: target[0].index, text: 'Bản dịch một phần' }] as T : [] as T;
    },
  };

  const result = await moduleWith(model).translate({ sourceId: 'open-schema', sourceText: srt,
    media: { type: 'movie', imdbId: 'tt-open-schema' }, profile: 'fast' });

  assert.ok(schemas.length > 0);
  for (const schema of schemas) {
    assert.equal('minItems' in schema, false);
    assert.equal('maxItems' in schema, false);
  }
  assert.match(result.srt, /Bản dịch một phần/);
  assert.match(result.srt, /Yes, Peter\./);
});

test('Maximum profile limits a title to at most one repaired chunk', async () => {
  const longSrt = Array.from({ length: 180 }, (_, index) => {
    const cue = index + 1;
    return `${cue}\n00:00:${String(index % 60).padStart(2, '0')},000 --> 00:00:${String(index % 60).padStart(2, '0')},900\n` +
      `You are speaking with me in scene ${cue}. ${'dialogue '.repeat(14)}`;
  }).join('\n\n');
  let repairCalls = 0;
  const model: JsonModel = {
    async generateJson<T>({ prompt }: { model: string; prompt: string; schema: Record<string, unknown>; temperature?: number }): Promise<T> {
      if (prompt.startsWith('Create a compact')) {
        return { tone: 'trung tính', characters: [] } as T;
      }
      const repair = prompt.startsWith('Audit and revise');
      if (repair) repairCalls += 1;
      const marker = repair ? 'ENGLISH=' : 'TARGET=';
      const line = prompt.split('\n').find((part) => part.startsWith(marker)) ?? `${marker}[]`;
      const items = JSON.parse(line.slice(marker.length)) as Array<{ index: number }>;
      return items.map((item) => ({ index: item.index,
        text: repair ? `Bản sửa ${item.index}` : 'the and you are what with this dialogue' })) as T;
    },
  };

  const result = await moduleWith(model).translate({ sourceId: 'long', sourceText: longSrt,
    media: { type: 'movie', imdbId: 'tt2' }, profile: 'maximum' });

  assert.ok(result.metrics.chunks > 2);
  assert.equal(result.metrics.repairedChunks, 1);
  assert.equal(repairCalls, 1);
});

test('generic tôi/bạn wording alone never triggers a repair call', async () => {
  const pronounSrt = Array.from({ length: 40 }, (_, index) => {
    const cue = index + 1;
    return `${cue}\n00:00:${String(index % 60).padStart(2, '0')},000 --> 00:00:${String(index % 60).padStart(2, '0')},900\nHello there ${cue}.`;
  }).join('\n\n');
  let repairCalls = 0;
  const model: JsonModel = {
    async generateJson<T>({ prompt }: { model: string; prompt: string; schema: Record<string, unknown>; temperature?: number }): Promise<T> {
      if (prompt.startsWith('Create a compact')) {
        return { tone: 'trung tính', characters: [] } as T;
      }
      if (prompt.startsWith('Audit and revise')) repairCalls += 1;
      const marker = prompt.startsWith('Audit and revise') ? 'ENGLISH=' : 'TARGET=';
      const line = prompt.split('\n').find((part) => part.startsWith(marker)) ?? `${marker}[]`;
      const items = JSON.parse(line.slice(marker.length)) as Array<{ index: number }>;
      return items.map((item) => ({ index: item.index, text: 'Tôi đã nói với bạn, tôi sẽ giúp bạn.' })) as T;
    },
  };

  const result = await moduleWith(model).translate({ sourceId: 'pronouns', sourceText: pronounSrt,
    media: { type: 'movie', imdbId: 'tt3' }, profile: 'maximum' });

  assert.equal(result.metrics.repairedChunks, 0);
  assert.equal(repairCalls, 0);
});

test('Dialogue Bible uses only sampled cues and translation uses 120-cue chunks', async () => {
  const manyCues = Array.from({ length: 700 }, (_, index) => {
    const cue = index + 1;
    return `${cue}\n00:00:${String(index % 60).padStart(2, '0')},000 --> 00:00:${String(index % 60).padStart(2, '0')},900\nLine ${cue}.`;
  }).join('\n\n');
  let contextPrompt = '';
  const targetSizes: number[] = [];
  const model: JsonModel = {
    async generateJson<T>({ prompt }: { model: string; prompt: string; schema: Record<string, unknown> }): Promise<T> {
      if (prompt.startsWith('Create a compact')) {
        contextPrompt = prompt;
        return { tone: 'trung tính', characters: [] } as T;
      }
      const line = prompt.split('\n').find((part) => part.startsWith('TARGET=')) ?? 'TARGET=[]';
      const items = JSON.parse(line.slice('TARGET='.length)) as Array<{ index: number }>;
      targetSizes.push(items.length);
      return items.map((item) => ({ index: item.index, text: `Dòng ${item.index}` })) as T;
    },
  };

  const result = await moduleWith(model).translate({ sourceId: 'sampled', sourceText: manyCues,
    media: { type: 'series', imdbId: 'tt4', season: 1, episode: 1 }, profile: 'balanced' });
  const sampleLine = contextPrompt.split('\n').find((line) => line.startsWith('SAMPLED_CUES=')) ?? 'SAMPLED_CUES=[]';
  const sampled = JSON.parse(sampleLine.slice('SAMPLED_CUES='.length)) as unknown[];
  assert.ok(sampled.length <= 72);
  assert.equal(result.metrics.chunks, 6);
  assert.ok(targetSizes.every((size) => size <= 120));
});

test('titles above twelve chunks put every Gemini call into adaptive safe mode', async () => {
  const longSrt = Array.from({ length: 1_820 }, (_, index) => {
    const cue = index + 1;
    return `${cue}\n00:00:${String(index % 60).padStart(2, '0')},000 --> 00:00:${String(index % 60).padStart(2, '0')},900\nLine ${cue}.`;
  }).join('\n\n');
  const modes: Array<string | undefined> = [];
  const model: JsonModel = {
    async generateJson<T>({ prompt, rateLimitMode }: { model: string; prompt: string; schema: Record<string, unknown>;
      rateLimitMode?: 'burst' | 'safe' }): Promise<T> {
      modes.push(rateLimitMode);
      if (prompt.startsWith('Create a compact')) return { tone: 'trung tính', characters: [] } as T;
      const line = prompt.split('\n').find((part) => part.startsWith('TARGET=')) ?? 'TARGET=[]';
      const items = JSON.parse(line.slice('TARGET='.length)) as Array<{ index: number }>;
      return items.map((item) => ({ index: item.index, text: `Dòng ${item.index}` })) as T;
    },
  };

  const result = await moduleWith(model).translate({ sourceId: 'long-safe', sourceText: longSrt,
    media: { type: 'movie', imdbId: 'tt-long-safe' }, profile: 'balanced' });
  assert.ok(result.metrics.chunks > 12);
  assert.ok(modes.length > 1);
  assert.ok(modes.every((mode) => mode === 'safe'));
});
