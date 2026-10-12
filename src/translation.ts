import crypto from 'node:crypto';
import { parseSrt, planChunks, serializeSrt, stableCuePayload, type CueChunk } from './srt.js';
import type { CacheStore, Cue, DialogueBible, JsonModel, RateLimitMode, TranslationArtifact,
  TranslationMetrics, TranslationProfile, TranslationRequest } from './types.js';

const PIPELINE_VERSION = '2.4.1';
const CONTEXT_PROMPT_VERSION = 'dialogue-bible-compact-v3';
const TRANSLATION_PROMPT_VERSION = 'resilient-contextual-translation-v4';
const MAX_LOGICAL_MODEL_CALLS = 9;
const MAX_REPAIR_CUES = 80;

export interface ModelPolicy {
  contextModel: string;
  translationModel: string;
  concurrency: number;
}

interface ModelOutputItem { index: number; text: string }
interface ReconciledOutput { cues: Cue[]; accepted: ModelOutputItem[]; missingIndexes: number[] }
interface ChunkTranslation { cues: Cue[]; degradedIndexes: number[] }

const translationSchema = {
  type: 'array',
  items: {
    type: 'object', required: ['index', 'text'],
    properties: { index: { type: 'integer' }, text: { type: 'string' } },
  },
};

const dialogueBibleSchema = {
  type: 'object', required: ['tone', 'characters'],
  properties: {
    tone: { type: 'string' },
    characters: { type: 'array', maxItems: 6, items: {
      type: 'object', required: ['name', 'role', 'pronoun'],
      properties: { name: { type: 'string' }, role: { type: 'string' }, pronoun: { type: 'string' } },
    } },
  },
};

function hash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function emptyBible(): DialogueBible {
  return { tone: 'neutral', characters: [] };
}

function safeBible(value: unknown): DialogueBible {
  const candidate = value as Partial<DialogueBible> | null;
  if (!candidate || typeof candidate.tone !== 'string' || !Array.isArray(candidate.characters)) {
    throw new Error('Context model returned an invalid Dialogue Bible');
  }
  const characters = candidate.characters.slice(0, 6).filter((item) =>
    item && typeof item.name === 'string' && typeof item.role === 'string' && typeof item.pronoun === 'string');
  return { tone: candidate.tone.trim() || 'neutral', characters };
}

function sampleDialogueCues(cues: Cue[]): Cue[] {
  const sampleSize = 24;
  const middleStart = Math.max(0, Math.floor(cues.length / 2) - Math.floor(sampleSize / 2));
  const selected = [
    ...cues.slice(0, sampleSize),
    ...cues.slice(middleStart, middleStart + sampleSize),
    ...cues.slice(Math.max(0, cues.length - sampleSize)),
  ];
  return [...new Map(selected.map((cue) => [cue.index, cue])).values()];
}

export class SubtitleTranslationModule {
  constructor(private readonly dependencies: { model: JsonModel; cache: CacheStore; policy: ModelPolicy }) {}

