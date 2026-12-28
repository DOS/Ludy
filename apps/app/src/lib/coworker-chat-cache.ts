// SPDX-License-Identifier: AGPL-3.0-only
// Strictly (userFingerprint, orgId)-scoped Vy chat state helpers (#13507):
// persists only the last active thread ID per (userFingerprint, orgFingerprint) in sessionStorage
// (with silent in-memory fallback on quota/private-mode errors and zero raw PII/tokens/orgIds),
// wipes unconditionally on logout, user switch, or org revocation, and provides chat-state
// equivalence checks to prevent flicker during background stale-while-revalidate refreshes.
import type { CoworkerChatMessage, CoworkerChatState, MessageAttachmentPill } from './coworker-chat.ts';
import { jwtClaims } from './oauth-login.ts';
import { isInPersonCeremonyIsolated, isSignCeremonyPathname } from './sign-hash.ts';
import { areToolStepsEqual } from './vy-tool-trace.ts';

// Keep literal key local so cache helpers and shell-cache never pull auth.ts into partial auth-mock tests.
const AUTH_SESSION_STORAGE_KEY = 'ludy-auth';

export const VY_ACTIVE_THREADS_STORAGE_KEY = 'ludy:vy:active-threads-v1';
export const VY_ACTIVE_THREADS_MAX_ENTRIES = 24;
export const VY_ACTIVE_THREADS_TTL_MS = 24 * 60 * 60 * 1000;
/** Max per-org persisted `coworker-chat.events` thread entries retained in IndexedDB (LRU). */
export const VY_CACHED_EVENT_THREADS_MAX_PER_ORG = 20;

const VY_THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const HEX16_RE = /^[0-9a-f]{16}$/;
const SCOPE_KEY_RE = /^[0-9a-f]{16}:[0-9a-f]{16}$/;

function normalizeUserFingerprint(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  if (!trimmed) return null;
  return HEX16_RE.test(trimmed) ? trimmed : fingerprintVyScopeSegment(trimmed);
}

export type VyStorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface VyActiveThreadCacheDeps {
  userFingerprint?: string | null | undefined;
  storage?: VyStorageLike | null | undefined;
  authStorage?: VyStorageLike | null | undefined;
  now?: (() => number) | undefined;
  ttlMs?: number | undefined;
  isIsolated?: (() => boolean) | undefined;
  pathname?: (() => string) | undefined;
}

interface StoredActiveThreadEntry {
  t: string;
  at: number;
}

const memoryActiveThreads = new Map<string, StoredActiveThreadEntry>();

/**
 * Deterministic non-reversible 64-bit hex fingerprint matching query-cache-idb & shell-cache
 * so browser storage never holds raw user IDs, org IDs, org slugs, or thread titles.
 */
