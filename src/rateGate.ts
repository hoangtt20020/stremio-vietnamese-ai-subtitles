export type RateLimitMode = 'burst' | 'safe';

export interface SlidingWindowRateGateOptions {
  windowMs: number;
  maxCalls: number;
  burstThreshold: number;
  burstIntervalMs: number;
  safeIntervalMs: number;
  minimum429PauseMs: number;
}

interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export class SlidingWindowRateGate {
  private readonly starts: number[] = [];
  private nextStartAt = 0;
  private blockedUntil = 0;
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly options: SlidingWindowRateGateOptions,
    private readonly clock: Clock = systemClock) {
    if (options.maxCalls < 1 || options.burstThreshold < 0 || options.burstThreshold > options.maxCalls) {
      throw new Error('Invalid Gemini sliding-window limits');
    }
  }

  async wait(mode: RateLimitMode = 'burst'): Promise<void> {
    const current = this.tail.then(() => this.acquire(mode));
    this.tail = current.catch(() => undefined);
    await current;
  }

  pauseAfter429(): void {
    const now = this.clock.now();
    this.prune(now);
    const windowReleaseAt = this.starts[0] === undefined ? now : this.starts[0] + this.options.windowMs;
    this.blockedUntil = Math.max(this.blockedUntil, now + this.options.minimum429PauseMs, windowReleaseAt);
  }

  private async acquire(mode: RateLimitMode): Promise<void> {
    while (true) {
      const now = this.clock.now();
      this.prune(now);
      const interval = mode === 'safe' || this.starts.length >= this.options.burstThreshold
        ? this.options.safeIntervalMs : this.options.burstIntervalMs;
      const quotaReleaseAt = this.starts.length >= this.options.maxCalls
        ? (this.starts[0] ?? now) + this.options.windowMs : now;
      const allowedAt = Math.max(now, this.nextStartAt, this.blockedUntil, quotaReleaseAt);
      if (allowedAt > now) {
        await this.clock.sleep(allowedAt - now);
        continue;
      }
      const startedAt = this.clock.now();
      this.prune(startedAt);
      this.starts.push(startedAt);
      this.nextStartAt = startedAt + interval;
      return;
    }
  }

  private prune(now: number): void {
    const cutoff = now - this.options.windowMs;
    while (this.starts[0] !== undefined && this.starts[0] <= cutoff) this.starts.shift();
  }
}
