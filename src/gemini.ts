import { SlidingWindowRateGate, type SlidingWindowRateGateOptions } from './rateGate.js';
import type { JsonModel, RateLimitMode } from './types.js';

interface GeminiErrorPayload {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: Array<{
      fieldViolations?: Array<{ field?: string; description?: string }>;
      reason?: string;
      domain?: string;
      metadata?: Record<string, string>;
    }>;
  };
}

function removeUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(removeUndefined);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([, child]) => child !== undefined)
      .map(([key, child]) => [key, removeUndefined(child)]));
  }
  return value;
}

function describeGeminiError(status: number, body: string): string {
  const fallback = body.trim() || `HTTP ${status}`;
  try {
    const payload = JSON.parse(body) as GeminiErrorPayload;
    const error = payload.error;
    const violations = error?.details?.flatMap((detail) => detail.fieldViolations ?? []) ?? [];
    const fields = violations.map((violation) =>
      [violation.field, violation.description].filter(Boolean).join(': ')).filter(Boolean);
    return [error?.status, error?.message, ...fields].filter(Boolean).join(' | ') || fallback;
  } catch {
    return fallback;
  }
}

export class GeminiModelAdapter implements JsonModel {
  private readonly gate: SlidingWindowRateGate;
  constructor(private readonly apiKey: string, limits: SlidingWindowRateGateOptions,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) {
    this.gate = new SlidingWindowRateGate(limits);
  }
  async generateJson<T>(request: {
    model: string; prompt: string; schema: Record<string, unknown>; temperature?: number;
    timeoutMs?: number; signal?: AbortSignal; maxAttempts?: number; retry429BaseMs?: number;
    retryBaseMs?: number; maxOutputTokens?: number; rateLimitMode?: RateLimitMode;
  }): Promise<T> {
    let lastError: Error | undefined;
    const maxAttempts = Math.min(2, Math.max(1, request.maxAttempts ?? 2));
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      await this.gate.wait(request.rateLimitMode);
      try { return await this.call<T>(request); }
      catch (error) {
        lastError = error as Error;
        const retryable = this.isRetryable(lastError);
        if (!retryable || attempt === maxAttempts - 1) throw lastError;
        if (/Gemini 429/.test(lastError.message)) this.gate.pauseAfter429();
        else await this.sleep((request.retryBaseMs ?? 1_500) * (2 ** attempt));
      }
    }
    throw lastError ?? new Error('Gemini request failed');
  }
  private async call<T>(request: {
    model: string; prompt: string; schema: Record<string, unknown>; temperature?: number;
    timeoutMs?: number; signal?: AbortSignal; maxAttempts?: number; retry429BaseMs?: number;
    retryBaseMs?: number; maxOutputTokens?: number; rateLimitMode?: RateLimitMode;
  }): Promise<T> {
    const prompt = request.prompt.trim();
    if (!prompt) throw new Error('Gemini invalid request: prompt is empty');
    if (!request.schema || typeof request.schema !== 'object' || Array.isArray(request.schema)) {
      throw new Error('Gemini invalid request: response schema must be an object');
    }
    const timeout = AbortSignal.timeout(request.timeoutMs ?? 90_000);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(request.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const generationConfig = removeUndefined({
      temperature: request.temperature,
      maxOutputTokens: request.maxOutputTokens,
      responseMimeType: 'application/json',
      // The addon schemas use the OpenAPI-compatible subset supported by all configured
      // generateContent models. responseSchema is more broadly compatible here than
      // responseJsonSchema, which some model/API combinations reject with HTTP 400.
      responseSchema: request.schema,
    });
    const requestPayload = removeUndefined({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig,
    });
    const response = await this.fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify(requestPayload) });
    if (!response.ok) {
      const responseBody = await response.text();
      const details = describeGeminiError(response.status, responseBody);
      console.error('Gemini API request rejected', {
        model: request.model,
        status: response.status,
        details: details.slice(0, 2_000),
      });
      throw new Error(`Gemini ${response.status}: ${details}`);
    }
    const payload = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    const raw = payload.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? '';
    if (!raw) throw new Error('Gemini incomplete response');
    try { return JSON.parse(raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()) as T; }
    catch { throw new Error('Gemini invalid JSON'); }
  }

  private isRetryable(error: Error): boolean {
    if (/Gemini (429|500|502|503|504)|invalid JSON|incomplete response/i.test(error.message)) return true;
    if (error.name === 'AbortError' || error.name === 'TimeoutError') return true;
    return /aborted due to timeout|timed?\s*out|ETIMEDOUT|ECONNRESET|fetch failed|network error/i.test(error.message);
  }
}
