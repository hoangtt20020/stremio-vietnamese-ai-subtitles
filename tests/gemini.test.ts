import assert from 'node:assert/strict';
import test from 'node:test';
import { GeminiModelAdapter } from '../src/gemini.js';

const request = {
  model: 'lite', prompt: 'translate', schema: { type: 'array' }, maxAttempts: 2,
};

function success(value: unknown): Response {
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }] }),
    { status: 200, headers: { 'Content-Type': 'application/json' } });
}

test('Flash Lite retries at most once and reports real attempts after a 429', async () => {
  let calls = 0;
  const fetchImpl = async (): Promise<Response> => {
    calls += 1; return calls === 1 ? new Response('rate limited', { status: 429 }) : success([{ index: 0, text: 'Xong' }]);
  };
  const model = new GeminiModelAdapter('secret', { intervalMs: 0, maxConcurrency: 3, cooldownMs: 1 }, fetchImpl as typeof fetch);
  const result = await model.generateJson<Array<{ index: number; text: string }>>(request);
  assert.equal(calls, 2); assert.equal(result.usage.actualAttempts, 2); assert.equal(result.usage.rateLimitCount, 1);
  assert.equal(result.value[0]?.text, 'Xong'); assert.equal(model.status().adaptiveConcurrency, 2);
});

test('repeated 429 responses globally reduce adaptive concurrency from three to one', async () => {
  const fetchImpl = async (): Promise<Response> => new Response('rate limited', { status: 429 });
  const model = new GeminiModelAdapter('secret', { intervalMs: 0, maxConcurrency: 3, cooldownMs: 1 }, fetchImpl as typeof fetch);
  for (let index = 0; index < 2; index += 1) {
    await assert.rejects(model.generateJson({ ...request, maxAttempts: 1 }), /Gemini 429/);
  }
  assert.equal(model.status().adaptiveConcurrency, 1);
});
