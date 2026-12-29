// SPDX-License-Identifier: AGPL-3.0-only
// User-pinnable sub-apps on the main AppRail sidebar (#12161, Phase A1):
// SSR-safe localStorage store using useSyncExternalStore + cross-tab storage sync,
// scoped per user + org, keyed strictly by canonical org-relative NavItem.to paths
// with no artificial item cap.
import { useCallback, useSyncExternalStore } from 'react';
import { APPS, type AppId, type NavItem } from './apps.ts';
import { fingerprintUserId } from './shell-cache.ts';

export const APP_RAIL_PINS_STORAGE_PREFIX = 'ludy-app-rail-pins-v1:';

export type AppRailPinsStorageLike = Pick<Storage, 'getItem' | 'setItem'> &
  Partial<Pick<Storage, 'removeItem' | 'key'>> & {
    readonly length?: number;
  };

export interface AppRailPinsScope {
  orgId?: string | undefined;
  userId?: string | undefined;
  slug?: string | undefined;
  storage?: AppRailPinsStorageLike | undefined;
}

interface StoredPinnedItems {
  version: 1;
  items: NavItem['to'][];
}

const EMPTY_PINS: readonly NavItem['to'][] = Object.freeze([]);

/**
 * Allowlist of canonical org-relative NavItem.to paths belonging to installed sub-apps.
 * Arbitrary URLs, traversal paths, and non-sub-app shell routes are never accepted.
 */
export const VALID_PINNABLE_NAV_PATHS: ReadonlySet<string> = new Set(
  APPS.flatMap((app) => app.groups.flatMap((group) => group.items.map((item) => item.to))),
);

/**
 * Legacy sub-app pin paths promoted to standalone top-level apps in Model B1 (#13691).
 * Unconditionally suppressed in `resolvePinnedNavItems` so unpinning a standalone app never
 * resurrects a stale legacy pin inside the Pinned section, while Business Suite sub-app pins
 * remain fully pinnable and synced via Postgres.
 */
export const PROMOTED_STANDALONE_APP_BY_PIN_PATH: Readonly<Record<string, AppId>> = Object.freeze({
  '/$slug/mail': 'mail',
  '/$slug/calendar': 'calendar',
  '/$slug/meetings': 'meetings',
  '/$slug/tasks': 'work',
  '/$slug/notes': 'notes',
});

export function isPromotedStandalonePinPath(path: unknown): path is NavItem['to'] {
  return typeof path === 'string' && Object.hasOwn(PROMOTED_STANDALONE_APP_BY_PIN_PATH, path);
}

export function promotedPinPathsForApp(appId: AppId): NavItem['to'][] {
  return Object.entries(PROMOTED_STANDALONE_APP_BY_PIN_PATH)
    .filter(([, id]) => id === appId)
    .map(([path]) => path as NavItem['to']);
}

export function isCanonicalPinnablePath(path: unknown): path is NavItem['to'] {
  return typeof path === 'string' && VALID_PINNABLE_NAV_PATHS.has(path);
}

const memoryStore = new Map<string, readonly NavItem['to'][]>();
const memoryFailedKeys = new Set<string>();
const customFallbacks = new WeakMap<
  AppRailPinsStorageLike,
  { store: Map<string, readonly NavItem['to'][]>; failedKeys: Set<string> }
>();
const listenersByKey = new Map<string, Set<() => void>>();
const snapshotCache = new Map<string, { cacheKey: string; items: readonly NavItem['to'][] }>();
let stopWindowStorageListener: (() => void) | null = null;
let clearGeneration = 0;

function browserStorageOrNull(): AppRailPinsStorageLike | null {
  try {
    return typeof window === 'undefined' ? null : (window.localStorage ?? null);
  } catch {
    return null;
  }
}

function fallbackStateFor(customStorage?: AppRailPinsStorageLike) {
  if (!customStorage) return { store: memoryStore, failedKeys: memoryFailedKeys };
  let entry = customFallbacks.get(customStorage);
  if (!entry) {
    entry = { store: new Map<string, readonly NavItem['to'][]>(), failedKeys: new Set<string>() };
    customFallbacks.set(customStorage, entry);
  }
  return entry;
}