  async translate(request: TranslationRequest, signal?: AbortSignal): Promise<TranslationArtifact> {
    const started = Date.now();
    const sourceHash = hash(request.sourceText);
    const metrics: TranslationMetrics = {
      totalMs: 0, analysisMs: 0, translationMs: 0, repairMs: 0,
      modelCalls: 0, translationCalls: 0, recoveryCalls: 0, repairCalls: 0,
      cacheHits: 0, cacheMisses: 0, chunks: 0, failedChunks: 0,
    };

    const cached = await this.getFinalCache(sourceHash, request.profile, metrics);
    if (cached) {
      metrics.totalMs = Date.now() - started;
      return { srt: cached.srt, requestedProfile: request.profile, effectiveProfile: cached.profile,
        sourceHash, cacheHit: true, metrics };
    }

    const cues = parseSrt(request.sourceText);
    const chunks = planChunks(cues);
    const rateLimitMode: RateLimitMode = chunks.length > 12 ? 'safe' : 'burst';
    metrics.chunks = chunks.length;
    let effectiveProfile = request.profile;
    let bible = emptyBible();

    if (request.profile === 'balanced') {
      const analysisStarted = Date.now();
      try {
        bible = await this.getDialogueBible(request, sourceHash, metrics, rateLimitMode, signal);
      } catch {
        effectiveProfile = 'fast';
        metrics.fallbackReason = 'context-analysis-failed';
      } finally {
        metrics.analysisMs = Date.now() - analysisStarted;
      }
    }

    const translationStarted = Date.now();
    const translatedChunks = await this.parallelMap(chunks, this.dependencies.policy.concurrency, async (chunk) => {
      try {
        return await this.translateChunk(chunk, bible, sourceHash, effectiveProfile, metrics, rateLimitMode, signal);
      } catch {
        metrics.failedChunks += 1;
        metrics.fallbackReason ??= 'chunk-request-failed';
        return { cues: chunk.target.map((cue) => ({ ...cue })),
          degradedIndexes: chunk.target.map((cue) => cue.index) };
      }
    });
    metrics.translationMs = Date.now() - translationStarted;

    const outputByIndex = new Map<number, string>();
    const degradedIndexes = new Set<number>();
    for (const translated of translatedChunks) {
      for (const cue of translated.cues) outputByIndex.set(cue.index, cue.text);
      for (const index of translated.degradedIndexes) degradedIndexes.add(index);
    }

    const repairStarted = Date.now();
    if (effectiveProfile === 'balanced' && degradedIndexes.size && metrics.modelCalls < MAX_LOGICAL_MODEL_CALLS) {
      const missing = cues.filter((cue) => degradedIndexes.has(cue.index));
      try {
        const recovery = await this.recoverMissing(missing, bible, metrics, rateLimitMode, signal);
        for (const item of recovery.accepted) {
          outputByIndex.set(item.index, item.text);
          degradedIndexes.delete(item.index);
        }
      } catch {
        metrics.fallbackReason ??= 'recovery-failed';
      }
    }

    let assembled = cues.map((cue) => ({ ...cue, text: outputByIndex.get(cue.index) ?? cue.text }));
    if (effectiveProfile === 'balanced' && metrics.modelCalls < MAX_LOGICAL_MODEL_CALLS) {
      const suspicious = this.suspiciousIndexes(cues, assembled, degradedIndexes);
      if (suspicious.size) {
        try {
          const repaired = await this.repairSuspicious(cues, assembled, suspicious, bible, metrics,
            rateLimitMode, signal);
          const repairedByIndex = new Map(repaired.accepted.map((item) => [item.index, item.text]));
          assembled = assembled.map((cue) => ({ ...cue, text: repairedByIndex.get(cue.index) ?? cue.text }));
          for (const item of repaired.accepted) degradedIndexes.delete(item.index);
        } catch {
          metrics.fallbackReason ??= 'repair-failed';
        }
      }
    }
    metrics.repairMs = Date.now() - repairStarted;

    const finalReconciliation = this.reconcileOutput(cues,
      assembled.map((cue) => ({ index: cue.index, text: cue.text })));
    for (const index of finalReconciliation.missingIndexes) degradedIndexes.add(index);
    if (degradedIndexes.size) metrics.fallbackReason ??= 'partial-output-fallback';
    const srt = serializeSrt(finalReconciliation.cues);

    if (!degradedIndexes.size) {
      await this.dependencies.cache.set(this.finalKey(sourceHash, request.profile), srt);
    }
    metrics.totalMs = Date.now() - started;
    return { srt, requestedProfile: request.profile, effectiveProfile, sourceHash, cacheHit: false, metrics };
  }

  private async getFinalCache(sourceHash: string, profile: TranslationProfile, metrics: TranslationMetrics):
  Promise<{ srt: string; profile: TranslationProfile } | null> {
    const candidates: TranslationProfile[] = profile === 'fast' ? ['balanced', 'fast'] : ['balanced'];
    for (const candidate of candidates) {
      const value = await this.dependencies.cache.get(this.finalKey(sourceHash, candidate));
      if (value) {
        metrics.cacheHits += 1;
        return { srt: value, profile: candidate };
      }
      metrics.cacheMisses += 1;
    }
    return null;
  }

