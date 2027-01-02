// SPDX-License-Identifier: AGPL-3.0-only
// Tenant-scoped, chunked, fail-closed offline cache for 30-Second Post-Record Wrap-Up
// state (Initiative 4M-3, issue #13105).
// Strictly keyed by normalized (serverUrl, orgSlug, userId) in Keychain-safe UTF-8 chunks
// (<= 1600 bytes/chunk), monotonic clearEpoch generation isolation, bounded max records with
// oldest-completed eviction, and automatic wipe on sign-out (including from cold locked state),
// org switch, user switch, or server switch.

import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';
import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import {
  isWrapupFollowupChannel,
  isWrapupStatus,
  normalizeWrapupUuid,
  sanitizeExcludedNoteIds,
  sanitizeWrapupCapturedNoteSnapshots,
  sanitizeWrapupNextStepInput,
  sanitizeWrapupTargetLabel,
  truncateWrapupSafe,
  type PostRecordWrapupState,
} from './post-record-wrapup-model.ts';
import { splitUtf8Chunks } from './recording-queue.ts';

const META_KEY = 'ludy.meetings.postRecordWrapup.meta.v1';
const STAGE_KEY = 'ludy.meetings.postRecordWrapup.stage.v1';
const CLEANUP_KEY = 'ludy.meetings.postRecordWrapup.cleanup.v1';
const WIPE_PENDING_KEY = 'ludy.meetings.postRecordWrapup.wipePending.v1';
const CHUNK_PREFIX = 'ludy.meetings.postRecordWrapup.chunk.v1.';

const CACHE_VERSION = 1;
export const POST_RECORD_WRAPUP_CHUNK_MAX_BYTES = 1600;
export const POST_RECORD_WRAPUP_MAX_CHUNKS = 32;
export const POST_RECORD_WRAPUP_MAX_RECORDS = 30;
const MAX_RECORDING_ID_LEN = 80;
const MAX_CANDIDATE_LINK_IDS = 10;

function sanitizeCandidateUuidList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (out.length >= MAX_CANDIDATE_LINK_IDS) break;
    const id = normalizeWrapupUuid(entry);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.length > 0 ? out : undefined;
}

