// SPDX-License-Identifier: AGPL-3.0-only
// Persistent, encrypted, (serverUrl, orgId, userId)-scoped offline field photo upload queue
// and single-flight drain controller for Mobile Daily Site Logs (Wave 40A Slice 1, issue #12379).
// Enforces PNG/JPEG/WebP only (<= 10 MiB, max 20 photos/log), Keychain-safe UTF-8 chunking
// with monotonic epoch() fencing, in-memory-only raw bytes, automatic reconnect/foreground flush,
// exponential backoff on transient (network/timeout/5xx) failures, immediate stop on 4xx errors,
// and complete wipe on sign-out or org switch.

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  requestHeaders,
  type LudyClient,
} from '@ludy/client';
import type { CryptoPort } from '../../auth/pkce.ts';
import type { KeyValue } from '../../auth/vault.ts';
import { normalizeServerUrl } from '../../config.ts';
import {
  isSafeLocalReceiptUri,
  type CapturedReceiptAsset,
  type ReceiptBlobPort,
} from '../../platform/media.ts';
import { createIdempotencyKey, type RandomBytesPort } from '../approvals/format.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  MAX_FILENAME_LENGTH,
  normalizeReceiptMimeType,
  sanitizeReceiptFilename,
  sniffReceiptBytes,
} from '../capture/validation.ts';
import { isValidUuid } from '../conversations/model.ts';
import type { QueueWriteGuard, TeamworkQueueScope } from './offline-queue.ts';
import { computeBytesSha256Hex } from './photo-queue.ts';
import type {
  CachedSiteLogPhotoAllowedMime,
  CachedSiteLogPhotoItem,
  CachedSiteLogPhotoKind,
} from './site-logs-cache.ts';
import { sanitizeHeaderFilename } from './task-photo-uploader.ts';

const META_KEY = 'ludy.teamwork.siteLogPhotoQueue.meta.v1';
const STAGE_KEY = 'ludy.teamwork.siteLogPhotoQueue.stage.v1';
const GEN_CHUNK_PREFIX = 'ludy.teamwork.siteLogPhotoQueue.v1.';

const QUEUE_VERSION = 1;
const MAX_CHUNKS = 32;
const MAX_DRAIN_PASSES = 3;

export const MAX_SITE_LOG_PHOTO_CHUNK_BYTES = 1600;
export const MAX_SITE_LOG_PHOTO_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_SITE_LOG_PHOTOS_PER_LOG = 20;
export const MAX_QUEUED_SITE_LOG_PHOTOS = 20;
export const MAX_SITE_LOG_PHOTO_CAPTION_LEN = 500;
export const MAX_SITE_LOG_PHOTO_AUTO_RETRIES = 5;
export const SITE_LOG_PHOTO_BASE_BACKOFF_MS = 5_000;
export const SITE_LOG_PHOTO_MAX_BACKOFF_MS = 300_000;

export const SITE_LOG_PHOTO_ALLOWED_MIMES: readonly CachedSiteLogPhotoAllowedMime[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
];

export const SITE_LOG_PHOTO_KINDS: readonly CachedSiteLogPhotoKind[] = [
  'before',
  'after',
  'progress',
  'issue',
];

const ALLOWED_MIME_SET: ReadonlySet<string> = new Set(SITE_LOG_PHOTO_ALLOWED_MIMES);
const ALLOWED_KIND_SET: ReadonlySet<string> = new Set(SITE_LOG_PHOTO_KINDS);
const SHA256_RE = /^[0-9a-f]{64}$/;
const encoder = new TextEncoder();

export type QueuedSiteLogPhotoStatus = 'queued' | 'uploading' | 'failed';