export function appRailPinsStorageKey(scope: Omit<AppRailPinsScope, 'storage'> | null | undefined): string | null {
  if (!scope) return null;
  const orgPart = scope.orgId?.trim() || scope.slug?.trim() || '';
  if (!orgPart) return null;
  const userPart = scope.userId?.trim() ? fingerprintUserId(scope.userId) : 'anon';
  return `${APP_RAIL_PINS_STORAGE_PREFIX}${userPart}:${encodeURIComponent(orgPart)}`;
}

function normalizePinnedList(raw: unknown): readonly NavItem['to'][] {
  if (!Array.isArray(raw)) return EMPTY_PINS;
  const seen = new Set<string>();
  const out: NavItem['to'][] = [];
  for (const entry of raw) {
    if (!isCanonicalPinnablePath(entry) || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out.length === 0 ? EMPTY_PINS : Object.freeze(out);
}

function parseStoredPayload(raw: string): readonly NavItem['to'][] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return EMPTY_PINS;
    const record = parsed as Record<string, unknown>;
    if (record['version'] !== 1) return EMPTY_PINS;
    return normalizePinnedList(record['items']);
  } catch {
    return EMPTY_PINS;
  }
}

function notifyKeyListeners(key: string): void {
  const set = listenersByKey.get(key);
  if (!set) return;
  for (const listener of set) listener();
}

function notifyAllListeners(): void {
  for (const set of listenersByKey.values()) {
    for (const listener of set) listener();
  }
}

function readByKey(key: string, customStorage?: AppRailPinsStorageLike): readonly NavItem['to'][] {
  const store = customStorage ?? browserStorageOrNull();
  const fallback = fallbackStateFor(customStorage);
  if (!store || fallback.failedKeys.has(key)) {
    return fallback.store.get(key) ?? EMPTY_PINS;
  }
  try {
    const raw = store.getItem(key);
    if (raw === null) return EMPTY_PINS;
    if (!customStorage) {
      const cached = snapshotCache.get(key);
      if (cached && cached.cacheKey === raw) return cached.items;
      const items = parseStoredPayload(raw);
      snapshotCache.set(key, { cacheKey: raw, items });
      return items;
    }
    return parseStoredPayload(raw);
  } catch {
    return fallback.store.get(key) ?? EMPTY_PINS;
  }
}

function writeByKey(
  key: string,
  items: readonly NavItem['to'][],
  customStorage?: AppRailPinsStorageLike,
): readonly NavItem['to'][] {
  const normalized = normalizePinnedList(items);
  const store = customStorage ?? browserStorageOrNull();
  const fallback = fallbackStateFor(customStorage);
  fallback.store.set(key, normalized);
  if (store) {
    try {
      if (normalized.length === 0) {
        if (typeof store.removeItem === 'function') {
          store.removeItem(key);
        } else {
          const payload: StoredPinnedItems = { version: 1, items: [] };
          store.setItem(key, JSON.stringify(payload));
        }
      } else {
        const payload: StoredPinnedItems = { version: 1, items: [...normalized] };
        const serialized = JSON.stringify(payload);
        store.setItem(key, serialized);
        if (!customStorage) {
          snapshotCache.set(key, { cacheKey: serialized, items: normalized });
        }
      }
      fallback.failedKeys.delete(key);
    } catch {
      fallback.failedKeys.add(key);
    }
  }
  if (!customStorage) {
    if (normalized.length === 0) snapshotCache.delete(key);
    notifyKeyListeners(key);
  }
  return normalized;
}

export function readAppRailPins(scope: AppRailPinsScope | null | undefined): readonly NavItem['to'][] {
  const key = appRailPinsStorageKey(scope);
  if (!key) return EMPTY_PINS;
  if (!scope?.storage && typeof window === 'undefined') return EMPTY_PINS;
  return readByKey(key, scope?.storage);
}

/**
 * Replaces the cached pinned paths for `scope` with an authoritative list (for example hydrated
 * from Postgres via `navPrefs.get`). Normalizes against the canonical allowlist and skips writing
 * or notifying subscribers when the list is already identical.
 */
export function replaceAppRailPins(
  scope: AppRailPinsScope | null | undefined,
  paths: readonly string[],
): readonly NavItem['to'][] {
  const key = appRailPinsStorageKey(scope);
  if (!key) return EMPTY_PINS;
  if (!scope?.storage && typeof window === 'undefined') return EMPTY_PINS;
  const current = readByKey(key, scope?.storage);
  const next = normalizePinnedList(paths);
  if (current.length === next.length && current.every((item, idx) => item === next[idx])) {
    return current;
  }
  return writeByKey(key, next, scope?.storage);
}