export function fingerprintVyScopeSegment(value: string): string {
  const trimmed = value.trim();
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

function defaultSessionStorage(): VyStorageLike | null {
  try {
    return typeof window !== 'undefined' ? (window.sessionStorage ?? null) : null;
  } catch {
    return null;
  }
}

function defaultLocalStorage(): VyStorageLike | null {
  try {
    return typeof window !== 'undefined' ? (window.localStorage ?? null) : null;
  } catch {
    return null;
  }
}

function defaultPathname(): string {
  try {
    return typeof window !== 'undefined' ? window.location.pathname : '';
  } catch {
    return '';
  }
}

function isCeremonyBlocked(deps?: VyActiveThreadCacheDeps): boolean {
  try {
    if ((deps?.isIsolated ?? isInPersonCeremonyIsolated)()) return true;
    const pathname = (deps?.pathname ?? defaultPathname)();
    return isSignCeremonyPathname(pathname);
  } catch {
    return true;
  }
}

function readAuthFingerprint(deps?: VyActiveThreadCacheDeps): string | null {
  if (deps?.userFingerprint !== undefined) {
    return normalizeUserFingerprint(deps.userFingerprint);
  }
  const authStorage = deps?.authStorage !== undefined ? deps.authStorage : defaultLocalStorage();
  if (!authStorage) return null;
  let raw: string | null = null;
  try {
    raw = authStorage.getItem(AUTH_SESSION_STORAGE_KEY);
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
    const userId = typeof userRecord?.['id'] === 'string' ? userRecord['id'].trim() : '';
    if (userId) return fingerprintVyScopeSegment(userId);
    const sub = jwtClaims(accessToken)?.['sub'];
    if (typeof sub === 'string' && sub.trim() !== '') return fingerprintVyScopeSegment(sub.trim());
    return null;
  } catch {
    return null;
  }
}

function makeScopedKey(userFingerprint: string, orgId: string): string {
  return `${userFingerprint}:${fingerprintVyScopeSegment(orgId)}`;
}

function isEntryFresh(entry: StoredActiveThreadEntry, now: number, ttlMs: number): boolean {
  return (
    typeof entry.t === 'string' &&
    VY_THREAD_ID_RE.test(entry.t) &&
    typeof entry.at === 'number' &&
    Number.isFinite(entry.at) &&
    now - entry.at <= ttlMs &&
    entry.at <= now + 60_000
  );
}

function parseStoredMap(raw: string | null, now: number, ttlMs: number): Map<string, StoredActiveThreadEntry> {
  const out = new Map<string, StoredActiveThreadEntry>();
  if (!raw) return out;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return out;
    for (const [scopeKey, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!SCOPE_KEY_RE.test(scopeKey)) continue;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
      const rec = value as Record<string, unknown>;
      const t = typeof rec['t'] === 'string' ? rec['t'].trim() : '';
      const at = typeof rec['at'] === 'number' ? rec['at'] : Number.NaN;
      const entry: StoredActiveThreadEntry = { t, at };
      if (!isEntryFresh(entry, now, ttlMs)) continue;
      out.set(scopeKey, entry);
    }
  } catch {
    // Corrupted JSON degrades cleanly to empty map.
  }
  return out;
}

function enforceLruCap(map: Map<string, StoredActiveThreadEntry>): Map<string, StoredActiveThreadEntry> {
  if (map.size <= VY_ACTIVE_THREADS_MAX_ENTRIES) return map;
  const sorted = Array.from(map.entries()).sort((a, b) => b[1].at - a[1].at);
  return new Map(sorted.slice(0, VY_ACTIVE_THREADS_MAX_ENTRIES));
}

function persistMapToStorage(storage: VyStorageLike | null, map: Map<string, StoredActiveThreadEntry>): void {
  if (!storage) return;
  try {
    if (map.size === 0) {
      storage.removeItem(VY_ACTIVE_THREADS_STORAGE_KEY);
    } else {
      const capped = enforceLruCap(map);
      const serialized = JSON.stringify(Object.fromEntries(capped.entries()));
      storage.setItem(VY_ACTIVE_THREADS_STORAGE_KEY, serialized);
    }
  } catch {
    // Silently fall back to in-memory map on quota exceeded or private-browsing storage blocks.
  }
}

/**
 * Synchronously reads the last active Vy (`gm`) thread ID for `(activeUser, orgId)`.
 * Fails closed (`null`) when signed out, in an isolated signing ceremony, or on cross-user/cross-org mismatch.
 */
export function readLastActiveVyThreadId(orgId: string, deps?: VyActiveThreadCacheDeps): string | null {
  const trimmedOrg = orgId.trim();
  if (!trimmedOrg || isCeremonyBlocked(deps)) return null;
  const userFp = readAuthFingerprint(deps);
  if (!userFp) return null;

  const now = (deps?.now ?? Date.now)();
  const ttlMs = deps?.ttlMs ?? VY_ACTIVE_THREADS_TTL_MS;
  const scopeKey = makeScopedKey(userFp, trimmedOrg);

  // Explicit storage handle (unit tests) reads directly without sharing module-level memory across isolated storages.
  if (deps?.storage !== undefined) {
    if (!deps.storage) {
      const mem = memoryActiveThreads.get(scopeKey);
      return mem && isEntryFresh(mem, now, ttlMs) ? mem.t : null;
    }
    try {
      const parsed = parseStoredMap(deps.storage.getItem(VY_ACTIVE_THREADS_STORAGE_KEY), now, ttlMs);
      return parsed.get(scopeKey)?.t ?? null;
    } catch {
      const mem = memoryActiveThreads.get(scopeKey);
      return mem && isEntryFresh(mem, now, ttlMs) ? mem.t : null;
    }
  }

  const mem = memoryActiveThreads.get(scopeKey);
  if (mem) {
    if (isEntryFresh(mem, now, ttlMs)) return mem.t;
    memoryActiveThreads.delete(scopeKey);
  }

  const storage = defaultSessionStorage();
  if (!storage) return null;
  try {
    const parsed = parseStoredMap(storage.getItem(VY_ACTIVE_THREADS_STORAGE_KEY), now, ttlMs);
    const entry = parsed.get(scopeKey);
    if (!entry) return null;
    memoryActiveThreads.set(scopeKey, entry);
    return entry.t;
  } catch {
    return null;
  }
}