export interface QueuedSiteLogPhotoItem {
  id: string;
  projectId: string;
  siteLogId: string;
  photoKind: CachedSiteLogPhotoKind;
  caption: string;
  portalVisible: boolean;
  filename: string;
  mimeType: CachedSiteLogPhotoAllowedMime;
  sizeBytes: number;
  uri: string | null;
  sha256: string | null;
  ambiguousUpload: boolean;
  status: QueuedSiteLogPhotoStatus;
  attempts: number;
  nextRetryAt: number | null;
  retryable: boolean;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export type SiteLogPhotoValidationReason =
  | 'empty'
  | 'too_large'
  | 'unsupported_type'
  | 'invalid_source';

export interface ValidatedSiteLogPhotoAsset {
  uri: string | null;
  bytes: Uint8Array | null;
  filename: string;
  mimeType: CachedSiteLogPhotoAllowedMime;
  sizeBytes: number;
}

export type SiteLogPhotoValidationResult =
  | { ok: true; value: ValidatedSiteLogPhotoAsset }
  | { ok: false; reason: SiteLogPhotoValidationReason };

export interface EnqueueSiteLogPhotoInput {
  projectId: string;
  siteLogId: string;
  photoKind: CachedSiteLogPhotoKind;
  caption?: string;
  portalVisible?: boolean;
  filename: string;
  mimeType: CachedSiteLogPhotoAllowedMime;
  sizeBytes: number;
  uri: string | null;
  sha256?: string | null;
  existingServerPhotoCount?: number;
}

export type EnqueueSiteLogPhotoStoreResult =
  | { ok: true; item: QueuedSiteLogPhotoItem; items: QueuedSiteLogPhotoItem[]; deduplicated: boolean }
  | {
      ok: false;
      reason:
        | 'invalid_scope'
        | 'invalid_input'
        | 'photo_limit'
        | 'queue_full'
        | 'too_large'
        | 'stale_epoch'
        | 'storage_error';
    };

export interface TeamworkSiteLogPhotoQueue {
  epoch(): number;
  load(scope: TeamworkQueueScope): Promise<QueuedSiteLogPhotoItem[]>;
  peekPendingCount(scope: {
    serverUrl: string;
    orgSlug: string;
    userId: string;
  }): Promise<number>;
  enqueue(
    scope: TeamworkQueueScope,
    input: EnqueueSiteLogPhotoInput,
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: QueueWriteGuard,
  ): Promise<EnqueueSiteLogPhotoStoreResult>;
  update<R = void>(
    scope: TeamworkQueueScope,
    updater: (current: QueuedSiteLogPhotoItem[]) => {
      items: QueuedSiteLogPhotoItem[];
      write: boolean;
      result: R;
    },
    guard?: QueueWriteGuard,
  ): Promise<{ saved: boolean; items: QueuedSiteLogPhotoItem[]; result: R }>;
  remove(
    scope: TeamworkQueueScope,
    itemId: string,
    guard?: QueueWriteGuard,
  ): Promise<QueuedSiteLogPhotoItem[]>;
  putMemoryBytes(
    scope: { serverUrl: string; orgId: string; userId: string },
    itemId: string,
    bytes: Uint8Array,
  ): void;
  getMemoryBytes(
    scope: { serverUrl: string; orgId: string; userId: string },
    itemId: string,
  ): Uint8Array | null;
  deleteMemoryBytes(
    scope: { serverUrl: string; orgId: string; userId: string },
    itemId: string,
  ): void;
  clearScope(scope: { serverUrl: string; orgId: string; userId: string }): Promise<void>;
  clear(): Promise<void>;
}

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

export function isAllowedSiteLogPhotoMime(
  mime: string | null | undefined,
): mime is CachedSiteLogPhotoAllowedMime {
  if (typeof mime !== 'string') return false;
  const normalized = normalizeReceiptMimeType(mime);
  return normalized !== null && ALLOWED_MIME_SET.has(normalized);
}

/**
 * Validates a captured/picked site log photo client-side before queuing or uploading:
 * strictly enforces PNG/JPEG/WebP only (rejects PDF, SVG, HTML, scripts), <= 10 MiB,
 * non-empty size, safe local device URI, and magic-byte match when bytes are available.
 */
export function validateSiteLogPhotoAsset(
  asset: CapturedReceiptAsset,
): SiteLogPhotoValidationResult {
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
  if (effectiveSize > MAX_SITE_LOG_PHOTO_UPLOAD_BYTES) {
    return { ok: false, reason: 'too_large' };
  }

  const declared = normalizeReceiptMimeType(asset.mimeType);
  if (!declared || !ALLOWED_MIME_SET.has(declared)) {
    return { ok: false, reason: 'unsupported_type' };
  }

  let resolvedMime = declared as CachedSiteLogPhotoAllowedMime;
  if (bytes) {
    const sniffed = sniffReceiptBytes(bytes);
    if (!sniffed || !ALLOWED_MIME_SET.has(sniffed) || sniffed !== declared) {
      return { ok: false, reason: 'unsupported_type' };
    }
    resolvedMime = sniffed as CachedSiteLogPhotoAllowedMime;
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

export function computeSiteLogPhotoBackoffMs(
  attempt: number,
  retryAfterSeconds?: number | null,
): number {
  if (
    typeof retryAfterSeconds === 'number' &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
  ) {
    const serverMs = Math.ceil(retryAfterSeconds * 1000);
    return Math.min(SITE_LOG_PHOTO_MAX_BACKOFF_MS, Math.max(1_000, serverMs));
  }
  const safeAttempt = Math.max(1, Math.min(10, Math.trunc(attempt)));
  const expMs = SITE_LOG_PHOTO_BASE_BACKOFF_MS * Math.pow(2, safeAttempt - 1);
  return Math.min(SITE_LOG_PHOTO_MAX_BACKOFF_MS, expMs);
}

interface PhotoQueueMeta {
  v: number;
  gen: number;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  chunks: number;
  count: number;
  updatedAt: number;
}

interface PhotoQueueStage {
  v: number;
  gen: number;
  chunks: number;
}

function isPhotoQueueMeta(raw: unknown): raw is PhotoQueueMeta {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const m = raw as Record<string, unknown>;
  return (
    m['v'] === QUEUE_VERSION &&
    typeof m['gen'] === 'number' &&
    Number.isInteger(m['gen']) &&
    (m['gen'] as number) >= 1 &&
    isNonEmptyString(m['serverUrl']) &&
    isNonEmptyString(m['orgId']) &&
    isNonEmptyString(m['orgSlug']) &&
    isNonEmptyString(m['userId']) &&
    typeof m['chunks'] === 'number' &&
    Number.isInteger(m['chunks']) &&
    (m['chunks'] as number) >= 1 &&
    (m['chunks'] as number) <= MAX_CHUNKS &&
    typeof m['updatedAt'] === 'number' &&
    Number.isFinite(m['updatedAt'])
  );
}

function isPhotoQueueStage(raw: unknown): raw is PhotoQueueStage {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const s = raw as Record<string, unknown>;
  return (
    s['v'] === QUEUE_VERSION &&
    typeof s['gen'] === 'number' &&
    Number.isInteger(s['gen']) &&
    (s['gen'] as number) >= 1 &&
    typeof s['chunks'] === 'number' &&
    Number.isInteger(s['chunks']) &&
    (s['chunks'] as number) >= 1 &&
    (s['chunks'] as number) <= MAX_CHUNKS
  );
}

function isValidStatus(value: unknown): value is QueuedSiteLogPhotoStatus {
  return value === 'queued' || value === 'uploading' || value === 'failed';
}

function parseQueuedItem(raw: unknown): QueuedSiteLogPhotoItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(item['id']) ||
    !isNonEmptyString(item['projectId']) ||
    !isNonEmptyString(item['siteLogId']) ||
    !isNonEmptyString(item['filename']) ||
    typeof item['photoKind'] !== 'string' ||
    !ALLOWED_KIND_SET.has(item['photoKind']) ||
    typeof item['mimeType'] !== 'string' ||
    !ALLOWED_MIME_SET.has(item['mimeType']) ||
    typeof item['sizeBytes'] !== 'number' ||
    !Number.isFinite(item['sizeBytes']) ||
    (item['sizeBytes'] as number) <= 0 ||
    (item['sizeBytes'] as number) > MAX_SITE_LOG_PHOTO_UPLOAD_BYTES ||
    !isValidStatus(item['status']) ||
    typeof item['attempts'] !== 'number' ||
    !Number.isInteger(item['attempts']) ||
    (item['attempts'] as number) < 0 ||
    typeof item['createdAt'] !== 'number' ||
    !Number.isFinite(item['createdAt']) ||
    typeof item['updatedAt'] !== 'number' ||
    !Number.isFinite(item['updatedAt'])
  ) {
    return null;
  }

  const rawUri = item['uri'] === null || item['uri'] === undefined ? null : String(item['uri']);
  const uri = rawUri !== null && isSafeLocalReceiptUri(rawUri) ? rawUri.trim() : null;
  const sha256 =
    typeof item['sha256'] === 'string' && SHA256_RE.test(item['sha256'].toLowerCase())
      ? item['sha256'].toLowerCase()
      : null;

  return {
    id: item['id'].trim().slice(0, 128),
    projectId: item['projectId'].trim().slice(0, 128),
    siteLogId: item['siteLogId'].trim().slice(0, 128),
    photoKind: item['photoKind'] as CachedSiteLogPhotoKind,
    caption:
      typeof item['caption'] === 'string'
        ? item['caption'].trim().slice(0, MAX_SITE_LOG_PHOTO_CAPTION_LEN)
        : '',
    portalVisible: item['portalVisible'] === true,
    filename: item['filename'].trim().slice(0, MAX_FILENAME_LENGTH + 10),
    mimeType: item['mimeType'] as CachedSiteLogPhotoAllowedMime,
    sizeBytes: Math.trunc(item['sizeBytes'] as number),
    uri,
    sha256,
    ambiguousUpload: item['ambiguousUpload'] === true,
    status: item['status'],
    attempts: item['attempts'] as number,
    nextRetryAt:
      typeof item['nextRetryAt'] === 'number' && Number.isFinite(item['nextRetryAt'])
        ? (item['nextRetryAt'] as number)
        : null,
    retryable: item['retryable'] !== false,
    lastErrorCode: truncateText(item['lastErrorCode'] as string | null | undefined, 64),
    lastErrorMessage: truncateText(item['lastErrorMessage'] as string | null | undefined, 240),
    createdAt: item['createdAt'] as number,
    updatedAt: item['updatedAt'] as number,
  };
}

function sanitizeItems(items: readonly QueuedSiteLogPhotoItem[]): QueuedSiteLogPhotoItem[] {
  const seen = new Set<string>();
  const out: QueuedSiteLogPhotoItem[] = [];
  for (const raw of items) {
    if (out.length >= MAX_QUEUED_SITE_LOG_PHOTOS) break;
    const parsed = parseQueuedItem(raw);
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

function memoryKey(
  scope: { serverUrl: string; orgId: string; userId: string },
  itemId: string,
): string {
  return `${scopeTupleKey(scope)}|${itemId}`;
}

function hasValidScope(scope: { serverUrl: string; orgId: string; userId: string }): boolean {
  return (
    isNonEmptyString(scope.serverUrl) &&
    isNonEmptyString(scope.orgId) &&
    isNonEmptyString(scope.userId)
  );
}

export function createTeamworkSiteLogPhotoQueue(store: KeyValue): TeamworkSiteLogPhotoQueue {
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
    items: readonly QueuedSiteLogPhotoItem[],
    guard?: QueueWriteGuard,
  ): Promise<{ saved: boolean; tooLarge?: boolean; items: QueuedSiteLogPhotoItem[] }> {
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
    const chunks = splitUtf8Chunks(JSON.stringify(body), MAX_SITE_LOG_PHOTO_CHUNK_BYTES);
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
      count: clean.length,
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

  async function loadUnlocked(scope: TeamworkQueueScope): Promise<QueuedSiteLogPhotoItem[]> {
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
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        recoveredScopes.add(tuple);
        return [];
      }
      const obj = parsed as Record<string, unknown>;
      if (
        obj['v'] !== QUEUE_VERSION ||
        obj['serverUrl'] !== serverUrl ||
        obj['orgId'] !== orgId ||
        obj['userId'] !== userId ||
        !Array.isArray(obj['items'])
      ) {
        recoveredScopes.add(tuple);
        return [];
      }
      const items = sanitizeItems(obj['items'] as QueuedSiteLogPhotoItem[]);
      if (isColdLoad && items.some((i) => i.status === 'uploading')) {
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

    peekPendingCount(scope) {
      return serialize(async () => {
        if (
          !isNonEmptyString(scope.serverUrl) ||
          !isNonEmptyString(scope.orgSlug) ||
          !isNonEmptyString(scope.userId)
        ) {
          return 0;
        }
        const meta = await readMeta();
        if (
          !meta ||
          meta.serverUrl !== scope.serverUrl.trim() ||
          meta.orgSlug !== scope.orgSlug.trim() ||
          meta.userId !== scope.userId.trim()
        ) {
          return 0;
        }
        return typeof meta.count === 'number' && Number.isInteger(meta.count) && meta.count >= 0
          ? meta.count
          : 0;
      });
    },

    enqueue(scope, input, deps, guard) {
      if (!hasValidScope(scope) || !isNonEmptyString(scope.orgSlug)) {
        return Promise.resolve({ ok: false, reason: 'invalid_scope' });
      }
      if (
        !isValidUuid(input.projectId) ||
        !isValidUuid(input.siteLogId) ||
        !isNonEmptyString(input.filename) ||
        !ALLOWED_KIND_SET.has(input.photoKind) ||
        !ALLOWED_MIME_SET.has(input.mimeType) ||
        !Number.isFinite(input.sizeBytes) ||
        input.sizeBytes <= 0 ||
        input.sizeBytes > MAX_SITE_LOG_PHOTO_UPLOAD_BYTES
      ) {
        return Promise.resolve({ ok: false, reason: 'invalid_input' });
      }
      if (input.uri !== null && !isSafeLocalReceiptUri(input.uri)) {
        return Promise.resolve({ ok: false, reason: 'invalid_input' });
      }
      if (isWriteStale(guard)) {
        return Promise.resolve({ ok: false, reason: 'stale_epoch' });
      }

      return serialize<EnqueueSiteLogPhotoStoreResult>(async () => {
        if (isWriteStale(guard)) {
          return { ok: false, reason: 'stale_epoch' };
        }
        try {
          const current = await loadUnlocked(scope);
          const cleanProjectId = input.projectId.trim().toLowerCase();
          const cleanLogId = input.siteLogId.trim().toLowerCase();
          const cleanSha =
            typeof input.sha256 === 'string' && SHA256_RE.test(input.sha256.toLowerCase())
              ? input.sha256.toLowerCase()
              : null;

          if (cleanSha) {
            const existing = current.find(
              (item) =>
                item.projectId === cleanProjectId &&
                item.siteLogId === cleanLogId &&
                item.sha256 === cleanSha &&
                item.sizeBytes === Math.trunc(input.sizeBytes) &&
                !(item.status === 'failed' && !item.retryable),
            );
            if (existing) {
              const nextCaption = (input.caption ?? '')
                .trim()
                .slice(0, MAX_SITE_LOG_PHOTO_CAPTION_LEN);
              const nextPortalVisible = input.portalVisible === true;
              const canUpdateMetadata =
                existing.status === 'queued' || (existing.status === 'failed' && existing.retryable);
              if (
                canUpdateMetadata &&
                (existing.photoKind !== input.photoKind ||
                  existing.caption !== nextCaption ||
                  existing.portalVisible !== nextPortalVisible)
              ) {
                const nowMs = (deps.now ?? (() => Date.now()))();
                const updatedExisting: QueuedSiteLogPhotoItem = {
                  ...existing,
                  photoKind: input.photoKind,
                  caption: nextCaption,
                  portalVisible: nextPortalVisible,
                  updatedAt: nowMs,
                };
                const nextItems = current.map((it) =>
                  it.id === existing.id ? updatedExisting : it,
                );
                const saved = await saveUnlocked(scope, nextItems, guard);
                if (!saved.saved) {
                  if (saved.tooLarge) return { ok: false, reason: 'too_large' };
                  return { ok: false, reason: 'stale_epoch' };
                }
                return { ok: true, item: updatedExisting, items: saved.items, deduplicated: true };
              }
              return { ok: true, item: existing, items: current, deduplicated: true };
            }
          }

          const queuedForLog = current.filter(
            (item) =>
              item.projectId === cleanProjectId &&
              item.siteLogId === cleanLogId &&
              !(item.status === 'failed' && !item.retryable),
          ).length;
          const serverCount = Math.max(0, Math.trunc(input.existingServerPhotoCount ?? 0));
          if (serverCount + queuedForLog >= MAX_SITE_LOG_PHOTOS_PER_LOG) {
            return { ok: false, reason: 'photo_limit' };
          }
          if (current.length >= MAX_QUEUED_SITE_LOG_PHOTOS) {
            return { ok: false, reason: 'queue_full' };
          }

          const nowMs = (deps.now ?? (() => Date.now()))();
          const nextItem: QueuedSiteLogPhotoItem = {
            id: createIdempotencyKey(deps.crypto),
            projectId: cleanProjectId,
            siteLogId: cleanLogId,
            photoKind: input.photoKind,
            caption: (input.caption ?? '').trim().slice(0, MAX_SITE_LOG_PHOTO_CAPTION_LEN),
            portalVisible: input.portalVisible === true,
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
      clearEpoch += 1;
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

// ============================================================================
// Single-Flight Site Log Photo Uploader & Offline Queue Drain Controller
// ============================================================================

export type SiteLogPhotoUploadClient = {
  projects: {
    siteLogs: Pick<LudyClient['projects']['siteLogs'], 'get'>;
  };
};

export interface SiteLogPhotoUploadDeps {
  fetchFn: typeof fetch;
  getAccessToken: () => Promise<string | null>;
  createClient: (
    serverUrl: string,
    orgSlug: string,
    accessToken: string,
  ) => SiteLogPhotoUploadClient;
  blobPort: ReceiptBlobPort;
  crypto: CryptoPort;
  now: () => number;
  onKernelError?: (error: unknown) => void;
}

export type SiteLogPhotoUploadFailureKind = 'auth' | 'mfa' | 'transient' | 'permanent';

export type SingleSiteLogPhotoUploadOutcome =
  | {
      ok: true;
      photo: CachedSiteLogPhotoItem;
      reconciledDuplicate: boolean;
      sha256: string;
    }
  | {
      ok: false;
      kind: SiteLogPhotoUploadFailureKind;
      code: string | null;
      message: string | null;
      retryAfterSeconds: number | null;
      ambiguous: boolean;
      sha256?: string | null;
    };

export interface SiteLogPhotoUploadedEvent {
  projectId: string;
  siteLogId: string;
  photo: CachedSiteLogPhotoItem;
  reconciledDuplicate: boolean;
}

export interface SiteLogPhotoDrainResult {
  items: QueuedSiteLogPhotoItem[];
  uploadedCount: number;
  reconciledCount: number;
  failedCount: number;
  remainingQueued: number;
  stoppedReason: 'completed' | 'offline' | 'auth' | 'mfa' | 'stale-session';
}

export type EnqueueSiteLogPhotoControllerResult =
  | {
      ok: true;
      item: QueuedSiteLogPhotoItem;
      items: QueuedSiteLogPhotoItem[];
      deduplicated: boolean;
    }
  | {
      ok: false;
      reason:
        | SiteLogPhotoValidationReason
        | 'photo_limit'
        | 'queue_full'
        | 'too_large'
        | 'invalid_scope'
        | 'invalid_input'
        | 'stale_epoch'
        | 'storage_error';
    };

export interface SiteLogPhotoControllerDeps extends SiteLogPhotoUploadDeps {
  store: TeamworkSiteLogPhotoQueue;
  isScopeActive?: (scope: TeamworkQueueScope) => boolean;
}

export interface SiteLogPhotoUploadController {
  subscribe(listener: () => void): () => void;
  subscribeUploaded(listener: (event: SiteLogPhotoUploadedEvent) => void): () => void;
  getPausedReason(scope: {
    serverUrl: string;
    orgId: string;
    userId: string;
  }): 'auth' | 'mfa' | null;
  load(scope: TeamworkQueueScope): Promise<QueuedSiteLogPhotoItem[]>;
  peekPendingCount(scope: {
    serverUrl: string;
    orgSlug: string;
    userId: string;
  }): Promise<number>;
  enqueue(
    scope: TeamworkQueueScope,
    input: {
      projectId: string;
      siteLogId: string;
      photoKind: CachedSiteLogPhotoKind;
      caption?: string;
      portalVisible?: boolean;
      existingServerPhotoCount?: number;
      asset: CapturedReceiptAsset;
    },
    options?: { isOffline?: boolean; isReadOnly?: boolean; autoDrain?: boolean },
  ): Promise<EnqueueSiteLogPhotoControllerResult>;
  drain(
    scope: TeamworkQueueScope,
    options?: {
      force?: boolean;
      includeRetryableFailed?: boolean;
      isOffline?: boolean;
      isReadOnly?: boolean;
    },
  ): Promise<SiteLogPhotoDrainResult>;
  retryItem(
    scope: TeamworkQueueScope,
    itemId: string,
    options?: { isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<QueuedSiteLogPhotoItem[]>;
  removeItem(scope: TeamworkQueueScope, itemId: string): Promise<QueuedSiteLogPhotoItem[]>;
  clearScope(scope: { serverUrl: string; orgId: string; userId: string }): Promise<void>;
  clearAll(): Promise<void>;
}

interface ParsedProblemBody {
  code: string | null;
  message: string | null;
}

async function parseErrorBody(response: Response): Promise<ParsedProblemBody> {
  try {
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { code: null, message: null };
    const obj = raw as Record<string, unknown>;
    const code =
      typeof obj['code'] === 'string' && obj['code'].trim() ? obj['code'].trim() : null;
    const message =
      typeof obj['detail'] === 'string' && obj['detail'].trim()
        ? obj['detail'].trim()
        : typeof obj['message'] === 'string' && obj['message'].trim()
          ? obj['message'].trim()
          : typeof obj['title'] === 'string' && obj['title'].trim()
            ? obj['title'].trim()
            : null;
    return { code, message };
  } catch {
    return { code: null, message: null };
  }
}

function parseRetryAfterSeconds(response: Response): number | null {
  const raw = response.headers.get('retry-after');
  if (!raw) return null;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.ceil(parsed);
}

function parseUploadedPhotoResponse(raw: unknown): CachedSiteLogPhotoItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  const photoRaw = root['photo'];
  if (!photoRaw || typeof photoRaw !== 'object' || Array.isArray(photoRaw)) return null;
  const p = photoRaw as Record<string, unknown>;
  if (
    typeof p['id'] !== 'string' ||
    typeof p['projectId'] !== 'string' ||
    typeof p['siteLogId'] !== 'string' ||
    typeof p['photoKind'] !== 'string' ||
    !ALLOWED_KIND_SET.has(p['photoKind']) ||
    typeof p['filename'] !== 'string' ||
    typeof p['contentType'] !== 'string' ||
    !ALLOWED_MIME_SET.has(p['contentType']) ||
    typeof p['sizeBytes'] !== 'number' ||
    typeof p['sha256'] !== 'string' ||
    typeof p['uploadedBy'] !== 'string' ||
    typeof p['createdAt'] !== 'string'
  ) {
    return null;
  }
  return {
    id: p['id'],
    projectId: p['projectId'],
    siteLogId: p['siteLogId'],
    photoKind: p['photoKind'] as CachedSiteLogPhotoKind,
    caption: typeof p['caption'] === 'string' ? p['caption'] : '',
    sortOrder: typeof p['sortOrder'] === 'number' && Number.isInteger(p['sortOrder']) ? p['sortOrder'] : 0,
    filename: p['filename'],
    contentType: p['contentType'] as CachedSiteLogPhotoAllowedMime,
    sizeBytes: p['sizeBytes'],
    sha256: p['sha256'],
    portalVisible: p['portalVisible'] === true,
    uploadedBy: p['uploadedBy'],
    uploadedByName: typeof p['uploadedByName'] === 'string' ? p['uploadedByName'] : null,
    createdAt: p['createdAt'],
  };
}

function classifyUploadHttpError(
  status: number,
  body: ParsedProblemBody,
  retryAfterSeconds: number | null,
  sha256: string | null,
  onKernelError?: (error: unknown) => void,
): Extract<SingleSiteLogPhotoUploadOutcome, { ok: false }> {
  const synthetic = { status, code: body.code ?? undefined, message: body.message ?? undefined };
  if (isMfaRequired(synthetic) || isStepUpRequired(synthetic)) {
    onKernelError?.(synthetic);
    return {
      ok: false,
      kind: 'mfa',
      code: body.code ?? 'MFA_REQUIRED',
      message: body.message,
      retryAfterSeconds: null,
      ambiguous: false,
      sha256,
    };
  }
  if (isUnauthenticated(synthetic) || isOrgAccessRevoked(synthetic) || status === 401) {
    onKernelError?.(synthetic);
    return {
      ok: false,
      kind: 'auth',
      code: body.code ?? 'UNAUTHORIZED',
      message: body.message,
      retryAfterSeconds: null,
      ambiguous: false,
      sha256,
    };
  }
  if (status === 408 || status === 429 || status >= 500) {
    return {
      ok: false,
      kind: 'transient',
      code: body.code ?? `HTTP_${status}`,
      message: body.message,
      retryAfterSeconds,
      ambiguous: status >= 500 || status === 408,
      sha256,
    };
  }
  // All other 4xx errors (400, 403, 404, 409, 413, 415, 422) are permanent: stop retrying cleanly.
  return {
    ok: false,
    kind: 'permanent',
    code: body.code ?? `HTTP_${status}`,
    message: body.message,
    retryAfterSeconds: null,
    ambiguous: false,
    sha256,
  };
}

async function resolvePhotoBytes(
  item: QueuedSiteLogPhotoItem,
  memoryBytes: Uint8Array | null,
  blobPort: ReceiptBlobPort,
): Promise<
  | { ok: true; bytes: Uint8Array; mimeType: CachedSiteLogPhotoAllowedMime }
  | { ok: false; code: string }
> {
  let bytes: Uint8Array;
  if (memoryBytes && memoryBytes.byteLength > 0) {
    bytes = memoryBytes;
  } else {
    if (!item.uri || !isSafeLocalReceiptUri(item.uri)) {
      return { ok: false, code: 'LOCAL_FILE_MISSING' };
    }
    try {
      bytes = await blobPort.readBytes(item.uri);
    } catch {
      return { ok: false, code: 'LOCAL_FILE_UNREADABLE' };
    }
  }
  if (bytes.byteLength === 0) return { ok: false, code: 'EMPTY_FILE' };
  if (bytes.byteLength > MAX_SITE_LOG_PHOTO_UPLOAD_BYTES) return { ok: false, code: 'TOO_LARGE' };
  const sniffed = sniffReceiptBytes(bytes);
  if (!sniffed || !ALLOWED_MIME_SET.has(sniffed)) {
    return { ok: false, code: 'UNSUPPORTED_FILE_TYPE' };
  }
  return { ok: true, bytes, mimeType: sniffed as CachedSiteLogPhotoAllowedMime };
}

const CANONICAL_MIME_EXT: Record<CachedSiteLogPhotoAllowedMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/**
 * Produces an HTTP-header-safe ASCII filename for `x-file-name` with a per-queue-item token
 * (`<base>-<itemToken>.<ext>`) matching the server's canonical extension rules. Prevents
 * Fetch ByteString failures on Vietnamese/Unicode filenames and prevents ambiguous retry
 * reconciliation from colliding across two distinct queued photos with the same original name.
 */
export function buildSiteLogUploadHeaderFilename(
  rawFilename: string,
  contentType: CachedSiteLogPhotoAllowedMime,
  itemId: string,
): string {
  const canonicalExt = CANONICAL_MIME_EXT[contentType] ?? 'jpg';
  const ascii = sanitizeHeaderFilename(rawFilename);
  const dot = ascii.lastIndexOf('.');
  const strippedBase = (dot > 0 ? ascii.slice(0, dot) : ascii).replace(/\.+$/g, '').trim();
  const token = itemId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'item';
  const suffix = `-${token}`;
  const maxBaseLen = 100 - suffix.length - canonicalExt.length - 1;
  let base = (strippedBase || 'anh-cong-truong').slice(0, Math.max(1, maxBaseLen)).replace(/\.+$/g, '');
  if (!base) base = 'anh-cong-truong';
  if (!base.toLowerCase().endsWith(suffix)) {
    base = `${base}${suffix}`;
  }
  return `${base}.${canonicalExt}`;
}

export interface SiteLogPhotoReconcileContext {
  uploadedBy: string;
  filename: string;
  photoKind: CachedSiteLogPhotoKind;
  contentType: CachedSiteLogPhotoAllowedMime;
  caption: string;
  minCreatedAtMs: number;
  maxSizeBytes: number;
}

export function findMatchingSiteLogPhoto(
  photos: readonly CachedSiteLogPhotoItem[],
  sha256: string,
  sizeBytes: number,
  fallbackContext?: SiteLogPhotoReconcileContext,
): CachedSiteLogPhotoItem | null {
  const norm = sha256.trim().toLowerCase();
  if (fallbackContext) {
    // When reconciling a specific queued item, require per-item upload identity (uploader +
    // tokenized header filename + MIME + kind + caption) so re-uploading the exact same
    // metadata-free image with a different kind or caption never falsely matches an older photo.
    const expectedName = fallbackContext.filename.trim();
    const expectedCaption = fallbackContext.caption.trim();
    const expectedUser = fallbackContext.uploadedBy.trim().toLowerCase();
    for (const photo of photos) {
      if (photo.uploadedBy.trim().toLowerCase() !== expectedUser) continue;
      if (photo.filename.trim() !== expectedName) continue;
      if (photo.photoKind !== fallbackContext.photoKind) continue;
      if (photo.contentType !== fallbackContext.contentType) continue;
      if (photo.caption.trim() !== expectedCaption) continue;
      const exactContentMatch =
        Boolean(norm) &&
        Number.isFinite(sizeBytes) &&
        sizeBytes > 0 &&
        photo.sha256.toLowerCase() === norm &&
        photo.sizeBytes === sizeBytes;
      if (exactContentMatch) {
        return photo;
      }
      // Server strips EXIF/GPS/XMP metadata before hashing (potentially keeping a minimal 1-tag
      // orientation segment). When raw bytes contained removable metadata, accept bounded size
      // and timestamp for the matching tokenized filename + metadata.
      if (photo.sizeBytes <= 0 || photo.sizeBytes > fallbackContext.maxSizeBytes + 256) continue;
      const createdMs = Date.parse(photo.createdAt);
      if (Number.isFinite(createdMs) && createdMs < fallbackContext.minCreatedAtMs - 60_000) {
        continue;
      }
      return photo;
    }
    return null;
  }

  if (norm && Number.isFinite(sizeBytes) && sizeBytes > 0) {
    for (const photo of photos) {
      if (photo.sha256.toLowerCase() === norm && photo.sizeBytes === sizeBytes) {
        return photo;
      }
    }
  }
  return null;
}

/**
 * Uploads one queued site log photo to `POST /api/projects/:projectId/site-logs/:logId/photos`
 * with Bearer + org headers (zero query tokens). Server strips EXIF/GPS/XMP while keeping orientation.
 */
export async function uploadSingleSiteLogPhoto(
  deps: SiteLogPhotoUploadDeps,
  input: {
    scope: TeamworkQueueScope;
    item: QueuedSiteLogPhotoItem;
    memoryBytes: Uint8Array | null;
  },
): Promise<SingleSiteLogPhotoUploadOutcome> {
  const origin = normalizeServerUrl(input.scope.serverUrl);
  if (!origin) {
    return {
      ok: false,
      kind: 'permanent',
      code: 'INVALID_SERVER',
      message: null,
      retryAfterSeconds: null,
      ambiguous: false,
    };
  }

  let token: string | null;
  try {
    token = await deps.getAccessToken();
  } catch {
    return {
      ok: false,
      kind: 'transient',
      code: 'NO_TOKEN',
      message: null,
      retryAfterSeconds: null,
      ambiguous: false,
    };
  }
  if (!token) {
    return {
      ok: false,
      kind: 'transient',
      code: 'NO_TOKEN',
      message: null,
      retryAfterSeconds: null,
      ambiguous: false,
    };
  }

  const loaded = await resolvePhotoBytes(input.item, input.memoryBytes, deps.blobPort);
  if (!loaded.ok) {
    return {
      ok: false,
      kind: 'permanent',
      code: loaded.code,
      message: null,
      retryAfterSeconds: null,
      ambiguous: false,
    };
  }

  const sha256 = await computeBytesSha256Hex(deps.crypto, loaded.bytes);
  const expectedSha256 = input.item.sha256?.trim().toLowerCase() ?? '';
  if (expectedSha256 && sha256.toLowerCase() !== expectedSha256) {
    return {
      ok: false,
      kind: 'permanent',
      code: 'LOCAL_FILE_INTEGRITY_MISMATCH',
      message: null,
      retryAfterSeconds: null,
      ambiguous: false,
    };
  }
  const uploadHeaderFilename = buildSiteLogUploadHeaderFilename(
    input.item.filename,
    loaded.mimeType,
    input.item.id,
  );

  if (input.item.ambiguousUpload) {
    try {
      const rpcClient = deps.createClient(origin, input.scope.orgSlug, token);
      const detail = await rpcClient.projects.siteLogs.get({
        projectId: input.item.projectId,
        siteLogId: input.item.siteLogId,
      });
      const existing = findMatchingSiteLogPhoto(
        detail.siteLog.photos,
        sha256,
        loaded.bytes.byteLength,
        {
          uploadedBy: input.scope.userId,
          filename: uploadHeaderFilename,
          photoKind: input.item.photoKind,
          contentType: loaded.mimeType,
          caption: input.item.caption,
          minCreatedAtMs: input.item.createdAt,
          maxSizeBytes: loaded.bytes.byteLength,
        },
      );
      if (existing) {
        return {
          ok: true,
          photo: existing,
          reconciledDuplicate: true,
          sha256,
        };
      }
      if (detail.siteLog.photos.length >= MAX_SITE_LOG_PHOTOS_PER_LOG) {
        return {
          ok: false,
          kind: 'permanent',
          code: 'PROJECT_SITE_LOG_PHOTO_LIMIT',
          message: null,
          retryAfterSeconds: null,
          ambiguous: false,
          sha256,
        };
      }
    } catch (error) {
      if (isMfaRequired(error) || isStepUpRequired(error)) {
        deps.onKernelError?.(error);
        return {
          ok: false,
          kind: 'mfa',
          code: 'MFA_REQUIRED',
          message: null,
          retryAfterSeconds: null,
          ambiguous: input.item.ambiguousUpload,
          sha256,
        };
      }
      if (isUnauthenticated(error) || isOrgAccessRevoked(error)) {
        deps.onKernelError?.(error);
        return {
          ok: false,
          kind: 'auth',
          code: 'UNAUTHORIZED',
          message: null,
          retryAfterSeconds: null,
          ambiguous: input.item.ambiguousUpload,
          sha256,
        };
      }
      const { code, status, message } = readErrorCodeAndStatus(error);
      const isPermanent =
        status === 400 ||
        status === 403 ||
        status === 404 ||
        status === 409 ||
        code === 'FORBIDDEN' ||
        code === 'PROJECT_SITE_LOG_NOT_FOUND' ||
        code === 'PROJECT_ARCHIVED' ||
        code === 'MODULE_OFF' ||
        code === 'MODULE_DISABLED';
      if (isPermanent || input.item.ambiguousUpload) {
        return {
          ok: false,
          kind: isPermanent ? 'permanent' : 'transient',
          code:
            code ??
            (isLikelyNetworkError(error)
              ? 'NETWORK_ERROR'
              : status
                ? `HTTP_${status}`
                : 'RECONCILE_FAILED'),
          message: message || null,
          retryAfterSeconds: null,
          ambiguous: isPermanent ? false : input.item.ambiguousUpload,
          sha256,
        };
      }
    }
  }

  const uploadUrl = `${origin}/api/projects/${encodeURIComponent(input.item.projectId)}/site-logs/${encodeURIComponent(input.item.siteLogId)}/photos`;
  const headers: Record<string, string> = {
    ...requestHeaders(token, input.scope.orgSlug),
    'content-type': loaded.mimeType,
    'x-file-name': uploadHeaderFilename,
    'x-site-log-photo-kind': input.item.photoKind,
    'x-site-log-portal-visible': input.item.portalVisible ? 'true' : 'false',
  };
  const trimmedCaption = input.item.caption.trim();
  if (trimmedCaption) {
    headers['x-site-log-caption'] = encodeURIComponent(trimmedCaption);
  }

  // Send raw Uint8Array bytes directly with explicit metadata headers (natively supported by
  // apps/kernel/src/project-attachments.ts) to avoid React Native BlobManager failures on
  // Uint8Array Blob construction.
  const bodyCopy = new Uint8Array(loaded.bytes.byteLength);
  bodyCopy.set(loaded.bytes);

  let response: Response;
  try {
    response = await deps.fetchFn(uploadUrl, {
      method: 'POST',
      headers,
      body: bodyCopy,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch (error) {
    return {
      ok: false,
      kind: 'transient',
      code: isLikelyNetworkError(error) ? 'NETWORK_ERROR' : 'REQUEST_ERROR',
      message: null,
      retryAfterSeconds: null,
      ambiguous: true,
      sha256,
    };
  }

  if (!response.ok) {
    const body = await parseErrorBody(response);
    return classifyUploadHttpError(
      response.status,
      body,
      parseRetryAfterSeconds(response),
      sha256,
      deps.onKernelError,
    );
  }

  const parsed = parseUploadedPhotoResponse(await response.json().catch(() => null));
  if (!parsed) {
    return {
      ok: false,
      kind: 'transient',
      code: 'INVALID_RESPONSE',
      message: null,
      retryAfterSeconds: null,
      ambiguous: true,
      sha256,
    };
  }

  return {
    ok: true,
    photo: parsed,
    reconciledDuplicate: false,
    sha256,
  };
}

export function createSiteLogPhotoUploadController(
  deps: SiteLogPhotoControllerDeps,
): SiteLogPhotoUploadController {
  const listeners = new Set<() => void>();
  const uploadedListeners = new Set<(event: SiteLogPhotoUploadedEvent) => void>();
  const activeDrains = new Map<string, Promise<SiteLogPhotoDrainResult>>();
  const pausedReasonByScope = new Map<string, 'auth' | 'mfa'>();
  const pendingRedrain = new Map<
    string,
    { force: boolean; includeRetryableFailed: boolean; retryItemIds: Set<string> }
  >();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function emitUploaded(event: SiteLogPhotoUploadedEvent): void {
    for (const listener of uploadedListeners) listener(event);
  }

  function scopeKey(scope: { serverUrl: string; orgId: string; userId: string }): string {
    return `${scope.serverUrl.trim()}|${scope.orgId.trim()}|${scope.userId.trim()}`;
  }

  function isActive(scope: TeamworkQueueScope, expectedEpoch: number): boolean {
    if (deps.store.epoch() !== expectedEpoch) return false;
    if (deps.isScopeActive && !deps.isScopeActive(scope)) return false;
    return true;
  }

  function writeGuard(scope: TeamworkQueueScope, expectedEpoch: number): QueueWriteGuard {
    return {
      expectedEpoch,
      isScopeStillActive: () => isActive(scope, expectedEpoch),
    };
  }

  async function recoverOrphanedUploads(
    scope: TeamworkQueueScope,
    startEpoch: number,
    options?: { allowWhenDrainOwned?: boolean },
  ): Promise<{ items: QueuedSiteLogPhotoItem[]; recovered: boolean }> {
    const key = scopeKey(scope);
    const allowWhenDrainOwned = options?.allowWhenDrainOwned === true;
    if ((!allowWhenDrainOwned && activeDrains.has(key)) || !isActive(scope, startEpoch)) {
      const items = await deps.store.load(scope);
      return { items, recovered: false };
    }
    const res = await deps.store.update<boolean>(
      scope,
      (current) => {
        if (!allowWhenDrainOwned && activeDrains.has(key)) {
          return { items: current, write: false, result: false };
        }
        if (!current.some((item) => item.status === 'uploading')) {
          return { items: current, write: false, result: false };
        }
        const nowMs = deps.now();
        const recovered = current.map((item) =>
          item.status === 'uploading'
            ? {
                ...item,
                status: 'queued' as const,
                ambiguousUpload: true,
                nextRetryAt: null,
                updatedAt: nowMs,
              }
            : item,
        );
        return { items: recovered, write: true, result: true };
      },
      writeGuard(scope, startEpoch),
    );
    if (res.saved && res.result) {
      emit();
      return { items: res.items, recovered: true };
    }
    return { items: res.items, recovered: false };
  }

  async function drainInternal(
    scope: TeamworkQueueScope,
    initialOptions?: {
      force?: boolean;
      includeRetryableFailed?: boolean;
      isOffline?: boolean;
      isReadOnly?: boolean;
    },
  ): Promise<SiteLogPhotoDrainResult> {
    const key = scopeKey(scope);
    const startEpoch = deps.store.epoch();
    const { items: initialItems } = await recoverOrphanedUploads(scope, startEpoch, {
      allowWhenDrainOwned: true,
    });

    if (!isActive(scope, startEpoch)) {
      return {
        items: [],
        uploadedCount: 0,
        reconciledCount: 0,
        failedCount: 0,
        remainingQueued: 0,
        stoppedReason: 'stale-session',
      };
    }

    if (initialOptions?.isOffline || initialOptions?.isReadOnly) {
      return {
        items: initialItems,
        uploadedCount: 0,
        reconciledCount: 0,
        failedCount: 0,
        remainingQueued: initialItems.filter((i) => i.status === 'queued').length,
        stoppedReason: 'offline',
      };
    }

    if (initialOptions?.force) {
      pausedReasonByScope.delete(key);
    } else {
      const paused = pausedReasonByScope.get(key);
      if (paused) {
        return {
          items: initialItems,
          uploadedCount: 0,
          reconciledCount: 0,
          failedCount: 0,
          remainingQueued: initialItems.filter((i) => i.status === 'queued').length,
          stoppedReason: paused,
        };
      }
    }

    let uploadedCount = 0;
    let reconciledCount = 0;
    let failedCount = 0;
    let stoppedReason: SiteLogPhotoDrainResult['stoppedReason'] = 'completed';
    const attemptedIds = new Set<string>();
    let forcePass = initialOptions?.force === true;
    let includeRetryableFailedPass = initialOptions?.includeRetryableFailed === true;

    for (let pass = 0; pass < MAX_DRAIN_PASSES; pass += 1) {
      const pendingBeforePass = pendingRedrain.get(key);
      pendingRedrain.delete(key);
      if (pendingBeforePass) {
        if (pendingBeforePass.force) {
          forcePass = true;
          pausedReasonByScope.delete(key);
        }
        if (pendingBeforePass.includeRetryableFailed) {
          includeRetryableFailedPass = true;
        }
        for (const retryId of pendingBeforePass.retryItemIds) {
          attemptedIds.delete(retryId);
        }
      }
      const snapshot = await deps.store.load(scope);
      if (!isActive(scope, startEpoch)) {
        stoppedReason = 'stale-session';
        break;
      }

      const candidateIds = snapshot
        .filter((item) => {
          if (attemptedIds.has(item.id)) return false;
          if (item.status === 'failed') {
            return (forcePass || includeRetryableFailedPass) && item.retryable;
          }
          if (item.status !== 'queued') return false;
          if (forcePass) return true;
          return item.nextRetryAt === null || item.nextRetryAt <= deps.now();
        })
        .map((item) => item.id);

      for (const itemId of candidateIds) {
        if (!isActive(scope, startEpoch)) {
          stoppedReason = 'stale-session';
          break;
        }
        attemptedIds.add(itemId);

        const markRes = await deps.store.update<QueuedSiteLogPhotoItem | null>(
          scope,
          (current) => {
            const target = current.find((i) => i.id === itemId);
            if (
              !target ||
              (target.status !== 'queued' &&
                !((forcePass || includeRetryableFailedPass) && target.status === 'failed' && target.retryable))
            ) {
              return { items: current, write: false, result: null };
            }
            const nextItem: QueuedSiteLogPhotoItem = {
              ...target,
              status: 'uploading',
              updatedAt: deps.now(),
            };
            return {
              items: current.map((i) => (i.id === itemId ? nextItem : i)),
              write: true,
              result: nextItem,
            };
          },
          writeGuard(scope, startEpoch),
        );
        if (!markRes.result) continue;
        if (!markRes.saved) {
          stoppedReason = 'stale-session';
          break;
        }
        emit();

        const uploadingItem = markRes.result;
        const memBytes = deps.store.getMemoryBytes(scope, itemId);
        let outcome: SingleSiteLogPhotoUploadOutcome;
        try {
          outcome = await uploadSingleSiteLogPhoto(deps, {
            scope,
            item: uploadingItem,
            memoryBytes: memBytes,
          });
        } catch {
          outcome = {
            ok: false,
            kind: 'transient',
            code: 'UNEXPECTED_ERROR',
            message: null,
            retryAfterSeconds: null,
            ambiguous: true,
          };
        }

        if (!isActive(scope, startEpoch)) {
          stoppedReason = 'stale-session';
          break;
        }

        const nowMs = deps.now();
        const applyRes = await deps.store.update<
          'uploaded' | 'auth' | 'mfa' | 'permanent' | 'transient' | 'missing'
        >(
          scope,
          (current) => {
            const latest = current.find((i) => i.id === itemId);
            if (!latest) return { items: current, write: false, result: 'missing' };

            if (outcome.ok) {
              return {
                items: current.filter((i) => i.id !== itemId),
                write: true,
                result: 'uploaded',
              };
            }

            if (outcome.kind === 'auth' || outcome.kind === 'mfa') {
              const pausedItem: QueuedSiteLogPhotoItem = {
                ...latest,
                status: 'queued',
                sha256: outcome.sha256 ?? latest.sha256,
                ambiguousUpload: latest.ambiguousUpload || outcome.ambiguous,
                nextRetryAt: null,
                lastErrorCode: outcome.code,
                lastErrorMessage: outcome.message,
                updatedAt: nowMs,
              };
              return {
                items: current.map((i) => (i.id === itemId ? pausedItem : i)),
                write: true,
                result: outcome.kind,
              };
            }

            if (outcome.kind === 'permanent') {
              const failedItem: QueuedSiteLogPhotoItem = {
                ...latest,
                status: 'failed',
                retryable: false,
                attempts: latest.attempts + 1,
                nextRetryAt: null,
                sha256: outcome.sha256 ?? latest.sha256,
                ambiguousUpload: false,
                lastErrorCode: outcome.code,
                lastErrorMessage: outcome.message,
                updatedAt: nowMs,
              };
              return {
                items: current.map((i) => (i.id === itemId ? failedItem : i)),
                write: true,
                result: 'permanent',
              };
            }

            const nextAttempts = latest.attempts + 1;
            const isConnectivityLoss =
              outcome.code === 'NETWORK_ERROR' || outcome.code === 'NO_TOKEN';
            const exhausted =
              !isConnectivityLoss && nextAttempts >= MAX_SITE_LOG_PHOTO_AUTO_RETRIES;
            const backoffMs = computeSiteLogPhotoBackoffMs(nextAttempts, outcome.retryAfterSeconds);
            const transientItem: QueuedSiteLogPhotoItem = {
              ...latest,
              status: exhausted ? 'failed' : 'queued',
              retryable: true,
              attempts: nextAttempts,
              nextRetryAt: exhausted ? null : nowMs + backoffMs,
              sha256: outcome.sha256 ?? latest.sha256,
              ambiguousUpload: latest.ambiguousUpload || outcome.ambiguous,
              lastErrorCode: outcome.code,
              lastErrorMessage: outcome.message,
              updatedAt: nowMs,
            };
            return {
              items: current.map((i) => (i.id === itemId ? transientItem : i)),
              write: true,
              result: 'transient',
            };
          },
          writeGuard(scope, startEpoch),
        );

        if (!applyRes.saved) {
          stoppedReason = 'stale-session';
          break;
        }
        emit();

        if ((applyRes.result === 'uploaded' || applyRes.result === 'missing') && outcome.ok) {
          deps.store.deleteMemoryBytes(scope, itemId);
          if (outcome.reconciledDuplicate) {
            reconciledCount += 1;
          } else {
            uploadedCount += 1;
          }
          emitUploaded({
            projectId: uploadingItem.projectId,
            siteLogId: uploadingItem.siteLogId,
            photo: outcome.photo,
            reconciledDuplicate: outcome.reconciledDuplicate,
          });
        } else if (applyRes.result === 'auth') {
          stoppedReason = 'auth';
          pausedReasonByScope.set(key, 'auth');
          emit();
          break;
        } else if (applyRes.result === 'mfa') {
          stoppedReason = 'mfa';
          pausedReasonByScope.set(key, 'mfa');
          emit();
          break;
        } else if (applyRes.result === 'permanent') {
          deps.store.deleteMemoryBytes(scope, itemId);
          failedCount += 1;
        } else if (applyRes.result === 'transient') {
          failedCount += 1;
        }
      }

      if (stoppedReason !== 'completed') break;
      const queuedRedrain = pendingRedrain.get(key);
      if (!queuedRedrain) break;
      for (const retryId of queuedRedrain.retryItemIds) {
        attemptedIds.delete(retryId);
      }
      forcePass = queuedRedrain.force;
      includeRetryableFailedPass = queuedRedrain.includeRetryableFailed;
    }

    const finalItems = isActive(scope, startEpoch) ? await deps.store.load(scope) : [];
    return {
      items: finalItems,
      uploadedCount,
      reconciledCount,
      failedCount,
      remainingQueued: finalItems.filter((i) => i.status === 'queued').length,
      stoppedReason,
    };
  }

  function scheduleDrain(
    scope: TeamworkQueueScope,
    options?: {
      force?: boolean;
      includeRetryableFailed?: boolean;
      isOffline?: boolean;
      isReadOnly?: boolean;
      retryItemId?: string;
    },
  ): Promise<SiteLogPhotoDrainResult> {
    const key = scopeKey(scope);
    const existing = activeDrains.get(key);
    if (existing) {
      const prev = pendingRedrain.get(key);
      const retryItemIds = new Set(prev?.retryItemIds ?? []);
      if (options?.retryItemId) retryItemIds.add(options.retryItemId);
      pendingRedrain.set(key, {
        force: Boolean(prev?.force || options?.force),
        includeRetryableFailed: Boolean(
          prev?.includeRetryableFailed || options?.includeRetryableFailed,
        ),
        retryItemIds,
      });
      return existing;
    }
    const run = drainInternal(scope, options).finally(() => {
      activeDrains.delete(key);
      const queued = pendingRedrain.get(key);
      if (queued) {
        pendingRedrain.delete(key);
        void scheduleDrain(scope, {
          force: queued.force,
          includeRetryableFailed: queued.includeRetryableFailed,
          isOffline: options?.isOffline,
          isReadOnly: options?.isReadOnly,
        });
      }
    });
    activeDrains.set(key, run);
    return run;
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    subscribeUploaded(listener) {
      uploadedListeners.add(listener);
      return () => {
        uploadedListeners.delete(listener);
      };
    },

    getPausedReason(scope) {
      return pausedReasonByScope.get(scopeKey(scope)) ?? null;
    },

    async load(scope) {
      const startEpoch = deps.store.epoch();
      const { items } = await recoverOrphanedUploads(scope, startEpoch);
      return items;
    },

    peekPendingCount(scope) {
      return deps.store.peekPendingCount(scope);
    },

    async enqueue(scope, input, options) {
      const startEpoch = deps.store.epoch();
      if (!isActive(scope, startEpoch)) {
        return { ok: false, reason: 'stale_epoch' };
      }

      const validated = validateSiteLogPhotoAsset(input.asset);
      if (!validated.ok) {
        return { ok: false, reason: validated.reason };
      }

      let resolvedBytes = validated.value.bytes;
      if (!resolvedBytes && validated.value.uri) {
        try {
          const read = await deps.blobPort.readBytes(validated.value.uri);
          const revalidated = validateSiteLogPhotoAsset({
            ...input.asset,
            bytes: read,
            sizeBytes: read.byteLength,
          });
          if (!revalidated.ok) {
            return { ok: false, reason: revalidated.reason };
          }
          resolvedBytes = read;
        } catch {
          return { ok: false, reason: 'invalid_source' };
        }
      }

      let sha256: string | null = null;
      if (resolvedBytes) {
        sha256 = await computeBytesSha256Hex(deps.crypto, resolvedBytes);
      }

      if (!isActive(scope, startEpoch)) {
        return { ok: false, reason: 'stale_epoch' };
      }

      const stored = await deps.store.enqueue(
        scope,
        {
          projectId: input.projectId,
          siteLogId: input.siteLogId,
          photoKind: input.photoKind,
          caption: input.caption,
          portalVisible: input.portalVisible,
          filename: validated.value.filename,
          mimeType: validated.value.mimeType,
          sizeBytes: resolvedBytes ? resolvedBytes.byteLength : validated.value.sizeBytes,
          uri: validated.value.uri,
          sha256,
          existingServerPhotoCount: input.existingServerPhotoCount,
        },
        { crypto: deps.crypto, now: deps.now },
        writeGuard(scope, startEpoch),
      );

      if (!stored.ok) {
        return { ok: false, reason: stored.reason };
      }

      // Only retain raw bytes in memory when no local URI exists; URI-backed files are read on demand
      // during drain so queuing up to 20 x 10 MiB photos never pins hundreds of MiB in JS heap.
      // When a capture deduplicates against an existing URI-less item whose in-memory bytes were lost
      // (for example after an app restart), refresh the memory bytes so a subsequent drain can upload
      // it, unless the existing item is permanently failed and cannot drain.
      const canRetainInMemory =
        stored.item.status !== 'failed' || stored.item.retryable;
      if (
        resolvedBytes &&
        isActive(scope, startEpoch) &&
        !stored.item.uri &&
        canRetainInMemory &&
        (!stored.deduplicated || !deps.store.getMemoryBytes(scope, stored.item.id))
      ) {
        deps.store.putMemoryBytes(scope, stored.item.id, resolvedBytes);
      }
      emit();

      if (options?.autoDrain !== false && !options?.isOffline && !options?.isReadOnly) {
        void this.drain(scope, {
          isOffline: options?.isOffline,
          isReadOnly: options?.isReadOnly,
        });
      }

      return {
        ok: true,
        item: stored.item,
        items: stored.items,
        deduplicated: stored.deduplicated,
      };
    },

    drain(scope, options) {
      return scheduleDrain(scope, options);
    },

    async retryItem(scope, itemId, options) {
      const startEpoch = deps.store.epoch();
      const res = await deps.store.update<boolean>(
        scope,
        (current) => {
          const target = current.find((i) => i.id === itemId);
          if (!target || (target.status === 'failed' && !target.retryable)) {
            return { items: current, write: false, result: false };
          }
          const updated: QueuedSiteLogPhotoItem = {
            ...target,
            status: 'queued',
            attempts: 0,
            nextRetryAt: null,
            lastErrorCode: null,
            lastErrorMessage: null,
            updatedAt: deps.now(),
          };
          return {
            items: current.map((i) => (i.id === itemId ? updated : i)),
            write: true,
            result: true,
          };
        },
        writeGuard(scope, startEpoch),
      );
      if (res.saved && res.result) {
        emit();
        if (!options?.isOffline && !options?.isReadOnly) {
          const drained = await scheduleDrain(scope, {
            force: true,
            isOffline: options?.isOffline,
            isReadOnly: options?.isReadOnly,
            retryItemId: itemId,
          });
          return drained.items;
        }
      }
      return res.items;
    },

    async removeItem(scope, itemId) {
      const startEpoch = deps.store.epoch();
      const items = await deps.store.remove(scope, itemId, writeGuard(scope, startEpoch));
      emit();
      return items;
    },

    async clearScope(scope) {
      const key = scopeKey(scope);
      pendingRedrain.delete(key);
      pausedReasonByScope.delete(key);
      await deps.store.clearScope(scope);
      emit();
    },

    async clearAll() {
      pendingRedrain.clear();
      pausedReasonByScope.clear();
      await deps.store.clear();
      emit();
    },
  };
}

/**
 * Watches the pending site-log photo count for a `(serverUrl, orgSlug, userId)` scope
 * and returns a cleanup callback. Used by AccountPrivacyScreen to keep the disconnect
 * warning badge live without coupling to controller listener naming.
 */
export function watchSiteLogPhotoQueuePendingCount(
  controller: Pick<SiteLogPhotoUploadController, 'peekPendingCount' | 'subscribe'>,
  scope: { serverUrl: string; orgSlug: string; userId: string },
  onCount: (count: number) => void,
): () => void {
  let cancelled = false;
  const refresh = () => {
    void controller
      .peekPendingCount(scope)
      .then((count) => {
        if (!cancelled) onCount(count);
      })
      .catch(() => {
        if (!cancelled) onCount(0);
      });
  };
  refresh();
  const stop = controller.subscribe(refresh);
  return () => {
    cancelled = true;
    stop();
  };
}
