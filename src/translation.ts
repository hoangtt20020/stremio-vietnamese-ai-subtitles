import crypto from 'node:crypto';
import { parseSrt, planChunks, serializeSrt, stableCuePayload, type CueChunk } from './srt.js';
import type { CacheStore, Cue, DialogueBible, JsonModel, JsonModelRequest, JsonModelUsage,
  TranslationArtifact, TranslationMetrics, TranslationProfile, TranslationRequest } from './types.js';

const PIPELINE_VERSION = '2.3.0';
const CONTEXT_PROMPT_VERSION = 'compact-dialogue-bible-v2';
const TRANSLATION_PROMPT_VERSION = 'bounded-context-translation-v3';
const MAX_LOGICAL_MODEL_CALLS = 8;

export interface ModelPolicy {
  contextModel: string;
  translationModel: string;
  repairModel: string;
  concurrency: number;
  contextTimeoutMs: number;
  maxChunks: number;
}

interface ModelOutputItem { index: number; text: string }
interface ReconciledOutput { cues: Cue[]; accepted: ModelOutputItem[]; missingIndexes: number[] }
interface ChunkTranslation { cues: Cue[]; degradedIndexes: number[] }
type ModelCallKind = 'context' | 'translation' | 'recovery' | 'repair';

const translationSchema = {
  type: 'array',
  items: { type: 'object', required: ['index', 'text'], properties: {
    index: { type: 'integer' }, text: { type: 'string' },
  } },
};

const dialogueBibleSchema = {
  type: 'object', required: ['tone', 'relationships', 'glossary'], properties: {
    tone: { type: 'array', maxItems: 4, items: { type: 'string' } },
    relationships: { type: 'array', maxItems: 24, items: { type: 'object',
      required: ['speaker', 'listener', 'validFromCue', 'confidence'], properties: {
        speaker: { type: 'string' }, listener: { type: 'string' }, selfTerm: { type: 'string' },
        listenerTerm: { type: 'string' }, validFromCue: { type: 'integer' }, validToCue: { type: 'integer' },
        confidence: { type: 'number' },
      } } },
    glossary: { type: 'array', maxItems: 40, items: { type: 'object',
      required: ['source', 'vietnamese'], properties: { source: { type: 'string' }, vietnamese: { type: 'string' } } } },
  },
};

