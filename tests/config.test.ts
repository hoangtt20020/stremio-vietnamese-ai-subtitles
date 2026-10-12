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

test('OpenSubtitles credentials are optional and loaded when configured', () => {
  const before = { user: process.env.OPENSUBTITLES_USERNAME, password: process.env.OPENSUBTITLES_PASSWORD };
  process.env.OPENSUBTITLES_USERNAME = 'account'; process.env.OPENSUBTITLES_PASSWORD = 'secret';
  try {
    const config = loadConfig();
    assert.equal(config.opensubtitlesUsername, 'account'); assert.equal(config.opensubtitlesPassword, 'secret');
  } finally {
    if (before.user === undefined) delete process.env.OPENSUBTITLES_USERNAME; else process.env.OPENSUBTITLES_USERNAME = before.user;
    if (before.password === undefined) delete process.env.OPENSUBTITLES_PASSWORD; else process.env.OPENSUBTITLES_PASSWORD = before.password;
  }
});

test('Gemini queue defaults keep one active translation and three workers', () => {
  const config = loadConfig();
  assert.equal(config.translationConcurrency, 3);
  assert.equal(config.maxActiveTranslations, 1);
  assert.equal(config.geminiWindowMaxCalls, 12);
  assert.equal(config.geminiBurstIntervalMs, 1_750);
  assert.equal(config.geminiSafeIntervalMs, 4_100);
  assert.equal(config.prefetchDelayMs, 2_500);
});
