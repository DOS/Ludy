// SPDX-License-Identifier: AGPL-3.0-only
// Mobile receipt & invoice upload client and idempotent drain controller (issues #4887, #5636).
// Uses ONLY existing server endpoints (POST /api/files, POST /api/files/uploads, POST /api/files/uploads/:id/complete,
// GET /api/config, and read-only oRPC files.batch) with zero new write paths.

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  requestHeaders,
  type LudyClient,
} from '@ludy/client';
import type { CryptoPort } from '../../auth/pkce.ts';
import { normalizeServerUrl } from '../../config.ts';
import { isSafeLocalReceiptUri, type CapturedReceiptAsset, type ReceiptBlobPort } from '../../platform/media.ts';
import { createIdempotencyKey } from '../approvals/format.ts';
import { isLikelyNetworkError } from '../approvals/model.ts';
import {
  MAX_AUTO_RETRY_ATTEMPTS,
  MAX_QUEUED_ITEMS,
  computeRetryBackoffMs,
  deriveCaptureIdempotencyKey,
  type CaptureExtractionStatus,
  type CaptureQueueStore,
  type CaptureScope,
  type QueuedReceiptItem,
} from './queue.ts';
import {
  DIRECT_RECEIPT_UPLOAD_MAX_BYTES,
  MAX_RECEIPT_UPLOAD_BYTES,
  sniffReceiptBytes,
  validateReceiptCapture,
  type ReceiptValidationErrorCode,
} from './validation.ts';

export interface CaptureServerConfig {
  uploads: 'direct' | 'presigned';
  aiEnabled: boolean;
}

const CONFIG_TTL_MS = 60_000;
const configCache = new Map<string, { value: CaptureServerConfig; fetchedAt: number }>();

export function clearCaptureConfigCache(): void {
  configCache.clear();
}

export async function fetchCaptureServerConfig(
  serverUrl: string,
  deps?: { fetchFn?: typeof fetch; forceRefresh?: boolean; now?: () => number },
): Promise<CaptureServerConfig> {
  const origin = normalizeServerUrl(serverUrl);
  if (!origin) return { uploads: 'direct', aiEnabled: false };
  const nowMs = (deps?.now ?? (() => Date.now()))();
  const cached = configCache.get(origin);
  if (!deps?.forceRefresh && cached && nowMs - cached.fetchedAt < CONFIG_TTL_MS) {
    return cached.value;
  }
  const fetchFn: typeof fetch = deps?.fetchFn ?? ((input, init) => fetch(input, init));
  try {
    const response = await fetchFn(`${origin}/api/config`, {
      method: 'GET',
      headers: { accept: 'application/json' },
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok) return { uploads: 'direct', aiEnabled: false };
    const raw: unknown = await response.json();
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    const value: CaptureServerConfig = {
      uploads: obj?.['uploads'] === 'presigned' ? 'presigned' : 'direct',
      aiEnabled: obj?.['aiEnabled'] === true,
    };
    configCache.set(origin, { value, fetchedAt: nowMs });
    return value;
  } catch {
    return { uploads: 'direct', aiEnabled: false };
  }
}

export type UploadFailureKind = 'auth' | 'mfa' | 'transient' | 'permanent';

export type ReceiptUploadOutcome =
  | { ok: true; fileId: string; duplicate: boolean }
  | {
      ok: false;
      kind: UploadFailureKind;
      code: string | null;
      message: string | null;
      retryAfterSeconds: number | null;
    };

export interface ReceiptUploadDeps {
  fetchFn: typeof fetch;
  getAccessToken: () => Promise<string | null>;
  blobPort: ReceiptBlobPort;
  now: () => number;
  onKernelError?: (error: unknown) => void;
  /** Optional override for /api/config lookup (defaults to fetchCaptureServerConfig). */
  getServerConfig?: (serverUrl: string) => Promise<CaptureServerConfig>;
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
    const code = typeof obj['code'] === 'string' && obj['code'].trim() ? obj['code'].trim() : null;
    const detail =
      typeof obj['detail'] === 'string' && obj['detail'].trim()
        ? obj['detail'].trim()
        : typeof obj['message'] === 'string' && obj['message'].trim()
          ? obj['message'].trim()
          : typeof obj['title'] === 'string' && obj['title'].trim()
            ? obj['title'].trim()
            : null;
    return { code, message: detail };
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

function isSafePresignedUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  const local = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) return false;
  if (parsed.username !== '' || parsed.password !== '' || parsed.hash !== '') return false;
  return true;
}