const SCHEME_NO_HOST_RE = /^[a-z][a-z0-9+.-]*:\/*(?:[?#].*)?$/i;
const SCHEME_HOST_FALLBACK_RE = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]+)(.*)$/i;
const encoder = new TextEncoder();

export interface PostRecordWrapupScope {
  serverUrl: string;
  orgSlug: string;
  userId: string;
}

export interface PostRecordWrapupWriteOptions {
  expectedEpoch?: number;
  signal?: AbortSignal;
  isSessionStillActive?: () => boolean;
}

export interface PostRecordWrapupCache {
  epoch(): number;
  loadAll(scope: PostRecordWrapupScope): Promise<Record<string, PostRecordWrapupState>>;
  loadRecord(scope: PostRecordWrapupScope, recordingId: string): Promise<PostRecordWrapupState | null>;
  saveRecord(
    scope: PostRecordWrapupScope,
    record: PostRecordWrapupState,
    options?: PostRecordWrapupWriteOptions,
  ): Promise<PostRecordWrapupState | null>;
  removeRecord(
    scope: PostRecordWrapupScope,
    recordingId: string,
    options?: PostRecordWrapupWriteOptions,
  ): Promise<boolean>;
  clearScope(scope: { serverUrl: string; orgSlug: string; userId?: string | null }): Promise<void>;
  clear(): Promise<void>;
}

export interface PostRecordWrapupSessionLifecycleSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

interface StoredMeta {
  v: number;
  gen: number;
  chunks: number;
  serverUrl: string;
  orgSlug: string;
  userId: string;
  updatedAtMs: number;
}

interface StoredStage {
  v: number;
  gen: number;
  chunks: number;
}

interface CleanupEntry {
  gen: number;
  chunks: number;
}

interface StoredPayload {
  v: number;
  serverUrl: string;
  orgSlug: string;
  userId: string;
  updatedAtMs: number;
  records: Record<string, PostRecordWrapupState>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ownProp(obj: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function utf8ByteLength(text: string): number {
  return encoder.encode(text).length;
}

function chunkKey(gen: number, index: number): string {
  return `${CHUNK_PREFIX}${gen}.${index}`;
}

export function normalizeWrapupScopeServerUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed.length === 0 || SCHEME_NO_HOST_RE.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (parsed.host) {
      const host = parsed.host.toLowerCase();
      const auth =
        parsed.username || parsed.password
          ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
          : '';
      const pathname = parsed.pathname.replace(/\/+$/, '');
      return `${protocol}//${auth}${host}${pathname}${parsed.search}${parsed.hash}`;
    }
    const stripped = parsed.href.replace(/\/+$/, '');
    return stripped.length > 0 && !SCHEME_NO_HOST_RE.test(stripped) ? stripped : '';
  } catch {
    const stripped = trimmed.replace(/\/+$/, '');
    if (stripped.length === 0 || SCHEME_NO_HOST_RE.test(stripped)) return '';
    const match = SCHEME_HOST_FALLBACK_RE.exec(stripped);
    if (match) {
      return `${(match[1] ?? '').toLowerCase()}${(match[2] ?? '').toLowerCase()}${match[3] ?? ''}`;
    }
    return stripped.toLowerCase();
  }
}

export function normalizeWrapupScopeOrgSlug(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

export function normalizeWrapupScopeUserId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase();
}

function canonicalizeScope(scope: unknown): PostRecordWrapupScope | null {
  if (!isPlainRecord(scope)) return null;
  const serverUrl = normalizeWrapupScopeServerUrl(ownProp(scope, 'serverUrl'));
  const orgSlug = normalizeWrapupScopeOrgSlug(ownProp(scope, 'orgSlug'));
  const userId = normalizeWrapupScopeUserId(ownProp(scope, 'userId'));
  if (!serverUrl || !orgSlug || !userId) return null;
  return { serverUrl, orgSlug, userId };
}

function scopesMatch(a: PostRecordWrapupScope, b: PostRecordWrapupScope): boolean {
  return a.serverUrl === b.serverUrl && a.orgSlug === b.orgSlug && a.userId === b.userId;
}

function sanitizeRecordingId(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = truncateWrapupSafe(sanitizeHermesDisplayLine(raw), MAX_RECORDING_ID_LEN).trim();
  if (
    cleaned.length === 0 ||
    cleaned === '__proto__' ||
    cleaned === 'constructor' ||
    cleaned === 'prototype'
  ) {
    return '';
  }
  return cleaned;
}

function sanitizeRecord(raw: unknown): PostRecordWrapupState | null {
  if (!isPlainRecord(raw)) return null;
  const recordingId = sanitizeRecordingId(ownProp(raw, 'recordingId'));
  if (!recordingId) return null;
  const updatedAtMs = ownProp(raw, 'updatedAtMs');
  if (!isNonNegativeFinite(updatedAtMs)) return null;

  const rawChannel = ownProp(raw, 'channel');
  const rawStatus = ownProp(raw, 'status');
  if (!isWrapupFollowupChannel(rawChannel) || !isWrapupStatus(rawStatus)) {
    return null;
  }

  const rawCompletedAtMs = ownProp(raw, 'completedAtMs');
  const completedAtMs =
    rawStatus === 'completed'
      ? isNonNegativeFinite(rawCompletedAtMs)
        ? rawCompletedAtMs
        : updatedAtMs
      : null;

  const partyId = normalizeWrapupUuid(ownProp(raw, 'partyId'));
  const projectId = normalizeWrapupUuid(ownProp(raw, 'projectId'));
  const capturedNotes = sanitizeWrapupCapturedNoteSnapshots(ownProp(raw, 'capturedNotes'));
  const allowedNoteIds =
    capturedNotes.length > 0 ? new Set(capturedNotes.map((n) => n.id)) : undefined;

  const linksReconciled = ownProp(raw, 'linksReconciled') === true;
  const candidatePartyIds = linksReconciled
    ? undefined
    : sanitizeCandidateUuidList(ownProp(raw, 'candidatePartyIds'));
  const candidateProjectIds = linksReconciled
    ? undefined
    : sanitizeCandidateUuidList(ownProp(raw, 'candidateProjectIds'));

  return {
    recordingId,
    serverMeetingId: normalizeWrapupUuid(ownProp(raw, 'serverMeetingId')),
    partyId,
    projectId,
    customerName: partyId ? sanitizeWrapupTargetLabel(ownProp(raw, 'customerName')) : null,
    projectName: projectId ? sanitizeWrapupTargetLabel(ownProp(raw, 'projectName')) : null,
    initialPartyId: normalizeWrapupUuid(ownProp(raw, 'initialPartyId')),
    initialProjectId: normalizeWrapupUuid(ownProp(raw, 'initialProjectId')),
    syncedPartyId: normalizeWrapupUuid(ownProp(raw, 'syncedPartyId')),
    syncedProjectId: normalizeWrapupUuid(ownProp(raw, 'syncedProjectId')),
    linksReconciled,
    ...(candidatePartyIds ? { candidatePartyIds } : {}),
    ...(candidateProjectIds ? { candidateProjectIds } : {}),
    capturedNotes,
    excludedNoteIds: sanitizeExcludedNoteIds(ownProp(raw, 'excludedNoteIds'), allowedNoteIds),
    nextStepText: sanitizeWrapupNextStepInput(ownProp(raw, 'nextStepText')),
    channel: rawChannel,
    status: rawStatus,
    updatedAtMs,
    completedAtMs,
  };
}

function isStoredMeta(raw: unknown): raw is StoredMeta {
  if (!isPlainRecord(raw)) return false;
  const v = ownProp(raw, 'v');
  const gen = ownProp(raw, 'gen');
  const chunks = ownProp(raw, 'chunks');
  const serverUrl = ownProp(raw, 'serverUrl');
  const orgSlug = ownProp(raw, 'orgSlug');
  const userId = ownProp(raw, 'userId');
  const updatedAtMs = ownProp(raw, 'updatedAtMs');
  return (
    v === CACHE_VERSION &&
    isPositiveInt(gen) &&
    isPositiveInt(chunks) &&
    chunks <= POST_RECORD_WRAPUP_MAX_CHUNKS &&
    typeof serverUrl === 'string' &&
    serverUrl.length > 0 &&
    typeof orgSlug === 'string' &&
    orgSlug.length > 0 &&
    typeof userId === 'string' &&
    userId.length > 0 &&
    isNonNegativeFinite(updatedAtMs)
  );
}

function isStoredStage(raw: unknown): raw is StoredStage {
  if (!isPlainRecord(raw)) return false;
  const v = ownProp(raw, 'v');
  const gen = ownProp(raw, 'gen');
  const chunks = ownProp(raw, 'chunks');
  return (
    v === CACHE_VERSION &&
    isPositiveInt(gen) &&
    isPositiveInt(chunks) &&
    chunks <= POST_RECORD_WRAPUP_MAX_CHUNKS
  );
}

function isCleanupList(raw: unknown): raw is CleanupEntry[] {
  if (!Array.isArray(raw)) return false;
  return raw.every((entry) => {
    if (!isPlainRecord(entry)) return false;
    const gen = ownProp(entry, 'gen');
    const chunks = ownProp(entry, 'chunks');
    return isPositiveInt(gen) && isPositiveInt(chunks) && chunks <= POST_RECORD_WRAPUP_MAX_CHUNKS;
  });
}

/**
 * Evicts records above `maxRecords`, removing oldest `completed` records first and
 * preserving `in_progress` records unless no completed records remain.
 */
