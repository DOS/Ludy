// SPDX-License-Identifier: AGPL-3.0-only
// Persistent, tenant-scoped, atomic upload queue for mobile receipt & invoice capture (issues #4887, #5636).
// Keyed strictly by (serverUrl, orgId, userId), written atomically in Keychain-safe UTF-8 chunks with epoch/generation
// isolation, and wiped completely on sign-out. Raw image bytes stay in memory only (never written to Keychain).

import type { CryptoPort } from '../../auth/pkce.ts';
import type { KeyValue } from '../../auth/vault.ts';
import { createIdempotencyKey, isPositiveMoney } from '../approvals/format.ts';
import { isSafeLocalReceiptUri } from '../../platform/media.ts';
import {
  ACCEPTED_RECEIPT_MIME_TYPES,
  MAX_CAPTURE_NOTE_LENGTH,
  MAX_FILENAME_LENGTH,
  MAX_RECEIPT_UPLOAD_BYTES,
  type AcceptedReceiptMimeType,
} from './validation.ts';

const MANIFEST_KEY = 'ludy.capture.queue.manifest.v1';
const VERIFIED_ORGS_KEY = 'ludy.capture.queue.orgs.v1';
const CLEANUP_KEY = 'ludy.capture.queue.cleanup.v1';
const SLOT_META_PREFIX = 'ludy.capture.queue.slot.meta.v1.';
const SLOT_STAGE_PREFIX = 'ludy.capture.queue.slot.stage.v1.';
const SLOT_CHUNK_PREFIX = 'ludy.capture.queue.slot.v1.';

const QUEUE_VERSION = 1;
const MAX_CHUNKS_PER_SLOT = 32;
const MAX_CHUNK_BYTES = 1600;
export const MAX_QUEUED_ITEMS = 25;
export const MAX_SCOPES = 8;

export const MAX_AUTO_RETRY_ATTEMPTS = 5;
export const BASE_RETRY_BACKOFF_MS = 5_000;
export const MAX_RETRY_BACKOFF_MS = 300_000;

export interface CaptureScope {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
}

export type CaptureItemStatus = 'queued' | 'uploading' | 'uploaded' | 'failed';

export type CaptureExtractionStatus =
  | 'processing'
  | 'waiting'
  | 'proposed'
  | 'failed'
  | 'duplicate'
  | 'expanded'
  | 'staged'
  | 'imported'
  | 'dismissed';

export interface QueuedReceiptItem {
  id: string;
  /** Stable client idempotency key preserved across every retry and app restart. */
  idempotencyKey: string;
  /** Optional 64-char hex SHA-256 of receipt bytes when hashed at capture/upload time. */
  contentSha256: string | null;
  filename: string;
  mimeType: AcceptedReceiptMimeType;
  sizeBytes: number;
  /** Safe local device URI (file://, content://, ph://, assets-library://) or null if bytes are in memory only. */
  uri: string | null;
  /** Optional short user reference note (kept locally for queue clarity). */
  note: string | null;
  /** Optional decimal-string amount hint (never JS float; kept locally for user reference). */
  amountHint: string | null;
  /** Optional legal entity UUID when explicitly scoped. */
  legalEntityId: string | null;
  status: CaptureItemStatus;
  attempts: number;
  nextRetryAt: number | null;
  retryable: boolean;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  serverFileId: string | null;
  serverDuplicate: boolean;
  extractionStatus: CaptureExtractionStatus | null;
  proposalId: string | null;
  proposalStatus: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface QueueWriteOptions {
  expectedEpoch?: number;
  isSessionStillActive?: () => boolean;
}

export interface QueueUpdateResult<R = void> {
  saved: boolean;
  items: QueuedReceiptItem[];
  result: R;
}

export interface CaptureQueueStore {
  epoch(): number;
  /** Records a verified (serverUrl, orgSlug, userId) -> orgId mapping for offline read-only scope resolution. */
  rememberVerifiedOrgId(scope: CaptureScope, options?: QueueWriteOptions): Promise<void>;
  /** Resolves a previously verified orgId for (serverUrl, orgSlug, userId) when offline before me.get() runs. */
  resolveVerifiedOrgId(serverUrl: string, orgSlug: string, userId: string | null): Promise<string | null>;
  /** Loads queued items strictly matching (serverUrl, orgId, userId). Recovers interrupted 'uploading' items on cold start only. */
  load(scope: CaptureScope): Promise<QueuedReceiptItem[]>;
  /** Atomically persists the full item list for (serverUrl, orgId, userId). */
  save(scope: CaptureScope, items: readonly QueuedReceiptItem[], options?: QueueWriteOptions): Promise<boolean>;
  /** Atomically runs load -> transform -> save inside the store lock to prevent concurrent lost updates. */
  update<R = void>(
    scope: CaptureScope,
    updater: (current: QueuedReceiptItem[]) => { items: QueuedReceiptItem[]; write: boolean; result: R },
    options?: QueueWriteOptions,
  ): Promise<QueueUpdateResult<R>>;
  /** Stores raw receipt bytes in memory only (never in Keychain) for the active process lifetime. */
  putMemoryBytes(scope: CaptureScope, itemId: string, bytes: Uint8Array): void;
  /** Reads raw receipt bytes from memory for the exact (serverUrl, orgId, userId) scope. */
  getMemoryBytes(scope: CaptureScope, itemId: string): Uint8Array | null;
  /** Releases in-memory receipt bytes for one item. */
  deleteMemoryBytes(scope: CaptureScope, itemId: string): void;
  /** Wipes one specific tenant scope (e.g. when org access is revoked). */
  clearScope(scope: { serverUrl: string; orgId: string; userId: string; orgSlug?: string }): Promise<void>;
  /** Wipes ALL scopes, chunks, manifest, verified org mappings, and in-memory byte buffers cleanly on sign-out. */
  clear(): Promise<void>;
}

const encoder = new TextEncoder();
const ACCEPTED_MIME_SET = new Set<string>(ACCEPTED_RECEIPT_MIME_TYPES);
const SHA256_RE = /^[0-9a-f]{64}$/;
const UUID_SHAPE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function utf8ByteLength(text: string): number {
  return encoder.encode(text).length;
}

function hexFromBytes(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += (bytes[i] ?? 0).toString(16).padStart(2, '0');
  }
  return out;
}

