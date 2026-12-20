// SPDX-License-Identifier: AGPL-3.0-only
// Persistent, encrypted, (serverUrl, orgId, userId)-scoped offline field photo upload queue
// for mobile Project Task Execution (Wave 35C Slice 1, issue #10804).
// Stores metadata in Keychain-safe UTF-8 chunks (<= 1600 B/chunk) via secureKeyValue with monotonic
// epoch() fencing, cold-start recovery, in-memory-only raw bytes (never persisted to Keychain),
// and complete wipe on org switch and sign-out.

import type { CryptoPort } from '../../auth/pkce.ts';
import type { KeyValue } from '../../auth/vault.ts';
import { isSafeLocalReceiptUri, type CapturedReceiptAsset } from '../../platform/media.ts';
import { createIdempotencyKey, type RandomBytesPort } from '../approvals/format.ts';
import {
  ACCEPTED_RECEIPT_MIME_TYPES,
  MAX_FILENAME_LENGTH,
  MAX_RECEIPT_UPLOAD_BYTES,
  normalizeReceiptMimeType,
  sanitizeReceiptFilename,
  sniffReceiptBytes,
  type AcceptedReceiptMimeType,
} from '../capture/validation.ts';
import type { QueueWriteGuard, TeamworkQueueScope } from './offline-queue.ts';

const META_KEY = 'ludy.teamwork.photoQueue.meta.v1';
const STAGE_KEY = 'ludy.teamwork.photoQueue.stage.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.photoQueue.v1.';

const QUEUE_VERSION = 1;
const MAX_CHUNKS = 32;
export const MAX_TASK_PHOTO_CHUNK_BYTES = 1600;
export const MAX_QUEUED_TASK_PHOTOS = 20;
export const MAX_TASK_PHOTO_UPLOAD_BYTES = MAX_RECEIPT_UPLOAD_BYTES; // 25 MiB = 26_214_400 B
export const MAX_TASK_PHOTO_AUTO_RETRIES = 5;
export const TASK_PHOTO_BASE_BACKOFF_MS = 5_000;
export const TASK_PHOTO_MAX_BACKOFF_MS = 300_000;

export type QueuedTaskPhotoStatus = 'queued' | 'uploading' | 'failed';