function boundRecordsOldestCompletedFirst(
  records: Readonly<Record<string, PostRecordWrapupState>>,
  maxRecords: number,
): Record<string, PostRecordWrapupState> {
  const list = Object.values(records);
  if (list.length <= maxRecords) {
    const out: Record<string, PostRecordWrapupState> = {};
    for (const item of list) {
      out[item.recordingId] = item;
    }
    return out;
  }

  // Sort in eviction order: completed first (oldest completedAtMs/updatedAtMs first),
  // then in_progress (oldest updatedAtMs first).
  const evictionOrder = [...list].sort((a, b) => {
    const aCompleted = a.status === 'completed' ? 0 : 1;
    const bCompleted = b.status === 'completed' ? 0 : 1;
    if (aCompleted !== bCompleted) return aCompleted - bCompleted;
    const aTime = a.status === 'completed' ? (a.completedAtMs ?? a.updatedAtMs) : a.updatedAtMs;
    const bTime = b.status === 'completed' ? (b.completedAtMs ?? b.updatedAtMs) : b.updatedAtMs;
    if (aTime !== bTime) return aTime - bTime;
    return a.recordingId.localeCompare(b.recordingId);
  });

  const keepCount = Math.max(0, Math.floor(maxRecords));
  const kept = evictionOrder.slice(evictionOrder.length - keepCount);
  const out: Record<string, PostRecordWrapupState> = {};
  for (const item of kept) {
    out[item.recordingId] = item;
  }
  return out;
}

function validateAndSanitizePayload(
  raw: unknown,
  expectedScope: PostRecordWrapupScope,
): Record<string, PostRecordWrapupState> | null {
  if (!isPlainRecord(raw)) return null;
  if (ownProp(raw, 'v') !== CACHE_VERSION) return null;
  const payloadScope = canonicalizeScope({
    serverUrl: ownProp(raw, 'serverUrl'),
    orgSlug: ownProp(raw, 'orgSlug'),
    userId: ownProp(raw, 'userId'),
  });
  if (!payloadScope || !scopesMatch(payloadScope, expectedScope)) {
    return null;
  }
  const rawRecords = ownProp(raw, 'records');
  if (!isPlainRecord(rawRecords)) return null;

  const clean: Record<string, PostRecordWrapupState> = {};
  for (const key of Object.keys(rawRecords)) {
    const entry = ownProp(rawRecords, key);
    const sanitized = sanitizeRecord(entry);
    if (sanitized) {
      clean[sanitized.recordingId] = sanitized;
    }
  }
  return boundRecordsOldestCompletedFirst(clean, POST_RECORD_WRAPUP_MAX_RECORDS);
}

