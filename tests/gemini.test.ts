import assert from 'node:assert/strict';
import test from 'node:test';
import { GeminiModelAdapter } from '../src/gemini.js';

const limits = {
  windowMs: 60_000, maxCalls: 12, burstThreshold: 10,
  burstIntervalMs: 0, safeIntervalMs: 0, minimum429PauseMs: 10_000,
};

test('Gemini request uses a clean legacy-compatible responseSchema payload', async () => {
  let sentBody: Record<string, unknown> | undefined;
  const fetchImpl: typeof fetch = async (_input, init) => {
    sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
  const adapter = new GeminiModelAdapter('secret', limits, fetchImpl);
  const result = await adapter.generateJson<{ ok: boolean }>({
    model: 'gemini-test', prompt: '  answer as JSON  ',
    schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
    maxAttempts: 1, maxOutputTokens: 8_192,
  });

  assert.deepEqual(result, { ok: true });
  assert.deepEqual(sentBody, {
    contents: [{ parts: [{ text: 'answer as JSON' }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      maxOutputTokens: 8_192,
      responseSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
    },
  });
  assert.equal(JSON.stringify(sentBody).includes('undefined'), false);
  assert.equal(JSON.stringify(sentBody).includes('responseJsonSchema'), false);
});

test('Gemini 400 exposes Google field violations without logging request secrets', async () => {
  const messages: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { messages.push(args); };
  try {
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({
      error: {
        code: 400, status: 'INVALID_ARGUMENT', message: 'Invalid JSON payload received.',
        details: [{ fieldViolations: [{
          field: 'generation_config.response_schema.items', description: 'Required field is missing',
        }] }],
      },
    }), { status: 400, headers: { 'Content-Type': 'application/json' } });
    const adapter = new GeminiModelAdapter('do-not-log-this-key', limits, fetchImpl);
    await assert.rejects(adapter.generateJson({
      model: 'gemini-test', prompt: 'private subtitle text', schema: { type: 'array' }, maxAttempts: 1,
    }), /Gemini 400: INVALID_ARGUMENT.*generation_config\.response_schema\.items/s);
  } finally {
    console.error = originalError;
  }

  const logged = JSON.stringify(messages);
  assert.match(logged, /generation_config\.response_schema\.items/);
  assert.doesNotMatch(logged, /do-not-log-this-key|private subtitle text/);
});

test('Gemini rejects an empty prompt before sending a request', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => { calls += 1; return new Response('{}'); };
  const adapter = new GeminiModelAdapter('secret', limits, fetchImpl);
  await assert.rejects(adapter.generateJson({
    model: 'gemini-test', prompt: '   ', schema: { type: 'object' }, maxAttempts: 1,
  }), /prompt is empty/);
  assert.equal(calls, 0);
});

test('Gemini retries one transient timeout and then returns the translation', async () => {
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    if (calls === 1) throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '[{"index":0,"text":"Xong"}]' }] } }] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
  const adapter = new GeminiModelAdapter('secret', limits, fetchImpl, async () => undefined);
  const result = await adapter.generateJson<Array<{ index: number; text: string }>>({
    model: 'gemini-test', prompt: 'translate', schema: { type: 'array' }, maxAttempts: 2,
  });

  assert.equal(calls, 2);
  assert.equal(result[0]?.text, 'Xong');
});
