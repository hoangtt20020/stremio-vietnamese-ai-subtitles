import http from 'node:http';
import { URL } from 'node:url';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

// ---- src/config.js ----
function integer(name, fallback, min = 1, max = 100) {
  const value = Number.parseInt(process.env[name] ?? String(fallback), 10);
  return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

const config = {
  port: integer('PORT', 7000, 1, 65535),
  geminiKey: process.env.GEMINI_API_KEY ?? '',
  geminiModel: process.env.GEMINI_MODEL ?? 'gemini-3.1-flash-lite',
  opensubtitlesKey: process.env.OPENSUBTITLES_API_KEY ?? '',
  opensubtitlesUsername: process.env.OPENSUBTITLES_USERNAME ?? '',
  opensubtitlesPassword: process.env.OPENSUBTITLES_PASSWORD ?? '',
  opensubtitlesUserAgent: process.env.OPENSUBTITLES_USER_AGENT ?? 'VietnameseAIStremio v1.0',
  accessKey: process.env.ADDON_ACCESS_KEY ?? '',
  cacheDir: path.resolve(process.env.CACHE_DIR ?? './cache'),
  cacheTtlDays: integer('CACHE_TTL_DAYS', 90, 1, 3650),
  maxSourceResults: integer('MAX_SOURCE_RESULTS', 3, 1, 10),
  translationConcurrency: integer('TRANSLATION_CONCURRENCY', 2, 1, 6),
  publicBaseUrl: (process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, ''),
};

function validateConfig() {
  const missing = [];
  if (!config.geminiKey) missing.push('GEMINI_API_KEY');
  if (!config.opensubtitlesKey) missing.push('OPENSUBTITLES_API_KEY');
  if (!config.accessKey || config.accessKey.length < 16) missing.push('ADDON_ACCESS_KEY (minimum 16 characters)');
  return missing;
}

// ---- src/srt.js ----
function normalizeSrt(input) {
  const text = String(input).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  const blocks = text.split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    const timeIndex = lines.findIndex((line) => /\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(line));
    if (timeIndex < 0) continue;
    const timing = lines[timeIndex].replace(/(\d{2}:\d{2}:\d{2})\.(\d{3})/g, '$1,$2').trim();
    const body = lines.slice(timeIndex + 1).join('\n').trim();
    if (body) cues.push({ timing, text: body });
  }
  if (!cues.length) throw new Error('The downloaded subtitle is not valid SRT');
  return cues;
}

function serializeSrt(cues) {
  return cues.map((cue, index) => `${index + 1}\n${cue.timing}\n${cue.text.trim()}`).join('\n\n') + '\n';
}

function chunkCues(cues, maxChars = 12000) {
  const chunks = [];
  let current = [];
  let size = 0;
  for (const cue of cues) {
    const cost = cue.text.length + 30;
    if (current.length && size + cost > maxChars) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(cue);
    size += cost;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

// ---- src/opensubtitles.js ----
const API = 'https://api.opensubtitles.com/api/v1';

class OpenSubtitlesClient {
  constructor({ apiKey, userAgent, username = '', password = '', fetchImpl = fetch }) {
    this.apiKey = apiKey;
    this.userAgent = userAgent;
    this.username = username;
    this.password = password;
    this.fetch = fetchImpl;
    this.token = '';
  }

  headers(auth = true) {
    const headers = { 'Api-Key': this.apiKey, 'User-Agent': this.userAgent, Accept: 'application/json' };
    if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  async login() {
    if (!this.username || !this.password || this.token) return;
    const response = await this.fetch(`${API}/login`, {
      method: 'POST', headers: { ...this.headers(false), 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: this.username, password: this.password }),
    });
    if (response.ok) this.token = (await response.json()).token ?? '';
  }

  async search({ imdbId, season, episode, movieHash, movieByteSize, query }) {
    await this.login();
    const params = new URLSearchParams({ languages: 'en', order_by: 'download_count', order_direction: 'desc' });
    if (imdbId) {
      const numericImdbId = imdbId.replace(/^tt/, '');
      if (season && episode) params.set('parent_imdb_id', numericImdbId);
      else params.set('imdb_id', numericImdbId);
    }
    if (season) params.set('season_number', String(season));
    if (episode) params.set('episode_number', String(episode));
    // OpenSubtitles combines supplied filters. A Stremio torrent hash often
    // has no exact match even when the episode has English subtitles. Prefer
    // IMDb + season/episode, and only use hash matching without an IMDb id.
    if (!imdbId && /^[a-f0-9]{16}$/i.test(movieHash ?? '')) {
      params.set('moviehash', movieHash);
      if (movieByteSize && /^\d+$/.test(String(movieByteSize))) {
        params.set('moviebytesize', String(movieByteSize));
      }
    }
    if (!imdbId && query) params.set('query', query);
    const response = await this.fetch(`${API}/subtitles?${params}`, { headers: this.headers() });
    if (!response.ok) throw new Error(`OpenSubtitles search failed (${response.status})`);
    const payload = await response.json();
    return (payload.data ?? []).flatMap((item) => {
      const attrs = item.attributes ?? {};
      return (attrs.files ?? []).map((file) => ({
        fileId: file.file_id,
        fileName: file.file_name ?? `subtitle-${file.file_id}.srt`,
        release: attrs.release ?? attrs.feature_details?.title ?? '',
        downloads: attrs.download_count ?? 0,
        hearingImpaired: Boolean(attrs.hearing_impaired),
      }));
    });
  }

  async download(fileId) {
    await this.login();
    const response = await this.fetch(`${API}/download`, {
      method: 'POST', headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_id: Number(fileId), sub_format: 'srt' }),
    });
    if (!response.ok) throw new Error(`OpenSubtitles download link failed (${response.status})`);
    const { link } = await response.json();
    if (!link) throw new Error('OpenSubtitles did not return a download link');
    const subtitle = await this.fetch(link);
    if (!subtitle.ok) throw new Error(`Subtitle download failed (${subtitle.status})`);
    return subtitle.text();
  }
}

