import crypto from 'node:crypto';
import { parseSrt, planChunks, serializeSrt, stableCuePayload, type CueChunk } from './srt.js';
import type { CacheStore, Cue, DialogueBible, JsonModel, TranslationArtifact, TranslationMetrics, TranslationProfile, TranslationRequest } from './types.js';

const PIPELINE_VERSION = '2.1.0';
const CONTEXT_PROMPT_VERSION = 'dialogue-bible-v1';
const TRANSLATION_PROMPT_VERSION = 'contextual-translation-v2';
const MAX_REPAIRED_CHUNKS = 2;

export interface ModelPolicy {
  contextModel: string;
  translationModel: string;
  repairModel: string;
  concurrency: number;
}

interface ModelOutputItem {
  index: number;
  text: string;
}

interface ReconciledOutput {
  cues: Cue[];
  accepted: ModelOutputItem[];
  missingIndexes: number[];
}

interface ChunkTranslation {
  cues: Cue[];
  degradedIndexes: number[];
}

interface RepairAssessment {
  score: number;
  reasons: string[];
}

const translationSchema = {
  type: 'array',
  items: {
    type: 'object',
    required: ['index', 'text'],
    properties: { index: { type: 'integer' }, text: { type: 'string' } },
  },
};

const dialogueBibleSchema = {
  type: 'object', required: ['tone', 'characters', 'relationships', 'glossary', 'scenes', 'uncertainties'],
  properties: {
    setting: { type: 'string' }, era: { type: 'string' }, tone: { type: 'array', items: { type: 'string' } },
    characters: { type: 'array', items: { type: 'object', required: ['id', 'names'], properties: {
      id: { type: 'string' }, names: { type: 'array', items: { type: 'string' } }, role: { type: 'string' }, notes: { type: 'string' },
    } } },
    relationships: { type: 'array', items: { type: 'object', required: ['speaker', 'listener', 'validFromCue', 'confidence'], properties: {
      speaker: { type: 'string' }, listener: { type: 'string' }, selfTerm: { type: 'string' }, listenerTerm: { type: 'string' },
      validFromCue: { type: 'integer' }, validToCue: { type: 'integer' }, confidence: { type: 'number' },
    } } },
    glossary: { type: 'array', items: { type: 'object', required: ['source', 'vietnamese'], properties: {
      source: { type: 'string' }, vietnamese: { type: 'string' }, note: { type: 'string' },
    } } },
    scenes: { type: 'array', items: { type: 'object', required: ['startCue', 'endCue', 'summary', 'participants'], properties: {
      startCue: { type: 'integer' }, endCue: { type: 'integer' }, summary: { type: 'string' }, participants: { type: 'array', items: { type: 'string' } },
    } } },
    uncertainties: { type: 'array', items: { type: 'string' } },
  },
};

function hash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function emptyBible(): DialogueBible {
  return { tone: [], characters: [], relationships: [], glossary: [], scenes: [], uncertainties: ['Fast profile: no global analysis'] };
}

function safeBible(value: unknown): DialogueBible {
  const candidate = value as Partial<DialogueBible> | null;
  if (!candidate || !Array.isArray(candidate.tone) || !Array.isArray(candidate.characters) ||
    !Array.isArray(candidate.relationships) || !Array.isArray(candidate.glossary) ||
    !Array.isArray(candidate.scenes) || !Array.isArray(candidate.uncertainties)) {
    throw new Error('Context model returned an invalid Dialogue Bible');
  }
  return candidate as DialogueBible;
}

export class SubtitleTranslationModule {
  constructor(private readonly dependencies: { model: JsonModel; cache: CacheStore; policy: ModelPolicy }) {}

