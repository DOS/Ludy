// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain model, validation, RBAC/lifecycle guards, persistent encrypted offline field snag
// and site photo queue with stable client idempotency keys and idempotent FIFO flush, authenticated
// site verification photo upload & preview helpers, optimistic concurrency helpers, staleness
// fencing, single-flight action lock, and strongly-typed LudyClient RPC wrappers for Mobile
// Project Punch List, Site Photo Verification, Client Handover Sign-Off & Click-Only @Vy Advisor
// (Wave 43A Slice 1, issue #12882).

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  requestHeaders,
  type LudyClient,
} from '@ludy/client';
import type { CryptoPort } from '../../auth/pkce.ts';
import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';
import { normalizeServerUrl } from '../../config.ts';
import type { MessageKey } from '../../i18n.ts';
import {
  isSafeLocalReceiptUri,
  type CapturedReceiptAsset,
  type ReceiptBlobPort,
} from '../../platform/media.ts';
import {
  createIdempotencyKey,
  isValidOrgSlug,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  MAX_FILENAME_LENGTH,
  normalizeReceiptMimeType,
  sanitizeReceiptFilename,
  sniffReceiptBytes,
} from '../capture/validation.ts';
import { isValidUuid } from '../conversations/model.ts';
import {
  createScopedFieldOpsIdempotencyStore,
  type ScopedFieldOpsIdempotencyStore,
} from './field-ops-model.ts';
import type { TeamworkErrorKind } from './model.ts';
import { computeBytesSha256Hex } from './photo-queue.ts';
import type { CachedProjectStatus } from './projects-cache.ts';
import { encodeBytesToBase64Chunked } from './proofs-model.ts';
import { sanitizeHeaderFilename } from './task-photo-uploader.ts';

// ---------------------------------------------------------------------------
// Contract-Aligned Types & Constants (derived directly from LudyClient)
// ---------------------------------------------------------------------------

export type PunchItemListApiResult = Awaited<
  ReturnType<LudyClient['projects']['punchItems']['list']>
>;
export type PunchItemDetailApiResult = Awaited<
  ReturnType<LudyClient['projects']['punchItems']['get']>
>;
export type PunchListSummaryApiResult = Awaited<
  ReturnType<LudyClient['projects']['punchItems']['summary']>
>;
export type PunchItemMutateApiResult = Awaited<
  ReturnType<LudyClient['projects']['punchItems']['create']>
>;
export type PunchItemDeleteApiResult = Awaited<
  ReturnType<LudyClient['projects']['punchItems']['delete']>
>;
export type PunchItemPhotoDeleteApiResult = Awaited<
  ReturnType<LudyClient['projects']['punchItems']['deletePhoto']>
>;

export type HandoverListApiResult = Awaited<
  ReturnType<LudyClient['projects']['handovers']['list']>
>;
export type HandoverDetailApiResult = Awaited<
  ReturnType<LudyClient['projects']['handovers']['get']>
>;
export type HandoverMutateApiResult = Awaited<
  ReturnType<LudyClient['projects']['handovers']['create']>
>;
export type HandoverDeleteApiResult = Awaited<
  ReturnType<LudyClient['projects']['handovers']['delete']>
>;

export type PunchHandoverAdvisorApiResult = Awaited<
  ReturnType<LudyClient['projects']['punchHandover']['advisor']>
>;
export type PunchHandoverApplyProposalApiResult = Awaited<
  ReturnType<LudyClient['projects']['punchHandover']['applyProposal']>
>;

export type PunchItemView = PunchItemListApiResult['items'][number];
export type PunchListSummary = PunchItemListApiResult['summary'];
export type PunchItemPhotoItem = PunchItemDetailApiResult['photos'][number];
export type PunchItemStatus = PunchItemView['status'];
export type PunchItemSeverity = PunchItemView['severity'];
export type PunchItemPhotoKind = PunchItemPhotoItem['kind'];
export type PunchItemPhotoAllowedMime = NonNullable<PunchItemPhotoItem['contentType']>;
export type PunchItemStatusFilter = 'all' | PunchItemStatus;
export type PunchItemSeverityFilter = 'all' | PunchItemSeverity;

export type HandoverView = HandoverListApiResult['items'][number];
export type HandoverStatus = HandoverView['status'];
export type HandoverStatusFilter = 'all' | HandoverStatus;

export type PunchHandoverAdvisorVerdict = PunchHandoverAdvisorApiResult['verdict'];
export type PunchHandoverAdvisorAiState = PunchHandoverAdvisorApiResult['aiState'];
export type PunchHandoverAdvisorFinding = PunchHandoverAdvisorApiResult['findings'][number];
export type PunchHandoverAdvisorProposal = PunchHandoverAdvisorApiResult['proposals'][number];
export type PunchHandoverAdvisorSeverity = PunchHandoverAdvisorFinding['severity'];
export type PunchHandoverAdvisorPriority = PunchHandoverAdvisorProposal['priority'];
export type PunchHandoverAdvisorProposalKind = PunchHandoverAdvisorProposal['kind'];
export type PunchHandoverAdvisorFlagCode = PunchHandoverAdvisorFinding['flagCode'];

export interface PunchMemberPickerOption {
  userId: string;
  displayName: string;
}

export interface PunchSubcontractPickerOption {
  id: string;
  code: string;
  title: string;
}

export interface PunchTaskPickerOption {
  id: string;
  title: string;
  status: string;
}

export interface PunchHandoverClient {
  projects: {
    punchItems: Pick<
      LudyClient['projects']['punchItems'],
      'list' | 'get' | 'summary' | 'create' | 'update' | 'transition' | 'delete' | 'deletePhoto'
    >;
    handovers: Pick<
      LudyClient['projects']['handovers'],
      'list' | 'get' | 'create' | 'update' | 'markReady' | 'sign' | 'void' | 'delete'
    >;
    punchHandover: Pick<
      LudyClient['projects']['punchHandover'],
      'advisor' | 'applyProposal'
    >;
    board?: Pick<LudyClient['projects'], 'board'>['board'] | undefined;
    subcontracts?: Pick<LudyClient['projects']['subcontracts'], 'list'> | undefined;
  };
}

export const PUNCH_ITEM_STATUSES: readonly PunchItemStatus[] = [
  'open',
  'in_progress',
  'ready_for_verify',
  'verified',
  'waived',
];
export const PUNCH_ITEM_STATUS_FILTERS: readonly PunchItemStatusFilter[] = [
  'all',
  ...PUNCH_ITEM_STATUSES,
];

export const PUNCH_ITEM_SEVERITIES: readonly PunchItemSeverity[] = ['critical', 'major', 'minor'];
export const PUNCH_ITEM_SEVERITY_FILTERS: readonly PunchItemSeverityFilter[] = [
  'all',
  ...PUNCH_ITEM_SEVERITIES,
];

export const PUNCH_PHOTO_KINDS: readonly PunchItemPhotoKind[] = ['before', 'after', 'verification'];
export const PUNCH_PHOTO_ALLOWED_MIMES: readonly PunchItemPhotoAllowedMime[] = [
  'image/jpeg',
  'image/png',
  'image/webp',
];

export const HANDOVER_STATUSES: readonly HandoverStatus[] = ['draft', 'ready', 'signed', 'voided'];
export const HANDOVER_STATUS_FILTERS: readonly HandoverStatusFilter[] = [
  'all',
  ...HANDOVER_STATUSES,
];

export const ALLOWED_PUNCH_ITEM_TRANSITIONS: Readonly<
  Record<PunchItemStatus, readonly PunchItemStatus[]>
> = {
  open: ['in_progress', 'ready_for_verify', 'waived'],
  in_progress: ['open', 'ready_for_verify', 'waived'],
  ready_for_verify: ['in_progress', 'verified', 'waived'],
  verified: ['open'],
  waived: ['open'],
};

export const PUNCH_ITEM_CODE_MAX = 64;
export const PUNCH_ITEM_TITLE_MAX = 200;
export const PUNCH_ITEM_DESCRIPTION_MAX = 4000;
export const PUNCH_ITEM_LOCATION_MAX = 200;
export const PUNCH_ITEM_RESOLUTION_NOTE_MAX = 4000;
export const PUNCH_ITEM_SEARCH_MAX = 120;
export const PUNCH_PHOTO_CAPTION_MAX = 500;
export const PUNCH_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export const PUNCH_PHOTOS_MAX_PER_ITEM = 30;
export const PUNCH_ITEM_LIST_STEP = 25;
export const PUNCH_ITEM_LIST_LIMIT_MAX = 100;

export const HANDOVER_NUMBER_MAX = 64;
export const HANDOVER_TITLE_MAX = 200;
export const HANDOVER_SCOPE_SUMMARY_MAX = 8000;
export const HANDOVER_CLIENT_NAME_MAX = 200;
export const HANDOVER_CLIENT_CONTACT_MAX = 200;
export const HANDOVER_SIGNED_BY_MAX = 200;
export const HANDOVER_LIST_LIMIT_MAX = 50;

export const MAX_OFFLINE_PUNCH_ITEMS = 30;
export const MAX_OFFLINE_PUNCH_PHOTOS = 30;
export const MAX_OFFLINE_PHOTOS_PER_DRAFT = 6;
export const MAX_PUNCH_QUEUE_CHUNK_BYTES = 1600;
export const MAX_PUNCH_SYNC_ATTEMPTS = 5;
export const BASE_PUNCH_SYNC_BACKOFF_MS = 5_000;
export const MAX_PUNCH_SYNC_BACKOFF_MS = 300_000;
export const MAX_PUNCH_PHOTO_PREVIEW_CACHE = 12;

/**
 * Server purges idempotency keys 7 days after creation. Refuse replaying an `outcomeUnknown`
 * draft once 6 days have elapsed since `firstSentAt` (24-hour safety margin).
 */
export const MAX_PUNCH_IDEMPOTENCY_REPLAY_AGE_MS = 6 * 24 * 60 * 60 * 1000;

const ALLOWED_MIME_SET: ReadonlySet<string> = new Set(PUNCH_PHOTO_ALLOWED_MIMES);
const ALLOWED_PHOTO_KIND_SET: ReadonlySet<string> = new Set(PUNCH_PHOTO_KINDS);
const ALLOWED_SEVERITY_SET: ReadonlySet<string> = new Set(PUNCH_ITEM_SEVERITIES);
const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const YMD_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/;

export type PunchHandoverErrorKind =
  | TeamworkErrorKind
  | 'stale'
  | 'locked'
  | 'open-critical'
  | 'duplicate-code'
  | 'photo-limit'
  | 'validation';

export type PunchHandoverActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      kind: PunchHandoverErrorKind;
      code: string | null;
      message: string | null;
    };

export const sharedPunchHandoverIdempotencyStore: ScopedFieldOpsIdempotencyStore =
  createScopedFieldOpsIdempotencyStore();

export function shouldRetainPunchIdempotencyKeyAfterError(
  kind: PunchHandoverErrorKind,
  code?: string | null,
): boolean {
  if (code === 'IDEMPOTENCY_MISMATCH') return false;
  if (code === 'RETRY') return true;
  return kind === 'offline' || kind === 'generic' || kind === 'mfa';
}

// ---------------------------------------------------------------------------
// Input Validation & Photo Asset Validation
// ---------------------------------------------------------------------------

export function isValidPunchCode(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length > 0 && CODE_PATTERN.test(trimmed);
}

