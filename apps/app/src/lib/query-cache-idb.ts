// SPDX-License-Identifier: AGPL-3.0-only
// Per-query granular IndexedDB cache persister for TanStack Query (#13280).
// Uses native IndexedDB Structured Clone (one record per query, never a monolithic JSON blob),
// enforces a strict opt-in query-key allowlist with defense-in-depth denylisting of sensitive domains,
// namespaces every record by (userFingerprint, orgScope, CACHE_VERSION, queryHash), enforces 24h TTL
// and per-scope LRU + byte budgets, hydrates before first render within a tight timeout, and wipes
// across all open tabs via BroadcastChannel ('ludy-cache-sync') on logout, 401, or user switch.
import { hashKey, type QueryClient, type QueryKey } from '@tanstack/react-query';
import { jwtClaims } from './oauth-login.ts';
import { parseOrgPathname } from './org-path.ts';
import { isInPersonCeremonyIsolated, isSignCeremonyPathname } from './sign-hash.ts';

export const QUERY_CACHE_DB_NAME = 'ludy-query-cache';
export const QUERY_CACHE_STORE_NAME = 'entries';
export const QUERY_CACHE_DB_VERSION = 1;
export const QUERY_CACHE_VERSION = 1;

function resolveDefaultBuildTag(): string {
  try {
    const metaEnv = (import.meta as { env?: Record<string, unknown> }).env;
    const rawCacheBuild =
      typeof metaEnv?.['VITE_QUERY_CACHE_BUILD'] === 'string' ? metaEnv['VITE_QUERY_CACHE_BUILD'].trim() : '';
    const rawViteBuild = typeof metaEnv?.['VITE_BUILD'] === 'string' ? metaEnv['VITE_BUILD'].trim() : '';
    const raw = rawCacheBuild || rawViteBuild;
    if (raw) {
      const compact = raw.replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 16);
      if (compact) return compact;
    }
  } catch {
    // Ignore when import.meta.env is unavailable.
  }
  return 'dev';
}

/** Build tag tying persisted cache entries to the deployed app bundle so schema deploys auto-bust (#13280). */
export const QUERY_CACHE_BUILD_TAG: string = resolveDefaultBuildTag();
export const QUERY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const QUERY_CACHE_BOOT_TIMEOUT_MS = 80;
export const QUERY_CACHE_WIPE_TIMEOUT_MS = 150;
export const QUERY_CACHE_MAX_ENTRIES_PER_SCOPE = 80;
export const QUERY_CACHE_MAX_BYTES_PER_SCOPE = 3 * 1024 * 1024;
export const QUERY_CACHE_MAX_ENTRY_BYTES = 512 * 1024;
export const QUERY_CACHE_CHANNEL_NAME = 'ludy-cache-sync';
export const QUERY_CACHE_STORAGE_SYNC_KEY = 'ludy-cache-sync-v1';
export const QUERY_CACHE_PENDING_WIPE_KEY = 'ludy-query-cache-wipe-pending-v1';

export const USER_CACHE_SCOPE = '__user__';
const AUTH_LOCAL_STORAGE_KEY = 'ludy-auth';

export type QueryCacheWipeReason =
  | 'logout'
  | 'user_switch'
  | 'org_revoked'
  | 'session_expired'
  | 'manual';

export interface PersistedQueryEntry {
  /** Composite primary key: `${userFingerprint}:${orgScope}:v${version}:${buildTag}:${queryHash}` */
  id: string;
  /** Indexed scope key: `${userFingerprint}:${orgScope}` */
  scopeKey: string;
  userFingerprint: string;
  orgScope: string;
  version: number;
  buildTag?: string | undefined;
  queryHash: string;
  queryKey: QueryKey;
  data: unknown;
  dataUpdatedAt: number;
  persistedAt: number;
  lastAccessedAt: number;
  approxBytes: number;
}

export interface PersistableQueryClassification {
  scope: 'user' | 'org';
  path: string;
  orgIdInKey?: string | undefined;
}

export interface CacheSyncWipeMessage {
  type: 'wipe';
  reason: QueryCacheWipeReason;
  senderId: string;
  orgId?: string | undefined;
  at: number;
}

export interface BroadcastChannelLike {
  postMessage: (message: unknown) => void;
  close: () => void;
  onmessage: ((event: MessageEvent) => void) | null;
}

export type BroadcastChannelFactory = (name: string) => BroadcastChannelLike;
export type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface QueryCacheRuntimeDeps {
  indexedDB?: IDBFactory | null | undefined;
  storage?: StorageLike | null | undefined;
  createChannel?: BroadcastChannelFactory | null | undefined;
  now?: (() => number) | undefined;
  isIsolated?: (() => boolean) | undefined;
  pathname?: (() => string) | undefined;
  senderId?: string | undefined;
  buildTag?: string | undefined;
}

interface MeCacheShape {
  userId?: unknown;
  orgs?: ReadonlyArray<{ orgId?: unknown; slug?: unknown }>;
}

// Defense-in-depth denylist checked BEFORE allowlist lookup.
// Any sensitive, privileged, PII-heavy, financial-ledger, signing, auth, or credential root namespace
// is unconditionally rejected so it can never be persisted to IndexedDB.
const DENYLISTED_ROOT_SEGMENTS: ReadonlySet<string> = new Set([
  'hr',
  'auth',
  'sessions',
  'oauth',
  'mfa',
  'stepup',
  'credentials',
  'tokens',
  'secrets',
  'keys',
  'audit',
  'personaldata',
  'sign',
  'bank',
  'bankfeeds',
  'ledger',
  'vat',
  'journal',
  'vouchers',
  'documents',
  'files',
  'attachments',
  'aiconnections',
  'mcp',
  'payroll',
  'billing',
  'payments',
  'payouts',
  'tax',
  'exports',
  'imports',
  'bookentities',
  'contacts',
  'customers',
  'vendors',
]);

const DENYLISTED_SEGMENT_SUBSTRINGS = [
  'password',
  'secret',
  'token',
  'credential',
  'salary',
  'payroll',
  'cccd',
  'attachment',
  'sealed',
  'stepup',
  'mfa',
  'oauth',
  'session',
] as const;

// Explicit opt-in allowlist of user-scoped oRPC query paths.
const ALLOWLISTED_USER_PATHS: ReadonlySet<string> = new Set([
  'me.get',
]);

// Explicit opt-in allowlist of org-scoped oRPC query paths (shell metadata, navigation, list previews).
const ALLOWLISTED_ORG_PATHS: ReadonlySet<string> = new Set([
  'org.apps',
  'org.get',
  'ai.meter',
  'navPrefs.get',
  'today.list',
  'tasks.list',
  'calendar.unifiedRange',
  'projects.list',
  'projects.settings.get',
  'projects.comms.inbox.list',
  'notes.todos.lists.list',
  'notes.todos.myWork',
  'notes.notebooks.list',
  'conversations.counts',
  'conversations.inboxFacets',
  'conversations.list',
  'channels.list',
  'inbox.list',
  'notifications.list',
  'social.notifications.list',
  'social.reviewInbox',
  'social.attentionInbox',
  'messenger.channelList',
]);

const ALLOWLISTED_ORPC_PREFIXES: readonly (readonly string[])[] = [
  ...Array.from(ALLOWLISTED_USER_PATHS, (path) => path.split('.')),
  ...Array.from(ALLOWLISTED_ORG_PATHS, (path) => path.split('.')),
];

const ALLOWLISTED_CUSTOM_PREFIXES: readonly QueryKey[] = [
  ['coworker-chat', 'coworkers'],
  ['coworker-chat', 'threads'],
  ['coworker-chat', 'events'],
];

const hydratedTimestampsByClient = new WeakMap<QueryClient, Map<string, number>>();

let cachedDbPromise: Promise<IDBDatabase | null> | null = null;
let cachedDbFactory: IDBFactory | null = null;
let wipeGeneration = 0;
let hydrationEpoch = 0;
let activeWipeCount = 0;
let bootHydratedState: {
  userFingerprint: string;
  orgSlug: string | null;
  orgId: string | null;
} | null = null;

