/**
 * Historical bug class: persistent API cache crashed with ENAMETOOLONG on the
 * serverless filesystem, so cold starts re-fetched everything (slow first load).
 *
 * Commits covered: 100 (persistent file cache for performance/signals routes),
 * 103 (safe filename derivation for long cache keys — the ENAMETOOLONG fix),
 * 104 (signal cache keys are long: type + serialized strategy config).
 *
 * The module derives its cache directory from `process.cwd()` at import time, so
 * each test runs in a throwaway temp directory (no writes outside tmp).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO_ROOT = process.cwd();
type FileCacheModule = typeof import('@/lib/api/file-cache');

let tempDir = '';
let cacheModule: FileCacheModule;

function cacheDir(): string {
  return join(tempDir, '.next', 'cache', 'signalflow');
}

beforeEach(async () => {
  tempDir = mkdtempSync(join(tmpdir(), 'signalflow-file-cache-'));
  process.chdir(tempDir);
  vi.resetModules();
  cacheModule = await import('@/lib/api/file-cache');
});

afterEach(() => {
  process.chdir(REPO_ROOT);
  rmSync(tempDir, { recursive: true, force: true });
});

describe('setFileCache/getFileCache: long keys must not break the filesystem (commit 103)', () => {
  it('round-trips a realistic long signal cache key (hundreds of chars)', () => {
    const key = `signals_all:${JSON.stringify({ engine: 'confluence', typeProfiles: { scalping: { weights: { trend: 10 } } } }).repeat(6)}`;
    expect(key.length).toBeGreaterThan(400);
    cacheModule.setFileCache(key, { updated: 1, signals: [{ pair: 'BTC/USDC' }] });
    const cached = cacheModule.getFileCache<{ updated: number }>(key, 60_000);
    expect(cached?.data.updated).toBe(1);
    expect(cached?.isExpired).toBe(false);
    // Every filename stays far below the 255-byte filesystem limit.
    for (const name of readdirSync(cacheDir())) {
      expect(Buffer.byteLength(name, 'utf-8')).toBeLessThan(200);
    }
  });

  it('does not collide keys that share the same first 30 characters', () => {
    const shared = 'signals:' + 'x'.repeat(40);
    const keyA = `${shared}_AAAA`;
    const keyB = `${shared}_BBBB`;
    cacheModule.setFileCache(keyA, { which: 'A' });
    cacheModule.setFileCache(keyB, { which: 'B' });
    expect(cacheModule.getFileCache<{ which: string }>(keyA, 60_000)?.data.which).toBe('A');
    expect(cacheModule.getFileCache<{ which: string }>(keyB, 60_000)?.data.which).toBe('B');
  });

  it('treats keys with path separators/colons as safe file names (no traversal)', () => {
    const key = '../../etc/evil:config?x=1&y=2';
    cacheModule.setFileCache(key, { ok: true });
    expect(cacheModule.getFileCache<{ ok: boolean }>(key, 60_000)?.data.ok).toBe(true);
    expect(existsSync(join(tempDir, 'evil.json'))).toBe(false);
    expect(existsSync(join(tempDir, 'etc'))).toBe(false);
  });

  it('reports expiry from file mtime relative to the caller TTL', () => {
    cacheModule.setFileCache('short-lived', { value: 42 });
    expect(cacheModule.getFileCache('short-lived', 60_000)?.isExpired).toBe(false);
    expect(cacheModule.getFileCache('short-lived', -1)?.isExpired).toBe(true);
  });

  it('returns null for missing and corrupted cache files instead of throwing', () => {
    expect(cacheModule.getFileCache('never-written', 60_000)).toBeNull();
    cacheModule.setFileCache('corrupt-me', { value: 1 });
    const [file] = readdirSync(cacheDir()).filter((name) => name.includes('corrupt-me'));
    writeFileSync(join(cacheDir(), file), '{not valid json');
    expect(cacheModule.getFileCache('corrupt-me', 60_000)).toBeNull();
  });

  it('keeps concurrent keys independent (cold-start parallel fetches)', () => {
    const entries = Array.from({ length: 8 }, (_, i) => ({
      key: `signals_${i}:${'k'.repeat(120)}`,
      value: { index: i },
    }));
    for (const entry of entries) cacheModule.setFileCache(entry.key, entry.value);
    for (const entry of entries) {
      expect(cacheModule.getFileCache<{ index: number }>(entry.key, 60_000)?.data).toEqual(entry.value);
    }
  });
});
