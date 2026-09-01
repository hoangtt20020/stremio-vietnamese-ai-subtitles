import assert from 'node:assert/strict';
import test from 'node:test';
import { manifest, parseVideo, profileManifest, subtitleChoices } from '../src/app.js';

test('Stremio exposes Balanced first, Fast second and Maximum only as an explicit choice', () => {
  const choices = subtitleChoices();
  assert.deepEqual(choices.map((x) => x.profile), ['balanced', 'fast', 'maximum']);
  assert.deepEqual(choices.map((x) => x.label), [
    '🇻🇳 AI Cân bằng · Khuyến nghị', '🇻🇳 AI Nhanh', '🇻🇳 AI Tối đa',
  ]);
  assert.equal(manifest.version, '2.2.2');
  assert.equal(manifest.name, 'Vietnamese AI · Cân bằng');
  assert.equal(profileManifest('fast').name, 'Vietnamese AI · Nhanh');
  assert.notEqual(manifest.id, profileManifest('fast').id);
});

test('series identity keeps season and episode', () => {
  assert.deepEqual(parseVideo('series', 'tt123:2:4'), { type: 'series', imdbId: 'tt123', season: 2, episode: 4 });
});
