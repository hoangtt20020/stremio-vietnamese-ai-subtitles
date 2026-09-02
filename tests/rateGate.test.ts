import assert from 'node:assert/strict';
import test from 'node:test';
import { SlidingWindowRateGate } from '../src/rateGate.js';

class FakeClock {
  time = 0;
  sleeps: number[] = [];
  now(): number { return this.time; }
  async sleep(ms: number): Promise<void> { this.sleeps.push(ms); this.time += ms; }
}

const options = {
  windowMs: 60_000, maxCalls: 12, burstThreshold: 10,
  burstIntervalMs: 1_500, safeIntervalMs: 4_000, minimum429PauseMs: 15_000,
};

test('sliding window bursts early then waits for the oldest call to expire', async () => {
  const clock = new FakeClock();
  const gate = new SlidingWindowRateGate(options, clock);
  for (let index = 0; index < 12; index += 1) await gate.wait('burst');
  const beforeThirteenth = clock.time;
  await gate.wait('burst');

  assert.equal(beforeThirteenth, 19_000);
  assert.equal(clock.time, 60_000);
  assert.ok(clock.sleeps.includes(41_000));
});

test('safe mode spaces every request at the safe interval', async () => {
  const clock = new FakeClock();
  const gate = new SlidingWindowRateGate(options, clock);
  await gate.wait('safe'); await gate.wait('safe'); await gate.wait('safe');
  assert.equal(clock.time, 8_000);
});

test('429 pauses all subsequent workers until quota can be released', async () => {
  const clock = new FakeClock();
  const gate = new SlidingWindowRateGate(options, clock);
  await gate.wait('burst');
  gate.pauseAfter429();
  await gate.wait('burst');
  assert.equal(clock.time, 60_000);
});