function fitChunksBudget(
  scope: PostRecordWrapupScope,
  records: Readonly<Record<string, PostRecordWrapupState>>,
  updatedAtMs: number,
): { fitted: Record<string, PostRecordWrapupState>; chunks: string[] } | null {
  let candidate = boundRecordsOldestCompletedFirst(records, POST_RECORD_WRAPUP_MAX_RECORDS);
  while (true) {
    const payload: StoredPayload = {
      v: CACHE_VERSION,
      serverUrl: scope.serverUrl,
      orgSlug: scope.orgSlug,
      userId: scope.userId,
      updatedAtMs,
      records: candidate,
    };
    const json = JSON.stringify(payload);
    const chunks = splitUtf8Chunks(json, POST_RECORD_WRAPUP_CHUNK_MAX_BYTES);
    const allWithinLimit =
      chunks.length > 0 &&
      chunks.length <= POST_RECORD_WRAPUP_MAX_CHUNKS &&
      chunks.every((chunk) => utf8ByteLength(chunk) <= POST_RECORD_WRAPUP_CHUNK_MAX_BYTES);
    if (allWithinLimit) {
      return { fitted: candidate, chunks };
    }
    const count = Object.keys(candidate).length;
    if (count <= 1) return null;
    candidate = boundRecordsOldestCompletedFirst(candidate, Math.max(1, count - 1));
  }
}