/**
 * Cancels any in-flight boot or org-switch IndexedDB hydration so stale reads can never commit
 * entries into a different org's QueryClient (#13280).
 */
export function cancelPendingHydration(): void {
  hydrationEpoch += 1;
}

function createTabSenderId(): string {
  try {
    if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    // Fallback below.
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const TAB_SENDER_ID = createTabSenderId();

/**
 * Computes a deterministic, non-reversible 64-bit hex fingerprint of an internal user ID.
 * Mirrors shell-cache.ts without importing shell-cache.ts (avoiding partial-mock coupling in tests).
 */
export function fingerprintCacheUserId(userId: string): string {
  const trimmed = userId.trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code ^ ((i + 1) * 31);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function defaultIndexedDB(): IDBFactory | null {
  try {
    return typeof globalThis.indexedDB !== 'undefined' ? globalThis.indexedDB : null;
  } catch {
    return null;
  }
}

function defaultLocalStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' ? (window.localStorage ?? null) : null;
  } catch {
    return null;
  }
}

function defaultCreateChannel(name: string): BroadcastChannelLike | null {
  try {
    if (typeof globalThis.BroadcastChannel === 'function') {
      return new globalThis.BroadcastChannel(name);
    }
  } catch {
    // Private browsing or blocked BroadcastChannel.
  }
  return null;
}

function defaultPathname(): string {
  try {
    return typeof window !== 'undefined' ? window.location.pathname : '';
  } catch {
    return '';
  }
}

function isCeremonyBlocked(deps?: QueryCacheRuntimeDeps): boolean {
  try {
    if ((deps?.isIsolated ?? isInPersonCeremonyIsolated)()) return true;
    const pathname = (deps?.pathname ?? defaultPathname)();
    return isSignCeremonyPathname(pathname);
  } catch {
    return true;
  }
}

function segmentHasDeniedKeyword(segment: string): boolean {
  const lower = segment.toLowerCase();
  for (const token of DENYLISTED_SEGMENT_SUBSTRINGS) {
    if (lower.includes(token)) return true;
  }
  return false;
}

function isSafeConversationsListInput(input: unknown): boolean {
  if (input === undefined || input === null) return true;
  if (typeof input !== 'object' || Array.isArray(input)) return false;
  const record = input as Record<string, unknown>;
  // Never persist cursor pagination pages or ad-hoc search result lists.
  if (record['olderPage'] !== undefined && record['olderPage'] !== null) return false;
  const q = record['q'];
  if (typeof q === 'string' && q.trim() !== '') return false;
  return true;
}

/**
 * Classifies a TanStack Query key against the strict opt-in allowlist and defense-in-depth denylist.
 * Returns `null` for every sensitive, unknown, or non-allowlisted query key.
 */
export function classifyPersistableQuery(queryKey: QueryKey): PersistableQueryClassification | null {
  if (!Array.isArray(queryKey) || queryKey.length === 0) return null;

  const first = queryKey[0];

  // 1. Standard oRPC TanStack Query keys: [string[], { type?: 'query', input?: unknown }?]
  if (Array.isArray(first)) {
    if (first.length === 0 || !first.every((s): s is string => typeof s === 'string' && s.length > 0)) {
      return null;
    }
    const rootLower = first[0]!.toLowerCase();
    if (DENYLISTED_ROOT_SEGMENTS.has(rootLower)) return null;
    if (first.some(segmentHasDeniedKeyword)) return null;

    const meta = queryKey[1];
    if (meta !== undefined && (typeof meta !== 'object' || meta === null || Array.isArray(meta))) {
      return null;
    }
    const metaRecord = meta as { type?: unknown; input?: unknown } | undefined;
    if (metaRecord?.type !== undefined && metaRecord.type !== 'query') {
      return null;
    }

    const path = first.join('.');
    if (ALLOWLISTED_USER_PATHS.has(path)) {
      return { scope: 'user', path };
    }
    if (ALLOWLISTED_ORG_PATHS.has(path)) {
      if (path === 'conversations.list' && !isSafeConversationsListInput(metaRecord?.input)) {
        return null;
      }
      return { scope: 'org', path };
    }
    return null;
  }

  // 2. Allowlisted Vy coworker chat keys (never attachments, never non-gm coworkers).
  if (first === 'coworker-chat') {
    const kind = queryKey[1];
    const orgId = queryKey[2];
    if (typeof kind !== 'string' || typeof orgId !== 'string' || orgId.trim() === '') return null;
    if (kind === 'attachments') return null;

    if (kind === 'coworkers' && queryKey.length === 3) {
      return { scope: 'org', path: 'coworker-chat.coworkers', orgIdInKey: orgId };
    }
    if (kind === 'threads' && queryKey.length === 4 && queryKey[3] === 'gm') {
      return { scope: 'org', path: 'coworker-chat.threads', orgIdInKey: orgId };
    }
    if (
      kind === 'events' &&
      queryKey.length === 5 &&
      queryKey[3] === 'gm' &&
      typeof queryKey[4] === 'string' &&
      queryKey[4].trim() !== ''
    ) {
      return { scope: 'org', path: 'coworker-chat.events', orgIdInKey: orgId };
    }
    return null;
  }

  return null;
}

export function isPersistableQueryKey(queryKey: QueryKey): boolean {
  return classifyPersistableQuery(queryKey) !== null;
}

/**
 * Sets 24h gcTime ONLY on allowlisted query prefixes so non-allowlisted queries retain the default 5m GC window.
 */
export function applyPersistedQueryDefaults(queryClient: QueryClient): void {
  for (const pathSegments of ALLOWLISTED_ORPC_PREFIXES) {
    queryClient.setQueryDefaults([pathSegments], { gcTime: QUERY_CACHE_TTL_MS });
  }
  for (const prefix of ALLOWLISTED_CUSTOM_PREFIXES) {
    queryClient.setQueryDefaults(prefix, { gcTime: QUERY_CACHE_TTL_MS });
  }
}

/**
 * Validates that a query payload is safe for Structured Clone persistence (rejecting binary Blobs,
 * Files, ArrayBuffers, functions, and oversized objects) and estimates its byte footprint.
 * Returns `null` if the payload must not be persisted.
 */
export function estimateCloneableBytes(value: unknown, maxBytes = QUERY_CACHE_MAX_ENTRY_BYTES): number | null {
  let bytes = 0;
  const seen = new Set<object>();

  const walk = (node: unknown, depth: number): boolean => {
    if (depth > 32 || bytes > maxBytes) return false;
    if (node === null || node === undefined) {
      bytes += 4;
      return bytes <= maxBytes;
    }
    const kind = typeof node;
    if (kind === 'boolean') {
      bytes += 4;
      return bytes <= maxBytes;
    }
    if (kind === 'number') {
      bytes += 8;
      return bytes <= maxBytes;
    }
    if (kind === 'string') {
      bytes += 12 + (node as string).length * 2;
      return bytes <= maxBytes;
    }
    if (kind === 'bigint') {
      bytes += 16;
      return bytes <= maxBytes;
    }
    if (kind === 'function' || kind === 'symbol') {
      return false;
    }
    if (kind === 'object') {
      const obj = node as object;
      if (obj instanceof Date) {
        bytes += 16;
        return bytes <= maxBytes;
      }
      if (
        (typeof Blob !== 'undefined' && obj instanceof Blob) ||
        (typeof File !== 'undefined' && obj instanceof File) ||
        obj instanceof ArrayBuffer ||
        ArrayBuffer.isView(obj) ||
        (typeof ReadableStream !== 'undefined' && obj instanceof ReadableStream) ||
        (typeof MessagePort !== 'undefined' && obj instanceof MessagePort) ||
        (typeof Node !== 'undefined' && obj instanceof Node)
      ) {
        return false;
      }
      if (seen.has(obj)) return true;
      seen.add(obj);
      if (Array.isArray(obj)) {
        bytes += 16;
        for (let i = 0; i < obj.length; i += 1) {
          if (!walk(obj[i], depth + 1)) return false;
        }
        return bytes <= maxBytes;
      }
      if (obj instanceof Map || obj instanceof Set || obj instanceof RegExp || obj instanceof Error) {
        return false;
      }
      const record = obj as Record<string, unknown>;
      const keys = Object.keys(record);
      bytes += 24;
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]!;
        bytes += 12 + key.length * 2;
        if (!walk(record[key], depth + 1)) return false;
      }
      return bytes <= maxBytes;
    }
    return false;
  };

  return walk(value, 0) ? bytes : null;
}

