import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { CacheStore } from './types.js';

interface CacheFileEntry {
  file: string;
  size: number;
  mtimeMs: number;
}

interface CacheScan {
  entries: CacheFileEntry[];
  temporaryFiles: string[];
}

export class FileCacheAdapter implements CacheStore {
  private readonly ttlMs: number;
  private pruneTimer: NodeJS.Timeout | null = null;
  private pruneRun: Promise<void> | null = null;
  private pruneAfterRun = false;
  private statsSnapshot: { entries: number; bytes: number } = { entries: 0, bytes: 0 };

  constructor(
    private readonly directory: string,
    ttlDays: number,
    private readonly maxBytes: number,
    private readonly pruneDelayMs = 30_000,
  ) {
    this.ttlMs = ttlDays * 86_400_000;
  }

  private file(key: string): string {
    return path.join(this.directory, `${crypto.createHash('sha256').update(key).digest('hex')}.cache`);
  }

  async get(key: string): Promise<string | null> {
    const file = this.file(key);
    try {
      const stat = await fs.stat(file);
      if (Date.now() - stat.mtimeMs > this.ttlMs) {
        if (await this.unlink(file)) this.removeFromStats(stat.size);
        return null;
      }
      const value = await fs.readFile(file, 'utf8');
      await fs.utimes(file, new Date(), new Date()).catch(() => undefined);
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async set(key: string, value: string): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true });
    const file = this.file(key);
    const previous = await fs.stat(file).catch(() => null);
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    const size = Buffer.byteLength(value);

    await fs.writeFile(temporary, value, 'utf8');
    await fs.rename(temporary, file);

    if (previous) {
      this.statsSnapshot.bytes = Math.max(0, this.statsSnapshot.bytes - previous.size + size);
    } else {
      this.statsSnapshot.entries += 1;
      this.statsSnapshot.bytes += size;
    }
    this.schedulePrune();
  }

  async delete(key: string): Promise<void> {
    const file = this.file(key);
    const stat = await fs.stat(file).catch(() => null);
    if (await this.unlink(file)) this.removeFromStats(stat?.size ?? 0);
  }

  private removeFromStats(size: number): void {
    this.statsSnapshot.entries = Math.max(0, this.statsSnapshot.entries - 1);
    this.statsSnapshot.bytes = Math.max(0, this.statsSnapshot.bytes - size);
  }

  private async unlink(file: string): Promise<boolean> {
    try {
      await fs.unlink(file);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  private schedulePrune(): void {
    if (this.pruneRun) {
      this.pruneAfterRun = true;
      return;
    }
    if (this.pruneTimer) clearTimeout(this.pruneTimer);
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = null;
      void this.prune().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : 'unknown error';
        console.warn('Background cache maintenance failed', message);
      });
    }, this.pruneDelayMs);
    this.pruneTimer.unref();
  }

  prune(): Promise<void> {
    if (this.pruneRun) return this.pruneRun;

    const tracked = this.performPrune().finally(() => {
      if (this.pruneRun === tracked) this.pruneRun = null;
      if (this.pruneAfterRun) {
        this.pruneAfterRun = false;
        this.schedulePrune();
      }
    });
    this.pruneRun = tracked;
    return tracked;
  }

  protected async performPrune(): Promise<void> {
    const now = Date.now();
    const scan = await this.scanDirectory();
    const retained: CacheFileEntry[] = [];

    for (const entry of scan.entries) {
      if (now - entry.mtimeMs > this.ttlMs) {
        await this.unlink(entry.file);
        continue;
      }
      retained.push(entry);
    }

    retained.sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = retained.reduce((sum, entry) => sum + entry.size, 0);
    const live: CacheFileEntry[] = [];

    for (const entry of retained) {
      if (total > this.maxBytes) {
        await this.unlink(entry.file);
        total -= entry.size;
      } else {
        live.push(entry);
      }
    }

    for (const temporary of scan.temporaryFiles) await this.unlink(temporary).catch(() => false);
    this.statsSnapshot = { entries: live.length, bytes: live.reduce((sum, entry) => sum + entry.size, 0) };
  }

  private async scanDirectory(): Promise<CacheScan> {
    const entries: CacheFileEntry[] = [];
    const temporaryFiles: string[] = [];

    try {
      const directory = await fs.opendir(this.directory);
      for await (const entry of directory) {
        if (!entry.isFile()) continue;
        const file = path.join(this.directory, entry.name);
        if (entry.name.endsWith('.tmp')) {
          temporaryFiles.push(file);
          continue;
        }
        if (!entry.name.endsWith('.cache')) continue;

        try {
          const stat = await fs.stat(file);
          entries.push({ file, size: stat.size, mtimeMs: stat.mtimeMs });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      return { entries, temporaryFiles };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries, temporaryFiles };
      throw error;
    }
  }

  async stats(): Promise<{ entries: number; bytes: number; maxBytes: number }> {
    return { ...this.statsSnapshot, maxBytes: this.maxBytes };
  }
}

export class MemoryCacheAdapter implements CacheStore {
  private readonly values = new Map<string, string>();
  async get(key: string): Promise<string | null> { return this.values.get(key) ?? null; }
  async set(key: string, value: string): Promise<void> { this.values.set(key, value); }
  async delete(key: string): Promise<void> { this.values.delete(key); }
  async prune(): Promise<void> {}
  async stats(): Promise<{ entries: number; bytes: number; maxBytes: number }> {
    return { entries: this.values.size, bytes: [...this.values.values()].reduce((n, v) => n + Buffer.byteLength(v), 0), maxBytes: Infinity };
  }
}