export function createPostRecordWrapupCache(kv: KeyValue): PostRecordWrapupCache {
  let clearEpoch = 0;
  let wipePending = false;
  let lock: Promise<void> = Promise.resolve();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.then(fn, fn);
    lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  function isWriteFenced(options?: PostRecordWrapupWriteOptions): boolean {
    if (options?.signal?.aborted) return true;
    if (options?.expectedEpoch !== undefined && options.expectedEpoch !== clearEpoch) {
      return true;
    }
    if (options?.isSessionStillActive && !options.isSessionStillActive()) {
      return true;
    }
    return false;
  }

  type KvReadResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

  async function readMetaResult(): Promise<KvReadResult<StoredMeta | null>> {
    let raw: string | null;
    try {
      raw = await kv.get(META_KEY);
    } catch (error) {
      return { ok: false, error };
    }
    if (!raw) return { ok: true, value: null };
    try {
      const parsed: unknown = JSON.parse(raw);
      return { ok: true, value: isStoredMeta(parsed) ? parsed : null };
    } catch {
      return { ok: true, value: null };
    }
  }

  async function readStageResult(): Promise<KvReadResult<StoredStage | null>> {
    let raw: string | null;
    try {
      raw = await kv.get(STAGE_KEY);
    } catch (error) {
      return { ok: false, error };
    }
    if (!raw) return { ok: true, value: null };
    try {
      const parsed: unknown = JSON.parse(raw);
      return { ok: true, value: isStoredStage(parsed) ? parsed : null };
    } catch {
      return { ok: true, value: null };
    }
  }

  async function readCleanupResult(): Promise<KvReadResult<CleanupEntry[]>> {
    let raw: string | null;
    try {
      raw = await kv.get(CLEANUP_KEY);
    } catch (error) {
      return { ok: false, error };
    }
    if (!raw) return { ok: true, value: [] };
    try {
      const parsed: unknown = JSON.parse(raw);
      return { ok: true, value: isCleanupList(parsed) ? parsed : [] };
    } catch {
      return { ok: true, value: [] };
    }
  }

  async function removeChunks(gen: number, count: number): Promise<boolean> {
    if (count <= 0) return true;
    let allRemoved = true;
    await Promise.all(
      Array.from({ length: count }, (_, idx) =>
        kv.remove(chunkKey(gen, idx)).catch(() => {
          allRemoved = false;
        }),
      ),
    );
    return allRemoved;
  }

  async function flushCleanup(entries: readonly CleanupEntry[], skipGen?: number): Promise<boolean> {
    if (entries.length === 0) return true;
    const remaining: CleanupEntry[] = [];
    for (const entry of entries) {
      if (skipGen !== undefined && entry.gen === skipGen) {
        remaining.push(entry);
        continue;
      }
      const removed = await removeChunks(entry.gen, entry.chunks);
      if (!removed) remaining.push(entry);
    }
    if (remaining.length === 0) {
      try {
        await kv.remove(CLEANUP_KEY);
        return true;
      } catch {
        return false;
      }
    }
    await kv.set(CLEANUP_KEY, JSON.stringify(remaining)).catch(() => undefined);
    return false;
  }

  async function wipeAllUnlocked(): Promise<boolean> {
    wipePending = true;
    await kv.set(WIPE_PENDING_KEY, '1').catch(() => undefined);

    const metaRes = await readMetaResult();
    const stageRes = await readStageResult();
    const cleanupRes = await readCleanupResult();
    if (!metaRes.ok || !stageRes.ok || !cleanupRes.ok) {
      return false;
    }

    const toClean: CleanupEntry[] = [...cleanupRes.value];
    if (metaRes.value && !toClean.some((e) => e.gen === metaRes.value!.gen)) {
      toClean.push({ gen: metaRes.value.gen, chunks: metaRes.value.chunks });
    }
    if (stageRes.value && !toClean.some((e) => e.gen === stageRes.value!.gen)) {
      toClean.push({ gen: stageRes.value.gen, chunks: stageRes.value.chunks });
    }
    if (toClean.length > 0) {
      try {
        await kv.set(CLEANUP_KEY, JSON.stringify(toClean));
      } catch {
        return false;
      }
    }
    await kv.remove(STAGE_KEY).catch(() => undefined);
    const cleaned = await flushCleanup(toClean);
    let metaRemoved = true;
    try {
      await kv.remove(META_KEY);
    } catch {
      metaRemoved = false;
    }
    if (metaRemoved && cleaned) {
      try {
        await kv.remove(WIPE_PENDING_KEY);
        wipePending = false;
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async function rollbackStagedWriteUnlocked(
    gen: number,
    writtenChunks: number,
    existingCleanup: readonly CleanupEntry[],
  ): Promise<void> {
    const removedAll = await removeChunks(gen, writtenChunks);
    if (removedAll) {
      await kv.remove(STAGE_KEY).catch(() => undefined);
      return;
    }
    const nextCleanup: CleanupEntry[] = existingCleanup.some((e) => e.gen === gen)
      ? [...existingCleanup]
      : [...existingCleanup, { gen, chunks: writtenChunks }];
    try {
      await kv.set(CLEANUP_KEY, JSON.stringify(nextCleanup));
      await kv.remove(STAGE_KEY).catch(() => undefined);
    } catch {
      // Leave STAGE_KEY intact for future cleanup retry.
    }
  }

  async function retryPendingWipeIfNeeded(): Promise<'none' | 'completed' | 'failed'> {
    let hasTombstone = wipePending;
    if (!hasTombstone) {
      const raw = await kv.get(WIPE_PENDING_KEY);
      hasTombstone = raw !== null;
    }
    if (!hasTombstone) return 'none';
    const done = await wipeAllUnlocked();
    return done ? 'completed' : 'failed';
  }

  type ReadRecordsResult =
    | { status: 'ok'; records: Record<string, PostRecordWrapupState> }
    | { status: 'other_scope' }
    | { status: 'corrupt' }
    | { status: 'read_error'; error: unknown };

  async function readRecordsForScopeUnlocked(
    meta: StoredMeta,
    canonical: PostRecordWrapupScope,
  ): Promise<ReadRecordsResult> {
    const metaScope = canonicalizeScope({
      serverUrl: meta.serverUrl,
      orgSlug: meta.orgSlug,
      userId: meta.userId,
    });
    if (!metaScope || !scopesMatch(metaScope, canonical)) {
      return { status: 'other_scope' };
    }
    const parts: string[] = [];
    try {
      for (let i = 0; i < meta.chunks; i += 1) {
        const part = await kv.get(chunkKey(meta.gen, i));
        if (part === null || utf8ByteLength(part) > POST_RECORD_WRAPUP_CHUNK_MAX_BYTES) {
          return { status: 'corrupt' };
        }
        parts.push(part);
      }
    } catch (error) {
      return { status: 'read_error', error };
    }
    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      const records = validateAndSanitizePayload(parsed, canonical);
      return records ? { status: 'ok', records } : { status: 'corrupt' };
    } catch {
      return { status: 'corrupt' };
    }
  }

  async function writeRecordsUnlocked(
    canonical: PostRecordWrapupScope,
    nextRecords: Readonly<Record<string, PostRecordWrapupState>>,
    updatedAtMs: number,
    options?: PostRecordWrapupWriteOptions,
  ): Promise<Record<string, PostRecordWrapupState> | null> {
    if (isWriteFenced(options)) return null;

    const metaRes = await readMetaResult();
    const stageRes = await readStageResult();
    const cleanupRes = await readCleanupResult();
    if (!metaRes.ok || !stageRes.ok || !cleanupRes.ok) {
      return null;
    }
    const previous = metaRes.value;
    const staged = stageRes.value;
    const pendingCleanup = cleanupRes.value;

    if (Object.keys(nextRecords).length === 0) {
      await wipeAllUnlocked();
      return {};
    }

    const budgeted = fitChunksBudget(canonical, nextRecords, updatedAtMs);
    if (!budgeted) return null;
    const { fitted, chunks } = budgeted;

    const maxCleanupGen = pendingCleanup.reduce((acc, entry) => Math.max(acc, entry.gen), 0);
    const nextGen = Math.max(previous?.gen ?? 0, staged?.gen ?? 0, maxCleanupGen) + 1;

    if (staged && staged.gen !== previous?.gen) {
      await removeChunks(staged.gen, staged.chunks);
    }
    if (isWriteFenced(options)) {
      await kv.remove(STAGE_KEY).catch(() => undefined);
      return null;
    }

    const nextMeta: StoredMeta = {
      v: CACHE_VERSION,
      gen: nextGen,
      chunks: chunks.length,
      serverUrl: canonical.serverUrl,
      orgSlug: canonical.orgSlug,
      userId: canonical.userId,
      updatedAtMs,
    };
    const metaJson = JSON.stringify(nextMeta);
    if (utf8ByteLength(metaJson) > POST_RECORD_WRAPUP_CHUNK_MAX_BYTES) {
      return null;
    }

    const nextStage: StoredStage = { v: CACHE_VERSION, gen: nextGen, chunks: chunks.length };
    let writtenChunks = 0;
    try {
      await kv.set(STAGE_KEY, JSON.stringify(nextStage));
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i];
        if (chunk === undefined) {
          await rollbackStagedWriteUnlocked(nextGen, writtenChunks, pendingCleanup);
          return null;
        }
        await kv.set(chunkKey(nextGen, i), chunk);
        writtenChunks = i + 1;
      }

      if (isWriteFenced(options)) {
        await rollbackStagedWriteUnlocked(nextGen, writtenChunks, pendingCleanup);
        return null;
      }

      const toClean: CleanupEntry[] = [...pendingCleanup];
      if (previous && previous.gen !== nextGen && !toClean.some((e) => e.gen === previous.gen)) {
        toClean.push({ gen: previous.gen, chunks: previous.chunks });
      }
      if (toClean.length > 0) {
        await kv.set(CLEANUP_KEY, JSON.stringify(toClean));
      }

      await kv.set(META_KEY, metaJson);
      await kv.remove(STAGE_KEY).catch(() => undefined);
      await flushCleanup(toClean, nextGen);
      return fitted;
    } catch {
      await rollbackStagedWriteUnlocked(nextGen, writtenChunks, pendingCleanup);
      return null;
    }
  }

  return {
    epoch() {
      return clearEpoch;
    },

    loadAll(scope) {
      const canonical = canonicalizeScope(scope);
      if (!canonical) return Promise.resolve({});
      return serialize(async () => {
        let wipeStatus: 'none' | 'completed' | 'failed';
        try {
          wipeStatus = await retryPendingWipeIfNeeded();
        } catch {
          return {};
        }
        if (wipeStatus !== 'none') {
          return {};
        }
        const [metaRes, cleanupRes] = await Promise.all([readMetaResult(), readCleanupResult()]);
        if (!metaRes.ok) return {};
        const meta = metaRes.value;
        if (cleanupRes.ok && cleanupRes.value.length > 0) {
          await flushCleanup(cleanupRes.value, meta?.gen);
        }
        if (!meta) return {};
        const readRes = await readRecordsForScopeUnlocked(meta, canonical);
        return readRes.status === 'ok' ? readRes.records : {};
      });
    },

    loadRecord(scope, recordingId) {
      const canonical = canonicalizeScope(scope);
      const cleanId = sanitizeRecordingId(recordingId);
      if (!canonical || !cleanId) return Promise.resolve(null);
      return serialize(async () => {
        // Propagate transient SecureStore read errors (including WIPE_PENDING_KEY) so callers
        // never mistake a read failure for an absent record and overwrite saved state (#13131).
        const wipeStatus = await retryPendingWipeIfNeeded();
        if (wipeStatus !== 'none') {
          return null;
        }
        const [metaRes, cleanupRes] = await Promise.all([readMetaResult(), readCleanupResult()]);
        if (!metaRes.ok) throw metaRes.error;
        const meta = metaRes.value;
        if (cleanupRes.ok && cleanupRes.value.length > 0) {
          await flushCleanup(cleanupRes.value, meta?.gen);
        }
        if (!meta) return null;
        const readRes = await readRecordsForScopeUnlocked(meta, canonical);
        if (readRes.status === 'read_error') throw readRes.error;
        if (readRes.status !== 'ok') return null;
        return (ownProp(readRes.records, cleanId) as PostRecordWrapupState | undefined) ?? null;
      });
    },

    saveRecord(scope, record, options) {
      const canonical = canonicalizeScope(scope);
      const cleanRecord = sanitizeRecord(record);
      if (!canonical || !cleanRecord || isWriteFenced(options)) {
        return Promise.resolve(null);
      }

      return serialize(async () => {
        if (isWriteFenced(options)) return null;
        let wipeStatus: 'none' | 'completed' | 'failed';
        try {
          wipeStatus = await retryPendingWipeIfNeeded();
        } catch {
          return null;
        }
        if (wipeStatus === 'failed') return null;

        const metaRes = await readMetaResult();
        if (!metaRes.ok) return null;
        const readRes = metaRes.value
          ? await readRecordsForScopeUnlocked(metaRes.value, canonical)
          : ({ status: 'empty' } as const);
        // Fail closed on transient SecureStore chunk read errors so sibling offline wrap-up
        // records in the same scope are never overwritten (#13131).
        if (readRes.status === 'read_error') return null;
        const nextRecords: Record<string, PostRecordWrapupState> =
          readRes.status === 'ok' ? { ...readRes.records } : {};
        nextRecords[cleanRecord.recordingId] = cleanRecord;

        const written = await writeRecordsUnlocked(
          canonical,
          nextRecords,
          cleanRecord.updatedAtMs,
          options,
        );
        if (!written) return null;
        return (ownProp(written, cleanRecord.recordingId) as PostRecordWrapupState | undefined) ?? null;
      });
    },

    removeRecord(scope, recordingId, options) {
      const canonical = canonicalizeScope(scope);
      const cleanId = sanitizeRecordingId(recordingId);
      if (!canonical || !cleanId || isWriteFenced(options)) {
        return Promise.resolve(false);
      }

      return serialize(async () => {
        if (isWriteFenced(options)) return false;
        let wipeStatus: 'none' | 'completed' | 'failed';
        try {
          wipeStatus = await retryPendingWipeIfNeeded();
        } catch {
          return false;
        }
        if (wipeStatus === 'failed') return false;

        const metaRes = await readMetaResult();
        if (!metaRes.ok || !metaRes.value) return false;
        const existingRes = await readRecordsForScopeUnlocked(metaRes.value, canonical);
        if (existingRes.status !== 'ok' || !Object.hasOwn(existingRes.records, cleanId)) {
          return false;
        }

        const nextRecords = { ...existingRes.records };
        delete nextRecords[cleanId];
        const written = await writeRecordsUnlocked(canonical, nextRecords, Date.now(), options);
        return written !== null;
      });
    },

    clearScope(scope) {
      clearEpoch += 1;
      return serialize(async () => {
        const cleanServer = normalizeWrapupScopeServerUrl(scope.serverUrl);
        const cleanOrg = normalizeWrapupScopeOrgSlug(scope.orgSlug);
        const cleanUser =
          typeof scope.userId === 'string' && scope.userId.trim().length > 0
            ? normalizeWrapupScopeUserId(scope.userId)
            : null;
        if (!cleanServer || !cleanOrg) return;
        const metaRes = await readMetaResult();
        if (!metaRes.ok || !metaRes.value) return;
        const meta = metaRes.value;
        const matches =
          meta.serverUrl === cleanServer &&
          meta.orgSlug === cleanOrg &&
          (cleanUser === null || meta.userId === cleanUser);
        if (matches) {
          await wipeAllUnlocked();
        }
      });
    },

    clear() {
      clearEpoch += 1;
      return serialize(async () => {
        await wipeAllUnlocked();
      });
    },
  };
}