  async translate(request: TranslationRequest, signal?: AbortSignal): Promise<TranslationArtifact> {
    const started = Date.now();
    const sourceHash = hash(request.sourceText);
    const metrics: TranslationMetrics = {
      totalMs: 0, analysisMs: 0, translationMs: 0, repairMs: 0,
      modelCalls: 0, cacheHits: 0, cacheMisses: 0, chunks: 0, repairedChunks: 0,
    };
    const finalKey = this.finalKey(sourceHash, request.profile);
    const cached = await this.dependencies.cache.get(finalKey);
    if (cached) {
      metrics.cacheHits += 1;
      metrics.totalMs = Date.now() - started;
      return { srt: cached, requestedProfile: request.profile, effectiveProfile: request.profile,
        sourceHash, cacheHit: true, metrics };
    }

    metrics.cacheMisses += 1;
    let effectiveProfile = request.profile;
    let bible = emptyBible();
    if (request.profile !== 'fast') {
      const analysisStarted = Date.now();
      try {
        bible = await this.getDialogueBible(request, sourceHash, metrics, signal);
      } catch (error) {
        if (request.profile !== 'balanced') throw error;
        effectiveProfile = 'fast';
        metrics.fallbackReason = 'context-analysis-failed';
      } finally {
        metrics.analysisMs = Date.now() - analysisStarted;
      }
    }

    const cues = parseSrt(request.sourceText);
    const chunks = planChunks(cues);
    metrics.chunks = chunks.length;
    const translationStarted = Date.now();
    const translatedChunks = await this.parallelMap(chunks, this.dependencies.policy.concurrency, async (chunk) =>
      this.translateChunk(chunk, bible, sourceHash, effectiveProfile, metrics, signal));
    metrics.translationMs = Date.now() - translationStarted;

    const repairStarted = Date.now();
    const repairIndexes = this.selectRepairCandidates(chunks, translatedChunks, effectiveProfile);
    const repaired = await this.parallelMap(translatedChunks, Math.min(2, this.dependencies.policy.concurrency), async (item, index) => {
      if (!repairIndexes.has(index)) return item;
      const sourceChunk = chunks[index];
      if (!sourceChunk) return item;
      try {
        const result = await this.repairChunk(sourceChunk, item, bible, metrics, signal);
        metrics.repairedChunks += 1;
        return result;
      } catch {
        return item;
      }
    });
    metrics.repairMs = Date.now() - repairStarted;

    const translated = repaired.flatMap((chunk) => chunk.cues);
    const degradedIndexes = repaired.flatMap((chunk) => chunk.degradedIndexes);
    if (degradedIndexes.length) metrics.fallbackReason ??= 'partial-output-fallback';
    this.assertComplete(cues, translated);
    const srt = serializeSrt(translated);

    if (!degradedIndexes.length && effectiveProfile === request.profile) {
      await this.dependencies.cache.set(finalKey, srt);
    }
    metrics.totalMs = Date.now() - started;
    return { srt, requestedProfile: request.profile, effectiveProfile, sourceHash, cacheHit: false, metrics };
  }

  private finalKey(sourceHash: string, profile: TranslationProfile): string {
    const policy = this.dependencies.policy;
    return `final:${PIPELINE_VERSION}:${sourceHash}:${profile}:${policy.contextModel}:${policy.translationModel}:${policy.repairModel}`;
  }

  private async getDialogueBible(request: TranslationRequest, sourceHash: string, metrics: TranslationMetrics,
    signal?: AbortSignal): Promise<DialogueBible> {
    const key = `context:${CONTEXT_PROMPT_VERSION}:${sourceHash}:${this.dependencies.policy.contextModel}`;
    const cached = await this.dependencies.cache.get(key);
    if (cached) {
      metrics.cacheHits += 1;
      return safeBible(JSON.parse(cached));
    }

    metrics.cacheMisses += 1;
    const cues = parseSrt(request.sourceText);
    const identity = {
      type: request.media.type, imdbId: request.media.imdbId, season: request.media.season,
      episode: request.media.episode, title: request.media.title, filename: request.media.filename,
    };
    const prompt = [
      'Create a compact Dialogue Bible for translating this English subtitle into natural Vietnamese.',
      'Infer only what the dialogue supports. Never invent gender, age, kinship, rank, romance, or speaker identity.',
      'Relationships are directional and may change over cue ranges. confidence must be 0..1.',
      'For uncertain speaker/addressee, record an uncertainty; do not force tôi/bạn.',
      'Identify names and terms that must remain consistent. Scene summaries must be short.',
      `MEDIA=${JSON.stringify(identity)}`,
      `CUES=${JSON.stringify(stableCuePayload(cues))}`,
    ].join('\n');
    metrics.modelCalls += 1;
    const bible = safeBible(await this.dependencies.model.generateJson<DialogueBible>({
      model: this.dependencies.policy.contextModel, prompt, schema: dialogueBibleSchema,
      timeoutMs: 60_000, maxAttempts: 2, retry429BaseMs: 5_000,
      ...(signal ? { signal } : {}),
    }));
    await this.dependencies.cache.set(key, JSON.stringify(bible));
    return bible;
  }