/**
 * Synchronously derives the active authenticated user's opaque fingerprint from the persisted auth session.
 * Returns `null` when signed out, in an isolated signing ceremony, or when no valid access token is present.
 * Never returns raw user IDs, emails, or tokens.
 */
export function readAuthSessionFingerprint(deps?: QueryCacheRuntimeDeps): string | null {
  if (isCeremonyBlocked(deps)) return null;
  const storage = deps?.storage !== undefined ? deps.storage : defaultLocalStorage();
  if (!storage) return null;
  let raw: string | null = null;
  try {
    raw = storage.getItem(AUTH_LOCAL_STORAGE_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const accessToken = typeof record['access_token'] === 'string' ? record['access_token'] : '';
    if (!accessToken) return null;

    const userRecord =
      typeof record['user'] === 'object' && record['user'] !== null && !Array.isArray(record['user'])
        ? (record['user'] as Record<string, unknown>)
        : null;
    const userIdFromUser = typeof userRecord?.['id'] === 'string' ? userRecord['id'].trim() : '';
    if (userIdFromUser) {
      return fingerprintCacheUserId(userIdFromUser);
    }

    const sub = jwtClaims(accessToken)?.['sub'];
    if (typeof sub === 'string' && sub.trim() !== '') {
      return fingerprintCacheUserId(sub.trim());
    }
    return null;
  } catch {
    return null;
  }
}

function resolveBuildTag(deps?: QueryCacheRuntimeDeps): string {
  const custom = deps?.buildTag?.trim();
  return custom || QUERY_CACHE_BUILD_TAG;
}

function makeScopeKey(userFingerprint: string, orgScope: string): string {
  return `${userFingerprint}:${orgScope}`;
}

function makeEntryId(
  userFingerprint: string,
  orgScope: string,
  version: number,
  buildTag: string,
  queryHash: string,
): string {
  return `${userFingerprint}:${orgScope}:v${version}:${buildTag}:${queryHash}`;
}

function recordHydratedTimestamp(queryClient: QueryClient, queryKey: QueryKey, updatedAt: number): void {
  let map = hydratedTimestampsByClient.get(queryClient);
  if (!map) {
    map = new Map<string, number>();
    hydratedTimestampsByClient.set(queryClient, map);
  }
  map.set(hashKey(queryKey), updatedAt);
}

/**
 * Returns the `dataUpdatedAt` timestamp that was hydrated from IndexedDB for a given query key,
 * or `null` if that query was not hydrated from IndexedDB in this session.
 */
export function getHydratedQueryUpdatedAt(queryClient: QueryClient, queryKey: QueryKey): number | null {
  return hydratedTimestampsByClient.get(queryClient)?.get(hashKey(queryKey)) ?? null;
}

function openCacheDatabase(deps?: QueryCacheRuntimeDeps): Promise<IDBDatabase | null> {
  const factory = deps?.indexedDB !== undefined ? deps.indexedDB : defaultIndexedDB();
  if (!factory) return Promise.resolve(null);

  if (cachedDbPromise !== null && cachedDbFactory === factory) {
    return cachedDbPromise;
  }

  const openPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const request = factory.open(QUERY_CACHE_DB_NAME, QUERY_CACHE_DB_VERSION);
      request.onupgradeneeded = () => {
        try {
          const db = request.result;
          let store: IDBObjectStore;
          if (!db.objectStoreNames.contains(QUERY_CACHE_STORE_NAME)) {
            store = db.createObjectStore(QUERY_CACHE_STORE_NAME, { keyPath: 'id' });
          } else {
            store = request.transaction!.objectStore(QUERY_CACHE_STORE_NAME);
          }
          if (!store.indexNames.contains('by_scope')) {
            store.createIndex('by_scope', 'scopeKey', { unique: false });
          }
          if (!store.indexNames.contains('by_user')) {
            store.createIndex('by_user', 'userFingerprint', { unique: false });
          }
        } catch {
          // Handled by onerror/onblocked or degraded no-op.
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {
            // Ignore close errors.
          }
          if (cachedDbFactory === factory) {
            cachedDbPromise = null;
          }
        };
        resolve(db);
      };
      request.onerror = () => {
        if (cachedDbFactory === factory) {
          cachedDbPromise = null;
        }
        resolve(null);
      };
      request.onblocked = () => {
        if (cachedDbFactory === factory) {
          cachedDbPromise = null;
        }
        resolve(null);
      };
    } catch {
      if (cachedDbFactory === factory) {
        cachedDbPromise = null;
      }
      resolve(null);
    }
  });

  cachedDbFactory = factory;
  cachedDbPromise = openPromise;
  return openPromise;
}

function idbRequestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function idbTransactionComplete(tx: IDBTransaction): Promise<void> {
  const promise = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction error'));
  });
  // Attach a no-op rejection handler so an earlier request await throwing into catch cannot
  // leave txDone as an unhandled rejection when a transaction aborts (e.g. quota exceeded) (#13280).
  promise.catch(() => undefined);
  return promise;
}

interface PendingWipeMarker {
  all: boolean;
  orgIds: string[];
}

function readPendingWipeMarker(deps?: QueryCacheRuntimeDeps): PendingWipeMarker | null {
  const storage = deps?.storage !== undefined ? deps.storage : defaultLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(QUERY_CACHE_PENDING_WIPE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const all = rec['all'] === true;
    const orgIds = Array.isArray(rec['orgIds'])
      ? rec['orgIds'].filter((item): item is string => typeof item === 'string' && item !== '')
      : [];
    if (!all && orgIds.length === 0) return null;
    return { all, orgIds };
  } catch {
    return null;
  }
}

function recordPendingWipeMarker(orgId: string | undefined, deps?: QueryCacheRuntimeDeps): void {
  const storage = deps?.storage !== undefined ? deps.storage : defaultLocalStorage();
  if (!storage) return;
  try {
    const existing = readPendingWipeMarker(deps);
    const next: PendingWipeMarker =
      !orgId || existing?.all
        ? { all: true, orgIds: [] }
        : {
            all: false,
            orgIds: Array.from(new Set([...(existing?.orgIds ?? []), orgId])),
          };
    storage.setItem(QUERY_CACHE_PENDING_WIPE_KEY, JSON.stringify(next));
  } catch {
    // Ignore blocked storage.
  }
}

function clearPendingWipeMarker(orgId: string | undefined, deps?: QueryCacheRuntimeDeps): void {
  const storage = deps?.storage !== undefined ? deps.storage : defaultLocalStorage();
  if (!storage) return;
  try {
    if (!orgId) {
      storage.removeItem(QUERY_CACHE_PENDING_WIPE_KEY);
      return;
    }
    const existing = readPendingWipeMarker(deps);
    if (!existing || existing.all) return;
    const remaining = existing.orgIds.filter((id) => id !== orgId);
    if (remaining.length === 0) {
      storage.removeItem(QUERY_CACHE_PENDING_WIPE_KEY);
    } else {
      storage.setItem(QUERY_CACHE_PENDING_WIPE_KEY, JSON.stringify({ all: false, orgIds: remaining }));
    }
  } catch {
    // Ignore blocked storage.
  }
}