/**
 * Persists (or clears when `threadId === null`) the last active Vy (`gm`) thread ID for `(activeUser, orgId)`.
 */
export function writeLastActiveVyThreadId(
  orgId: string,
  threadId: string | null,
  deps?: VyActiveThreadCacheDeps,
): void {
  const trimmedOrg = orgId.trim();
  if (!trimmedOrg || isCeremonyBlocked(deps)) return;
  const userFp = readAuthFingerprint(deps);
  if (!userFp) return;

  const trimmedThread = threadId === null ? null : threadId.trim();
  if (trimmedThread !== null && !VY_THREAD_ID_RE.test(trimmedThread)) return;

  const now = (deps?.now ?? Date.now)();
  const ttlMs = deps?.ttlMs ?? VY_ACTIVE_THREADS_TTL_MS;
  const scopeKey = makeScopedKey(userFp, trimmedOrg);
  const storage = deps?.storage !== undefined ? deps.storage : defaultSessionStorage();

  const updateMap = (map: Map<string, StoredActiveThreadEntry>) => {
    if (trimmedThread === null) {
      map.delete(scopeKey);
    } else {
      map.set(scopeKey, { t: trimmedThread, at: now });
      if (map.size > VY_ACTIVE_THREADS_MAX_ENTRIES) {
        const capped = enforceLruCap(map);
        map.clear();
        for (const [k, v] of capped) map.set(k, v);
      }
    }
  };

  if (deps?.storage === undefined || deps.storage === null) {
    updateMap(memoryActiveThreads);
  }

  if (!storage) return;
  let existing = new Map<string, StoredActiveThreadEntry>();
  try {
    existing = parseStoredMap(storage.getItem(VY_ACTIVE_THREADS_STORAGE_KEY), now, ttlMs);
  } catch {
    existing = new Map();
  }
  updateMap(existing);
  persistMapToStorage(storage, existing);
}

/**
 * Wipes cached Vy active-thread pointers globally (logout/session-expired) or for a revoked org.
 */
export function clearLastActiveVyThreadIds(
  options: {
    orgId?: string | undefined;
    userFingerprint?: string | null | undefined;
    storage?: VyStorageLike | null | undefined;
  } = {},
): void {
  const orgFp = options.orgId?.trim() ? fingerprintVyScopeSegment(options.orgId.trim()) : null;
  const userFp = normalizeUserFingerprint(options.userFingerprint);

  const matchesTarget = (scopeKey: string): boolean => {
    if (!orgFp) return true;
    const [entryUserFp, entryOrgFp] = scopeKey.split(':');
    if (entryOrgFp !== orgFp) return false;
    return !userFp || entryUserFp === userFp;
  };

  if (options.storage === undefined || options.storage === null) {
    if (!orgFp) {
      memoryActiveThreads.clear();
    } else {
      for (const key of Array.from(memoryActiveThreads.keys())) {
        if (matchesTarget(key)) memoryActiveThreads.delete(key);
      }
    }
  }

  const storage = options.storage !== undefined ? options.storage : defaultSessionStorage();
  if (!storage) return;
  try {
    if (!orgFp) {
      storage.removeItem(VY_ACTIVE_THREADS_STORAGE_KEY);
      return;
    }
    const raw = storage.getItem(VY_ACTIVE_THREADS_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      storage.removeItem(VY_ACTIVE_THREADS_STORAGE_KEY);
      return;
    }
    const remaining: Record<string, unknown> = {};
    let keptCount = 0;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!matchesTarget(key)) {
        remaining[key] = value;
        keptCount += 1;
      }
    }
    if (keptCount === 0) {
      storage.removeItem(VY_ACTIVE_THREADS_STORAGE_KEY);
    } else {
      storage.setItem(VY_ACTIVE_THREADS_STORAGE_KEY, JSON.stringify(remaining));
    }
  } catch {
    // Ignore storage teardown errors.
  }
}