function uuidFromDigest(digest: Uint8Array): string {
  const bytes = Uint8Array.from(digest.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = hexFromBytes(bytes);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Computes a stable client idempotency key for a receipt capture.
 * When bytes are present, derives the key deterministically from (orgId, sha256(bytes)) so re-capturing or retrying
 * identical bytes in the same org yields the exact same idempotency key. Otherwise creates a stable UUID v4.
 */
export async function deriveCaptureIdempotencyKey(
  crypto: CryptoPort,
  orgId: string,
  bytes?: Uint8Array | null,
): Promise<{ idempotencyKey: string; contentSha256: string | null }> {
  if (bytes && bytes.byteLength > 0) {
    const contentDigest = await crypto.sha256(bytes);
    const contentSha256 = hexFromBytes(contentDigest);
    const scopedDigest = await crypto.sha256(encoder.encode(`ludy:receipt:v1:${orgId}:${contentSha256}`));
    return {
      idempotencyKey: uuidFromDigest(scopedDigest),
      contentSha256,
    };
  }
  return {
    idempotencyKey: createIdempotencyKey(crypto),
    contentSha256: null,
  };
}

/**
 * Computes bounded exponential retry backoff in milliseconds (5s, 10s, 20s, 40s, 80s, capped at 5 min).
 * Honors server `Retry-After` seconds when provided, clamped to [1s, MAX_RETRY_BACKOFF_MS].
 */
export function computeRetryBackoffMs(attempt: number, retryAfterSeconds?: number | null): number {
  if (typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0) {
    const serverMs = Math.ceil(retryAfterSeconds * 1000);
    return Math.min(MAX_RETRY_BACKOFF_MS, Math.max(1_000, serverMs));
  }
  const safeAttempt = Math.max(1, Math.min(10, Math.trunc(attempt)));
  const expMs = BASE_RETRY_BACKOFF_MS * Math.pow(2, safeAttempt - 1);
  return Math.min(MAX_RETRY_BACKOFF_MS, expMs);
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

function truncateText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max - 1)}...`;
}

function scopeTupleKey(serverUrl: string, orgId: string, userId: string): string {
  return `${serverUrl}|${orgId}|${userId}`;
}

function memoryKey(scope: { serverUrl: string; orgId: string; userId: string }, itemId: string): string {
  return `${scopeTupleKey(scope.serverUrl, scope.orgId, scope.userId)}|${itemId}`;
}

function slotMetaKey(slotId: number): string {
  return `${SLOT_META_PREFIX}${slotId}`;
}

function slotStageKey(slotId: number): string {
  return `${SLOT_STAGE_PREFIX}${slotId}`;
}

function slotChunkKey(slotId: number, gen: number, index: number): string {
  return `${SLOT_CHUNK_PREFIX}${slotId}.${gen}.${index}`;
}

interface ManifestSlotEntry {
  slotId: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  updatedAt: number;
}

interface VerifiedOrgMapping {
  serverUrl: string;
  orgSlug: string;
  userId: string;
  orgId: string;
}

interface QueueManifest {
  v: number;
  nextSlotId: number;
  slots: ManifestSlotEntry[];
}

interface VerifiedOrgsStore {
  v: number;
  items: VerifiedOrgMapping[];
}

interface SlotMeta {
  v: number;
  slotId: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  chunks: number;
  updatedAt: number;
}

interface SlotStage {
  v: number;
  slotId: number;
  gen: number;
  chunks: number;
}

interface CleanupEntry {
  slotId: number;
  gen: number;
  chunks: number;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function isManifest(raw: unknown): raw is QueueManifest {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== QUEUE_VERSION || !isPositiveInt(obj.nextSlotId) || !Array.isArray(obj.slots)) {
    return false;
  }
  return obj.slots.every((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const s = entry as Record<string, unknown>;
    return (
      isPositiveInt(s.slotId) &&
      typeof s.serverUrl === 'string' &&
      s.serverUrl.length > 0 &&
      typeof s.orgId === 'string' &&
      s.orgId.length > 0 &&
      typeof s.orgSlug === 'string' &&
      typeof s.userId === 'string' &&
      s.userId.length > 0 &&
      typeof s.updatedAt === 'number' &&
      Number.isFinite(s.updatedAt)
    );
  });
}

function isVerifiedOrgsStore(raw: unknown): raw is VerifiedOrgsStore {
  if (!raw || typeof raw !== 'object') return false;
  const obj = raw as Record<string, unknown>;
  if (obj.v !== QUEUE_VERSION || !Array.isArray(obj.items)) return false;
  return obj.items.every((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const o = entry as Record<string, unknown>;
    return (
      typeof o.serverUrl === 'string' &&
      o.serverUrl.length > 0 &&
      typeof o.orgSlug === 'string' &&
      o.orgSlug.length > 0 &&
      typeof o.userId === 'string' &&
      o.userId.length > 0 &&
      typeof o.orgId === 'string' &&
      o.orgId.length > 0
    );
  });
}

function isSlotMeta(raw: unknown): raw is SlotMeta {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Record<string, unknown>;
  return (
    s.v === QUEUE_VERSION &&
    isPositiveInt(s.slotId) &&
    isPositiveInt(s.gen) &&
    typeof s.serverUrl === 'string' &&
    s.serverUrl.length > 0 &&
    typeof s.orgId === 'string' &&
    s.orgId.length > 0 &&
    typeof s.orgSlug === 'string' &&
    typeof s.userId === 'string' &&
    s.userId.length > 0 &&
    isPositiveInt(s.chunks) &&
    s.chunks <= MAX_CHUNKS_PER_SLOT &&
    typeof s.updatedAt === 'number' &&
    Number.isFinite(s.updatedAt)
  );
}

function isSlotStage(raw: unknown): raw is SlotStage {
  if (!raw || typeof raw !== 'object') return false;
  const s = raw as Record<string, unknown>;
  return (
    s.v === QUEUE_VERSION &&
    isPositiveInt(s.slotId) &&
    isPositiveInt(s.gen) &&
    isPositiveInt(s.chunks) &&
    s.chunks <= MAX_CHUNKS_PER_SLOT
  );
}

function isCleanupList(raw: unknown): raw is CleanupEntry[] {
  if (!Array.isArray(raw)) return false;
  return raw.every((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const e = entry as Record<string, unknown>;
    return isPositiveInt(e.slotId) && isPositiveInt(e.gen) && isPositiveInt(e.chunks) && e.chunks <= MAX_CHUNKS_PER_SLOT;
  });
}

function isValidStatus(value: unknown): value is CaptureItemStatus {
  return value === 'queued' || value === 'uploading' || value === 'uploaded' || value === 'failed';
}

function isValidExtractionStatus(value: unknown): value is CaptureExtractionStatus {
  return (
    value === 'processing' ||
    value === 'waiting' ||
    value === 'proposed' ||
    value === 'failed' ||
    value === 'duplicate' ||
    value === 'expanded' ||
    value === 'staged' ||
    value === 'imported' ||
    value === 'dismissed'
  );
}

function parseQueuedItem(raw: unknown): QueuedReceiptItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (
    typeof item.id !== 'string' ||
    item.id.length === 0 ||
    typeof item.idempotencyKey !== 'string' ||
    item.idempotencyKey.length === 0 ||
    typeof item.filename !== 'string' ||
    item.filename.length === 0 ||
    typeof item.mimeType !== 'string' ||
    !ACCEPTED_MIME_SET.has(item.mimeType) ||
    typeof item.sizeBytes !== 'number' ||
    !Number.isFinite(item.sizeBytes) ||
    item.sizeBytes <= 0 ||
    item.sizeBytes > MAX_RECEIPT_UPLOAD_BYTES ||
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

  const uri = item.uri === null || item.uri === undefined ? null : isSafeLocalReceiptUri(item.uri as string) ? (item.uri as string).trim() : null;
  const contentSha256 =
    typeof item.contentSha256 === 'string' && SHA256_RE.test(item.contentSha256) ? item.contentSha256 : null;
  const legalEntityId =
    typeof item.legalEntityId === 'string' && UUID_SHAPE_RE.test(item.legalEntityId) ? item.legalEntityId.toLowerCase() : null;
  const serverFileId =
    typeof item.serverFileId === 'string' && item.serverFileId.length > 0 ? item.serverFileId.slice(0, 128) : null;
  const proposalId =
    typeof item.proposalId === 'string' && item.proposalId.length > 0 ? item.proposalId.slice(0, 128) : null;
  const proposalStatus =
    typeof item.proposalStatus === 'string' && item.proposalStatus.length > 0 ? item.proposalStatus.slice(0, 40) : null;
  const rawAmountHint = truncateText(item.amountHint as string | null | undefined, 32);
  const amountHint = rawAmountHint && isPositiveMoney(rawAmountHint) ? rawAmountHint : null;

  return {
    id: item.id.slice(0, 128),
    idempotencyKey: item.idempotencyKey.slice(0, 128),
    contentSha256,
    filename: item.filename.slice(0, MAX_FILENAME_LENGTH + 10),
    mimeType: item.mimeType as AcceptedReceiptMimeType,
    sizeBytes: Math.trunc(item.sizeBytes),
    uri,
    note: truncateText(item.note as string | null | undefined, MAX_CAPTURE_NOTE_LENGTH),
    amountHint,
    legalEntityId,
    status: item.status,
    attempts: item.attempts,
    nextRetryAt: typeof item.nextRetryAt === 'number' && Number.isFinite(item.nextRetryAt) ? item.nextRetryAt : null,
    retryable: item.retryable !== false,
    lastErrorCode: truncateText(item.lastErrorCode as string | null | undefined, 64),
    lastErrorMessage: truncateText(item.lastErrorMessage as string | null | undefined, 240),
    serverFileId,
    serverDuplicate: item.serverDuplicate === true,
    extractionStatus: isValidExtractionStatus(item.extractionStatus) ? item.extractionStatus : null,
    proposalId,
    proposalStatus,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function sanitizeItems(items: readonly QueuedReceiptItem[]): QueuedReceiptItem[] {
  const seen = new Set<string>();
  const out: QueuedReceiptItem[] = [];
  for (const raw of items) {
    if (out.length >= MAX_QUEUED_ITEMS) break;
    const parsed = parseQueuedItem(raw);
    if (!parsed || seen.has(parsed.id)) continue;
    seen.add(parsed.id);
    out.push(parsed);
  }
  return out;
}

function fitSlotChunks(items: readonly QueuedReceiptItem[]): { chunks: string[]; fitted: QueuedReceiptItem[] } {
  let limit = items.length;
  while (limit >= 0) {
    const slice = items.slice(0, limit);
    const json = JSON.stringify({ items: slice });
    const chunks = splitUtf8Chunks(json, MAX_CHUNK_BYTES);
    if (chunks.length <= MAX_CHUNKS_PER_SLOT) {
      return { chunks, fitted: slice };
    }
    if (limit === 0) break;
    limit = Math.floor(limit / 2);
  }
  return {
    chunks: splitUtf8Chunks(JSON.stringify({ items: [] }), MAX_CHUNK_BYTES),
    fitted: [],
  };
}

function fitVerifiedOrgs(items: readonly VerifiedOrgMapping[]): VerifiedOrgMapping[] {
  const trimmed = [...items].slice(-(MAX_SCOPES * 2));
  while (trimmed.length > 0 && utf8ByteLength(JSON.stringify({ v: QUEUE_VERSION, items: trimmed })) > MAX_CHUNK_BYTES) {
    trimmed.shift();
  }
  return trimmed;
}

function hasValidScope(scope: { serverUrl: string; orgId: string; userId: string }): boolean {
  return scope.serverUrl.trim().length > 0 && scope.orgId.trim().length > 0 && scope.userId.trim().length > 0;
}

export function createCaptureQueueStore(store: KeyValue): CaptureQueueStore {
  let clearEpoch = 0;
  let lock = Promise.resolve();
  const highestGenBySlot = new Map<number, number>();
  const memoryBytes = new Map<string, Uint8Array>();
  // Tracks scopes already cold-start recovered in this process so live 'uploading' items stay visible while draining.
  const recoveredScopes = new Set<string>();

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lock.then(fn, fn);
    lock = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  function isWriteStale(options?: QueueWriteOptions): boolean {
    if (options?.expectedEpoch !== undefined && options.expectedEpoch !== clearEpoch) return true;
    if (options?.isSessionStillActive && !options.isSessionStillActive()) return true;
    return false;
  }

  async function readManifest(): Promise<QueueManifest> {
    const raw = await store.get(MANIFEST_KEY);
    if (!raw) return { v: QUEUE_VERSION, nextSlotId: 1, slots: [] };
    try {
      const parsed: unknown = JSON.parse(raw);
      return isManifest(parsed) ? parsed : { v: QUEUE_VERSION, nextSlotId: 1, slots: [] };
    } catch {
      return { v: QUEUE_VERSION, nextSlotId: 1, slots: [] };
    }
  }

  async function readVerifiedOrgs(): Promise<VerifiedOrgMapping[]> {
    const raw = await store.get(VERIFIED_ORGS_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return isVerifiedOrgsStore(parsed) ? parsed.items : [];
    } catch {
      return [];
    }
  }

  async function writeVerifiedOrgs(items: readonly VerifiedOrgMapping[]): Promise<void> {
    const fitted = fitVerifiedOrgs(items);
    if (fitted.length === 0) {
      await store.remove(VERIFIED_ORGS_KEY);
      return;
    }
    await store.set(VERIFIED_ORGS_KEY, JSON.stringify({ v: QUEUE_VERSION, items: fitted }));
  }

  async function readSlotMeta(slotId: number): Promise<SlotMeta | null> {
    const raw = await store.get(slotMetaKey(slotId));
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isSlotMeta(parsed) && parsed.slotId === slotId ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readSlotStage(slotId: number): Promise<SlotStage | null> {
    const raw = await store.get(slotStageKey(slotId));
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      return isSlotStage(parsed) && parsed.slotId === slotId ? parsed : null;
    } catch {
      return null;
    }
  }

  async function readCleanup(): Promise<CleanupEntry[]> {
    const raw = await store.get(CLEANUP_KEY);
    if (!raw) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return isCleanupList(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async function removeChunks(slotId: number, gen: number, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await store.remove(slotChunkKey(slotId, gen, i));
    }
  }

  async function flushCleanup(entries: CleanupEntry[], keep?: { slotId: number; gen: number }): Promise<void> {
    if (entries.length === 0) return;
    const remaining: CleanupEntry[] = [];
    for (const entry of entries) {
      if (keep && entry.slotId === keep.slotId && entry.gen === keep.gen) {
        remaining.push(entry);
        continue;
      }
      await removeChunks(entry.slotId, entry.gen, entry.chunks);
    }
    if (remaining.length > 0) {
      await store.set(CLEANUP_KEY, JSON.stringify(remaining));
    } else {
      await store.remove(CLEANUP_KEY);
    }
  }

  async function wipeSlot(slotId: number, pendingCleanup: CleanupEntry[]): Promise<CleanupEntry[]> {
    const meta = await readSlotMeta(slotId);
    const stage = await readSlotStage(slotId);
    const toClean = [...pendingCleanup];
    if (meta && !toClean.some((e) => e.slotId === slotId && e.gen === meta.gen)) {
      toClean.push({ slotId, gen: meta.gen, chunks: meta.chunks });
    }
    if (stage && !toClean.some((e) => e.slotId === slotId && e.gen === stage.gen)) {
      toClean.push({ slotId, gen: stage.gen, chunks: stage.chunks });
    }
    if (toClean.length > 0) {
      await store.set(CLEANUP_KEY, JSON.stringify(toClean));
    }
    await store.remove(slotMetaKey(slotId));
    for (const entry of toClean) {
      if (entry.slotId !== slotId) continue;
      highestGenBySlot.set(slotId, Math.max(highestGenBySlot.get(slotId) ?? 0, entry.gen));
      await removeChunks(slotId, entry.gen, entry.chunks);
    }
    await store.remove(slotStageKey(slotId));
    const leftover = toClean.filter((e) => e.slotId !== slotId);
    if (leftover.length > 0) {
      await store.set(CLEANUP_KEY, JSON.stringify(leftover));
    } else {
      await store.remove(CLEANUP_KEY);
    }
    return leftover;
  }

  function clearMemoryForScope(scope: { serverUrl: string; orgId: string; userId: string }): void {
    const prefix = `${scopeTupleKey(scope.serverUrl, scope.orgId, scope.userId)}|`;
    for (const key of Array.from(memoryBytes.keys())) {
      if (key.startsWith(prefix)) memoryBytes.delete(key);
    }
  }

  async function loadUnlocked(scope: CaptureScope): Promise<QueuedReceiptItem[]> {
    if (!hasValidScope(scope)) return [];
    const tupleKey = scopeTupleKey(scope.serverUrl, scope.orgId, scope.userId);
    const isColdLoad = !recoveredScopes.has(tupleKey);
    const manifest = await readManifest();
    const slot = manifest.slots.find(
      (s) => s.serverUrl === scope.serverUrl && s.orgId === scope.orgId && s.userId === scope.userId,
    );
    if (!slot) {
      recoveredScopes.add(tupleKey);
      return [];
    }
    const meta = await readSlotMeta(slot.slotId);
    if (!meta || meta.serverUrl !== scope.serverUrl || meta.orgId !== scope.orgId || meta.userId !== scope.userId) {
      recoveredScopes.add(tupleKey);
      return [];
    }
    const parts: string[] = [];
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await store.get(slotChunkKey(slot.slotId, meta.gen, i));
      if (part === null) {
        recoveredScopes.add(tupleKey);
        return [];
      }
      parts.push(part);
    }
    try {
      const parsed: unknown = JSON.parse(parts.join(''));
      if (!parsed || typeof parsed !== 'object' || !Array.isArray((parsed as { items?: unknown }).items)) {
        recoveredScopes.add(tupleKey);
        return [];
      }
      const items = ((parsed as { items: unknown[] }).items)
        .map(parseQueuedItem)
        .filter((item): item is QueuedReceiptItem => item !== null);
      if (isColdLoad && items.some((item) => item.status === 'uploading')) {
        // On cold start, recover any item interrupted mid-upload back to 'queued' and persist it to SecureStore
        // before marking the scope recovered so subsequent live loads and drains never read stale 'uploading'.
        const recovered = items.map((item) =>
          item.status === 'uploading'
            ? { ...item, status: 'queued' as const, nextRetryAt: null }
            : item,
        );
        const persisted = await saveUnlocked(scope, recovered);
        return persisted.saved ? persisted.fitted : recovered;
      }
      recoveredScopes.add(tupleKey);
      return items;
    } catch {
      recoveredScopes.add(tupleKey);
      return [];
    }
  }

  async function saveUnlocked(
    scope: CaptureScope,
    items: readonly QueuedReceiptItem[],
    options?: QueueWriteOptions,
  ): Promise<{ saved: boolean; fitted: QueuedReceiptItem[] }> {
    if (!hasValidScope(scope) || isWriteStale(options)) return { saved: false, fitted: [] };

    const manifest = await readManifest();
    let pendingCleanup = await readCleanup();
    const existingSlot = manifest.slots.find(
      (s) => s.serverUrl === scope.serverUrl && s.orgId === scope.orgId && s.userId === scope.userId,
    );

    const nowMs = Date.now();
    let nextSlots = [...manifest.slots];
    let nextSlotId = manifest.nextSlotId;
    let activeSlot: ManifestSlotEntry;

    if (!existingSlot) {
      if (nextSlots.length >= MAX_SCOPES) {
        nextSlots.sort((a, b) => a.updatedAt - b.updatedAt);
        const evicted = nextSlots.shift();
        if (evicted) {
          clearMemoryForScope(evicted);
          recoveredScopes.delete(scopeTupleKey(evicted.serverUrl, evicted.orgId, evicted.userId));
          pendingCleanup = await wipeSlot(evicted.slotId, pendingCleanup);
        }
      }
      activeSlot = {
        slotId: nextSlotId,
        serverUrl: scope.serverUrl,
        orgId: scope.orgId,
        orgSlug: scope.orgSlug,
        userId: scope.userId,
        updatedAt: nowMs,
      };
      nextSlotId += 1;
      nextSlots.push(activeSlot);
    } else {
      const updatedSlot: ManifestSlotEntry = { ...existingSlot, orgSlug: scope.orgSlug, updatedAt: nowMs };
      activeSlot = updatedSlot;
      nextSlots = nextSlots.map((s) => (s.slotId === updatedSlot.slotId ? updatedSlot : s));
    }

    // Keep MANIFEST_KEY strictly within Keychain's 1600-byte UTF-8 budget by evicting oldest other slots if needed.
    while (
      nextSlots.length > 1 &&
      utf8ByteLength(JSON.stringify({ v: QUEUE_VERSION, nextSlotId, slots: nextSlots })) > MAX_CHUNK_BYTES
    ) {
      const otherSlots = nextSlots
        .filter((s) => s.slotId !== activeSlot.slotId)
        .sort((a, b) => a.updatedAt - b.updatedAt);
      const evicted = otherSlots[0];
      if (!evicted) break;
      clearMemoryForScope(evicted);
      recoveredScopes.delete(scopeTupleKey(evicted.serverUrl, evicted.orgId, evicted.userId));
      pendingCleanup = await wipeSlot(evicted.slotId, pendingCleanup);
      nextSlots = nextSlots.filter((s) => s.slotId !== evicted.slotId);
    }

    const manifestJson = JSON.stringify({ v: QUEUE_VERSION, nextSlotId, slots: nextSlots });
    // Fail closed if even a single slot's manifest entry would exceed Keychain's byte budget.
    if (utf8ByteLength(manifestJson) > MAX_CHUNK_BYTES) {
      return { saved: false, fitted: [] };
    }

    const slotId = activeSlot.slotId;
    const previous = await readSlotMeta(slotId);
    const staged = await readSlotStage(slotId);
    const maxCleanupGen = pendingCleanup
      .filter((e) => e.slotId === slotId)
      .reduce((acc, e) => Math.max(acc, e.gen), 0);
    const nextGen =
      (Math.max(highestGenBySlot.get(slotId) ?? 0, previous?.gen ?? 0, staged?.gen ?? 0, maxCleanupGen) % 1_000_000) + 1;
    highestGenBySlot.set(slotId, nextGen);

    const sanitized = sanitizeItems(items);
    const { chunks, fitted } = fitSlotChunks(sanitized);

    if (staged && staged.gen !== previous?.gen) {
      await removeChunks(slotId, staged.gen, staged.chunks);
    }

    if (isWriteStale(options)) {
      await store.remove(slotStageKey(slotId));
      return { saved: false, fitted: [] };
    }

    const nextStage: SlotStage = { v: QUEUE_VERSION, slotId, gen: nextGen, chunks: chunks.length };
    await store.set(slotStageKey(slotId), JSON.stringify(nextStage));

    for (let i = 0; i < chunks.length; i += 1) {
      await store.set(slotChunkKey(slotId, nextGen, i), chunks[i] ?? '');
    }

    // Re-check staleness right before flipping META and MANIFEST so an interleaved sign-out discards this write safely.
    if (isWriteStale(options)) {
      await removeChunks(slotId, nextGen, chunks.length);
      await store.remove(slotStageKey(slotId));
      return { saved: false, fitted: [] };
    }

    const toClean = [...pendingCleanup];
    if (previous && previous.gen !== nextGen && !toClean.some((e) => e.slotId === slotId && e.gen === previous.gen)) {
      toClean.push({ slotId, gen: previous.gen, chunks: previous.chunks });
    }
    if (toClean.length > 0) {
      await store.set(CLEANUP_KEY, JSON.stringify(toClean));
    }

    const meta: SlotMeta = {
      v: QUEUE_VERSION,
      slotId,
      gen: nextGen,
      serverUrl: scope.serverUrl,
      orgId: scope.orgId,
      orgSlug: scope.orgSlug,
      userId: scope.userId,
      chunks: chunks.length,
      updatedAt: nowMs,
    };
    await store.set(slotMetaKey(slotId), JSON.stringify(meta));
    await store.set(MANIFEST_KEY, manifestJson);
    if (scope.orgSlug) {
      const existingOrgs = await readVerifiedOrgs();
      const nextOrgs = [
        ...existingOrgs.filter(
          (o) => !(o.serverUrl === scope.serverUrl && o.orgSlug === scope.orgSlug && o.userId === scope.userId),
        ),
        { serverUrl: scope.serverUrl, orgSlug: scope.orgSlug, userId: scope.userId, orgId: scope.orgId },
      ];
      await writeVerifiedOrgs(nextOrgs);
    }
    await store.remove(slotStageKey(slotId));
    await flushCleanup(toClean, { slotId, gen: nextGen });
    recoveredScopes.add(scopeTupleKey(scope.serverUrl, scope.orgId, scope.userId));
    return { saved: true, fitted };
  }

  return {
    epoch() {
      return clearEpoch;
    },

    rememberVerifiedOrgId(scope, options) {
      if (!hasValidScope(scope) || !scope.orgSlug.trim() || isWriteStale(options)) return Promise.resolve();
      return serialize(async () => {
        if (isWriteStale(options)) return;
        const existing = await readVerifiedOrgs();
        const nextVerified: VerifiedOrgMapping[] = [
          ...existing.filter(
            (o) => !(o.serverUrl === scope.serverUrl && o.orgSlug === scope.orgSlug && o.userId === scope.userId),
          ),
          {
            serverUrl: scope.serverUrl,
            orgSlug: scope.orgSlug,
            userId: scope.userId,
            orgId: scope.orgId,
          },
        ];
        if (isWriteStale(options)) return;
        await writeVerifiedOrgs(nextVerified);
      });
    },

    resolveVerifiedOrgId(serverUrl, orgSlug, userId) {
      if (!serverUrl || !orgSlug || !userId) return Promise.resolve(null);
      return serialize(async () => {
        const verified = await readVerifiedOrgs();
        const found = verified.find(
          (o) => o.serverUrl === serverUrl && o.orgSlug === orgSlug && o.userId === userId,
        );
        return found ? found.orgId : null;
      });
    },

    load(scope) {
      if (!hasValidScope(scope)) return Promise.resolve([]);
      return serialize(() => loadUnlocked(scope));
    },

    save(scope, items, options) {
      if (!hasValidScope(scope) || isWriteStale(options)) return Promise.resolve(false);
      return serialize(async () => (await saveUnlocked(scope, items, options)).saved);
    },

    update<R = void>(
      scope: CaptureScope,
      updater: (current: QueuedReceiptItem[]) => { items: QueuedReceiptItem[]; write: boolean; result: R },
      options?: QueueWriteOptions,
    ): Promise<QueueUpdateResult<R>> {
      return serialize(async () => {
        const current = await loadUnlocked(scope);
        const decision = updater(current);
        if (!decision.write) {
          return { saved: false, items: decision.items, result: decision.result };
        }
        if (!hasValidScope(scope) || isWriteStale(options)) {
          return { saved: false, items: current, result: decision.result };
        }
        const writeResult = await saveUnlocked(scope, decision.items, options);
        return { saved: writeResult.saved, items: writeResult.saved ? writeResult.fitted : current, result: decision.result };
      });
    },

    putMemoryBytes(scope, itemId, bytes) {
      if (!hasValidScope(scope) || !itemId) return;
      memoryBytes.set(memoryKey(scope, itemId), bytes);
    },

    getMemoryBytes(scope, itemId) {
      if (!hasValidScope(scope) || !itemId) return null;
      return memoryBytes.get(memoryKey(scope, itemId)) ?? null;
    },

    deleteMemoryBytes(scope, itemId) {
      if (!hasValidScope(scope) || !itemId) return;
      memoryBytes.delete(memoryKey(scope, itemId));
    },

    clearScope(scope) {
      clearEpoch += 1;
      clearMemoryForScope(scope);
      recoveredScopes.delete(scopeTupleKey(scope.serverUrl, scope.orgId, scope.userId));
      return serialize(async () => {
        const manifest = await readManifest();
        const pendingCleanup = await readCleanup();
        const target = manifest.slots.find(
          (s) => s.serverUrl === scope.serverUrl && s.orgId === scope.orgId && s.userId === scope.userId,
        );
        if (target) {
          await wipeSlot(target.slotId, pendingCleanup);
        }
        const remainingSlots = manifest.slots.filter((s) => s.slotId !== target?.slotId);
        if (remainingSlots.length === 0) {
          await store.remove(MANIFEST_KEY);
        } else {
          await store.set(MANIFEST_KEY, JSON.stringify({ ...manifest, slots: remainingSlots }));
        }
        const existingOrgs = await readVerifiedOrgs();
        const remainingVerified = existingOrgs.filter(
          (o) =>
            !(
              o.serverUrl === scope.serverUrl &&
              o.userId === scope.userId &&
              (o.orgId === scope.orgId || (Boolean(scope.orgSlug) && o.orgSlug === scope.orgSlug))
            ),
        );
        await writeVerifiedOrgs(remainingVerified);
      });
    },

    clear() {
      // Increment synchronously before queuing so any in-flight save from an older epoch aborts cleanly.
      clearEpoch += 1;
      memoryBytes.clear();
      recoveredScopes.clear();
      return serialize(async () => {
        const manifest = await readManifest();
        const pendingCleanup = await readCleanup();

        const toClean: CleanupEntry[] = [...pendingCleanup];
        const slotIds = new Set<number>(manifest.slots.map((s) => s.slotId));
        // Also inspect manifest.nextSlotId in case a crash left staged chunks for a newly allocated slot.
        slotIds.add(manifest.nextSlotId);
        for (const e of pendingCleanup) slotIds.add(e.slotId);

        for (const slotId of slotIds) {
          const meta = await readSlotMeta(slotId);
          const stage = await readSlotStage(slotId);
          if (meta && !toClean.some((e) => e.slotId === slotId && e.gen === meta.gen)) {
            toClean.push({ slotId, gen: meta.gen, chunks: meta.chunks });
          }
          if (stage && !toClean.some((e) => e.slotId === slotId && e.gen === stage.gen)) {
            toClean.push({ slotId, gen: stage.gen, chunks: stage.chunks });
          }
        }

        if (toClean.length > 0) {
          await store.set(CLEANUP_KEY, JSON.stringify(toClean));
        }

        await store.remove(MANIFEST_KEY);
        await store.remove(VERIFIED_ORGS_KEY);
        for (const slotId of slotIds) {
          await store.remove(slotMetaKey(slotId));
        }
        for (const entry of toClean) {
          highestGenBySlot.set(entry.slotId, Math.max(highestGenBySlot.get(entry.slotId) ?? 0, entry.gen));
          await removeChunks(entry.slotId, entry.gen, entry.chunks);
        }
        for (const slotId of slotIds) {
          await store.remove(slotStageKey(slotId));
        }
        await store.remove(CLEANUP_KEY);
      });
    },
  };
}