  private finalKey(sourceHash: string, profile: TranslationProfile): string {
    const policy = this.dependencies.policy;
    return `final:${PIPELINE_VERSION}:${sourceHash}:${profile}:${policy.contextModel}:${policy.translationModel}`;
  }

  private async getDialogueBible(request: TranslationRequest, sourceHash: string, metrics: TranslationMetrics,
    rateLimitMode: RateLimitMode, signal?: AbortSignal): Promise<DialogueBible> {
    const key = `context:${CONTEXT_PROMPT_VERSION}:${sourceHash}:${this.dependencies.policy.contextModel}`;
    const cached = await this.dependencies.cache.get(key);
    if (cached) {
      metrics.cacheHits += 1;
      return safeBible(JSON.parse(cached));
    }

    metrics.cacheMisses += 1;
    const identity = {
      type: request.media.type, imdbId: request.media.imdbId, season: request.media.season,
      episode: request.media.episode, title: request.media.title, filename: request.media.filename,
    };
    const prompt = [
      'Create a compact Dialogue Bible for consistent Vietnamese pronouns.',
      'Return only the top 4-6 recurring named characters: name, short role, and Vietnamese speaker pronoun convention.',
      'Infer only what sampled dialogue supports. Never invent gender, kinship, rank, romance, or identity.',
      'Use a neutral pronoun convention when uncertain. Keep tone to a few words.',
      `MEDIA=${JSON.stringify(identity)}`,
      `SAMPLED_CUES=${JSON.stringify(stableCuePayload(sampleDialogueCues(parseSrt(request.sourceText))))}`,
    ].join('\n');
    metrics.modelCalls += 1;
    const bible = safeBible(await this.dependencies.model.generateJson<DialogueBible>({
      model: this.dependencies.policy.contextModel, prompt, schema: dialogueBibleSchema,
      timeoutMs: 10_000, maxAttempts: 1, maxOutputTokens: 2_048, rateLimitMode,
      ...(signal ? { signal } : {}),
    }));
    await this.dependencies.cache.set(key, JSON.stringify(bible));
    return bible;
  }