async function drainPendingWipeMarker(
  marker: PendingWipeMarker,
  startGeneration: number,
  deps?: QueryCacheRuntimeDeps,
): Promise<boolean> {
  const db = await openCacheDatabase(deps);
  if (!db) return false;
  if (marker.all) {
    const cleared = await clearIndexedDbEntries(db);
    if (cleared && wipeGeneration === startGeneration) {
      clearPendingWipeMarker(undefined, deps);
    }
    return cleared;
  }
  const activeFingerprint = readAuthSessionFingerprint(deps);
  let allCleared = true;
  for (const orgId of marker.orgIds) {
    const cleared = await clearIndexedDbEntries(db, orgId, activeFingerprint);
    if (cleared && wipeGeneration === startGeneration) {
      clearPendingWipeMarker(orgId, deps);
    } else if (!cleared) {
      allCleared = false;
    }
  }
  return allCleared;
}

async function readScopeEntries(
  db: IDBDatabase,
  userFingerprint: string,
  orgScope: string,
): Promise<PersistedQueryEntry[]> {
  try {
    const tx = db.transaction(QUERY_CACHE_STORE_NAME, 'readonly');
    const store = tx.objectStore(QUERY_CACHE_STORE_NAME);
    const scopeKey = makeScopeKey(userFingerprint, orgScope);
    const index = store.index('by_scope');
    const raw = await idbRequestToPromise(index.getAll(scopeKey));
    return Array.isArray(raw) ? (raw as PersistedQueryEntry[]) : [];
  } catch {
    return [];
  }
}

async function deleteEntryIds(db: IDBDatabase, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  try {
    const tx = db.transaction(QUERY_CACHE_STORE_NAME, 'readwrite');
    const txDone = idbTransactionComplete(tx);
    const store = tx.objectStore(QUERY_CACHE_STORE_NAME);
    for (const id of ids) {
      store.delete(id);
    }
    await txDone;
  } catch {
    // Silent degradation on blocked/quota errors.
  }
}

async function touchEntriesLastAccessed(db: IDBDatabase, ids: readonly string[], now: number): Promise<void> {
  if (ids.length === 0) return;
  try {
    const tx = db.transaction(QUERY_CACHE_STORE_NAME, 'readwrite');
    const txDone = idbTransactionComplete(tx);
    const store = tx.objectStore(QUERY_CACHE_STORE_NAME);
    for (const id of ids) {
      const req = store.get(id);
      req.onsuccess = () => {
        const existing = req.result as PersistedQueryEntry | undefined;
        if (existing) {
          store.put({ ...existing, lastAccessedAt: now });
        }
      };
    }
    await txDone;
  } catch {
    // Silent degradation on blocked/quota errors.
  }
}

/**
 * Sweeps expired or version-mismatched records across ALL user/org scopes in IndexedDB so
 * entries for orgs that are never reopened cannot linger past the 24h TTL (#13280).
 */
export async function sweepExpiredQueryCacheEntries(options: {
  ttlMs?: number | undefined;
  deps?: QueryCacheRuntimeDeps | undefined;
} = {}): Promise<number> {
  if (isCeremonyBlocked(options.deps)) return 0;
  const startGeneration = wipeGeneration;
  const now = (options.deps?.now ?? Date.now)();
  const ttlMs = options.ttlMs ?? QUERY_CACHE_TTL_MS;
  const activeBuildTag = resolveBuildTag(options.deps);
  const db = await openCacheDatabase(options.deps);
  if (!db || wipeGeneration !== startGeneration) return 0;
  try {
    const tx = db.transaction(QUERY_CACHE_STORE_NAME, 'readwrite');
    const txDone = idbTransactionComplete(tx);
    const store = tx.objectStore(QUERY_CACHE_STORE_NAME);
    const allRaw = await idbRequestToPromise(store.getAll());
    const all = Array.isArray(allRaw) ? (allRaw as PersistedQueryEntry[]) : [];
    let removed = 0;
    for (const item of all) {
      const expired =
        item.version !== QUERY_CACHE_VERSION ||
        item.buildTag !== activeBuildTag ||
        typeof item.dataUpdatedAt !== 'number' ||
        !Number.isFinite(item.dataUpdatedAt) ||
        now - item.dataUpdatedAt > ttlMs ||
        item.dataUpdatedAt > now + 60_000;
      if (expired) {
        store.delete(item.id);
        removed += 1;
      }
    }
    await txDone;
    return removed;
  } catch {
    return 0;
  }
}

/**
 * Deletes IndexedDB entries belonging to any user other than the active auth fingerprint
 * (`keepUserFingerprint`, `keepUserId`, or the current auth session fingerprint) without
 * clearing the active user's live in-memory QueryClient (#13280).
 */
export async function purgeOtherUsersQueryCache(options: {
  keepUserFingerprint?: string | null | undefined;
  keepUserId?: string | undefined;
  timeoutMs?: number | undefined;
  deps?: QueryCacheRuntimeDeps | undefined;
} = {}): Promise<number> {
  if (isCeremonyBlocked(options.deps)) return 0;
  const explicitFingerprint = options.keepUserFingerprint?.trim() || null;
  const keepFingerprint =
    explicitFingerprint ??
    (options.keepUserId?.trim() ? fingerprintCacheUserId(options.keepUserId.trim()) : null) ??
    readAuthSessionFingerprint(options.deps);
  if (!keepFingerprint) return 0;
  const timeoutMs = options.timeoutMs ?? QUERY_CACHE_WIPE_TIMEOUT_MS;
  const purgeWork = (async (): Promise<number> => {
    const db = await openCacheDatabase(options.deps);
    if (!db) return 0;
    try {
      const tx = db.transaction(QUERY_CACHE_STORE_NAME, 'readwrite');
      const txDone = idbTransactionComplete(tx);
      const store = tx.objectStore(QUERY_CACHE_STORE_NAME);
      const allRaw = await idbRequestToPromise(store.getAll());
      const all = Array.isArray(allRaw) ? (allRaw as PersistedQueryEntry[]) : [];
      let removed = 0;
      for (const item of all) {
        if (item.userFingerprint !== keepFingerprint) {
          store.delete(item.id);
          removed += 1;
        }
      }
      await txDone;
      return removed;
    } catch {
      return 0;
    }
  })();
  return raceWithTimeout(purgeWork, timeoutMs, 0);
}

async function putScopeBatchAndEnforceBounds(
  db: IDBDatabase,
  scopeKey: string,
  batchEntries: readonly PersistedQueryEntry[],
  options: {
    now: number;
    buildTag: string;
    maxEntries?: number | undefined;
    maxBytes?: number | undefined;
    ttlMs?: number | undefined;
  },
): Promise<void> {
  if (batchEntries.length === 0) return;
  const maxEntries = options.maxEntries ?? QUERY_CACHE_MAX_ENTRIES_PER_SCOPE;
  const maxBytes = options.maxBytes ?? QUERY_CACHE_MAX_BYTES_PER_SCOPE;
  const ttlMs = options.ttlMs ?? QUERY_CACHE_TTL_MS;

  try {
    const tx = db.transaction(QUERY_CACHE_STORE_NAME, 'readwrite');
    const txDone = idbTransactionComplete(tx);
    const store = tx.objectStore(QUERY_CACHE_STORE_NAME);
    const batchById = new Map<string, PersistedQueryEntry>();
    for (const entry of batchEntries) {
      store.put(entry);
      batchById.set(entry.id, entry);
    }

    const index = store.index('by_scope');
    const existingRaw = await idbRequestToPromise(index.getAll(scopeKey));
    const entries = (Array.isArray(existingRaw) ? (existingRaw as PersistedQueryEntry[]) : []).filter(
      (item) => !batchById.has(item.id),
    );
    for (const entry of batchById.values()) {
      entries.push(entry);
    }

    const toDelete = new Set<string>();
    const kept: PersistedQueryEntry[] = [];
    for (const item of entries) {
      const expired =
        item.version !== QUERY_CACHE_VERSION ||
        item.buildTag !== options.buildTag ||
        options.now - item.dataUpdatedAt > ttlMs ||
        item.dataUpdatedAt > options.now + 60_000;
      if (expired && !batchById.has(item.id)) {
        toDelete.add(item.id);
      } else {
        kept.push(item);
      }
    }

    // Sort oldest-accessed first for LRU eviction, keeping freshly written batch entries last.
    kept.sort((a, b) => {
      const aFresh = batchById.has(a.id);
      const bFresh = batchById.has(b.id);
      if (aFresh !== bFresh) return aFresh ? 1 : -1;
      if (a.lastAccessedAt !== b.lastAccessedAt) return a.lastAccessedAt - b.lastAccessedAt;
      return a.persistedAt - b.persistedAt;
    });

    let totalBytes = kept.reduce((sum, item) => sum + (item.approxBytes || 0), 0);
    let remainingCount = kept.length;
    for (const item of kept) {
      if (remainingCount <= maxEntries && totalBytes <= maxBytes) break;
      // Preserve at least the newest single entry in this batch even if a single entry is near the cap.
      if (remainingCount <= 1) break;
      toDelete.add(item.id);
      remainingCount -= 1;
      totalBytes -= item.approxBytes || 0;
    }

    for (const id of toDelete) {
      store.delete(id);
    }

    await txDone;
  } catch {
    // Silent fallback on quota exceeded or private-mode transaction errors.
  }
}