/**
 * Binds session lifecycle transitions so sign-out (including from cold locked state) or
 * org/user/server switch immediately wipes persisted wrap-up state, while preserving
 * offline wrap-ups across biometric lock/unlock of the exact same active account.
 */
export function bindPostRecordWrapupSessionWipe(
  sessionSource: Partial<PostRecordWrapupSessionLifecycleSource> | null | undefined,
  cache: Pick<PostRecordWrapupCache, 'clear'>,
  onClear?: () => void,
): () => void {
  if (
    !sessionSource ||
    typeof sessionSource.subscribe !== 'function' ||
    typeof sessionSource.state !== 'function'
  ) {
    return () => {};
  }

  const readSessionState = sessionSource.state;
  const readBoundUserId = (): string | null => {
    const raw = typeof sessionSource.boundUserId === 'function' ? sessionSource.boundUserId() : null;
    const normalized = normalizeWrapupScopeUserId(raw);
    return normalized || null;
  };

  const initial = readSessionState.call(sessionSource);
  let prevServerUrl: string | null =
    initial.status === 'active' ? normalizeWrapupScopeServerUrl(initial.serverUrl) || null : null;
  let prevOrgSlug: string | null =
    initial.status === 'active' ? normalizeWrapupScopeOrgSlug(initial.orgSlug) || null : null;
  let prevUserId: string | null = initial.status === 'active' ? readBoundUserId() : null;
  let lastStatus = initial.status;

  const triggerClear = () => {
    onClear?.();
    void cache.clear().catch(() => undefined);
  };

  return sessionSource.subscribe(() => {
    const nextState = readSessionState.call(sessionSource);
    if (nextState.status === 'signed-out') {
      prevServerUrl = null;
      prevOrgSlug = null;
      prevUserId = null;
      if (lastStatus !== 'signed-out') {
        triggerClear();
      }
      lastStatus = nextState.status;
      return;
    }

    if (nextState.status === 'active') {
      const nextServerUrl = normalizeWrapupScopeServerUrl(nextState.serverUrl) || null;
      const nextOrgSlug = normalizeWrapupScopeOrgSlug(nextState.orgSlug) || null;
      const nextUserId = readBoundUserId();

      const serverChanged =
        prevServerUrl !== null && nextServerUrl !== null && nextServerUrl !== prevServerUrl;
      const orgChanged =
        prevOrgSlug !== null && nextOrgSlug !== null && nextOrgSlug !== prevOrgSlug;
      const userChanged =
        prevUserId !== null && nextUserId !== null && nextUserId !== prevUserId;

      if (serverChanged || orgChanged || userChanged) {
        triggerClear();
        prevServerUrl = nextServerUrl;
        prevOrgSlug = nextOrgSlug;
        prevUserId = nextUserId;
      } else {
        if (nextServerUrl !== null) prevServerUrl = nextServerUrl;
        if (nextOrgSlug !== null) prevOrgSlug = nextOrgSlug;
        if (nextUserId !== null) prevUserId = nextUserId;
      }
    }
    lastStatus = nextState.status;
  });
}