export function toggleAppRailPin(
  scope: AppRailPinsScope | null | undefined,
  to: NavItem['to'],
): readonly NavItem['to'][] {
  const key = appRailPinsStorageKey(scope);
  if (!key) return EMPTY_PINS;
  if (!scope?.storage && typeof window === 'undefined') return EMPTY_PINS;
  const current = readByKey(key, scope?.storage);
  if (!isCanonicalPinnablePath(to)) return current;
  const exists = current.includes(to);
  const next = exists ? current.filter((item) => item !== to) : [...current, to];
  return writeByKey(key, next, scope?.storage);
}

export function unpinAppRailItem(
  scope: AppRailPinsScope | null | undefined,
  to: NavItem['to'],
): readonly NavItem['to'][] {
  const key = appRailPinsStorageKey(scope);
  if (!key) return EMPTY_PINS;
  if (!scope?.storage && typeof window === 'undefined') return EMPTY_PINS;
  const current = readByKey(key, scope?.storage);
  if (!current.includes(to)) return current;
  return writeByKey(
    key,
    current.filter((item) => item !== to),
    scope?.storage,
  );
}

export function reorderAppRailPin(
  scope: AppRailPinsScope | null | undefined,
  to: NavItem['to'],
  direction: 'up' | 'down',
  visiblePaths?: ReadonlySet<string>,
): readonly NavItem['to'][] {
  const key = appRailPinsStorageKey(scope);
  if (!key) return EMPTY_PINS;
  if (!scope?.storage && typeof window === 'undefined') return EMPTY_PINS;
  const current = readByKey(key, scope?.storage);
  const index = current.indexOf(to);
  if (index === -1) return current;

  const step = direction === 'up' ? -1 : 1;
  let targetIndex = index + step;
  if (visiblePaths) {
    while (targetIndex >= 0 && targetIndex < current.length && !visiblePaths.has(current[targetIndex]!)) {
      targetIndex += step;
    }
  }
  if (targetIndex < 0 || targetIndex >= current.length || targetIndex === index) return current;

  const next = [...current];
  next.splice(index, 1);
  next.splice(targetIndex, 0, to);
  return writeByKey(key, next, scope?.storage);
}

/**
 * Clears pinned sub-apps for a specific scope, or all persisted pinned sub-apps across
 * all users/orgs when called without a scope (for logout and user-switch cleanup).
 */
export function clearAppRailPins(scope?: AppRailPinsScope): void {
  const store = scope?.storage ?? browserStorageOrNull();
  const fallback = fallbackStateFor(scope?.storage);
  const key = appRailPinsStorageKey(scope);
  clearGeneration += 1;

  if (key) {
    fallback.store.delete(key);
    fallback.failedKeys.delete(key);
    if (store) {
      try {
        store.removeItem?.(key);
        store.removeItem?.(`${key}:dirty`);
        store.removeItem?.(`${key}:ops`);
      } catch {
        // Ignore storage errors during cleanup.
      }
    }
    if (!scope?.storage) {
      snapshotCache.delete(key);
      notifyKeyListeners(key);
    }
    return;
  }

  fallback.store.clear();
  fallback.failedKeys.clear();
  if (store && typeof store.length === 'number' && typeof store.key === 'function') {
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < store.length; i += 1) {
        const k = store.key(i);
        if (typeof k === 'string' && k.startsWith(APP_RAIL_PINS_STORAGE_PREFIX)) keysToRemove.push(k);
      }
      for (const k of keysToRemove) {
        try {
          store.removeItem?.(k);
        } catch {
          // Ignore individual removal errors.
        }
      }
    } catch {
      // Ignore storage enumeration failures.
    }
  }
  if (!scope?.storage) {
    snapshotCache.clear();
    notifyAllListeners();
  }
}

/**
 * Resolves stored pinned paths against the org's already-filtered NAV list so apps_off,
 * LUDY_MODULES, role visibility, and isGlobalPack are enforced automatically without
 * losing saved preferences when a module is temporarily toggled off.
 */