  private async translateChunk(chunk: CueChunk, bible: DialogueBible, sourceHash: string,
    profile: TranslationProfile, metrics: TranslationMetrics, rateLimitMode: RateLimitMode,
    signal?: AbortSignal): Promise<ChunkTranslation> {
    const model = this.dependencies.policy.translationModel;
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
        // Regenerate a corrupt or legacy partial chunk.
      }
      await this.dependencies.cache.delete(key);
    }

    metrics.cacheMisses += 1;
    const output = await this.requestTranslation(chunk, chunk.target, bible,
      this.dependencies.policy.translationModel, metrics, rateLimitMode, signal);
    const reconciled = this.reconcileOutput(chunk.target, output);
    if (!reconciled.missingIndexes.length) {
      await this.dependencies.cache.set(key, JSON.stringify(reconciled.accepted));
    }
    return { cues: reconciled.cues, degradedIndexes: reconciled.missingIndexes };
  }

  private async requestTranslation(chunk: CueChunk, target: Cue[], bible: DialogueBible, model: string,
    metrics: TranslationMetrics, rateLimitMode: RateLimitMode, signal?: AbortSignal): Promise<unknown> {
    const prompt = [
      'Translate TARGET English subtitle cues into natural spoken Vietnamese. Output TARGET cues only.',
      'Apply the compact DIALOGUE_BIBLE pronoun conventions consistently.',
      'Never mechanically map I=tôi or you=bạn. Prefer natural omission or a known name/title when uncertain.',
      'Preserve meaning, emotion, names, HTML/italic tags and practical line breaks.',
      'Return exactly one non-empty item for every TARGET index; never return commentary.',
      `DIALOGUE_BIBLE=${JSON.stringify(bible)}`,
      `BEFORE_CONTEXT=${JSON.stringify(stableCuePayload(chunk.before))}`,
      `TARGET=${JSON.stringify(stableCuePayload(target))}`,
      `AFTER_CONTEXT=${JSON.stringify(stableCuePayload(chunk.after))}`,
    ].join('\n');
    metrics.modelCalls += 1;
    metrics.translationCalls += 1;
    return this.dependencies.model.generateJson<ModelOutputItem[]>({
      model, prompt, schema: translationSchema, temperature: 0.2,
      timeoutMs: 45_000, maxAttempts: 2, retryBaseMs: 1_500, rateLimitMode,
      maxOutputTokens: Math.min(16_384, Math.max(4_096, target.length * 96)),
      ...(signal ? { signal } : {}),
    });
  }

  private async recoverMissing(target: Cue[], bible: DialogueBible, metrics: TranslationMetrics,
    rateLimitMode: RateLimitMode, signal?: AbortSignal): Promise<ReconciledOutput> {
    const prompt = [
      'Recover every missing English subtitle cue as natural spoken Vietnamese in one batch.',
      'Return each TARGET index exactly once. Preserve names and HTML tags; never add commentary.',
      `DIALOGUE_BIBLE=${JSON.stringify(bible)}`,
      `TARGET=${JSON.stringify(stableCuePayload(target))}`,
    ].join('\n');
    metrics.modelCalls += 1;
    metrics.recoveryCalls += 1;
    const output = await this.dependencies.model.generateJson<ModelOutputItem[]>({
      model: this.dependencies.policy.translationModel, prompt, schema: translationSchema,
      temperature: 0.1, timeoutMs: 45_000, maxAttempts: 2, retryBaseMs: 1_500, rateLimitMode,
      maxOutputTokens: Math.min(16_384, Math.max(2_048, target.length * 96)),
      ...(signal ? { signal } : {}),
    });
    return this.reconcileOutput(target, output);
  }

  private suspiciousIndexes(source: Cue[], translated: Cue[], degraded: Set<number>): Set<number> {
    const suspicious = new Set(degraded);
    const normalize = (text: string): string => text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    source.forEach((cue, position) => {
      const output = translated[position]?.text ?? cue.text;
      const rawEnglish = normalize(cue.text).length >= 4 && /[a-z]{3}/i.test(cue.text) &&
        normalize(cue.text) === normalize(output);
      const missingTag = (cue.text.match(/<[^>]+>/g) ?? []).some((tag) => !output.includes(tag));
      if (rawEnglish || missingTag) suspicious.add(cue.index);
    });
    return new Set([...suspicious].slice(0, MAX_REPAIR_CUES));
  }

  private async repairSuspicious(source: Cue[], translated: Cue[], suspicious: Set<number>, bible: DialogueBible,
    metrics: TranslationMetrics, rateLimitMode: RateLimitMode, signal?: AbortSignal): Promise<ReconciledOutput> {
    const english = source.filter((cue) => suspicious.has(cue.index));
    const vietnamese = translated.filter((cue) => suspicious.has(cue.index));
    const prompt = [
      'Repair these suspicious Vietnamese subtitle cues in one batch.',
      'Fix untranslated English and lost HTML formatting without inventing relationships.',
      `DIALOGUE_BIBLE=${JSON.stringify(bible)}`,
      `ENGLISH=${JSON.stringify(stableCuePayload(english))}`,
      `VIETNAMESE=${JSON.stringify(stableCuePayload(vietnamese))}`,
    ].join('\n');
    metrics.modelCalls += 1;
    metrics.repairCalls += 1;
    const output = await this.dependencies.model.generateJson<ModelOutputItem[]>({
      model: this.dependencies.policy.contextModel, prompt, schema: translationSchema,
      timeoutMs: 15_000, maxAttempts: 1, rateLimitMode,
      maxOutputTokens: Math.min(8_192, Math.max(2_048, vietnamese.length * 96)),
      ...(signal ? { signal } : {}),
    });
    return this.reconcileOutput(english, output, vietnamese);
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
    return { cues, accepted: [...accepted].map(([index, text]) => ({ index, text })), missingIndexes };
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
