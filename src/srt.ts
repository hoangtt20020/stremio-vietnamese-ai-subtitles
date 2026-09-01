import type { Cue } from './types.js';

export function parseSrt(input: string): Cue[] {
  const text = String(input).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  const blocks = text.split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
  const cues: Cue[] = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    const timeIndex = lines.findIndex((line) => /\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(line));
    if (timeIndex < 0) continue;
    const timing = lines[timeIndex]?.replace(/(\d{2}:\d{2}:\d{2})\.(\d{3})/g, '$1,$2').trim() ?? '';
    const body = lines.slice(timeIndex + 1).join('\n').trim();
    if (body) cues.push({ index: cues.length, timing, text: body });
  }
  if (!cues.length) throw new Error('The downloaded subtitle is not valid SRT');
  return cues;
}
export function serializeSrt(cues: Cue[]): string {
  return cues.map((cue, index) => `${index + 1}\n${cue.timing}\n${cue.text.trim()}`).join('\n\n') + '\n';
}
export interface CueChunk { id: number; target: Cue[]; before: Cue[]; after: Cue[] }
export function planChunks(cues: Cue[], maxChars = 18_000, overlapBefore = 15, overlapAfter = 8,
  maxCues = cues.length >= 1_200 ? 140 : 120): CueChunk[] {
  const ranges: Array<{ start: number; end: number }> = [];
  let start = 0; let size = 0;
  for (let i = 0; i < cues.length; i += 1) {
    const cost = (cues[i]?.text.length ?? 0) + 40;
    if (i > start && (size + cost > maxChars || i - start >= maxCues)) {
      ranges.push({ start, end: i }); start = i; size = 0;
    }
    size += cost;
  }
  if (start < cues.length) ranges.push({ start, end: cues.length });
  return ranges.map((range, id) => ({ id, target: cues.slice(range.start, range.end),
    before: cues.slice(Math.max(0, range.start - overlapBefore), range.start),
    after: cues.slice(range.end, Math.min(cues.length, range.end + overlapAfter)) }));
}
export function stableCuePayload(cues: Cue[]): Array<{ index: number; text: string }> {
  return cues.map(({ index, text }) => ({ index, text }));
}
