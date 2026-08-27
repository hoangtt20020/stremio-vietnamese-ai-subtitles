import http, { type ServerResponse } from 'node:http';
import { URL } from 'node:url';
import type { AppConfig } from './config.js';
import type { CacheStore, MediaIdentity, TranslationProfile } from './types.js';
import { JobGate, SubtitleTranslationModule } from './translation.js';
import type { OpenSubtitlesAdapter } from './opensubtitles.js';

export const manifest = {
  id: 'community.vietnamese-ai-subtitles', version: '2.2.0', name: 'Vietnamese AI Subtitles v2',
  description: 'Phụ đề tiếng Việt theo ngữ cảnh: Cân bằng, Nhanh hoặc Tối đa',
  resources: [{ name: 'subtitles', types: ['movie', 'series'], idPrefixes: ['tt'] }],
  types: ['movie', 'series'], catalogs: [], behaviorHints: { configurable: false },
};

export function subtitleChoices(): Array<{ profile: TranslationProfile; label: string }> {
  return [
    { profile: 'balanced', label: '🇻🇳 AI Cân bằng · Khuyến nghị' },
    { profile: 'fast', label: '🇻🇳 AI Nhanh' },
    { profile: 'maximum', label: '🇻🇳 AI Tối đa' },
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
  return media;
}

export function createApp(deps: {
  config: AppConfig; opensubtitles: OpenSubtitlesAdapter; translator: SubtitleTranslationModule;
  cache: CacheStore; gate: JobGate; logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}): http.Server {
  const logger = deps.logger ?? console; const jobs = new Map<string, Promise<string>>();
  const basePath = `/${encodeURIComponent(deps.config.accessKey)}`;
  const activity: Record<string, unknown> = { lastSuccessAt: null, lastErrorAt: null, lastError: null, lastMetrics: null };

  async function sourceText(fileId: number): Promise<string> {
    const key = `source:v2:${fileId}`; const cached = await deps.cache.get(key);
    if (cached) return cached;
    const text = await deps.opensubtitles.download(fileId); await deps.cache.set(key, text); return text;
  }
  async function makeSubtitle(fileId: number, profile: TranslationProfile, media: MediaIdentity): Promise<string> {
    const jobKey = `${fileId}:${profile}`; const existing = jobs.get(jobKey); if (existing) return existing;
    const job = deps.gate.run(async () => {
      const source = await sourceText(fileId);
      const artifact = await deps.translator.translate({ sourceId: String(fileId), sourceText: source, media, profile });
      activity.lastSuccessAt = new Date().toISOString(); activity.lastError = null; activity.lastMetrics = artifact.metrics;
      logger.info('Translation complete', { fileId, requestedProfile: profile, effectiveProfile: artifact.effectiveProfile,
        cacheHit: artifact.cacheHit, totalMs: artifact.metrics.totalMs, modelCalls: artifact.metrics.modelCalls });
      return artifact.srt;
    }).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'Unknown error';
      activity.lastErrorAt = new Date().toISOString(); activity.lastError = message.slice(0, 160); throw error;
    }).finally(() => jobs.delete(jobKey));
    jobs.set(jobKey, job); return job;
  }

  function prefetchBalanced(fileId: number, media: MediaIdentity): void {
    const jobKey = `${fileId}:balanced`;
    if (jobs.has(jobKey)) return;

    const gate = deps.gate.status();
    if (gate.queued >= 1 || jobs.size >= gate.maximum + 1) {
      logger.info('Balanced prefetch skipped', { fileId, reason: 'queue-capacity' });
      return;
    }

    void makeSubtitle(fileId, 'balanced', media).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.warn('Balanced prefetch failed', { fileId, message: message.slice(0, 160) });
    });
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host || 'localhost'}`);
      if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS' }); return res.end(); }
      if (url.pathname === '/health') return json(res, 200, { ok: true, configured: !deps.config.missing.length,
        missing: deps.config.missing, profiles: ['balanced', 'fast', 'maximum'], models: {
          context: deps.config.contextModel, translation: deps.config.translationModel, repair: deps.config.repairModel },
        clientDeadlineMs: deps.config.clientDeadlineMs, cache: await deps.cache.stats(), jobs: deps.gate.status(), activity });
      if (url.pathname === '/') return json(res, 200, { name: manifest.name, status: 'online', version: manifest.version });
      if (!url.pathname.startsWith(`${basePath}/`)) return json(res, 404, { error: 'Not found' });
      if (deps.config.missing.length) return json(res, 503, { error: 'Server configuration is incomplete', missing: deps.config.missing });
      if (url.pathname === `${basePath}/manifest.json`) return json(res, 200, manifest);

      let match = url.pathname.match(new RegExp(`^${basePath}/subtitles/(movie|series)/([^/]+?)(?:/([^/]+))?\\.json$`));
      if (match?.[1] && match[2]) {
        const media = parseVideo(match[1], match[2], match[3]);
        const sources = (await deps.opensubtitles.search(media)).slice(0, 1);
        const origin = deps.config.publicBaseUrl || `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers['x-forwarded-host'] || req.headers.host}`;
        const subtitles = sources.flatMap((source) => {
          const title = source.release || source.fileName; const query = new URLSearchParams({ type: media.type, imdbId: media.imdbId, title });
          if (media.season) query.set('season', String(media.season)); if (media.episode) query.set('episode', String(media.episode));
          return subtitleChoices().map((choice) => ({ id: `vi-ai-v2-${choice.profile}-${source.fileId}`, lang: 'vie',
            label: choice.label, name: choice.label,
            url: `${origin}${basePath}/subtitle/${source.fileId}/${choice.profile}.srt?${query}&v=7` }));
        });
        json(res, 200, { subtitles });
        const defaultSource = sources[0];
        if (defaultSource) setImmediate(() => prefetchBalanced(defaultSource.fileId, media));
        return;
      }

      match = url.pathname.match(new RegExp(`^${basePath}/subtitle/(\\d+)(?:/(balanced|fast|maximum))?\\.srt$`));
      if (match?.[1]) {
        const profile = (match[2] ?? 'balanced') as TranslationProfile;
        const media: MediaIdentity = { type: url.searchParams.get('type') === 'series' ? 'series' : 'movie', imdbId: url.searchParams.get('imdbId') ?? '' };
        const season = Number(url.searchParams.get('season')); const episode = Number(url.searchParams.get('episode'));
        if (season) media.season = season; if (episode) media.episode = episode;
        const title = url.searchParams.get('title'); if (title) media.title = title;
        let srt: string; let cacheControl = 'public, max-age=2592000'; let subtitleStatus = 'ready';
        try {
          const result = await waitForClient(makeSubtitle(Number(match[1]), profile, media), deps.config.clientDeadlineMs);
          if (result === CLIENT_DEADLINE) {
            subtitleStatus = 'processing'; cacheControl = 'no-store';
            srt = [
              '1',
              '00:00:01,000 --> 00:00:15,000',
              '[AI] Đang dịch phụ đề Tiếng Việt... Vui lòng giữ phát hoặc chọn lại sau giây lát.',
              '',
              '2',
              '00:00:15,500 --> 00:00:30,000',
              '[AI] Tiến trình đang xử lý trên Railway. Phụ đề đầy đủ sẽ sẵn sàng ngay sau khi hoàn tất.',
              '',
            ].join('\n');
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