export function resolvePinnedNavItems(
  pinnedPaths: readonly NavItem['to'][],
  visibleNav: readonly NavItem[],
): NavItem[] {
  if (pinnedPaths.length === 0 || visibleNav.length === 0) return [];
  const byPath = new Map<string, NavItem>();
  for (const item of visibleNav) {
    if (!byPath.has(item.to)) byPath.set(item.to, item);
  }
  const seen = new Set<string>();
  const resolved: NavItem[] = [];
  for (const path of pinnedPaths) {
    if (!isCanonicalPinnablePath(path) || isPromotedStandalonePinPath(path) || seen.has(path)) continue;
    const match = byPath.get(path);
    if (match) {
      seen.add(path);
      resolved.push(match);
    }
  }
  return resolved;
}

function attachWindowStorageSync(): void {
  if (stopWindowStorageListener || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea && event.storageArea !== browserStorageOrNull()) return;
    if (event.key === null) {
      memoryStore.clear();
      memoryFailedKeys.clear();
      snapshotCache.clear();
      notifyAllListeners();
      return;
    }
    if (!event.key.startsWith(APP_RAIL_PINS_STORAGE_PREFIX)) return;
    memoryFailedKeys.delete(event.key);
    memoryStore.delete(event.key);
    snapshotCache.delete(event.key);
    notifyKeyListeners(event.key);
  };
  window.addEventListener('storage', onStorage);
  stopWindowStorageListener = () => {
    window.removeEventListener('storage', onStorage);
    stopWindowStorageListener = null;
  };
}

export function subscribeAppRailPins(
  scope: Omit<AppRailPinsScope, 'storage'> | null | undefined,
  listener: () => void,
): () => void {
  const key = appRailPinsStorageKey(scope);
  if (!key) return () => {};
  let set = listenersByKey.get(key);
  if (!set) {
    set = new Set();
    listenersByKey.set(key, set);
  }
  set.add(listener);
  attachWindowStorageSync();
  return () => {
    const currentSet = listenersByKey.get(key);
    currentSet?.delete(listener);
    if (currentSet && currentSet.size === 0) listenersByKey.delete(key);
    if (listenersByKey.size === 0) stopWindowStorageListener?.();
  };
}

export function useAppRailPins(
  scope: Omit<AppRailPinsScope, 'storage'> | null | undefined,
): readonly NavItem['to'][] {
  const key = appRailPinsStorageKey(scope);
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!key) return () => {};
      let set = listenersByKey.get(key);
      if (!set) {
        set = new Set();
        listenersByKey.set(key, set);
      }
      set.add(listener);
      attachWindowStorageSync();
      return () => {
        const currentSet = listenersByKey.get(key);
        currentSet?.delete(listener);
        if (currentSet && currentSet.size === 0) listenersByKey.delete(key);
        if (listenersByKey.size === 0) stopWindowStorageListener?.();
      };
    },
    [key],
  );
  const getSnapshot = useCallback(() => {
    if (!key || typeof window === 'undefined') return EMPTY_PINS;
    return readByKey(key);
  }, [key]);
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_PINS);
}

export type AppRailPinEditOp =
  | { type: 'toggle'; to: NavItem['to'] }
  | { type: 'pin'; to: NavItem['to'] }
  | { type: 'unpin'; to: NavItem['to'] }
  | { type: 'reorder'; to: NavItem['to']; direction: 'up' | 'down'; visiblePaths?: ReadonlySet<string> | undefined };

export interface AppRailPinSyncSaved {
  pinnedPaths: string[];
  updatedAt: string | null;
}

export interface AppRailPinSyncControllerOptions {
  maxServerPaths?: number | undefined;
  saveToServer: (slug: string, pinnedPaths: string[]) => Promise<AppRailPinSyncSaved>;
  onServerSaved?: ((scopeKey: string, slug: string, saved: AppRailPinSyncSaved) => void) | undefined;
}

interface ScopeSyncState {
  hydrated: boolean;
  migrated: boolean;
  inFlight: boolean;
  dirtyPayload: string[] | null;
  pendingPayload: string[] | null;
  pendingSlug: string | null;
  queuedOps: AppRailPinEditOp[];
  unknownServerPaths: string[];
}

function dirtyStorageKey(scope: AppRailPinsScope): string | null {
  const base = appRailPinsStorageKey(scope);
  return base ? `${base}:dirty` : null;
}

function opsStorageKey(scope: AppRailPinsScope): string | null {
  const base = appRailPinsStorageKey(scope);
  return base ? `${base}:ops` : null;
}