export function isValidPunchLocalDate(raw: string): boolean {
  const trimmed = raw.trim();
  if (!YMD_DATE_RE.test(trimmed)) return false;
  const parts = trimmed.split('-');
  const year = parseInt(parts[0] ?? '', 10);
  const month = parseInt(parts[1] ?? '', 10);
  const day = parseInt(parts[2] ?? '', 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

export type PunchDraftValidationError = 'titleRequired' | 'codeInvalid' | 'dateInvalid';

export function validatePunchItemFormInput(input: {
  code?: string;
  title: string;
  dueDate?: string;
}): { ok: true } | { ok: false; reason: PunchDraftValidationError } {
  if (input.title.trim().length === 0) {
    return { ok: false, reason: 'titleRequired' };
  }
  const trimmedCode = (input.code ?? '').trim();
  if (trimmedCode.length > 0 && !isValidPunchCode(trimmedCode)) {
    return { ok: false, reason: 'codeInvalid' };
  }
  const trimmedDue = (input.dueDate ?? '').trim();
  if (trimmedDue.length > 0 && !isValidPunchLocalDate(trimmedDue)) {
    return { ok: false, reason: 'dateInvalid' };
  }
  return { ok: true };
}

export type HandoverFormValidationError = 'titleRequired' | 'codeInvalid' | 'dateInvalid';

export function validateHandoverFormInput(input: {
  handoverNumber?: string;
  title: string;
  handoverDate: string;
}): { ok: true } | { ok: false; reason: HandoverFormValidationError } {
  if (input.title.trim().length === 0) {
    return { ok: false, reason: 'titleRequired' };
  }
  const trimmedNumber = (input.handoverNumber ?? '').trim();
  if (trimmedNumber.length > 0 && !isValidPunchCode(trimmedNumber)) {
    return { ok: false, reason: 'codeInvalid' };
  }
  if (!isValidPunchLocalDate(input.handoverDate)) {
    return { ok: false, reason: 'dateInvalid' };
  }
  return { ok: true };
}

export type PunchPhotoValidationReason =
  | 'empty'
  | 'too_large'
  | 'unsupported_type'
  | 'invalid_source';

export interface ValidatedPunchPhotoAsset {
  uri: string | null;
  bytes: Uint8Array | null;
  filename: string;
  mimeType: PunchItemPhotoAllowedMime;
  sizeBytes: number;
}

export type PunchPhotoValidationResult =
  | { ok: true; value: ValidatedPunchPhotoAsset }
  | { ok: false; reason: PunchPhotoValidationReason };

export function isAllowedPunchPhotoMime(
  mime: string | null | undefined,
): mime is PunchItemPhotoAllowedMime {
  if (typeof mime !== 'string') return false;
  const normalized = normalizeReceiptMimeType(mime);
  return normalized !== null && ALLOWED_MIME_SET.has(normalized);
}

/**
 * Validates a captured/picked site verification photo before queuing or uploading:
 * strictly enforces JPEG/PNG/WebP only (rejects PDF, SVG, HTML, scripts), <= 10 MiB,
 * non-empty size, safe local device URI, and magic-byte match when bytes are present.
 */
export function validatePunchPhotoAsset(
  asset: CapturedReceiptAsset,
): PunchPhotoValidationResult {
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
  if (effectiveSize > PUNCH_PHOTO_MAX_BYTES) {
    return { ok: false, reason: 'too_large' };
  }

  const declared = normalizeReceiptMimeType(asset.mimeType);
  if (!declared || !ALLOWED_MIME_SET.has(declared)) {
    return { ok: false, reason: 'unsupported_type' };
  }

  let resolvedMime = declared as PunchItemPhotoAllowedMime;
  if (bytes) {
    const sniffed = sniffReceiptBytes(bytes);
    if (!sniffed || !ALLOWED_MIME_SET.has(sniffed) || sniffed !== declared) {
      return { ok: false, reason: 'unsupported_type' };
    }
    resolvedMime = sniffed as PunchItemPhotoAllowedMime;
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

export function countTotalPunchPhotos(items: readonly Pick<PunchItemView, 'photoCount'>[]): number {
  let total = 0;
  for (const item of items) {
    total += Math.max(0, item.photoCount);
  }
  return total;
}

// ---------------------------------------------------------------------------
// RBAC & Lifecycle Guards (1:1 parity with backend modules/projects/src/punch-handover.ts)
// ---------------------------------------------------------------------------

export function canMutatePunchItems(
  canWrite: boolean,
  projectStatus: CachedProjectStatus | string,
): boolean {
  return canWrite === true && projectStatus !== 'archived';
}

export function canManagePunchHandover(
  canManage: boolean,
  projectStatus: CachedProjectStatus | string,
): boolean {
  return canManage === true && projectStatus !== 'archived';
}

/**
 * Matches Wave 42B S3 backend RBAC: viewers cannot call advisor; members with write permission
 * can run read-only advisor output; only managers can apply proposals.
 */
export function canUsePunchHandoverAdvisor(canWrite: boolean, canManage: boolean): boolean {
  return canManage === true || canWrite === true;
}

export function canApplyPunchHandoverProposal(
  canManage: boolean,
  projectStatus: CachedProjectStatus | string,
): boolean {
  return canManagePunchHandover(canManage, projectStatus);
}

export function isPunchItemLocked(item: Pick<PunchItemView, 'status'>): boolean {
  return item.status === 'verified' || item.status === 'waived';
}

export function canEditPunchItem(
  item: Pick<PunchItemView, 'status'>,
  opts: { canWrite: boolean; projectStatus: CachedProjectStatus | string },
): boolean {
  return canMutatePunchItems(opts.canWrite, opts.projectStatus) && !isPunchItemLocked(item);
}

export function canDowngradeCriticalSeverity(
  item: Pick<PunchItemView, 'severity'>,
  opts: { canManage: boolean; projectStatus: CachedProjectStatus | string },
): boolean {
  return (
    item.severity !== 'critical' || canManagePunchHandover(opts.canManage, opts.projectStatus)
  );
}

export function punchTransitionRequiresManager(
  fromStatus: PunchItemStatus,
  toStatus: PunchItemStatus,
): boolean {
  return (
    toStatus === 'verified' ||
    toStatus === 'waived' ||
    fromStatus === 'verified' ||
    fromStatus === 'waived'
  );
}

export function allowedPunchTransitionsForRole(
  currentStatus: PunchItemStatus,
  opts: {
    canWrite: boolean;
    canManage: boolean;
    projectStatus: CachedProjectStatus | string;
  },
): PunchItemStatus[] {
  if (!canMutatePunchItems(opts.canWrite, opts.projectStatus)) return [];
  const canManageActive = canManagePunchHandover(opts.canManage, opts.projectStatus);
  return ALLOWED_PUNCH_ITEM_TRANSITIONS[currentStatus].filter(
    (next) => !punchTransitionRequiresManager(currentStatus, next) || canManageActive,
  );
}

export function canDeletePunchItem(
  item: Pick<PunchItemView, 'status'>,
  opts: { canManage: boolean; projectStatus: CachedProjectStatus | string },
): boolean {
  return canManagePunchHandover(opts.canManage, opts.projectStatus) && item.status !== 'verified';
}

export function canUploadPunchPhoto(
  item: Pick<PunchItemView, 'status'>,
  photoCount: number,
  opts: { canWrite: boolean; projectStatus: CachedProjectStatus | string },
): boolean {
  return canEditPunchItem(item, opts) && photoCount < PUNCH_PHOTOS_MAX_PER_ITEM;
}

export function canDeletePunchPhoto(
  item: Pick<PunchItemView, 'status'>,
  photo: Pick<PunchItemPhotoItem, 'createdBy'>,
  opts: {
    canWrite: boolean;
    canManage: boolean;
    currentUserId?: string | null | undefined;
    projectStatus: CachedProjectStatus | string;
  },
): boolean {
  if (!canEditPunchItem(item, opts)) return false;
  if (canManagePunchHandover(opts.canManage, opts.projectStatus)) return true;
  return Boolean(opts.currentUserId) && photo.createdBy === opts.currentUserId;
}

export function isHandoverSignedImmutable(handover: Pick<HandoverView, 'status'>): boolean {
  return handover.status === 'signed';
}

export function canEditHandover(
  handover: Pick<HandoverView, 'status'>,
  canManageActive: boolean,
): boolean {
  return canManageActive && (handover.status === 'draft' || handover.status === 'ready');
}

export function canMarkHandoverReady(
  handover: Pick<HandoverView, 'status'>,
  canManageActive: boolean,
): boolean {
  return canManageActive && handover.status === 'draft';
}

export function canSignHandover(
  handover: Pick<HandoverView, 'status'>,
  canManageActive: boolean,
): boolean {
  return canManageActive && handover.status === 'ready';
}

export function canVoidHandover(
  handover: Pick<HandoverView, 'status'>,
  canManageActive: boolean,
): boolean {
  return canManageActive && (handover.status === 'draft' || handover.status === 'ready');
}

export function canDeleteHandover(
  handover: Pick<HandoverView, 'status'>,
  canManageActive: boolean,
): boolean {
  return canManageActive && handover.status === 'draft';
}

export function requiresOpenCriticalAck(
  summary: Pick<PunchListSummary, 'openCriticalCount'> | null | undefined,
): boolean {
  return (summary?.openCriticalCount ?? 0) > 0;
}

export function canLoadMorePunchItems(params: {
  itemCount: number;
  currentLimit: number;
  loadingMore: boolean;
  loadingList: boolean;
  refreshing: boolean;
  isOfflineOrReadOnly: boolean;
}): boolean {
  return (
    params.itemCount >= params.currentLimit &&
    params.currentLimit < PUNCH_ITEM_LIST_LIMIT_MAX &&
    !params.loadingMore &&
    !params.loadingList &&
    !params.refreshing &&
    !params.isOfflineOrReadOnly
  );
}

// ---------------------------------------------------------------------------
// Synchronous Local Cache Transitions
// ---------------------------------------------------------------------------

export function applyMutatedPunchItemToList(
  items: readonly PunchItemView[],
  updated: PunchItemView,
  filters?: {
    statusFilter?: PunchItemStatusFilter;
    severityFilter?: PunchItemSeverityFilter;
  },
): PunchItemView[] {
  const matchesStatus =
    !filters?.statusFilter ||
    filters.statusFilter === 'all' ||
    updated.status === filters.statusFilter;
  const matchesSeverity =
    !filters?.severityFilter ||
    filters.severityFilter === 'all' ||
    updated.severity === filters.severityFilter;

  const index = items.findIndex((item) => item.id === updated.id);
  if (!matchesStatus || !matchesSeverity) {
    return index === -1 ? [...items] : items.filter((item) => item.id !== updated.id);
  }
  if (index === -1) return [updated, ...items];
  const next = [...items];
  next[index] = updated;
  return next;
}

export function removeDeletedPunchItemFromList(
  items: readonly PunchItemView[],
  punchItemId: string,
): PunchItemView[] {
  return items.filter((item) => item.id !== punchItemId);
}

export function applyMutatedHandoverToList(
  items: readonly HandoverView[],
  updated: HandoverView,
  statusFilter?: HandoverStatusFilter,
): HandoverView[] {
  const matchesStatus = !statusFilter || statusFilter === 'all' || updated.status === statusFilter;
  const index = items.findIndex((item) => item.id === updated.id);
  if (!matchesStatus) {
    return index === -1 ? [...items] : items.filter((item) => item.id !== updated.id);
  }
  if (index === -1) return [updated, ...items];
  const next = [...items];
  next[index] = updated;
  return next;
}

export function removeDeletedHandoverFromList(
  items: readonly HandoverView[],
  handoverId: string,
): HandoverView[] {
  return items.filter((item) => item.id !== handoverId);
}

// ---------------------------------------------------------------------------
// Error Extraction & Classification
// ---------------------------------------------------------------------------

export function extractPunchHandoverErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const info = readErrorCodeAndStatus(err);
  if (info.code) return info.code;
  const e = err as { code?: unknown; data?: { code?: unknown } };
  if (typeof e.data?.code === 'string' && e.data.code) return e.data.code;
  if (typeof e.code === 'string' && e.code) return e.code;
  return null;
}

export function isPunchItemStaleError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_PUNCH_ITEM_STALE';
}

export function isHandoverStaleError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_HANDOVER_STALE';
}

export function isPunchItemLockedError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_PUNCH_ITEM_LOCKED';
}

export function isHandoverSignedImmutableError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_HANDOVER_SIGNED_IMMUTABLE';
}

export function isHandoverLockedError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_HANDOVER_LOCKED';
}

export function isOpenCriticalHandoverError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_HANDOVER_OPEN_CRITICAL_PUNCH_ITEMS';
}

export function isPunchItemCodeExistsError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_PUNCH_ITEM_CODE_EXISTS';
}

export function isHandoverNumberExistsError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_HANDOVER_NUMBER_EXISTS';
}

export function isPunchPhotoLimitError(err: unknown): boolean {
  return extractPunchHandoverErrorCode(err) === 'PROJECT_PUNCH_ITEM_PHOTO_LIMIT';
}

export function classifyPunchHandoverError(
  err: unknown,
  onKernelError?: (error: unknown) => void,
): { kind: PunchHandoverErrorKind; code: string | null; message: string | null } {
  const code = extractPunchHandoverErrorCode(err);
  const info = readErrorCodeAndStatus(err);
  const message = err instanceof Error ? err.message : null;

  if (isUnauthenticated(err)) {
    onKernelError?.(err);
    return { kind: 'auth', code, message };
  }
  if (isOrgAccessRevoked(err)) {
    onKernelError?.(err);
    return { kind: 'forbidden', code, message };
  }
  if (isMfaRequired(err) || isStepUpRequired(err)) {
    return { kind: 'mfa', code, message };
  }
  if (isPunchItemStaleError(err) || isHandoverStaleError(err)) {
    return { kind: 'stale', code, message };
  }
  if (
    isPunchItemLockedError(err) ||
    isHandoverSignedImmutableError(err) ||
    isHandoverLockedError(err)
  ) {
    return { kind: 'locked', code, message };
  }
  if (isOpenCriticalHandoverError(err)) {
    return { kind: 'open-critical', code, message };
  }
  if (isPunchItemCodeExistsError(err) || isHandoverNumberExistsError(err)) {
    return { kind: 'duplicate-code', code, message };
  }
  if (isPunchPhotoLimitError(err)) {
    return { kind: 'photo-limit', code, message };
  }
  if (code === 'MODULE_OFF' || code === 'MODULE_DISABLED' || code === 'MODULE_NOT_ENABLED') {
    return { kind: 'module-disabled', code, message };
  }
  if (info.status === 403 || code === 'FORBIDDEN' || code === 'PROJECT_MANAGER_REQUIRED') {
    return { kind: 'forbidden', code, message };
  }
  if (
    info.status === 404 ||
    code === 'NOT_FOUND' ||
    code === 'PROJECT_NOT_FOUND' ||
    code === 'PROJECT_PUNCH_ITEM_NOT_FOUND' ||
    code === 'PROJECT_HANDOVER_NOT_FOUND' ||
    code === 'PROJECT_PUNCH_ITEM_PHOTO_NOT_FOUND'
  ) {
    return { kind: 'not-found', code, message };
  }
  if (code === 'RETRY') {
    return { kind: 'generic', code, message };
  }
  if (info.status === 409 || code === 'IDEMPOTENCY_MISMATCH') {
    return { kind: 'conflict', code, message };
  }
  if (info.status === 400 || info.status === 422) {
    return { kind: 'validation', code, message };
  }
  if (info.status === null && isLikelyNetworkError(err)) {
    return { kind: 'offline', code: code ?? 'NETWORK', message };
  }
  return { kind: 'generic', code, message };
}

// ---------------------------------------------------------------------------
// Staleness Fencing, Single-Flight Action Lock & Proposal Signature
// ---------------------------------------------------------------------------

export interface PunchHandoverRequestToken {
  scopeKey: string;
  projectId: string;
  seq: number;
}

export interface PunchHandoverRequestFence {
  next(scopeKey: string, projectId: string): PunchHandoverRequestToken;
  invalidate(): void;
  isCurrent(token: PunchHandoverRequestToken): boolean;
}

export function createPunchHandoverRequestFence(): PunchHandoverRequestFence {
  let activeScope = '';
  let activeProjectId = '';
  let counter = 0;
  return {
    next(scopeKey: string, projectId: string): PunchHandoverRequestToken {
      counter += 1;
      activeScope = scopeKey;
      activeProjectId = projectId;
      return { scopeKey, projectId, seq: counter };
    },
    invalidate(): void {
      counter += 1;
      activeScope = '';
      activeProjectId = '';
    },
    isCurrent(token: PunchHandoverRequestToken): boolean {
      return (
        token.seq === counter &&
        token.scopeKey === activeScope &&
        token.projectId === activeProjectId
      );
    },
  };
}

export interface PunchHandoverActionLock {
  isBusy(key: string): boolean;
  tryAcquire(key: string): boolean;
  release(key: string): void;
  lockedKeys(): ReadonlySet<string>;
}

export function createPunchHandoverActionLock(): PunchHandoverActionLock {
  const active = new Set<string>();
  return {
    isBusy(key: string): boolean {
      return active.has(key);
    },
    tryAcquire(key: string): boolean {
      const k = key.trim();
      if (!k || active.has(k)) return false;
      active.add(k);
      return true;
    },
    release(key: string): void {
      active.delete(key.trim());
    },
    lockedKeys(): ReadonlySet<string> {
      return new Set(active);
    },
  };
}

export function buildPunchHandoverProposalSignature(
  proposal: Pick<
    PunchHandoverAdvisorProposal,
    'kind' | 'punchItemId' | 'handoverId' | 'title' | 'description' | 'location' | 'severity'
  >,
): string {
  const normTitle = proposal.title.trim().replace(/\s+/g, ' ').toLowerCase();
  const normDesc = proposal.description.trim().replace(/\s+/g, ' ').toLowerCase();
  const normLoc = proposal.location.trim().replace(/\s+/g, ' ').toLowerCase();
  return `${proposal.kind}:${proposal.punchItemId ?? ''}:${proposal.handoverId ?? ''}:${proposal.severity}:${normLoc}:${normTitle}:${normDesc}`;
}

// ---------------------------------------------------------------------------
// Label & Tone Helpers
// ---------------------------------------------------------------------------

export function punchStatusLabelKey(status: PunchItemStatus): MessageKey {
  switch (status) {
    case 'in_progress':
      return 'teamwork.punchHandover.punchStatus.in_progress';
    case 'ready_for_verify':
      return 'teamwork.punchHandover.punchStatus.ready_for_verify';
    case 'verified':
      return 'teamwork.punchHandover.punchStatus.verified';
    case 'waived':
      return 'teamwork.punchHandover.punchStatus.waived';
    default:
      return 'teamwork.punchHandover.punchStatus.open';
  }
}

export function punchStatusTone(status: PunchItemStatus): 'danger' | 'warn' | 'info' | 'success' {
  if (status === 'open') return 'danger';
  if (status === 'in_progress') return 'warn';
  if (status === 'verified') return 'success';
  return 'info';
}

export function punchSeverityLabelKey(severity: PunchItemSeverity): MessageKey {
  switch (severity) {
    case 'critical':
      return 'teamwork.punchHandover.severity.critical';
    case 'minor':
      return 'teamwork.punchHandover.severity.minor';
    default:
      return 'teamwork.punchHandover.severity.major';
  }
}

export function punchSeverityTone(severity: PunchItemSeverity): 'danger' | 'warn' | 'info' {
  if (severity === 'critical') return 'danger';
  if (severity === 'major') return 'warn';
  return 'info';
}

export function punchPhotoKindLabelKey(kind: PunchItemPhotoKind): MessageKey {
  switch (kind) {
    case 'after':
      return 'teamwork.punchHandover.photos.kind.after';
    case 'verification':
      return 'teamwork.punchHandover.photos.kind.verification';
    default:
      return 'teamwork.punchHandover.photos.kind.before';
  }
}

export function punchPhotoKindTone(kind: PunchItemPhotoKind): 'info' | 'warn' | 'success' {
  if (kind === 'verification') return 'success';
  if (kind === 'after') return 'warn';
  return 'info';
}

export function handoverStatusLabelKey(status: HandoverStatus): MessageKey {
  switch (status) {
    case 'ready':
      return 'teamwork.punchHandover.handoverStatus.ready';
    case 'signed':
      return 'teamwork.punchHandover.handoverStatus.signed';
    case 'voided':
      return 'teamwork.punchHandover.handoverStatus.voided';
    default:
      return 'teamwork.punchHandover.handoverStatus.draft';
  }
}

export function handoverStatusTone(status: HandoverStatus): 'info' | 'warn' | 'success' | 'danger' {
  if (status === 'signed') return 'success';
  if (status === 'voided') return 'danger';
  if (status === 'ready') return 'warn';
  return 'info';
}

export function punchAdvisorVerdictLabelKey(verdict: PunchHandoverAdvisorVerdict): MessageKey {
  switch (verdict) {
    case 'ready':
      return 'teamwork.punchHandover.vy.verdict.ready';
    case 'caution':
      return 'teamwork.punchHandover.vy.verdict.caution';
    default:
      return 'teamwork.punchHandover.vy.verdict.blocked';
  }
}

export function punchAdvisorVerdictTone(
  verdict: PunchHandoverAdvisorVerdict,
): 'success' | 'warn' | 'danger' {
  if (verdict === 'ready') return 'success';
  if (verdict === 'caution') return 'warn';
  return 'danger';
}

export function punchAdvisorAiStateLabelKey(
  aiState: PunchHandoverAdvisorAiState,
): MessageKey | null {
  switch (aiState) {
    case 'off':
      return 'teamwork.punchHandover.vy.aiState.off';
    case 'paused':
      return 'teamwork.punchHandover.vy.aiState.paused';
    case 'budget':
      return 'teamwork.punchHandover.vy.aiState.budget';
    case 'forbidden':
      return 'teamwork.punchHandover.vy.aiState.forbidden';
    case 'busy':
      return 'teamwork.punchHandover.vy.aiState.busy';
    case 'refused':
      return 'teamwork.punchHandover.vy.aiState.refused';
    case 'unavailable':
      return 'teamwork.punchHandover.vy.aiState.unavailable';
    default:
      return null;
  }
}

export function punchAdvisorSeverityLabelKey(severity: PunchHandoverAdvisorSeverity): MessageKey {
  switch (severity) {
    case 'critical':
      return 'teamwork.punchHandover.vy.severity.critical';
    case 'warn':
      return 'teamwork.punchHandover.vy.severity.warn';
    default:
      return 'teamwork.punchHandover.vy.severity.info';
  }
}

