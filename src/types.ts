export type MediaType = 'movie' | 'series';
export type TranslationProfile = 'balanced' | 'fast';

export interface Cue { index: number; timing: string; text: string }
export interface MediaIdentity {
  type: MediaType; imdbId: string; season?: number; episode?: number; title?: string;
  movieHash?: string; movieByteSize?: string; filename?: string;
  englishSubtitleUrl?: string;
}
export interface SubtitleSource {
  fileId: number; fileName: string; release: string; downloads: number; hearingImpaired: boolean;
}
export interface RelationshipRule {
  speaker: string; listener: string; selfTerm?: string; listenerTerm?: string;
  validFromCue: number; validToCue?: number; confidence: number;
}
export interface DialogueBible {
  tone: string[]; relationships: RelationshipRule[];
  glossary: Array<{ source: string; vietnamese: string }>;
}
export interface TranslationRequest {
  sourceId: string; sourceText: string; media: MediaIdentity; profile: TranslationProfile; queueWaitMs?: number;
}
export interface TranslationArtifact {
  srt: string; requestedProfile: TranslationProfile; effectiveProfile: TranslationProfile;
  sourceHash: string; cacheHit: boolean; metrics: TranslationMetrics;
}
export interface TranslationMetrics {
  totalMs: number; queueWaitMs: number; analysisMs: number; translationMs: number; repairMs: number;
  modelCalls: number; translationCalls: number; recoveryCalls: number; repairCalls: number;
  actualGeminiAttempts: number; rateLimitCount: number;
  cacheHits: number; cacheMisses: number; chunkCount: number;
  fallbackReason?: string;
}
export interface JsonModelUsage { actualAttempts: number; rateLimitCount: number }
export interface JsonModelResult<T> { value: T; usage: JsonModelUsage }
export interface JsonModelRequest {
  model: string; prompt: string; schema: Record<string, unknown>; temperature?: number;
  timeoutMs?: number; signal?: AbortSignal; maxAttempts?: number;
}
export interface JsonModel {
  generateJson<T>(request: JsonModelRequest): Promise<JsonModelResult<T>>;
}
export interface CacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  stats(): Promise<{ entries: number; bytes: number; maxBytes: number }>;
  prune(): Promise<void>;
}

