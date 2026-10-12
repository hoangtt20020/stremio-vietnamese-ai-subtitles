import { createApp } from './app.js';
import { FileCacheAdapter } from './cache.js';
import { loadConfig } from './config.js';
import { GeminiModelAdapter } from './gemini.js';
import { OpenSubtitlesAdapter } from './opensubtitles.js';
import { JobGate, SubtitleTranslationModule } from './translation.js';

const config = loadConfig();
const cache = new FileCacheAdapter(config.cacheDir, config.cacheTtlDays, config.cacheMaxBytes);
const model = new GeminiModelAdapter(config.geminiKey, {
  windowMs: config.geminiWindowMs, maxCalls: config.geminiWindowMaxCalls,
  burstThreshold: config.geminiBurstThreshold, burstIntervalMs: config.geminiBurstIntervalMs,
  safeIntervalMs: config.geminiSafeIntervalMs, minimum429PauseMs: config.gemini429PauseMs,
});
const translator = new SubtitleTranslationModule({ model, cache, policy: {
  contextModel: config.contextModel, translationModel: config.translationModel,
  concurrency: config.translationConcurrency,
} });
const opensubtitles = new OpenSubtitlesAdapter({ apiKey: config.opensubtitlesKey, userAgent: config.opensubtitlesUserAgent,
  username: config.opensubtitlesUsername, password: config.opensubtitlesPassword });
const server = createApp({ config, opensubtitles, translator, cache, gate: new JobGate(config.maxActiveTranslations) });
server.listen(config.port, '0.0.0.0', () => {
  console.log(`Vietnamese AI Subtitles v2 listening on port ${config.port}`);
  if (config.missing.length) console.warn(`Missing configuration: ${config.missing.join(', ')}`);
  void cache.prune().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'unknown error';
    console.warn('Initial cache maintenance failed', message);
  });
});

let shutdownStarted = false;
function shutdown(signal: NodeJS.Signals): void {
  if (shutdownStarted) return;
  shutdownStarted = true;
  console.log('Graceful shutdown requested', { signal });
  const forced = setTimeout(() => {
    console.error('Graceful shutdown deadline exceeded');
    process.exit(1);
  }, 15_000);
  forced.unref();
  server.close((error) => {
    clearTimeout(forced);
    if (error) {
      console.error('HTTP server shutdown failed', error.message);
      process.exitCode = 1;
      return;
    }
    console.log('HTTP server stopped cleanly');
    process.exitCode = 0;
  });
}

process.once('SIGTERM', () => shutdown('SIGTERM'));
process.once('SIGINT', () => shutdown('SIGINT'));