export function punchAdvisorSeverityTone(
  severity: PunchHandoverAdvisorSeverity,
): 'danger' | 'warn' | 'info' {
  if (severity === 'critical') return 'danger';
  if (severity === 'warn') return 'warn';
  return 'info';
}

export function punchAdvisorPriorityLabelKey(priority: PunchHandoverAdvisorPriority): MessageKey {
  switch (priority) {
    case 'high':
      return 'teamwork.punchHandover.vy.priority.high';
    case 'medium':
      return 'teamwork.punchHandover.vy.priority.medium';
    default:
      return 'teamwork.punchHandover.vy.priority.low';
  }
}

export function punchAdvisorPriorityTone(
  priority: PunchHandoverAdvisorPriority,
): 'danger' | 'warn' | 'info' {
  if (priority === 'high') return 'danger';
  if (priority === 'medium') return 'warn';
  return 'info';
}

export function punchAdvisorProposalKindLabelKey(
  kind: PunchHandoverAdvisorProposalKind,
): MessageKey {
  return kind === 'add_punch_item_draft'
    ? 'teamwork.punchHandover.vy.kind.add_punch_item_draft'
    : 'teamwork.punchHandover.vy.kind.create_remediation_task';
}

export function punchAdvisorFlagLabelKey(code: PunchHandoverAdvisorFlagCode): MessageKey {
  switch (code) {
    case 'NO_PUNCH_OR_HANDOVERS':
      return 'teamwork.punchHandover.vy.flag.NO_PUNCH_OR_HANDOVERS';
    case 'READY_FOR_SIGN_OFF':
      return 'teamwork.punchHandover.vy.flag.READY_FOR_SIGN_OFF';
    case 'OPEN_CRITICAL_SNAGS':
      return 'teamwork.punchHandover.vy.flag.OPEN_CRITICAL_SNAGS';
    case 'MISSING_VERIFICATION_PHOTO':
      return 'teamwork.punchHandover.vy.flag.MISSING_VERIFICATION_PHOTO';
    case 'OVERDUE_PUNCH_ITEMS':
      return 'teamwork.punchHandover.vy.flag.OVERDUE_PUNCH_ITEMS';
    case 'UNASSIGNED_OPEN_SNAG':
      return 'teamwork.punchHandover.vy.flag.UNASSIGNED_OPEN_SNAG';
    case 'READY_FOR_VERIFY_BACKLOG':
      return 'teamwork.punchHandover.vy.flag.READY_FOR_VERIFY_BACKLOG';
    case 'UNSIGNED_READY_HANDOVER':
      return 'teamwork.punchHandover.vy.flag.UNSIGNED_READY_HANDOVER';
    case 'HANDOVER_READY_WITH_OPEN_CRITICAL':
      return 'teamwork.punchHandover.vy.flag.HANDOVER_READY_WITH_OPEN_CRITICAL';
    case 'HANDOVER_MISSING_CLIENT_DETAILS':
      return 'teamwork.punchHandover.vy.flag.HANDOVER_MISSING_CLIENT_DETAILS';
    case 'STALE_READY_HANDOVER':
      return 'teamwork.punchHandover.vy.flag.STALE_READY_HANDOVER';
    case 'NO_HANDOVER_DRAFT':
      return 'teamwork.punchHandover.vy.flag.NO_HANDOVER_DRAFT';
    default:
      return 'teamwork.punchHandover.error.generic';
  }
}

export function punchAdvisorFlagTone(
  code: PunchHandoverAdvisorFlagCode,
): 'danger' | 'warn' | 'success' | 'info' {
  if (code === 'READY_FOR_SIGN_OFF') return 'success';
  if (code === 'OPEN_CRITICAL_SNAGS' || code === 'HANDOVER_READY_WITH_OPEN_CRITICAL') {
    return 'danger';
  }
  if (
    code === 'MISSING_VERIFICATION_PHOTO' ||
    code === 'OVERDUE_PUNCH_ITEMS' ||
    code === 'UNASSIGNED_OPEN_SNAG' ||
    code === 'READY_FOR_VERIFY_BACKLOG' ||
    code === 'UNSIGNED_READY_HANDOVER' ||
    code === 'HANDOVER_MISSING_CLIENT_DETAILS' ||
    code === 'STALE_READY_HANDOVER'
  ) {
    return 'warn';
  }
  return 'info';
}

// ---------------------------------------------------------------------------
// Persistent Encrypted Offline Field Snag & Site Photo Queue (Keychain-Safe Chunked)
// ---------------------------------------------------------------------------

const QUEUE_META_KEY = 'ludy.teamwork.punchHandover.queue.meta.v1';
const QUEUE_STAGE_KEY = 'ludy.teamwork.punchHandover.queue.stage.v1';
const QUEUE_CHUNK_PREFIX = 'ludy.teamwork.punchHandover.queue.v1.';
const QUEUE_VERSION = 1;
const QUEUE_MAX_CHUNKS = 48;
const encoder = new TextEncoder();

export type OfflinePunchQueueStatus = 'pending' | 'syncing' | 'failed';

export interface PunchHandoverQueueScope {
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
}

export interface QueuedDraftPhotoAttachment {
  id: string;
  kind: PunchItemPhotoKind;
  caption: string;
  filename: string;
  mimeType: PunchItemPhotoAllowedMime;
  sizeBytes: number;
  uri: string | null;
  sha256: string | null;
}

export interface QueuedPunchItemDraft {
  id: string;
  /** Stable RFC 4122 v4 UUID preserved across retries and app restarts for idempotent sync. */
  idempotencyKey: string;
  projectId: string;
  projectName: string;
  code: string;
  title: string;
  description: string;
  location: string;
  severity: PunchItemSeverity;
  dueDate: string | null;
  assigneeMemberId: string | null;
  subcontractId: string | null;
  taskId: string | null;
  queuedPhotos: QueuedDraftPhotoAttachment[];
  syncStatus: OfflinePunchQueueStatus;
  attempts: number;
  serverAttempts: number;
  nextRetryAt: number | null;
  retryable: boolean;
  outcomeUnknown: boolean;
  firstSentAt: number | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface QueuedPunchPhotoUpload {
  id: string;
  projectId: string;
  punchItemId: string;
  kind: PunchItemPhotoKind;
  caption: string;
  filename: string;
  mimeType: PunchItemPhotoAllowedMime;
  sizeBytes: number;
  uri: string | null;
  sha256: string | null;
  ambiguousUpload: boolean;
  syncStatus: OfflinePunchQueueStatus;
  attempts: number;
  serverAttempts: number;
  nextRetryAt: number | null;
  retryable: boolean;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface PunchHandoverQueueState {
  drafts: QueuedPunchItemDraft[];
  photos: QueuedPunchPhotoUpload[];
}

export interface EnqueuePunchDraftInput {
  projectId: string;
  projectName: string;
  code?: string;
  title: string;
  description?: string;
  location?: string;
  severity: PunchItemSeverity;
  dueDate?: string | null;
  assigneeMemberId?: string | null;
  subcontractId?: string | null;
  taskId?: string | null;
  queuedPhotos?: readonly {
    kind: PunchItemPhotoKind;
    caption?: string;
    asset: CapturedReceiptAsset;
    sha256?: string | null;
  }[];
  idempotencyKey?: string;
  outcomeUnknown?: boolean;
}

export interface UpdateQueuedPunchDraftPatch {
  code?: string;
  title?: string;
  description?: string;
  location?: string;
  severity?: PunchItemSeverity;
  dueDate?: string | null;
  assigneeMemberId?: string | null;
  subcontractId?: string | null;
  taskId?: string | null;
}

export interface EnqueuePunchPhotoInput {
  projectId: string;
  punchItemId: string;
  kind: PunchItemPhotoKind;
  caption?: string;
  asset: CapturedReceiptAsset;
  sha256?: string | null;
  existingServerPhotoCount?: number;
}

export interface PunchQueueWriteGuard {
  expectedEpoch?: number;
  isScopeStillActive?: () => boolean;
}

export type EnqueuePunchDraftResult =
  | { ok: true; draft: QueuedPunchItemDraft; state: PunchHandoverQueueState }
  | {
      ok: false;
      reason:
        | 'invalid_scope'
        | 'invalid_input'
        | 'queue_full'
        | 'too_large'
        | 'stale_epoch'
        | 'storage_error'
        | PunchPhotoValidationReason;
    };

export type EnqueuePunchPhotoResult =
  | {
      ok: true;
      photo: QueuedPunchPhotoUpload;
      state: PunchHandoverQueueState;
      deduplicated: boolean;
    }
  | {
      ok: false;
      reason:
        | 'invalid_scope'
        | 'invalid_input'
        | 'photo_limit'
        | 'queue_full'
        | 'too_large'
        | 'stale_epoch'
        | 'storage_error'
        | PunchPhotoValidationReason;
    };

export interface TeamworkPunchHandoverQueue {
  epoch(): number;
  subscribe(listener: () => void): () => void;
  beginEdit(draftId: string): void;
  endEdit(draftId: string): void;
  isEditing(draftId: string): boolean;
  load(scope: PunchHandoverQueueScope): Promise<PunchHandoverQueueState>;
  loadProject(
    scope: PunchHandoverQueueScope,
    projectId: string,
  ): Promise<PunchHandoverQueueState>;
  countPendingByOrgSlug(scope: {
    serverUrl: string;
    orgSlug: string;
    userId: string;
  }): Promise<number>;
  enqueueDraft(
    scope: PunchHandoverQueueScope,
    input: EnqueuePunchDraftInput,
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: PunchQueueWriteGuard,
  ): Promise<EnqueuePunchDraftResult>;
  updateDraft(
    scope: PunchHandoverQueueScope,
    draftId: string,
    patch: UpdateQueuedPunchDraftPatch,
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: PunchQueueWriteGuard,
  ): Promise<{
    ok: boolean;
    reason?:
      | 'invalid_scope'
      | 'not_found'
      | 'in_flight'
      | 'outcome_unknown'
      | 'invalid_input'
      | 'too_large'
      | 'storage_error';
    draft: QueuedPunchItemDraft | null;
    state: PunchHandoverQueueState;
  }>;
  removeDraft(
    scope: PunchHandoverQueueScope,
    draftId: string,
    guard?: PunchQueueWriteGuard,
    expected?: { idempotencyKey: string; updatedAt: number },
  ): Promise<{ ok: boolean; state: PunchHandoverQueueState }>;
  enqueuePhoto(
    scope: PunchHandoverQueueScope,
    input: EnqueuePunchPhotoInput,
    deps: { crypto: RandomBytesPort; now?: () => number },
    guard?: PunchQueueWriteGuard,
  ): Promise<EnqueuePunchPhotoResult>;
  removePhoto(
    scope: PunchHandoverQueueScope,
    photoId: string,
    guard?: PunchQueueWriteGuard,
    expected?: { updatedAt: number },
  ): Promise<{ ok: boolean; state: PunchHandoverQueueState }>;
  update(
    scope: PunchHandoverQueueScope,
    updater: (current: PunchHandoverQueueState) => {
      state: PunchHandoverQueueState;
      write: boolean;
    },
    guard?: PunchQueueWriteGuard,
  ): Promise<{ saved: boolean; state: PunchHandoverQueueState }>;
  putMemoryBytes(
    scope: { serverUrl: string; orgId: string; userId: string },
    photoId: string,
    bytes: Uint8Array,
  ): void;
  getMemoryBytes(
    scope: { serverUrl: string; orgId: string; userId: string },
    photoId: string,
  ): Uint8Array | null;
  deleteMemoryBytes(
    scope: { serverUrl: string; orgId: string; userId: string },
    photoId: string,
  ): void;
  clearScope(scope: { serverUrl: string; orgId: string; userId: string }): Promise<void>;
  clear(): Promise<void>;
}

interface PunchQueueMeta {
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

interface PunchQueueStage {
  v: number;
  gen: number;
  chunks: number;
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function clipText(value: string | null | undefined, max: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

function clipNullableText(value: string | null | undefined, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (!text) return [''];
  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(text.length, start + maxBytes);
    while (end > start && encoder.encode(text.slice(start, end)).length > maxBytes) {
      const span = end - start;
      const nextSpan = span <= 1 ? 1 : Math.trunc((span * 3) / 4);
      end = start + Math.max(1, nextSpan);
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

export function computePunchSyncBackoffMs(
  attempt: number,
  retryAfterSeconds?: number | null,
): number {
  if (
    typeof retryAfterSeconds === 'number' &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
  ) {
    const serverMs = Math.ceil(retryAfterSeconds * 1000);
    return Math.min(MAX_PUNCH_SYNC_BACKOFF_MS, Math.max(1_000, serverMs));
  }
  const safeAttempt = Math.max(1, Math.min(10, Math.trunc(attempt)));
  const factor = 1 << (safeAttempt - 1);
  return Math.min(MAX_PUNCH_SYNC_BACKOFF_MS, BASE_PUNCH_SYNC_BACKOFF_MS * factor);
}

export function isPunchQueueIdempotencyExpired(
  item: Pick<QueuedPunchItemDraft, 'outcomeUnknown' | 'firstSentAt' | 'createdAt'>,
  nowMs: number = Date.now(),
): boolean {
  if (!item.outcomeUnknown) return false;
  const originMs = item.firstSentAt ?? item.createdAt;
  return nowMs - originMs >= MAX_PUNCH_IDEMPOTENCY_REPLAY_AGE_MS;
}

export function isQueuedPunchDraftAutoRetryEligible(
  item: Pick<
    QueuedPunchItemDraft,
    'syncStatus' | 'retryable' | 'outcomeUnknown' | 'firstSentAt' | 'createdAt'
  >,
  nowMs: number = Date.now(),
): boolean {
  if (item.syncStatus !== 'pending' || !item.retryable) return false;
  return !isPunchQueueIdempotencyExpired(item, nowMs);
}

export function isQueuedPunchPhotoAutoRetryEligible(
  item: Pick<QueuedPunchPhotoUpload, 'syncStatus' | 'retryable'>,
): boolean {
  return item.syncStatus === 'pending' && item.retryable;
}

function isPunchQueueMeta(raw: unknown): raw is PunchQueueMeta {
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
    m.chunks <= QUEUE_MAX_CHUNKS &&
    typeof m.updatedAt === 'number' &&
    Number.isFinite(m.updatedAt)
  );
}

function isPunchQueueStage(raw: unknown): raw is PunchQueueStage {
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
    s.chunks <= QUEUE_MAX_CHUNKS
  );
}

function parseDraftPhotoAttachment(raw: unknown): QueuedDraftPhotoAttachment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const p = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(p.id) ||
    typeof p.kind !== 'string' ||
    !ALLOWED_PHOTO_KIND_SET.has(p.kind) ||
    !isNonEmptyString(p.filename) ||
    typeof p.mimeType !== 'string' ||
    !ALLOWED_MIME_SET.has(p.mimeType) ||
    typeof p.sizeBytes !== 'number' ||
    !Number.isFinite(p.sizeBytes) ||
    p.sizeBytes <= 0 ||
    p.sizeBytes > PUNCH_PHOTO_MAX_BYTES
  ) {
    return null;
  }
  const rawUri = p.uri === null || p.uri === undefined ? null : String(p.uri);
  const uri = rawUri !== null && isSafeLocalReceiptUri(rawUri) ? rawUri.trim() : null;
  const sha256 =
    typeof p.sha256 === 'string' && SHA256_RE.test(p.sha256.toLowerCase())
      ? p.sha256.toLowerCase()
      : null;
  return {
    id: p.id.trim().slice(0, 128),
    kind: p.kind as PunchItemPhotoKind,
    caption: clipText(p.caption as string | undefined, PUNCH_PHOTO_CAPTION_MAX),
    filename: p.filename.trim().slice(0, MAX_FILENAME_LENGTH + 10),
    mimeType: p.mimeType as PunchItemPhotoAllowedMime,
    sizeBytes: Math.trunc(p.sizeBytes),
    uri,
    sha256,
  };
}

function parseQueuedPunchDraft(
  raw: unknown,
  activeInFlightIds?: ReadonlySet<string>,
): QueuedPunchItemDraft | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(r.id) ||
    !isNonEmptyString(r.idempotencyKey) ||
    !UUID_RE.test(r.idempotencyKey.trim()) ||
    !isNonEmptyString(r.projectId) ||
    !isNonEmptyString(r.title) ||
    typeof r.severity !== 'string' ||
    !ALLOWED_SEVERITY_SET.has(r.severity) ||
    (r.syncStatus !== 'pending' && r.syncStatus !== 'syncing' && r.syncStatus !== 'failed') ||
    typeof r.attempts !== 'number' ||
    !Number.isInteger(r.attempts) ||
    r.attempts < 0 ||
    typeof r.createdAt !== 'number' ||
    !Number.isFinite(r.createdAt) ||
    typeof r.updatedAt !== 'number' ||
    !Number.isFinite(r.updatedAt)
  ) {
    return null;
  }
  const id = r.id.trim();
  const dueDateRaw = clipNullableText(r.dueDate as string | null | undefined, 16);
  const dueDate = dueDateRaw && isValidPunchLocalDate(dueDateRaw) ? dueDateRaw : null;
  const isLiveInFlight = r.syncStatus === 'syncing' && Boolean(activeInFlightIds?.has(id));
  const isColdStartRecovered = r.syncStatus === 'syncing' && !isLiveInFlight;
  const resolvedOutcomeUnknown = isColdStartRecovered ? true : r.outcomeUnknown === true;
  const parsedFirstSentAt =
    typeof r.firstSentAt === 'number' && Number.isFinite(r.firstSentAt)
      ? r.firstSentAt
      : resolvedOutcomeUnknown
        ? r.createdAt
        : null;

  const rawPhotos = Array.isArray(r.queuedPhotos) ? r.queuedPhotos : [];
  const queuedPhotos: QueuedDraftPhotoAttachment[] = [];
  for (const entry of rawPhotos) {
    if (queuedPhotos.length >= MAX_OFFLINE_PHOTOS_PER_DRAFT) break;
    const parsed = parseDraftPhotoAttachment(entry);
    if (parsed) queuedPhotos.push(parsed);
  }

  return {
    id,
    idempotencyKey: r.idempotencyKey.trim(),
    projectId: r.projectId.trim(),
    projectName: clipText(r.projectName as string | undefined, 200),
    code: clipText(r.code as string | undefined, PUNCH_ITEM_CODE_MAX),
    title: clipText(r.title, PUNCH_ITEM_TITLE_MAX),
    description: clipText(r.description as string | undefined, PUNCH_ITEM_DESCRIPTION_MAX),
    location: clipText(r.location as string | undefined, PUNCH_ITEM_LOCATION_MAX),
    severity: r.severity as PunchItemSeverity,
    dueDate,
    assigneeMemberId: clipNullableText(r.assigneeMemberId as string | null | undefined, 80),
    subcontractId: clipNullableText(r.subcontractId as string | null | undefined, 80),
    taskId: clipNullableText(r.taskId as string | null | undefined, 80),
    queuedPhotos,
    syncStatus: isColdStartRecovered ? 'pending' : r.syncStatus,
    attempts: r.attempts,
    serverAttempts:
      typeof r.serverAttempts === 'number' &&
      Number.isInteger(r.serverAttempts) &&
      r.serverAttempts >= 0
        ? r.serverAttempts
        : 0,
    nextRetryAt:
      typeof r.nextRetryAt === 'number' && Number.isFinite(r.nextRetryAt)
        ? r.nextRetryAt
        : null,
    retryable: r.retryable !== false,
    outcomeUnknown: resolvedOutcomeUnknown,
    firstSentAt: parsedFirstSentAt,
    lastErrorCode: clipNullableText(r.lastErrorCode as string | null | undefined, 80),
    lastErrorMessage: clipNullableText(r.lastErrorMessage as string | null | undefined, 240),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function parseQueuedPunchPhoto(
  raw: unknown,
  activeInFlightIds?: ReadonlySet<string>,
): QueuedPunchPhotoUpload | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    !isNonEmptyString(r.id) ||
    !isNonEmptyString(r.projectId) ||
    !isNonEmptyString(r.punchItemId) ||
    typeof r.kind !== 'string' ||
    !ALLOWED_PHOTO_KIND_SET.has(r.kind) ||
    !isNonEmptyString(r.filename) ||
    typeof r.mimeType !== 'string' ||
    !ALLOWED_MIME_SET.has(r.mimeType) ||
    typeof r.sizeBytes !== 'number' ||
    !Number.isFinite(r.sizeBytes) ||
    r.sizeBytes <= 0 ||
    r.sizeBytes > PUNCH_PHOTO_MAX_BYTES ||
    (r.syncStatus !== 'pending' && r.syncStatus !== 'syncing' && r.syncStatus !== 'failed') ||
    typeof r.attempts !== 'number' ||
    !Number.isInteger(r.attempts) ||
    r.attempts < 0 ||
    typeof r.createdAt !== 'number' ||
    !Number.isFinite(r.createdAt) ||
    typeof r.updatedAt !== 'number' ||
    !Number.isFinite(r.updatedAt)
  ) {
    return null;
  }
  const id = r.id.trim();
  const isLiveInFlight = r.syncStatus === 'syncing' && Boolean(activeInFlightIds?.has(id));
  const isColdStartRecovered = r.syncStatus === 'syncing' && !isLiveInFlight;
  const rawUri = r.uri === null || r.uri === undefined ? null : String(r.uri);
  const uri = rawUri !== null && isSafeLocalReceiptUri(rawUri) ? rawUri.trim() : null;
  const sha256 =
    typeof r.sha256 === 'string' && SHA256_RE.test(r.sha256.toLowerCase())
      ? r.sha256.toLowerCase()
      : null;

  return {
    id,
    projectId: r.projectId.trim(),
    punchItemId: r.punchItemId.trim(),
    kind: r.kind as PunchItemPhotoKind,
    caption: clipText(r.caption as string | undefined, PUNCH_PHOTO_CAPTION_MAX),
    filename: r.filename.trim().slice(0, MAX_FILENAME_LENGTH + 10),
    mimeType: r.mimeType as PunchItemPhotoAllowedMime,
    sizeBytes: Math.trunc(r.sizeBytes),
    uri,
    sha256,
    ambiguousUpload: isColdStartRecovered ? true : r.ambiguousUpload === true,
    syncStatus: isColdStartRecovered ? 'pending' : r.syncStatus,
    attempts: r.attempts,
    serverAttempts:
      typeof r.serverAttempts === 'number' &&
      Number.isInteger(r.serverAttempts) &&
      r.serverAttempts >= 0
        ? r.serverAttempts
        : 0,
    nextRetryAt:
      typeof r.nextRetryAt === 'number' && Number.isFinite(r.nextRetryAt)
        ? r.nextRetryAt
        : null,
    retryable: r.retryable !== false,
    lastErrorCode: clipNullableText(r.lastErrorCode as string | null | undefined, 80),
    lastErrorMessage: clipNullableText(r.lastErrorMessage as string | null | undefined, 240),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function isScopeValid(scope: PunchHandoverQueueScope): boolean {
  return (
    isNonEmptyString(scope.serverUrl) &&
    isNonEmptyString(scope.orgId) &&
    isNonEmptyString(scope.orgSlug) &&
    isNonEmptyString(scope.userId)
  );
}

function metaMatchesScope(meta: PunchQueueMeta, scope: PunchHandoverQueueScope): boolean {
  return (
    meta.serverUrl === scope.serverUrl.trim() &&
    meta.orgId === scope.orgId.trim() &&
    meta.orgSlug === scope.orgSlug.trim() &&
    meta.userId === scope.userId.trim()
  );
}

function scopeTupleKey(scope: { serverUrl: string; orgId: string; userId: string }): string {
  return `${scope.serverUrl.trim()}|${scope.orgId.trim()}|${scope.userId.trim()}`;
}

function photoMemoryKey(
  scope: { serverUrl: string; orgId: string; userId: string },
  photoId: string,
): string {
  return `${scopeTupleKey(scope)}|${photoId.trim()}`;
}

const punchQueueInFlightRegistry = new WeakMap<TeamworkPunchHandoverQueue, Set<string>>();
const punchQueueNotifyRegistry = new WeakMap<TeamworkPunchHandoverQueue, () => void>();

export function createTeamworkPunchHandoverQueue(kv: KeyValue): TeamworkPunchHandoverQueue {
  let queueEpoch = 1;
  let opChain: Promise<unknown> = Promise.resolve();
  const inFlightIds = new Set<string>();
  const editLeasedIds = new Set<string>();
  const memoryBytes = new Map<string, Uint8Array>();
  const listeners = new Set<() => void>();

  const notifyListeners = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors so queue persistence never breaks.
      }
    }
  };

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = opChain.then(fn, fn);
    opChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const chunkKey = (gen: number, idx: number) => `${QUEUE_CHUNK_PREFIX}${gen}.${idx}`;