  private async translateChunk(chunk: CueChunk, bible: DialogueBible, sourceHash: string,
    profile: TranslationProfile, metrics: TranslationMetrics, signal?: AbortSignal): Promise<ChunkTranslation> {
    const model = profile === 'maximum' ? this.dependencies.policy.contextModel : this.dependencies.policy.translationModel;
    const bibleHash = hash(JSON.stringify(bible));
    const key = `chunk:${TRANSLATION_PROMPT_VERSION}:${sourceHash}:${bibleHash}:${profile}:${model}:${chunk.id}`;
    const cached = await this.dependencies.cache.get(key);
    if (cached) {
      try {
        const reconciled = this.reconcileOutput(chunk.target, JSON.parse(cached));
        if (!reconciled.missingIndexes.length) {
          metrics.cacheHits += 1;
          return { cues: reconciled.cues, degradedIndexes: [] };
        }
      } catch {
        // Delete corrupt or legacy partial entries and regenerate this chunk.
      }
      await this.dependencies.cache.delete(key);
    }

    metrics.cacheMisses += 1;
    const output = await this.requestTranslation(chunk, chunk.target, bible, model, metrics, signal, false);
    let reconciled = this.reconcileOutput(chunk.target, output);

    if (reconciled.missingIndexes.length) {
      const missing = new Set(reconciled.missingIndexes);
      const missingTarget = chunk.target.filter((cue) => missing.has(cue.index));
      try {
        const recovery = await this.requestTranslation(chunk, missingTarget, bible, model, metrics, signal, true);
        const recoveryItems = Array.isArray(recovery) ? recovery : [];
        reconciled = this.reconcileOutput(chunk.target, [...reconciled.accepted, ...recoveryItems]);
      } catch {
        // A structurally valid SRT with English fallback is safer than failing the full title.
      }
    }

    if (!reconciled.missingIndexes.length) {
      await this.dependencies.cache.set(key, JSON.stringify(reconciled.accepted));
    }
    return { cues: reconciled.cues, degradedIndexes: reconciled.missingIndexes };
  }

