// SPDX-License-Identifier: AGPL-3.0-only
// Shared 30-second sessionStorage-guarded silent reload helper for stale Vite chunks (#14198).
// Used by both bootApp (initial load) and AppErrorPage (committed navigation / lazy render failures)
// so a single key prevents double reloads, while speculative intent preloads never wipe unsaved forms.
export const CHUNK_RELOAD_STORAGE_KEY = 'ludy-boot-chunk-reload';
export const CHUNK_RELOAD_COOLDOWN_MS = 30_000;
// If the browser stays on the page (for example the user chose "Stay" on a beforeunload prompt),
// release reloadPending after this delay so AppErrorPage can reveal recovery controls (#14198).
export const CHUNK_RELOAD_FALLBACK_MS = 2_000;

const CHUNK_LOAD_ERROR_PATTERNS = [
  'failed to fetch dynamically imported module',
  'importing a module script failed',
  'error loading dynamically imported module',
  'unable to preload css',
  'chunkloaderror',
  'loading chunk',
] as const;

let reloadPending = false;
let reloadPendingTimer: ReturnType<typeof setTimeout> | null = null;

function clearReloadPending(): void {
  if (reloadPendingTimer !== null) {
    clearTimeout(reloadPendingTimer);
    reloadPendingTimer = null;
  }
  reloadPending = false;
}

export function isChunkReloadPending(): boolean {
  return reloadPending;
}

export function isChunkLoadError(error: unknown): boolean {
  const parts: string[] = [];
  if (typeof error === 'string') {
    parts.push(error);
  } else if (error instanceof Error) {
    if (error.name) parts.push(error.name);
    if (error.message) parts.push(error.message);
  } else if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>;
    if (typeof record['name'] === 'string') parts.push(record['name']);
    if (typeof record['message'] === 'string') parts.push(record['message']);
  }
  if (parts.length === 0) return false;
  const combined = parts.join(' ').toLowerCase();
  return CHUNK_LOAD_ERROR_PATTERNS.some((pattern) => combined.includes(pattern));
}

export interface TryChunkReloadOnceDeps {
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null | undefined;
  now?: (() => number) | undefined;
  reload?: (() => void) | undefined;
}

function defaultSessionStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof window !== 'undefined' ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

function isWithinCooldown(storage: Pick<Storage, 'getItem'>, now: number): boolean {
  const raw = storage.getItem(CHUNK_RELOAD_STORAGE_KEY);
  if (raw === null || raw.trim() === '') return false;
  const lastReload = Number(raw);
  const elapsed = now - lastReload;
  return Number.isFinite(lastReload) && elapsed >= 0 && elapsed < CHUNK_RELOAD_COOLDOWN_MS;
}

// Pure read check so AppErrorPage can suppress error UI before effect execution when a silent reload will run.
export function canTryChunkReload(deps: Pick<TryChunkReloadOnceDeps, 'storage' | 'now'> = {}): boolean {
  const now = (deps.now ?? Date.now)();
  const storage = deps.storage !== undefined ? deps.storage : defaultSessionStorage();
  if (!storage) return false;
  try {
    return !isWithinCooldown(storage, now);
  } catch {
    return false;
  }
}

export function tryChunkReloadOnce(deps: TryChunkReloadOnceDeps = {}): boolean {
  const now = (deps.now ?? Date.now)();
  const storage = deps.storage !== undefined ? deps.storage : defaultSessionStorage();
  if (!storage) {
    return false;
  }
  try {
    if (isWithinCooldown(storage, now)) {
      return false;
    }
    const stamp = String(now);
    storage.setItem(CHUNK_RELOAD_STORAGE_KEY, stamp);
    // Guard against storage implementations that silently drop writes without throwing.
    if (storage.getItem(CHUNK_RELOAD_STORAGE_KEY) !== stamp) {
      return false;
    }
  } catch {
    // Private browsing or blocked storage: skip reload to avoid an unbounded reload loop.
    return false;
  }
  const isDefaultReload = deps.reload === undefined;
  const reload =
    deps.reload ??
    (() => {
      if (typeof window !== 'undefined') window.location.reload();
    });
  // Only flip module-level reloadPending for a real window reload so injected test stubs do not leak state.
  if (isDefaultReload) {
    clearReloadPending();
    reloadPending = true;
  }
  try {
    reload();
  } catch {
    if (isDefaultReload) clearReloadPending();
    return false;
  }
  if (isDefaultReload && CHUNK_RELOAD_FALLBACK_MS > 0) {
    reloadPendingTimer = setTimeout(() => {
      reloadPendingTimer = null;
      reloadPending = false;
    }, CHUNK_RELOAD_FALLBACK_MS);
  }
  return true;
}