type StoredQueuedOp =
  | { type: 'pin'; to: NavItem['to'] }
  | { type: 'unpin'; to: NavItem['to'] }
  | { type: 'reorder'; to: NavItem['to']; direction: 'up' | 'down'; visiblePaths?: string[] | undefined };

function readQueuedOps(scope: AppRailPinsScope): AppRailPinEditOp[] {
  const key = opsStorageKey(scope);
  if (!key) return [];
  const store = scope.storage ?? browserStorageOrNull();
  if (!store) return [];
  try {
    const raw = store.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const ops: AppRailPinEditOp[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.to !== 'string' || !isCanonicalPinnablePath(rec.to)) continue;
      if (rec.type === 'pin' || rec.type === 'unpin') {
        ops.push({ type: rec.type, to: rec.to });
      } else if (rec.type === 'reorder' && (rec.direction === 'up' || rec.direction === 'down')) {
        const vp =
          Array.isArray(rec.visiblePaths) && rec.visiblePaths.every((p) => typeof p === 'string')
            ? new Set<string>(rec.visiblePaths)
            : undefined;
        ops.push({ type: 'reorder', to: rec.to, direction: rec.direction, visiblePaths: vp });
      }
    }
    return ops;
  } catch {
    return [];
  }
}

function writeQueuedOps(scope: AppRailPinsScope, ops: readonly AppRailPinEditOp[]): void {
  const key = opsStorageKey(scope);
  if (!key) return;
  const store = scope.storage ?? browserStorageOrNull();
  if (!store) return;
  try {
    if (ops.length === 0) {
      if (typeof store.removeItem === 'function') {
        store.removeItem(key);
      } else {
        store.setItem(key, '');
      }
      return;
    }
    const serialized: StoredQueuedOp[] = ops
      .filter((op): op is Exclude<AppRailPinEditOp, { type: 'toggle' }> => op.type !== 'toggle')
      .map((op) =>
        op.type === 'reorder'
          ? {
              type: 'reorder',
              to: op.to,
              direction: op.direction,
              visiblePaths: op.visiblePaths ? Array.from(op.visiblePaths) : undefined,
            }
          : { type: op.type, to: op.to },
      );
    store.setItem(key, JSON.stringify(serialized));
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

function readDirtyPayload(scope: AppRailPinsScope): string[] | null {
  const key = dirtyStorageKey(scope);
  if (!key) return null;
  const store = scope.storage ?? browserStorageOrNull();
  if (!store) return null;
  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) return null;
    return parsed as string[];
  } catch {
    return null;
  }
}

