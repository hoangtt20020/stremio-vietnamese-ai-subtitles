import dns from 'node:dns/promises';
import net from 'node:net';

const MAX_SUBTITLE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 3;

function isPrivateIpv4(address: string): boolean {
  const octets = address.split('.').map(Number);
  const first = octets[0] ?? -1; const second = octets[1] ?? -1;
  return first === 10 || first === 127 || first === 0 ||
    (first === 169 && second === 254) || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) || first >= 224;
}

function isPrivateIpv6(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0] ?? '';
  return normalized === '::' || normalized === '::1' || normalized.startsWith('fc') ||
    normalized.startsWith('fd') || normalized.startsWith('fe8') || normalized.startsWith('fe9') ||
    normalized.startsWith('fea') || normalized.startsWith('feb');
}

export function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return !isPrivateIpv4(address);
  if (family === 6) return !isPrivateIpv6(address);
  return false;
}

export function normalizeSubtitle(text: string): string {
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!/^WEBVTT(?:\s|$)/i.test(source)) return source.trimEnd() + '\n';
  const lines = source.split('\n'); const output: string[] = []; let cue = 1; let index = 1;
  while (index < lines.length) {
    while (index < lines.length && !(lines[index] ?? '').trim()) index += 1;
    if (index >= lines.length) break;
    let timing = (lines[index] ?? '').trim();
    if (!timing.includes('-->')) { index += 1; timing = (lines[index] ?? '').trim(); }
    if (!timing.includes('-->')) {
      while (index < lines.length && (lines[index] ?? '').trim()) index += 1;
      continue;
    }
    const match = timing.match(/^(\d{2}:)?\d{2}:\d{2}\.\d{3}\s+-->\s+(\d{2}:)?\d{2}:\d{2}\.\d{3}/);
    if (!match) { index += 1; continue; }
    output.push(String(cue++), match[0].replace(/\./g, ',')); index += 1;
    while (index < lines.length && (lines[index] ?? '').trim()) output.push(lines[index++] ?? '');
    output.push('');
  }
  if (!output.length) throw new Error('Remote subtitle is not valid WebVTT');
  return output.join('\n').trimEnd() + '\n';
}

export class DirectSubtitleAdapter {
  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly lookup: typeof dns.lookup = dns.lookup,
  ) {}

  private async validateUrl(url: URL): Promise<void> {
    if (url.protocol !== 'https:') throw new Error('Remote subtitle URL must use HTTPS');
    if (url.username || url.password) throw new Error('Remote subtitle URL must not contain credentials');
    const host = url.hostname.toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
      throw new Error('Remote subtitle host is not public');
    }
    if (net.isIP(host)) {
      if (!isPublicAddress(host)) throw new Error('Remote subtitle host is not public');
      return;
    }
    const addresses = await this.lookup(host, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
      throw new Error('Remote subtitle host resolved to a non-public address');
    }
  }

  async download(rawUrl: string): Promise<string> {
    let current = new URL(rawUrl);
    for (let redirect = 0; redirect <= MAX_REDIRECTS; redirect += 1) {
      await this.validateUrl(current);
      const response = await this.fetchImpl(current, {
        redirect: 'manual', signal: AbortSignal.timeout(20_000),
        headers: { Accept: 'application/x-subrip,text/vtt,text/plain;q=0.9,*/*;q=0.1' },
      });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location || redirect === MAX_REDIRECTS) throw new Error('Remote subtitle redirect is invalid');
        current = new URL(location, current); continue;
      }
      if (!response.ok) throw new Error(`Remote subtitle download failed (${response.status})`);
      const declaredLength = Number(response.headers.get('content-length') ?? 0);
      if (declaredLength > MAX_SUBTITLE_BYTES) throw new Error('Remote subtitle is too large');
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > MAX_SUBTITLE_BYTES) throw new Error('Remote subtitle is too large');
      return normalizeSubtitle(new TextDecoder('utf-8', { fatal: false }).decode(bytes));
    }
    throw new Error('Remote subtitle redirect limit exceeded');
  }
}

