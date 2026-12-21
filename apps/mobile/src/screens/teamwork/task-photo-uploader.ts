// SPDX-License-Identifier: AGPL-3.0-only
// Mobile field task photo uploader & single-flight offline queue drain controller (Wave 35C Slice 1, issue #10804).
// Uploads via existing POST /api/projects/:projectId/tasks/:projectTaskId/attachments with Bearer + org headers,
// reconciles ambiguous network failures via SHA-256 + sizeBytes against projects.task.attachmentsList to prevent
// duplicate uploads, enforces single-flight drain locking and exponential backoff (max 5 auto-retries).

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
import {
  isSafeLocalReceiptUri,
  type CapturedReceiptAsset,
  type ReceiptBlobPort,
} from '../../platform/media.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  MAX_RECEIPT_UPLOAD_BYTES,
  sniffReceiptBytes,
} from '../capture/validation.ts';
import type { TeamworkQueueScope } from './offline-queue.ts';
import {
  MAX_TASK_PHOTO_AUTO_RETRIES,
  computeBytesSha256Hex,
  computeTaskPhotoBackoffMs,
  validateTaskPhotoAsset,
  type QueuedTaskPhotoItem,
  type TaskPhotoValidationErrorReason,
  type TeamworkPhotoQueue,
} from './photo-queue.ts';
import type { TaskAttachmentItem } from './task-detail-model.ts';

const MAX_DRAIN_PASSES = 3;

export type TaskPhotoUploadClient = {
  projects: {
    task: Pick<LudyClient['projects']['task'], 'attachmentsList'>;
  };
};

export interface TaskPhotoUploadDeps {
  fetchFn: typeof fetch;
  getAccessToken: () => Promise<string | null>;
  createClient: (serverUrl: string, orgSlug: string, accessToken: string) => TaskPhotoUploadClient;
  blobPort: ReceiptBlobPort;
  crypto: CryptoPort;
  now: () => number;
  onKernelError?: (error: unknown) => void;
}

export type TaskPhotoUploadFailureKind = 'auth' | 'mfa' | 'transient' | 'permanent';

export type SingleTaskPhotoUploadOutcome =
  | {
      ok: true;
      attachment: TaskAttachmentItem;
      reconciledDuplicate: boolean;
      sha256: string;
      projectTaskId: string;
    }
  | {
      ok: false;
      kind: TaskPhotoUploadFailureKind;
      code: string | null;
      message: string | null;
      retryAfterSeconds: number | null;
      ambiguous: boolean;
      sha256?: string | null;
      projectTaskId?: string | null;
    };

export interface TaskPhotoUploadedEvent {
  projectId: string;
  taskId: string;
  attachment: TaskAttachmentItem;
  reconciledDuplicate: boolean;
}

export interface TaskPhotoDrainResult {
  items: QueuedTaskPhotoItem[];
  uploadedCount: number;
  reconciledCount: number;
  failedCount: number;
  remainingQueued: number;
  stoppedReason: 'completed' | 'offline' | 'auth' | 'mfa' | 'stale-session';
}

export type EnqueueTaskPhotoControllerResult =
  | { ok: true; item: QueuedTaskPhotoItem; items: QueuedTaskPhotoItem[]; deduplicated: boolean }
  | {
      ok: false;
      reason:
        | TaskPhotoValidationErrorReason
        | 'queue_full'
        | 'too_large'
        | 'invalid_scope'
        | 'stale_epoch'
        | 'storage_error';
    };

export interface TaskPhotoControllerDeps extends TaskPhotoUploadDeps {
  store: TeamworkPhotoQueue;
  isScopeActive?: (scope: TeamworkQueueScope) => boolean;
}