export interface QueuedTaskPhotoItem {
  id: string;
  projectId: string;
  taskId: string;
  /** Nullable at enqueue time when cached board task lacked projectTaskId; resolved before upload. */
  projectTaskId: string | null;
  filename: string;
  mimeType: AcceptedReceiptMimeType;
  sizeBytes: number;
  /** Validated safe local device URI, or null when bytes are supplied in memory only. */
  uri: string | null;
  /** Lowercase 64-hex SHA-256 of bytes for duplicate reconciliation across flaky retries. */
  sha256: string | null;
  /** True when a prior upload attempt ended ambiguously (network drop / 5xx / crash) and must reconcile before re-POSTing. */
  ambiguousUpload: boolean;
  status: QueuedTaskPhotoStatus;
  attempts: number;
  nextRetryAt: number | null;
  retryable: boolean;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export type TaskPhotoValidationErrorReason =
  | 'empty'
  | 'too_large'
  | 'unsupported_type'
  | 'invalid_source';

export interface ValidatedTaskPhotoAsset {
  uri: string | null;
  bytes: Uint8Array | null;
  filename: string;
  mimeType: AcceptedReceiptMimeType;
  sizeBytes: number;
}

export type TaskPhotoValidationResult =
  | { ok: true; value: ValidatedTaskPhotoAsset }
  | { ok: false; reason: TaskPhotoValidationErrorReason };

export interface EnqueueTaskPhotoInput {
  projectId: string;
  taskId: string;
  projectTaskId?: string | null;
  filename: string;
  mimeType: AcceptedReceiptMimeType;
  sizeBytes: number;
  uri: string | null;
  sha256?: string | null;
}

export type EnqueueTaskPhotoResult =
  | { ok: true; item: QueuedTaskPhotoItem; items: QueuedTaskPhotoItem[]; deduplicated: boolean }
  | {
      ok: false;
      reason: 'invalid_scope' | 'invalid_input' | 'queue_full' | 'too_large' | 'stale_epoch' | 'storage_error';
    };

export interface TeamworkPhotoQueue {
  epoch(): number;
  load(scope: TeamworkQueueScope): Promise<QueuedTaskPhotoItem[]>;
  enqueue(
    scope: TeamworkQueueScope,
    input: EnqueueTaskPhotoInput,
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: QueueWriteGuard,
  ): Promise<EnqueueTaskPhotoResult>;
  update<R = void>(
    scope: TeamworkQueueScope,
    updater: (current: QueuedTaskPhotoItem[]) => {
      items: QueuedTaskPhotoItem[];
      write: boolean;
      result: R;
    },
    guard?: QueueWriteGuard,
  ): Promise<{ saved: boolean; items: QueuedTaskPhotoItem[]; result: R }>;
  remove(
    scope: TeamworkQueueScope,
    itemId: string,
    guard?: QueueWriteGuard,
  ): Promise<QueuedTaskPhotoItem[]>;
  putMemoryBytes(scope: { serverUrl: string; orgId: string; userId: string }, itemId: string, bytes: Uint8Array): void;
  getMemoryBytes(scope: { serverUrl: string; orgId: string; userId: string }, itemId: string): Uint8Array | null;
  deleteMemoryBytes(scope: { serverUrl: string; orgId: string; userId: string }, itemId: string): void;
  clearScope(scope: { serverUrl: string; orgId: string; userId: string }): Promise<void>;
  clear(): Promise<void>;
}

const ACCEPTED_MIME_SET = new Set<string>(ACCEPTED_RECEIPT_MIME_TYPES);
const SHA256_RE = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function truncateText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}...`;
}

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (!text) return [''];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxBytes);
    while (end > start && encoder.encode(text.slice(start, end)).length > maxBytes) {
      end = start + Math.max(1, Math.floor((end - start) * 0.75));
    }
    if (end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= start) end = start + 1;
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function hexFromBytes(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

export async function computeBytesSha256Hex(
  crypto: Pick<CryptoPort, 'sha256'>,
  bytes: Uint8Array,
): Promise<string> {
  const digest = await crypto.sha256(bytes);
  return hexFromBytes(digest);
}

export function computeTaskPhotoBackoffMs(
  attempt: number,
  retryAfterSeconds?: number | null,
): number {
  if (
    typeof retryAfterSeconds === 'number' &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
  ) {
    const serverMs = Math.ceil(retryAfterSeconds * 1000);
    return Math.min(TASK_PHOTO_MAX_BACKOFF_MS, Math.max(1_000, serverMs));
  }
  const safeAttempt = Math.max(1, Math.min(10, Math.trunc(attempt)));
  const expMs = TASK_PHOTO_BASE_BACKOFF_MS * Math.pow(2, safeAttempt - 1);
  return Math.min(TASK_PHOTO_MAX_BACKOFF_MS, expMs);
}

/**
 * Validates a captured field photo / PDF asset client-side before queuing:
 * rejects unsafe local URIs, empty or > 25 MiB files, and unsupported MIME types / magic bytes.
 */
export function validateTaskPhotoAsset(asset: CapturedReceiptAsset): TaskPhotoValidationResult {
  const bytes = asset.bytes ?? null;
  const uri = asset.uri ? asset.uri.trim() : null;

  if (!bytes && !isSafeLocalReceiptUri(uri)) {
    return { ok: false, reason: 'invalid_source' };
  }
  if (uri !== null && !isSafeLocalReceiptUri(uri)) {
    return { ok: false, reason: 'invalid_source' };
  }

  const effectiveSize = bytes ? bytes.byteLength : asset.sizeBytes;
  if (!Number.isFinite(effectiveSize) || effectiveSize <= 0) {
    return { ok: false, reason: 'empty' };
  }
  if (effectiveSize > MAX_TASK_PHOTO_UPLOAD_BYTES) {
    return { ok: false, reason: 'too_large' };
  }

  const declaredMime = normalizeReceiptMimeType(asset.mimeType);
  let resolvedMime: AcceptedReceiptMimeType | null = declaredMime;
  if (bytes) {
    const sniffed = sniffReceiptBytes(bytes);
    if (!sniffed) {
      return { ok: false, reason: 'unsupported_type' };
    }
    resolvedMime = sniffed;
  } else if (!resolvedMime) {
    return { ok: false, reason: 'unsupported_type' };
  }

  return {
    ok: true,
    value: {
      uri,
      bytes,
      filename: sanitizeReceiptFilename(asset.filename, resolvedMime),
      mimeType: resolvedMime,
      sizeBytes: Math.trunc(effectiveSize),
    },
  };
}

interface PhotoQueueMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  chunks: number;
  updatedAt: number;
}

interface PhotoQueueStage {
  v: number;
  gen: number;
  chunks: number;
}

function isPhotoQueueMeta(raw: unknown): raw is PhotoQueueMeta {
  if (!raw || typeof raw !== 'object') return false;
  const m = raw as Record<string, unknown>;
  return (
    m.v === QUEUE_VERSION &&
    typeof m.gen === 'number' &&
    Number.isInteger(m.gen) &&
    m.gen >= 1 &&
    isNonEmptyString(m.serverUrl) &&
    isNonEmptyString(m.orgId) &&
    isNonEmptyString(m.orgSlug) &&
    isNonEmptyString(m.userId) &&
    typeof m.chunks === 'number' &&
    Number.isInteger(m.chunks) &&
    m.chunks >= 1 &&
    m.chunks <= MAX_CHUNKS &&
    typeof m.updatedAt === 'number' &&
    Number.isFinite(m.updatedAt)
  );
}

function isPhotoQueueStage(raw: unknown): raw is PhotoQueueStage {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Record<string, unknown>;
  return (
    s.v === QUEUE_VERSION &&
    typeof s.gen === 'number' &&
    Number.isInteger(s.gen) &&
    s.gen >= 1 &&
    typeof s.chunks === 'number' &&
    Number.isInteger(s.chunks) &&
    s.chunks >= 1 &&
    s.chunks <= MAX_CHUNKS
  );
}

function isValidStatus(value: unknown): value is QueuedTaskPhotoStatus {
  return value === 'queued' || value === 'uploading' || value === 'failed';
}

function parseQueuedPhotoItem(raw: unknown): QueuedTaskPhotoItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item.id) ||
    !isNonEmptyString(item.projectId) ||
    !isNonEmptyString(item.taskId) ||
    !isNonEmptyString(item.filename) ||
    typeof item.mimeType !== 'string' ||
    !ACCEPTED_MIME_SET.has(item.mimeType) ||
    typeof item.sizeBytes !== 'number' ||
    !Number.isFinite(item.sizeBytes) ||
    item.sizeBytes <= 0 ||
    item.sizeBytes > MAX_TASK_PHOTO_UPLOAD_BYTES ||
    !isValidStatus(item.status) ||
    typeof item.attempts !== 'number' ||
    !Number.isInteger(item.attempts) ||
    item.attempts < 0 ||
    typeof item.createdAt !== 'number' ||
    !Number.isFinite(item.createdAt) ||
    typeof item.updatedAt !== 'number' ||
    !Number.isFinite(item.updatedAt)
  ) {
    return null;
  }

  const rawUri = item.uri === null || item.uri === undefined ? null : String(item.uri);
  const uri = rawUri !== null && isSafeLocalReceiptUri(rawUri) ? rawUri.trim() : null;
  const sha256 =
    typeof item.sha256 === 'string' && SHA256_RE.test(item.sha256.toLowerCase())
      ? item.sha256.toLowerCase()
      : null;

  return {
    id: item.id.trim().slice(0, 128),
    projectId: item.projectId.trim().slice(0, 128),
    taskId: item.taskId.trim().slice(0, 128),
    projectTaskId: isNonEmptyString(item.projectTaskId) ? item.projectTaskId.trim().slice(0, 128) : null,
    filename: item.filename.trim().slice(0, MAX_FILENAME_LENGTH + 10),
    mimeType: item.mimeType as AcceptedReceiptMimeType,
    sizeBytes: Math.trunc(item.sizeBytes),
    uri,
    sha256,
    ambiguousUpload: item.ambiguousUpload === true,
    status: item.status,
    attempts: item.attempts,
    nextRetryAt:
      typeof item.nextRetryAt === 'number' && Number.isFinite(item.nextRetryAt)
        ? item.nextRetryAt
        : null,
    retryable: item.retryable !== false,
    lastErrorCode: truncateText(item.lastErrorCode as string | null | undefined, 64),
    lastErrorMessage: truncateText(item.lastErrorMessage as string | null | undefined, 240),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function sanitizeItems(items: readonly QueuedTaskPhotoItem[]): QueuedTaskPhotoItem[] {
  const seen = new Set<string>();
  const out: QueuedTaskPhotoItem[] = [];
  for (const raw of items) {
    if (out.length >= MAX_QUEUED_TASK_PHOTOS) break;
    const parsed = parseQueuedPhotoItem(raw);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

function chunkKey(gen: number, index: number): string {
  return `${GEN_CHUNK_PREFIX}${gen}.${index}`;
}

function scopeTupleKey(scope: { serverUrl: string; orgId: string; userId: string }): string {
  return `${scope.serverUrl.trim()}|${scope.orgId.trim()}|${scope.userId.trim()}`;
}

function memoryKey(scope: { serverUrl: string; orgId: string; userId: string }, itemId: string): string {
  return `${scopeTupleKey(scope)}|${itemId}`;
}

function hasValidScope(scope: { serverUrl: string; orgId: string; userId: string }): boolean {
  return isNonEmptyString(scope.serverUrl) && isNonEmptyString(scope.orgId) && isNonEmptyString(scope.userId);
}

export function createTeamworkPhotoQueue(store: KeyValue): TeamworkPhotoQueue {
  let opChain: Promise<void> = Promise.resolve();
  let clearEpoch = 0;
  let highestGen = 0;
  const memoryBytes = new Map<string, Uint8Array>();
  const recoveredScopes = new Set<string>();

  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = opChain.then(fn, fn);
    opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function isWriteStale(guard?: QueueWriteGuard): boolean {
    if (guard?.expectedEpoch !== undefined && guard.expectedEpoch !== clearEpoch) return true;
    if (guard?.isScopeStillActive && !guard.isScopeStillActive()) return true;
    return false;
  }

  function clearMemoryForScope(scope: { serverUrl: string; orgId: string; userId: string }): void {
    const prefix = `${scopeTupleKey(scope)}|`;
    for (const key of Array.from(memoryBytes.keys())) {
      if (key.startsWith(prefix)) memoryBytes.delete(key);
    }
  }

  async function readMeta(): Promise<PhotoQueueMeta | null> {
    const raw = await store.get(META_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isPhotoQueueMeta(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readStage(): Promise<PhotoQueueStage | null> {
    const raw = await store.get(STAGE_KEY);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isPhotoQueueStage(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async function removeChunks(gen: number, count: number): Promise<void> {
    const bounded = Math.min(Math.max(0, count), MAX_CHUNKS);
    const removals: Promise<void>[] = [];
    for (let i = 0; i < bounded; i += 1) {
      removals.push(store.remove(chunkKey(gen, i)));
    }
    await Promise.allSettled(removals);
  }

  async function clearUnlocked(): Promise<void> {
    const meta = await readMeta();
    const stage = await readStage();
    const gens = new Map<number, number>();
    if (meta) gens.set(meta.gen, Math.max(gens.get(meta.gen) ?? 0, meta.chunks));
    if (stage) gens.set(stage.gen, Math.max(gens.get(stage.gen) ?? 0, stage.chunks));
    await Promise.allSettled([
      store.remove(META_KEY),
      store.remove(STAGE_KEY),
      ...[...gens.entries()].map(([gen, count]) => removeChunks(gen, count)),
    ]);
  }

  async function saveUnlocked(
    scope: TeamworkQueueScope,
    items: readonly QueuedTaskPhotoItem[],
    guard?: QueueWriteGuard,
  ): Promise<{ saved: boolean; tooLarge?: boolean; items: QueuedTaskPhotoItem[] }> {
    if (!hasValidScope(scope) || !isNonEmptyString(scope.orgSlug) || isWriteStale(guard)) {
      return { saved: false, items: [] };
    }
    const clean = sanitizeItems(items);
    const body = {
      v: QUEUE_VERSION,
      serverUrl: scope.serverUrl.trim(),
      orgId: scope.orgId.trim(),
      orgSlug: scope.orgSlug.trim(),
      userId: scope.userId.trim(),
      items: clean,
    };
    const chunks = splitUtf8Chunks(JSON.stringify(body), MAX_TASK_PHOTO_CHUNK_BYTES);
    if (chunks.length > MAX_CHUNKS) {
      return { saved: false, tooLarge: true, items: clean };
    }

    const previous = await readMeta();
    const staged = await readStage();
    const nextGen = (Math.max(highestGen, previous?.gen ?? 0, staged?.gen ?? 0) % 1_000_000) + 1;
    highestGen = nextGen;

    if (staged && staged.gen !== previous?.gen) {
      await removeChunks(staged.gen, staged.chunks);
    }

    if (isWriteStale(guard)) {
      return { saved: false, items: [] };
    }

    const nextStage: PhotoQueueStage = { v: QUEUE_VERSION, gen: nextGen, chunks: chunks.length };
    await store.set(STAGE_KEY, JSON.stringify(nextStage));

    for (let i = 0; i < chunks.length; i += 1) {
      await store.set(chunkKey(nextGen, i), chunks[i] ?? '');
    }

    if (isWriteStale(guard)) {
      await removeChunks(nextGen, chunks.length);
      await store.remove(STAGE_KEY);
      return { saved: false, items: [] };
    }

    const meta: PhotoQueueMeta = {
      v: QUEUE_VERSION,
      gen: nextGen,
      serverUrl: body.serverUrl,
      orgId: body.orgId,
      orgSlug: body.orgSlug,
      userId: body.userId,
      chunks: chunks.length,
      updatedAt: Date.now(),
    };
    await store.set(META_KEY, JSON.stringify(meta));
    await store.remove(STAGE_KEY);

    if (previous && previous.gen !== nextGen) {
      await removeChunks(previous.gen, previous.chunks);
    }
    recoveredScopes.add(scopeTupleKey(scope));
    return { saved: true, items: clean };
  }

  async function loadUnlocked(scope: TeamworkQueueScope): Promise<QueuedTaskPhotoItem[]> {
    if (!hasValidScope(scope)) return [];
    const serverUrl = scope.serverUrl.trim();
    const orgId = scope.orgId.trim();
    const userId = scope.userId.trim();
    const tuple = scopeTupleKey(scope);
    const isColdLoad = !recoveredScopes.has(tuple);

    const meta = await readMeta();
    if (!meta) {
      recoveredScopes.add(tuple);
      return [];
    }
    if (meta.serverUrl !== serverUrl || meta.orgId !== orgId || meta.userId !== userId) {
      recoveredScopes.add(tuple);
      return [];
    }
    highestGen = Math.max(highestGen, meta.gen);

    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await store.get(chunkKey(meta.gen, i));
      if (part === null) {
        recoveredScopes.add(tuple);
        return [];
      }
      parts.push(part);
    }

    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      if (!parsed || typeof parsed !== 'object') {
        recoveredScopes.add(tuple);
        return [];
      }
      const obj = parsed as Record<string, unknown>;
      if (
        obj.v !== QUEUE_VERSION ||
        obj.serverUrl !== serverUrl ||
        obj.orgId !== orgId ||
        obj.userId !== userId ||
        !Array.isArray(obj.items)
      ) {
        recoveredScopes.add(tuple);
        return [];
      }
      const items = sanitizeItems(obj.items as QueuedTaskPhotoItem[]);
      if (isColdLoad && items.some((i) => i.status === 'uploading')) {
        // Cold-start recovery: any upload interrupted by app crash/termination is ambiguous on the server,
        // so return it to 'queued' with ambiguousUpload=true so SHA-256 reconciliation runs before re-POSTing.
        const recovered = items.map((item) =>
          item.status === 'uploading'
            ? {
                ...item,
                status: 'queued' as const,
                ambiguousUpload: true,
                nextRetryAt: null,
              }
            : item,
        );
        const persisted = await saveUnlocked(scope, recovered);
        recoveredScopes.add(tuple);
        return persisted.saved ? persisted.items : recovered;
      }
      recoveredScopes.add(tuple);
      return items;
    } catch {
      recoveredScopes.add(tuple);
      return [];
    }
  }

  return {
    epoch() {
      return clearEpoch;
    },

    load(scope) {
      return serialize(() => loadUnlocked(scope));
    },

    enqueue(scope, input, deps, guard) {
      if (!hasValidScope(scope) || !isNonEmptyString(scope.orgSlug)) {
        return Promise.resolve({ ok: false, reason: 'invalid_scope' });
      }
      if (
        !isNonEmptyString(input.projectId) ||
        !isNonEmptyString(input.taskId) ||
        !isNonEmptyString(input.filename) ||
        !ACCEPTED_MIME_SET.has(input.mimeType) ||
        !Number.isFinite(input.sizeBytes) ||
        input.sizeBytes <= 0 ||
        input.sizeBytes > MAX_TASK_PHOTO_UPLOAD_BYTES
      ) {
        return Promise.resolve({ ok: false, reason: 'invalid_input' });
      }
      if (input.uri !== null && !isSafeLocalReceiptUri(input.uri)) {
        return Promise.resolve({ ok: false, reason: 'invalid_input' });
      }
      if (isWriteStale(guard)) {
        return Promise.resolve({ ok: false, reason: 'stale_epoch' });
      }

      return serialize<EnqueueTaskPhotoResult>(async () => {
        if (isWriteStale(guard)) {
          return { ok: false, reason: 'stale_epoch' };
        }
        try {
          const current = await loadUnlocked(scope);
          const cleanProjectId = input.projectId.trim().slice(0, 128);
          const cleanTaskId = input.taskId.trim().slice(0, 128);
          const cleanSha =
            typeof input.sha256 === 'string' && SHA256_RE.test(input.sha256.toLowerCase())
              ? input.sha256.toLowerCase()
              : null;

          // Client-side queue deduplication for identical file already queued on the same task.
          if (cleanSha) {
            const existing = current.find(
              (item) =>
                item.projectId === cleanProjectId &&
                item.taskId === cleanTaskId &&
                item.sha256 === cleanSha &&
                item.sizeBytes === Math.trunc(input.sizeBytes),
            );
            if (existing) {
              return { ok: true, item: existing, items: current, deduplicated: true };
            }
          }

          if (current.length >= MAX_QUEUED_TASK_PHOTOS) {
            return { ok: false, reason: 'queue_full' };
          }

          const nowMs = (deps.now ?? (() => Date.now()))();
          const nextItem: QueuedTaskPhotoItem = {
            id: createIdempotencyKey(deps.crypto),
            projectId: cleanProjectId,
            taskId: cleanTaskId,
            projectTaskId: isNonEmptyString(input.projectTaskId)
              ? input.projectTaskId.trim().slice(0, 128)
              : null,
            filename: sanitizeReceiptFilename(input.filename, input.mimeType),
            mimeType: input.mimeType,
            sizeBytes: Math.trunc(input.sizeBytes),
            uri: input.uri ? input.uri.trim() : null,
            sha256: cleanSha,
            ambiguousUpload: false,
            status: 'queued',
            attempts: 0,
            nextRetryAt: null,
            retryable: true,
            lastErrorCode: null,
            lastErrorMessage: null,
            createdAt: nowMs,
            updatedAt: nowMs,
          };

          const saved = await saveUnlocked(scope, [...current, nextItem], guard);
          if (!saved.saved) {
            if (saved.tooLarge) return { ok: false, reason: 'too_large' };
            return { ok: false, reason: 'stale_epoch' };
          }
          return { ok: true, item: nextItem, items: saved.items, deduplicated: false };
        } catch {
          return { ok: false, reason: 'storage_error' };
        }
      });
    },

    update(scope, updater, guard) {
      if (!hasValidScope(scope) || !isNonEmptyString(scope.orgSlug) || isWriteStale(guard)) {
        const empty = updater([]);
        return Promise.resolve({ saved: false, items: [], result: empty.result });
      }
      return serialize(async () => {
        if (isWriteStale(guard)) {
          const empty = updater([]);
          return { saved: false, items: [], result: empty.result };
        }
        const current = await loadUnlocked(scope);
        const { items, write, result } = updater(current);
        if (!write) {
          return { saved: true, items: current, result };
        }
        const saved = await saveUnlocked(scope, items, guard);
        return {
          saved: saved.saved,
          items: saved.saved ? saved.items : current,
          result,
        };
      });
    },

    remove(scope, itemId, guard) {
      if (!hasValidScope(scope) || !isNonEmptyString(itemId)) {
        return Promise.resolve([]);
      }
      const trimmedId = itemId.trim();
      memoryBytes.delete(memoryKey(scope, trimmedId));
      return serialize(async () => {
        if (isWriteStale(guard)) return [];
        const current = await loadUnlocked(scope);
        const remaining = current.filter((item) => item.id !== trimmedId);
        if (remaining.length === current.length) return current;
        const saved = await saveUnlocked(scope, remaining, guard);
        return saved.saved ? saved.items : current;
      });
    },

    putMemoryBytes(scope, itemId, bytes) {
      if (!hasValidScope(scope) || !isNonEmptyString(itemId) || bytes.byteLength === 0) return;
      memoryBytes.set(memoryKey(scope, itemId.trim()), bytes);
    },

    getMemoryBytes(scope, itemId) {
      if (!hasValidScope(scope) || !isNonEmptyString(itemId)) return null;
      return memoryBytes.get(memoryKey(scope, itemId.trim())) ?? null;
    },

    deleteMemoryBytes(scope, itemId) {
      if (!hasValidScope(scope) || !isNonEmptyString(itemId)) return;
      memoryBytes.delete(memoryKey(scope, itemId.trim()));
    },

    clearScope(scope) {
      if (!hasValidScope(scope)) return Promise.resolve();
      clearMemoryForScope(scope);
      recoveredScopes.delete(scopeTupleKey(scope));
      return serialize(async () => {
        const meta = await readMeta();
        if (
          meta &&
          meta.serverUrl === scope.serverUrl.trim() &&
          meta.orgId === scope.orgId.trim() &&
          meta.userId === scope.userId.trim()
        ) {
          clearEpoch += 1;
          await clearUnlocked();
        }
      });
    },

    clear() {
      clearEpoch += 1;
      memoryBytes.clear();
      recoveredScopes.clear();
      return serialize(() => clearUnlocked());
    },
  };
}
