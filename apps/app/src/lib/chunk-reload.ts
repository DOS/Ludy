// SPDX-License-Identifier: AGPL-3.0-only
// Silently reload once per 30 seconds when a lazy Vite chunk fails to load after a deploy (#14198).
export const CHUNK_RELOAD_STORAGE_KEY = 'ludy:chunk-reload-at';
export const CHUNK_RELOAD_COOLDOWN_MS = 30_000;

interface ChunkReloadStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface ChunkReloadDeps {
  getStorage?: () => ChunkReloadStorage | null;
  now?: () => number;
  reload?: () => void;
}

function defaultGetStorage(): ChunkReloadStorage | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function claimChunkReloadSlot(deps: ChunkReloadDeps): boolean {
  const getStorage = deps.getStorage ?? defaultGetStorage;
  const now = (deps.now ?? Date.now)();
  try {
    const storage = getStorage();
    if (!storage) return false;
    const raw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
    if (raw !== null && raw.trim() !== '') {
      const last = Number(raw);
      if (Number.isFinite(last) && Math.abs(now - last) < CHUNK_RELOAD_COOLDOWN_MS) {
        return false;
      }
    }
    const stamp = String(now);
    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, stamp);
    // Guard against storage implementations that silently drop writes without throwing.
    if (storage.getItem(CHUNK_RELOAD_STORAGE_KEY) !== stamp) {
      return false;
    }
    return true;
  } catch {
    // Fail safe: if sessionStorage throws (SecurityError / QuotaExceededError), never risk an infinite reload loop.
    return false;
  }
}

export function handleVitePreloadError(
  event: Pick<Event, 'preventDefault'> | undefined,
  deps: ChunkReloadDeps = {},
): boolean {
  if (!claimChunkReloadSlot(deps)) return false;
  event?.preventDefault();
  const reload = deps.reload ?? (() => window.location.reload());
  reload();
  return true;
}

export function registerChunkReloadListener(
  target: Pick<EventTarget, 'addEventListener' | 'removeEventListener'> | undefined =
    typeof window !== 'undefined' ? window : undefined,
  deps: ChunkReloadDeps = {},
): () => void {
  if (!target) return () => {};
  const listener = (event: Event) => {
    handleVitePreloadError(event, deps);
  };
  target.addEventListener('vite:preloadError', listener);
  return () => {
    target.removeEventListener('vite:preloadError', listener);
  };
}