async function clearIndexedDbEntries(
  db: IDBDatabase,
  orgId?: string,
  userFingerprint?: string | null,
): Promise<boolean> {
  try {
    const tx = db.transaction(QUERY_CACHE_STORE_NAME, 'readwrite');
    const txDone = idbTransactionComplete(tx);
    const store = tx.objectStore(QUERY_CACHE_STORE_NAME);
    if (!orgId) {
      store.clear();
    } else {
      const allRaw = await idbRequestToPromise(store.getAll());
      const all = Array.isArray(allRaw) ? (allRaw as PersistedQueryEntry[]) : [];
      for (const item of all) {
        // On org_revoked, also delete USER_CACHE_SCOPE (me.get) for the active user so org membership
        // refreshes from the server instead of redirecting back into the revoked org (#13280).
        const isActiveUserScope =
          item.orgScope === USER_CACHE_SCOPE && (!userFingerprint || item.userFingerprint === userFingerprint);
        if (item.orgScope === orgId || isActiveUserScope) {
          store.delete(item.id);
        }
      }
    }
    await txDone;
    return true;
  } catch {
    // Signal failure so callers keep the durable pending-wipe marker for retry on next boot (#13280).
    return false;
  }
}

function hydrateEntriesIntoQueryClient(
  queryClient: QueryClient,
  entries: readonly PersistedQueryEntry[],
  expected: {
    userFingerprint: string;
    orgScope: string;
    buildTag: string;
    now: number;
    ttlMs: number;
  },
): { hydratedCount: number; hydratedIds: string[]; staleIds: string[] } {
  let hydratedCount = 0;
  const hydratedIds: string[] = [];
  const staleIds: string[] = [];

  for (const entry of entries) {
    const invalid =
      entry.version !== QUERY_CACHE_VERSION ||
      entry.buildTag !== expected.buildTag ||
      entry.userFingerprint !== expected.userFingerprint ||
      entry.orgScope !== expected.orgScope ||
      !Array.isArray(entry.queryKey) ||
      typeof entry.dataUpdatedAt !== 'number' ||
      !Number.isFinite(entry.dataUpdatedAt) ||
      expected.now - entry.dataUpdatedAt > expected.ttlMs ||
      entry.dataUpdatedAt > expected.now + 60_000;

    if (invalid) {
      staleIds.push(entry.id);
      continue;
    }

    const classification = classifyPersistableQuery(entry.queryKey);
    if (!classification) {
      staleIds.push(entry.id);
      continue;
    }
    if (expected.orgScope === USER_CACHE_SCOPE && classification.scope !== 'user') {
      staleIds.push(entry.id);
      continue;
    }
    if (expected.orgScope !== USER_CACHE_SCOPE) {
      if (classification.scope !== 'org') {
        staleIds.push(entry.id);
        continue;
      }
      if (classification.orgIdInKey && classification.orgIdInKey !== expected.orgScope) {
        staleIds.push(entry.id);
        continue;
      }
    }

    // Never overwrite fresher in-memory data already populated by a live fetch.
    const existing = queryClient.getQueryState(entry.queryKey);
    if (existing && existing.dataUpdatedAt >= entry.dataUpdatedAt && existing.data !== undefined) {
      continue;
    }

    // Record hydrated timestamp BEFORE setQueryData so synchronous QueryCache subscribers
    // recognize the hydrated snapshot and skip redundant write-back to IndexedDB (#13280).
    recordHydratedTimestamp(queryClient, entry.queryKey, entry.dataUpdatedAt);
    queryClient.setQueryData(entry.queryKey, entry.data, { updatedAt: entry.dataUpdatedAt });
    // Mark hydrated entry invalidated without fetching so Frame 1 renders cached data immediately
    // while every mounted query still runs background SWR revalidation even within staleTime (#13280).
    void queryClient.invalidateQueries({
      queryKey: entry.queryKey,
      exact: true,
      refetchType: 'none',
    });
    hydratedIds.push(entry.id);
    hydratedCount += 1;
  }

  return { hydratedCount, hydratedIds, staleIds };
}

function resolveOrgIdFromMeCache(queryClient: QueryClient, orgSlug: string | null): string | null {
  if (!orgSlug) return null;
  const matches = queryClient.getQueriesData<MeCacheShape>({ queryKey: [['me', 'get']] });
  for (const [, data] of matches) {
    if (!data || !Array.isArray(data.orgs)) continue;
    const found = data.orgs.find((org) => org.slug === orgSlug);
    if (found && typeof found.orgId === 'string' && found.orgId.trim() !== '') {
      return found.orgId;
    }
  }
  return null;
}

function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  if (timeoutMs <= 0) return promise;
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallback);
      }
    }, timeoutMs);
    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      },
    );
  });
}

function runCancellableWithTimeout<T>(
  work: (isCancelled: () => boolean) => Promise<T>,
  timeoutMs: number,
  fallback: T,
): Promise<T> {
  let cancelled = false;
  const isCancelled = () => cancelled;
  const promise = work(isCancelled);
  if (timeoutMs <= 0) return promise;
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        cancelled = true;
        resolve(fallback);
      }
    }, timeoutMs);
    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallback);
        }
      },
    );
  });
}

export interface HydrateBootResult {
  userFingerprint: string | null;
  orgSlug: string | null;
  orgId: string | null;
  hydratedCount: number;
  timedOut: boolean;
}

/**
 * Hydrates allowlisted user (`me.get`) and active-org query cache entries from IndexedDB
 * BEFORE first `root.render(...)`, bounded by `timeoutMs` (default 80ms) so slow disk never blocks boot.
 */
