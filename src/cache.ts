import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { CacheStore } from './types.js';

export class FileCacheAdapter implements CacheStore {
  private readonly ttlMs: number;
  constructor(private readonly directory: string, ttlDays: number, private readonly maxBytes: number) {
    this.ttlMs = ttlDays * 86_400_000;
  }
  private file(key: string): string {
    return path.join(this.directory, `${crypto.createHash('sha256').update(key).digest('hex')}.cache`);
  }
  async get(key: string): Promise<string | null> {
    const file = this.file(key);
    try {
      const stat = await fs.stat(file);
      if (Date.now() - stat.mtimeMs > this.ttlMs) { await fs.unlink(file).catch(() => undefined); return null; }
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
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(temporary, value, 'utf8');
    await fs.rename(temporary, file);
    await this.prune();
  }
  async delete(key: string): Promise<void> { await fs.unlink(this.file(key)).catch(() => undefined); }
  private async entries(): Promise<Array<{ file: string; size: number; mtimeMs: number }>> {
    try {
      const names = await fs.readdir(this.directory, { withFileTypes: true });
      return await Promise.all(names.filter((e) => e.isFile() && e.name.endsWith('.cache')).map(async (e) => {
        const file = path.join(this.directory, e.name); const stat = await fs.stat(file);
        return { file, size: stat.size, mtimeMs: stat.mtimeMs };
      }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
  async prune(): Promise<void> {
    const now = Date.now();
    let entries = await this.entries();
    const expired = entries.filter((e) => now - e.mtimeMs > this.ttlMs);
    await Promise.all(expired.map((e) => fs.unlink(e.file).catch(() => undefined)));
    entries = entries.filter((e) => now - e.mtimeMs <= this.ttlMs).sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = entries.reduce((sum, e) => sum + e.size, 0);
    for (const entry of entries) {
      if (total <= this.maxBytes) break;
      await fs.unlink(entry.file).catch(() => undefined); total -= entry.size;
    }
    const temporary = await fs.readdir(this.directory).catch(() => [] as string[]);
    await Promise.all(temporary.filter((name) => name.endsWith('.tmp')).map((name) => fs.unlink(path.join(this.directory, name)).catch(() => undefined)));
  }
  async stats(): Promise<{ entries: number; bytes: number; maxBytes: number }> {
    const entries = await this.entries();
    return { entries: entries.length, bytes: entries.reduce((sum, e) => sum + e.size, 0), maxBytes: this.maxBytes };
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
