import assert from 'node:assert/strict';
import test from 'node:test';
import { loadConfig } from '../src/config.js';

test('selected subtitle requests default to a long one-click response window', () => {
  const previous = process.env.CLIENT_DEADLINE_MS;
  delete process.env.CLIENT_DEADLINE_MS;
  try {
    assert.equal(loadConfig().clientDeadlineMs, 180_000);
  } finally {
    if (previous === undefined) delete process.env.CLIENT_DEADLINE_MS;
    else process.env.CLIENT_DEADLINE_MS = previous;
  }
});
