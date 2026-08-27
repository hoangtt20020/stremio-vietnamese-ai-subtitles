import type { MediaIdentity, SubtitleSource } from './types.js';

const API = 'https://api.opensubtitles.com/api/v1';
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const FALLBACK_TOKEN_LIFETIME_MS = 23 * 60 * 60_000;

interface LoginPayload { token?: string }

function tokenExpiry(token: string): number | null {
  try {
    const encoded = token.split('.')[1];
    if (!encoded) return null;
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch { return null; }
}

async function responseMessage(response: Response): Promise<string> {
  try {
    const payload = await response.clone().json() as { message?: unknown };
    return typeof payload.message === 'string' ? payload.message.slice(0, 160) : '';
  } catch { return ''; }
}

export class OpenSubtitlesAdapter {
  private token = '';
  private tokenExpiresAt = 0;
  private loginPromise: Promise<void> | null = null;

  constructor(private readonly options: {
    apiKey: string; userAgent: string; username?: string; password?: string; fetchImpl?: typeof fetch;
  }) {}

  private get fetchImpl(): typeof fetch { return this.options.fetchImpl ?? fetch; }
  private get hasCredentials(): boolean { return Boolean(this.options.username && this.options.password); }

  private headers(auth = true): Record<string, string> {
    const headers: Record<string, string> = {
      'Api-Key': this.options.apiKey, 'User-Agent': this.options.userAgent, Accept: 'application/json',
    };
    if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  private invalidateToken(): void { this.token = ''; this.tokenExpiresAt = 0; }

  private async login(force = false): Promise<void> {
    if (!this.hasCredentials) return;
    if (!force && this.token && Date.now() + TOKEN_REFRESH_MARGIN_MS < this.tokenExpiresAt) return;
    if (this.loginPromise) return this.loginPromise;
    this.loginPromise = (async () => {
      this.invalidateToken();
      const response = await this.fetchImpl(`${API}/login`, {
        method: 'POST', headers: { ...this.headers(false), 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: this.options.username, password: this.options.password }),
      });
      if (!response.ok) {
        const detail = await responseMessage(response);
        throw new Error(`OpenSubtitles login failed (${response.status})${detail ? `: ${detail}` : ''}`);
      }
      const token = ((await response.json()) as LoginPayload).token;
      if (!token) throw new Error('OpenSubtitles login did not return a token');
      this.token = token;
      this.tokenExpiresAt = tokenExpiry(token) ?? Date.now() + FALLBACK_TOKEN_LIFETIME_MS;
    })().finally(() => { this.loginPromise = null; });
    return this.loginPromise;
  }

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    await this.login();
    const send = (): Promise<Response> => this.fetchImpl(url, {
      ...init, headers: { ...this.headers(), ...(init.headers as Record<string, string> | undefined) },
    });
    let response = await send();
    if (this.hasCredentials && (response.status === 401 || response.status === 403)) {
      this.invalidateToken();
      await this.login(true);
      response = await send();
    }
    return response;
  }

  async search(media: MediaIdentity): Promise<SubtitleSource[]> {
    const params = new URLSearchParams({ languages: 'en', order_by: 'download_count', order_direction: 'desc' });
    if (media.imdbId) {
      const id = media.imdbId.replace(/^tt/, '');
      params.set(media.season && media.episode ? 'parent_imdb_id' : 'imdb_id', id);
    }
    if (media.season) params.set('season_number', String(media.season));
    if (media.episode) params.set('episode_number', String(media.episode));
    if (!media.imdbId && /^[a-f0-9]{16}$/i.test(media.movieHash ?? '')) params.set('moviehash', media.movieHash ?? '');
    const response = await this.request(`${API}/subtitles?${params}`);
    if (!response.ok) throw new Error(`OpenSubtitles search failed (${response.status})`);
    const payload = await response.json() as { data?: Array<{ attributes?: Record<string, unknown> }> };
    return (payload.data ?? []).flatMap((item) => {
      const attrs = item.attributes ?? {};
      const feature = (attrs.feature_details ?? {}) as Record<string, unknown>;
      const files = Array.isArray(attrs.files) ? attrs.files as Array<Record<string, unknown>> : [];
      return files.map((file) => ({
        fileId: Number(file.file_id), fileName: String(file.file_name ?? `subtitle-${file.file_id}.srt`),
        release: String(attrs.release ?? feature.movie_name ?? feature.title ?? ''),
        downloads: Number(attrs.download_count ?? 0), hearingImpaired: Boolean(attrs.hearing_impaired),
      })).filter(({ fileId }) => Number.isSafeInteger(fileId) && fileId > 0);
    });
  }

  async download(fileId: number): Promise<string> {
    const response = await this.request(`${API}/download`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_id: fileId, sub_format: 'srt' }),
    });
    if (!response.ok) {
      const detail = await responseMessage(response);
      throw new Error(`OpenSubtitles download link failed (${response.status})${detail ? `: ${detail}` : ''}`);
    }
    const link = ((await response.json()) as { link?: string }).link;
    if (!link) throw new Error('OpenSubtitles did not return a download link');
    const subtitle = await this.fetchImpl(link, { signal: AbortSignal.timeout(20_000) });
    if (!subtitle.ok) throw new Error(`Subtitle download failed (${subtitle.status})`);
    return subtitle.text();
  }
}