  async function readJsonStrict(key: string): Promise<unknown> {
    const raw = await kv.get(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return null;
    }
  }

  async function readJsonBestEffort(key: string): Promise<unknown> {
    try {
      return await readJsonStrict(key);
    } catch {
      return null;
    }
  }

  async function deleteChunks(gen: number, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await kv.remove(chunkKey(gen, i)).catch(() => undefined);
    }
  }

  async function readMetaUnlocked(): Promise<PunchQueueMeta | null> {
    const raw = await readJsonStrict(QUEUE_META_KEY);
    return isPunchQueueMeta(raw) ? raw : null;
  }

  async function cleanupStaleStageUnlocked(activeMeta: PunchQueueMeta | null): Promise<void> {
    const rawStage = await readJsonBestEffort(QUEUE_STAGE_KEY);
    if (!isPunchQueueStage(rawStage)) return;
    if (!activeMeta || rawStage.gen !== activeMeta.gen) {
      await deleteChunks(rawStage.gen, rawStage.chunks);
    }
    await kv.remove(QUEUE_STAGE_KEY).catch(() => undefined);
  }

  async function loadUnlocked(scope: PunchHandoverQueueScope): Promise<PunchHandoverQueueState> {
    if (!isScopeValid(scope)) return { drafts: [], photos: [] };
    const meta = await readMetaUnlocked();
    await cleanupStaleStageUnlocked(meta);
    if (!meta || !metaMatchesScope(meta, scope)) return { drafts: [], photos: [] };
    let joined = '';
    for (let i = 0; i < meta.chunks; i += 1) {
      const part = await kv.get(chunkKey(meta.gen, i));
      if (part === null) return { drafts: [], photos: [] };
      joined += part;
    }
    try {
      const parsed = JSON.parse(joined) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { drafts: [], photos: [] };
      }
      const obj = parsed as Record<string, unknown>;
      const rawDrafts = Array.isArray(obj.drafts) ? obj.drafts : [];
      const rawPhotos = Array.isArray(obj.photos) ? obj.photos : [];
      const drafts: QueuedPunchItemDraft[] = [];
      for (const entry of rawDrafts) {
        if (drafts.length >= MAX_OFFLINE_PUNCH_ITEMS) break;
        const item = parseQueuedPunchDraft(entry, inFlightIds);
        if (item) drafts.push(item);
      }
      const photos: QueuedPunchPhotoUpload[] = [];
      for (const entry of rawPhotos) {
        const item = parseQueuedPunchPhoto(entry, inFlightIds);
        if (item) photos.push(item);
      }
      return { drafts, photos };
    } catch {
      return { drafts: [], photos: [] };
    }
  }

  async function writeUnlocked(
    scope: PunchHandoverQueueScope,
    state: PunchHandoverQueueState,
    nowMs: number,
  ): Promise<'ok' | 'too_large' | 'storage_error'> {
    const prevMeta = await readMetaUnlocked();
    await cleanupStaleStageUnlocked(prevMeta);

    const totalCount = state.drafts.length + state.photos.length;
    if (totalCount === 0) {
      await kv.remove(QUEUE_META_KEY).catch(() => undefined);
      if (prevMeta) {
        await deleteChunks(prevMeta.gen, prevMeta.chunks);
      }
      return 'ok';
    }

    const serialized = JSON.stringify({ drafts: state.drafts, photos: state.photos });
    const chunks = splitUtf8Chunks(serialized, MAX_PUNCH_QUEUE_CHUNK_BYTES);
    if (chunks.length > QUEUE_MAX_CHUNKS) {
      return 'too_large';
    }
    const nextGen = (prevMeta?.gen ?? 0) + 1;
    const stage: PunchQueueStage = {
      v: QUEUE_VERSION,
      gen: nextGen,
      chunks: chunks.length,
    };

    try {
      await kv.set(QUEUE_STAGE_KEY, JSON.stringify(stage));
      for (let i = 0; i < chunks.length; i += 1) {
        await kv.set(chunkKey(nextGen, i), chunks[i] ?? '');
      }
      const nextMeta: PunchQueueMeta = {
        v: QUEUE_VERSION,
        gen: nextGen,
        serverUrl: scope.serverUrl.trim(),
        orgId: scope.orgId.trim(),
        orgSlug: scope.orgSlug.trim(),
        userId: scope.userId.trim(),
        chunks: chunks.length,
        count: totalCount,
        updatedAt: nowMs,
      };
      await kv.set(QUEUE_META_KEY, JSON.stringify(nextMeta));
      await kv.remove(QUEUE_STAGE_KEY).catch(() => undefined);
      if (prevMeta && prevMeta.gen !== nextGen) {
        await deleteChunks(prevMeta.gen, prevMeta.chunks);
      }
      return 'ok';
    } catch {
      await deleteChunks(nextGen, chunks.length);
      await kv.remove(QUEUE_STAGE_KEY).catch(() => undefined);
      return 'storage_error';
    }
  }

  function clearMemoryForScope(scope: { serverUrl: string; orgId: string; userId: string }): void {
    const prefix = `${scopeTupleKey(scope)}|`;
    for (const key of Array.from(memoryBytes.keys())) {
      if (key.startsWith(prefix)) memoryBytes.delete(key);
    }
  }

  async function clearUnlocked(): Promise<void> {
    inFlightIds.clear();
    editLeasedIds.clear();
    memoryBytes.clear();
    const rawMeta = await readJsonBestEffort(QUEUE_META_KEY);
    const meta = isPunchQueueMeta(rawMeta) ? rawMeta : null;
    const rawStage = await readJsonBestEffort(QUEUE_STAGE_KEY);
    await kv.remove(QUEUE_META_KEY).catch(() => undefined);
    await kv.remove(QUEUE_STAGE_KEY).catch(() => undefined);
    if (meta) {
      await deleteChunks(meta.gen, meta.chunks);
    }
    if (isPunchQueueStage(rawStage)) {
      await deleteChunks(rawStage.gen, rawStage.chunks);
    }
  }

  const guardAllows = (guard?: PunchQueueWriteGuard): boolean => {
    if (guard?.expectedEpoch !== undefined && guard.expectedEpoch !== queueEpoch) {
      return false;
    }
    if (guard?.isScopeStillActive && !guard.isScopeStillActive()) {
      return false;
    }
    return true;
  };

  const api: TeamworkPunchHandoverQueue = {
    epoch() {
      return queueEpoch;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    beginEdit(draftId) {
      const trimmed = draftId.trim();
      if (trimmed) editLeasedIds.add(trimmed);
    },

    endEdit(draftId) {
      if (editLeasedIds.delete(draftId.trim())) {
        notifyListeners();
      }
    },

    isEditing(draftId) {
      return editLeasedIds.has(draftId.trim());
    },

    load(scope) {
      return serialize(async () => {
        try {
          return await loadUnlocked(scope);
        } catch {
          return { drafts: [], photos: [] };
        }
      });
    },

    loadProject(scope, projectId) {
      return serialize(async () => {
        try {
          const all = await loadUnlocked(scope);
          return {
            drafts: all.drafts.filter((d) => d.projectId === projectId),
            photos: all.photos.filter((p) => p.projectId === projectId),
          };
        } catch {
          return { drafts: [], photos: [] };
        }
      });
    },

    countPendingByOrgSlug(scope) {
      return serialize(async () => {
        if (
          !isNonEmptyString(scope.serverUrl) ||
          !isNonEmptyString(scope.orgSlug) ||
          !isNonEmptyString(scope.userId)
        ) {
          return 0;
        }
        try {
          const meta = await readMetaUnlocked();
          await cleanupStaleStageUnlocked(meta);
          if (
            !meta ||
            meta.serverUrl !== scope.serverUrl.trim() ||
            meta.orgSlug !== scope.orgSlug.trim() ||
            meta.userId !== scope.userId.trim()
          ) {
            return 0;
          }
          if (typeof meta.count === 'number' && Number.isInteger(meta.count) && meta.count >= 0) {
            return meta.count;
          }
          return 0;
        } catch {
          return 0;
        }
      });
    },

    enqueueDraft(scope, input, deps, guard) {
      return serialize(async () => {
        if (!isScopeValid(scope)) {
          return { ok: false, reason: 'invalid_scope' };
        }
        if (!guardAllows(guard)) {
          return { ok: false, reason: 'stale_epoch' };
        }
        const validation = validatePunchItemFormInput({
          code: input.code,
          title: input.title,
          dueDate: input.dueDate ?? undefined,
        });
        if (!isNonEmptyString(input.projectId) || !validation.ok) {
          return { ok: false, reason: 'invalid_input' };
        }
        if (!ALLOWED_SEVERITY_SET.has(input.severity)) {
          return { ok: false, reason: 'invalid_input' };
        }

        let current: PunchHandoverQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { ok: false, reason: 'storage_error' };
        }
        if (current.drafts.length >= MAX_OFFLINE_PUNCH_ITEMS) {
          return { ok: false, reason: 'queue_full' };
        }

        const attachedPhotos: QueuedDraftPhotoAttachment[] = [];
        const stagedMemoryEntries: Array<{ id: string; bytes: Uint8Array }> = [];
        const rawPhotos = (input.queuedPhotos ?? []).slice(0, MAX_OFFLINE_PHOTOS_PER_DRAFT);
        const existingPhotoBudgetUsed =
          current.photos.length +
          current.drafts.reduce((sum, d) => sum + d.queuedPhotos.length, 0);
        if (existingPhotoBudgetUsed + rawPhotos.length > MAX_OFFLINE_PUNCH_PHOTOS) {
          return { ok: false, reason: 'queue_full' };
        }
        for (const p of rawPhotos) {
          if (!ALLOWED_PHOTO_KIND_SET.has(p.kind)) {
            return { ok: false, reason: 'invalid_input' };
          }
          const checked = validatePunchPhotoAsset(p.asset);
          if (!checked.ok) {
            return { ok: false, reason: checked.reason };
          }
          const photoId = createIdempotencyKey(deps.crypto);
          const cleanSha =
            typeof p.sha256 === 'string' && SHA256_RE.test(p.sha256.toLowerCase())
              ? p.sha256.toLowerCase()
              : null;
          attachedPhotos.push({
            id: photoId,
            kind: p.kind,
            caption: clipText(p.caption, PUNCH_PHOTO_CAPTION_MAX),
            filename: checked.value.filename,
            mimeType: checked.value.mimeType,
            sizeBytes: checked.value.sizeBytes,
            uri: checked.value.uri,
            sha256: cleanSha,
          });
          if (checked.value.bytes && checked.value.bytes.byteLength > 0) {
            stagedMemoryEntries.push({ id: photoId, bytes: checked.value.bytes });
          }
        }

        const nowMs = (deps.now ?? Date.now)();
        const rawKey = input.idempotencyKey?.trim();
        const idempotencyKey =
          rawKey && UUID_RE.test(rawKey) ? rawKey : createIdempotencyKey(deps.crypto);
        const draft: QueuedPunchItemDraft = {
          id: createIdempotencyKey(deps.crypto),
          idempotencyKey,
          projectId: input.projectId.trim(),
          projectName: clipText(input.projectName, 200),
          code: clipText(input.code, PUNCH_ITEM_CODE_MAX),
          title: clipText(input.title, PUNCH_ITEM_TITLE_MAX),
          description: clipText(input.description, PUNCH_ITEM_DESCRIPTION_MAX),
          location: clipText(input.location, PUNCH_ITEM_LOCATION_MAX),
          severity: input.severity,
          dueDate:
            input.dueDate && isValidPunchLocalDate(input.dueDate)
              ? input.dueDate.trim()
              : null,
          assigneeMemberId: clipNullableText(input.assigneeMemberId, 80),
          subcontractId: clipNullableText(input.subcontractId, 80),
          taskId: clipNullableText(input.taskId, 80),
          queuedPhotos: attachedPhotos,
          syncStatus: 'pending',
          attempts: 0,
          serverAttempts: 0,
          nextRetryAt: null,
          retryable: true,
          outcomeUnknown: input.outcomeUnknown === true,
          firstSentAt: input.outcomeUnknown === true ? nowMs : null,
          lastErrorCode: null,
          lastErrorMessage: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };

        const nextState: PunchHandoverQueueState = {
          drafts: [...current.drafts, draft],
          photos: current.photos,
        };
        const writeOutcome = await writeUnlocked(scope, nextState, nowMs);
        if (writeOutcome !== 'ok') {
          return { ok: false, reason: writeOutcome };
        }
        for (const entry of stagedMemoryEntries) {
          memoryBytes.set(photoMemoryKey(scope, entry.id), entry.bytes);
        }
        notifyListeners();
        return { ok: true, draft, state: nextState };
      });
    },

    updateDraft(scope, draftId, patch, deps, guard) {
      return serialize(async () => {
        if (!isScopeValid(scope) || !guardAllows(guard)) {
          return {
            ok: false,
            reason: 'invalid_scope',
            draft: null,
            state: { drafts: [], photos: [] },
          };
        }
        let current: PunchHandoverQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return {
            ok: false,
            reason: 'storage_error',
            draft: null,
            state: { drafts: [], photos: [] },
          };
        }
        const idx = current.drafts.findIndex((d) => d.id === draftId);
        if (idx === -1) {
          return { ok: false, reason: 'not_found', draft: null, state: current };
        }
        const existing = current.drafts[idx]!;
        if (existing.syncStatus === 'syncing') {
          return { ok: false, reason: 'in_flight', draft: null, state: current };
        }

        const nextCode =
          patch.code !== undefined ? clipText(patch.code, PUNCH_ITEM_CODE_MAX) : existing.code;
        const nextTitle =
          patch.title !== undefined ? clipText(patch.title, PUNCH_ITEM_TITLE_MAX) : existing.title;
        const nextDescription =
          patch.description !== undefined
            ? clipText(patch.description, PUNCH_ITEM_DESCRIPTION_MAX)
            : existing.description;
        const nextLocation =
          patch.location !== undefined
            ? clipText(patch.location, PUNCH_ITEM_LOCATION_MAX)
            : existing.location;
        const nextSeverity = patch.severity ?? existing.severity;
        const nextDueRaw = patch.dueDate !== undefined ? patch.dueDate : existing.dueDate;
        const nextDueDate = nextDueRaw ? nextDueRaw.trim() : null;

        const validation = validatePunchItemFormInput({
          code: nextCode,
          title: nextTitle,
          dueDate: nextDueDate ?? undefined,
        });
        if (!validation.ok || !ALLOWED_SEVERITY_SET.has(nextSeverity)) {
          return { ok: false, reason: 'invalid_input', draft: null, state: current };
        }

        const nextAssignee =
          patch.assigneeMemberId !== undefined
            ? clipNullableText(patch.assigneeMemberId, 80)
            : existing.assigneeMemberId;
        const nextSubcontract =
          patch.subcontractId !== undefined
            ? clipNullableText(patch.subcontractId, 80)
            : existing.subcontractId;
        const nextTask =
          patch.taskId !== undefined ? clipNullableText(patch.taskId, 80) : existing.taskId;

        const payloadChanged =
          nextCode !== existing.code ||
          nextTitle !== existing.title ||
          nextDescription !== existing.description ||
          nextLocation !== existing.location ||
          nextSeverity !== existing.severity ||
          nextDueDate !== existing.dueDate ||
          nextAssignee !== existing.assigneeMemberId ||
          nextSubcontract !== existing.subcontractId ||
          nextTask !== existing.taskId;

        if (payloadChanged && existing.outcomeUnknown) {
          return { ok: false, reason: 'outcome_unknown', draft: null, state: current };
        }

        const nowMs = (deps.now ?? Date.now)();
        const keyRotated = payloadChanged && existing.attempts > 0 && !existing.outcomeUnknown;
        const nextIdempotencyKey = keyRotated
          ? createIdempotencyKey(deps.crypto)
          : existing.idempotencyKey;

        const updatedDraft: QueuedPunchItemDraft = {
          ...existing,
          idempotencyKey: nextIdempotencyKey,
          code: nextCode,
          title: nextTitle,
          description: nextDescription,
          location: nextLocation,
          severity: nextSeverity,
          dueDate: nextDueDate,
          assigneeMemberId: nextAssignee,
          subcontractId: nextSubcontract,
          taskId: nextTask,
          syncStatus: 'pending',
          attempts: payloadChanged ? 0 : existing.attempts,
          serverAttempts: payloadChanged ? 0 : existing.serverAttempts,
          nextRetryAt: null,
          retryable: true,
          outcomeUnknown: payloadChanged ? false : existing.outcomeUnknown,
          firstSentAt: keyRotated ? null : existing.firstSentAt,
          lastErrorCode: null,
          lastErrorMessage: null,
          updatedAt: nowMs,
        };

        const nextDrafts = [...current.drafts];
        nextDrafts[idx] = updatedDraft;
        const nextState: PunchHandoverQueueState = {
          drafts: nextDrafts,
          photos: current.photos,
        };
        const writeOutcome = await writeUnlocked(scope, nextState, nowMs);
        if (writeOutcome !== 'ok') {
          return {
            ok: false,
            reason: writeOutcome === 'too_large' ? 'too_large' : 'storage_error',
            draft: null,
            state: current,
          };
        }
        notifyListeners();
        return { ok: true, draft: updatedDraft, state: nextState };
      });
    },

    removeDraft(scope, draftId, guard, expected) {
      return serialize(async () => {
        if (!isScopeValid(scope) || !guardAllows(guard)) {
          return { ok: false, state: { drafts: [], photos: [] } };
        }
        let current: PunchHandoverQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { ok: false, state: { drafts: [], photos: [] } };
        }
        const target = current.drafts.find((d) => d.id === draftId);
        if (!target) return { ok: true, state: current };
        if (expected) {
          if (
            target.idempotencyKey !== expected.idempotencyKey ||
            target.updatedAt !== expected.updatedAt
          ) {
            return { ok: false, state: current };
          }
        } else if (target.syncStatus === 'syncing') {
          return { ok: false, state: current };
        }
        const nextState: PunchHandoverQueueState = {
          drafts: current.drafts.filter((d) => d.id !== draftId),
          photos: current.photos,
        };
        const writeOutcome = await writeUnlocked(scope, nextState, Date.now());
        if (writeOutcome !== 'ok') return { ok: false, state: current };
        // Clean up in-memory bytes for any attached draft photos when discarded manually
        if (!expected) {
          for (const p of target.queuedPhotos) {
            memoryBytes.delete(photoMemoryKey(scope, p.id));
          }
        }
        inFlightIds.delete(draftId);
        editLeasedIds.delete(draftId);
        notifyListeners();
        return { ok: true, state: nextState };
      });
    },

    enqueuePhoto(scope, input, deps, guard) {
      return serialize(async () => {
        if (!isScopeValid(scope)) {
          return { ok: false, reason: 'invalid_scope' };
        }
        if (!guardAllows(guard)) {
          return { ok: false, reason: 'stale_epoch' };
        }
        if (
          !isValidUuid(input.projectId) ||
          !isValidUuid(input.punchItemId) ||
          !ALLOWED_PHOTO_KIND_SET.has(input.kind)
        ) {
          return { ok: false, reason: 'invalid_input' };
        }
        const checked = validatePunchPhotoAsset(input.asset);
        if (!checked.ok) {
          return { ok: false, reason: checked.reason };
        }

        let current: PunchHandoverQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { ok: false, reason: 'storage_error' };
        }

        const cleanProjectId = input.projectId.trim().toLowerCase();
        const cleanPunchItemId = input.punchItemId.trim().toLowerCase();
        const cleanSha =
          typeof input.sha256 === 'string' && SHA256_RE.test(input.sha256.toLowerCase())
            ? input.sha256.toLowerCase()
            : null;

        if (cleanSha) {
          const existing = current.photos.find(
            (p) =>
              p.projectId.toLowerCase() === cleanProjectId &&
              p.punchItemId.toLowerCase() === cleanPunchItemId &&
              p.sha256 === cleanSha &&
              p.sizeBytes === checked.value.sizeBytes &&
              !(p.syncStatus === 'failed' && !p.retryable),
          );
          if (existing) {
            return { ok: true, photo: existing, state: current, deduplicated: true };
          }
        }

        const activeQueuedForItem = current.photos.filter(
          (p) =>
            p.projectId.toLowerCase() === cleanProjectId &&
            p.punchItemId.toLowerCase() === cleanPunchItemId &&
            !(p.syncStatus === 'failed' && !p.retryable),
        ).length;
        const serverCount = Math.max(0, Math.trunc(input.existingServerPhotoCount ?? 0));
        if (serverCount + activeQueuedForItem >= PUNCH_PHOTOS_MAX_PER_ITEM) {
          return { ok: false, reason: 'photo_limit' };
        }
        const existingPhotoBudgetUsed =
          current.photos.length +
          current.drafts.reduce((sum, d) => sum + d.queuedPhotos.length, 0);
        if (existingPhotoBudgetUsed >= MAX_OFFLINE_PUNCH_PHOTOS) {
          return { ok: false, reason: 'queue_full' };
        }

        const nowMs = (deps.now ?? Date.now)();
        const photo: QueuedPunchPhotoUpload = {
          id: createIdempotencyKey(deps.crypto),
          projectId: cleanProjectId,
          punchItemId: cleanPunchItemId,
          kind: input.kind,
          caption: clipText(input.caption, PUNCH_PHOTO_CAPTION_MAX),
          filename: checked.value.filename,
          mimeType: checked.value.mimeType,
          sizeBytes: checked.value.sizeBytes,
          uri: checked.value.uri,
          sha256: cleanSha,
          ambiguousUpload: false,
          syncStatus: 'pending',
          attempts: 0,
          serverAttempts: 0,
          nextRetryAt: null,
          retryable: true,
          lastErrorCode: null,
          lastErrorMessage: null,
          createdAt: nowMs,
          updatedAt: nowMs,
        };

        const nextState: PunchHandoverQueueState = {
          drafts: current.drafts,
          photos: [...current.photos, photo],
        };
        const writeOutcome = await writeUnlocked(scope, nextState, nowMs);
        if (writeOutcome !== 'ok') {
          return { ok: false, reason: writeOutcome };
        }
        if (checked.value.bytes && checked.value.bytes.byteLength > 0) {
          memoryBytes.set(photoMemoryKey(scope, photo.id), checked.value.bytes);
        }
        notifyListeners();
        return { ok: true, photo, state: nextState, deduplicated: false };
      });
    },

    removePhoto(scope, photoId, guard, expected) {
      return serialize(async () => {
        if (!isScopeValid(scope) || !guardAllows(guard)) {
          return { ok: false, state: { drafts: [], photos: [] } };
        }
        let current: PunchHandoverQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { ok: false, state: { drafts: [], photos: [] } };
        }
        const target = current.photos.find((p) => p.id === photoId);
        if (!target) return { ok: true, state: current };
        if (expected) {
          if (target.updatedAt !== expected.updatedAt) {
            return { ok: false, state: current };
          }
        } else if (target.syncStatus === 'syncing') {
          return { ok: false, state: current };
        }
        const nextState: PunchHandoverQueueState = {
          drafts: current.drafts,
          photos: current.photos.filter((p) => p.id !== photoId),
        };
        const writeOutcome = await writeUnlocked(scope, nextState, Date.now());
        if (writeOutcome !== 'ok') return { ok: false, state: current };
        memoryBytes.delete(photoMemoryKey(scope, photoId));
        inFlightIds.delete(photoId);
        notifyListeners();
        return { ok: true, state: nextState };
      });
    },

    update(scope, updater, guard) {
      return serialize(async () => {
        if (!isScopeValid(scope) || !guardAllows(guard)) {
          return { saved: false, state: { drafts: [], photos: [] } };
        }
        let current: PunchHandoverQueueState;
        try {
          current = await loadUnlocked(scope);
        } catch {
          return { saved: false, state: { drafts: [], photos: [] } };
        }
        const result = updater(current);
        if (!result.write) {
          return { saved: false, state: result.state };
        }
        const writeOutcome = await writeUnlocked(scope, result.state, Date.now());
        if (writeOutcome === 'ok') {
          const nextInFlight = new Set<string>();
          for (const d of result.state.drafts) {
            if (d.syncStatus === 'syncing') nextInFlight.add(d.id);
          }
          for (const p of result.state.photos) {
            if (p.syncStatus === 'syncing') nextInFlight.add(p.id);
          }
          inFlightIds.clear();
          for (const id of nextInFlight) inFlightIds.add(id);
          notifyListeners();
        }
        return {
          saved: writeOutcome === 'ok',
          state: writeOutcome === 'ok' ? result.state : current,
        };
      });
    },

    putMemoryBytes(scope, photoId, bytes) {
      if (!isNonEmptyString(photoId) || bytes.byteLength === 0) return;
      memoryBytes.set(photoMemoryKey(scope, photoId), bytes);
    },

    getMemoryBytes(scope, photoId) {
      if (!isNonEmptyString(photoId)) return null;
      return memoryBytes.get(photoMemoryKey(scope, photoId)) ?? null;
    },

    deleteMemoryBytes(scope, photoId) {
      if (!isNonEmptyString(photoId)) return;
      memoryBytes.delete(photoMemoryKey(scope, photoId));
    },

    clearScope(scope) {
      return serialize(async () => {
        clearMemoryForScope(scope);
        const rawMeta = await readJsonBestEffort(QUEUE_META_KEY);
        const meta = isPunchQueueMeta(rawMeta) ? rawMeta : null;
        if (
          meta &&
          meta.serverUrl === scope.serverUrl.trim() &&
          meta.orgId === scope.orgId.trim() &&
          meta.userId === scope.userId.trim()
        ) {
          queueEpoch += 1;
          await clearUnlocked();
          notifyListeners();
        }
      });
    },

    clear() {
      queueEpoch += 1;
      return serialize(async () => {
        await clearUnlocked();
        notifyListeners();
      });
    },
  };
  punchQueueInFlightRegistry.set(api, inFlightIds);
  punchQueueNotifyRegistry.set(api, notifyListeners);
  return api;
}

