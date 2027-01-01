// SPDX-License-Identifier: AGPL-3.0-only
// Focused unit tests for the unified 30s sessionStorage-guarded chunk reload helper (#14198).
import { describe, expect, it, vi } from 'vitest';
import { BOOT_CHUNK_RELOAD_KEY, BOOT_CHUNK_RELOAD_TTL_MS, tryChunkReloadOnce as bootTryChunkReloadOnce } from '../src/lib/app-boot.ts';
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_STORAGE_KEY,
  canTryChunkReload,
  isChunkLoadError,
  isChunkReloadPending,
  tryChunkReloadOnce,
} from '../src/lib/chunk-reload.ts';

class MemoryStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

describe('unified chunk reload helper (#14198)', () => {
  it('shares a single sessionStorage key and TTL with app-boot so boot and route errors never double-reload', () => {
    expect(CHUNK_RELOAD_STORAGE_KEY).toBe(BOOT_CHUNK_RELOAD_KEY);
    expect(CHUNK_RELOAD_COOLDOWN_MS).toBe(BOOT_CHUNK_RELOAD_TTL_MS);

    const storage = new MemoryStorage();
    const reload = vi.fn();

    expect(tryChunkReloadOnce({ storage, now: () => 100_000, reload })).toBe(true);
    expect(bootTryChunkReloadOnce({ storage, now: () => 105_000, reload })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('100000');
  });

  it('does not loop when another error occurs within the 30s cooldown and allows reload after 30s', () => {
    const storage = new MemoryStorage();
    const reload = vi.fn();

    expect(canTryChunkReload({ storage, now: () => 100_000 })).toBe(true);
    expect(tryChunkReloadOnce({ storage, now: () => 100_000, reload })).toBe(true);
    expect(canTryChunkReload({ storage, now: () => 100_000 + CHUNK_RELOAD_COOLDOWN_MS - 1 })).toBe(false);
    expect(tryChunkReloadOnce({ storage, now: () => 100_000 + CHUNK_RELOAD_COOLDOWN_MS - 1, reload })).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    expect(canTryChunkReload({ storage, now: () => 100_000 + CHUNK_RELOAD_COOLDOWN_MS })).toBe(true);
    expect(tryChunkReloadOnce({ storage, now: () => 100_000 + CHUNK_RELOAD_COOLDOWN_MS, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe(String(100_000 + CHUNK_RELOAD_COOLDOWN_MS));
  });

  it('fails safe without reloading when sessionStorage is unavailable, throws, or silently drops writes', () => {
    const reload = vi.fn();

    expect(canTryChunkReload({ storage: null, now: () => 100_000 })).toBe(false);
    expect(tryChunkReloadOnce({ storage: null, now: () => 100_000, reload })).toBe(false);

    const throwGet = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {},
    };
    expect(canTryChunkReload({ storage: throwGet, now: () => 100_000 })).toBe(false);
    expect(tryChunkReloadOnce({ storage: throwGet, now: () => 100_000, reload })).toBe(false);

    const throwSet = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(tryChunkReloadOnce({ storage: throwSet, now: () => 100_000, reload })).toBe(false);

    const dropWrite = {
      getItem: () => null,
      setItem: () => {},
    };
    expect(tryChunkReloadOnce({ storage: dropWrite, now: () => 100_000, reload })).toBe(false);

    expect(reload).not.toHaveBeenCalled();
  });

  it('treats malformed stored values and future timestamps as eligible for reload', () => {
    const storage = new MemoryStorage();
    const reload = vi.fn();

    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, 'not-a-number');
    expect(tryChunkReloadOnce({ storage, now: () => 100_000, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, '500000');
    expect(tryChunkReloadOnce({ storage, now: () => 100_000, reload })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('100000');
  });

  it('does not leak reloadPending state when an injected reload stub is used', () => {
    const storage = new MemoryStorage();
    const reload = vi.fn();
    expect(tryChunkReloadOnce({ storage, now: () => 100_000, reload })).toBe(true);
    expect(isChunkReloadPending()).toBe(false);
  });

  it('matches Vite dynamic import and CSS preload errors without matching generic TypeErrors', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /assets/h/route.js'))).toBe(true);
    expect(isChunkLoadError(new Error('Unable to preload CSS for /assets/h/projects-abc123.css'))).toBe(true);
    expect(isChunkLoadError(new TypeError("Cannot read properties of undefined (reading 'router')"))).toBe(false);
  });
});
