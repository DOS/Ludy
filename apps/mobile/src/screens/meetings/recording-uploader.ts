// SPDX-License-Identifier: AGPL-3.0-only
// Resilient offline upload client and idempotent drain controller for mobile meeting recordings (issue #4889, Slice 3b).
// Creates the meeting via oRPC `meetings.create` with confirmed consent, then seals & uploads audio via `POST /api/meetings/:id/media`
// (direct multipart or staged presigned `meeting_audio` grant), cleans up temp files on completion/discard, and isolates per-tenant scopes.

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
import type { RecordedMeetingAudio } from '../../platform/audio-recorder.ts';
import { isSafeLocalReceiptUri, type ReceiptBlobPort } from '../../platform/media.ts';
import { createIdempotencyKey } from '../approvals/format.ts';
import { isAuthBlockingError, isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import { computeRetryBackoffMs } from '../capture/queue.ts';
import {
  fetchCaptureServerConfig,
  isSafePresignedUrl,
  type CaptureServerConfig,
  type UploadFailureKind,
} from '../capture/uploader.ts';
import { isRateLimitedError, isValidUuid, type OrgRole } from '../conversations/model.ts';
import { isMeetingForbiddenError, isMeetingsModuleUnavailableError } from './model.ts';
import {
  DIRECT_MEETING_UPLOAD_MAX_BYTES,
  MAX_MEETING_AUDIO_BYTES,
  normalizeSummaryTemplate,
  sanitizePendingRecordingNotes,
  selectRetryableFailedIds,
  validatePreRecordingConsent,
  validateRecordedAudioAsset,
  type AudioAssetValidationReason,
  type ConsentGateErrorReason,
  type MeetingConsentPolicy,
  type MeetingLanguage,
  type PendingRecordingNote,
} from './recording-model.ts';
import type { MeetingVisibility } from './model.ts';
import {
  MAX_RECORDING_QUEUE_ITEMS,
  fileKeyOf,
  queueHasRoomForRecording,
  MAX_RECORDING_RETRY_ATTEMPTS,
  type MeetingRecordingQueueStore,
  type MeetingRecordingScope,
  type QueuedMeetingRecording,
} from './recording-queue.ts';

export type MeetingRecordingUploadOutcome =
  | { ok: true; meetingId: string; fileId: string | null }
  | {
      ok: false;
      kind: UploadFailureKind | 'stale';
      code: string | null;
      retryAfterSeconds: number | null;
    };

export interface MeetingRecordingUploadDeps {
  createClient: (serverUrl: string, orgSlug: string, accessToken: string) => LudyClient;
  fetchFn: typeof fetch;
  getAccessToken: () => Promise<string | null>;
  blobPort: ReceiptBlobPort;
  deleteLocalFile?: (uri: string) => Promise<void>;
  streamLocalFileInFormData?: boolean;
  now: () => number;
  onKernelError?: (error: unknown) => void;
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
    const message =
      typeof obj['detail'] === 'string' && obj['detail'].trim()
        ? obj['detail'].trim()
        : typeof obj['message'] === 'string' && obj['message'].trim()
          ? obj['message'].trim()
          : null;
    return { code, message };
  } catch {
    return { code: null, message: null };
  }
}

// A server's Retry-After never holds an entry back longer than a day: an extreme value would otherwise park it for good.
export const MAX_RETRY_AFTER_SECONDS = 86_400;

// Retry-After as delta-seconds or an HTTP-date (RFC 9110 10.2.3), clamped to [1, MAX_RETRY_AFTER_SECONDS]; null when absent, malformed, or already due.
export function parseRetryAfterSeconds(response: Response, nowMs: number = Date.now()): number | null {
  const raw = response.headers.get('retry-after');
  if (!raw) return null;
  const value = raw.trim();
  if (value === '' || value.length > 64) return null;
  let seconds: number;
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    seconds = Number(value);
  } else {
    // An HTTP-date always names a weekday and a time; anything else (a signed or hex number) is refused.
    if (!/^[A-Za-z]{3,9},? /.test(value) || !value.includes(':')) return null;
    const dateMs = Date.parse(value);
    if (!Number.isFinite(dateMs) || !Number.isFinite(nowMs)) return null;
    seconds = (dateMs - nowMs) / 1000;
  }
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.min(Math.ceil(seconds), MAX_RETRY_AFTER_SECONDS);
}

// A recording length the server can take: a finite, positive number of seconds, else none is sent.
function sendableLengthSeconds(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

// Presigned POST fields the bucket form may carry: never the `file` part itself, and nothing that could split a multipart header.
const UNSAFE_FORM_FIELD_CHARS = /[\r\n\0]/;
function safePresignedFields(raw: Record<string, unknown>): Array<[string, string]> | null {
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string') continue;
    if (k.trim() === '' || k.trim().toLowerCase() === 'file') return null;
    if (UNSAFE_FORM_FIELD_CHARS.test(k) || UNSAFE_FORM_FIELD_CHARS.test(v)) return null;
    out.push([k, v]);
  }
  return out;
}

// Thrown between create fallbacks when the session changed: no further RPC runs for the old org.
class StaleSessionAbort extends Error {
  constructor() {
    super('STALE_SESSION');
    this.name = 'StaleSessionAbort';
  }
}

const STALE_OUTCOME: Extract<MeetingRecordingUploadOutcome, { ok: false }> = Object.freeze({
  ok: false,
  kind: 'stale',
  code: 'STALE_SESSION',
  retryAfterSeconds: null,
});

function staleOutcome(): Extract<MeetingRecordingUploadOutcome, { ok: false }> {
  return { ...STALE_OUTCOME };
}

// onKernelError signs the member out or drops the org: it only ever fires for the session still active, and its own throw never aborts the upload's cleanup.
function fencedKernelError(
  onKernelError: ((error: unknown) => void) | undefined,
  isActive: (() => boolean) | undefined,
): ((error: unknown) => void) | undefined {
  if (!onKernelError) return undefined;
  return (error: unknown) => {
    if (isActive && !isActive()) return;
    try {
      onKernelError(error);
    } catch {
      // A throwing auth handler must not leave the entry stuck in 'uploading'.
    }
  };
}

function bytesToBlob(bytes: Uint8Array, mimeType: string): Blob {
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) {
    return new Blob([bytes.buffer], { type: mimeType });
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Blob([copy], { type: mimeType });
}

function canStreamLocalAudioUri(item: QueuedMeetingRecording, streamLocalFileInFormData: boolean | undefined): boolean {
  return Boolean(
    streamLocalFileInFormData &&
      item.uri &&
      item.uri.startsWith('file://') &&
      isSafeLocalReceiptUri(item.uri),
  );
}

function appendAudioFormFile(
  form: FormData,
  item: QueuedMeetingRecording,
  bytes: Uint8Array | null,
  streamLocalFileInFormData: boolean,
): void {
  if (streamLocalFileInFormData && bytes === null && item.uri && item.uri.startsWith('file://') && isSafeLocalReceiptUri(item.uri)) {
    (form as unknown as { append(name: string, value: { uri: string; name: string; type: string }): void }).append(
      'file',
      { uri: item.uri, name: item.filename, type: item.mimeType },
    );
    return;
  }
  if (!bytes) {
    throw new Error('LOCAL_FILE_MISSING');
  }
  form.append('file', bytesToBlob(bytes, item.mimeType), item.filename);
}

function normalizeFailureCode(status: number, body: ParsedProblemBody): string {
  if (status === 413 || body.code === 'FILE_TOO_LARGE' || body.code === 'TOO_LARGE') {
    return 'TOO_LARGE';
  }
  if (body.code === 'CONSENT_METHOD_NOT_ALLOWED') {
    return 'CONSENT_METHOD_NOT_ALLOWED';
  }
  if (
    body.code === 'MODULE_DISABLED' ||
    body.code === 'MODULE_OFF' ||
    body.code === 'APP_DISABLED' ||
    (status === 404 && Boolean(body.message && /mô-đun|module|chưa được bật|chưa bật|disabled/i.test(body.message)))
  ) {
    return 'MEETINGS_MODULE_OFF';
  }
  if (body.code) return body.code;
  return `HTTP_${status}`;
}

