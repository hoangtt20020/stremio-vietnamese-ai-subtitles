import path from 'node:path';

function integer(name: string, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  const value = Number.parseInt(process.env[name] ?? String(fallback), 10);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}
export interface AppConfig {
  port: number; geminiKey: string; translationModel: string; contextModel: string; repairModel: string;
  opensubtitlesKey: string; opensubtitlesUsername: string; opensubtitlesPassword: string;
  opensubtitlesUserAgent: string; accessKey: string; cacheDir: string; cacheTtlDays: number;
  cacheMaxBytes: number; translationConcurrency: number; maxActiveTranslations: number;
  geminiWindowMs: number; geminiWindowMaxCalls: number; geminiBurstThreshold: number;
  geminiBurstIntervalMs: number; geminiSafeIntervalMs: number; gemini429PauseMs: number;
  clientDeadlineMs: number; publicBaseUrl: string; missing: string[];
}
export function loadConfig(): AppConfig {
  const config: AppConfig = {
    port: integer('PORT', 7000, 1, 65535), geminiKey: process.env.GEMINI_API_KEY ?? '',
    translationModel: process.env.GEMINI_TRANSLATION_MODEL ?? process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite',
    contextModel: process.env.GEMINI_CONTEXT_MODEL ?? 'gemini-3.5-flash',
    repairModel: process.env.GEMINI_REPAIR_MODEL ?? process.env.GEMINI_CONTEXT_MODEL ?? 'gemini-3.5-flash',
    opensubtitlesKey: process.env.OPENSUBTITLES_API_KEY ?? '',
    opensubtitlesUsername: process.env.OPENSUBTITLES_USERNAME ?? '',
    opensubtitlesPassword: process.env.OPENSUBTITLES_PASSWORD ?? '',
    opensubtitlesUserAgent: process.env.OPENSUBTITLES_USER_AGENT ?? 'VietnameseAIStremio v2.0',
    accessKey: process.env.ADDON_ACCESS_KEY ?? '', cacheDir: path.resolve(process.env.CACHE_DIR ?? './cache'),
    cacheTtlDays: integer('CACHE_TTL_DAYS', 90, 1, 3650),
    cacheMaxBytes: integer('CACHE_MAX_MB', 350, 25, 450) * 1024 * 1024,
    translationConcurrency: integer('TRANSLATION_CONCURRENCY', 3, 1, 3),
    maxActiveTranslations: integer('MAX_ACTIVE_TRANSLATIONS', 1, 1, 1),
    geminiWindowMs: integer('GEMINI_RATE_WINDOW_MS', 60_000, 10_000, 120_000),
    geminiWindowMaxCalls: integer('GEMINI_RATE_MAX_CALLS', 12, 1, 13),
    geminiBurstThreshold: integer('GEMINI_BURST_THRESHOLD', 10, 1, 12),
    geminiBurstIntervalMs: integer('GEMINI_BURST_INTERVAL_MS', 1_750, 1_500, 2_000),
    geminiSafeIntervalMs: integer('GEMINI_SAFE_INTERVAL_MS', 4_100, 3_800, 4_100),
    gemini429PauseMs: integer('GEMINI_429_PAUSE_MS', 15_000, 10_000, 15_000),
    clientDeadlineMs: integer('CLIENT_DEADLINE_MS', 180_000, 30_000, 300_000),
    publicBaseUrl: (process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, ''), missing: [],
  };
  if (!config.geminiKey) config.missing.push('GEMINI_API_KEY');
  if (!config.opensubtitlesKey) config.missing.push('OPENSUBTITLES_API_KEY');
  if (!config.accessKey || config.accessKey.length < 16) config.missing.push('ADDON_ACCESS_KEY (minimum 16 characters)');
  return config;
}