export async function hydrateQueryCacheForBoot(options: {
  queryClient: QueryClient;
  pathname?: string | undefined;
  timeoutMs?: number | undefined;
  ttlMs?: number | undefined;
  deps?: QueryCacheRuntimeDeps | undefined;
}): Promise<HydrateBootResult> {
  const empty: HydrateBootResult = {
    userFingerprint: null,
    orgSlug: null,
    orgId: null,
    hydratedCount: 0,
    timedOut: false,
  };
  const pathname = options.pathname ?? (options.deps?.pathname ?? defaultPathname)();
  const runtimeDeps: QueryCacheRuntimeDeps = {
    ...options.deps,
    pathname: () => pathname,
  };
  if (isCeremonyBlocked(runtimeDeps)) return empty;

  const userFingerprint = readAuthSessionFingerprint(runtimeDeps);
  if (!userFingerprint) return empty;

  const startGeneration = wipeGeneration;
  hydrationEpoch += 1;
  const startEpoch = hydrationEpoch;
  const now = (runtimeDeps.now ?? Date.now)();
  const ttlMs = options.ttlMs ?? QUERY_CACHE_TTL_MS;
  const activeBuildTag = resolveBuildTag(runtimeDeps);
  const parsedPath = parseOrgPathname(pathname);
  const orgSlug = parsedPath?.slug ?? null;

  const pendingWipe = readPendingWipeMarker(runtimeDeps);
  const timeoutMs = options.timeoutMs ?? QUERY_CACHE_BOOT_TIMEOUT_MS;
  if (pendingWipe?.all) {
    // A previous wipe did not finish before navigation: never hydrate stale pre-wipe data;
    // drain the wipe in the background (uncancellable) while respecting the boot timeout (#13280).
    await raceWithTimeout(drainPendingWipeMarker(pendingWipe, startGeneration, runtimeDeps), timeoutMs, false);
    return { userFingerprint, orgSlug, orgId: null, hydratedCount: 0, timedOut: false };
  }

  return runCancellableWithTimeout(
    async (isCancelled): Promise<HydrateBootResult> => {
      const aborted = () => isCancelled() || hydrationEpoch !== startEpoch || wipeGeneration !== startGeneration;
      if (pendingWipe && pendingWipe.orgIds.length > 0) {
        const drained = await drainPendingWipeMarker(pendingWipe, startGeneration, runtimeDeps);
        if (!drained || aborted()) {
          return { userFingerprint, orgSlug, orgId: null, hydratedCount: 0, timedOut: false };
        }
      }
      const db = await openCacheDatabase(runtimeDeps);
      if (!db || aborted()) {
        return { userFingerprint, orgSlug, orgId: null, hydratedCount: 0, timedOut: false };
      }

      let hydratedCount = 0;
      const hydratedIds: string[] = [];
      const staleIds: string[] = [];

      const userEntries = await readScopeEntries(db, userFingerprint, USER_CACHE_SCOPE);
      if (aborted()) {
        return { userFingerprint, orgSlug, orgId: null, hydratedCount: 0, timedOut: false };
      }
      const userHydrated = hydrateEntriesIntoQueryClient(options.queryClient, userEntries, {
        userFingerprint,
        orgScope: USER_CACHE_SCOPE,
        buildTag: activeBuildTag,
        now,
        ttlMs,
      });
      hydratedCount += userHydrated.hydratedCount;
      hydratedIds.push(...userHydrated.hydratedIds);
      staleIds.push(...userHydrated.staleIds);

      const orgId = resolveOrgIdFromMeCache(options.queryClient, orgSlug);
      if (orgId) {
        const orgEntries = await readScopeEntries(db, userFingerprint, orgId);
        if (aborted()) {
          return { userFingerprint, orgSlug, orgId: null, hydratedCount: 0, timedOut: false };
        }
        const orgHydrated = hydrateEntriesIntoQueryClient(options.queryClient, orgEntries, {
          userFingerprint,
          orgScope: orgId,
          buildTag: activeBuildTag,
          now,
          ttlMs,
        });
        hydratedCount += orgHydrated.hydratedCount;
        hydratedIds.push(...orgHydrated.hydratedIds);
        staleIds.push(...orgHydrated.staleIds);
      }

      if (hydratedCount > 0 && !aborted()) {
        bootHydratedState = { userFingerprint, orgSlug, orgId };
      }

      if (hydratedIds.length > 0 && wipeGeneration === startGeneration) {
        void touchEntriesLastAccessed(db, hydratedIds, now);
      }
      if (staleIds.length > 0 && wipeGeneration === startGeneration) {
        void deleteEntryIds(db, staleIds);
      }

      return { userFingerprint, orgSlug, orgId, hydratedCount, timedOut: false };
    },
    timeoutMs,
    {
      userFingerprint,
      orgSlug,
      orgId: null,
      hydratedCount: 0,
      timedOut: true,
    },
  );
}

/**
 * Hydrates a target org's cached entries (plus `me.get`) from IndexedDB when entering an org after boot
 * or switching between orgs belonging to the same authenticated user.
 */
export async function hydrateOrgQueryCache(options: {
  queryClient: QueryClient;
  orgSlug: string;
  timeoutMs?: number | undefined;
  ttlMs?: number | undefined;
  deps?: QueryCacheRuntimeDeps | undefined;
}): Promise<number> {
  if (isCeremonyBlocked(options.deps)) return 0;
  const userFingerprint = readAuthSessionFingerprint(options.deps);
  if (!userFingerprint) return 0;

  const startGeneration = wipeGeneration;
  hydrationEpoch += 1;
  const startEpoch = hydrationEpoch;
  const now = (options.deps?.now ?? Date.now)();
  const ttlMs = options.ttlMs ?? QUERY_CACHE_TTL_MS;
  const activeBuildTag = resolveBuildTag(options.deps);
  const pendingWipe = readPendingWipeMarker(options.deps);
  const timeoutMs = options.timeoutMs ?? QUERY_CACHE_BOOT_TIMEOUT_MS;
  if (pendingWipe?.all) {
    await raceWithTimeout(drainPendingWipeMarker(pendingWipe, startGeneration, options.deps), timeoutMs, false);
    return 0;
  }

  return runCancellableWithTimeout(
    async (isCancelled): Promise<number> => {
      const aborted = () => isCancelled() || hydrationEpoch !== startEpoch || wipeGeneration !== startGeneration;
      if (pendingWipe && pendingWipe.orgIds.length > 0) {
        const drained = await drainPendingWipeMarker(pendingWipe, startGeneration, options.deps);
        if (!drained || aborted()) return 0;
      }
      const db = await openCacheDatabase(options.deps);
      if (!db || aborted()) return 0;

      let hydratedCount = 0;
      const hydratedIds: string[] = [];
      const staleIds: string[] = [];

      if (!resolveOrgIdFromMeCache(options.queryClient, options.orgSlug)) {
        const userEntries = await readScopeEntries(db, userFingerprint, USER_CACHE_SCOPE);
        if (aborted()) return 0;
        const userHydrated = hydrateEntriesIntoQueryClient(options.queryClient, userEntries, {
          userFingerprint,
          orgScope: USER_CACHE_SCOPE,
          buildTag: activeBuildTag,
          now,
          ttlMs,
        });
        hydratedCount += userHydrated.hydratedCount;
        hydratedIds.push(...userHydrated.hydratedIds);
        staleIds.push(...userHydrated.staleIds);
      }

      const orgId = resolveOrgIdFromMeCache(options.queryClient, options.orgSlug);
      if (orgId) {
        const orgEntries = await readScopeEntries(db, userFingerprint, orgId);
        if (aborted()) return 0;
        const orgHydrated = hydrateEntriesIntoQueryClient(options.queryClient, orgEntries, {
          userFingerprint,
          orgScope: orgId,
          buildTag: activeBuildTag,
          now,
          ttlMs,
        });
        hydratedCount += orgHydrated.hydratedCount;
        hydratedIds.push(...orgHydrated.hydratedIds);
        staleIds.push(...orgHydrated.staleIds);
      }

      if (hydratedIds.length > 0 && wipeGeneration === startGeneration) {
        void touchEntriesLastAccessed(db, hydratedIds, now);
      }
      if (staleIds.length > 0 && wipeGeneration === startGeneration) {
        void deleteEntryIds(db, staleIds);
      }
      return hydratedCount;
    },
    options.timeoutMs ?? QUERY_CACHE_BOOT_TIMEOUT_MS,
    0,
  );
}

/**
 * Checks whether initial `enterOrg(slug)` matches the org already hydrated at boot so the router
 * preserves the pre-hydrated cache instead of clearing it on first mount. Consumes the one-shot marker.
 */
export function consumeBootHydratedOrg(slug: string): 'matched_org' | 'user_only' | 'none' {
  const state = bootHydratedState;
  bootHydratedState = null;
  if (!state) return 'none';
  if (state.orgSlug === slug && state.orgId !== null) return 'matched_org';
  if (state.orgSlug === null) return 'user_only';
  return 'none';
}