/**
 * Purges active-thread pointers belonging to any user other than `keepUserFingerprint` on user switch.
 */
export function purgeOtherUsersLastActiveVyThreadIds(options: {
  keepUserFingerprint?: string | null | undefined;
  storage?: VyStorageLike | null | undefined;
}): void {
  const keepFp = normalizeUserFingerprint(options.keepUserFingerprint);
  if (!keepFp) {
    clearLastActiveVyThreadIds({ storage: options.storage });
    return;
  }

  if (options.storage === undefined || options.storage === null) {
    for (const key of Array.from(memoryActiveThreads.keys())) {
      if (!key.startsWith(`${keepFp}:`)) {
        memoryActiveThreads.delete(key);
      }
    }
  }

  const storage = options.storage !== undefined ? options.storage : defaultSessionStorage();
  if (!storage) return;
  try {
    const raw = storage.getItem(VY_ACTIVE_THREADS_STORAGE_KEY);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      storage.removeItem(VY_ACTIVE_THREADS_STORAGE_KEY);
      return;
    }
    const remaining: Record<string, unknown> = {};
    let keptCount = 0;
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key.startsWith(`${keepFp}:`)) {
        remaining[key] = value;
        keptCount += 1;
      }
    }
    if (keptCount === 0) {
      storage.removeItem(VY_ACTIVE_THREADS_STORAGE_KEY);
    } else {
      storage.setItem(VY_ACTIVE_THREADS_STORAGE_KEY, JSON.stringify(remaining));
    }
  } catch {
    // Ignore storage cleanup errors.
  }
}

function areAttachmentPillsEqual(
  a: readonly MessageAttachmentPill[] | undefined,
  b: readonly MessageAttachmentPill[] | undefined,
): boolean {
  if (a === b) return true;
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) return false;
  for (let i = 0; i < lenA; i += 1) {
    const pa = a![i]!;
    const pb = b![i]!;
    if (
      pa.id !== pb.id ||
      pa.filename !== pb.filename ||
      pa.contentType !== pb.contentType ||
      pa.sizeBytes !== pb.sizeBytes ||
      pa.extractionStatus !== pb.extractionStatus
    ) {
      return false;
    }
    const wfA = pa.suggestedWorkflows ?? [];
    const wfB = pb.suggestedWorkflows ?? [];
    if (wfA.length !== wfB.length) return false;
    for (let j = 0; j < wfA.length; j += 1) {
      if (wfA[j] !== wfB[j]) return false;
    }
  }
  return true;
}

function areMessagesEqual(a: CoworkerChatMessage, b: CoworkerChatMessage): boolean {
  return (
    a.id === b.id &&
    a.role === b.role &&
    a.text === b.text &&
    a.createdAt === b.createdAt &&
    a.runId === b.runId &&
    a.tainted === b.tainted &&
    areAttachmentPillsEqual(a.attachments, b.attachments) &&
    areToolStepsEqual(a.tools, b.tools)
  );
}

/**
 * Pure structural equality check for CoworkerChatState so background SWR event refreshes
 * that produce an identical transcript keep the previous React state reference without flicker.
 */
export function areCoworkerChatStatesEquivalent(a: CoworkerChatState, b: CoworkerChatState): boolean {
  if (a === b) return true;
  if (
    a.running !== b.running ||
    a.activeRunId !== b.activeRunId ||
    a.streamingText !== b.streamingText ||
    a.streamingMessageId !== b.streamingMessageId ||
    !areToolStepsEqual(a.streamingTools, b.streamingTools)
  ) {
    return false;
  }
  if (a.streamError !== b.streamError) {
    if (
      !a.streamError ||
      !b.streamError ||
      a.streamError.code !== b.streamError.code ||
      a.streamError.message !== b.streamError.message ||
      a.streamError.retryable !== b.streamError.retryable
    ) {
      return false;
    }
  }
  if (a.messages.length !== b.messages.length) return false;
  for (let i = 0; i < a.messages.length; i += 1) {
    if (!areMessagesEqual(a.messages[i]!, b.messages[i]!)) return false;
  }
  return true;
}