function classifyHttpError(
  status: number,
  body: ParsedProblemBody,
  retryAfterSeconds: number | null,
  onKernelError?: (error: unknown) => void,
): Extract<ReceiptUploadOutcome, { ok: false }> {
  const synthetic = { status, code: body.code ?? undefined, message: body.message ?? undefined };
  if (isMfaRequired(synthetic) || isStepUpRequired(synthetic)) {
    return { ok: false, kind: 'mfa', code: body.code, message: body.message, retryAfterSeconds: null };
  }
  if (isUnauthenticated(synthetic) || isOrgAccessRevoked(synthetic)) {
    onKernelError?.(synthetic);
    return { ok: false, kind: 'auth', code: body.code, message: body.message, retryAfterSeconds: null };
  }
  if (status === 429 || status === 503 || status >= 500 || status === 408) {
    return {
      ok: false,
      kind: 'transient',
      code: body.code ?? `HTTP_${status}`,
      message: body.message,
      retryAfterSeconds,
    };
  }
  return {
    ok: false,
    kind: 'permanent',
    code: body.code ?? `HTTP_${status}`,
    message: body.message,
    retryAfterSeconds: null,
  };
}

function bytesToBlob(bytes: Uint8Array, mimeType: string): Blob {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy], { type: mimeType });
}

interface UploadResultPayload {
  fileId: string;
  duplicate: boolean;
}

function parseSingleUploadedFile(raw: unknown): UploadResultPayload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['fileId'] === 'string' && obj['fileId'].trim().length > 0) {
    return { fileId: obj['fileId'].trim(), duplicate: obj['duplicate'] === true };
  }
  const files = obj['files'];
  if (Array.isArray(files) && files.length > 0) {
    const first = files[0];
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      const f = first as Record<string, unknown>;
      if (typeof f['fileId'] === 'string' && f['fileId'].trim().length > 0) {
        return { fileId: f['fileId'].trim(), duplicate: f['duplicate'] === true };
      }
    }
  }
  return null;
}

async function resolveItemBytes(
  item: QueuedReceiptItem,
  memoryBytes: Uint8Array | null,
  blobPort: ReceiptBlobPort,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; code: string }> {
  if (memoryBytes && memoryBytes.byteLength > 0) {
    return { ok: true, bytes: memoryBytes };
  }
  if (!item.uri || !isSafeLocalReceiptUri(item.uri)) {
    return { ok: false, code: 'LOCAL_FILE_MISSING' };
  }
  try {
    const bytes = await blobPort.readBytes(item.uri);
    if (bytes.byteLength === 0) return { ok: false, code: 'EMPTY_FILE' };
    if (bytes.byteLength > MAX_RECEIPT_UPLOAD_BYTES) return { ok: false, code: 'TOO_LARGE' };
    if (!sniffReceiptBytes(bytes)) return { ok: false, code: 'UNSUPPORTED_TYPE' };
    return { ok: true, bytes };
  } catch {
    return { ok: false, code: 'LOCAL_FILE_UNREADABLE' };
  }
}