function hash(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function emptyBible(): DialogueBible {
  return { tone: [], relationships: [], glossary: [] };
}

function safeBible(value: unknown): DialogueBible {
  const candidate = value as Partial<DialogueBible> | null;
  if (!candidate || !Array.isArray(candidate.tone) || !Array.isArray(candidate.relationships) ||
    !Array.isArray(candidate.glossary)) throw new Error('Context model returned an invalid compact Dialogue Bible');
  return { tone: candidate.tone.slice(0, 4), relationships: candidate.relationships.slice(0, 24),
    glossary: candidate.glossary.slice(0, 40) };
}

function sampledCues(cues: Cue[], budgetChars = 16_000): Cue[] {
  const total = cues.reduce((sum, cue) => sum + cue.text.length + 20, 0);
  if (total <= budgetChars) return cues;
  const average = Math.max(1, total / cues.length);
  const slots = Math.max(20, Math.min(cues.length, Math.floor(budgetChars / average)));
  const indexes = new Set<number>();
  for (let slot = 0; slot < slots; slot += 1) {
    indexes.add(Math.round(slot * (cues.length - 1) / Math.max(1, slots - 1)));
  }
  return [...indexes].sort((left, right) => left - right).flatMap((index) => cues[index] ? [cues[index]] : []);
}

function usageFromError(error: unknown): JsonModelUsage | null {
  if (!error || typeof error !== 'object' || !('usage' in error)) return null;
  const usage = (error as { usage?: Partial<JsonModelUsage> }).usage;
  return typeof usage?.actualAttempts === 'number' && typeof usage.rateLimitCount === 'number'
    ? { actualAttempts: usage.actualAttempts, rateLimitCount: usage.rateLimitCount } : null;
}

export class SubtitleTranslationModule {
  constructor(private readonly dependencies: { model: JsonModel; cache: CacheStore; policy: ModelPolicy }) {}

  async translate(request: TranslationRequest, signal?: AbortSignal): Promise<TranslationArtifact> {
    const started = Date.now();
    const sourceHash = hash(request.sourceText);
    const metrics: TranslationMetrics = {
      totalMs: 0, queueWaitMs: request.queueWaitMs ?? 0, analysisMs: 0, translationMs: 0, repairMs: 0,
      modelCalls: 0, translationCalls: 0, recoveryCalls: 0, repairCalls: 0,
      actualGeminiAttempts: 0, rateLimitCount: 0, cacheHits: 0, cacheMisses: 0, chunkCount: 0,
    };

    const cached = await this.getFinalCache(sourceHash, request.profile, metrics);
    if (cached) {
      metrics.totalMs = Date.now() - started;
      return { srt: cached.srt, requestedProfile: request.profile, effectiveProfile: cached.profile,
        sourceHash, cacheHit: true, metrics };
    }

    const cues = parseSrt(request.sourceText);
    let effectiveProfile = request.profile;
    let bible = emptyBible();
    if (request.profile === 'balanced') {
      const analysisStarted = Date.now();
      try {
        bible = await this.getDialogueBible(request, cues, sourceHash, metrics, signal);
      } catch (error) {
        this.recordFailureUsage(metrics, error);
        effectiveProfile = 'fast';
        metrics.fallbackReason = 'context-analysis-failed';
      } finally {
        metrics.analysisMs = Date.now() - analysisStarted;
      }
    }

    const chunks = planChunks(cues, { maxChunks: this.dependencies.policy.maxChunks });
    metrics.chunkCount = chunks.length;
    const translationStarted = Date.now();
    const translatedChunks = await this.parallelMap(chunks, this.dependencies.policy.concurrency, async (chunk) =>
      this.translateChunk(chunk, bible, sourceHash, effectiveProfile, metrics, signal));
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
        const recovery = await this.recoverMissing(missing, bible, metrics, signal);
        for (const item of recovery.accepted) { outputByIndex.set(item.index, item.text); degradedIndexes.delete(item.index); }
      } catch (error) {
        this.recordFailureUsage(metrics, error);
      }
    }

    let assembled = cues.map((cue) => ({ ...cue, text: outputByIndex.get(cue.index) ?? cue.text }));
    if (effectiveProfile === 'balanced' && metrics.modelCalls < MAX_LOGICAL_MODEL_CALLS) {
      const suspicious = this.suspiciousIndexes(cues, assembled, degradedIndexes);
      if (suspicious.size) {
        try {
          const repair = await this.repairSuspicious(cues, assembled, suspicious, bible, metrics, signal);
          for (const item of repair.accepted) { outputByIndex.set(item.index, item.text); degradedIndexes.delete(item.index); }
          assembled = cues.map((cue) => ({ ...cue, text: outputByIndex.get(cue.index) ?? cue.text }));
        } catch (error) {
          this.recordFailureUsage(metrics, error);
        }
      }
    }
    metrics.repairMs = Date.now() - repairStarted;

    const remainingSuspicious = effectiveProfile === 'balanced'
      ? this.suspiciousIndexes(cues, assembled, degradedIndexes) : degradedIndexes;
    if (remainingSuspicious.size) metrics.fallbackReason ??= 'partial-output-fallback';
    const srt = serializeSrt(assembled);
    if (!remainingSuspicious.size && effectiveProfile === request.profile) {
      await this.dependencies.cache.set(this.finalKey(sourceHash, request.profile), srt);
    }
    metrics.totalMs = Date.now() - started;
    return { srt, requestedProfile: request.profile, effectiveProfile, sourceHash, cacheHit: false, metrics };
  }

  private async getFinalCache(sourceHash: string, profile: TranslationProfile, metrics: TranslationMetrics):
  Promise<{ srt: string; profile: TranslationProfile } | null> {
    const candidates: TranslationProfile[] = profile === 'fast' ? ['balanced', 'fast'] : ['balanced'];
    for (const candidate of candidates) {
      const cached = await this.dependencies.cache.get(this.finalKey(sourceHash, candidate));
      if (cached) { metrics.cacheHits += 1; return { srt: cached, profile: candidate }; }
      metrics.cacheMisses += 1;
    }
    return null;
  }

  private finalKey(sourceHash: string, profile: TranslationProfile): string {
    const policy = this.dependencies.policy;
    return `final:${PIPELINE_VERSION}:${sourceHash}:${profile}:${policy.contextModel}:${policy.translationModel}:${policy.repairModel}`;
  }

  private async getDialogueBible(request: TranslationRequest, cues: Cue[], sourceHash: string,
    metrics: TranslationMetrics, signal?: AbortSignal): Promise<DialogueBible> {
    const key = `context:${CONTEXT_PROMPT_VERSION}:${sourceHash}:${this.dependencies.policy.contextModel}`;
    const cached = await this.dependencies.cache.get(key);
    if (cached) { metrics.cacheHits += 1; return safeBible(JSON.parse(cached)); }
    metrics.cacheMisses += 1;
    const identity = { type: request.media.type, imdbId: request.media.imdbId, season: request.media.season,
      episode: request.media.episode, title: request.media.title, filename: request.media.filename };
    const prompt = [
      'Create a compact Vietnamese translation Dialogue Bible from sampled English subtitle cues.',
      'Return only: up to 4 tone labels, directional address relationships with cue ranges, and up to 40 recurring glossary terms.',
      'Never invent gender, age, kinship, rank, romance, or speaker identity. Omit uncertain relationships.',
      `MEDIA=${JSON.stringify(identity)}`,
      `SAMPLED_CUES=${JSON.stringify(stableCuePayload(sampledCues(cues)))}`,
    ].join('\n');
    const bible = safeBible(await this.callModel<DialogueBible>('context', {
      model: this.dependencies.policy.contextModel, prompt, schema: dialogueBibleSchema,
      timeoutMs: this.dependencies.policy.contextTimeoutMs, maxAttempts: 1, ...(signal ? { signal } : {}),
    }, metrics));
    await this.dependencies.cache.set(key, JSON.stringify(bible));
    return bible;
  }

  private relevantBible(bible: DialogueBible, target: Cue[]): DialogueBible {
    const first = target[0]?.index ?? 0; const last = target.at(-1)?.index ?? first;
    const text = target.map((cue) => cue.text).join(' ').toLowerCase();
    return {
      tone: bible.tone.slice(0, 4),
      relationships: bible.relationships.filter((rule) => rule.validFromCue <= last &&
        (rule.validToCue === undefined || rule.validToCue >= first)).slice(0, 12),
      glossary: bible.glossary.filter((entry) => text.includes(entry.source.toLowerCase())).slice(0, 20),
    };
  }

  private async translateChunk(chunk: CueChunk, bible: DialogueBible, sourceHash: string,
    profile: TranslationProfile, metrics: TranslationMetrics, signal?: AbortSignal): Promise<ChunkTranslation> {
    const bibleHash = hash(JSON.stringify(bible));
    const key = `chunk:${TRANSLATION_PROMPT_VERSION}:${sourceHash}:${bibleHash}:${profile}:${chunk.id}`;
    const cached = await this.dependencies.cache.get(key);
    if (cached) {
      try {
        const reconciled = this.reconcileOutput(chunk.target, JSON.parse(cached));
        if (!reconciled.missingIndexes.length) { metrics.cacheHits += 1; return { cues: reconciled.cues, degradedIndexes: [] }; }
      } catch { /* Regenerate a corrupt legacy chunk. */ }
      await this.dependencies.cache.delete(key);
    }
    metrics.cacheMisses += 1;
    const prompt = [
      'Translate TARGET English subtitle cues into natural spoken Vietnamese. Output TARGET cues only.',
      profile === 'balanced' ? 'Use the compact relevant Dialogue Bible for consistent names and directional address terms.' :
        'Translate directly and concisely; do not perform global analysis.',
      'Never mechanically map I=tôi or you=bạn. Preserve meaning, names, HTML/italic tags and practical line breaks.',
      'Return exactly one non-empty item for every TARGET index; never return commentary.',
      `DIALOGUE_BIBLE=${JSON.stringify(this.relevantBible(bible, chunk.target))}`,
      `BEFORE_CONTEXT=${JSON.stringify(stableCuePayload(chunk.before))}`,
      `TARGET=${JSON.stringify(stableCuePayload(chunk.target))}`,
      `AFTER_CONTEXT=${JSON.stringify(stableCuePayload(chunk.after))}`,
    ].join('\n');
    const output = await this.callModel<ModelOutputItem[]>('translation', {
      model: this.dependencies.policy.translationModel, prompt,
      schema: { ...translationSchema, minItems: chunk.target.length, maxItems: chunk.target.length },
      temperature: 0.2, timeoutMs: 90_000, maxAttempts: 2, ...(signal ? { signal } : {}),
    }, metrics);
    const reconciled = this.reconcileOutput(chunk.target, output);
    if (!reconciled.missingIndexes.length) await this.dependencies.cache.set(key, JSON.stringify(reconciled.accepted));
    return { cues: reconciled.cues, degradedIndexes: reconciled.missingIndexes };
  }

  private async recoverMissing(target: Cue[], bible: DialogueBible, metrics: TranslationMetrics,
    signal?: AbortSignal): Promise<ReconciledOutput> {
    const prompt = [
      'Recover all missing TARGET English subtitle cues in one batch as natural Vietnamese.',
      'Return every TARGET index once. Preserve names and HTML tags; never add commentary.',
      `DIALOGUE_BIBLE=${JSON.stringify(this.relevantBible(bible, target))}`,
      `TARGET=${JSON.stringify(stableCuePayload(target))}`,
    ].join('\n');
    const output = await this.callModel<ModelOutputItem[]>('recovery', {
      model: this.dependencies.policy.translationModel, prompt,
      schema: { ...translationSchema, minItems: target.length, maxItems: target.length },
      temperature: 0.1, timeoutMs: 45_000, maxAttempts: 1, ...(signal ? { signal } : {}),
    }, metrics);
    return this.reconcileOutput(target, output);
  }

  private suspiciousIndexes(source: Cue[], translated: Cue[], degraded: Set<number>): Set<number> {
    const suspicious = new Set(degraded);
    const normalize = (text: string): string => text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    source.forEach((cue, position) => {
      const output = translated[position]?.text ?? cue.text;
      const rawEnglish = normalize(cue.text).length >= 4 && /[a-z]{3}/i.test(cue.text) && normalize(cue.text) === normalize(output);
      const englishMarkers = output.match(/\b(?:the|and|you|are|what|with|this|that|have|not)\b/gi)?.length ?? 0;
      const missingTag = (cue.text.match(/<[^>]+>/g) ?? []).some((tag) => !output.includes(tag));
      if (rawEnglish || englishMarkers >= 2 || missingTag) suspicious.add(cue.index);
    });
    return suspicious;
  }

  private async repairSuspicious(source: Cue[], translated: Cue[], suspicious: Set<number>, bible: DialogueBible,
    metrics: TranslationMetrics, signal?: AbortSignal): Promise<ReconciledOutput> {
    const english = source.filter((cue) => suspicious.has(cue.index));
    const vietnamese = translated.filter((cue) => suspicious.has(cue.index));
    const prompt = [
      'Repair suspicious Vietnamese subtitle cues in one batch. Output every VIETNAMESE index exactly once.',
      'Fix untranslated English and lost HTML formatting. Keep natural directional address terms without inventing relationships.',
      `DIALOGUE_BIBLE=${JSON.stringify(this.relevantBible(bible, english))}`,
      `ENGLISH=${JSON.stringify(stableCuePayload(english))}`,
      `VIETNAMESE=${JSON.stringify(stableCuePayload(vietnamese))}`,
    ].join('\n');
    const output = await this.callModel<ModelOutputItem[]>('repair', {
      model: this.dependencies.policy.repairModel, prompt,
      schema: { ...translationSchema, minItems: vietnamese.length, maxItems: vietnamese.length },
      timeoutMs: 45_000, maxAttempts: 1, ...(signal ? { signal } : {}),
    }, metrics);
    return this.reconcileOutput(english, output, vietnamese);
  }

  private async callModel<T>(kind: ModelCallKind, request: JsonModelRequest,
    metrics: TranslationMetrics): Promise<T> {
    metrics.modelCalls += 1;
    if (kind === 'translation') metrics.translationCalls += 1;
    if (kind === 'recovery') metrics.recoveryCalls += 1;
    if (kind === 'repair') metrics.repairCalls += 1;
    const result = await this.dependencies.model.generateJson<T>(request);
    this.recordUsage(metrics, result.usage);
    return result.value;
  }

  private recordUsage(metrics: TranslationMetrics, usage: JsonModelUsage): void {
    metrics.actualGeminiAttempts += usage.actualAttempts;
    metrics.rateLimitCount += usage.rateLimitCount;
  }

  private recordFailureUsage(metrics: TranslationMetrics, error: unknown): void {
    const usage = usageFromError(error);
    if (usage) this.recordUsage(metrics, usage);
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
    const output = new Array<R>(items.length); let next = 0;
    const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (true) {
        const index = next++; if (index >= items.length) return;
        const item = items[index]; if (item === undefined) return;
        output[index] = await worker(item, index);
      }
    });
    await Promise.all(runners); return output;
  }
}

export class JobGate {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  constructor(private readonly capacity: number) {}

  async run<T>(job: (queueWaitMs: number) => Promise<T>): Promise<T> {
    const queuedAt = Date.now();
    if (this.active >= this.capacity) await new Promise<void>((resolve) => this.waiters.push(resolve));
    const queueWaitMs = Date.now() - queuedAt;
    this.active += 1;
    try { return await job(queueWaitMs); }
    finally { this.active -= 1; this.waiters.shift()?.(); }
  }

  status(): { active: number; queued: number; capacity: number } {
    return { active: this.active, queued: this.waiters.length, capacity: this.capacity };
  }
}