function writeDirtyPayload(scope: AppRailPinsScope, payload: readonly string[] | null): void {
  const key = dirtyStorageKey(scope);
  if (!key) return;
  const store = scope.storage ?? browserStorageOrNull();
  if (!store) return;
  try {
    if (payload !== null) {
      store.setItem(key, JSON.stringify(payload));
    } else if (typeof store.removeItem === 'function') {
      store.removeItem(key);
    } else {
      store.setItem(key, '');
    }
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

function applyPinEditOp(list: readonly NavItem['to'][], op: AppRailPinEditOp): NavItem['to'][] {
  if (op.type === 'pin') {
    if (!isCanonicalPinnablePath(op.to)) return [...list];
    return list.includes(op.to) ? [...list] : [...list, op.to];
  }
  if (op.type === 'toggle') {
    if (!isCanonicalPinnablePath(op.to)) return [...list];
    return list.includes(op.to) ? list.filter((item) => item !== op.to) : [...list, op.to];
  }
  if (op.type === 'unpin') {
    return list.filter((item) => item !== op.to);
  }
  const index = list.indexOf(op.to);
  if (index === -1) return [...list];
  const step = op.direction === 'up' ? -1 : 1;
  let targetIndex = index + step;
  if (op.visiblePaths) {
    while (targetIndex >= 0 && targetIndex < list.length && !op.visiblePaths.has(list[targetIndex]!)) {
      targetIndex += step;
    }
  }
  if (targetIndex < 0 || targetIndex >= list.length || targetIndex === index) return [...list];
  const next = [...list];
  next.splice(index, 1);
  next.splice(targetIndex, 0, op.to);
  return next;
}

/**
 * Coordinates optimistic localStorage updates with serialized, per-scope Postgres sync (#12196):
 * - Binds every save explicitly to its org `slug` and only flushes/publishes when that scope is active
 *   (never flushing or publishing when `activeScopeKey` is `null` or another org).
 * - At most one `set` request in flight per user+org scope (coalescing rapid edits so older
 *   requests can never overwrite newer ones in Postgres).
 * - Edits triggered before initial `navPrefs.get` hydration are applied optimistically locally
 *   and queued as idempotent intents (`pin`/`unpin`/`reorder`) to replay on top of the hydrated list.
 * - Preserves unknown server paths (from newer client builds during rolling deploys) when saving.
 * - Persists failed-save dirty state per scope in localStorage and retries on hydration / reconnect.
 */
export function createAppRailPinSyncController(options: AppRailPinSyncControllerOptions) {
  const maxServerPaths = options.maxServerPaths ?? 50;
  const states = new Map<string, ScopeSyncState>();
  let activeScopeKey: string | null = null;
  let controllerGen = clearGeneration;

  const syncGen = (): void => {
    if (controllerGen !== clearGeneration) {
      states.clear();
      controllerGen = clearGeneration;
    }
  };

  const getState = (scopeKey: string, scope?: AppRailPinsScope): ScopeSyncState => {
    syncGen();
    let state = states.get(scopeKey);
    if (!state) {
      state = {
        hydrated: false,
        migrated: false,
        inFlight: false,
        dirtyPayload: scope ? readDirtyPayload(scope) : null,
        pendingPayload: null,
        pendingSlug: null,
        queuedOps: scope ? readQueuedOps(scope) : [],
        unknownServerPaths: [],
      };
      states.set(scopeKey, state);
    }
    return state;
  };

  const buildServerPayload = (localPins: readonly NavItem['to'][], unknownServerPaths: readonly string[]): string[] => {
    const seen = new Set<string>();
    const combined: string[] = [];
    for (const p of [...localPins, ...unknownServerPaths]) {
      if (isPromotedStandalonePinPath(p) || seen.has(p)) continue;
      seen.add(p);
      combined.push(p);
      if (combined.length >= maxServerPaths) break;
    }
    return combined;
  };

  const flushScope = (scope: AppRailPinsScope, scopeKey: string, slug: string): void => {
    const state = getState(scopeKey, scope);
    if (state.inFlight || state.pendingPayload === null) return;
    if (activeScopeKey !== scopeKey) return;
    const gen = clearGeneration;
    const payload = state.pendingPayload;
    const targetSlug = state.pendingSlug ?? slug;
    state.pendingPayload = null;
    state.pendingSlug = null;
    state.inFlight = true;
    void options
      .saveToServer(targetSlug, payload)
      .then(
        (saved) => {
          state.inFlight = false;
          if (gen !== clearGeneration) return;
          if (state.pendingPayload === null) {
            state.dirtyPayload = null;
            writeDirtyPayload(scope, null);
          } else {
            state.dirtyPayload = state.pendingPayload;
            writeDirtyPayload(scope, state.pendingPayload);
          }
          if (activeScopeKey === scopeKey) {
            options.onServerSaved?.(scopeKey, targetSlug, saved);
            if (state.pendingPayload !== null) {
              flushScope(scope, scopeKey, targetSlug);
            }
          }
        },
        () => {
          state.inFlight = false;
          if (gen !== clearGeneration) return;
          const retryPayload = state.pendingPayload ?? payload;
          state.dirtyPayload = retryPayload;
          writeDirtyPayload(scope, retryPayload);
        },
      );
  };

  const enqueuePayload = (scope: AppRailPinsScope, scopeKey: string, slug: string, payload: string[]): void => {
    const state = getState(scopeKey, scope);
    state.pendingPayload = payload;
    state.pendingSlug = slug;
    state.dirtyPayload = payload;
    writeDirtyPayload(scope, payload);
    flushScope(scope, scopeKey, slug);
  };

  const enqueueSave = (scope: AppRailPinsScope, scopeKey: string, slug: string, localPins: readonly NavItem['to'][]): void => {
    const state = getState(scopeKey, scope);
    enqueuePayload(scope, scopeKey, slug, buildServerPayload(localPins, state.unknownServerPaths));
  };

  return {
    setActiveScope(scopeKey: string | null) {
      syncGen();
      activeScopeKey = scopeKey;
    },

    onServerData(scope: AppRailPinsScope, scopeKey: string, slug: string, data: AppRailPinSyncSaved): void {
      const state = getState(scopeKey, scope);
      const unknown = data.pinnedPaths.filter((p) => !isCanonicalPinnablePath(p) && !isPromotedStandalonePinPath(p));
      state.unknownServerPaths = Array.from(new Set(unknown));

      if (state.inFlight) return;
      if (state.pendingPayload !== null) {
        flushScope(scope, scopeKey, slug);
        return;
      }

      // If a previous save failed while offline (or before reload), replay any pre-hydration edits onto
      // the saved dirty payload, clear queuedOps, and retry before letting stale server data overwrite it.
      if (state.dirtyPayload !== null) {
        state.hydrated = true;
        let retryList: NavItem['to'][] = [...normalizePinnedList(state.dirtyPayload)];
        const dirtyUnknown = state.dirtyPayload.filter((p) => !isCanonicalPinnablePath(p) && !isPromotedStandalonePinPath(p));
        if (state.queuedOps.length > 0) {
          const ops = state.queuedOps.splice(0);
          writeQueuedOps(scope, []);
          for (const op of ops) retryList = applyPinEditOp(retryList, op);
          replaceAppRailPins(scope, retryList);
        }
        const mergedPayload = buildServerPayload(retryList, [...dirtyUnknown, ...state.unknownServerPaths]);
        state.dirtyPayload = mergedPayload;
        writeDirtyPayload(scope, mergedPayload);
        enqueuePayload(scope, scopeKey, slug, mergedPayload);
        return;
      }

      if (data.updatedAt !== null) {
        const base = replaceAppRailPins(scope, data.pinnedPaths);
        state.hydrated = true;
        state.migrated = true;
        if (state.queuedOps.length > 0) {
          const ops = state.queuedOps.splice(0);
          writeQueuedOps(scope, []);
          let next: NavItem['to'][] = [...base];
          for (const op of ops) next = applyPinEditOp(next, op);
          const merged = replaceAppRailPins(scope, next);
          enqueueSave(scope, scopeKey, slug, merged);
        }
        return;
      }

      // No server row yet (updatedAt === null): migrate existing Phase A1 local pins once, or apply queued ops.
      state.hydrated = true;
      if (state.queuedOps.length > 0) {
        state.queuedOps.splice(0);
        writeQueuedOps(scope, []);
        state.migrated = true;
        enqueueSave(scope, scopeKey, slug, readAppRailPins(scope));
        return;
      }
      if (!state.migrated) {
        state.migrated = true;
        const localPins = readAppRailPins(scope);
        if (localPins.length > 0) {
          enqueueSave(scope, scopeKey, slug, localPins);
        }
      }
    },

    applyEdit(scope: AppRailPinsScope, scopeKey: string, slug: string, op: AppRailPinEditOp): readonly NavItem['to'][] {
      const state = getState(scopeKey, scope);
      const prev = readAppRailPins(scope);
      const next =
        op.type === 'toggle'
          ? toggleAppRailPin(scope, op.to)
          : op.type === 'pin'
            ? prev.includes(op.to)
              ? prev
              : toggleAppRailPin(scope, op.to)
            : op.type === 'unpin'
              ? unpinAppRailItem(scope, op.to)
              : reorderAppRailPin(scope, op.to, op.direction, op.visiblePaths);

      if (next.length === prev.length && next.every((item, idx) => item === prev[idx])) {
        return next;
      }
      if (!state.hydrated) {
        // Resolve toggle into an idempotent pin/unpin intent so replay on top of hydrated server data never inverts.
        const resolvedOp: AppRailPinEditOp =
          op.type === 'toggle' ? { type: next.includes(op.to) ? 'pin' : 'unpin', to: op.to } : op;
        state.queuedOps.push(resolvedOp);
        writeQueuedOps(scope, state.queuedOps);
        return next;
      }
      enqueueSave(scope, scopeKey, slug, next);
      return next;
    },

    retryDirty(scope: AppRailPinsScope, scopeKey: string, slug: string): void {
      const state = getState(scopeKey, scope);
      if (state.inFlight) return;
      if (state.pendingPayload !== null) {
        flushScope(scope, scopeKey, slug);
        return;
      }
      if (state.dirtyPayload !== null) {
        enqueuePayload(scope, scopeKey, slug, state.dirtyPayload);
      }
    },
  };
}
