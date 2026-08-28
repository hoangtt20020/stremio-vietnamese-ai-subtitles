import type { JsonModel, JsonModelRequest, JsonModelResult, JsonModelUsage } from './types.js';

export interface GeminiRatePolicy {
  intervalMs: number;
  maxConcurrency: number;
  cooldownMs: number;
}

class AdaptiveRateGate {
  private active = 0;
  private adaptiveConcurrency: number;
  private cooldownUntil = 0;
  private nextAt = 0;
  private successStreak = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly policy: GeminiRatePolicy) {
    this.adaptiveConcurrency = Math.max(1, policy.maxConcurrency);
  }

  acquire(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.drain();
    });
  }

  release(success: boolean): void {
    this.active = Math.max(0, this.active - 1);
    if (success) {
      this.successStreak += 1;
      if (this.successStreak >= 6 && this.adaptiveConcurrency < this.policy.maxConcurrency) {
        this.adaptiveConcurrency += 1;
        this.successStreak = 0;
      }
    } else {
      this.successStreak = 0;
    }
    this.drain();
  }

  rateLimited(): void {
    this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + this.policy.cooldownMs);
    this.adaptiveConcurrency = Math.max(1, Math.min(2, this.adaptiveConcurrency - 1));
    this.successStreak = 0;
  }

  status(): { active: number; queued: number; adaptiveConcurrency: number; cooldownRemainingMs: number } {
    return { active: this.active, queued: this.waiters.length, adaptiveConcurrency: this.adaptiveConcurrency,
      cooldownRemainingMs: Math.max(0, this.cooldownUntil - Date.now()) };
  }

  private drain(): void {
    if (this.timer || !this.waiters.length || this.active >= this.adaptiveConcurrency) return;
    const waitMs = Math.max(this.cooldownUntil, this.nextAt) - Date.now();
    if (waitMs > 0) {
      this.timer = setTimeout(() => { this.timer = null; this.drain(); }, waitMs);
      return;
    }

    while (this.waiters.length && this.active < this.adaptiveConcurrency) {
      const resolve = this.waiters.shift();
      if (!resolve) break;
      this.active += 1;
      this.nextAt = Date.now() + this.policy.intervalMs;
      resolve();
      if (this.policy.intervalMs > 0 && this.waiters.length) {
        this.timer = setTimeout(() => { this.timer = null; this.drain(); }, this.policy.intervalMs);
        break;
      }
    }
  }
}

export class GeminiModelAdapter implements JsonModel {
  private readonly gate: AdaptiveRateGate;

  constructor(private readonly apiKey: string, policy: GeminiRatePolicy,
    private readonly fetchImpl: typeof fetch = fetch) {
    this.gate = new AdaptiveRateGate(policy);
  }

  status(): { active: number; queued: number; adaptiveConcurrency: number; cooldownRemainingMs: number } {
    return this.gate.status();
  }

  async generateJson<T>(request: JsonModelRequest): Promise<JsonModelResult<T>> {
    const usage: JsonModelUsage = { actualAttempts: 0, rateLimitCount: 0 };
    const maxAttempts = Math.min(2, Math.max(1, request.maxAttempts ?? 2));
    let lastError: Error | undefined;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      await this.gate.acquire();
      usage.actualAttempts += 1;
      try {
        const value = await this.call<T>(request);
        this.gate.release(true);
        return { value, usage };
      } catch (error) {
        lastError = error as Error;
        const rateLimited = /Gemini 429/.test(lastError.message);
        if (rateLimited) {
          usage.rateLimitCount += 1;
          this.gate.rateLimited();
        }
        this.gate.release(false);
        const retryable = /Gemini (429|500|502|503|504)|invalid JSON|incomplete response/.test(lastError.message);
        if (!retryable || attempt === maxAttempts - 1) break;
        if (!rateLimited) await new Promise((resolve) => setTimeout(resolve, 1_000 * (attempt + 1)));
      }
    }

    const failure = (lastError ?? new Error('Gemini request failed')) as Error & { usage?: JsonModelUsage };
    failure.usage = usage;
    throw failure;
  }

  private async call<T>(request: JsonModelRequest): Promise<T> {
    const timeout = AbortSignal.timeout(request.timeoutMs ?? 90_000);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(request.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const response = await this.fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: request.prompt }] }], generationConfig: {
        ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
        responseMimeType: 'application/json', responseJsonSchema: request.schema,
      } }) });
    if (!response.ok) { await response.text(); throw new Error(`Gemini ${response.status}`); }
    const payload = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    const raw = payload.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('') ?? '';
    if (!raw) throw new Error('Gemini incomplete response');
    try { return JSON.parse(raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()) as T; }
    catch { throw new Error('Gemini invalid JSON'); }
  }
}
