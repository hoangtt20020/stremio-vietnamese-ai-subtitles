export type MediaType = 'movie' | 'series';
export type TranslationProfile = 'balanced' | 'fast' | 'maximum';

export interface Cue { index: number; timing: string; text: string }
export interface MediaIdentity {
  type: MediaType; imdbId: string; season?: number; episode?: number; title?: string;
  movieHash?: string; movieByteSize?: string; filename?: string;
  englishSubtitleUrl?: string;
}
export interface SubtitleSource {
  fileId: number; fileName: string; release: string; downloads: number; hearingImpaired: boolean;
}
export interface CharacterProfile { id: string; names: string[]; role?: string; notes?: string }
export interface RelationshipRule {
  speaker: string; listener: string; selfTerm?: string; listenerTerm?: string;
  validFromCue: number; validToCue?: number; confidence: number;
}
export interface DialogueBible {
  setting?: string; era?: string; tone: string[]; characters: CharacterProfile[];
  relationships: RelationshipRule[];
  glossary: Array<{ source: string; vietnamese: string; note?: string }>;
  scenes: Array<{ startCue: number; endCue: number; summary: string; participants: string[] }>;
  uncertainties: string[];
}
export interface TranslationRequest {
  sourceId: string; sourceText: string; media: MediaIdentity; profile: TranslationProfile;
}
export interface TranslationArtifact {
  srt: string; requestedProfile: TranslationProfile; effectiveProfile: TranslationProfile;
  sourceHash: string; cacheHit: boolean; metrics: TranslationMetrics;
}
export interface TranslationMetrics {
  totalMs: number; analysisMs: number; translationMs: number; repairMs: number;
  modelCalls: number; cacheHits: number; cacheMisses: number; chunks: number; repairedChunks: number;
  fallbackReason?: string;
}
export interface JsonModel {
  generateJson<T>(request: {
    model: string; prompt: string; schema: Record<string, unknown>; temperature?: number;
    timeoutMs?: number; signal?: AbortSignal; maxAttempts?: number; retry429BaseMs?: number;
  }): Promise<T>;
}
export interface CacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  stats(): Promise<{ entries: number; bytes: number; maxBytes: number }>;
  prune(): Promise<void>;
}

