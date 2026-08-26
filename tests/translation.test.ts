import assert from 'node:assert/strict';
import test from 'node:test';
import { MemoryCacheAdapter } from '../src/cache.js';
import { SubtitleTranslationModule } from '../src/translation.js';
import type { JsonModel } from '../src/types.js';

const srt = '1\n00:00:01,000 --> 00:00:02,000\nAre you coming with me?\n\n2\n00:00:03,000 --> 00:00:04,000\nYes, Peter.';
class FakeModel implements JsonModel {
  calls: string[] = [];
  constructor(private readonly failContext = false) {}
  async generateJson<T>({ prompt }: { model: string; prompt: string; schema: Record<string, unknown>; temperature?: number }): Promise<T> {
    this.calls.push(prompt);
    if (prompt.startsWith('Create a compact')) {
      if (this.failContext) throw new Error('Gemini 429');
      return { tone: ['thân mật'], characters: [], relationships: [], glossary: [], scenes: [], uncertainties: [] } as T;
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
  const result = await moduleWith(new FakeModel(true)).translate({ sourceId: '1', sourceText: srt, media: { type: 'movie', imdbId: 'tt1' }, profile: 'balanced' });
  assert.equal(result.effectiveProfile, 'fast'); assert.equal(result.metrics.fallbackReason, 'context-analysis-failed');
});