// ---------------------------------------------------------------------------
// Authenticated Site Verification Photo Upload & Preview Download
// ---------------------------------------------------------------------------

const CANONICAL_MIME_EXT: Record<PunchItemPhotoAllowedMime, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

export function buildPunchPhotoUploadHeaderFilename(
  rawFilename: string,
  contentType: PunchItemPhotoAllowedMime,
  itemId: string,
): string {
  const canonicalExt = CANONICAL_MIME_EXT[contentType] ?? 'jpg';
  const ascii = sanitizeHeaderFilename(rawFilename);
  const dot = ascii.lastIndexOf('.');
  const strippedBase = (dot > 0 ? ascii.slice(0, dot) : ascii).replace(/\.+$/g, '').trim();
  const token = itemId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8).toLowerCase() || 'item';
  const suffix = `-${token}`;
  const maxBaseLen = 100 - suffix.length - canonicalExt.length - 1;
  let base = (strippedBase || 'anh-nghiem-thu').slice(0, Math.max(1, maxBaseLen)).replace(/\.+$/g, '');
  if (!base) base = 'anh-nghiem-thu';
  if (!base.toLowerCase().endsWith(suffix)) {
    base = `${base}${suffix}`;
  }
  return `${base}.${canonicalExt}`;
}

export interface PunchPhotoPreviewData {
  photoId: string;
  mimeType: PunchItemPhotoAllowedMime;
  dataUri: string;
  sizeBytes: number;
}