const boundDefaultSessionSources = new WeakSet<object>();

export function ensureDefaultPostRecordWrapupSessionWipeBound(
  sessionSource: Partial<PostRecordWrapupSessionLifecycleSource> | null | undefined,
  cache: Pick<PostRecordWrapupCache, 'clear'> = getDefaultPostRecordWrapupCache(),
): boolean {
  if (
    !sessionSource ||
    typeof sessionSource !== 'object' ||
    typeof sessionSource.subscribe !== 'function' ||
    typeof sessionSource.state !== 'function'
  ) {
    return false;
  }
  if (boundDefaultSessionSources.has(sessionSource)) {
    return false;
  }
  boundDefaultSessionSources.add(sessionSource);
  bindPostRecordWrapupSessionWipe(sessionSource, cache);
  return true;
}

let cachedSecureKvPromise: Promise<KeyValue | null> | null = null;
let defaultWrapupCache: PostRecordWrapupCache | null = null;

function isVitestRuntime(): boolean {
  return '__vitest_worker__' in globalThis;
}

function resolveSecureKeyValueLazy(): Promise<KeyValue | null> {
  if (isVitestRuntime()) {
    return Promise.resolve(null);
  }
  if (cachedSecureKvPromise === null) {
    cachedSecureKvPromise = import('../../platform/secure-store.ts')
      .then((mod) => {
        if (!mod.secureKeyValue) {
          cachedSecureKvPromise = null;
          return null;
        }
        return mod.secureKeyValue;
      })
      .catch(() => {
        cachedSecureKvPromise = null;
        return null;
      });
  }
  return cachedSecureKvPromise;
}

const lazySecureKeyValue: KeyValue = {
  get(key) {
    if (isVitestRuntime()) {
      return Promise.resolve(null);
    }
    return resolveSecureKeyValueLazy().then((kv) => {
      if (!kv) {
        throw new Error('secure-store unavailable');
      }
      return kv.get(key);
    });
  },
  set(key, value) {
    if (isVitestRuntime()) {
      return Promise.resolve();
    }
    return resolveSecureKeyValueLazy().then((kv) => {
      if (!kv) {
        throw new Error('secure-store unavailable');
      }
      return kv.set(key, value);
    });
  },
  remove(key) {
    if (isVitestRuntime()) {
      return Promise.resolve();
    }
    return resolveSecureKeyValueLazy().then((kv) => {
      if (!kv) {
        throw new Error('secure-store unavailable');
      }
      return kv.remove(key);
    });
  },
};

export function getDefaultPostRecordWrapupCache(): PostRecordWrapupCache {
  if (defaultWrapupCache === null) {
    defaultWrapupCache = createPostRecordWrapupCache(lazySecureKeyValue);
  }
  return defaultWrapupCache;
}

if (!isVitestRuntime()) {
  void resolveSecureKeyValueLazy();
}