async function uploadDirect(params: {
  origin: string;
  headers: Record<string, string>;
  item: QueuedReceiptItem;
  bytes: Uint8Array;
  fetchFn: typeof fetch;
  onKernelError?: (error: unknown) => void;
}): Promise<ReceiptUploadOutcome | { retryWithStaged: true }> {
  const form = new FormData();
  form.append('purpose', 'document');
  if (params.item.legalEntityId) form.append('legalEntityId', params.item.legalEntityId);
  form.append('file', bytesToBlob(params.bytes, params.item.mimeType), params.item.filename);

  let response: Response;
  try {
    response = await params.fetchFn(`${params.origin}/api/files`, {
      method: 'POST',
      headers: params.headers,
      body: form,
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
    };
  }

  if (!response.ok) {
    const body = await parseErrorBody(response);
    if (
      response.status === 413 &&
      (body.code === 'STAGED_UPLOAD_REQUIRED' ||
        (body.code === 'TOO_LARGE' && Boolean(body.message?.includes('/api/files/uploads'))))
    ) {
      return { retryWithStaged: true };
    }
    return classifyHttpError(response.status, body, parseRetryAfterSeconds(response), params.onKernelError);
  }

  const parsed = parseSingleUploadedFile(await response.json().catch(() => null));
  if (!parsed) {
    return { ok: false, kind: 'transient', code: 'INVALID_RESPONSE', message: null, retryAfterSeconds: null };
  }
  return { ok: true, fileId: parsed.fileId, duplicate: parsed.duplicate };
}

async function uploadStaged(params: {
  origin: string;
  headers: Record<string, string>;
  item: QueuedReceiptItem;
  bytes: Uint8Array;
  fetchFn: typeof fetch;
  onKernelError?: (error: unknown) => void;
}): Promise<ReceiptUploadOutcome> {
  // Step 1: Request a single-use presigned upload grant from the kernel.
  let grantRes: Response;
  try {
    grantRes = await params.fetchFn(`${params.origin}/api/files/uploads`, {
      method: 'POST',
      headers: { ...params.headers, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ purpose: 'document' }),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch {
    return { ok: false, kind: 'transient', code: 'NETWORK_ERROR', message: null, retryAfterSeconds: null };
  }

  if (!grantRes.ok) {
    const body = await parseErrorBody(grantRes);
    return classifyHttpError(grantRes.status, body, parseRetryAfterSeconds(grantRes), params.onKernelError);
  }

  const grantRaw: unknown = await grantRes.json().catch(() => null);
  const grantObj = grantRaw && typeof grantRaw === 'object' && !Array.isArray(grantRaw) ? (grantRaw as Record<string, unknown>) : null;
  const uploadId = typeof grantObj?.['uploadId'] === 'string' ? grantObj['uploadId'].trim() : '';
  const grantUrl = grantObj?.['url'];
  const fieldsRaw = grantObj?.['fields'];
  if (
    !uploadId ||
    !isSafePresignedUrl(grantUrl) ||
    !fieldsRaw ||
    typeof fieldsRaw !== 'object' ||
    Array.isArray(fieldsRaw)
  ) {
    return { ok: false, kind: 'transient', code: 'INVALID_GRANT', message: null, retryAfterSeconds: null };
  }

  // Step 2: Upload raw bytes directly to the bucket with NO Ludy credentials or auth headers.
  const bucketForm = new FormData();
  for (const [k, v] of Object.entries(fieldsRaw as Record<string, unknown>)) {
    if (typeof v === 'string') bucketForm.append(k, v);
  }
  // File MUST be appended last: S3 ignores fields after the file part.
  bucketForm.append('file', bytesToBlob(params.bytes, params.item.mimeType), params.item.filename);

  let bucketRes: Response;
  try {
    bucketRes = await params.fetchFn(grantUrl, {
      method: 'POST',
      body: bucketForm,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch {
    return { ok: false, kind: 'transient', code: 'STORAGE_NETWORK_ERROR', message: null, retryAfterSeconds: null };
  }

  if (!bucketRes.ok) {
    return {
      ok: false,
      kind: bucketRes.status >= 500 || bucketRes.status === 429 ? 'transient' : 'transient',
      code: `STORAGE_HTTP_${bucketRes.status}`,
      message: null,
      retryAfterSeconds: parseRetryAfterSeconds(bucketRes),
    };
  }

  // Step 3: Ask the kernel to claim, hash, verify, and ingest the staged object.
  let completeRes: Response;
  try {
    completeRes = await params.fetchFn(`${params.origin}/api/files/uploads/${encodeURIComponent(uploadId)}/complete`, {
      method: 'POST',
      headers: { ...params.headers, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        filename: params.item.filename,
        purpose: 'document',
        ...(params.item.legalEntityId ? { legalEntityId: params.item.legalEntityId } : {}),
      }),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch {
    return { ok: false, kind: 'transient', code: 'NETWORK_ERROR', message: null, retryAfterSeconds: null };
  }

  if (!completeRes.ok) {
    const body = await parseErrorBody(completeRes);
    return classifyHttpError(completeRes.status, body, parseRetryAfterSeconds(completeRes), params.onKernelError);
  }

  const parsed = parseSingleUploadedFile(await completeRes.json().catch(() => null));
  if (!parsed) {
    return { ok: false, kind: 'transient', code: 'INVALID_RESPONSE', message: null, retryAfterSeconds: null };
  }
  return { ok: true, fileId: parsed.fileId, duplicate: parsed.duplicate };
}

/**
 * Uploads one queued receipt to the kernel using existing /api/files (direct) or /api/files/uploads (staged) write paths.
 * Carries the stable client `X-Idempotency-Key` header; the server also deduplicates atomically on `(org_id, sha256)`.
 */
export async function uploadReceiptToServer(
  deps: ReceiptUploadDeps,
  input: {
    scope: CaptureScope;
    item: QueuedReceiptItem;
    memoryBytes: Uint8Array | null;
  },
): Promise<ReceiptUploadOutcome> {
  const origin = normalizeServerUrl(input.scope.serverUrl);
  if (!origin) {
    return { ok: false, kind: 'permanent', code: 'INVALID_SERVER', message: null, retryAfterSeconds: null };
  }

  const token = await deps.getAccessToken();
  if (!token) {
    return { ok: false, kind: 'transient', code: 'NO_TOKEN', message: null, retryAfterSeconds: null };
  }

  const loaded = await resolveItemBytes(input.item, input.memoryBytes, deps.blobPort);
  if (!loaded.ok) {
    return { ok: false, kind: 'permanent', code: loaded.code, message: null, retryAfterSeconds: null };
  }

  const headers: Record<string, string> = {
    ...requestHeaders(token, input.scope.orgSlug),
    'x-idempotency-key': input.item.idempotencyKey,
  };

  const getServerConfig =
    deps.getServerConfig ?? ((url: string) => fetchCaptureServerConfig(url, { fetchFn: deps.fetchFn, now: deps.now }));
  const serverConfig = await getServerConfig(origin);

  if (serverConfig.uploads === 'presigned' && loaded.bytes.byteLength > DIRECT_RECEIPT_UPLOAD_MAX_BYTES) {
    return uploadStaged({
      origin,
      headers,
      item: input.item,
      bytes: loaded.bytes,
      fetchFn: deps.fetchFn,
      onKernelError: deps.onKernelError,
    });
  }

  const direct = await uploadDirect({
    origin,
    headers,
    item: input.item,
    bytes: loaded.bytes,
    fetchFn: deps.fetchFn,
    onKernelError: deps.onKernelError,
  });

  if ('retryWithStaged' in direct) {
    return uploadStaged({
      origin,
      headers,
      item: input.item,
      bytes: loaded.bytes,
      fetchFn: deps.fetchFn,
      onKernelError: deps.onKernelError,
    });
  }

  return direct;
}

export type EnqueueReceiptResult =
  | { ok: true; item: QueuedReceiptItem; items: QueuedReceiptItem[]; deduplicated: boolean }
  | { ok: false; reason: ReceiptValidationErrorCode | 'queue_full' | 'invalid_scope' };

export interface DrainResult {
  items: QueuedReceiptItem[];
  uploadedCount: number;
  failedCount: number;
  remainingQueued: number;
  stoppedReason: 'completed' | 'offline' | 'auth' | 'mfa' | 'stale-session';
}

export interface CaptureControllerDeps extends ReceiptUploadDeps {
  store: CaptureQueueStore;
  crypto: CryptoPort;
  isScopeActive?: (scope: CaptureScope) => boolean;
}

export interface CaptureQueueController {
  subscribe(listener: () => void): () => void;
  load(scope: CaptureScope): Promise<QueuedReceiptItem[]>;
  enqueue(
    scope: CaptureScope,
    input: { asset: CapturedReceiptAsset; note?: string | null; amountHint?: string | null; legalEntityId?: string | null },
    options?: { isOffline?: boolean; isReadOnly?: boolean; autoDrain?: boolean },
  ): Promise<EnqueueReceiptResult>;
  drain(scope: CaptureScope, options?: { force?: boolean; isOffline?: boolean; isReadOnly?: boolean }): Promise<DrainResult>;
  retryItem(
    scope: CaptureScope,
    itemId: string,
    options?: { isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<QueuedReceiptItem[]>;
  removeItem(scope: CaptureScope, itemId: string): Promise<QueuedReceiptItem[]>;
  clearCompleted(scope: CaptureScope): Promise<QueuedReceiptItem[]>;
  refreshExtractionStatuses(scope: CaptureScope, client: LudyClient): Promise<QueuedReceiptItem[]>;
  clearScope(scope: { serverUrl: string; orgId: string; userId: string }): Promise<void>;
  clearAll(): Promise<void>;
}

const SETTLED_EXTRACTION_STATUSES = new Set<CaptureExtractionStatus>([
  'proposed',
  'failed',
  'duplicate',
  'expanded',
  'staged',
  'imported',
  'dismissed',
]);

export function createCaptureQueueController(deps: CaptureControllerDeps): CaptureQueueController {
  const listeners = new Set<() => void>();
  const activeDrains = new Map<string, Promise<DrainResult>>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function scopeKey(scope: { serverUrl: string; orgId: string; userId: string }): string {
    return `${scope.serverUrl}|${scope.orgId}|${scope.userId}`;
  }

  function isActive(scope: CaptureScope, expectedEpoch: number): boolean {
    if (deps.store.epoch() !== expectedEpoch) return false;
    if (deps.isScopeActive && !deps.isScopeActive(scope)) return false;
    return true;
  }

  async function persist(scope: CaptureScope, items: QueuedReceiptItem[], expectedEpoch: number): Promise<boolean> {
    const saved = await deps.store.save(scope, items, {
      expectedEpoch,
      isSessionStillActive: () => isActive(scope, expectedEpoch),
    });
    if (saved) emit();
    return saved;
  }

  async function drainInternal(
    scope: CaptureScope,
    options?: { force?: boolean; isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<DrainResult> {
    const startEpoch = deps.store.epoch();
    let items = await deps.store.load(scope);

    if (!isActive(scope, startEpoch)) {
      return { items: [], uploadedCount: 0, failedCount: 0, remainingQueued: 0, stoppedReason: 'stale-session' };
    }

    if (options?.isOffline || options?.isReadOnly) {
      const remainingQueued = items.filter((i) => i.status === 'queued').length;
      return { items, uploadedCount: 0, failedCount: 0, remainingQueued, stoppedReason: 'offline' };
    }

    let uploadedCount = 0;
    let failedCount = 0;
    let stoppedReason: DrainResult['stoppedReason'] = 'completed';

    const candidateIds = items
      .filter((item) => {
        if (item.status !== 'queued') return false;
        if (options?.force) return true;
        return item.nextRetryAt === null || item.nextRetryAt <= deps.now();
      })
      .map((item) => item.id);

    for (const itemId of candidateIds) {
      if (!isActive(scope, startEpoch)) {
        stoppedReason = 'stale-session';
        break;
      }

      // Reload latest items in case another mutation (e.g. user removed item or enqueued another) occurred.
      items = await deps.store.load(scope);
      const current = items.find((i) => i.id === itemId);
      if (!current || current.status !== 'queued') continue;

      const uploadingItem: QueuedReceiptItem = {
        ...current,
        status: 'uploading',
        updatedAt: deps.now(),
      };
      items = items.map((i) => (i.id === itemId ? uploadingItem : i));
      const markedUploading = await persist(scope, items, startEpoch);
      if (!markedUploading) {
        stoppedReason = 'stale-session';
        break;
      }

      const memBytes = deps.store.getMemoryBytes(scope, itemId);
      const outcome = await uploadReceiptToServer(deps, {
        scope,
        item: uploadingItem,
        memoryBytes: memBytes,
      });

      if (!isActive(scope, startEpoch)) {
        stoppedReason = 'stale-session';
        break;
      }

      // Reload again so concurrent enqueues are preserved when writing the outcome of this item.
      items = await deps.store.load(scope);
      const latest = items.find((i) => i.id === itemId);
      if (!latest) continue;

      const nowMs = deps.now();
      if (outcome.ok) {
        uploadedCount += 1;
        deps.store.deleteMemoryBytes(scope, itemId);
        const doneItem: QueuedReceiptItem = {
          ...latest,
          status: 'uploaded',
          nextRetryAt: null,
          retryable: false,
          lastErrorCode: null,
          lastErrorMessage: null,
          serverFileId: outcome.fileId,
          serverDuplicate: outcome.duplicate,
          extractionStatus: outcome.duplicate ? 'duplicate' : 'processing',
          updatedAt: nowMs,
        };
        items = items.map((i) => (i.id === itemId ? doneItem : i));
        await persist(scope, items, startEpoch);
        continue;
      }

      if (outcome.kind === 'auth' || outcome.kind === 'mfa') {
        const pausedItem: QueuedReceiptItem = {
          ...latest,
          status: 'queued',
          nextRetryAt: null,
          lastErrorCode: outcome.code,
          lastErrorMessage: outcome.message,
          updatedAt: nowMs,
        };
        items = items.map((i) => (i.id === itemId ? pausedItem : i));
        await persist(scope, items, startEpoch);
        stoppedReason = outcome.kind;
        break;
      }

      if (outcome.kind === 'permanent') {
        failedCount += 1;
        const permFailedItem: QueuedReceiptItem = {
          ...latest,
          status: 'failed',
          attempts: latest.attempts + 1,
          nextRetryAt: null,
          retryable: false,
          lastErrorCode: outcome.code,
          lastErrorMessage: outcome.message,
          updatedAt: nowMs,
        };
        items = items.map((i) => (i.id === itemId ? permFailedItem : i));
        await persist(scope, items, startEpoch);
        continue;
      }

      // Transient network / 5xx / 429 / 503 failure: bounded exponential backoff preserving the EXACT same idempotencyKey.
      const nextAttempts = latest.attempts + 1;
      const exhausted = nextAttempts >= MAX_AUTO_RETRY_ATTEMPTS;
      if (exhausted) failedCount += 1;
      const retryItem: QueuedReceiptItem = {
        ...latest,
        status: exhausted ? 'failed' : 'queued',
        attempts: nextAttempts,
        nextRetryAt: exhausted ? null : nowMs + computeRetryBackoffMs(nextAttempts, outcome.retryAfterSeconds),
        retryable: true,
        lastErrorCode: outcome.code,
        lastErrorMessage: outcome.message,
        updatedAt: nowMs,
      };
      items = items.map((i) => (i.id === itemId ? retryItem : i));
      await persist(scope, items, startEpoch);
    }

    const finalItems = isActive(scope, startEpoch) ? await deps.store.load(scope) : [];
    const remainingQueued = finalItems.filter((i) => i.status === 'queued').length;
    return {
      items: finalItems,
      uploadedCount,
      failedCount,
      remainingQueued,
      stoppedReason,
    };
  }

  function drain(
    scope: CaptureScope,
    options?: { force?: boolean; isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<DrainResult> {
    const key = scopeKey(scope);
    const existing = activeDrains.get(key);
    if (existing) return existing;
    const run = drainInternal(scope, options).finally(() => {
      if (activeDrains.get(key) === run) {
        activeDrains.delete(key);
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

    load(scope) {
      return deps.store.load(scope);
    },

    async enqueue(scope, input, options) {
      if (!scope.serverUrl.trim() || !scope.orgId.trim() || !scope.userId.trim()) {
        return { ok: false, reason: 'invalid_scope' };
      }
      const validated = validateReceiptCapture({
        asset: input.asset,
        note: input.note,
        amountHint: input.amountHint,
      });
      if (!validated.ok) return validated;

      const startEpoch = deps.store.epoch();
      const existing = await deps.store.load(scope);
      const { idempotencyKey, contentSha256 } = await deriveCaptureIdempotencyKey(
        deps.crypto,
        scope.orgId,
        validated.value.bytes,
      );

      // Deduplicate against an already queued, uploading, or uploaded item with the exact same idempotencyKey in this scope.
      const duplicate = existing.find((item) => item.idempotencyKey === idempotencyKey && item.status !== 'failed');
      if (duplicate) {
        return { ok: true, item: duplicate, items: existing, deduplicated: true };
      }

      let baseList = [...existing];
      if (baseList.length >= MAX_QUEUED_ITEMS) {
        // Evict oldest already-uploaded item to make room for a new capture; refuse only if all slots are unsent.
        const uploadedIdx = [...baseList]
          .reverse()
          .findIndex((item) => item.status === 'uploaded');
        if (uploadedIdx < 0) {
          return { ok: false, reason: 'queue_full' };
        }
        const removeIdx = baseList.length - 1 - uploadedIdx;
        baseList = baseList.filter((_, i) => i !== removeIdx);
      }

      const nowMs = deps.now();
      const itemId = createIdempotencyKey(deps.crypto);
      const item: QueuedReceiptItem = {
        id: itemId,
        idempotencyKey,
        contentSha256,
        filename: validated.value.filename,
        mimeType: validated.value.mimeType,
        sizeBytes: validated.value.sizeBytes,
        uri: validated.value.uri,
        note: validated.value.note,
        amountHint: validated.value.amountHint,
        legalEntityId: input.legalEntityId ?? null,
        status: 'queued',
        attempts: 0,
        nextRetryAt: null,
        retryable: true,
        lastErrorCode: null,
        lastErrorMessage: null,
        serverFileId: null,
        serverDuplicate: false,
        extractionStatus: null,
        proposalId: null,
        proposalStatus: null,
        createdAt: nowMs,
        updatedAt: nowMs,
      };

      if (validated.value.bytes) {
        deps.store.putMemoryBytes(scope, item.id, validated.value.bytes);
      }

      const nextList = [item, ...baseList];
      const saved = await persist(scope, nextList, startEpoch);
      if (!saved) {
        deps.store.deleteMemoryBytes(scope, item.id);
        return { ok: false, reason: 'invalid_scope' };
      }

      const shouldDrain = options?.autoDrain !== false && !options?.isOffline && !options?.isReadOnly;
      if (shouldDrain) {
        const drained = await drain(scope, { force: true, isOffline: options?.isOffline, isReadOnly: options?.isReadOnly });
        const latestItem = drained.items.find((i) => i.id === item.id) ?? item;
        return { ok: true, item: latestItem, items: drained.items, deduplicated: false };
      }

      return { ok: true, item, items: nextList, deduplicated: false };
    },

    drain,

    async retryItem(scope, itemId, options) {
      const startEpoch = deps.store.epoch();
      const current = await deps.store.load(scope);
      const target = current.find((i) => i.id === itemId);
      if (!target || target.status === 'uploaded' || target.status === 'uploading') {
        return current;
      }
      // Preserve the EXACT same idempotencyKey when manually retrying.
      const updated = current.map((i) =>
        i.id === itemId
          ? {
              ...i,
              status: 'queued' as const,
              attempts: 0,
              nextRetryAt: null,
              retryable: true,
              lastErrorCode: null,
              lastErrorMessage: null,
              updatedAt: deps.now(),
            }
          : i,
      );
      await persist(scope, updated, startEpoch);
      if (!options?.isOffline && !options?.isReadOnly) {
        const drained = await drain(scope, { force: true, isOffline: options?.isOffline, isReadOnly: options?.isReadOnly });
        return drained.items;
      }
      return updated;
    },

    async removeItem(scope, itemId) {
      const startEpoch = deps.store.epoch();
      const current = await deps.store.load(scope);
      const target = current.find((i) => i.id === itemId);
      if (!target || target.status === 'uploading') return current;
      deps.store.deleteMemoryBytes(scope, itemId);
      const updated = current.filter((i) => i.id !== itemId);
      await persist(scope, updated, startEpoch);
      return updated;
    },

    async clearCompleted(scope) {
      const startEpoch = deps.store.epoch();
      const current = await deps.store.load(scope);
      const updated = current.filter((i) => i.status !== 'uploaded');
      await persist(scope, updated, startEpoch);
      return updated;
    },

    async refreshExtractionStatuses(scope, client) {
      const startEpoch = deps.store.epoch();
      const current = await deps.store.load(scope);
      const fileIds = current
        .filter(
          (item) =>
            item.status === 'uploaded' &&
            item.serverFileId !== null &&
            (item.extractionStatus === null || !SETTLED_EXTRACTION_STATUSES.has(item.extractionStatus)),
        )
        .map((item) => item.serverFileId as string);

      if (fileIds.length === 0) return current;

      try {
        const batch = await client.files.batch({ ids: fileIds });
        if (!isActive(scope, startEpoch)) return [];
        const byFileId = new Map(batch.map((entry) => [entry.id, entry]));
        const latest = await deps.store.load(scope);
        let changed = false;
        const updated = latest.map((item) => {
          if (!item.serverFileId) return item;
          const info = byFileId.get(item.serverFileId);
          if (!info) return item;
          const nextStatus = info.status as CaptureExtractionStatus;
          const nextProposalId = info.proposalId ?? null;
          const nextProposalStatus = info.proposalStatus ?? null;
          const nextError = info.error ?? item.lastErrorMessage;
          if (
            item.extractionStatus === nextStatus &&
            item.proposalId === nextProposalId &&
            item.proposalStatus === nextProposalStatus &&
            item.lastErrorMessage === nextError
          ) {
            return item;
          }
          changed = true;
          return {
            ...item,
            extractionStatus: nextStatus,
            proposalId: nextProposalId,
            proposalStatus: nextProposalStatus,
            lastErrorMessage: nextError,
            updatedAt: deps.now(),
          };
        });
        if (changed) {
          await persist(scope, updated, startEpoch);
        }
        return updated;
      } catch (error) {
        if (isUnauthenticated(error) || isOrgAccessRevoked(error)) {
          deps.onKernelError?.(error);
        }
        return current;
      }
    },

    async clearScope(scope) {
      await deps.store.clearScope(scope);
      emit();
    },

    async clearAll() {
      clearCaptureConfigCache();
      await deps.store.clear();
      emit();
    },
  };
}