export interface PunchPhotoPreviewCacheEntry {
  status: 'loading' | 'loaded' | 'error';
  dataUri?: string | undefined;
  mimeType?: PunchItemPhotoAllowedMime | undefined;
  errorCode?: string | null | undefined;
  touchedAt: number;
}

export function evictPunchPhotoPreviewsOverBudget(
  cache: Readonly<Record<string, PunchPhotoPreviewCacheEntry>>,
  keepIds: ReadonlySet<string>,
  maxEntries: number = MAX_PUNCH_PHOTO_PREVIEW_CACHE,
): Record<string, PunchPhotoPreviewCacheEntry> {
  const entries = Object.entries(cache);
  if (entries.length <= maxEntries) return { ...cache };
  const sorted = [...entries].sort((a, b) => a[1].touchedAt - b[1].touchedAt);
  const next: Record<string, PunchPhotoPreviewCacheEntry> = { ...cache };
  let size = entries.length;
  for (const [id] of sorted) {
    if (size <= maxEntries) break;
    if (keepIds.has(id)) continue;
    delete next[id];
    size -= 1;
  }
  return next;
}

async function parseHttpProblem(
  response: Response,
): Promise<{ code: string | null; message: string | null }> {
  try {
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { code: null, message: null };
    }
    const obj = raw as Record<string, unknown>;
    const code = typeof obj.code === 'string' && obj.code.trim() ? obj.code.trim() : null;
    const message =
      typeof obj.detail === 'string' && obj.detail.trim()
        ? obj.detail.trim()
        : typeof obj.message === 'string' && obj.message.trim()
          ? obj.message.trim()
          : typeof obj.title === 'string' && obj.title.trim()
            ? obj.title.trim()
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

function parseUploadedPunchPhotoResponse(raw: unknown): PunchItemPhotoItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  const p = root.photo;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const obj = p as Record<string, unknown>;
  if (
    typeof obj.id !== 'string' ||
    typeof obj.projectId !== 'string' ||
    typeof obj.punchItemId !== 'string' ||
    typeof obj.kind !== 'string' ||
    !ALLOWED_PHOTO_KIND_SET.has(obj.kind) ||
    typeof obj.storageKey !== 'string' ||
    typeof obj.createdBy !== 'string' ||
    typeof obj.createdAt !== 'string'
  ) {
    return null;
  }
  const contentType =
    typeof obj.contentType === 'string' && ALLOWED_MIME_SET.has(obj.contentType)
      ? (obj.contentType as PunchItemPhotoAllowedMime)
      : null;
  return {
    id: obj.id,
    projectId: obj.projectId,
    punchItemId: obj.punchItemId,
    kind: obj.kind as PunchItemPhotoKind,
    storageKey: obj.storageKey,
    caption: typeof obj.caption === 'string' ? obj.caption : '',
    filename: typeof obj.filename === 'string' ? obj.filename : '',
    contentType,
    sizeBytes: typeof obj.sizeBytes === 'number' ? obj.sizeBytes : null,
    sha256: typeof obj.sha256 === 'string' ? obj.sha256 : null,
    createdBy: obj.createdBy,
    createdByName: typeof obj.createdByName === 'string' ? obj.createdByName : null,
    createdAt: obj.createdAt,
  };
}

/**
 * Fetches a punch verification photo strictly with Bearer + org headers (zero URL tokens) from
 * `GET /api/projects/punch-items/photos/:id`, validates JPEG/PNG/WebP MIME & magic bytes,
 * and returns an in-memory base64 data URI for safe thumbnail/full-screen rendering.
 */
export async function fetchProjectPunchPhotoPreviewOnServer(
  input: {
    serverUrl: string;
    orgSlug: string;
    photoId: string;
    signal?: AbortSignal;
  },
  deps: {
    fetchFn?: typeof fetch;
    getAccessToken: () => Promise<string | null>;
    onKernelError?: (error: unknown) => void;
  },
): Promise<PunchHandoverActionOutcome<PunchPhotoPreviewData>> {
  const origin = normalizeServerUrl(input.serverUrl);
  if (!origin || !isValidOrgSlug(input.orgSlug) || !isValidUuid(input.photoId)) {
    return { ok: false, kind: 'validation', code: 'INVALID_TARGET', message: null };
  }

  let accessToken: string | null;
  try {
    accessToken = await deps.getAccessToken();
  } catch {
    return { ok: false, kind: 'offline', code: 'NO_TOKEN', message: null };
  }
  if (!accessToken) {
    return { ok: false, kind: 'offline', code: 'NO_TOKEN', message: null };
  }

  const url = `${origin}/api/projects/punch-items/photos/${encodeURIComponent(input.photoId)}`;
  const headers = requestHeaders(accessToken, input.orgSlug);
  const fetchFn = deps.fetchFn ?? fetch;

  try {
    const response = await fetchFn(url, {
      method: 'GET',
      headers,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (!response.ok) {
      const problem = await parseHttpProblem(response);
      const synthetic = Object.assign(new Error(problem.message ?? `HTTP_${response.status}`), {
        status: response.status,
        code: problem.code ?? `HTTP_${response.status}`,
      });
      return { ok: false, ...classifyPunchHandoverError(synthetic, deps.onKernelError) };
    }

    const declaredMime = normalizeReceiptMimeType(response.headers.get('content-type'));
    if (!declaredMime || !isAllowedPunchPhotoMime(declaredMime)) {
      return { ok: false, kind: 'validation', code: 'UNSUPPORTED_FILE_TYPE', message: null };
    }

    const rawLength = response.headers.get('content-length');
    if (rawLength) {
      const parsedLen = Number(rawLength.trim());
      if (Number.isFinite(parsedLen) && parsedLen > PUNCH_PHOTO_MAX_BYTES) {
        return { ok: false, kind: 'validation', code: 'INVALID_PREVIEW_SIZE', message: null };
      }
    }

    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength === 0 || bytes.byteLength > PUNCH_PHOTO_MAX_BYTES) {
      return { ok: false, kind: 'validation', code: 'INVALID_PREVIEW_SIZE', message: null };
    }

    const sniffed = sniffReceiptBytes(bytes);
    if (!sniffed || !isAllowedPunchPhotoMime(sniffed) || sniffed !== declaredMime) {
      return { ok: false, kind: 'validation', code: 'UNSUPPORTED_FILE_TYPE', message: null };
    }

    const base64 = encodeBytesToBase64Chunked(bytes);
    return {
      ok: true,
      value: {
        photoId: input.photoId,
        mimeType: sniffed,
        dataUri: `data:${sniffed};base64,${base64}`,
        sizeBytes: bytes.byteLength,
      },
    };
  } catch (error) {
    return { ok: false, ...classifyPunchHandoverError(error, deps.onKernelError) };
  }
}

export type SinglePunchPhotoUploadOutcome =
  | {
      ok: true;
      photo: PunchItemPhotoItem;
      reconciledDuplicate: boolean;
      sha256: string;
    }
  | {
      ok: false;
      kind: 'auth' | 'mfa' | 'transient' | 'permanent';
      code: string | null;
      message: string | null;
      retryAfterSeconds: number | null;
      ambiguous: boolean;
    };

export interface PunchPhotoUploadDeps {
  fetchFn?: typeof fetch;
  getAccessToken: () => Promise<string | null>;
  blobPort: ReceiptBlobPort;
  crypto: CryptoPort;
  client?: Pick<PunchHandoverClient['projects']['punchItems'], 'get'> | undefined;
  onKernelError?: (error: unknown) => void;
}

async function resolveQueuedPhotoBytes(
  item: QueuedPunchPhotoUpload,
  memoryBytes: Uint8Array | null,
  blobPort: ReceiptBlobPort,
): Promise<
  | { ok: true; bytes: Uint8Array; mimeType: PunchItemPhotoAllowedMime }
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
  if (bytes.byteLength > PUNCH_PHOTO_MAX_BYTES) return { ok: false, code: 'TOO_LARGE' };
  const sniffed = sniffReceiptBytes(bytes);
  if (!sniffed || !ALLOWED_MIME_SET.has(sniffed)) {
    return { ok: false, code: 'UNSUPPORTED_FILE_TYPE' };
  }
  return { ok: true, bytes, mimeType: sniffed as PunchItemPhotoAllowedMime };
}

function findMatchingPunchPhoto(
  photos: readonly PunchItemPhotoItem[],
  sha256: string,
  sizeBytes: number,
  ctx: {
    createdBy: string;
    filename: string;
    kind: PunchItemPhotoKind;
    contentType: PunchItemPhotoAllowedMime;
    caption: string;
    minCreatedAtMs: number;
  },
): PunchItemPhotoItem | null {
  const normSha = sha256.trim().toLowerCase();
  const expectedName = ctx.filename.trim();
  const expectedCaption = ctx.caption.trim();
  const expectedUser = ctx.createdBy.trim().toLowerCase();

  for (const photo of photos) {
    if (photo.createdBy.trim().toLowerCase() !== expectedUser) continue;
    if (photo.filename.trim() !== expectedName) continue;
    if (photo.kind !== ctx.kind) continue;
    if (photo.contentType !== ctx.contentType) continue;
    if (photo.caption.trim() !== expectedCaption) continue;
    if (
      normSha &&
      photo.sha256 &&
      photo.sha256.toLowerCase() === normSha &&
      photo.sizeBytes === sizeBytes
    ) {
      return photo;
    }
    if (photo.sizeBytes !== null && photo.sizeBytes > sizeBytes + 256) continue;
    const createdMs = Date.parse(photo.createdAt);
    if (Number.isFinite(createdMs) && createdMs < ctx.minCreatedAtMs - 60_000) continue;
    return photo;
  }
  return null;
}

/**
 * Uploads one queued punch verification photo to
 * `POST /api/projects/:projectId/punch-items/:punchItemId/photos` using raw binary bytes +
 * `x-file-name`, `x-punch-photo-kind`, `x-punch-photo-caption`, and Bearer + org headers.
 * Reconciles `ambiguousUpload` retries against `projects.punchItems.get` to avoid duplicates.
 */
export async function uploadSinglePunchPhoto(
  deps: PunchPhotoUploadDeps,
  input: {
    scope: PunchHandoverQueueScope;
    item: QueuedPunchPhotoUpload;
    memoryBytes: Uint8Array | null;
  },
): Promise<SinglePunchPhotoUploadOutcome> {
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

  const loaded = await resolveQueuedPhotoBytes(input.item, input.memoryBytes, deps.blobPort);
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
  const expectedSha = input.item.sha256?.trim().toLowerCase() ?? '';
  if (expectedSha && sha256.toLowerCase() !== expectedSha) {
    return {
      ok: false,
      kind: 'permanent',
      code: 'LOCAL_FILE_INTEGRITY_MISMATCH',
      message: null,
      retryAfterSeconds: null,
      ambiguous: false,
    };
  }

  const uploadHeaderFilename = buildPunchPhotoUploadHeaderFilename(
    input.item.filename,
    loaded.mimeType,
    input.item.id,
  );

  if (input.item.ambiguousUpload && deps.client) {
    try {
      const detail = await deps.client.get({
        projectId: input.item.projectId,
        punchItemId: input.item.punchItemId,
      });
      const existing = findMatchingPunchPhoto(detail.photos, sha256, loaded.bytes.byteLength, {
        createdBy: input.scope.userId,
        filename: uploadHeaderFilename,
        kind: input.item.kind,
        contentType: loaded.mimeType,
        caption: input.item.caption,
        minCreatedAtMs: input.item.createdAt,
      });
      if (existing) {
        return { ok: true, photo: existing, reconciledDuplicate: true, sha256 };
      }
      if (detail.photos.length >= PUNCH_PHOTOS_MAX_PER_ITEM) {
        return {
          ok: false,
          kind: 'permanent',
          code: 'PROJECT_PUNCH_ITEM_PHOTO_LIMIT',
          message: null,
          retryAfterSeconds: null,
          ambiguous: false,
        };
      }
    } catch (error) {
      const classified = classifyPunchHandoverError(error, deps.onKernelError);
      if (classified.kind === 'auth') {
        return {
          ok: false,
          kind: 'auth',
          code: classified.code,
          message: classified.message,
          retryAfterSeconds: null,
          ambiguous: true,
        };
      }
      if (classified.kind === 'mfa') {
        return {
          ok: false,
          kind: 'mfa',
          code: classified.code,
          message: classified.message,
          retryAfterSeconds: null,
          ambiguous: true,
        };
      }
      const isPerm =
        classified.kind === 'forbidden' ||
        classified.kind === 'not-found' ||
        classified.kind === 'locked' ||
        classified.kind === 'module-disabled';
      return {
        ok: false,
        kind: isPerm ? 'permanent' : 'transient',
        code: classified.code ?? 'RECONCILE_FAILED',
        message: classified.message,
        retryAfterSeconds: null,
        ambiguous: !isPerm,
      };
    }
  }

  const uploadUrl = `${origin}/api/projects/${encodeURIComponent(input.item.projectId)}/punch-items/${encodeURIComponent(input.item.punchItemId)}/photos`;
  const headers: Record<string, string> = {
    ...requestHeaders(token, input.scope.orgSlug),
    'content-type': loaded.mimeType,
    'x-file-name': uploadHeaderFilename,
    'x-punch-photo-kind': input.item.kind,
  };
  const trimmedCaption = input.item.caption.trim();
  if (trimmedCaption) {
    headers['x-punch-photo-caption'] = encodeURIComponent(trimmedCaption);
  }

  const bodyCopy = new Uint8Array(loaded.bytes.byteLength);
  bodyCopy.set(loaded.bytes);

  const fetchFn = deps.fetchFn ?? fetch;
  try {
    const response = await fetchFn(uploadUrl, {
      method: 'POST',
      headers,
      body: bodyCopy,
      credentials: 'omit',
      redirect: 'error',
    });
    if (!response.ok) {
      const body = await parseHttpProblem(response);
      const retryAfter = parseRetryAfterSeconds(response);
      const synthetic = Object.assign(new Error(body.message ?? `HTTP_${response.status}`), {
        status: response.status,
        code: body.code ?? `HTTP_${response.status}`,
      });
      if (isMfaRequired(synthetic) || isStepUpRequired(synthetic)) {
        deps.onKernelError?.(synthetic);
        return {
          ok: false,
          kind: 'mfa',
          code: body.code ?? 'MFA_REQUIRED',
          message: body.message,
          retryAfterSeconds: null,
          ambiguous: false,
        };
      }
      if (isUnauthenticated(synthetic) || isOrgAccessRevoked(synthetic) || response.status === 401) {
        deps.onKernelError?.(synthetic);
        return {
          ok: false,
          kind: 'auth',
          code: body.code ?? 'UNAUTHORIZED',
          message: body.message,
          retryAfterSeconds: null,
          ambiguous: false,
        };
      }
      if (response.status === 408 || response.status === 429 || response.status >= 500) {
        return {
          ok: false,
          kind: 'transient',
          code: body.code ?? `HTTP_${response.status}`,
          message: body.message,
          retryAfterSeconds: retryAfter,
          ambiguous: response.status >= 500 || response.status === 408,
        };
      }
      return {
        ok: false,
        kind: 'permanent',
        code: body.code ?? `HTTP_${response.status}`,
        message: body.message,
        retryAfterSeconds: null,
        ambiguous: false,
      };
    }

    const json: unknown = await response.json();
    const parsedPhoto = parseUploadedPunchPhotoResponse(json);
    if (!parsedPhoto) {
      return {
        ok: false,
        kind: 'transient',
        code: 'INVALID_UPLOAD_RESPONSE',
        message: null,
        retryAfterSeconds: null,
        ambiguous: true,
      };
    }
    return {
      ok: true,
      photo: parsedPhoto,
      reconciledDuplicate: false,
      sha256,
    };
  } catch (error) {
    const classified = classifyPunchHandoverError(error, deps.onKernelError);
    return {
      ok: false,
      kind: 'transient',
      code: classified.kind === 'offline' ? 'NETWORK_ERROR' : (classified.code ?? 'NETWORK_ERROR'),
      message: classified.message,
      retryAfterSeconds: null,
      ambiguous: true,
    };
  }
}

