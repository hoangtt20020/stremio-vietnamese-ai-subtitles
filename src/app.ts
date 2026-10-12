import http, { type ServerResponse } from 'node:http';
import crypto from 'node:crypto';
import { URL } from 'node:url';
import type { AppConfig } from './config.js';
import type { CacheStore, MediaIdentity, TranslationProfile } from './types.js';
import { JobGate, SubtitleTranslationModule } from './translation.js';
import type { OpenSubtitlesAdapter } from './opensubtitles.js';
import { DirectSubtitleAdapter } from './direct-subtitles.js';

const manifestBase = {
  version: '2.4.1',
  description: 'Phụ đề tiếng Việt AI tối ưu độ trễ: Cân bằng hoặc Nhanh',
  resources: [{ name: 'subtitles', types: ['movie', 'series'], idPrefixes: ['tt'] }],
  types: ['movie', 'series'], catalogs: [], behaviorHints: { configurable: false },
};

const profileNames: Record<TranslationProfile, string> = {
  balanced: 'Vietnamese AI · Cân bằng',
  fast: 'Vietnamese AI · Nhanh',
};

export function profileManifest(profile: TranslationProfile) {
  return { ...manifestBase, id: `community.vietnamese-ai-subtitles.${profile}`, name: profileNames[profile] };
}

// Keep the original installation URL as the recommended Balanced profile.
export const manifest = profileManifest('balanced');