// ---- src/gemini.js ----
class GeminiTranslator {
  constructor({ apiKey, model, concurrency = 1, fetchImpl = fetch, requestIntervalMs = 7000 }) {
    this.apiKey = apiKey;
    this.model = model;
    this.concurrency = concurrency;
    this.fetch = fetchImpl;
    this.requestIntervalMs = requestIntervalMs;
    this.nextRequestAt = 0;
  }

  async translate(cues, { cache, cachePrefix = '' } = {}) {
    const chunks = chunkCues(cues, 6000);
    const output = new Array(chunks.length);
    for (let index = 0; index < chunks.length; index += 1) {
      const chunkKey = `${cachePrefix}:chunk-v2:${index}`;
      const cached = cache ? await cache.get(chunkKey) : null;
      if (cached) {
        try {
          const texts = JSON.parse(cached);
          if (Array.isArray(texts) && texts.length === chunks[index].length) {
            output[index] = chunks[index].map((cue, cueIndex) => ({ ...cue, text: texts[cueIndex] }));
            continue;
          }
        } catch { /* Ignore an invalid partial cache entry. */ }
      }
      output[index] = await this.translateChunkWithRetry(chunks[index]);
      if (cache) await cache.set(chunkKey, JSON.stringify(output[index].map((cue) => cue.text)));
    }
    return output.flat();
  }

  async waitForRateSlot() {
    const waitMs = Math.max(0, this.nextRequestAt - Date.now());
    if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
    this.nextRequestAt = Date.now() + this.requestIntervalMs;
  }