// ---------------------------------------------------------------------------
// Single-Flight Idempotent FIFO Queue Flush (Snag Drafts -> Promoted Photos -> Queued Photos)
// ---------------------------------------------------------------------------

export interface FlushPunchHandoverQueueParams {
  queue: TeamworkPunchHandoverQueue;
  scope: PunchHandoverQueueScope;
  projectId?: string | undefined;
  client: PunchHandoverClient;
  getAccessToken?: () => Promise<string | null>;
  blobPort?: ReceiptBlobPort;
  crypto?: CryptoPort;
  fetchFn?: typeof fetch;
  now?: () => number;
  forceRetry?: boolean;
  isScopeStillActive?: () => boolean;
  onKernelError?: (error: unknown) => void;
}

export interface FlushPunchHandoverQueueResult {
  syncedDraftCount: number;
  syncedPhotoCount: number;
  syncedCount: number;
  syncedItems: PunchItemView[];
  uploadedPhotos: PunchItemPhotoItem[];
  lastSummary: PunchListSummary | null;
  remainingCount: number;
  stoppedReason:
    | 'done'
    | 'empty'
    | 'busy'
    | 'offline'
    | 'auth'
    | 'mfa'
    | 'stale'
    | 'module_off'
    | 'storage_error';
  state: PunchHandoverQueueState;
}

const activePunchQueueFlushes = new WeakMap<TeamworkPunchHandoverQueue, Set<string>>();

export async function flushPunchHandoverQueue(
  params: FlushPunchHandoverQueueParams,
): Promise<FlushPunchHandoverQueueResult> {
  const {
    queue,
    scope,
    projectId,
    client,
    getAccessToken,
    blobPort,
    crypto,
    fetchFn,
    now = Date.now,
    forceRetry = false,
    isScopeStillActive,
    onKernelError,
  } = params;

  const scopeLockKey = `${scope.serverUrl}|${scope.orgId}|${scope.userId}`;
  let activeSet = activePunchQueueFlushes.get(queue);
  if (!activeSet) {
    activeSet = new Set();
    activePunchQueueFlushes.set(queue, activeSet);
  }
  if (activeSet.has(scopeLockKey)) {
    const current = await queue.load(scope);
    const remaining = projectId
      ? current.drafts.filter((d) => d.projectId === projectId).length +
        current.photos.filter((p) => p.projectId === projectId).length
      : current.drafts.length + current.photos.length;
    return {
      syncedDraftCount: 0,
      syncedPhotoCount: 0,
      syncedCount: 0,
      syncedItems: [],
      uploadedPhotos: [],
      lastSummary: null,
      remainingCount: remaining,
      stoppedReason: 'busy',
      state: current,
    };
  }

  activeSet.add(scopeLockKey);
  const startEpoch = queue.epoch();
  const guard: PunchQueueWriteGuard = {
    expectedEpoch: startEpoch,
    ...(isScopeStillActive ? { isScopeStillActive } : {}),
  };

  const syncedItems: PunchItemView[] = [];
  const uploadedPhotos: PunchItemPhotoItem[] = [];
  let lastSummary: PunchListSummary | null = null;
  let stoppedReason: FlushPunchHandoverQueueResult['stoppedReason'] = 'done';

  try {
    let state = await queue.load(scope);
    const matchingDrafts = projectId
      ? state.drafts.filter((d) => d.projectId === projectId)
      : state.drafts;
    const matchingPhotosInitial = projectId
      ? state.photos.filter((p) => p.projectId === projectId)
      : state.photos;

    if (matchingDrafts.length === 0 && matchingPhotosInitial.length === 0) {
      return {
        syncedDraftCount: 0,
        syncedPhotoCount: 0,
        syncedCount: 0,
        syncedItems: [],
        uploadedPhotos: [],
        lastSummary: null,
        remainingCount: 0,
        stoppedReason: 'empty',
        state,
      };
    }

    const currentNow = now();
    const candidateDraftIds = matchingDrafts
      .filter((draft) => {
        if (queue.isEditing(draft.id)) return false;
        if (
          draft.syncStatus === 'pending' &&
          draft.retryable &&
          isPunchQueueIdempotencyExpired(draft, currentNow)
        ) {
          return true;
        }
        if (!forceRetry && !isQueuedPunchDraftAutoRetryEligible(draft, currentNow)) return false;
        if (!forceRetry && draft.nextRetryAt !== null && draft.nextRetryAt > currentNow) {
          return false;
        }
        return true;
      })
      .map((d) => d.id);

    // Phase 1: Flush queued offline snag drafts (promoting any attached photos on success)
    for (const draftId of candidateDraftIds) {
      if (queue.epoch() !== startEpoch || (isScopeStillActive && !isScopeStillActive())) {
        stoppedReason = 'stale';
        break;
      }
      if (queue.isEditing(draftId)) continue;

      const claimBox: { draft: QueuedPunchItemDraft | null; syncingUpdatedAt: number } = {
        draft: null,
        syncingUpdatedAt: 0,
      };
      const claimRes = await queue.update(
        scope,
        (curr) => {
          const target = curr.drafts.find((d) => d.id === draftId);
          if (!target || target.syncStatus === 'syncing' || queue.isEditing(draftId)) {
            return { state: curr, write: false };
          }
          if (projectId && target.projectId !== projectId) {
            return { state: curr, write: false };
          }
          const claimNow = now();
          if (isPunchQueueIdempotencyExpired(target, claimNow)) {
            if (
              target.syncStatus === 'failed' &&
              !target.retryable &&
              target.lastErrorCode === 'IDEMPOTENCY_EXPIRED'
            ) {
              return { state: curr, write: false };
            }
            const expired: QueuedPunchItemDraft = {
              ...target,
              syncStatus: 'failed',
              retryable: false,
              nextRetryAt: null,
              lastErrorCode: 'IDEMPOTENCY_EXPIRED',
              lastErrorMessage: null,
              updatedAt: claimNow,
            };
            return {
              state: {
                ...curr,
                drafts: curr.drafts.map((d) => (d.id === draftId ? expired : d)),
              },
              write: true,
            };
          }
          if (!forceRetry) {
            if (!isQueuedPunchDraftAutoRetryEligible(target, claimNow)) {
              return { state: curr, write: false };
            }
            if (target.nextRetryAt !== null && target.nextRetryAt > claimNow) {
              return { state: curr, write: false };
            }
          }
          claimBox.syncingUpdatedAt = claimNow;
          const claimed: QueuedPunchItemDraft = {
            ...target,
            syncStatus: 'syncing',
            firstSentAt: target.firstSentAt ?? claimNow,
            updatedAt: claimNow,
          };
          claimBox.draft = claimed;
          return {
            state: {
              ...curr,
              drafts: curr.drafts.map((d) => (d.id === draftId ? claimed : d)),
            },
            write: true,
          };
        },
        guard,
      );
      state = claimRes.state;
      const draft = claimBox.draft;
      const syncingUpdatedAt = claimBox.syncingUpdatedAt;
      if (!claimRes.saved || !draft) continue;

      try {
        try {
          const res = await client.projects.punchItems.create({
            projectId: draft.projectId,
            ...(draft.code ? { code: draft.code } : {}),
            title: draft.title,
            description: draft.description,
            location: draft.location,
            severity: draft.severity,
            assigneeMemberId: draft.assigneeMemberId,
            subcontractId: draft.subcontractId,
            taskId: draft.taskId,
            dueDate: draft.dueDate,
            idempotencyKey: draft.idempotencyKey,
          });

          const promotedNow = now();
          const promotedPhotos: QueuedPunchPhotoUpload[] = draft.queuedPhotos.map((p) => ({
            id: p.id,
            projectId: res.item.projectId,
            punchItemId: res.item.id,
            kind: p.kind,
            caption: p.caption,
            filename: p.filename,
            mimeType: p.mimeType,
            sizeBytes: p.sizeBytes,
            uri: p.uri,
            sha256: p.sha256,
            ambiguousUpload: false,
            syncStatus: 'pending',
            attempts: 0,
            serverAttempts: 0,
            nextRetryAt: null,
            retryable: true,
            lastErrorCode: null,
            lastErrorMessage: null,
            createdAt: promotedNow,
            updatedAt: promotedNow,
          }));

          const committed = await queue.update(
            scope,
            (curr) => {
              const target = curr.drafts.find((d) => d.id === draft.id);
              if (
                !target ||
                target.idempotencyKey !== draft.idempotencyKey ||
                target.updatedAt !== syncingUpdatedAt
              ) {
                return { state: curr, write: false };
              }
              return {
                state: {
                  drafts: curr.drafts.filter((d) => d.id !== draft.id),
                  photos:
                    promotedPhotos.length > 0 ? [...curr.photos, ...promotedPhotos] : curr.photos,
                },
                write: true,
              };
            },
            guard,
          );
          state = committed.state;
          if (!committed.saved) {
            stoppedReason = 'storage_error';
            break;
          }
          syncedItems.push(res.item);
          lastSummary = res.summary;
        } catch (err) {
          const classified = classifyPunchHandoverError(err, onKernelError);
          const isRetryInFlight = classified.code === 'RETRY';
          const isAuthOrMfa = classified.kind === 'auth' || classified.kind === 'mfa';
          const isTransient =
            classified.kind === 'offline' ||
            classified.kind === 'generic' ||
            isAuthOrMfa ||
            isRetryInFlight;
          const isAmbiguousOutcome =
            classified.kind === 'offline' || classified.kind === 'generic' || isRetryInFlight;
          const isDefinitiveRejection =
            classified.kind === 'validation' ||
            classified.kind === 'duplicate-code' ||
            classified.kind === 'not-found' ||
            (classified.kind === 'conflict' && !isRetryInFlight);
          const isPermanent = isDefinitiveRejection || classified.kind === 'forbidden';
          const nextOutcomeUnknown = isAmbiguousOutcome
            ? true
            : isDefinitiveRejection
              ? false
              : draft.outcomeUnknown;
          const nextAttempts = isAuthOrMfa ? draft.attempts : draft.attempts + 1;
          const isConnectivityLoss = classified.kind === 'offline';
          const nextServerAttempts =
            isConnectivityLoss || isAuthOrMfa ? draft.serverAttempts : draft.serverAttempts + 1;
          const canAutoRetry =
            isAuthOrMfa ||
            isConnectivityLoss ||
            (isTransient && nextServerAttempts < MAX_PUNCH_SYNC_ATTEMPTS);
          const nextRetryAt = isAuthOrMfa
            ? null
            : canAutoRetry
              ? now() + computePunchSyncBackoffMs(nextAttempts)
              : null;

          const updated = await queue.update(
            scope,
            (curr) => ({
              state: {
                ...curr,
                drafts: curr.drafts.map((entry) =>
                  entry.id === draft.id &&
                  entry.idempotencyKey === draft.idempotencyKey &&
                  entry.updatedAt === syncingUpdatedAt
                    ? {
                        ...entry,
                        syncStatus: (canAutoRetry
                          ? 'pending'
                          : 'failed') as OfflinePunchQueueStatus,
                        attempts: nextAttempts,
                        serverAttempts: nextServerAttempts,
                        nextRetryAt,
                        retryable: !isPermanent,
                        outcomeUnknown: nextOutcomeUnknown,
                        lastErrorCode: classified.code,
                        lastErrorMessage: clipNullableText(classified.message, 240),
                        updatedAt: now(),
                      }
                    : entry,
                ),
              },
              write: true,
            }),
            guard,
          );
          state = updated.state;

          if (classified.kind === 'auth') {
            stoppedReason = 'auth';
            break;
          }
          if (classified.kind === 'mfa') {
            stoppedReason = 'mfa';
            break;
          }
          if (classified.kind === 'module-disabled') {
            stoppedReason = 'module_off';
            break;
          }
          if (classified.kind === 'offline') {
            stoppedReason = 'offline';
            break;
          }
        }
      } finally {
        if (punchQueueInFlightRegistry.get(queue)?.delete(draft.id)) {
          punchQueueNotifyRegistry.get(queue)?.();
        }
      }
    }

    // Phase 2: Flush queued site verification photos (including any promoted from Phase 1)
    if (stoppedReason === 'done' && getAccessToken && blobPort && crypto) {
      const latestBeforePhotos = await queue.load(scope);
      state = latestBeforePhotos;
      const photoNow = now();
      const matchingPhotos = projectId
        ? latestBeforePhotos.photos.filter((p) => p.projectId === projectId)
        : latestBeforePhotos.photos;
      const candidatePhotoIds = matchingPhotos
        .filter((photo) => {
          if (!forceRetry && !isQueuedPunchPhotoAutoRetryEligible(photo)) return false;
          if (!forceRetry && photo.nextRetryAt !== null && photo.nextRetryAt > photoNow) {
            return false;
          }
          if (forceRetry && photo.syncStatus === 'failed' && !photo.retryable) return false;
          return true;
        })
        .map((p) => p.id);

      for (const photoId of candidatePhotoIds) {
        if (queue.epoch() !== startEpoch || (isScopeStillActive && !isScopeStillActive())) {
          stoppedReason = 'stale';
          break;
        }
        const claimPhotoBox: {
          photo: QueuedPunchPhotoUpload | null;
          syncingUpdatedAt: number;
        } = { photo: null, syncingUpdatedAt: 0 };

        const claimRes = await queue.update(
          scope,
          (curr) => {
            const target = curr.photos.find((p) => p.id === photoId);
            if (!target || target.syncStatus === 'syncing') {
              return { state: curr, write: false };
            }
            const claimNow = now();
            claimPhotoBox.syncingUpdatedAt = claimNow;
            const claimed: QueuedPunchPhotoUpload = {
              ...target,
              syncStatus: 'syncing',
              updatedAt: claimNow,
            };
            claimPhotoBox.photo = claimed;
            return {
              state: {
                ...curr,
                photos: curr.photos.map((p) => (p.id === photoId ? claimed : p)),
              },
              write: true,
            };
          },
          guard,
        );
        state = claimRes.state;
        const photoItem = claimPhotoBox.photo;
        const syncingUpdatedAt = claimPhotoBox.syncingUpdatedAt;
        if (!claimRes.saved || !photoItem) continue;

        try {
          const uploadOutcome = await uploadSinglePunchPhoto(
            {
              fetchFn,
              getAccessToken,
              blobPort,
              crypto,
              client: client.projects.punchItems,
              onKernelError,
            },
            {
              scope,
              item: photoItem,
              memoryBytes: queue.getMemoryBytes(scope, photoItem.id),
            },
          );

          if (uploadOutcome.ok) {
            uploadedPhotos.push(uploadOutcome.photo);
            const removed = await queue.removePhoto(scope, photoItem.id, guard, {
              updatedAt: syncingUpdatedAt,
            });
            if (removed.ok) {
              state = removed.state;
            }
            continue;
          }

          const isAuthOrMfa = uploadOutcome.kind === 'auth' || uploadOutcome.kind === 'mfa';
          const nextAttempts = isAuthOrMfa ? photoItem.attempts : photoItem.attempts + 1;
          const isConnectivityLoss =
            uploadOutcome.kind === 'transient' &&
            (uploadOutcome.code === 'NETWORK_ERROR' ||
              uploadOutcome.code === 'NETWORK' ||
              uploadOutcome.code === 'NO_TOKEN');
          const nextServerAttempts =
            isConnectivityLoss || isAuthOrMfa
              ? photoItem.serverAttempts
              : photoItem.serverAttempts + 1;
          const canAutoRetry =
            isAuthOrMfa ||
            (uploadOutcome.kind === 'transient' &&
              (isConnectivityLoss || nextServerAttempts < MAX_PUNCH_SYNC_ATTEMPTS));
          const nextRetryAt = isAuthOrMfa
            ? null
            : canAutoRetry
              ? now() + computePunchSyncBackoffMs(nextAttempts, uploadOutcome.retryAfterSeconds)
              : null;

          const updated = await queue.update(
            scope,
            (curr) => ({
              state: {
                ...curr,
                photos: curr.photos.map((p) =>
                  p.id === photoItem.id && p.updatedAt === syncingUpdatedAt
                    ? {
                        ...p,
                        syncStatus: (canAutoRetry
                          ? 'pending'
                          : 'failed') as OfflinePunchQueueStatus,
                        attempts: nextAttempts,
                        serverAttempts: nextServerAttempts,
                        nextRetryAt,
                        retryable: uploadOutcome.kind !== 'permanent',
                        ambiguousUpload: uploadOutcome.ambiguous
                          ? true
                          : uploadOutcome.kind === 'permanent'
                            ? false
                            : p.ambiguousUpload,
                        lastErrorCode: uploadOutcome.code,
                        lastErrorMessage: clipNullableText(uploadOutcome.message, 240),
                        updatedAt: now(),
                      }
                    : p,
                ),
              },
              write: true,
            }),
            guard,
          );
          state = updated.state;

          if (uploadOutcome.kind === 'auth') {
            stoppedReason = 'auth';
            break;
          }
          if (uploadOutcome.kind === 'mfa') {
            stoppedReason = 'mfa';
            break;
          }
          if (isConnectivityLoss) {
            stoppedReason = 'offline';
            break;
          }
        } finally {
          if (punchQueueInFlightRegistry.get(queue)?.delete(photoItem.id)) {
            punchQueueNotifyRegistry.get(queue)?.();
          }
        }
      }
    }

    const finalState =
      queue.epoch() === startEpoch && (!isScopeStillActive || isScopeStillActive())
        ? await queue.load(scope)
        : state;
    const remainingCount = projectId
      ? finalState.drafts.filter((d) => d.projectId === projectId).length +
        finalState.photos.filter((p) => p.projectId === projectId).length
      : finalState.drafts.length + finalState.photos.length;

    return {
      syncedDraftCount: syncedItems.length,
      syncedPhotoCount: uploadedPhotos.length,
      syncedCount: syncedItems.length + uploadedPhotos.length,
      syncedItems,
      uploadedPhotos,
      lastSummary,
      remainingCount,
      stoppedReason,
      state: finalState,
    };
  } finally {
    activeSet.delete(scopeLockKey);
  }
}