  private async requestTranslation(chunk: CueChunk, target: Cue[], bible: DialogueBible, model: string,
    metrics: TranslationMetrics, signal: AbortSignal | undefined, recovery: boolean): Promise<unknown> {
    const compactBible = {
      setting: bible.setting, era: bible.era, tone: bible.tone, characters: bible.characters,
      relationships: bible.relationships, glossary: bible.glossary,
      scenes: bible.scenes.filter((scene) => scene.endCue >= (target[0]?.index ?? 0) &&
        scene.startCue <= (target.at(-1)?.index ?? 0)),
      uncertainties: bible.uncertainties,
    };
    const prompt = [
      recovery
        ? 'Recover only the missing TARGET English subtitle cues as natural Vietnamese.'
        : 'Translate TARGET English subtitle cues into natural spoken Vietnamese. Output TARGET cues only.',
      'Use DIALOGUE_BIBLE and surrounding cues as context. Address terms are directional and time-scoped.',
      'Never mechanically map I=tôi or you=bạn. If speaker/addressee is uncertain, omit pronouns, use a known name/title, or use a natural neutral construction.',
      'Do not invent relationships or facts. Preserve meaning, emotion, names, HTML/italic tags and practical line breaks.',
      'Return exactly one non-empty item for every TARGET index; never return commentary.',
      `DIALOGUE_BIBLE=${JSON.stringify(compactBible)}`,
      `BEFORE_CONTEXT=${JSON.stringify(stableCuePayload(chunk.before))}`,
      `TARGET=${JSON.stringify(stableCuePayload(target))}`,
      `AFTER_CONTEXT=${JSON.stringify(stableCuePayload(chunk.after))}`,
    ].join('\n');

    metrics.modelCalls += 1;
    return this.dependencies.model.generateJson<ModelOutputItem[]>({
      model, prompt,
      schema: { ...translationSchema, minItems: target.length, maxItems: target.length },
      temperature: recovery ? 0.1 : 0.2,
      timeoutMs: recovery ? 45_000 : 90_000,
      ...(recovery ? { maxAttempts: 1 } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  private assessRepair(source: Cue[], translated: ChunkTranslation): RepairAssessment {
    const joined = translated.cues.map((cue) => cue.text).join(' ');
    const sourceText = source.map((cue) => cue.text).join(' ');
    const generic = joined.match(/\b(?:tôi|bạn)\b/giu)?.length ?? 0;
    const sourcePronouns = sourceText.match(/\b(?:i|me|my|mine|you|your|yours)\b/gi)?.length ?? 0;
    const genericThreshold = Math.max(8, Math.ceil(translated.cues.length * 0.2));
    const englishMarkers = joined.match(/\b(?:the|and|you|are|what|with|this|that|have|not)\b/gi)?.length ?? 0;
    const missingFormatting = source.some((cue, index) => {
      const tags = cue.text.match(/<[^>]+>/g) ?? [];
      return tags.some((tag) => !translated.cues[index]?.text.includes(tag));
    });

    let score = 0;
    const reasons: string[] = [];
    if (generic >= genericThreshold) {
      score += 1;
      reasons.push('generic-pronoun-density');
      if (generic > sourcePronouns + 2) {
        score += 2;
        reasons.push('generic-pronoun-overuse');
      }
    }
    if (englishMarkers >= 2) {
      score += 3;
      reasons.push('english-leakage');
    }
    if (missingFormatting) {
      score += 3;
      reasons.push('formatting-loss');
    }
    if (translated.degradedIndexes.length) {
      score += 4;
      reasons.push('soft-fallback-cues');
    }
    return { score, reasons };
  }

  private selectRepairCandidates(chunks: CueChunk[], translated: ChunkTranslation[],
    profile: TranslationProfile): Set<number> {
    if (profile === 'fast') return new Set();
    const threshold = profile === 'maximum' ? 1 : 3;
    const candidates = translated.map((chunk, index) => ({
      index,
      assessment: this.assessRepair(chunks[index]?.target ?? [], chunk),
    })).filter(({ assessment }) => assessment.score >= threshold)
      .sort((left, right) => right.assessment.score - left.assessment.score || left.index - right.index)
      .slice(0, MAX_REPAIRED_CHUNKS);
    return new Set(candidates.map(({ index }) => index));
  }

  private async repairChunk(chunk: CueChunk, translated: ChunkTranslation, bible: DialogueBible,
    metrics: TranslationMetrics, signal?: AbortSignal): Promise<ChunkTranslation> {
    const prompt = [
      'Audit and revise these Vietnamese subtitle cues. Output every cue exactly once.',
      'Correct unnatural pronouns/address terms, inconsistent names, untranslated English, and lost formatting.',
      'Do not replace tôi/bạn blindly. Use directional relationships; if uncertain, prefer natural pronoun omission or neutral phrasing.',
      'Preserve meaning and do not invent relationships.',
      `DIALOGUE_BIBLE=${JSON.stringify(bible)}`,
      `ENGLISH=${JSON.stringify(stableCuePayload(chunk.target))}`,
      `VIETNAMESE=${JSON.stringify(stableCuePayload(translated.cues))}`,
    ].join('\n');
    metrics.modelCalls += 1;
    const output = await this.dependencies.model.generateJson<ModelOutputItem[]>({
      model: this.dependencies.policy.repairModel, prompt,
      schema: { ...translationSchema, minItems: translated.cues.length, maxItems: translated.cues.length },
      timeoutMs: 60_000, maxAttempts: 2, retry429BaseMs: 3_000,
      ...(signal ? { signal } : {}),
    });
    const reconciled = this.reconcileOutput(chunk.target, output, translated.cues);
    const repairedIndexes = new Set(reconciled.accepted.map((item) => item.index));
    return {
      cues: reconciled.cues,
      degradedIndexes: translated.degradedIndexes.filter((index) => !repairedIndexes.has(index)),
    };
  }

  private reconcileOutput(source: Cue[], output: unknown, fallback: Cue[] = source): ReconciledOutput {
    const expected = new Set(source.map((cue) => cue.index));
    const accepted = new Map<number, string>();
    if (Array.isArray(output)) {
      for (const item of output as Array<{ index?: unknown; text?: unknown }>) {
        if (!Number.isInteger(item?.index) || typeof item?.text !== 'string' || !item.text.trim()) continue;
        const index = item.index as number;
        if (!expected.has(index) || accepted.has(index)) continue;
        accepted.set(index, item.text.trim());
      }
    }

    const fallbackByIndex = new Map(fallback.map((cue) => [cue.index, cue.text]));
    const missingIndexes: number[] = [];
    const cues = source.map((cue) => {
      const translated = accepted.get(cue.index);
      if (translated) return { ...cue, text: translated };
      missingIndexes.push(cue.index);
      return { ...cue, text: fallbackByIndex.get(cue.index) ?? cue.text };
    });
    return {
      cues,
      accepted: [...accepted].map(([index, text]) => ({ index, text })),
      missingIndexes,
    };
  }

  private assertComplete(source: Cue[], translated: Cue[]): void {
    if (source.length !== translated.length || translated.some((cue, index) =>
      cue.index !== source[index]?.index || cue.timing !== source[index]?.timing || !cue.text.trim())) {
      throw new Error('Translated subtitle failed structural validation');
    }
  }

  private async parallelMap<T, R>(items: T[], concurrency: number,
    worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
    const output = new Array<R>(items.length);
    let next = 0;
    const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (true) {
        const index = next++;
        if (index >= items.length) return;
        const item = items[index];
        if (item === undefined) return;
        output[index] = await worker(item, index);
      }
    });
    await Promise.all(runners);
    return output;
  }
}

export class JobGate {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  constructor(private readonly maximum: number) {}

  async run<T>(job: () => Promise<T>): Promise<T> {
    if (this.active >= this.maximum) await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active += 1;
    try {
      return await job();
    } finally {
      this.active -= 1;
      this.waiters.shift()?.();
    }
  }

  status(): { active: number; queued: number; maximum: number } {
    return { active: this.active, queued: this.waiters.length, maximum: this.maximum };
  }
}