/**
 * Verifies after auth settlement that the live authenticated session still matches the user whose
 * cache was optimistically hydrated at boot. If signed out or switched, wipes memory + IndexedDB
 * before the router renders a single frame.
 */
export async function verifyBootHydratedSession(options: {
  queryClient: QueryClient;
  hydratedUserFingerprint: string | null;
  deps?: QueryCacheRuntimeDeps | undefined;
}): Promise<boolean> {
  if (!options.hydratedUserFingerprint) return true;
  const liveFingerprint = readAuthSessionFingerprint(options.deps);
  if (liveFingerprint === options.hydratedUserFingerprint) return true;
  bootHydratedState = null;
  await wipeQueryCache({
    reason: liveFingerprint ? 'user_switch' : 'session_expired',
    queryClient: options.queryClient,
    broadcast: true,
    deps: options.deps,
  });
  return false;
}

/**
 * Subscribes to `queryClient`'s QueryCache and persists allowlisted successful query updates
 * individually into IndexedDB using Structured Clone.
 */
export function attachQueryCachePersister(options: {
  queryClient: QueryClient;
  getActiveOrgSlug: () => string | null;
  maxEntriesPerScope?: number | undefined;
  maxBytesPerScope?: number | undefined;
  ttlMs?: number | undefined;
  deps?: QueryCacheRuntimeDeps | undefined;
}): () => void {
  const pendingByEntryId = new Map<string, PersistedQueryEntry>();
  const persistedUpdatedAtByEntryId = new Map<string, number>();
  let trackedWipeGeneration = wipeGeneration;
  let scheduled = false;

  const syncWipeGeneration = () => {
    if (trackedWipeGeneration !== wipeGeneration) {
      trackedWipeGeneration = wipeGeneration;
      persistedUpdatedAtByEntryId.clear();
      pendingByEntryId.clear();
    }
  };

  const flush = async () => {
    scheduled = false;
    syncWipeGeneration();
    if (pendingByEntryId.size === 0 || activeWipeCount > 0) {
      pendingByEntryId.clear();
      return;
    }
    if (isCeremonyBlocked(options.deps)) {
      pendingByEntryId.clear();
      return;
    }
    const batch = Array.from(pendingByEntryId.values());
    pendingByEntryId.clear();

    const startGeneration = wipeGeneration;
    const db = await openCacheDatabase(options.deps);
    if (!db || wipeGeneration !== startGeneration || activeWipeCount > 0) return;

    const now = (options.deps?.now ?? Date.now)();
    const byScope = new Map<string, PersistedQueryEntry[]>();
    for (const entry of batch) {
      const list = byScope.get(entry.scopeKey);
      if (list) {
        list.push(entry);
      } else {
        byScope.set(entry.scopeKey, [entry]);
      }
    }

    const activeBuildTag = resolveBuildTag(options.deps);
    for (const [scopeKey, scopeEntries] of byScope) {
      if (wipeGeneration !== startGeneration || activeWipeCount > 0) return;
      await putScopeBatchAndEnforceBounds(db, scopeKey, scopeEntries, {
        now,
        buildTag: activeBuildTag,
        maxEntries: options.maxEntriesPerScope,
        maxBytes: options.maxBytesPerScope,
        ttlMs: options.ttlMs,
      });
      if (wipeGeneration === startGeneration) {
        for (const entry of scopeEntries) {
          persistedUpdatedAtByEntryId.set(entry.id, entry.dataUpdatedAt);
        }
      }
    }
  };

  const enqueueQueryForPersistence = (
    query: { queryKey: QueryKey; queryHash: string; state: { data: unknown; dataUpdatedAt: number } },
    userFingerprint: string,
  ): void => {
    syncWipeGeneration();
    const data = query.state.data;
    if (data === undefined) return;

    const hydratedAt = getHydratedQueryUpdatedAt(options.queryClient, query.queryKey);
    if (hydratedAt !== null && query.state.dataUpdatedAt === hydratedAt) {
      // Skip writing back data that was just hydrated from IndexedDB unchanged.
      return;
    }

    const classification = classifyPersistableQuery(query.queryKey);
    if (!classification) return;

    let orgScope: string;
    if (classification.scope === 'user') {
      orgScope = USER_CACHE_SCOPE;
    } else {
      const activeOrgSlug = options.getActiveOrgSlug();
      const activeOrgId = resolveOrgIdFromMeCache(options.queryClient, activeOrgSlug);
      if (!activeOrgId) return;
      if (classification.orgIdInKey && classification.orgIdInKey !== activeOrgId) return;
      orgScope = activeOrgId;
    }

    const activeBuildTag = resolveBuildTag(options.deps);
    const queryHash = query.queryHash || hashKey(query.queryKey);
    const entryId = makeEntryId(userFingerprint, orgScope, QUERY_CACHE_VERSION, activeBuildTag, queryHash);
    const updatedAt = query.state.dataUpdatedAt;
    // Skip re-persisting unchanged queries (e.g. during me.get refetches) so we avoid
    // unnecessary scope scans and preserve LRU lastAccessedAt order (#13280).
    if (updatedAt > 0 && persistedUpdatedAtByEntryId.get(entryId) === updatedAt) {
      return;
    }

    const approxBytes = estimateCloneableBytes(data);
    if (approxBytes === null) return;

    const now = (options.deps?.now ?? Date.now)();
    const entry: PersistedQueryEntry = {
      id: entryId,
      scopeKey: makeScopeKey(userFingerprint, orgScope),
      userFingerprint,
      orgScope,
      version: QUERY_CACHE_VERSION,
      buildTag: activeBuildTag,
      queryHash,
      queryKey: query.queryKey,
      data,
      dataUpdatedAt: updatedAt || now,
      persistedAt: now,
      lastAccessedAt: now,
      approxBytes,
    };

    pendingByEntryId.set(entry.id, entry);
    if (!scheduled) {
      scheduled = true;
      queueMicrotask(() => {
        void flush();
      });
    }
  };

  const unsubscribe = options.queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success') return;
    if (activeWipeCount > 0 || isCeremonyBlocked(options.deps)) return;

    const userFingerprint = readAuthSessionFingerprint(options.deps);
    if (!userFingerprint) return;

    const query = event.query;
    const classification = classifyPersistableQuery(query.queryKey);
    if (!classification) return;

    enqueueQueryForPersistence(query, userFingerprint);

    // On cold deep links, org-scoped queries (e.g. org.apps, org.get, ai.meter) can resolve before
    // me.get supplies orgId. Once me.get succeeds, rescan already-resolved org queries so none are lost (#13280).
    if (classification.scope === 'user' && classification.path === 'me.get') {
      const activeOrgId = resolveOrgIdFromMeCache(options.queryClient, options.getActiveOrgSlug());
      if (activeOrgId) {
        for (const cachedQuery of options.queryClient.getQueryCache().getAll()) {
          if (cachedQuery === query || cachedQuery.state.status !== 'success') continue;
          const cachedClass = classifyPersistableQuery(cachedQuery.queryKey);
          if (cachedClass?.scope === 'org') {
            enqueueQueryForPersistence(cachedQuery, userFingerprint);
          }
        }
      }
    }
  });

  return () => {
    unsubscribe();
    pendingByEntryId.clear();
  };
}