export function watchPunchHandoverQueuePendingCount(
  queue: Pick<TeamworkPunchHandoverQueue, 'countPendingByOrgSlug' | 'subscribe'>,
  scope: { serverUrl: string; orgSlug: string; userId: string },
  onChange: (count: number) => void,
): () => void {
  let cancelled = false;
  let seq = 0;

  const refresh = () => {
    seq += 1;
    const token = seq;
    void queue.countPendingByOrgSlug(scope).then((count) => {
      if (!cancelled && token === seq) {
        onChange(count);
      }
    });
  };

  refresh();
  const unsub = queue.subscribe(refresh);
  return () => {
    cancelled = true;
    unsub();
  };
}

export interface PunchHandoverSessionSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

export function bindPunchHandoverQueueSessionWipe(
  sessionSource: PunchHandoverSessionSource,
  queue: Pick<TeamworkPunchHandoverQueue, 'clear'>,
  onClear?: () => void,
): () => void {
  const initial = sessionSource.state();
  let prevServerUrl: string | null = initial.status === 'active' ? initial.serverUrl : null;
  let prevOrgSlug: string | null = initial.status === 'active' ? initial.orgSlug : null;
  let prevUserId: string | null = initial.status === 'active' ? sessionSource.boundUserId() : null;
  let lastStatus = initial.status;

  const triggerClear = () => {
    onClear?.();
    void queue.clear().catch(() => undefined);
  };

  return sessionSource.subscribe(() => {
    const nextState = sessionSource.state();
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
      const nextServerUrl = nextState.serverUrl;
      const nextOrgSlug = nextState.orgSlug;
      const nextUserId = sessionSource.boundUserId();

      const serverChanged = prevServerUrl !== null && nextServerUrl !== prevServerUrl;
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
        if (nextServerUrl) prevServerUrl = nextServerUrl;
        if (nextOrgSlug !== null) prevOrgSlug = nextOrgSlug;
        if (nextUserId !== null) prevUserId = nextUserId;
      }
    }
    lastStatus = nextState.status;
  });
}

// ---------------------------------------------------------------------------
// Strongly-Typed RPC Wrappers for projects.punchItems.*, projects.handovers.*,
// and projects.punchHandover.*
// ---------------------------------------------------------------------------

export async function listProjectPunchItemsOnServer(params: {
  client: PunchHandoverClient;
  projectId: string;
  status?: PunchItemStatus | undefined;
  severity?: PunchItemSeverity | undefined;
  subcontractId?: string | undefined;
  assigneeMemberId?: string | undefined;
  search?: string | undefined;
  limit?: number | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<PunchItemListApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedSearch = params.search?.trim();
    const res = await params.client.projects.punchItems.list({
      projectId: params.projectId,
      ...(params.status ? { status: params.status } : {}),
      ...(params.severity ? { severity: params.severity } : {}),
      ...(params.subcontractId ? { subcontractId: params.subcontractId } : {}),
      ...(params.assigneeMemberId ? { assigneeMemberId: params.assigneeMemberId } : {}),
      ...(trimmedSearch ? { search: trimmedSearch.slice(0, PUNCH_ITEM_SEARCH_MAX) } : {}),
      limit: Math.min(
        PUNCH_ITEM_LIST_LIMIT_MAX,
        Math.max(1, params.limit ?? PUNCH_ITEM_LIST_STEP),
      ),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function getProjectPunchItemOnServer(params: {
  client: PunchHandoverClient;
  projectId: string;
  punchItemId: string;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<PunchItemDetailApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.punchItems.get({
      projectId: params.projectId,
      punchItemId: params.punchItemId,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function getProjectPunchListSummaryOnServer(params: {
  client: PunchHandoverClient;
  projectId: string;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<PunchListSummaryApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.punchItems.summary({
      projectId: params.projectId,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function createProjectPunchItemOnServer(params: {
  client: PunchHandoverClient;
  crypto: RandomBytesPort;
  projectId: string;
  code?: string | undefined;
  title: string;
  description?: string | undefined;
  location?: string | undefined;
  severity: PunchItemSeverity;
  assigneeMemberId?: string | null | undefined;
  subcontractId?: string | null | undefined;
  taskId?: string | null | undefined;
  dueDate?: string | null | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<PunchItemMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedCode = params.code?.trim();
    const res = await params.client.projects.punchItems.create({
      projectId: params.projectId,
      ...(trimmedCode ? { code: trimmedCode } : {}),
      title: params.title.trim(),
      description: (params.description ?? '').trim(),
      location: (params.location ?? '').trim(),
      severity: params.severity,
      assigneeMemberId: params.assigneeMemberId ?? null,
      subcontractId: params.subcontractId ?? null,
      taskId: params.taskId ?? null,
      dueDate: params.dueDate ? params.dueDate.trim() : null,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function updateProjectPunchItemOnServer(params: {
  client: PunchHandoverClient;
  crypto: RandomBytesPort;
  projectId: string;
  punchItemId: string;
  expectedUpdatedAt: string;
  code?: string | undefined;
  title?: string | undefined;
  description?: string | undefined;
  location?: string | undefined;
  severity?: PunchItemSeverity | undefined;
  assigneeMemberId?: string | null | undefined;
  subcontractId?: string | null | undefined;
  taskId?: string | null | undefined;
  dueDate?: string | null | undefined;
  resolutionNote?: string | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<PunchItemMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedCode = params.code?.trim();
    const res = await params.client.projects.punchItems.update({
      projectId: params.projectId,
      punchItemId: params.punchItemId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      ...(trimmedCode ? { code: trimmedCode } : {}),
      ...(params.title !== undefined ? { title: params.title.trim() } : {}),
      ...(params.description !== undefined ? { description: params.description.trim() } : {}),
      ...(params.location !== undefined ? { location: params.location.trim() } : {}),
      ...(params.severity !== undefined ? { severity: params.severity } : {}),
      ...(params.assigneeMemberId !== undefined
        ? { assigneeMemberId: params.assigneeMemberId }
        : {}),
      ...(params.subcontractId !== undefined ? { subcontractId: params.subcontractId } : {}),
      ...(params.taskId !== undefined ? { taskId: params.taskId } : {}),
      ...(params.dueDate !== undefined
        ? { dueDate: params.dueDate ? params.dueDate.trim() : null }
        : {}),
      ...(params.resolutionNote !== undefined
        ? { resolutionNote: params.resolutionNote.trim() }
        : {}),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function transitionProjectPunchItemOnServer(params: {
  client: PunchHandoverClient;
  crypto: RandomBytesPort;
  projectId: string;
  punchItemId: string;
  expectedUpdatedAt: string;
  status: PunchItemStatus;
  resolutionNote?: string | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<PunchItemMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.punchItems.transition({
      projectId: params.projectId,
      punchItemId: params.punchItemId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      status: params.status,
      ...(params.resolutionNote !== undefined
        ? { resolutionNote: params.resolutionNote.trim() }
        : {}),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function deleteProjectPunchItemOnServer(params: {
  client: PunchHandoverClient;
  crypto: RandomBytesPort;
  projectId: string;
  punchItemId: string;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<PunchItemDeleteApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.punchItems.delete({
      projectId: params.projectId,
      punchItemId: params.punchItemId,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function deleteProjectPunchPhotoOnServer(params: {
  client: PunchHandoverClient;
  crypto: RandomBytesPort;
  projectId: string;
  punchItemId: string;
  photoId: string;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<PunchItemPhotoDeleteApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.punchItems.deletePhoto({
      projectId: params.projectId,
      punchItemId: params.punchItemId,
      photoId: params.photoId,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function listProjectHandoversOnServer(params: {
  client: PunchHandoverClient;
  projectId: string;
  status?: HandoverStatus | undefined;
  limit?: number | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<HandoverListApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.handovers.list({
      projectId: params.projectId,
      ...(params.status ? { status: params.status } : {}),
      limit: Math.min(HANDOVER_LIST_LIMIT_MAX, Math.max(1, params.limit ?? HANDOVER_LIST_LIMIT_MAX)),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function getProjectHandoverOnServer(params: {
  client: PunchHandoverClient;
  projectId: string;
  handoverId: string;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<HandoverDetailApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.handovers.get({
      projectId: params.projectId,
      handoverId: params.handoverId,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function createProjectHandoverOnServer(params: {
  client: PunchHandoverClient;
  crypto: RandomBytesPort;
  projectId: string;
  handoverNumber?: string | undefined;
  title: string;
  handoverDate: string;
  scopeSummary?: string | undefined;
  clientName?: string | undefined;
  clientContact?: string | undefined;
  portalVisible?: boolean | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<HandoverMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedNumber = params.handoverNumber?.trim();
    const res = await params.client.projects.handovers.create({
      projectId: params.projectId,
      ...(trimmedNumber ? { handoverNumber: trimmedNumber } : {}),
      title: params.title.trim(),
      handoverDate: params.handoverDate.trim(),
      scopeSummary: (params.scopeSummary ?? '').trim(),
      clientName: (params.clientName ?? '').trim(),
      clientContact: (params.clientContact ?? '').trim(),
      portalVisible: params.portalVisible === true,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function updateProjectHandoverOnServer(params: {
  client: PunchHandoverClient;
  crypto: RandomBytesPort;
  projectId: string;
  handoverId: string;
  expectedUpdatedAt: string;
  handoverNumber?: string | undefined;
  title?: string | undefined;
  handoverDate?: string | undefined;
  scopeSummary?: string | undefined;
  clientName?: string | undefined;
  clientContact?: string | undefined;
  portalVisible?: boolean | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<HandoverMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const trimmedNumber = params.handoverNumber?.trim();
    const res = await params.client.projects.handovers.update({
      projectId: params.projectId,
      handoverId: params.handoverId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      ...(trimmedNumber ? { handoverNumber: trimmedNumber } : {}),
      ...(params.title !== undefined ? { title: params.title.trim() } : {}),
      ...(params.handoverDate !== undefined ? { handoverDate: params.handoverDate.trim() } : {}),
      ...(params.scopeSummary !== undefined ? { scopeSummary: params.scopeSummary.trim() } : {}),
      ...(params.clientName !== undefined ? { clientName: params.clientName.trim() } : {}),
      ...(params.clientContact !== undefined ? { clientContact: params.clientContact.trim() } : {}),
      ...(params.portalVisible !== undefined ? { portalVisible: params.portalVisible } : {}),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function markProjectHandoverReadyOnServer(params: {
  client: PunchHandoverClient;
  crypto: RandomBytesPort;
  projectId: string;
  handoverId: string;
  expectedUpdatedAt: string;
  acknowledgeOpenCritical: boolean;
  portalVisible?: boolean | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<HandoverMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.handovers.markReady({
      projectId: params.projectId,
      handoverId: params.handoverId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      acknowledgeOpenCritical: params.acknowledgeOpenCritical,
      ...(params.portalVisible !== undefined ? { portalVisible: params.portalVisible } : {}),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function signProjectHandoverOnServer(params: {
  client: PunchHandoverClient;
  crypto: RandomBytesPort;
  projectId: string;
  handoverId: string;
  expectedUpdatedAt: string;
  signedByClientName: string;
  acknowledgeOpenCritical: boolean;
  portalVisible?: boolean | undefined;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<HandoverMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.handovers.sign({
      projectId: params.projectId,
      handoverId: params.handoverId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      signedByClientName: params.signedByClientName.trim(),
      acknowledgeOpenCritical: params.acknowledgeOpenCritical,
      ...(params.portalVisible !== undefined ? { portalVisible: params.portalVisible } : {}),
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function voidProjectHandoverOnServer(params: {
  client: PunchHandoverClient;
  crypto: RandomBytesPort;
  projectId: string;
  handoverId: string;
  expectedUpdatedAt: string;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<HandoverMutateApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.handovers.void({
      projectId: params.projectId,
      handoverId: params.handoverId,
      expectedUpdatedAt: params.expectedUpdatedAt,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function deleteProjectHandoverOnServer(params: {
  client: PunchHandoverClient;
  crypto: RandomBytesPort;
  projectId: string;
  handoverId: string;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<HandoverDeleteApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.handovers.delete({
      projectId: params.projectId,
      handoverId: params.handoverId,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function runProjectPunchHandoverAdvisorOnServer(params: {
  client: PunchHandoverClient;
  projectId: string;
  punchItemId?: string | undefined;
  handoverId?: string | undefined;
  locale: Locale;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<PunchHandoverAdvisorApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.punchHandover.advisor({
      projectId: params.projectId,
      ...(params.punchItemId ? { punchItemId: params.punchItemId } : {}),
      ...(params.handoverId ? { handoverId: params.handoverId } : {}),
      locale: params.locale,
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function applyProjectPunchHandoverProposalOnServer(params: {
  client: PunchHandoverClient;
  crypto: RandomBytesPort;
  projectId: string;
  proposal: PunchHandoverAdvisorProposal;
  idempotencyKey?: string | undefined;
  isOffline?: boolean | undefined;
  onKernelError?: ((error: unknown) => void) | undefined;
}): Promise<PunchHandoverActionOutcome<PunchHandoverApplyProposalApiResult>> {
  if (params.isOffline) {
    return { ok: false, kind: 'offline', code: 'OFFLINE', message: null };
  }
  try {
    const res = await params.client.projects.punchHandover.applyProposal({
      projectId: params.projectId,
      punchItemId: params.proposal.punchItemId,
      handoverId: params.proposal.handoverId,
      kind: params.proposal.kind,
      title: params.proposal.title,
      description: params.proposal.description,
      location: params.proposal.location,
      severity: params.proposal.severity,
      priority: params.proposal.priority,
      flagCodes: params.proposal.flagCodes,
      idempotencyKey: params.idempotencyKey ?? createIdempotencyKey(params.crypto),
    });
    return { ok: true, value: res };
  } catch (err) {
    return { ok: false, ...classifyPunchHandoverError(err, params.onKernelError) };
  }
}

export async function loadPunchPickersOnServer(params: {
  client: PunchHandoverClient;
  projectId: string;
  canManage: boolean;
}): Promise<{
  members: PunchMemberPickerOption[];
  tasks: PunchTaskPickerOption[];
  subcontracts: PunchSubcontractPickerOption[];
}> {
  let members: PunchMemberPickerOption[] = [];
  let tasks: PunchTaskPickerOption[] = [];
  let subcontracts: PunchSubcontractPickerOption[] = [];

  if (params.client.projects.board) {
    try {
      const board = await params.client.projects.board({ projectId: params.projectId });
      members = board.members.map((m) => ({
        userId: m.userId,
        displayName: m.displayName || m.email || m.userId,
      }));
      tasks = board.tasks.slice(0, 50).map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
      }));
    } catch {
      // Optional picker data: fail gracefully so core punch/handover still loads.
    }
  }

  if (params.canManage && params.client.projects.subcontracts?.list) {
    try {
      const subRes = await params.client.projects.subcontracts.list({
        projectId: params.projectId,
        limit: 50,
      });
      subcontracts = subRes.items.map((s) => ({
        id: s.id,
        code: s.code,
        title: s.title,
      }));
    } catch {
      // Optional picker data: fail gracefully.
    }
  }

  return { members, tasks, subcontracts };
}
