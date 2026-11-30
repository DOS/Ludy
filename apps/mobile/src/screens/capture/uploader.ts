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
const MAX_DRAIN_PASSES = 3;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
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

/**
 * Validates a presigned upload target URL. Requires https: for all https: servers; allows http: loopback only when
 * the configured Ludy server origin itself is a local http: development server.
 */
export function isSafePresignedUrl(raw: unknown, serverOrigin: string): raw is string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  const allowLocalHttp = serverOrigin.startsWith('http://') && LOOPBACK_HOSTS.has(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && allowLocalHttp)) return false;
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
    !isSafePresignedUrl(grantUrl, params.origin) ||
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
      kind: bucketRes.status === 413 ? 'permanent' : 'transient',
      code: bucketRes.status === 413 ? 'TOO_LARGE' : `STORAGE_HTTP_${bucketRes.status}`,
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

  let token: string | null;
  try {
    token = await deps.getAccessToken();
  } catch {
    return { ok: false, kind: 'transient', code: 'NO_TOKEN', message: null, retryAfterSeconds: null };
  }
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
  clearScope(scope: { serverUrl: string; orgId: string; userId: string; orgSlug?: string }): Promise<void>;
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
  const pendingRedrain = new Map<string, { force: boolean }>();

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

  function writeOpts(scope: CaptureScope, expectedEpoch: number) {
    return {
      expectedEpoch,
      isSessionStillActive: () => isActive(scope, expectedEpoch),
    };
  }

  async function drainInternal(
    scope: CaptureScope,
    initialOptions?: { force?: boolean; isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<DrainResult> {
    const key = scopeKey(scope);
    const startEpoch = deps.store.epoch();
    const initialItems = await deps.store.load(scope);

    if (!isActive(scope, startEpoch)) {
      return { items: [], uploadedCount: 0, failedCount: 0, remainingQueued: 0, stoppedReason: 'stale-session' };
    }

    if (initialOptions?.isOffline || initialOptions?.isReadOnly) {
      const remainingQueued = initialItems.filter((i) => i.status === 'queued').length;
      return { items: initialItems, uploadedCount: 0, failedCount: 0, remainingQueued, stoppedReason: 'offline' };
    }

    let uploadedCount = 0;
    let failedCount = 0;
    let stoppedReason: DrainResult['stoppedReason'] = 'completed';
    const attemptedIds = new Set<string>();
    let forcePass = initialOptions?.force === true;

    for (let pass = 0; pass < MAX_DRAIN_PASSES; pass += 1) {
      pendingRedrain.delete(key);
      const snapshot = await deps.store.load(scope);
      if (!isActive(scope, startEpoch)) {
        stoppedReason = 'stale-session';
        break;
      }

      const candidateIds = snapshot
        .filter((item) => {
          if (item.status !== 'queued' || attemptedIds.has(item.id)) return false;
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

        // Atomically transition 'queued' -> 'uploading' inside the store lock.
        const markRes = await deps.store.update<QueuedReceiptItem | null>(
          scope,
          (current) => {
            const target = current.find((i) => i.id === itemId);
            if (!target || target.status !== 'queued') {
              return { items: current, write: false, result: null };
            }
            const nextItem: QueuedReceiptItem = { ...target, status: 'uploading', updatedAt: deps.now() };
            return {
              items: current.map((i) => (i.id === itemId ? nextItem : i)),
              write: true,
              result: nextItem,
            };
          },
          writeOpts(scope, startEpoch),
        );
        if (!markRes.result) continue;
        if (!markRes.saved) {
          stoppedReason = 'stale-session';
          break;
        }
        emit();

        const uploadingItem = markRes.result;
        const memBytes = deps.store.getMemoryBytes(scope, itemId);
        let outcome: ReceiptUploadOutcome;
        try {
          outcome = await uploadReceiptToServer(deps, {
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
          };
        }

        // Only skip finalizing this completed upload if sign-out / clearScope bumped the store epoch.
        // If the phone locked or the user switched orgs mid-upload (same epoch), finalize this single item
        // in its own isolated (serverUrl, orgId, userId) slot so it is never stranded in 'uploading',
        // then stop before starting any further items.
        if (deps.store.epoch() !== startEpoch) {
          stoppedReason = 'stale-session';
          break;
        }

        const nowMs = deps.now();
        const applyRes = await deps.store.update<'uploaded' | 'auth' | 'mfa' | 'permanent' | 'transient' | 'missing'>(
          scope,
          (current) => {
            const latest = current.find((i) => i.id === itemId);
            if (!latest) return { items: current, write: false, result: 'missing' };

            if (outcome.ok) {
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
              return {
                items: current.map((i) => (i.id === itemId ? doneItem : i)),
                write: true,
                result: 'uploaded',
              };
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
              return {
                items: current.map((i) => (i.id === itemId ? pausedItem : i)),
                write: true,
                result: outcome.kind,
              };
            }

            if (outcome.kind === 'permanent') {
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
              return {
                items: current.map((i) => (i.id === itemId ? permFailedItem : i)),
                write: true,
                result: 'permanent',
              };
            }

            const nextAttempts = latest.attempts + 1;
            const exhausted = nextAttempts >= MAX_AUTO_RETRY_ATTEMPTS;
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
            return {
              items: current.map((i) => (i.id === itemId ? retryItem : i)),
              write: true,
              result: 'transient',
            };
          },
          { expectedEpoch: startEpoch },
        );

        if (applyRes.result === 'uploaded') {
          uploadedCount += 1;
          deps.store.deleteMemoryBytes(scope, itemId);
        } else if (applyRes.result === 'auth' || applyRes.result === 'mfa') {
          stoppedReason = applyRes.result;
        } else if (applyRes.result === 'permanent') {
          failedCount += 1;
        } else if (applyRes.result === 'transient') {
          const updatedItem = applyRes.items.find((i) => i.id === itemId);
          if (updatedItem?.status === 'failed') failedCount += 1;
        }

        if (applyRes.saved && isActive(scope, startEpoch)) emit();

        if (!isActive(scope, startEpoch)) {
          stoppedReason = 'stale-session';
          break;
        }
        if (stoppedReason === 'auth' || stoppedReason === 'mfa') {
          break;
        }
      }

      if (stoppedReason !== 'completed') break;
      const queuedFollowUp = pendingRedrain.get(key);
      if (!queuedFollowUp) break;
      forcePass = forcePass || queuedFollowUp.force;
    }

    if (stoppedReason !== 'completed') {
      pendingRedrain.delete(key);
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
    if (options?.isOffline || options?.isReadOnly) {
      return deps.store.load(scope).then((items) => ({
        items,
        uploadedCount: 0,
        failedCount: 0,
        remainingQueued: items.filter((i) => i.status === 'queued').length,
        stoppedReason: 'offline' as const,
      }));
    }
    const key = scopeKey(scope);
    const existing = activeDrains.get(key);
    if (existing) {
      const prev = pendingRedrain.get(key);
      pendingRedrain.set(key, { force: Boolean(prev?.force || options?.force) });
      // If our follow-up request arrived after the active drain exited its loop, chain a fresh drain pass
      // once the active promise settles so callers always observe post-enqueue/post-retry items.
      return existing.then((res) => {
        if (pendingRedrain.has(key) && res.stoppedReason === 'completed') {
          const followUp = pendingRedrain.get(key);
          pendingRedrain.delete(key);
          return drain(scope, { ...options, force: Boolean(options?.force || followUp?.force) });
        }
        return res;
      });
    }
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
      const { idempotencyKey, contentSha256 } = await deriveCaptureIdempotencyKey(
        deps.crypto,
        scope.orgId,
        validated.value.bytes,
      );
      const itemId = createIdempotencyKey(deps.crypto);
      const nowMs = deps.now();

      type EnqueueDecision =
        | { kind: 'deduplicated'; item: QueuedReceiptItem }
        | { kind: 'queue_full' }
        | { kind: 'added'; item: QueuedReceiptItem };

      const updateRes = await deps.store.update<EnqueueDecision>(
        scope,
        (existing) => {
          const duplicate = existing.find((item) => item.idempotencyKey === idempotencyKey && item.status !== 'failed');
          if (duplicate) {
            return { items: existing, write: false, result: { kind: 'deduplicated', item: duplicate } };
          }

          // If a failed item already holds this idempotencyKey, revive and update it in place so at most one queue
          // entry per idempotencyKey ever exists in the scope (prevents key collision on subsequent retry/drain).
          const existingFailed = existing.find(
            (item) => item.idempotencyKey === idempotencyKey && item.status === 'failed',
          );
          if (existingFailed) {
            const revived: QueuedReceiptItem = {
              ...existingFailed,
              contentSha256: contentSha256 ?? existingFailed.contentSha256,
              filename: validated.value.filename,
              mimeType: validated.value.mimeType,
              sizeBytes: validated.value.sizeBytes,
              uri: validated.value.uri,
              note: validated.value.note,
              amountHint: validated.value.amountHint,
              legalEntityId: input.legalEntityId ?? existingFailed.legalEntityId,
              status: 'queued',
              attempts: 0,
              nextRetryAt: null,
              retryable: true,
              lastErrorCode: null,
              lastErrorMessage: null,
              updatedAt: nowMs,
            };
            if (validated.value.bytes) {
              deps.store.putMemoryBytes(scope, revived.id, validated.value.bytes);
            }
            const rest = existing.filter((i) => i.id !== revived.id);
            return {
              items: [revived, ...rest],
              write: true,
              result: { kind: 'added', item: revived },
            };
          }

          let baseList = [...existing];
          if (baseList.length >= MAX_QUEUED_ITEMS) {
            const uploadedIdx = [...baseList]
              .reverse()
              .findIndex((item) => item.status === 'uploaded');
            if (uploadedIdx < 0) {
              return { items: existing, write: false, result: { kind: 'queue_full' } };
            }
            const removeIdx = baseList.length - 1 - uploadedIdx;
            baseList = baseList.filter((_, i) => i !== removeIdx);
          }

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

          return {
            items: [item, ...baseList],
            write: true,
            result: { kind: 'added', item },
          };
        },
        writeOpts(scope, startEpoch),
      );

      if (updateRes.result.kind === 'deduplicated') {
        return { ok: true, item: updateRes.result.item, items: updateRes.items, deduplicated: true };
      }
      if (updateRes.result.kind === 'queue_full') {
        return { ok: false, reason: 'queue_full' };
      }
      if (!updateRes.saved) {
        deps.store.deleteMemoryBytes(scope, updateRes.result.item.id);
        return { ok: false, reason: 'invalid_scope' };
      }
      emit();

      const addedItem = updateRes.result.item;
      const shouldDrain = options?.autoDrain !== false && !options?.isOffline && !options?.isReadOnly;
      if (shouldDrain) {
        const drained = await drain(scope, { force: true, isOffline: options?.isOffline, isReadOnly: options?.isReadOnly });
        if (drained.stoppedReason === 'stale-session') {
          return { ok: true, item: addedItem, items: updateRes.items, deduplicated: false };
        }
        const latestItem = drained.items.find((i) => i.id === addedItem.id) ?? addedItem;
        return { ok: true, item: latestItem, items: drained.items, deduplicated: false };
      }

      return { ok: true, item: addedItem, items: updateRes.items, deduplicated: false };
    },

    drain,

    async retryItem(scope, itemId, options) {
      const startEpoch = deps.store.epoch();
      const updateRes = await deps.store.update<boolean>(
        scope,
        (current) => {
          const target = current.find((i) => i.id === itemId);
          if (!target || target.status === 'uploaded' || target.status === 'uploading') {
            return { items: current, write: false, result: false };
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
          return { items: updated, write: true, result: true };
        },
        writeOpts(scope, startEpoch),
      );
      if (updateRes.saved) emit();
      if (updateRes.result && !options?.isOffline && !options?.isReadOnly) {
        const drained = await drain(scope, { force: true, isOffline: options?.isOffline, isReadOnly: options?.isReadOnly });
        return drained.items;
      }
      return updateRes.items;
    },

    async removeItem(scope, itemId) {
      const startEpoch = deps.store.epoch();
      const updateRes = await deps.store.update<boolean>(
        scope,
        (current) => {
          const target = current.find((i) => i.id === itemId);
          if (!target || target.status === 'uploading') {
            return { items: current, write: false, result: false };
          }
          return {
            items: current.filter((i) => i.id !== itemId),
            write: true,
            result: true,
          };
        },
        writeOpts(scope, startEpoch),
      );
      if (updateRes.saved) {
        deps.store.deleteMemoryBytes(scope, itemId);
        emit();
      }
      return updateRes.items;
    },

    async clearCompleted(scope) {
      const startEpoch = deps.store.epoch();
      const updateRes = await deps.store.update<boolean>(
        scope,
        (current) => {
          const updated = current.filter((i) => i.status !== 'uploaded');
          if (updated.length === current.length) {
            return { items: current, write: false, result: false };
          }
          return { items: updated, write: true, result: true };
        },
        writeOpts(scope, startEpoch),
      );
      if (updateRes.saved) emit();
      return updateRes.items;
    },

    async refreshExtractionStatuses(scope, client) {
      const startEpoch = deps.store.epoch();
      const current = await deps.store.load(scope);
      const fileIds = Array.from(
        new Set(
          current
            .filter(
              (item) =>
                item.status === 'uploaded' &&
                item.serverFileId !== null &&
                (item.extractionStatus === null || !SETTLED_EXTRACTION_STATUSES.has(item.extractionStatus)),
            )
            .map((item) => item.serverFileId as string),
        ),
      );

      if (fileIds.length === 0) return current;

      try {
        const batch = await client.files.batch({ ids: fileIds });
        if (!isActive(scope, startEpoch)) return current;
        const byFileId = new Map(batch.map((entry) => [entry.id, entry]));

        const updateRes = await deps.store.update<boolean>(
          scope,
          (latest) => {
            let changed = false;
            const updated = latest.map((item) => {
              if (!item.serverFileId) return item;
              const info = byFileId.get(item.serverFileId);
              if (!info) return item;
              const nextStatus = info.status as CaptureExtractionStatus;
              const nextProposalId = info.proposalId ?? null;
              const nextProposalStatus = info.proposalStatus ?? null;
              const nextError = info.error ?? null;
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
            return { items: updated, write: changed, result: changed };
          },
          writeOpts(scope, startEpoch),
        );
        if (updateRes.saved) emit();
        return updateRes.items;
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