export function subtitleChoices(): Array<{ profile: TranslationProfile; label: string }> {
  return [
    { profile: 'balanced', label: '🇻🇳 AI Cân bằng · Khuyến nghị' },
    { profile: 'fast', label: '🇻🇳 AI Nhanh' },
  ];
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

const CLIENT_DEADLINE = Symbol('client-deadline');

async function waitForClient<T>(job: Promise<T>, timeoutMs: number): Promise<T | typeof CLIENT_DEADLINE> {
  let timer: NodeJS.Timeout | null = null;
  const deadline = new Promise<typeof CLIENT_DEADLINE>((resolve) => {
    timer = setTimeout(() => resolve(CLIENT_DEADLINE), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([job, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function parseVideo(type: string, id: string, extra = ''): MediaIdentity {
  const decoded = decodeURIComponent(extra); const params = new URLSearchParams(decoded);
  const routeText = decodeURIComponent(`${id}/${extra}`);
  const videoId = params.get('videoId') || routeText.match(/tt\d+(?::\d+:\d+)?/)?.[0] || '';
  const match = videoId.match(/^(tt\d+)(?::(\d+):(\d+))?$/);
  const media: MediaIdentity = { type: type === 'series' ? 'series' : 'movie', imdbId: match?.[1] ?? '' };
  if (match?.[2]) media.season = Number(match[2]);
  if (match?.[3]) media.episode = Number(match[3]);
  const movieHash = /^[a-f0-9]{16}$/i.test(id) ? id : params.get('videoHash');
  if (movieHash) media.movieHash = movieHash;
  const movieByteSize = params.get('videoSize'); if (movieByteSize) media.movieByteSize = movieByteSize;
  const filename = params.get('filename'); if (filename) media.filename = filename;
  const explicitEnglishUrl = params.get('englishSubtitleUrl') ?? params.get('english_subtitle_url');
  const genericUrl = params.get('subtitleUrl') ?? params.get('subtitle_url');
  const genericLanguage = (params.get('subtitleLang') ?? params.get('subtitle_lang') ?? '').toLowerCase();
  const englishUrl = explicitEnglishUrl ?? (['en', 'eng', 'english'].includes(genericLanguage) ? genericUrl : null);
  if (englishUrl) media.englishSubtitleUrl = englishUrl;
  return media;
}

interface SourceReference { id: string; title: string }

export function createApp(deps: {
  config: AppConfig; opensubtitles: OpenSubtitlesAdapter; translator: SubtitleTranslationModule;
  cache: CacheStore; gate: JobGate; directSubtitles?: DirectSubtitleAdapter;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}): http.Server {
  const logger = deps.logger ?? console;
  const jobs = new Map<string, { profile: TranslationProfile; promise: Promise<string> }>();
  const prefetchTimers = new Map<string, NodeJS.Timeout>();
  const directSubtitles = deps.directSubtitles ?? new DirectSubtitleAdapter();
  const basePath = `/${encodeURIComponent(deps.config.accessKey)}`;
  const activity: Record<string, unknown> = { lastSuccessAt: null, lastErrorAt: null, lastError: null, lastMetrics: null };

  function directCacheKey(sourceId: string): string { return `source:v2:${sourceId}`; }

  async function sourceText(sourceId: string): Promise<string> {
    const key = directCacheKey(sourceId); const cached = await deps.cache.get(key);
    if (cached) return cached;
    if (sourceId.startsWith('direct-')) throw new Error('Direct subtitle source expired before translation');
    const fileId = Number(sourceId.replace(/^os-/, ''));
    if (!Number.isSafeInteger(fileId) || fileId <= 0) throw new Error('Invalid subtitle source identifier');
    const text = await deps.opensubtitles.download(fileId); await deps.cache.set(key, text); return text;
  }
  async function prepareDirectSource(media: MediaIdentity): Promise<SourceReference | null> {
    if (!media.englishSubtitleUrl) return null;
    const id = `direct-${crypto.createHash('sha256').update(media.englishSubtitleUrl).digest('hex').slice(0, 32)}`;
    const key = directCacheKey(id);
    if (!(await deps.cache.get(key))) {
      const text = await directSubtitles.download(media.englishSubtitleUrl);
      await deps.cache.set(key, text);
    }
    return { id, title: media.filename ? `${media.filename} · English stream subtitle` : 'English stream subtitle' };
  }

  async function resolveSources(media: MediaIdentity): Promise<SourceReference[]> {
    if (media.englishSubtitleUrl) {
      try {
        const direct = await prepareDirectSource(media);
        if (direct) return [direct];
      } catch (error) {
        const message = error instanceof Error ? error.message : 'unknown error';
        logger.warn('Direct English subtitle unavailable; falling back to OpenSubtitles', message.slice(0, 160));
      }
    }
    return (await deps.opensubtitles.search(media)).slice(0, 1).map((source) => ({
      id: String(source.fileId), title: source.release || source.fileName,
    }));
  }

  function cancelPrefetch(sourceId: string): void {
    const timer = prefetchTimers.get(sourceId);
    if (timer) clearTimeout(timer);
    prefetchTimers.delete(sourceId);
  }

  async function makeSubtitle(sourceId: string, profile: TranslationProfile, media: MediaIdentity,
    reason: 'selected' | 'prefetch'): Promise<string> {
    if (reason === 'selected') cancelPrefetch(sourceId);
    const existing = jobs.get(sourceId);
    if (existing) {
      logger.info('Translation job coalesced', {
        sourceId, requestedProfile: profile, runningProfile: existing.profile,
      });
      return existing.promise;
    }
    const job = deps.gate.run(async () => {
      const source = await sourceText(sourceId);
      const artifact = await deps.translator.translate({ sourceId, sourceText: source, media, profile });
      activity.lastSuccessAt = new Date().toISOString(); activity.lastError = null; activity.lastMetrics = artifact.metrics;
      logger.info('Translation complete', { sourceId, requestedProfile: profile, effectiveProfile: artifact.effectiveProfile,
        cacheHit: artifact.cacheHit, totalMs: artifact.metrics.totalMs, chunks: artifact.metrics.chunks,
        modelCalls: artifact.metrics.modelCalls, translationCalls: artifact.metrics.translationCalls,
        recoveryCalls: artifact.metrics.recoveryCalls, repairCalls: artifact.metrics.repairCalls,
        failedChunks: artifact.metrics.failedChunks, fallbackReason: artifact.metrics.fallbackReason ?? null });
      return artifact.srt;
    }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'Unknown error';
      activity.lastErrorAt = new Date().toISOString(); activity.lastError = message.slice(0, 160); throw error;
    }).finally(() => {
      if (jobs.get(sourceId)?.promise === job) jobs.delete(sourceId);
    });
    jobs.set(sourceId, { profile, promise: job });
    return job;
  }

  function scheduleBalancedPrefetch(sourceId: string, media: MediaIdentity): void {
    if (jobs.has(sourceId) || prefetchTimers.has(sourceId)) return;
    const timer = setTimeout(() => {
      prefetchTimers.delete(sourceId);
      const gate = deps.gate.status();
      if (jobs.has(sourceId) || gate.active > 0 || gate.queued > 0) {
        logger.info('Balanced prefetch skipped', { sourceId, reason: 'queue-capacity' });
        return;
      }
      void makeSubtitle(sourceId, 'balanced', media, 'prefetch').catch((error: unknown) => {
        const message = error instanceof Error ? error.message : 'Unknown error';
        logger.warn('Balanced prefetch failed', { sourceId, message: message.slice(0, 160) });
      });
    }, deps.config.prefetchDelayMs);
    timer.unref();
    prefetchTimers.set(sourceId, timer);
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host || 'localhost'}`);
      if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS' }); return res.end(); }
      if (url.pathname === '/health') return json(res, 200, { ok: true, configured: !deps.config.missing.length,
        missing: deps.config.missing, profiles: ['balanced', 'fast'], models: {
          context: deps.config.contextModel, translation: deps.config.translationModel },
        clientDeadlineMs: deps.config.clientDeadlineMs, cache: await deps.cache.stats(), jobs: deps.gate.status(), activity });
      if (url.pathname === '/') return json(res, 200, { name: manifest.name, status: 'online', version: manifest.version });
      if (!url.pathname.startsWith(`${basePath}/`)) return json(res, 404, { error: 'Not found' });
      if (deps.config.missing.length) return json(res, 503, { error: 'Server configuration is incomplete', missing: deps.config.missing });
      if (url.pathname === `${basePath}/manifest.json`) return json(res, 200, manifest);
      const profileManifestMatch = url.pathname.match(new RegExp(`^${basePath}/(fast)/manifest\\.json$`));
      if (profileManifestMatch?.[1]) return json(res, 200, profileManifest(profileManifestMatch[1] as TranslationProfile));

      let match = url.pathname.match(new RegExp(`^${basePath}/(?:(fast)/)?subtitles/(movie|series)/([^/]+?)(?:/([^/]+))?\\.json$`));
      if (match?.[2] && match[3]) {
        const selectedProfile = (match[1] ?? 'balanced') as TranslationProfile;
        const media = parseVideo(match[2], match[3], match[4]);
        const sources = await resolveSources(media);
        const origin = deps.config.publicBaseUrl || `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers['x-forwarded-host'] || req.headers.host}`;
        const subtitles = sources.flatMap((source) => {
          const title = source.title; const query = new URLSearchParams({ type: media.type, imdbId: media.imdbId, title });
          if (media.season) query.set('season', String(media.season)); if (media.episode) query.set('episode', String(media.episode));
          const choice = subtitleChoices().find((item) => item.profile === selectedProfile)!;
          return [{ id: `vi-ai-v2-${choice.profile}-${source.id}`, lang: 'vie', label: choice.label, name: choice.label,
            url: `${origin}${basePath}/subtitle/${source.id}/${choice.profile}.srt?${query}&v=10` }];
        });
        json(res, 200, { subtitles });
        const defaultSource = sources[0];
        if (selectedProfile === 'balanced' && defaultSource) scheduleBalancedPrefetch(defaultSource.id, media);
        return;
      }

      match = url.pathname.match(new RegExp(`^${basePath}/subtitle/([a-z0-9-]+)(?:/(balanced|fast))?\\.srt$`));
      if (match?.[1]) {
        const profile = (match[2] ?? 'balanced') as TranslationProfile;
        const media: MediaIdentity = { type: url.searchParams.get('type') === 'series' ? 'series' : 'movie', imdbId: url.searchParams.get('imdbId') ?? '' };
        const season = Number(url.searchParams.get('season')); const episode = Number(url.searchParams.get('episode'));
        if (season) media.season = season; if (episode) media.episode = episode;
        const title = url.searchParams.get('title'); if (title) media.title = title;
        let srt: string; let cacheControl = 'public, max-age=2592000'; let subtitleStatus = 'ready';
        try {
          const result = await waitForClient(makeSubtitle(match[1], profile, media, 'selected'), deps.config.clientDeadlineMs);
          if (result === CLIENT_DEADLINE) {
            subtitleStatus = 'timeout'; cacheControl = 'no-store';
            srt = '1\n00:00:01,000 --> 00:00:15,000\n[AI] Quá trình dịch vượt quá thời gian chờ an toàn. Job vẫn tiếp tục chạy nền.\n';
          } else {
            srt = result;
          }
        }
        catch (error) {
          subtitleStatus = 'error';
          logger.error('Subtitle generation failed', error instanceof Error ? error.message : 'unknown'); cacheControl = 'no-store';
          const message = error instanceof Error && /429/.test(error.message)
            ? 'Gemini đang tạm giới hạn tốc độ. Vui lòng chọn AI Nhanh hoặc thử lại sau.'
            : 'Không thể tạo phụ đề AI. Vui lòng thử lại sau.';
          srt = `1\n00:00:00,000 --> 00:00:12,000\n${message}\n`;
        }
        res.writeHead(200, { 'Content-Type': 'application/x-subrip; charset=utf-8', 'Access-Control-Allow-Origin': '*',
          'Cache-Control': cacheControl, 'X-Subtitle-Status': subtitleStatus });
        return res.end(srt);
      }
      return json(res, 404, { error: 'Not found' });
    } catch (error) {
      logger.error('Request failed', error instanceof Error ? error.message : 'unknown');
      return json(res, 502, { error: 'Upstream request failed' });
    }
  });
}
