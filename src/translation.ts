import crypto from 'node:crypto';
import { parseSrt, planChunks, serializeSrt, stableCuePayload, type CueChunk } from './srt.js';
import type { CacheStore, Cue, DialogueBible, JsonModel, RateLimitMode, TranslationArtifact, TranslationMetrics, TranslationProfile, TranslationRequest } from './types.js';

const PIPELINE_VERSION = '2.3.0';
const CONTEXT_PROMPT_VERSION = 'dialogue-bible-compact-v2';
const TRANSLATION_PROMPT_VERSION = 'contextual-translation-v3';
const MAX_REPAIRED_CHUNKS = 1;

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
  type: 'object', required: ['tone', 'characters'],
  properties: {
    tone: { type: 'string' },
    characters: { type: 'array', items: { type: 'object', required: ['name', 'role', 'pronoun'], properties: {
      name: { type: 'string' }, role: { type: 'string' }, pronoun: { type: 'string' },
    } } },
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
    const cues = parseSrt(request.sourceText);
    const chunks = planChunks(cues);
    const rateLimitMode: RateLimitMode = chunks.length > 12 ? 'safe' : 'burst';
    metrics.chunks = chunks.length;
    let effectiveProfile = request.profile;
    let bible = emptyBible();
    if (request.profile !== 'fast') {
      const analysisStarted = Date.now();
      try {
        bible = await this.getDialogueBible(request, sourceHash, metrics, rateLimitMode, signal);
      } catch (error) {
        if (request.profile !== 'balanced') throw error;
        effectiveProfile = 'fast';
        metrics.fallbackReason = 'context-analysis-failed';
      } finally {
        metrics.analysisMs = Date.now() - analysisStarted;
      }
    }

    const translationStarted = Date.now();
    const translatedChunks = await this.parallelMap(chunks, this.dependencies.policy.concurrency, async (chunk) =>
      this.translateChunk(chunk, bible, sourceHash, effectiveProfile, metrics, rateLimitMode, signal));
    metrics.translationMs = Date.now() - translationStarted;

    const repairStarted = Date.now();
    const repairIndexes = this.selectRepairCandidates(chunks, translatedChunks, effectiveProfile);
    const repaired = await this.parallelMap(translatedChunks, Math.min(2, this.dependencies.policy.concurrency), async (item, index) => {
      if (!repairIndexes.has(index)) return item;
      const sourceChunk = chunks[index];
      if (!sourceChunk) return item;
      try {
        const result = await this.repairChunk(sourceChunk, item, bible, metrics, rateLimitMode, signal);
        metrics.repairedChunks += 1;
        return result;
      } catch {
        return item;
      }
    });
    metrics.repairMs = Date.now() - repairStarted;

    const translated = repaired.flatMap((chunk) => chunk.cues);
    const finalReconciliation = this.reconcileOutput(cues,
      translated.map((cue) => ({ index: cue.index, text: cue.text })));
    const degradedIndexes = new Set([
      ...repaired.flatMap((chunk) => chunk.degradedIndexes),
      ...finalReconciliation.missingIndexes,
    ]);
    if (degradedIndexes.size) metrics.fallbackReason ??= 'partial-output-fallback';
    const srt = serializeSrt(finalReconciliation.cues);

    if (!degradedIndexes.size && effectiveProfile === request.profile) {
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
    rateLimitMode: RateLimitMode, signal?: AbortSignal): Promise<DialogueBible> {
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
      'Create a compact Dialogue Bible for consistent Vietnamese pronouns.',
      'Return only the top 4-6 recurring named characters: name, short role, and Vietnamese speaker pronoun convention.',
      'Infer only what sampled dialogue supports. Never invent gender, kinship, rank, romance, or identity.',
      'Use a neutral pronoun convention when uncertain. Keep tone to a few words.',
      `MEDIA=${JSON.stringify(identity)}`,
      `SAMPLED_CUES=${JSON.stringify(stableCuePayload(sampleDialogueCues(cues)))}`,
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
    const output = await this.requestTranslation(chunk, chunk.target, bible, model, metrics, rateLimitMode, signal);
    const reconciled = this.reconcileOutput(chunk.target, output);

    if (!reconciled.missingIndexes.length) {
      await this.dependencies.cache.set(key, JSON.stringify(reconciled.accepted));
    }
    return { cues: reconciled.cues, degradedIndexes: reconciled.missingIndexes };
  }

  private async requestTranslation(chunk: CueChunk, target: Cue[], bible: DialogueBible, model: string,
    metrics: TranslationMetrics, rateLimitMode: RateLimitMode, signal?: AbortSignal): Promise<unknown> {
    const compactBible = { tone: bible.tone, characters: bible.characters };
    const prompt = [
      'Translate TARGET English subtitle cues into natural spoken Vietnamese. Output TARGET cues only.',
      'Apply the same DIALOGUE_BIBLE pronoun conventions consistently across every chunk.',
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
      schema: translationSchema,
      temperature: 0.2,
      timeoutMs: 45_000,
      rateLimitMode,
      maxOutputTokens: Math.min(16_384, Math.max(4_096, target.length * 96)),
      ...(model !== this.dependencies.policy.translationModel ? { maxAttempts: 1 } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  private assessRepair(source: Cue[], translated: ChunkTranslation): RepairAssessment {
    const joined = translated.cues.map((cue) => cue.text).join(' ');
    const englishMarkers = joined.match(/\b(?:the|and|you|are|what|with|this|that|have|not)\b/gi)?.length ?? 0;
    const rawEnglishLines = source.reduce((count, cue, index) => {
      const normalize = (text: string): string => text.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
      const original = normalize(cue.text);
      const translatedText = normalize(translated.cues[index]?.text ?? '');
      return count + (original.length >= 4 && /[a-z]{3}/i.test(original) && original === translatedText ? 1 : 0);
    }, 0);
    const missingFormatting = source.some((cue, index) => {
      const tags = cue.text.match(/<[^>]+>/g) ?? [];
      return tags.some((tag) => !translated.cues[index]?.text.includes(tag));
    });

    let score = 0;
    const reasons: string[] = [];
    if (englishMarkers >= 2 || rawEnglishLines > 0) {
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
    if (profile !== 'maximum') return new Set();
    const threshold = 3;
    const candidates = translated.map((chunk, index) => ({
      index,
      assessment: this.assessRepair(chunks[index]?.target ?? [], chunk),
    })).filter(({ assessment }) => assessment.score >= threshold)
      .sort((left, right) => right.assessment.score - left.assessment.score || left.index - right.index)
      .slice(0, MAX_REPAIRED_CHUNKS);
    return new Set(candidates.map(({ index }) => index));
  }

  private async repairChunk(chunk: CueChunk, translated: ChunkTranslation, bible: DialogueBible,
    metrics: TranslationMetrics, rateLimitMode: RateLimitMode, signal?: AbortSignal): Promise<ChunkTranslation> {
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
      schema: translationSchema,
      timeoutMs: 45_000, maxAttempts: 1, rateLimitMode,
      maxOutputTokens: Math.min(16_384, Math.max(4_096, translated.cues.length * 96)),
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