function broadcastWipeMessage(message: CacheSyncWipeMessage, deps?: QueryCacheRuntimeDeps): void {
  const channelFactory =
    deps?.createChannel !== undefined
      ? deps.createChannel
      : (name: string) => defaultCreateChannel(name);

  let sentViaChannel = false;
  if (channelFactory) {
    try {
      const channel = channelFactory(QUERY_CACHE_CHANNEL_NAME);
      if (channel) {
        channel.postMessage(message);
        channel.close();
        sentViaChannel = true;
      }
    } catch {
      // Fall through to storage event fallback.
    }
  }

  // Fallback for browsers or contexts without BroadcastChannel: write & immediately remove so
  // other tabs receive the `storage` event while leaving zero stale entries in localStorage.
  if (!sentViaChannel) {
    const storage = deps?.storage !== undefined ? deps.storage : defaultLocalStorage();
    if (storage) {
      try {
        storage.setItem(QUERY_CACHE_STORAGE_SYNC_KEY, JSON.stringify(message));
      } catch {
        // Ignore blocked storage.
      } finally {
        try {
          storage.removeItem(QUERY_CACHE_STORAGE_SYNC_KEY);
        } catch {
          // Ignore blocked storage.
        }
      }
    }
  }
}

/**
 * Synchronously invalidates in-memory query cache state, bumps the wipe generation so no
 * in-flight IndexedDB writes can commit after the wipe, broadcasts the wipe to all open tabs,
 * and clears IndexedDB entries (all entries or only a revoked `orgId`).
 */
export async function wipeQueryCache(options: {
  reason: QueryCacheWipeReason;
  queryClient?: QueryClient | undefined;
  orgId?: string | undefined;
  broadcast?: boolean | undefined;
  timeoutMs?: number | undefined;
  deps?: QueryCacheRuntimeDeps | undefined;
}): Promise<void> {
  wipeGeneration += 1;
  const startGeneration = wipeGeneration;
  hydrationEpoch += 1;
  activeWipeCount += 1;
  bootHydratedState = null;
  // Record a durable pending-wipe marker before opening IDB so even if a slow open outlasts
  // navigation or the caller's timeout, the next boot completes the wipe before hydrating (#13280).
  recordPendingWipeMarker(options.orgId, options.deps);

  try {
    if (options.queryClient) {
      hydratedTimestampsByClient.delete(options.queryClient);
      if (typeof options.queryClient.cancelQueries === 'function') {
        void options.queryClient.cancelQueries();
      }
      options.queryClient.clear();
    }

    if (options.broadcast !== false) {
      const now = (options.deps?.now ?? Date.now)();
      broadcastWipeMessage(
        {
          type: 'wipe',
          reason: options.reason,
          senderId: options.deps?.senderId ?? TAB_SENDER_ID,
          ...(options.orgId ? { orgId: options.orgId } : {}),
          at: now,
        },
        options.deps,
      );
    }

    const timeoutMs = options.timeoutMs ?? QUERY_CACHE_WIPE_TIMEOUT_MS;
    const activeFingerprint = options.orgId ? readAuthSessionFingerprint(options.deps) : null;
    const wipeWork = (async () => {
      try {
        const db = await openCacheDatabase(options.deps);
        if (db) {
          const cleared = await clearIndexedDbEntries(db, options.orgId, activeFingerprint);
          if (cleared && wipeGeneration === startGeneration) {
            clearPendingWipeMarker(options.orgId, options.deps);
          }
        }
      } catch {
        // Pending wipe marker stays set so the next boot finishes wiping IndexedDB.
      }
    })();
    // Limit only the caller's wait; never cancel the IndexedDB delete when open is slow (#13280).
    await raceWithTimeout(wipeWork, timeoutMs, undefined);
  } finally {
    activeWipeCount = Math.max(0, activeWipeCount - 1);
  }
}

function parseSyncMessage(raw: unknown): CacheSyncWipeMessage | null {
  let candidate: unknown = raw;
  if (typeof candidate === 'string') {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return null;
  const record = candidate as Record<string, unknown>;
  if (record['type'] !== 'wipe') return null;
  if (typeof record['senderId'] !== 'string' || !record['senderId']) return null;
  const reason = record['reason'];
  if (
    reason !== 'logout' &&
    reason !== 'user_switch' &&
    reason !== 'org_revoked' &&
    reason !== 'session_expired' &&
    reason !== 'manual'
  ) {
    return null;
  }
  const orgId = typeof record['orgId'] === 'string' && record['orgId'] !== '' ? record['orgId'] : undefined;
  const at = typeof record['at'] === 'number' && Number.isFinite(record['at']) ? record['at'] : 0;
  return {
    type: 'wipe',
    reason,
    senderId: record['senderId'],
    ...(orgId ? { orgId } : {}),
    at,
  };
}

/**
 * Listens for cross-tab wipe broadcasts on BroadcastChannel ('ludy-cache-sync') and the
 * localStorage `storage` event fallback, clearing in-memory QueryClient + IndexedDB + shell cache
 * immediately across all open tabs.
 */
export function startQueryCacheSync(options: {
  queryClient: QueryClient;
  getActiveOrgSlug?: (() => string | null) | undefined;
  onRemoteWipe?: ((message: CacheSyncWipeMessage) => void) | undefined;
  deps?: QueryCacheRuntimeDeps | undefined;
}): () => void {
  const localSenderId = options.deps?.senderId ?? TAB_SENDER_ID;
  const handleMessage = (raw: unknown) => {
    const message = parseSyncMessage(raw);
    if (!message || message.senderId === localSenderId) return;
    wipeGeneration += 1;
    const startGeneration = wipeGeneration;
    hydrationEpoch += 1;
    bootHydratedState = null;
    recordPendingWipeMarker(message.orgId, options.deps);

    if (message.reason === 'org_revoked' && message.orgId) {
      const activeOrgId = resolveOrgIdFromMeCache(options.queryClient, options.getActiveOrgSlug?.() ?? null);
      if (activeOrgId !== null && activeOrgId !== message.orgId) {
        // Tab is in a different healthy org: keep its observers intact and only refresh org membership (#13280).
        void options.queryClient.invalidateQueries({ queryKey: [['me', 'get']] });
      } else {
        hydratedTimestampsByClient.delete(options.queryClient);
        if (typeof options.queryClient.cancelQueries === 'function') {
          void options.queryClient.cancelQueries();
        }
        options.queryClient.clear();
      }
    } else {
      hydratedTimestampsByClient.delete(options.queryClient);
      if (typeof options.queryClient.cancelQueries === 'function') {
        void options.queryClient.cancelQueries();
      }
      options.queryClient.clear();
    }

    options.onRemoteWipe?.(message);
    const activeFingerprint = message.orgId ? readAuthSessionFingerprint(options.deps) : null;
    void (async () => {
      try {
        const db = await openCacheDatabase(options.deps);
        if (db) {
          const cleared = await clearIndexedDbEntries(db, message.orgId, activeFingerprint);
          if (cleared && wipeGeneration === startGeneration) {
            clearPendingWipeMarker(message.orgId, options.deps);
          }
        }
      } catch {
        // Pending wipe marker stays set until the next boot drains it.
      }
    })();
  };

  let channel: BroadcastChannelLike | null = null;
  const channelFactory =
    options.deps?.createChannel !== undefined
      ? options.deps.createChannel
      : (name: string) => defaultCreateChannel(name);

  if (channelFactory) {
    try {
      channel = channelFactory(QUERY_CACHE_CHANNEL_NAME);
      if (channel) {
        channel.onmessage = (event: MessageEvent) => {
          handleMessage(event.data);
        };
      }
    } catch {
      channel = null;
    }
  }

  let removeStorageListener: (() => void) | null = null;
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== QUERY_CACHE_STORAGE_SYNC_KEY || !event.newValue) return;
      handleMessage(event.newValue);
    };
    window.addEventListener('storage', onStorage);
    removeStorageListener = () => window.removeEventListener('storage', onStorage);
  }

  return () => {
    if (channel) {
      try {
        channel.onmessage = null;
        channel.close();
      } catch {
        // Ignore close errors.
      }
      channel = null;
    }
    removeStorageListener?.();
    removeStorageListener = null;
  };
}

/**
 * Test-only reset of module-level cached DB handle and boot state.
 */
export function resetQueryCacheRuntimeForTest(): void {
  cachedDbPromise = null;
  cachedDbFactory = null;
  bootHydratedState = null;
  wipeGeneration = 0;
  hydrationEpoch = 0;
  activeWipeCount = 0;
}
