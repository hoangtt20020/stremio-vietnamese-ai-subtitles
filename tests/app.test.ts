import assert from 'node:assert/strict';
import test from 'node:test';
import { manifest, parseVideo, subtitleChoices } from '../src/app.js';

test('Stremio exposes Balanced first, Fast second and Maximum only as an explicit choice', () => {
  const choices = subtitleChoices({ fileId: 1, fileName: 'x.srt', release: '', downloads: 0, hearingImpaired: false });
  assert.deepEqual(choices.map((x) => x.profile), ['balanced', 'fast', 'maximum']);
  assert.match(choices[0]?.name ?? '', /Khuyến nghị/); assert.equal(manifest.version, '2.0.0');
});

test('series identity keeps season and episode', () => {
  assert.deepEqual(parseVideo('series', 'tt123:2:4'), { type: 'series', imdbId: 'tt123', season: 2, episode: 4 });
});
