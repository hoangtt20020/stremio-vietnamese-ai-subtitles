import type { MediaIdentity, SubtitleSource } from './types.js';
const API = 'https://api.opensubtitles.com/api/v1';

export class OpenSubtitlesAdapter {
  private token = '';
  constructor(private readonly options: { apiKey: string; userAgent: string; username: string; password: string; fetchImpl?: typeof fetch }) {}
  private get fetchImpl(): typeof fetch { return this.options.fetchImpl ?? fetch; }
  private headers(auth = true): Record<string, string> {
    const headers: Record<string, string> = { 'Api-Key': this.options.apiKey, 'User-Agent': this.options.userAgent, Accept: 'application/json' };
    if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }
  private async login(): Promise<void> {
    if (!this.options.username || !this.options.password || this.token) return;
    const response = await this.fetchImpl(`${API}/login`, { method: 'POST', headers: { ...this.headers(false), 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: this.options.username, password: this.options.password }) });
    if (response.ok) this.token = ((await response.json()) as { token?: string }).token ?? '';
  }
  async search(media: MediaIdentity): Promise<SubtitleSource[]> {
    await this.login();
    const params = new URLSearchParams({ languages: 'en', order_by: 'download_count', order_direction: 'desc' });
    if (media.imdbId) {
      const id = media.imdbId.replace(/^tt/, '');
      params.set(media.season && media.episode ? 'parent_imdb_id' : 'imdb_id', id);
    }
    if (media.season) params.set('season_number', String(media.season));
    if (media.episode) params.set('episode_number', String(media.episode));
    if (!media.imdbId && /^[a-f0-9]{16}$/i.test(media.movieHash ?? '')) params.set('moviehash', media.movieHash ?? '');
    const response = await this.fetchImpl(`${API}/subtitles?${params}`, { headers: this.headers() });
    if (!response.ok) throw new Error(`OpenSubtitles search failed (${response.status})`);
    const payload = await response.json() as { data?: Array<{ attributes?: Record<string, any> }> };
    return (payload.data ?? []).flatMap((item) => {
      const attrs = item.attributes ?? {}; const feature = attrs.feature_details ?? {};
      return (attrs.files ?? []).map((file: Record<string, any>) => ({ fileId: Number(file.file_id),
        fileName: String(file.file_name ?? `subtitle-${file.file_id}.srt`),
        release: String(attrs.release ?? feature.movie_name ?? feature.title ?? ''),
        downloads: Number(attrs.download_count ?? 0), hearingImpaired: Boolean(attrs.hearing_impaired) }));
    });
  }
  async download(fileId: number): Promise<string> {
    await this.login();
    const response = await this.fetchImpl(`${API}/download`, { method: 'POST', headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ file_id: fileId, sub_format: 'srt' }) });
    if (!response.ok) throw new Error(`OpenSubtitles download link failed (${response.status})`);
    const link = ((await response.json()) as { link?: string }).link;
    if (!link) throw new Error('OpenSubtitles did not return a download link');
    const subtitle = await this.fetchImpl(link);
    if (!subtitle.ok) throw new Error(`Subtitle download failed (${subtitle.status})`);
    return subtitle.text();
  }
}