function classifyHttpError(
  status: number,
  body: ParsedProblemBody,
  retryAfterSeconds: number | null,
  onKernelError?: (error: unknown) => void,
): Extract<MeetingRecordingUploadOutcome, { ok: false }> {
  const synthetic = { status, code: body.code ?? undefined, message: body.message ?? undefined };
  if (isMfaRequired(synthetic) || isStepUpRequired(synthetic)) {
    return { ok: false, kind: 'mfa', code: body.code ?? 'MFA_REQUIRED', retryAfterSeconds: null };
  }
  if (isUnauthenticated(synthetic) || isOrgAccessRevoked(synthetic)) {
    onKernelError?.(synthetic);
    return { ok: false, kind: 'auth', code: body.code ?? 'UNAUTHORIZED', retryAfterSeconds: null };
  }
  const normalizedCode = normalizeFailureCode(status, body);
  if (status === 429 || status === 503 || status >= 500 || status === 408) {
    return {
      ok: false,
      kind: 'transient',
      code: normalizedCode,
      retryAfterSeconds,
    };
  }
  return {
    ok: false,
    kind: 'permanent',
    code: normalizedCode,
    retryAfterSeconds: null,
  };
}

function classifyRpcError(
  error: unknown,
  onKernelError?: (error: unknown) => void,
): Extract<MeetingRecordingUploadOutcome, { ok: false }> {
  if (isMfaRequired(error) || isStepUpRequired(error)) {
    return { ok: false, kind: 'mfa', code: readErrorCodeAndStatus(error).code ?? 'MFA_REQUIRED', retryAfterSeconds: null };
  }
  if (isAuthBlockingError(error)) {
    onKernelError?.(error);
    return { ok: false, kind: 'auth', code: readErrorCodeAndStatus(error).code ?? 'UNAUTHORIZED', retryAfterSeconds: null };
  }
  const { code, status } = readErrorCodeAndStatus(error);
  if (code === 'CONSENT_METHOD_NOT_ALLOWED') {
    return { ok: false, kind: 'permanent', code: 'CONSENT_METHOD_NOT_ALLOWED', retryAfterSeconds: null };
  }
  if (isMeetingsModuleUnavailableError(error)) {
    return { ok: false, kind: 'permanent', code: 'MEETINGS_MODULE_OFF', retryAfterSeconds: null };
  }
  if (isMeetingForbiddenError(error)) {
    return { ok: false, kind: 'permanent', code: 'FORBIDDEN', retryAfterSeconds: null };
  }
  const rate = isRateLimitedError(error);
  if (rate.rateLimited) {
    return {
      ok: false,
      kind: 'transient',
      code: 'RATE_LIMITED',
      retryAfterSeconds: rate.retryAfterSeconds,
    };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, kind: 'transient', code: 'NETWORK_ERROR', retryAfterSeconds: null };
  }
  // The first call with this key is still being handled: ask again, it will answer with its meeting.
  if (status === 409 && code === 'RETRY') {
    return { ok: false, kind: 'transient', code: 'RETRY', retryAfterSeconds: null };
  }
  if (status !== null && (status >= 500 || status === 408)) {
    return { ok: false, kind: 'transient', code: code ?? `HTTP_${status}`, retryAfterSeconds: null };
  }
  // The key was used before with other details: the same call would be refused again, so it is not tried by itself. The member's own retry sends it with a new key.
  if (status === 422 && code === 'IDEMPOTENCY_MISMATCH') {
    return { ok: false, kind: 'permanent', code: 'IDEMPOTENCY_MISMATCH', retryAfterSeconds: null };
  }
  return { ok: false, kind: 'permanent', code: code ?? 'REFUSED', retryAfterSeconds: null };
}

async function resolveAudioBytes(
  item: QueuedMeetingRecording,
  memoryBytes: Uint8Array | null,
  blobPort: ReceiptBlobPort,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; code: string }> {
  if (memoryBytes && memoryBytes.byteLength > 0) {
    if (memoryBytes.byteLength > MAX_MEETING_AUDIO_BYTES) return { ok: false, code: 'TOO_LARGE' };
    return { ok: true, bytes: memoryBytes };
  }
  if (!item.uri || !isSafeLocalReceiptUri(item.uri)) {
    return { ok: false, code: 'LOCAL_FILE_MISSING' };
  }
  try {
    const bytes = await blobPort.readBytes(item.uri);
    if (bytes.byteLength === 0) return { ok: false, code: 'EMPTY_FILE' };
    if (bytes.byteLength > MAX_MEETING_AUDIO_BYTES) return { ok: false, code: 'TOO_LARGE' };
    return { ok: true, bytes };
  } catch {
    return { ok: false, code: 'LOCAL_FILE_UNREADABLE' };
  }
}

function parseMediaUploadResponse(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj['fileId'] === 'string' && obj['fileId'].trim().length > 0) {
    return obj['fileId'].trim();
  }
  return null;
}