export interface TaskPhotoUploadController {
  subscribe(listener: () => void): () => void;
  subscribeUploaded(listener: (event: TaskPhotoUploadedEvent) => void): () => void;
  load(scope: TeamworkQueueScope): Promise<QueuedTaskPhotoItem[]>;
  enqueue(
    scope: TeamworkQueueScope,
    input: {
      projectId: string;
      taskId: string;
      projectTaskId?: string | null;
      asset: CapturedReceiptAsset;
    },
    options?: { isOffline?: boolean; isReadOnly?: boolean; autoDrain?: boolean },
  ): Promise<EnqueueTaskPhotoControllerResult>;
  drain(
    scope: TeamworkQueueScope,
    options?: { force?: boolean; isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<TaskPhotoDrainResult>;
  retryItem(
    scope: TeamworkQueueScope,
    itemId: string,
    options?: { isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<QueuedTaskPhotoItem[]>;
  removeItem(scope: TeamworkQueueScope, itemId: string): Promise<QueuedTaskPhotoItem[]>;
  clearScope(scope: { serverUrl: string; orgId: string; userId: string }): Promise<void>;
  clearAll(): Promise<void>;
}

/**
 * Produces an HTTP-header-safe ASCII filename for `x-file-name` (Fetch rejects non-ByteString header values).
 */
export function sanitizeHeaderFilename(raw: string): string {
  const transliterated = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
  const asciiChars: string[] = [];
  for (let i = 0; i < transliterated.length && asciiChars.length < 180; i += 1) {
    const code = transliterated.charCodeAt(i);
    if (code >= 0x20 && code <= 0x7e) {
      const ch = transliterated[i] as string;
      asciiChars.push(ch === '/' || ch === '\\' ? '_' : ch);
    } else if (code > 0x7e) {
      asciiChars.push('_');
    }
  }
  const cleaned = asciiChars.join('').trim();
  return cleaned || 'photo.jpg';
}

export function findMatchingServerAttachment(
  attachments: readonly TaskAttachmentItem[],
  sha256: string,
  sizeBytes: number,
): TaskAttachmentItem | null {
  const normalizedHash = sha256.trim().toLowerCase();
  if (!normalizedHash || !Number.isFinite(sizeBytes) || sizeBytes <= 0) return null;
  for (const att of attachments) {
    if (att.sha256.toLowerCase() === normalizedHash && att.sizeBytes === sizeBytes) {
      return att;
    }
  }
  return null;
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

function parseUploadedAttachmentResponse(raw: unknown): TaskAttachmentItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  const attRaw = root['attachment'];
  if (!attRaw || typeof attRaw !== 'object' || Array.isArray(attRaw)) return null;
  const att = attRaw as Record<string, unknown>;
  if (
    typeof att['id'] !== 'string' ||
    typeof att['projectId'] !== 'string' ||
    typeof att['projectTaskId'] !== 'string' ||
    typeof att['taskId'] !== 'string' ||
    typeof att['filename'] !== 'string' ||
    typeof att['contentType'] !== 'string' ||
    typeof att['sizeBytes'] !== 'number' ||
    typeof att['sha256'] !== 'string' ||
    typeof att['createdAt'] !== 'string'
  ) {
    return null;
  }
  return {
    id: att['id'],
    projectId: att['projectId'],
    projectTaskId: att['projectTaskId'],
    taskId: att['taskId'],
    uploadedBy: typeof att['uploadedBy'] === 'string' ? att['uploadedBy'] : null,
    filename: att['filename'],
    contentType: att['contentType'],
    sizeBytes: att['sizeBytes'],
    sha256: att['sha256'],
    createdAt: att['createdAt'],
  };
}

function classifyHttpError(
  status: number,
  body: ParsedProblemBody,
  retryAfterSeconds: number | null,
  sha256: string | null,
  projectTaskId: string | null,
  onKernelError?: (error: unknown) => void,
): Extract<SingleTaskPhotoUploadOutcome, { ok: false }> {
  const synthetic = { status, code: body.code ?? undefined, message: body.message ?? undefined };
  if (isMfaRequired(synthetic) || isStepUpRequired(synthetic)) {
    onKernelError?.(synthetic);
    return {
      ok: false,
      kind: 'mfa',
      code: body.code,
      message: body.message,
      retryAfterSeconds: null,
      ambiguous: false,
      sha256,
      projectTaskId,
    };
  }
  if (isUnauthenticated(synthetic) || isOrgAccessRevoked(synthetic)) {
    onKernelError?.(synthetic);
    return {
      ok: false,
      kind: 'auth',
      code: body.code,
      message: body.message,
      retryAfterSeconds: null,
      ambiguous: false,
      sha256,
      projectTaskId,
    };
  }
  if (status === 429 || status === 503 || status >= 500 || status === 408) {
    return {
      ok: false,
      kind: 'transient',
      code: body.code ?? `HTTP_${status}`,
      message: body.message,
      retryAfterSeconds,
      ambiguous: status >= 500 || status === 408,
      sha256,
      projectTaskId,
    };
  }
  return {
    ok: false,
    kind: 'permanent',
    code: body.code ?? `HTTP_${status}`,
    message: body.message,
    retryAfterSeconds: null,
    ambiguous: false,
    sha256,
    projectTaskId,
  };
}

async function resolvePhotoBytes(
  item: QueuedTaskPhotoItem,
  memoryBytes: Uint8Array | null,
  blobPort: ReceiptBlobPort,
): Promise<
  | { ok: true; bytes: Uint8Array; mimeType: string }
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
  if (bytes.byteLength > MAX_RECEIPT_UPLOAD_BYTES) return { ok: false, code: 'TOO_LARGE' };
  const sniffed = sniffReceiptBytes(bytes);
  if (!sniffed) return { ok: false, code: 'UNSUPPORTED_TYPE' };
  return { ok: true, bytes, mimeType: sniffed };
}

/**
 * Uploads one queued task photo to `POST ${origin}/api/projects/${projectId}/tasks/${projectTaskId}/attachments`.
 * Before retrying an ambiguous or previously attempted upload (or when projectTaskId is missing),
 * computes local SHA-256 and checks `projects.task.attachmentsList` (`sha256` + `sizeBytes`) so an
 * already-uploaded photo on a flaky network never duplicates.
 */
export async function uploadSingleTaskPhoto(
  deps: TaskPhotoUploadDeps,
  input: {
    scope: TeamworkQueueScope;
    item: QueuedTaskPhotoItem;
    memoryBytes: Uint8Array | null;
  },
): Promise<SingleTaskPhotoUploadOutcome> {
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
  let resolvedProjectTaskId = input.item.projectTaskId;

  const needsReconcile =
    !resolvedProjectTaskId || input.item.ambiguousUpload || input.item.attempts > 0;
  if (needsReconcile) {
    try {
      const rpcClient = deps.createClient(origin, input.scope.orgSlug, token);
      const listed = await rpcClient.projects.task.attachmentsList({
        projectId: input.item.projectId,
        taskId: input.item.taskId,
      });
      resolvedProjectTaskId = listed.projectTaskId || resolvedProjectTaskId;
      const existing = findMatchingServerAttachment(
        listed.attachments.map((att) => ({
          id: att.id,
          projectId: att.projectId,
          projectTaskId: att.projectTaskId,
          taskId: att.taskId,
          uploadedBy: att.uploadedBy,
          filename: att.filename,
          contentType: att.contentType,
          sizeBytes: att.sizeBytes,
          sha256: att.sha256,
          createdAt: att.createdAt,
        })),
        sha256,
        loaded.bytes.byteLength,
      );
      if (existing && resolvedProjectTaskId) {
        return {
          ok: true,
          attachment: existing,
          reconciledDuplicate: true,
          sha256,
          projectTaskId: resolvedProjectTaskId,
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
          projectTaskId: resolvedProjectTaskId,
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
          projectTaskId: resolvedProjectTaskId,
        };
      }
      if (!resolvedProjectTaskId || input.item.ambiguousUpload) {
        // Cannot safely POST without projectTaskId or without verifying an ambiguous upload did not already land.
        const { code, status, message } = readErrorCodeAndStatus(error);
        const isPermanentReconcileError =
          status === 400 ||
          status === 403 ||
          status === 404 ||
          code === 'FORBIDDEN' ||
          code === 'MODULE_OFF' ||
          code === 'MODULE_DISABLED' ||
          code === 'PROJECT_NOT_FOUND' ||
          code === 'TASK_NOT_FOUND';
        return {
          ok: false,
          kind: isPermanentReconcileError ? 'permanent' : 'transient',
          code:
            code ??
            (isLikelyNetworkError(error)
              ? 'NETWORK_ERROR'
              : status
                ? `HTTP_${status}`
                : 'RECONCILE_FAILED'),
          message: message || null,
          retryAfterSeconds: null,
          ambiguous: isPermanentReconcileError ? false : input.item.ambiguousUpload,
          sha256,
          projectTaskId: resolvedProjectTaskId,
        };
      }
    }
  }

  if (!resolvedProjectTaskId) {
    return {
      ok: false,
      kind: 'transient',
      code: 'PROJECT_TASK_ID_MISSING',
      message: null,
      retryAfterSeconds: null,
      ambiguous: false,
      sha256,
      projectTaskId: null,
    };
  }

  const uploadUrl = `${origin}/api/projects/${encodeURIComponent(input.item.projectId)}/tasks/${encodeURIComponent(resolvedProjectTaskId)}/attachments`;
  const headers: Record<string, string> = {
    ...requestHeaders(token, input.scope.orgSlug),
    'x-file-name': sanitizeHeaderFilename(input.item.filename),
    'content-type': loaded.mimeType,
    accept: 'application/json',
  };

  let response: Response;
  try {
    response = await deps.fetchFn(uploadUrl, {
      method: 'POST',
      headers,
      body: new Uint8Array(loaded.bytes),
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
      projectTaskId: resolvedProjectTaskId,
    };
  }

  if (!response.ok) {
    const body = await parseErrorBody(response);
    return classifyHttpError(
      response.status,
      body,
      parseRetryAfterSeconds(response),
      sha256,
      resolvedProjectTaskId,
      deps.onKernelError,
    );
  }

  const parsed = parseUploadedAttachmentResponse(await response.json().catch(() => null));
  if (!parsed) {
    return {
      ok: false,
      kind: 'transient',
      code: 'INVALID_RESPONSE',
      message: null,
      retryAfterSeconds: null,
      ambiguous: true,
      sha256,
      projectTaskId: resolvedProjectTaskId,
    };
  }

  return {
    ok: true,
    attachment: parsed,
    reconciledDuplicate: false,
    sha256,
    projectTaskId: resolvedProjectTaskId,
  };
}

export function createTaskPhotoUploadController(
  deps: TaskPhotoControllerDeps,
): TaskPhotoUploadController {
  const listeners = new Set<() => void>();
  const uploadedListeners = new Set<(event: TaskPhotoUploadedEvent) => void>();
  const activeDrains = new Map<string, Promise<TaskPhotoDrainResult>>();
  const pendingRedrain = new Map<string, { force: boolean }>();

  function emit(): void {
    for (const listener of listeners) listener();
  }

  function emitUploaded(event: TaskPhotoUploadedEvent): void {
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

  function writeGuard(scope: TeamworkQueueScope, expectedEpoch: number) {
    return {
      expectedEpoch,
      isScopeStillActive: () => isActive(scope, expectedEpoch),
    };
  }

  /**
   * Recovers any persisted `uploading` items that are no longer owned by an active drain
   * (for example, when an in-process session lock interrupts an in-flight POST that finishes
   * before unlock) back to `queued` with `ambiguousUpload: true` so the next drain reconciles
   * via SHA-256 before re-POSTing.
   */
  async function recoverOrphanedUploads(
    scope: TeamworkQueueScope,
    startEpoch: number,
    options?: { allowWhenDrainOwned?: boolean },
  ): Promise<{ items: QueuedTaskPhotoItem[]; recovered: boolean }> {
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
    if (!res.saved) {
      if (allowWhenDrainOwned && !isActive(scope, startEpoch)) {
        return { items: [], recovered: false };
      }
      const items = await deps.store.load(scope);
      return { items, recovered: false };
    }
    return { items: res.items, recovered: false };
  }

  async function drainInternal(
    scope: TeamworkQueueScope,
    initialOptions?: { force?: boolean; isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<TaskPhotoDrainResult> {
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

    let uploadedCount = 0;
    let reconciledCount = 0;
    let failedCount = 0;
    let stoppedReason: TaskPhotoDrainResult['stoppedReason'] = 'completed';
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

        const markRes = await deps.store.update<QueuedTaskPhotoItem | null>(
          scope,
          (current) => {
            const target = current.find((i) => i.id === itemId);
            if (!target || target.status !== 'queued') {
              return { items: current, write: false, result: null };
            }
            const nextItem: QueuedTaskPhotoItem = {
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
        let outcome: SingleTaskPhotoUploadOutcome;
        try {
          outcome = await uploadSingleTaskPhoto(deps, {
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
              const pausedItem: QueuedTaskPhotoItem = {
                ...latest,
                status: 'queued',
                sha256: outcome.sha256 ?? latest.sha256,
                projectTaskId: outcome.projectTaskId ?? latest.projectTaskId,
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
              const permFailed: QueuedTaskPhotoItem = {
                ...latest,
                status: 'failed',
                sha256: outcome.sha256 ?? latest.sha256,
                projectTaskId: outcome.projectTaskId ?? latest.projectTaskId,
                attempts: latest.attempts + 1,
                nextRetryAt: null,
                retryable: false,
                lastErrorCode: outcome.code,
                lastErrorMessage: outcome.message,
                updatedAt: nowMs,
              };
              return {
                items: current.map((i) => (i.id === itemId ? permFailed : i)),
                write: true,
                result: 'permanent',
              };
            }

            const nextAttempts = latest.attempts + 1;
            const exhausted = nextAttempts >= MAX_TASK_PHOTO_AUTO_RETRIES;
            const retried: QueuedTaskPhotoItem = {
              ...latest,
              status: exhausted ? 'failed' : 'queued',
              sha256: outcome.sha256 ?? latest.sha256,
              projectTaskId: outcome.projectTaskId ?? latest.projectTaskId,
              ambiguousUpload: latest.ambiguousUpload || outcome.ambiguous,
              attempts: nextAttempts,
              nextRetryAt: exhausted
                ? null
                : nowMs + computeTaskPhotoBackoffMs(nextAttempts, outcome.retryAfterSeconds),
              retryable: true,
              lastErrorCode: outcome.code,
              lastErrorMessage: outcome.message,
              updatedAt: nowMs,
            };
            return {
              items: current.map((i) => (i.id === itemId ? retried : i)),
              write: true,
              result: 'transient',
            };
          },
          writeGuard(scope, startEpoch),
        );

        if (applyRes.saved && applyRes.result === 'uploaded' && outcome.ok) {
          uploadedCount += 1;
          if (outcome.reconciledDuplicate) reconciledCount += 1;
          deps.store.deleteMemoryBytes(scope, itemId);
          if (isActive(scope, startEpoch)) {
            emitUploaded({
              projectId: uploadingItem.projectId,
              taskId: uploadingItem.taskId,
              attachment: outcome.attachment,
              reconciledDuplicate: outcome.reconciledDuplicate,
            });
          }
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
      const followUp = pendingRedrain.get(key);
      if (!followUp) break;
      forcePass = forcePass || followUp.force;
    }

    if (stoppedReason !== 'completed') {
      pendingRedrain.delete(key);
    }
    const finalItems = isActive(scope, startEpoch) ? await deps.store.load(scope) : [];
    const remainingQueued = finalItems.filter((i) => i.status === 'queued').length;
    return {
      items: finalItems,
      uploadedCount,
      reconciledCount,
      failedCount,
      remainingQueued,
      stoppedReason,
    };
  }

  function drain(
    scope: TeamworkQueueScope,
    options?: { force?: boolean; isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<TaskPhotoDrainResult> {
    if (options?.isOffline || options?.isReadOnly) {
      return recoverOrphanedUploads(scope, deps.store.epoch()).then(({ items }) => ({
        items,
        uploadedCount: 0,
        reconciledCount: 0,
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
      return () => listeners.delete(listener);
    },

    subscribeUploaded(listener) {
      uploadedListeners.add(listener);
      return () => uploadedListeners.delete(listener);
    },

    async load(scope) {
      const { items } = await recoverOrphanedUploads(scope, deps.store.epoch());
      return items;
    },

    async enqueue(scope, input, options) {
      const startEpoch = deps.store.epoch();
      const validated = validateTaskPhotoAsset(input.asset);
      if (!validated.ok) {
        return { ok: false, reason: validated.reason };
      }

      let bytes = validated.value.bytes;
      let mimeType = validated.value.mimeType;
      let sizeBytes = validated.value.sizeBytes;

      // When only a safe local URI is supplied, read bytes now to verify magic bytes & compute SHA-256 upfront.
      if (!bytes && validated.value.uri) {
        try {
          const read = await deps.blobPort.readBytes(validated.value.uri);
          if (read.byteLength === 0) return { ok: false, reason: 'empty' };
          if (read.byteLength > MAX_RECEIPT_UPLOAD_BYTES) return { ok: false, reason: 'too_large' };
          const sniffed = sniffReceiptBytes(read);
          if (!sniffed) return { ok: false, reason: 'unsupported_type' };
          bytes = read;
          mimeType = sniffed;
          sizeBytes = read.byteLength;
        } catch {
          return { ok: false, reason: 'invalid_source' };
        }
      }

      const sha256 = bytes ? await computeBytesSha256Hex(deps.crypto, bytes) : null;
      if (!isActive(scope, startEpoch)) {
        return { ok: false, reason: 'stale_epoch' };
      }

      const enqueued = await deps.store.enqueue(
        scope,
        {
          projectId: input.projectId,
          taskId: input.taskId,
          ...(input.projectTaskId !== undefined ? { projectTaskId: input.projectTaskId } : {}),
          filename: validated.value.filename,
          mimeType,
          sizeBytes,
          uri: validated.value.uri,
          sha256,
        },
        { crypto: deps.crypto, now: deps.now },
        writeGuard(scope, startEpoch),
      );
      if (!enqueued.ok) {
        if (enqueued.reason === 'invalid_input') {
          return { ok: false, reason: 'invalid_source' };
        }
        return { ok: false, reason: enqueued.reason };
      }

      let resolvedItem = enqueued.item;
      let resolvedItems = enqueued.items;

      // If a fresh capture deduplicates against an existing URI-less item that previously failed
      // with LOCAL_FILE_MISSING (for example after an app restart evicted memory bytes), revive it
      // to queued so the refreshed memory bytes can drain immediately.
      if (
        bytes &&
        isActive(scope, startEpoch) &&
        enqueued.deduplicated &&
        !resolvedItem.uri &&
        resolvedItem.status === 'failed' &&
        resolvedItem.lastErrorCode === 'LOCAL_FILE_MISSING'
      ) {
        const revived = await deps.store.update<QueuedTaskPhotoItem | null>(
          scope,
          (current) => {
            const target = current.find((i) => i.id === resolvedItem.id);
            if (
              !target ||
              target.uri ||
              target.status !== 'failed' ||
              target.lastErrorCode !== 'LOCAL_FILE_MISSING'
            ) {
              return { items: current, write: false, result: null };
            }
            const nextItem: QueuedTaskPhotoItem = {
              ...target,
              status: 'queued',
              attempts: 0,
              nextRetryAt: null,
              retryable: true,
              lastErrorCode: null,
              lastErrorMessage: null,
              updatedAt: deps.now(),
            };
            return {
              items: current.map((i) => (i.id === resolvedItem.id ? nextItem : i)),
              write: true,
              result: nextItem,
            };
          },
          writeGuard(scope, startEpoch),
        );
        if (revived.saved && revived.result) {
          resolvedItem = revived.result;
          resolvedItems = revived.items;
        }
      }

      // Only retain raw bytes in memory when no local URI exists; URI-backed files are read on demand
      // during drain so queuing up to 20 x 25 MiB photos never pins hundreds of MiB in JS heap.
      // When a capture deduplicates against an existing URI-less item whose in-memory bytes are missing
      // (for example after an app restart), refresh the memory bytes so a subsequent drain can upload it,
      // unless the existing item is permanently failed and cannot drain.
      const canRetainInMemory =
        resolvedItem.status !== 'failed' || resolvedItem.retryable;
      if (
        bytes &&
        isActive(scope, startEpoch) &&
        !resolvedItem.uri &&
        canRetainInMemory &&
        (!enqueued.deduplicated || !deps.store.getMemoryBytes(scope, resolvedItem.id))
      ) {
        deps.store.putMemoryBytes(scope, resolvedItem.id, bytes);
      }
      emit();

      if (!options?.isOffline && !options?.isReadOnly && options?.autoDrain !== false) {
        void drain(scope);
      }
      return {
        ok: true,
        item: resolvedItem,
        items: resolvedItems,
        deduplicated: enqueued.deduplicated,
      };
    },

    drain,

    async retryItem(scope, itemId, options) {
      const key = scopeKey(scope);
      const startEpoch = deps.store.epoch();
      const res = await deps.store.update<boolean>(
        scope,
        (current) => {
          const target = current.find((i) => i.id === itemId);
          if (!target || (target.status === 'uploading' && activeDrains.has(key))) {
            return { items: current, write: false, result: false };
          }
          const wasOrphanedUpload = target.status === 'uploading';
          const reset: QueuedTaskPhotoItem = {
            ...target,
            status: 'queued',
            ambiguousUpload: target.ambiguousUpload || wasOrphanedUpload,
            attempts: 0,
            nextRetryAt: null,
            retryable: true,
            lastErrorCode: null,
            lastErrorMessage: null,
            // Preserve ambiguousUpload (and set it when recovering an orphaned upload) so manual retry
            // still reconciles via SHA-256 before re-POSTing.
            updatedAt: deps.now(),
          };
          return {
            items: current.map((i) => (i.id === itemId ? reset : i)),
            write: true,
            result: true,
          };
        },
        writeGuard(scope, startEpoch),
      );
      if (res.saved && res.result) {
        emit();
        if (!options?.isOffline && !options?.isReadOnly) {
          void drain(scope, { force: true });
        }
      }
      return res.items;
    },

    async removeItem(scope, itemId) {
      const startEpoch = deps.store.epoch();
      const remaining = await deps.store.remove(scope, itemId, writeGuard(scope, startEpoch));
      emit();
      return remaining;
    },

    async clearScope(scope) {
      const key = scopeKey(scope);
      pendingRedrain.delete(key);
      await deps.store.clearScope(scope);
      emit();
    },

    async clearAll() {
      pendingRedrain.clear();
      await deps.store.clear();
      emit();
    },
  };
}
