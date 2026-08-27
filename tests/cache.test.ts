import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileCacheAdapter } from '../src/cache.js';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

class CountingCache extends FileCacheAdapter {
  maintenanceRuns = 0;
  protected override async performPrune(): Promise<void> {
    this.maintenanceRuns += 1;
    await super.performPrune();
  }
}

class BlockingCache extends FileCacheAdapter {
  maintenanceRuns = 0;
  readonly started: Promise<void>;
  private markStarted!: () => void;
  private readonly blocked: Promise<void>;
  private releaseBlocked!: () => void;

  constructor(directory: string) {
    super(directory, 1, 1024 * 1024, 20);
    this.started = new Promise((resolve) => { this.markStarted = resolve; });
    this.blocked = new Promise((resolve) => { this.releaseBlocked = resolve; });
  }

  release(): void { this.releaseBlocked(); }

  protected override async performPrune(): Promise<void> {
    this.maintenanceRuns += 1;
    this.markStarted();
    await this.blocked;
    await super.performPrune();
  }
}

test('cache writes debounce maintenance instead of scanning after every set', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vi-ai-cache-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const cache = new CountingCache(directory, 1, 1024 * 1024, 20);

  await cache.set('a', 'one');
  await cache.set('b', 'two');
  await cache.set('c', 'three');
  assert.equal(cache.maintenanceRuns, 0);

  await delay(60);
  assert.equal(cache.maintenanceRuns, 1);
  assert.equal((await cache.stats()).entries, 3);
});

test('concurrent prune callers share one maintenance promise', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vi-ai-cache-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const cache = new BlockingCache(directory);

  const first = cache.prune();
  await cache.started;
  const second = cache.prune();
  assert.equal(first, second);

  cache.release();
  await first;
  assert.equal(cache.maintenanceRuns, 1);
});