async function uploadDirectAudio(params: {
  origin: string;
  headers: Record<string, string>;
  meetingId: string;
  item: QueuedMeetingRecording;
  bytes: Uint8Array | null;
  streamLocalFileInFormData: boolean;
  fetchFn: typeof fetch;
  isActive?: () => boolean;
  onKernelError?: (error: unknown) => void;
  nowMs?: () => number;
}): Promise<MeetingRecordingUploadOutcome | { retryWithStaged: true }> {
  const form = new FormData();
  form.append('kind', 'audio');
  const lengthSeconds = sendableLengthSeconds(params.item.lengthSeconds);
  if (lengthSeconds !== null) {
    form.append('lengthSeconds', String(lengthSeconds));
  }
  try {
    appendAudioFormFile(form, params.item, params.bytes, params.streamLocalFileInFormData);
  } catch (error) {
    if (error instanceof Error && error.message === 'LOCAL_FILE_MISSING') {
      return { ok: false, kind: 'permanent', code: 'LOCAL_FILE_MISSING', retryAfterSeconds: null };
    }
    throw error;
  }

  let response: Response;
  try {
    response = await params.fetchFn(`${params.origin}/api/meetings/${encodeURIComponent(params.meetingId)}/media`, {
      method: 'POST',
      headers: params.headers,
      body: form,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch (error) {
    if (params.isActive && !params.isActive()) {
      return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
    }
    return {
      ok: false,
      kind: 'transient',
      code: isLikelyNetworkError(error) ? 'NETWORK_ERROR' : 'REQUEST_ERROR',
      retryAfterSeconds: null,
    };
  }

  if (params.isActive && !params.isActive()) {
    return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
  }

  if (!response.ok) {
    const body = await parseErrorBody(response);
    if (params.isActive && !params.isActive()) return staleOutcome();
    if (response.status === 409 && body.code === 'MEDIA_ALREADY_RECORDED') {
      return { ok: true, meetingId: params.meetingId, fileId: params.item.serverFileId ?? null };
    }
    if (
      response.status === 413 &&
      (body.code === 'STAGED_UPLOAD_REQUIRED' ||
        (body.code === 'TOO_LARGE' && Boolean(body.message?.includes('/api/files/uploads'))))
    ) {
      return { retryWithStaged: true };
    }
    return classifyHttpError(response.status, body, parseRetryAfterSeconds(response, params.nowMs?.()), params.onKernelError);
  }

  const fileId = parseMediaUploadResponse(await response.json().catch(() => null));
  if (!fileId) {
    return { ok: false, kind: 'transient', code: 'INVALID_RESPONSE', retryAfterSeconds: null };
  }
  return { ok: true, meetingId: params.meetingId, fileId };
}

async function uploadStagedAudio(params: {
  origin: string;
  headers: Record<string, string>;
  meetingId: string;
  item: QueuedMeetingRecording;
  bytes: Uint8Array | null;
  streamLocalFileInFormData: boolean;
  fetchFn: typeof fetch;
  isActive?: () => boolean;
  onKernelError?: (error: unknown) => void;
  nowMs?: () => number;
}): Promise<MeetingRecordingUploadOutcome> {
  let grantRes: Response;
  try {
    grantRes = await params.fetchFn(`${params.origin}/api/files/uploads`, {
      method: 'POST',
      headers: { ...params.headers, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ purpose: 'meeting_audio' }),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch {
    if (params.isActive && !params.isActive()) {
      return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
    }
    return { ok: false, kind: 'transient', code: 'NETWORK_ERROR', retryAfterSeconds: null };
  }

  if (params.isActive && !params.isActive()) {
    return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
  }

  if (!grantRes.ok) {
    const body = await parseErrorBody(grantRes);
    if (params.isActive && !params.isActive()) return staleOutcome();
    return classifyHttpError(grantRes.status, body, parseRetryAfterSeconds(grantRes, params.nowMs?.()), params.onKernelError);
  }

  const grantRaw: unknown = await grantRes.json().catch(() => null);
  if (params.isActive && !params.isActive()) {
    return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
  }
  const grantObj =
    grantRaw && typeof grantRaw === 'object' && !Array.isArray(grantRaw)
      ? (grantRaw as Record<string, unknown>)
      : null;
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
    return { ok: false, kind: 'transient', code: 'INVALID_GRANT', retryAfterSeconds: null };
  }

  const fields = safePresignedFields(fieldsRaw as Record<string, unknown>);
  if (!fields) {
    return { ok: false, kind: 'transient', code: 'INVALID_GRANT', retryAfterSeconds: null };
  }
  const bucketForm = new FormData();
  for (const [k, v] of fields) bucketForm.append(k, v);
  try {
    appendAudioFormFile(bucketForm, params.item, params.bytes, params.streamLocalFileInFormData);
  } catch (error) {
    if (error instanceof Error && error.message === 'LOCAL_FILE_MISSING') {
      return { ok: false, kind: 'permanent', code: 'LOCAL_FILE_MISSING', retryAfterSeconds: null };
    }
    throw error;
  }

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
    if (params.isActive && !params.isActive()) {
      return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
    }
    return { ok: false, kind: 'transient', code: 'STORAGE_NETWORK_ERROR', retryAfterSeconds: null };
  }

  if (params.isActive && !params.isActive()) {
    return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
  }

  if (!bucketRes.ok) {
    return {
      ok: false,
      kind: bucketRes.status === 413 ? 'permanent' : 'transient',
      code: bucketRes.status === 413 ? 'TOO_LARGE' : `STORAGE_HTTP_${bucketRes.status}`,
      retryAfterSeconds: parseRetryAfterSeconds(bucketRes, params.nowMs?.()),
    };
  }

  const lengthSeconds = sendableLengthSeconds(params.item.lengthSeconds);
  let completeRes: Response;
  try {
    completeRes = await params.fetchFn(`${params.origin}/api/meetings/${encodeURIComponent(params.meetingId)}/media`, {
      method: 'POST',
      headers: { ...params.headers, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        uploadId,
        kind: 'audio',
        ...(lengthSeconds !== null ? { lengthSeconds } : {}),
      }),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch {
    if (params.isActive && !params.isActive()) {
      return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
    }
    return { ok: false, kind: 'transient', code: 'NETWORK_ERROR', retryAfterSeconds: null };
  }

  if (params.isActive && !params.isActive()) {
    return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
  }

  if (!completeRes.ok) {
    const body = await parseErrorBody(completeRes);
    if (params.isActive && !params.isActive()) return staleOutcome();
    if (completeRes.status === 409 && body.code === 'MEDIA_ALREADY_RECORDED') {
      return { ok: true, meetingId: params.meetingId, fileId: params.item.serverFileId ?? null };
    }
    return classifyHttpError(completeRes.status, body, parseRetryAfterSeconds(completeRes, params.nowMs?.()), params.onKernelError);
  }

  const fileId = parseMediaUploadResponse(await completeRes.json().catch(() => null));
  if (!fileId) {
    return { ok: false, kind: 'transient', code: 'INVALID_RESPONSE', retryAfterSeconds: null };
  }
  return { ok: true, meetingId: params.meetingId, fileId };
}

/**
 * Creates the meeting via `client.meetings.create` (with optional pre-tagged projectId/partyId and stale-target fallback),
 * flushes any queued live quick notes / `[mm:ss]` bookmarks via `client.meetings.notesAppend`,
 * then uploads & seals the recorded audio at `POST /api/meetings/:id/media`.
 */
async function createMeetingWithFallback(
  client: LudyClient,
  item: QueuedMeetingRecording,
  projectId: string | null,
  partyId: string | null,
  isActive?: () => boolean,
): Promise<{ meetingId: string }> {
  const lengthSeconds = sendableLengthSeconds(item.lengthSeconds);
  const basePayload = {
    ...(item.createKey ? { idempotencyKey: item.createKey } : {}),
    title: item.title,
    language: item.language,
    visibility: item.visibility,
    keepVideo: false,
    liveNotes: false,
    summaryTemplate: normalizeSummaryTemplate(item.summaryTemplate),
    consentMethod: item.consentMethod,
    consentNoticeVersion: item.consentNoticeVersion,
    ...(lengthSeconds !== null ? { lengthSeconds } : {}),
  };

  let attempt = 0;
  const callCreate = (nextProjectId: string | null, nextPartyId: string | null) => {
    // Each fallback runs only while the session that started the upload is still the active one.
    if (attempt > 0 && isActive && !isActive()) throw new StaleSessionAbort();
    attempt += 1;
    return client.meetings.create({
      ...basePayload,
      ...(nextProjectId ? { projectId: nextProjectId } : {}),
      ...(nextPartyId ? { partyId: nextPartyId } : {}),
    });
  };

  try {
    return await callCreate(projectId, partyId);
  } catch (error) {
    const { code } = readErrorCodeAndStatus(error);
    if (code === 'PROJECT_LINK_UNAVAILABLE' && projectId !== null) {
      try {
        return await callCreate(null, partyId);
      } catch (retryError) {
        if (readErrorCodeAndStatus(retryError).code === 'LINK_TARGET_NOT_FOUND' && partyId !== null) {
          return callCreate(null, null);
        }
        throw retryError;
      }
    }
    if (code === 'LINK_TARGET_NOT_FOUND' && (projectId !== null || partyId !== null)) {
      if (projectId !== null && partyId !== null) {
        try {
          return await callCreate(null, partyId);
        } catch (firstFallbackErr) {
          const firstCode = readErrorCodeAndStatus(firstFallbackErr).code;
          if (firstCode !== 'LINK_TARGET_NOT_FOUND') throw firstFallbackErr;
          try {
            return await callCreate(projectId, null);
          } catch (secondFallbackErr) {
            const secondCode = readErrorCodeAndStatus(secondFallbackErr).code;
            if (secondCode !== 'LINK_TARGET_NOT_FOUND' && secondCode !== 'PROJECT_LINK_UNAVAILABLE') {
              throw secondFallbackErr;
            }
            return callCreate(null, null);
          }
        }
      }
      return callCreate(null, null);
    }
    throw error;
  }
}

async function runBestEffortCheckpoint(fn: (() => Promise<void>) | undefined): Promise<void> {
  if (!fn) return;
  try {
    await fn();
  } catch {
    // Local queue persistence is a best-effort checkpoint after the server RPC already committed;
    // never misclassify a local store hiccup as a permanent RPC refusal.
  }
}

export async function uploadMeetingRecordingToServer(
  deps: MeetingRecordingUploadDeps,
  input: {
    scope: MeetingRecordingScope;
    item: QueuedMeetingRecording;
    memoryBytes: Uint8Array | null;
    isActive?: () => boolean;
    onMeetingCreated?: (meetingId: string) => Promise<void>;
    onMediaUploaded?: (meetingId: string, fileId: string | null) => Promise<void>;
    onAgendaLinked?: (status: 'linked' | 'skipped') => Promise<void>;
    onPendingNoteFlushed?: (remaining: PendingRecordingNote[]) => Promise<void>;
  },
): Promise<MeetingRecordingUploadOutcome> {
  if (input.isActive && !input.isActive()) {
    return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
  }
  const onKernelError = fencedKernelError(deps.onKernelError, input.isActive);

  const origin = normalizeServerUrl(input.scope.serverUrl);
  if (!origin) {
    return { ok: false, kind: 'permanent', code: 'INVALID_SERVER', retryAfterSeconds: null };
  }

  let token: string | null;
  try {
    token = await deps.getAccessToken();
  } catch {
    return { ok: false, kind: 'transient', code: 'NO_TOKEN', retryAfterSeconds: null };
  }
  if (!token) {
    return { ok: false, kind: 'transient', code: 'NO_TOKEN', retryAfterSeconds: null };
  }

  const pendingAgendaId = isValidUuid(input.item.agendaId) ? input.item.agendaId.toLowerCase() : null;
  let fileId = isValidUuid(input.item.serverFileId) ? input.item.serverFileId.toLowerCase() : null;
  const mediaAlreadyUploaded =
    Boolean(input.item.serverMeetingId) && (fileId !== null || input.item.mediaUploaded === true);
  const useStreamUri = !input.memoryBytes && canStreamLocalAudioUri(input.item, deps.streamLocalFileInFormData);
  let audioBytes: Uint8Array | null = null;
  let audioSizeBytes = input.item.sizeBytes;
  if (!mediaAlreadyUploaded) {
    if (useStreamUri) {
      // Written as negated comparisons so NaN fails both guards instead of slipping past them.
      if (!(typeof audioSizeBytes === 'number' && audioSizeBytes > 0)) {
        return { ok: false, kind: 'permanent', code: 'EMPTY_FILE', retryAfterSeconds: null };
      }
      if (!(Number.isFinite(audioSizeBytes) && audioSizeBytes <= MAX_MEETING_AUDIO_BYTES)) {
        return { ok: false, kind: 'permanent', code: 'TOO_LARGE', retryAfterSeconds: null };
      }
    } else {
      const loaded = await resolveAudioBytes(input.item, input.memoryBytes, deps.blobPort);
      if (!loaded.ok) {
        return { ok: false, kind: 'permanent', code: loaded.code, retryAfterSeconds: null };
      }
      audioBytes = loaded.bytes;
      audioSizeBytes = loaded.bytes.byteLength;
    }
  }

  let remainingNotes =
    input.item.notesFlushSkipped === true ? [] : sanitizePendingRecordingNotes(input.item.pendingNotes);
  let meetingId = input.item.serverMeetingId;
  const client =
    !meetingId || pendingAgendaId !== null || remainingNotes.length > 0
      ? deps.createClient(origin, input.scope.orgSlug, token)
      : null;

  if (!meetingId && client) {
    if (input.isActive && !input.isActive()) {
      return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
    }
    let created: { meetingId: string };
    try {
      const projectId = isValidUuid(input.item.projectId) ? input.item.projectId.toLowerCase() : null;
      const partyId = isValidUuid(input.item.partyId) ? input.item.partyId.toLowerCase() : null;
      created = await createMeetingWithFallback(client, input.item, projectId, partyId, input.isActive);
    } catch (error) {
      if (error instanceof StaleSessionAbort || (input.isActive && !input.isActive())) return staleOutcome();
      return classifyRpcError(error, onKernelError);
    }
    if (input.isActive && !input.isActive()) {
      return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
    }
    const createdMeetingId = created.meetingId;
    meetingId = createdMeetingId;
    const onMeetingCreated = input.onMeetingCreated;
    await runBestEffortCheckpoint(onMeetingCreated ? () => onMeetingCreated(createdMeetingId) : undefined);
  }

  if (!meetingId) {
    return { ok: false, kind: 'permanent', code: 'MEETING_NOT_FOUND', retryAfterSeconds: null };
  }
  const resolvedMeetingId = meetingId;

  if (remainingNotes.length > 0) {
    const notesAppend = client?.meetings?.notesAppend;
    if (typeof notesAppend !== 'function') {
      return { ok: false, kind: 'permanent', code: 'NOTES_APPEND_UNAVAILABLE', retryAfterSeconds: null };
    }
    const onPendingNoteFlushed = input.onPendingNoteFlushed;
    while (remainingNotes.length > 0) {
      if (input.isActive && !input.isActive()) {
        return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
      }
      const note = remainingNotes[0];
      if (!note) break;
      try {
        await notesAppend({
          meetingId,
          elapsedSeconds: note.elapsedSeconds,
          ...(note.text ? { text: note.text } : {}),
        });
      } catch (error) {
        if (input.isActive && !input.isActive()) return staleOutcome();
        const classified = classifyRpcError(error, onKernelError);
        if (classified.kind === 'permanent' && (classified.code === 'NOTES_TOO_LONG' || classified.code === 'VALIDATION')) {
          if (input.isActive && !input.isActive()) {
            return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
          }
          remainingNotes = [];
          await runBestEffortCheckpoint(onPendingNoteFlushed ? () => onPendingNoteFlushed(remainingNotes) : undefined);
          break;
        }
        if (classified.kind === 'permanent' && classified.code === 'COMMAND_NOT_FOUND') {
          return { ok: false, kind: 'permanent', code: 'NOTES_APPEND_UNAVAILABLE', retryAfterSeconds: null };
        }
        return classified;
      }
      if (input.isActive && !input.isActive()) {
        return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
      }
      remainingNotes = remainingNotes.slice(1);
      await runBestEffortCheckpoint(onPendingNoteFlushed ? () => onPendingNoteFlushed(remainingNotes) : undefined);
    }
  }

  if (!mediaAlreadyUploaded) {
    if (input.isActive && !input.isActive()) {
      return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
    }

    const headers: Record<string, string> = {
      ...requestHeaders(token, input.scope.orgSlug),
      'x-idempotency-key': input.item.idempotencyKey,
    };

    const getServerConfig =
      deps.getServerConfig ?? ((url: string) => fetchCaptureServerConfig(url, { fetchFn: deps.fetchFn, now: deps.now }));
    const serverConfig = await getServerConfig(origin);
    if (input.isActive && !input.isActive()) {
      return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
    }

    let mediaOutcome: MeetingRecordingUploadOutcome;
    if (serverConfig.uploads === 'presigned' && audioSizeBytes > DIRECT_MEETING_UPLOAD_MAX_BYTES) {
      mediaOutcome = await uploadStagedAudio({
        origin,
        headers,
        meetingId,
        item: input.item,
        bytes: audioBytes,
        streamLocalFileInFormData: useStreamUri,
        fetchFn: deps.fetchFn,
        ...(input.isActive ? { isActive: input.isActive } : {}),
        onKernelError,
        nowMs: deps.now,
      });
    } else {
      const direct = await uploadDirectAudio({
        origin,
        headers,
        meetingId,
        item: input.item,
        bytes: audioBytes,
        streamLocalFileInFormData: useStreamUri,
        fetchFn: deps.fetchFn,
        ...(input.isActive ? { isActive: input.isActive } : {}),
        onKernelError,
        nowMs: deps.now,
      });

      if ('retryWithStaged' in direct) {
        if (input.isActive && !input.isActive()) {
          return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
        }
        mediaOutcome = await uploadStagedAudio({
          origin,
          headers,
          meetingId,
          item: input.item,
          bytes: audioBytes,
          streamLocalFileInFormData: useStreamUri,
          fetchFn: deps.fetchFn,
          ...(input.isActive ? { isActive: input.isActive } : {}),
          onKernelError,
          nowMs: deps.now,
        });
      } else {
        mediaOutcome = direct;
      }
    }

    // Never mutate queue state via onMediaUploaded on a stale session; if the server already recorded the media,
    // the next active retry recovers cleanly via the 409 MEDIA_ALREADY_RECORDED handler.
    if (input.isActive && !input.isActive()) {
      return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
    }

    if (!mediaOutcome.ok) {
      return mediaOutcome;
    }

    const uploadedFileId = mediaOutcome.fileId;
    fileId = uploadedFileId;
    const onMediaUploaded = input.onMediaUploaded;
    await runBestEffortCheckpoint(
      onMediaUploaded ? () => onMediaUploaded(resolvedMeetingId, uploadedFileId) : undefined,
    );
  }

  // Link the calendar event only AFTER audio bytes have uploaded safely so failed/discarded
  // audio uploads never leave the calendar event attached to an audio-less empty meeting.
  if (pendingAgendaId) {
    const linkAgenda = client?.meetings?.agenda?.link;
    const onAgendaLinked = input.onAgendaLinked;
    if (typeof linkAgenda === 'function') {
      if (input.isActive && !input.isActive()) {
        return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
      }
      let linked = false;
      try {
        await linkAgenda({ agendaId: pendingAgendaId, meetingId });
        linked = true;
      } catch (error) {
        if (input.isActive && !input.isActive()) return staleOutcome();
        const classified = classifyRpcError(error, onKernelError);
        if (
          classified.kind === 'auth' ||
          classified.kind === 'mfa' ||
          classified.kind === 'transient' ||
          (classified.kind === 'permanent' && classified.code === 'MEETINGS_MODULE_OFF') ||
          (classified.kind === 'permanent' && classified.code === 'MEETING_NOT_FOUND')
        ) {
          return classified;
        }
      }
      if (input.isActive && !input.isActive()) {
        return { ok: false, kind: 'stale', code: 'STALE_SESSION', retryAfterSeconds: null };
      }
      await runBestEffortCheckpoint(
        onAgendaLinked ? () => onAgendaLinked(linked ? 'linked' : 'skipped') : undefined,
      );
    } else {
      await runBestEffortCheckpoint(onAgendaLinked ? () => onAgendaLinked('skipped') : undefined);
    }
  }

  return { ok: true, meetingId, fileId };
}

export type EnqueueMeetingRecordingResult =
  | { ok: true; item: QueuedMeetingRecording; items: QueuedMeetingRecording[] }
  | {
      ok: false;
      reason: ConsentGateErrorReason | AudioAssetValidationReason | 'queue_full' | 'invalid_scope';
    };

export interface MeetingRecordingDrainResult {
  items: QueuedMeetingRecording[];
  uploadedCount: number;
  failedCount: number;
  remainingQueued: number;
  stoppedReason: 'completed' | 'offline' | 'auth' | 'mfa' | 'stale-session';
}

export interface MeetingRecordingControllerDeps extends MeetingRecordingUploadDeps {
  store: MeetingRecordingQueueStore;
  crypto: CryptoPort;
  isScopeActive?: (scope: MeetingRecordingScope) => boolean;
}

export interface MeetingRecordingController {
  subscribe(listener: () => void): () => void;
  load(scope: MeetingRecordingScope): Promise<QueuedMeetingRecording[]>;
  enqueue(
    scope: MeetingRecordingScope,
    input: {
      title: string;
      language: MeetingLanguage;
      visibility: MeetingVisibility;
      summaryTemplate?: string | null | undefined;
      consentMethod: string | null | undefined;
      consentConfirmed: boolean;
      consentPolicy: MeetingConsentPolicy;
      role: OrgRole;
      projectId?: string | null;
      partyId?: string | null;
      agendaId?: string | null;
      pendingNotes?: PendingRecordingNote[];
      asset: RecordedMeetingAudio;
    },
    options?: { isOffline?: boolean; isReadOnly?: boolean; autoDrain?: boolean },
  ): Promise<EnqueueMeetingRecordingResult>;
  drain(
    scope: MeetingRecordingScope,
    options?: { force?: boolean; isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<MeetingRecordingDrainResult>;
  retryItem(
    scope: MeetingRecordingScope,
    itemId: string,
    options?: { isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<QueuedMeetingRecording[]>;
  retryAllFailed(
    scope: MeetingRecordingScope,
    options?: { isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<{ items: QueuedMeetingRecording[]; retriedCount: number }>;
  removeItem(scope: MeetingRecordingScope, itemId: string): Promise<QueuedMeetingRecording[]>;
  clearCompleted(scope: MeetingRecordingScope): Promise<QueuedMeetingRecording[]>;
  clearScope(scope: { serverUrl: string; orgId: string; userId: string; orgSlug?: string }): Promise<void>;
  clearAll(): Promise<void>;
  // True while an upload pass is running: the file sweep waits.
  isBusy(): boolean;
  // Tells the listeners the queue changed behind the controller's back (the file sweep removed an entry).
  refresh(): void;
}

const MAX_DRAIN_PASSES = 3;

// True when another entry of the scope names the same audio file (a recording saved again from the held card, say): its file is never deleted under it.
function fileStillNamed(uri: string, remaining: readonly QueuedMeetingRecording[]): boolean {
  const key = fileKeyOf(uri);
  return remaining.some((item) => item.uri !== null && fileKeyOf(item.uri) === key);
}

export function createMeetingRecordingController(deps: MeetingRecordingControllerDeps): MeetingRecordingController {
  const listeners = new Set<() => void>();
  const activeDrains = new Map<string, Promise<MeetingRecordingDrainResult>>();
  const pendingRedrain = new Map<string, { force: boolean }>();

  // Of these files, the ones no entry of this scope or of any other account names. None when the queue cannot be read to tell: a file is kept, never deleted under an entry. One
  // look at the queue serves all of them. `ownNames` is how many of the names the queue holds are the caller's own entry (an uploaded entry is still in the list).
  async function unnamedFiles(uris: readonly (string | null)[], remaining: readonly QueuedMeetingRecording[], ownNames = 0): Promise<string[]> {
    const candidates = uris.filter((uri): uri is string => Boolean(uri) && !fileStillNamed(uri as string, remaining));
    if (candidates.length === 0) return [];
    const snapshot = await deps.store.snapshot();
    if (!snapshot.readable) return [];
    const counts = new Map<string, number>();
    for (const name of snapshot.names) counts.set(fileKeyOf(name), (counts.get(fileKeyOf(name)) ?? 0) + 1);
    return candidates.filter((uri) => (counts.get(fileKeyOf(uri)) ?? 0) <= ownNames);
  }

  async function fileNamedElsewhere(uri: string, remaining: readonly QueuedMeetingRecording[], ownNames = 0): Promise<boolean> {
    return (await unnamedFiles([uri], remaining, ownNames)).length === 0;
  }

  function emit(): void {
    // A snapshot, so a listener that (un)subscribes mid-emit cannot skip or repeat one; a throwing listener never aborts the drain or starves the rest.
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch {
        // Listener failures are the subscriber's own; the queue state is already saved.
      }
    }
  }

  // One key per tenant however the scope was spelled (trailing slash, UUID casing), so two spellings never run parallel drains.
  function scopeKey(scope: { serverUrl: string; orgId: string; userId: string }): string {
    const server = normalizeServerUrl(scope.serverUrl) ?? scope.serverUrl.trim().toLowerCase();
    // Only UUIDs are case-insensitive: an opaque user id keeps its case so two distinct users never share a key.
    const id = (value: string) => {
      const trimmed = value.trim();
      return isValidUuid(trimmed) ? trimmed.toLowerCase() : trimmed;
    };
    return `${server}|${id(scope.orgId)}|${id(scope.userId)}`;
  }

  function isActive(scope: MeetingRecordingScope, expectedEpoch: number): boolean {
    if (deps.store.epoch() !== expectedEpoch) return false;
    if (deps.isScopeActive && !deps.isScopeActive(scope)) return false;
    return true;
  }

  function writeOpts(scope: MeetingRecordingScope, expectedEpoch: number) {
    return {
      expectedEpoch,
      isSessionStillActive: () => isActive(scope, expectedEpoch),
    };
  }

  async function drainInternal(
    scope: MeetingRecordingScope,
    initialOptions?: { force?: boolean; isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<MeetingRecordingDrainResult> {
    const key = scopeKey(scope);
    const startEpoch = deps.store.epoch();
    let initialItems = await deps.store.load(scope);

    if (!isActive(scope, startEpoch)) {
      pendingRedrain.delete(key);
      deps.store.markScopeForRecovery(scope);
      return { items: [], uploadedCount: 0, failedCount: 0, remainingQueued: 0, stoppedReason: 'stale-session' };
    }

    if (initialItems.some((item) => item.status === 'uploading')) {
      const recoverRes = await deps.store.update(
        scope,
        (current) => {
          if (!current.some((item) => item.status === 'uploading')) {
            return { items: current, write: false, result: undefined };
          }
          const nowMs = deps.now();
          return {
            items: current.map((item) =>
              item.status === 'uploading' ? { ...item, status: 'queued' as const, updatedAt: nowMs } : item,
            ),
            write: true,
            result: undefined,
          };
        },
        writeOpts(scope, startEpoch),
      );
      if (!isActive(scope, startEpoch)) {
        pendingRedrain.delete(key);
        deps.store.markScopeForRecovery(scope);
        return { items: [], uploadedCount: 0, failedCount: 0, remainingQueued: 0, stoppedReason: 'stale-session' };
      }
      if (recoverRes.saved) {
        initialItems = recoverRes.items;
        emit();
      }
    }

    if (initialOptions?.isOffline || initialOptions?.isReadOnly) {
      const remainingQueued = initialItems.filter((i) => i.status === 'queued').length;
      return { items: initialItems, uploadedCount: 0, failedCount: 0, remainingQueued, stoppedReason: 'offline' };
    }

    let uploadedCount = 0;
    let failedCount = 0;
    let stoppedReason: MeetingRecordingDrainResult['stoppedReason'] = 'completed';
    const attemptedIds = new Set<string>();
    let forcePass = initialOptions?.force === true;

    for (let pass = 0; pass < MAX_DRAIN_PASSES; pass += 1) {
      if (pass === 0) {
        const queuedBeforeStart = pendingRedrain.get(key);
        if (queuedBeforeStart) {
          pendingRedrain.delete(key);
          if (queuedBeforeStart.force) {
            forcePass = true;
          }
        }
      }
      if (forcePass) {
        attemptedIds.clear();
      }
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

        const markRes = await deps.store.update<QueuedMeetingRecording | null>(
          scope,
          (current) => {
            const target = current.find((i) => i.id === itemId);
            if (!target || target.status !== 'queued') {
              return { items: current, write: false, result: null };
            }
            // An entry saved before the create key existed (or one that lost it) gets its key HERE, in the same write that marks it uploading, before the first create call: a lost answer
            // then repeats the call with the same key and finds the meeting the first call made, instead of making a second one (#5866). An entry that already has a meeting needs none.
            const mintsKey = target.serverMeetingId === null && target.createKey === null;
            const nextItem: QueuedMeetingRecording = { ...target, ...(mintsKey ? { createKey: createIdempotencyKey(deps.crypto) } : {}), status: 'uploading', updatedAt: deps.now() };
            return {
              items: current.map((i) => (i.id === itemId ? nextItem : i)),
              write: true,
              result: nextItem,
            };
          },
          writeOpts(scope, startEpoch),
        );
        if (!markRes.saved) {
          if (!isActive(scope, startEpoch)) {
            stoppedReason = 'stale-session';
            break;
          }
          continue;
        }
        if (!markRes.result) continue;
        emit();

        const uploadingItem = markRes.result;
        const memBytes = deps.store.getMemoryBytes(scope, itemId);
        let outcome: MeetingRecordingUploadOutcome;
        try {
          outcome = await uploadMeetingRecordingToServer(deps, {
            scope,
            item: uploadingItem,
            memoryBytes: memBytes,
            isActive: () => isActive(scope, startEpoch),
            onMeetingCreated: async (createdMeetingId) => {
              if (!isActive(scope, startEpoch)) return;
              await deps.store.update(
                scope,
                (current) => {
                  const target = current.find((i) => i.id === itemId);
                  if (!target || target.serverMeetingId === createdMeetingId) {
                    return { items: current, write: false, result: undefined };
                  }
                  return {
                    items: current.map((i) =>
                      i.id === itemId ? { ...i, serverMeetingId: createdMeetingId, updatedAt: deps.now() } : i,
                    ),
                    write: true,
                    result: undefined,
                  };
                },
                writeOpts(scope, startEpoch),
              );
            },
            onMediaUploaded: async (uploadedMeetingId, uploadedFileId) => {
              if (!isActive(scope, startEpoch)) return;
              await deps.store.update(
                scope,
                (current) => {
                  const target = current.find((i) => i.id === itemId);
                  if (
                    !target ||
                    (target.serverMeetingId === uploadedMeetingId &&
                      target.serverFileId === uploadedFileId &&
                      target.mediaUploaded === true)
                  ) {
                    return { items: current, write: false, result: undefined };
                  }
                  return {
                    items: current.map((i) =>
                      i.id === itemId
                        ? {
                            ...i,
                            serverMeetingId: uploadedMeetingId,
                            serverFileId: uploadedFileId,
                            mediaUploaded: true,
                            updatedAt: deps.now(),
                          }
                        : i,
                    ),
                    write: true,
                    result: undefined,
                  };
                },
                writeOpts(scope, startEpoch),
              );
            },
            onAgendaLinked: async (linkStatus) => {
              if (!isActive(scope, startEpoch)) return;
              await deps.store.update(
                scope,
                (current) => {
                  const target = current.find((i) => i.id === itemId);
                  if (!target) {
                    return { items: current, write: false, result: undefined };
                  }
                  const { agendaId: _clearedAgenda, agendaLinkFailed: _clearedFailed, ...rest } = target;
                  if (linkStatus === 'linked') {
                    return {
                      items: current.map((i) =>
                        i.id === itemId ? { ...rest, updatedAt: deps.now() } : i,
                      ),
                      write: true,
                      result: undefined,
                    };
                  }
                  return {
                    items: current.map((i) =>
                      i.id === itemId ? { ...rest, agendaLinkFailed: true, updatedAt: deps.now() } : i,
                    ),
                    write: true,
                    result: undefined,
                  };
                },
                writeOpts(scope, startEpoch),
              );
            },
            onPendingNoteFlushed: async (remaining) => {
              if (!isActive(scope, startEpoch)) return;
              await deps.store.update(
                scope,
                (current) => {
                  const target = current.find((i) => i.id === itemId);
                  if (!target) return { items: current, write: false, result: undefined };
                  const next: QueuedMeetingRecording = { ...target, updatedAt: deps.now() };
                  if (remaining.length > 0) {
                    next.pendingNotes = remaining;
                  } else {
                    delete next.pendingNotes;
                  }
                  return {
                    items: current.map((i) => (i.id === itemId ? next : i)),
                    write: true,
                    result: undefined,
                  };
                },
                writeOpts(scope, startEpoch),
              );
            },
          });
        } catch {
          outcome = {
            ok: false,
            kind: 'transient',
            code: 'UNEXPECTED_ERROR',
            retryAfterSeconds: null,
          };
        }

        if (!isActive(scope, startEpoch) || (!outcome.ok && outcome.kind === 'stale')) {
          stoppedReason = 'stale-session';
          break;
        }

        const nowMs = deps.now();
        const applyRes = await deps.store.update<'uploaded' | 'auth' | 'mfa' | 'permanent' | 'transient' | 'missing'>(
          scope,
          (current) => {
            const target = current.find((i) => i.id === itemId);
            if (!target) return { items: current, write: false, result: 'missing' };

            if (outcome.ok) {
              const {
                pendingNotes: existingPendingNotes,
                notesFlushSkipped: existingNotesFlushSkipped,
                agendaId: _clearedAgenda,
                mediaUploaded: _clearedMediaUploaded,
                ...rest
              } = target;
              const preserveSkippedNotes =
                existingNotesFlushSkipped === true && Boolean(existingPendingNotes && existingPendingNotes.length > 0);
              const updated: QueuedMeetingRecording = {
                ...rest,
                ...(preserveSkippedNotes ? { pendingNotes: existingPendingNotes, notesFlushSkipped: true } : {}),
                status: 'uploaded',
                serverMeetingId: outcome.meetingId,
                serverFileId: outcome.fileId,
                nextRetryAt: null,
                retryable: false,
                lastErrorCode: null,
                updatedAt: nowMs,
              };
              return {
                items: current.map((i) => (i.id === itemId ? updated : i)),
                write: true,
                result: 'uploaded',
              };
            }

            if (outcome.kind === 'auth' || outcome.kind === 'mfa') {
              const updated: QueuedMeetingRecording = {
                ...target,
                status: 'queued',
                nextRetryAt: null,
                lastErrorCode: outcome.code,
                updatedAt: nowMs,
              };
              return {
                items: current.map((i) => (i.id === itemId ? updated : i)),
                write: true,
                result: outcome.kind,
              };
            }

            if (outcome.kind === 'permanent') {
              // The meeting this entry named is gone from the server (erased, for example, after a lost answer): not tried again by itself, the meeting may have been deleted on
              // purpose. The member's own retry makes a new meeting with a new create key and sends the recording to it.
              const meetingGone = outcome.code === 'MEETING_NOT_FOUND' && target.serverMeetingId !== null;
              // A create key the server saw with other details: visible, and the member's retry makes a new key.
              const keyMismatch = outcome.code === 'IDEMPOTENCY_MISMATCH' && target.serverMeetingId === null;
              const notesUnavailable = outcome.code === 'NOTES_APPEND_UNAVAILABLE';
              const updated: QueuedMeetingRecording = {
                ...target,
                status: 'failed',
                attempts: target.attempts + 1,
                nextRetryAt: null,
                retryable: meetingGone || keyMismatch || notesUnavailable,
                lastErrorCode: outcome.code,
                updatedAt: nowMs,
              };
              return {
                items: current.map((i) => (i.id === itemId ? updated : i)),
                write: true,
                result: 'permanent',
              };
            }

            const nextAttempts = target.attempts + 1;
            const exhausted = nextAttempts >= MAX_RECORDING_RETRY_ATTEMPTS;
            const backoffMs = computeRetryBackoffMs(nextAttempts, outcome.retryAfterSeconds);
            const updated: QueuedMeetingRecording = {
              ...target,
              status: exhausted ? 'failed' : 'queued',
              attempts: nextAttempts,
              nextRetryAt: exhausted ? null : nowMs + backoffMs,
              retryable: true,
              lastErrorCode: outcome.code,
              updatedAt: nowMs,
            };
            return {
              items: current.map((i) => (i.id === itemId ? updated : i)),
              write: true,
              result: 'transient',
            };
          },
          writeOpts(scope, startEpoch),
        );

        if (!applyRes.saved && applyRes.result !== 'missing') {
          stoppedReason = 'stale-session';
          break;
        }

        if (applyRes.result === 'uploaded') {
          uploadedCount += 1;
          deps.store.deleteMemoryBytes(scope, itemId);
          // The entry that was just uploaded still names its file (it stays in the list until it is cleared): only the other entries count, here and in the whole queue (one of
          // the names the queue holds is this entry's own).
          if (uploadingItem.uri && deps.deleteLocalFile && !(await fileNamedElsewhere(uploadingItem.uri, applyRes.items.filter((i) => i.id !== itemId), applyRes.items.some((i) => i.id === itemId) ? 1 : 0))) {
            await deps.deleteLocalFile(uploadingItem.uri).catch(() => undefined);
          }
        } else if (applyRes.result === 'permanent') {
          failedCount += 1;
          // An entry the member can retry (its meeting is gone) keeps its in-memory audio: a recording with no file behind it has nothing else to retry with.
          if (applyRes.items.find((i) => i.id === itemId)?.retryable !== true) deps.store.deleteMemoryBytes(scope, itemId);
        } else if (applyRes.result === 'auth') {
          stoppedReason = 'auth';
          emit();
          break;
        } else if (applyRes.result === 'mfa') {
          stoppedReason = 'mfa';
          emit();
          break;
        } else if (applyRes.result === 'transient') {
          const itemAfter = applyRes.items.find((i) => i.id === itemId);
          if (itemAfter?.status === 'failed') failedCount += 1;
        }
        emit();
      }

      if (stoppedReason !== 'completed') break;
      if (pass + 1 >= MAX_DRAIN_PASSES) break;
      const queuedRedrain = pendingRedrain.get(key);
      if (!queuedRedrain) break;
      pendingRedrain.delete(key);
      forcePass = queuedRedrain.force;
    }

    // Offline drains return early above without deleting pendingRedrain so queued online drains still chain.
    if (stoppedReason !== 'completed') {
      pendingRedrain.delete(key);
    }
    if (stoppedReason === 'stale-session') {
      deps.store.markScopeForRecovery(scope);
    }
    const finalItems = isActive(scope, startEpoch) ? await deps.store.load(scope) : [];
    // Offline drains return early above without deleting pendingRedrain so queued online drains still chain.
    if (stoppedReason !== 'completed') {
      pendingRedrain.delete(key);
    }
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
    scope: MeetingRecordingScope,
    options?: { force?: boolean; isOffline?: boolean; isReadOnly?: boolean },
  ): Promise<MeetingRecordingDrainResult> {
    const key = scopeKey(scope);
    const existing = activeDrains.get(key);
    if (existing) {
      if (!options?.isOffline && !options?.isReadOnly) {
        const prev = pendingRedrain.get(key);
        pendingRedrain.set(key, { force: Boolean(prev?.force || options?.force) });
        // If our follow-up request arrived while store.load, an offline pass, or pass 3 was finishing,
        // chain a fresh drain pass once the active promise settles.
        return existing.then((res) => {
          if (pendingRedrain.has(key) && (res.stoppedReason === 'completed' || res.stoppedReason === 'offline')) {
            const followUp = pendingRedrain.get(key);
            pendingRedrain.delete(key);
            return drain(scope, { force: followUp?.force === true });
          }
          const chained = activeDrains.get(key);
          if (chained && (res.stoppedReason === 'completed' || res.stoppedReason === 'offline')) {
            return chained;
          }
          return res;
        });
      }
      return existing;
    }
    const promise = drainInternal(scope, options)
      .catch((error: unknown) => {
        pendingRedrain.delete(key);
        throw error;
      })
      .finally(() => {
        if (activeDrains.get(key) === promise) {
          activeDrains.delete(key);
        }
      });
    activeDrains.set(key, promise);
    return promise;
  }

  function resetRecordingForRetry(target: QueuedMeetingRecording, nowMs: number): QueuedMeetingRecording {
    // After "the meeting is gone", the retry starts over: no meeting id, no uploaded file id, and a new create key (the old one would return the same erased meeting for 7 days).
    const startOver =
      (target.lastErrorCode === 'MEETING_NOT_FOUND' && target.serverMeetingId !== null) ||
      (target.lastErrorCode === 'IDEMPOTENCY_MISMATCH' && target.serverMeetingId === null);
    // On an explicit retry after NOTES_APPEND_UNAVAILABLE, skip the unsupported notesAppend step so audio upload
    // succeeds without looping forever while preserving pendingNotes + notesFlushSkipped on the entry.
    const skipUnavailableNotes =
      target.lastErrorCode === 'NOTES_APPEND_UNAVAILABLE' || target.notesFlushSkipped === true;
    const {
      agendaLinkFailed: _resetFailed,
      notesFlushSkipped: _existingNotesFlushSkipped,
      mediaUploaded: existingMediaUploaded,
      ...baseTarget
    } = target;
    const hasPendingNotes = Boolean(baseTarget.pendingNotes && baseTarget.pendingNotes.length > 0);
    return {
      ...baseTarget,
      ...(skipUnavailableNotes && hasPendingNotes ? { notesFlushSkipped: true } : {}),
      ...(!startOver && existingMediaUploaded === true ? { mediaUploaded: true } : {}),
      ...(startOver ? { serverMeetingId: null, serverFileId: null, createKey: createIdempotencyKey(deps.crypto) } : {}),
      status: 'queued',
      attempts: 0,
      nextRetryAt: null,
      retryable: true,
      lastErrorCode: null,
      updatedAt: nowMs,
    };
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
      if (!scope.serverUrl || !scope.orgId || !scope.orgSlug || !scope.userId) {
        return { ok: false, reason: 'invalid_scope' };
      }
      const consent = validatePreRecordingConsent({
        title: input.title,
        language: input.language,
        visibility: input.visibility,
        consentMethod: input.consentMethod,
        consentConfirmed: input.consentConfirmed,
        consentPolicy: input.consentPolicy,
        role: input.role,
      });
      if (!consent.ok) {
        return { ok: false, reason: consent.reason };
      }

      const validatedAudio = validateRecordedAudioAsset(input.asset);
      if (!validatedAudio.ok) {
        return { ok: false, reason: validatedAudio.reason };
      }

      const startEpoch = deps.store.epoch();
      if (!isActive(scope, startEpoch)) {
        return { ok: false, reason: 'invalid_scope' };
      }

      const nowMs = deps.now();
      const itemId = createIdempotencyKey(deps.crypto);
      const idempotencyKey = createIdempotencyKey(deps.crypto);
      const createKey = createIdempotencyKey(deps.crypto);
      const projectId = isValidUuid(input.projectId) ? input.projectId.toLowerCase() : null;
      const partyId = isValidUuid(input.partyId) ? input.partyId.toLowerCase() : null;
      const agendaId = isValidUuid(input.agendaId) ? input.agendaId.toLowerCase() : null;
      const pendingNotes = sanitizePendingRecordingNotes(input.pendingNotes);
      const newItem: QueuedMeetingRecording = {
        id: itemId,
        idempotencyKey,
        createKey,
        title: consent.value.title,
        language: consent.value.language,
        visibility: consent.value.visibility,
        summaryTemplate: normalizeSummaryTemplate(input.summaryTemplate),
        consentMethod: consent.value.consentMethod,
        consentNoticeVersion: consent.value.consentNoticeVersion,
        consentConfirmed: true,
        filename: validatedAudio.value.filename,
        mimeType: validatedAudio.value.mimeType,
        sizeBytes: validatedAudio.value.sizeBytes,
        lengthSeconds: validatedAudio.value.lengthSeconds,
        uri: validatedAudio.value.uri,
        status: 'queued',
        attempts: 0,
        nextRetryAt: null,
        retryable: true,
        lastErrorCode: null,
        serverMeetingId: null,
        serverFileId: null,
        ...(projectId ? { projectId } : {}),
        ...(partyId ? { partyId } : {}),
        ...(agendaId ? { agendaId } : {}),
        ...(pendingNotes.length > 0 ? { pendingNotes } : {}),
        createdAt: nowMs,
        updatedAt: nowMs,
      };

      if (validatedAudio.value.bytes && validatedAudio.value.bytes.byteLength > 0) {
        deps.store.putMemoryBytes(scope, itemId, validatedAudio.value.bytes);
      }

      // Only the entries still waiting for their upload fill the queue; an uploaded entry (its audio file is already gone) is dropped, oldest first, to make room.
      let pruned: QueuedMeetingRecording[] = [];
      const updateRes = await deps.store.update<'added' | 'queue_full'>(
        scope,
        (current) => {
          pruned = [];
          if (!queueHasRoomForRecording(current)) {
            return { items: current, write: false, result: 'queue_full' };
          }
          const kept = [...current];
          while (kept.length >= MAX_RECORDING_QUEUE_ITEMS) {
            const uploaded = kept.findIndex((item) => item.status === 'uploaded');
            if (uploaded < 0) break;
            const [dropped] = kept.splice(uploaded, 1);
            if (dropped) pruned.push(dropped);
          }
          return { items: [...kept, newItem], write: true, result: 'added' };
        },
        writeOpts(scope, startEpoch),
      );

      if (updateRes.result === 'queue_full') {
        deps.store.deleteMemoryBytes(scope, itemId);
        return { ok: false, reason: 'queue_full' };
      }
      if (!updateRes.saved) {
        deps.store.deleteMemoryBytes(scope, itemId);
        return { ok: false, reason: 'invalid_scope' };
      }

      for (const dropped of pruned) deps.store.deleteMemoryBytes(scope, dropped.id);
      // The file went with the upload; this only covers a delete that failed then.
      if (deps.deleteLocalFile) {
        for (const uri of await unnamedFiles(pruned.map((dropped) => dropped.uri), updateRes.items)) await deps.deleteLocalFile(uri).catch(() => undefined);
      }

      emit();

      if (options?.autoDrain !== false && !options?.isOffline && !options?.isReadOnly) {
        void drain(scope, {
          isOffline: options?.isOffline,
          isReadOnly: options?.isReadOnly,
        });
      }

      return { ok: true, item: newItem, items: updateRes.items };
    },

    drain,

    async retryItem(scope, itemId, options) {
      const startEpoch = deps.store.epoch();
      const res = await deps.store.update(
        scope,
        (current) => {
          const target = current.find((i) => i.id === itemId);
          if (!target || target.status === 'uploaded' || target.status === 'uploading') {
            return { items: current, write: false, result: undefined };
          }
          const updated = resetRecordingForRetry(target, deps.now());
          return {
            items: current.map((i) => (i.id === itemId ? updated : i)),
            write: true,
            result: undefined,
          };
        },
        writeOpts(scope, startEpoch),
      );
      if (res.saved) {
        emit();
        if (!options?.isOffline && !options?.isReadOnly) {
          void drain(scope, { force: true });
        }
      }
      return res.items;
    },

    async retryAllFailed(scope, options) {
      const startEpoch = deps.store.epoch();
      const res = await deps.store.update<number>(
        scope,
        (current) => {
          const retryableIds = new Set(selectRetryableFailedIds(current));
          if (retryableIds.size === 0) {
            return { items: current, write: false, result: 0 };
          }
          const nowMs = deps.now();
          return {
            items: current.map((i) => (retryableIds.has(i.id) ? resetRecordingForRetry(i, nowMs) : i)),
            write: true,
            result: retryableIds.size,
          };
        },
        writeOpts(scope, startEpoch),
      );
      if (res.saved && res.result > 0) {
        emit();
        if (!options?.isOffline && !options?.isReadOnly) {
          void drain(scope, { force: true });
        }
        return { items: res.items, retriedCount: res.result };
      }
      return { items: res.items, retriedCount: 0 };
    },

    async removeItem(scope, itemId) {
      const startEpoch = deps.store.epoch();
      let removedUri: string | null = null;
      const res = await deps.store.update(
        scope,
        (current) => {
          const target = current.find((i) => i.id === itemId);
          if (!target || target.status === 'uploading') {
            return { items: current, write: false, result: undefined };
          }
          removedUri = target.uri;
          return {
            items: current.filter((i) => i.id !== itemId),
            write: true,
            result: undefined,
          };
        },
        writeOpts(scope, startEpoch),
      );
      if (res.saved) {
        deps.store.deleteMemoryBytes(scope, itemId);
        if (removedUri && deps.deleteLocalFile && !(await fileNamedElsewhere(removedUri, res.items))) {
          await deps.deleteLocalFile(removedUri).catch(() => undefined);
        }
        emit();
      }
      return res.items;
    },

    async clearCompleted(scope) {
      const startEpoch = deps.store.epoch();
      let removed: QueuedMeetingRecording[] = [];
      const res = await deps.store.update(
        scope,
        (current) => {
          removed = [];
          const kept = current.filter((i) => {
            if (i.status === 'uploaded') {
              removed.push(i);
              return false;
            }
            return true;
          });
          if (kept.length === current.length) return { items: current, write: false, result: undefined };
          return { items: kept, write: true, result: undefined };
        },
        writeOpts(scope, startEpoch),
      );
      if (res.saved) {
        for (const entry of removed) deps.store.deleteMemoryBytes(scope, entry.id);
        // The file went with the upload; this covers a delete that failed then (the entry is the only thing that names it).
        if (deps.deleteLocalFile) {
          for (const uri of await unnamedFiles(removed.map((entry) => entry.uri), res.items)) await deps.deleteLocalFile(uri).catch(() => undefined);
        }
        emit();
      }
      return res.items;
    },

    async clearScope(scope) {
      pendingRedrain.delete(scopeKey(scope));
      let items: QueuedMeetingRecording[] = [];
      if (deps.deleteLocalFile) {
        try {
          items = await deps.store.load({
            serverUrl: scope.serverUrl,
            orgId: scope.orgId,
            orgSlug: scope.orgSlug ?? scope.orgId,
            userId: scope.userId,
          });
        } catch {
          // Corrupt local metadata never blocks sign-out: the entries are cleared regardless and the file sweep collects unnamed files later.
          items = [];
        }
      }
      await deps.store.clearScope(scope);
      // The entries go first, then the files they named, except a file an entry of another account on the phone still names (or when the queue cannot be read to tell): a file with no entry
      // left to name it is the sweep's, never lost to a delete under another account's entry.
      if (deps.deleteLocalFile) {
        for (const uri of await unnamedFiles(items.map((i) => i.uri), [])) await deps.deleteLocalFile(uri).catch(() => undefined);
      }
      emit();
    },

    isBusy() {
      return activeDrains.size > 0;
    },

    refresh() {
      emit();
    },

    async clearAll() {
      pendingRedrain.clear();
      const deleteLocalFile = deps.deleteLocalFile;
      const uris = new Set<string>();
      if (deleteLocalFile) {
        let scopes: MeetingRecordingScope[] = [];
        try {
          scopes = await deps.store.listScopes();
        } catch {
          scopes = [];
        }
        for (const scope of scopes) {
          let items: QueuedMeetingRecording[] = [];
          try {
            items = await deps.store.load(scope);
          } catch {
            items = [];
          }
          for (const item of items) {
            if (item.uri) uris.add(item.uri);
          }
        }
      }
      await deps.store.clear();
      pendingRedrain.clear();
      if (deleteLocalFile && uris.size > 0) {
        await Promise.all(
          Array.from(uris, (uri) => deleteLocalFile(uri).catch(() => undefined)),
        );
      }
      emit();
    },
  };
}