  async translateChunkWithRetry(cues) {
    let lastError;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await this.waitForRateSlot();
      try {
        return await this.translateChunk(cues);
      } catch (error) {
        lastError = error;
        const retryableResponse = /\((429|500|502|503|504)\)/.test(error.message);
        const retryablePayload = /^Gemini returned (incomplete subtitles|invalid JSON)/.test(error.message);
        if ((!retryableResponse && !retryablePayload) || attempt === 3) throw error;
        const retryMs = /\(429\)/.test(error.message) ? 15000 * (attempt + 1) : 5000 * (attempt + 1);
        await new Promise((resolve) => setTimeout(resolve, retryMs));
      }
    }
    throw lastError;
  }

  extractTranslations(parsed, expected) {
    let values = Array.isArray(parsed)
      ? parsed
      : parsed?.translations ?? parsed?.subtitles ?? parsed?.results ?? parsed?.items;
    if (!Array.isArray(values) || values.length !== expected) return [];

    const indexed = values.every((value) => value && typeof value === 'object' && Number.isInteger(value.index));
    if (indexed) {
      const byIndex = new Map();
      for (const value of values) {
        if (value.index < 0 || value.index >= expected || byIndex.has(value.index)) return [];
        const text = String(value.text ?? value.translation ?? value.vietnamese ?? value.value ?? '').trim();
        if (!text) return [];
        byIndex.set(value.index, text);
      }
      return Array.from({ length: expected }, (_, index) => byIndex.get(index) ?? '');
    }

    return values.map((value) => {
      if (typeof value === 'string' || typeof value === 'number') return String(value).trim();
      if (!value || typeof value !== 'object') return '';
      return String(value.text ?? value.translation ?? value.vietnamese ?? value.value ?? '').trim();
    });
  }

  async translateChunk(cues) {
    const source = cues.map((cue, index) => ({ index, text: cue.text }));
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const response = await this.fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: [
          'Translate these English subtitle cues into natural Vietnamese.',
          'Preserve meaning, tone, speaker labels, HTML/italic tags, and line breaks where practical.',
          'Do not add explanations. Return exactly one translated string for every input index.',
          JSON.stringify(source),
        ].join('\n') }] }],
        generationConfig: {
          temperature: 0.2,
          responseMimeType: 'application/json',
          responseJsonSchema: {
            type: 'array', minItems: cues.length, maxItems: cues.length,
            items: {
              type: 'object', required: ['index', 'text'],
              properties: { index: { type: 'integer' }, text: { type: 'string' } },
            },
          },
        },
      }),
      signal: AbortSignal.timeout(90000),
    });
    if (!response.ok) throw new Error(`Gemini translation failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
    const payload = await response.json();
    const raw = payload.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('') ?? '';
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    let parsed;
    try { parsed = JSON.parse(cleaned); }
    catch (error) { throw new Error(`Gemini returned invalid JSON: ${error.message}`); }
    const translated = this.extractTranslations(parsed, cues.length);
    if (translated.length !== cues.length || translated.some((text) => !text)) {
      throw new Error(`Gemini returned incomplete subtitles (${translated.filter(Boolean).length}/${cues.length})`);
    }
    return cues.map((cue, index) => ({ ...cue, text: translated[index] }));
  }
}

// ---- src/cache.js ----
class FileCache {
  constructor(directory, ttlDays = 90) {
    this.directory = directory;
    this.ttlMs = ttlDays * 86400000;
  }

  key(value) { return crypto.createHash('sha256').update(String(value)).digest('hex'); }
  file(value) { return path.join(this.directory, `${this.key(value)}.srt`); }

  async get(value) {
    const file = this.file(value);
    try {
      const stat = await fs.stat(file);
      if (Date.now() - stat.mtimeMs > this.ttlMs) return null;
      return await fs.readFile(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async set(value, content) {
    await fs.mkdir(this.directory, { recursive: true });
    const file = this.file(value);
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temporary, content, 'utf8');
    await fs.rename(temporary, file);
  }

  async stats() {
    try {
      const entries = await fs.readdir(this.directory, { withFileTypes: true });
      const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.srt'));
      const sizes = await Promise.all(files.map(async (entry) => (await fs.stat(path.join(this.directory, entry.name))).size));
      return { directory: this.directory, entries: files.length, bytes: sizes.reduce((sum, size) => sum + size, 0) };
    } catch (error) {
      if (error.code === 'ENOENT') return { directory: this.directory, entries: 0, bytes: 0 };
      throw error;
    }
  }
}

// ---- src/app.js ----
const manifest = {
  id: 'community.vietnamese-ai-subtitles',
  version: '1.0.0',
  name: 'Vietnamese AI Subtitles',
  description: 'Phụ đề tiếng Việt dịch bằng AI, tối ưu cho Android TV',
  resources: [{ name: 'subtitles', types: ['movie', 'series'], idPrefixes: ['tt'] }],
  types: ['movie', 'series'],
  catalogs: [],
  behaviorHints: { configurable: false },
};

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function parseVideo({ type, id, extra }) {
  const decoded = decodeURIComponent(extra ?? '');
  const params = new URLSearchParams(decoded);
  // Android can put the IMDb id in the path segment while using the torrent
  // hash as Stremio's effective id. Extract the IMDb token from the complete
  // route instead of assuming it is always exactly `id`.
  const routeText = decodeURIComponent(`${id}/${extra ?? ''}`);
  const videoId = params.get('videoId') || routeText.match(/tt\d+(?::\d+:\d+)?/)?.[0] || '';
  const match = videoId.match(/^(tt\d+)(?::(\d+):(\d+))?$/);
  return {
    type, imdbId: match?.[1] ?? '', season: match?.[2] ?? '', episode: match?.[3] ?? '',
    movieHash: /^[a-f0-9]{16}$/i.test(id) ? id : params.get('videoHash') ?? '',
    movieByteSize: params.get('videoSize') ?? '', filename: params.get('filename') ?? '',
  };
}

function createApp({ config, opensubtitles, translator, cache, logger = console }) {
  const jobs = new Map();
  const basePath = `/${encodeURIComponent(config.accessKey)}`;
  const activity = { lastSuccessAt: null, lastErrorAt: null, lastError: null };

  async function sourcesFor(video) {
    const results = await opensubtitles.search(video);
    // Use only the best English source. Multiple candidates previously caused
    // duplicate full-episode translations and multiplied quota consumption.
    const sources = results.slice(0, 1);
    logger.info(`Subtitle sources: ${sources.length} for ${video.imdbId || video.movieHash}${video.season ? ` S${video.season}E${video.episode}` : ''}`);
    return sources;
  }

  async function makeSubtitle(fileId) {
    const cacheKey = `v2:${config.geminiModel}:${fileId}`;
    const existing = await cache.get(cacheKey);
    if (existing) {
      logger.info(`Translation cache hit: file ${fileId}`);
      return existing;
    }
    if (jobs.has(cacheKey)) return jobs.get(cacheKey);
    const job = (async () => {
      const english = await opensubtitles.download(fileId);
      const cues = normalizeSrt(english);
      const translated = await translator.translate(cues, { cache, cachePrefix: cacheKey });
      const srt = serializeSrt(translated);
      await cache.set(cacheKey, srt);
      activity.lastSuccessAt = new Date().toISOString();
      activity.lastError = null;
      logger.info(`Translation complete: file ${fileId}, ${cues.length} cues`);
      return srt;
    })().catch((error) => {
      activity.lastErrorAt = new Date().toISOString();
      activity.lastError = error.message.slice(0, 200);
      throw error;
    }).finally(() => jobs.delete(cacheKey));
    jobs.set(cacheKey, job);
    return job;
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS' });
        return res.end();
      }
      if (url.pathname === '/health') {
        const cacheStats = typeof cache.stats === 'function' ? await cache.stats() : null;
        return json(res, 200, {
          ok: true, configured: !config.missing?.length, missing: config.missing ?? [],
          model: config.geminiModel, cache: cacheStats, activeJobs: jobs.size, activity,
        });
      }
      if (url.pathname === '/') return json(res, 200, { name: manifest.name, status: 'online' });
      if (!url.pathname.startsWith(`${basePath}/`)) return json(res, 404, { error: 'Not found' });
      if (config.missing?.length) return json(res, 503, { error: 'Server configuration is incomplete', missing: config.missing });
      if (url.pathname === `${basePath}/manifest.json`) return json(res, 200, manifest);

      let match = url.pathname.match(new RegExp(`^${basePath}/subtitles/(movie|series)/([^/]+?)(?:/([^/]+))?\\.json$`));
      if (match) {
        const video = parseVideo({ type: match[1], id: match[2], extra: match[3] });
        const sources = await sourcesFor(video);
        const origin = config.publicBaseUrl || `${req.headers['x-forwarded-proto'] || 'http'}://${req.headers['x-forwarded-host'] || req.headers.host}`;
        const subtitles = sources.map((source) => ({
          id: `vi-ai-${source.fileId}`,
          lang: 'vie',
          // Version the public URL so Stremio does not reuse an earlier cached
          // error/fallback file after the backend has been fixed.
          url: `${origin}${basePath}/subtitle/${source.fileId}.srt?v=5`,
          name: 'Tiếng Việt (AI)',
        }));
        // Warm only the best match. Translating every candidate at once quickly
        // exhausts Gemini's per-project quota and duplicates work the user may
        // never select.
        if (sources[0]) makeSubtitle(sources[0].fileId).catch((error) => logger.error('Pretranslation failed:', error.message));
        return json(res, 200, { subtitles });
      }

      match = url.pathname.match(new RegExp(`^${basePath}/subtitle/(\\d+)\\.srt$`));
      if (match) {
        let srt;
        let cacheControl = 'public, max-age=2592000';
        try {
          srt = await makeSubtitle(match[1]);
        } catch (error) {
          logger.error(error);
          cacheControl = 'no-store';
          // Stremio's local server can crash when a subtitle URL returns a JSON
          // error body. Always return valid SRT so the player remains stable and
          // shows an actionable message instead.
          const reason = /429/.test(error.message)
            ? 'Gemini đang tạm giới hạn tốc độ. Addon đã lưu phần dịch hoàn thành; vui lòng thử lại sau vài phút.'
            : 'Không thể tạo phụ đề AI. Vui lòng thử lại sau.';
          srt = `1\n00:00:00,000 --> 00:00:12,000\n${reason}\n`;
        }
        res.writeHead(200, { 'Content-Type': 'application/x-subrip; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': cacheControl });
        return res.end(srt);
      }
      return json(res, 404, { error: 'Not found' });
    } catch (error) {
      logger.error(error);
      return json(res, 502, { error: error.message });
    }
  });
}

// ---- src/server.js ----
config.missing = validateConfig();
const opensubtitles = new OpenSubtitlesClient({
  apiKey: config.opensubtitlesKey,
  userAgent: config.opensubtitlesUserAgent,
  username: config.opensubtitlesUsername,
  password: config.opensubtitlesPassword,
});
const translator = new GeminiTranslator({ apiKey: config.geminiKey, model: config.geminiModel, concurrency: config.translationConcurrency });
const cache = new FileCache(config.cacheDir, config.cacheTtlDays);
const server = createApp({ config, opensubtitles, translator, cache });

server.listen(config.port, '0.0.0.0', () => {
  console.log(`Vietnamese AI Subtitle addon listening on port ${config.port}`);
  if (config.missing.length) console.warn(`Missing configuration: ${config.missing.join(', ')}`);
});
