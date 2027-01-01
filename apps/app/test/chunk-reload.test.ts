// SPDX-License-Identifier: AGPL-3.0-only
// Focused unit tests for the 30s sessionStorage-guarded vite:preloadError reload helper (#14198).
import { describe, expect, it, vi } from 'vitest';
import {
  CHUNK_RELOAD_COOLDOWN_MS,
  CHUNK_RELOAD_STORAGE_KEY,
  handleVitePreloadError,
  registerChunkReloadListener,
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

describe('handleVitePreloadError', () => {
  it('reloads once on first chunk error and stores the reload timestamp', () => {
    const storage = new MemoryStorage();
    const reload = vi.fn();
    const preventDefault = vi.fn();

    const triggered = handleVitePreloadError(
      { preventDefault },
      { getStorage: () => storage, now: () => 100_000, reload },
    );

    expect(triggered).toBe(true);
    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe('100000');
  });

  it('does not loop when another error occurs within the 30s cooldown', () => {
    const storage = new MemoryStorage();
    const reload = vi.fn();
    const preventDefaultFirst = vi.fn();
    const preventDefaultSameTick = vi.fn();
    const preventDefaultNearEnd = vi.fn();

    expect(
      handleVitePreloadError(
        { preventDefault: preventDefaultFirst },
        { getStorage: () => storage, now: () => 100_000, reload },
      ),
    ).toBe(true);
    expect(
      handleVitePreloadError(
        { preventDefault: preventDefaultSameTick },
        { getStorage: () => storage, now: () => 100_000, reload },
      ),
    ).toBe(false);
    expect(
      handleVitePreloadError(
        { preventDefault: preventDefaultNearEnd },
        { getStorage: () => storage, now: () => 100_000 + CHUNK_RELOAD_COOLDOWN_MS - 1, reload },
      ),
    ).toBe(false);

    expect(reload).toHaveBeenCalledTimes(1);
    expect(preventDefaultSameTick).not.toHaveBeenCalled();
    expect(preventDefaultNearEnd).not.toHaveBeenCalled();
  });

  it('allows reloading again once 30s have elapsed', () => {
    const storage = new MemoryStorage();
    const reload = vi.fn();

    expect(
      handleVitePreloadError(
        { preventDefault: vi.fn() },
        { getStorage: () => storage, now: () => 100_000, reload },
      ),
    ).toBe(true);
    expect(
      handleVitePreloadError(
        { preventDefault: vi.fn() },
        { getStorage: () => storage, now: () => 100_000 + CHUNK_RELOAD_COOLDOWN_MS, reload },
      ),
    ).toBe(true);

    expect(reload).toHaveBeenCalledTimes(2);
    expect(storage.getItem(CHUNK_RELOAD_STORAGE_KEY)).toBe(String(100_000 + CHUNK_RELOAD_COOLDOWN_MS));
  });

  it('fails safe without reloading if sessionStorage getItem, setItem, or access throws', () => {
    const reload = vi.fn();
    const preventDefault = vi.fn();

    expect(
      handleVitePreloadError(
        { preventDefault },
        {
          getStorage: () => {
            throw new Error('SecurityError');
          },
          now: () => 100_000,
          reload,
        },
      ),
    ).toBe(false);

    expect(
      handleVitePreloadError(
        { preventDefault },
        {
          getStorage: () => ({
            getItem: () => {
              throw new Error('SecurityError');
            },
            setItem: () => {},
          }),
          now: () => 100_000,
          reload,
        },
      ),
    ).toBe(false);

    expect(
      handleVitePreloadError(
        { preventDefault },
        {
          getStorage: () => ({
            getItem: () => null,
            setItem: () => {
              throw new Error('QuotaExceededError');
            },
          }),
          now: () => 100_000,
          reload,
        },
      ),
    ).toBe(false);

    expect(
      handleVitePreloadError(
        { preventDefault },
        { getStorage: () => null, now: () => 100_000, reload },
      ),
    ).toBe(false);

    expect(reload).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('fails safe without reloading when storage silently drops writes', () => {
    const reload = vi.fn();
    const preventDefault = vi.fn();

    expect(
      handleVitePreloadError(
        { preventDefault },
        {
          getStorage: () => ({
            getItem: () => null,
            setItem: () => {},
          }),
          now: () => 100_000,
          reload,
        },
      ),
    ).toBe(false);

    expect(reload).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('treats malformed stored values as expired and suppresses minor backward clock skew', () => {
    const storage = new MemoryStorage();
    const reload = vi.fn();

    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, 'not-a-number');
    expect(
      handleVitePreloadError(
        { preventDefault: vi.fn() },
        { getStorage: () => storage, now: () => 100_000, reload },
      ),
    ).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    // Minor backward clock skew within 30s does not trigger a second reload.
    expect(
      handleVitePreloadError(
        { preventDefault: vi.fn() },
        { getStorage: () => storage, now: () => 95_000, reload },
      ),
    ).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);

    // Large backward clock jump beyond 30s allows reload again.
    expect(
      handleVitePreloadError(
        { preventDefault: vi.fn() },
        { getStorage: () => storage, now: () => 10_000, reload },
      ),
    ).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });
});

describe('registerChunkReloadListener', () => {
  it('subscribes to vite:preloadError and removes the listener on cleanup', () => {
    const storage = new MemoryStorage();
    const reload = vi.fn();
    const target = new EventTarget();

    const unregister = registerChunkReloadListener(target, {
      getStorage: () => storage,
      now: () => 50_000,
      reload,
    });

    const firstEvent = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(firstEvent);
    expect(firstEvent.defaultPrevented).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);

    unregister();
    const secondEvent = new Event('vite:preloadError', { cancelable: true });
    target.dispatchEvent(secondEvent);
    expect(secondEvent.defaultPrevented).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
