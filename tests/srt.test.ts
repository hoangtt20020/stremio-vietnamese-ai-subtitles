import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSrt, planChunks, serializeSrt } from '../src/srt.js';

test('SRT parse and serialize preserve cue timing and order', () => {
  const cues = parseSrt('1\n00:00:01,000 --> 00:00:02,000\nHello\n\n2\n00:00:03.000 --> 00:00:04.000\nWorld');
  assert.equal(cues.length, 2); assert.equal(cues[1]?.timing, '00:00:03,000 --> 00:00:04,000');
  assert.match(serializeSrt(cues), /^1\n00:00:01,000/m);
});

test('chunk planner adds context without duplicating target cues', () => {
  const cues = Array.from({ length: 30 }, (_, index) => ({ index, timing: '00:00:00,000 --> 00:00:01,000', text: `line ${index}` }));
  const chunks = planChunks(cues, { targetChars: 300, maxChunks: 5, overlapBefore: 2, overlapAfter: 2 });
  assert.ok(chunks.length > 1); assert.deepEqual(chunks.flatMap((c) => c.target.map((x) => x.index)), cues.map((x) => x.index));
  assert.ok((chunks[1]?.before.length ?? 0) > 0);
  assert.ok(chunks.length <= 5);
});
