// SPDX-License-Identifier: AGPL-3.0-only
// Domain model, encrypted per-(orgId, projectId) offline cache, encrypted offline field upload/action queue,
// PROJECT_DRAWING_CODE_PATTERN validation, authenticated revision upload/preview, RBAC & safety guards,
// and click-only @Vy (gm) IFC Advisor RPC wrappers for Mobile Project Drawings (Wave 45A S1, #13132).

import {
  isMfaRequired,
  isOrgAccessRevoked,
  isStepUpRequired,
  isUnauthenticated,
  requestHeaders,
  type LudyClient,
} from '@ludy/client';
import type { SessionState } from '../../auth/session.ts';
import type { KeyValue } from '../../auth/vault.ts';
import { normalizeServerUrl, resolveWebAppOrigin } from '../../config.ts';
import type { MessageKey } from '../../i18n.ts';
import {
  isSafeLocalReceiptUri,
  type CapturedReceiptAsset,
  type ReceiptBlobPort,
} from '../../platform/media.ts';
import {
  buildWebUrl,
  createIdempotencyKey,
  isSafeExternalWebUrl,
  isValidOrgSlug,
  type Locale,
  type RandomBytesPort,
} from '../approvals/format.ts';
import { DEFAULT_COWORKERS, isLikelyNetworkError, readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  normalizeReceiptMimeType,
  sanitizeReceiptFilename,
  sniffReceiptBytes,
} from '../capture/validation.ts';
import { isValidUuid } from '../conversations/model.ts';
import { createScopedFieldOpsIdempotencyStore } from './field-ops-model.ts';
import type { TeamworkErrorKind } from './model.ts';
import type { TeamworkQueueScope } from './offline-queue.ts';

// ============================================================================
// Contract-derived Types & Constants
// ============================================================================

export type DrawingListApiResult = Awaited<ReturnType<LudyClient['projects']['drawings']['list']>>;
export type DrawingGetApiResult = Awaited<ReturnType<LudyClient['projects']['drawings']['get']>>;
export type DrawingCreateApiResult = Awaited<
  ReturnType<LudyClient['projects']['drawings']['create']>
>;
export type DrawingUpdateApiResult = Awaited<
  ReturnType<LudyClient['projects']['drawings']['update']>
>;
export type DrawingArchiveApiResult = Awaited<
  ReturnType<LudyClient['projects']['drawings']['archive']>
>;
export type DrawingDeleteApiResult = Awaited<
  ReturnType<LudyClient['projects']['drawings']['delete']>
>;
export type DrawingApproveIfcApiResult = Awaited<
  ReturnType<LudyClient['projects']['drawings']['approveIfc']>
>;
export type DrawingSupersedeApiResult = Awaited<
  ReturnType<LudyClient['projects']['drawings']['supersede']>
>;
export type DrawingDeleteRevisionApiResult = Awaited<
  ReturnType<LudyClient['projects']['drawings']['deleteRevision']>
>;
export type DrawingAdvisorApiResult = Awaited<
  ReturnType<LudyClient['projects']['drawingAdvisor']['analyze']>
>;

export type DrawingView = DrawingListApiResult['items'][number];
export type DrawingSummary = DrawingListApiResult['summary'];
export type DrawingRevisionItem = DrawingGetApiResult['revisions'][number];
export type DrawingDiscipline = DrawingView['discipline'];
export type DrawingStatus = DrawingView['status'];
export type DrawingRevisionStatus = DrawingRevisionItem['status'];
export type DrawingRevisionCreateStatus = 'draft' | 'in_review';
export type DrawingRevisionAllowedMime =
  | 'application/pdf'
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp';

export type DrawingAdvisorVerdict = DrawingAdvisorApiResult['verdict'];
export type DrawingAdvisorAiState = DrawingAdvisorApiResult['aiState'];

export interface DrawingsClient {
  projects: {
    drawings: Pick<
      LudyClient['projects']['drawings'],
      | 'list'
      | 'get'
      | 'create'
      | 'update'
      | 'archive'
      | 'delete'
      | 'listRevisions'
      | 'approveIfc'
      | 'supersede'
      | 'deleteRevision'
    >;
    drawingAdvisor: Pick<LudyClient['projects']['drawingAdvisor'], 'analyze'>;
    portal?: Pick<
      LudyClient['projects']['portal'],
      'linkList' | 'linkCreate' | 'linkRotate' | 'linkRevoke'
    >;
  };
}

export const PROJECT_DRAWING_CODE_PATTERN = /^[A-Za-z0-9+-][A-Za-z0-9_.:/+=,-]*$/;

export const PROJECT_DRAWING_DISCIPLINES: readonly DrawingDiscipline[] = [
  'architectural',
  'structural',
  'mep',
  'interior',
  'civil',
  'shop_drawing',
  'other',
];

export const DRAWING_READINESS_FILTERS = [
  'all',
  'approved_ifc',
  'needs_ifc',
  'in_review',
  'portal_visible',
] as const;
export type DrawingReadinessFilter = (typeof DRAWING_READINESS_FILTERS)[number];

export const DRAWING_STATUS_FILTERS = ['active', 'archived'] as const;
export type DrawingStatusFilter = (typeof DRAWING_STATUS_FILTERS)[number];

export const MAX_DRAWING_NUMBER_LEN = 64;
export const MAX_DRAWING_TITLE_LEN = 200;
export const MAX_DRAWING_SHEET_SIZE_LEN = 32;
export const MAX_DRAWING_SCALE_LEN = 32;
export const MAX_DRAWING_DESC_LEN = 4000;
export const MAX_DRAWING_REVISION_CODE_LEN = 32;
export const MAX_DRAWING_CHANGE_SUMMARY_LEN = 4000;
export const MAX_DRAWING_REVIEW_NOTE_LEN = 4000;
export const MAX_DRAWING_REVISION_BYTES = 25 * 1024 * 1024;
export const MAX_DRAWING_REVISIONS_PER_DRAWING = 100;
export const DRAWINGS_LIST_LIMIT = 200;

export type DrawingsErrorKind =
  | TeamworkErrorKind
  | 'validation'
  | 'budget_exhausted'
  | 'busy'
  | 'unknown';

export type DrawingsActionOutcome<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      kind: DrawingsErrorKind;
      code: string | null;
      message: string | null;
      status?: number | null;
      uploadTokenChecked?: boolean;
    };

export type DrawingBadgeTone = 'info' | 'warn' | 'danger' | 'success';

// ============================================================================
// Pure Validation, Filtering, Sorting & RBAC Helpers
// ============================================================================

function hasForbiddenControlChars(text: string, allowNewlines: boolean): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0) return true;
    if (!allowNewlines && (code === 10 || code === 13)) return true;
  }
  return false;
}

export function isValidProjectDrawingCode(raw: string, maxLen = MAX_DRAWING_NUMBER_LEN): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > maxLen) return false;
  if (hasForbiddenControlChars(trimmed, false)) return false;
  return PROJECT_DRAWING_CODE_PATTERN.test(trimmed);
}

export function isAllowedDrawingRevisionMime(
  mime: string | null | undefined,
): mime is DrawingRevisionAllowedMime {
  return (
    mime === 'application/pdf' ||
    mime === 'image/png' ||
    mime === 'image/jpeg' ||
    mime === 'image/webp'
  );
}

export interface DrawingFormInput {
  drawingNumber: string;
  title: string;
  discipline: DrawingDiscipline;
  sheetSize?: string;
  scaleLabel?: string;
  description?: string;
  portalVisible: boolean;
}

export type DrawingFormValidationResult =
  | {
      ok: true;
      value: {
        drawingNumber: string;
        title: string;
        discipline: DrawingDiscipline;
        sheetSize: string;
        scaleLabel: string;
        description: string;
        portalVisible: boolean;
      };
    }
  | {
      ok: false;
      field: 'drawingNumber' | 'title' | 'sheetSize' | 'scaleLabel' | 'description';
      code: string;
    };

export function validateDrawingFormInput(input: DrawingFormInput): DrawingFormValidationResult {
  const drawingNumber = input.drawingNumber.trim();
  if (!isValidProjectDrawingCode(drawingNumber, MAX_DRAWING_NUMBER_LEN)) {
    return { ok: false, field: 'drawingNumber', code: 'INVALID_DRAWING_NUMBER' };
  }
  const title = input.title.trim();
  if (title.length === 0 || title.length > MAX_DRAWING_TITLE_LEN || hasForbiddenControlChars(title, false)) {
    return { ok: false, field: 'title', code: 'INVALID_TITLE' };
  }
  const sheetSize = (input.sheetSize ?? '').trim();
  if (sheetSize.length > MAX_DRAWING_SHEET_SIZE_LEN || hasForbiddenControlChars(sheetSize, false)) {
    return { ok: false, field: 'sheetSize', code: 'INVALID_SHEET_SIZE' };
  }
  const scaleLabel = (input.scaleLabel ?? '').trim();
  if (scaleLabel.length > MAX_DRAWING_SCALE_LEN || hasForbiddenControlChars(scaleLabel, false)) {
    return { ok: false, field: 'scaleLabel', code: 'INVALID_SCALE_LABEL' };
  }
  const description = (input.description ?? '').trim();
  if (description.length > MAX_DRAWING_DESC_LEN || hasForbiddenControlChars(description, true)) {
    return { ok: false, field: 'description', code: 'INVALID_DESCRIPTION' };
  }
  const discipline: DrawingDiscipline = PROJECT_DRAWING_DISCIPLINES.includes(input.discipline)
    ? input.discipline
    : 'other';
  return {
    ok: true,
    value: {
      drawingNumber,
      title,
      discipline,
      sheetSize,
      scaleLabel,
      description,
      portalVisible: Boolean(input.portalVisible),
    },
  };
}

export interface DrawingRevisionFormInput {
  revisionCode: string;
  status: DrawingRevisionCreateStatus;
  changeSummary?: string;
  reviewNote?: string;
}

export type DrawingRevisionFormValidationResult =
  | {
      ok: true;
      value: {
        revisionCode: string;
        status: DrawingRevisionCreateStatus;
        changeSummary: string;
        reviewNote: string;
      };
    }
  | {
      ok: false;
      field: 'revisionCode' | 'changeSummary' | 'reviewNote';
      code: string;
    };

export function validateDrawingRevisionFormInput(
  input: DrawingRevisionFormInput,
): DrawingRevisionFormValidationResult {
  const revisionCode = input.revisionCode.trim();
  if (!isValidProjectDrawingCode(revisionCode, MAX_DRAWING_REVISION_CODE_LEN)) {
    return { ok: false, field: 'revisionCode', code: 'INVALID_REVISION_CODE' };
  }
  const changeSummary = (input.changeSummary ?? '').trim();
  if (
    changeSummary.length > MAX_DRAWING_CHANGE_SUMMARY_LEN ||
    hasForbiddenControlChars(changeSummary, true)
  ) {
    return { ok: false, field: 'changeSummary', code: 'INVALID_CHANGE_SUMMARY' };
  }
  const reviewNote = (input.reviewNote ?? '').trim();
  if (
    reviewNote.length > MAX_DRAWING_REVIEW_NOTE_LEN ||
    hasForbiddenControlChars(reviewNote, true)
  ) {
    return { ok: false, field: 'reviewNote', code: 'INVALID_REVIEW_NOTE' };
  }
  const status: DrawingRevisionCreateStatus = input.status === 'in_review' ? 'in_review' : 'draft';
  return {
    ok: true,
    value: { revisionCode, status, changeSummary, reviewNote },
  };
}

export type DrawingRevisionAssetValidationResult =
  | {
      ok: true;
      value: {
        uri: string | null;
        bytes: Uint8Array | null;
        mimeType: DrawingRevisionAllowedMime;
        filename: string;
        sizeBytes: number;
      };
    }
  | {
      ok: false;
      reason: 'invalid_source' | 'empty' | 'too_large' | 'unsupported_mime' | 'mime_mismatch';
    };

function extensionMimeHint(filename: string | null | undefined): DrawingRevisionAllowedMime | null {
  if (!filename) return null;
  const lower = filename.trim().toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return null;
}

function isBlockedExtension(filename: string | null | undefined): boolean {
  if (!filename) return false;
  const lower = filename.trim().toLowerCase();
  return (
    lower.endsWith('.svg') ||
    lower.endsWith('.svgz') ||
    lower.endsWith('.html') ||
    lower.endsWith('.htm') ||
    lower.endsWith('.xml') ||
    lower.endsWith('.xhtml') ||
    lower.endsWith('.js') ||
    lower.endsWith('.mjs') ||
    lower.endsWith('.css')
  );
}

/**
 * Validates a drawing revision file strictly against the 4-MIME allowlist (PDF/PNG/JPEG/WebP),
 * <= 25 MiB cap, safe local URI check, blocked script/SVG extension rejection, and magic-byte sniffing.
 */
export function validateDrawingRevisionAsset(
  asset: CapturedReceiptAsset,
): DrawingRevisionAssetValidationResult {
  const rawUri = typeof asset.uri === 'string' && asset.uri.trim().length > 0 ? asset.uri.trim() : null;
  const bytes = asset.bytes instanceof Uint8Array ? asset.bytes : null;
  if (!rawUri && !bytes) {
    return { ok: false, reason: 'invalid_source' };
  }
  if (rawUri && !isSafeLocalReceiptUri(rawUri)) {
    return { ok: false, reason: 'invalid_source' };
  }
  if (isBlockedExtension(asset.filename)) {
    return { ok: false, reason: 'unsupported_mime' };
  }

  const sizeBytes = bytes ? bytes.byteLength : typeof asset.sizeBytes === 'number' ? asset.sizeBytes : 0;
  if (bytes) {
    if (bytes.byteLength === 0) return { ok: false, reason: 'empty' };
    if (bytes.byteLength > MAX_DRAWING_REVISION_BYTES) return { ok: false, reason: 'too_large' };
  } else if (typeof asset.sizeBytes === 'number') {
    if (asset.sizeBytes <= 0) return { ok: false, reason: 'empty' };
    if (asset.sizeBytes > MAX_DRAWING_REVISION_BYTES) return { ok: false, reason: 'too_large' };
  }

  const declaredRaw = typeof asset.mimeType === 'string' ? asset.mimeType.trim().toLowerCase() : '';
  if (
    declaredRaw.includes('svg') ||
    declaredRaw.includes('html') ||
    declaredRaw.includes('xml') ||
    declaredRaw.includes('javascript')
  ) {
    return { ok: false, reason: 'unsupported_mime' };
  }

  const normalizedDeclared = normalizeReceiptMimeType(asset.mimeType);
  const hinted = extensionMimeHint(asset.filename);
  const effectiveDeclared = normalizedDeclared ?? hinted;
  if (!isAllowedDrawingRevisionMime(effectiveDeclared)) {
    return { ok: false, reason: 'unsupported_mime' };
  }

  let verifiedMime: DrawingRevisionAllowedMime = effectiveDeclared;
  if (bytes) {
    const sniffed = sniffReceiptBytes(bytes);
    if (!isAllowedDrawingRevisionMime(sniffed)) {
      return { ok: false, reason: 'unsupported_mime' };
    }
    if (normalizedDeclared && sniffed !== normalizedDeclared) {
      return { ok: false, reason: 'mime_mismatch' };
    }
    verifiedMime = sniffed;
  }

  const filename = sanitizeReceiptFilename(asset.filename, verifiedMime);

  return {
    ok: true,
    value: {
      uri: rawUri,
      bytes,
      mimeType: verifiedMime,
      filename,
      sizeBytes,
    },
  };
}

export function suggestNextDrawingRevisionCode(
  revisions: ReadonlyArray<Pick<DrawingRevisionItem, 'revisionCode' | 'createdAt' | 'id'>>,
  options?: {
    fallbackRevisions?: ReadonlyArray<
      Pick<DrawingRevisionItem, 'revisionCode' | 'createdAt' | 'id'> | null | undefined
    >;
    queuedRevisionCodes?: ReadonlyArray<string>;
  },
): string {
  const effectiveRevisions: Array<Pick<DrawingRevisionItem, 'revisionCode' | 'createdAt' | 'id'>> =
    revisions.length > 0
      ? [...revisions]
      : (options?.fallbackRevisions ?? []).filter(
          (r): r is Pick<DrawingRevisionItem, 'revisionCode' | 'createdAt' | 'id'> => Boolean(r),
        );
  const taken = new Set<string>();
  for (const r of effectiveRevisions) {
    const trimmed = r.revisionCode.trim();
    if (trimmed.length > 0) taken.add(trimmed.toUpperCase());
  }
  for (const code of options?.queuedRevisionCodes ?? []) {
    const trimmed = code.trim();
    if (trimmed.length > 0) taken.add(trimmed.toUpperCase());
  }

  const pickUnused = (seed: string): string => {
    let candidate = seed;
    for (let step = 0; step < 26; step += 1) {
      if (
        isValidProjectDrawingCode(candidate, MAX_DRAWING_REVISION_CODE_LEN) &&
        !taken.has(candidate.toUpperCase())
      ) {
        return candidate;
      }
      const letterMatch = /^(.*?)([A-Z])$/.exec(candidate);
      if (letterMatch && (letterMatch[2] ?? 'Z') < 'Z') {
        const prefix = letterMatch[1] ?? '';
        const ch = letterMatch[2] ?? 'A';
        candidate = `${prefix}${String.fromCharCode(ch.charCodeAt(0) + 1)}`;
        continue;
      }
      const numMatch = /^(.*?)(\d+)$/.exec(candidate);
      if (numMatch) {
        const prefix = numMatch[1] ?? '';
        const digits = numMatch[2] ?? '0';
        const nextNum = String(Number.parseInt(digits, 10) + 1).padStart(digits.length, '0');
        candidate = `${prefix}${nextNum}`;
        continue;
      }
      break;
    }
    let idx = Math.max(effectiveRevisions.length, taken.size) + 1;
    while (taken.has(`REV-${idx}`)) idx += 1;
    return `REV-${idx}`;
  };

  if (effectiveRevisions.length === 0) {
    return pickUnused('REV-A');
  }
  const sorted = [...effectiveRevisions].sort((a, b) => {
    const dt = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    return dt !== 0 ? dt : b.id.localeCompare(a.id);
  });
  const latest = sorted[0]?.revisionCode?.trim() ?? '';
  const letterMatch = /^(.*?)([A-Z])$/.exec(latest);
  if (letterMatch) {
    const prefix = letterMatch[1] ?? '';
    const ch = letterMatch[2] ?? 'A';
    if (ch < 'Z') {
      return pickUnused(`${prefix}${String.fromCharCode(ch.charCodeAt(0) + 1)}`);
    }
  }
  const numMatch = /^(.*?)(\d+)$/.exec(latest);
  if (numMatch) {
    const prefix = numMatch[1] ?? '';
    const digits = numMatch[2] ?? '0';
    const nextNum = String(Number.parseInt(digits, 10) + 1).padStart(digits.length, '0');
    return pickUnused(`${prefix}${nextNum}`);
  }
  return pickUnused(`REV-${effectiveRevisions.length + 1}`);
}

export function isDrawingIfcReady(
  drawing: Pick<DrawingView, 'currentRevision' | 'status'>,
): boolean {
  return drawing.status === 'active' && drawing.currentRevision !== null;
}

export function hasDrawingPendingNewerRevision(
  drawing: Pick<DrawingView, 'latestRevision' | 'currentRevision'>,
): boolean {
  const latest = drawing.latestRevision;
  if (!latest) return false;
  if (drawing.currentRevision && latest.id === drawing.currentRevision.id) return false;
  return latest.status === 'draft' || latest.status === 'in_review';
}

export function filterDrawings(
  items: readonly DrawingView[],
  filters: {
    statusFilter: DrawingStatusFilter;
    disciplineFilter: DrawingDiscipline | 'all';
    readinessFilter: DrawingReadinessFilter;
    search: string;
  },
): DrawingView[] {
  const needle = filters.search.trim().toLowerCase();
  return items.filter((item) => {
    if (item.status !== filters.statusFilter) return false;
    if (filters.disciplineFilter !== 'all' && item.discipline !== filters.disciplineFilter) {
      return false;
    }
    if (filters.readinessFilter === 'approved_ifc' && item.currentRevision === null) {
      return false;
    }
    if (filters.readinessFilter === 'needs_ifc' && item.currentRevision !== null) {
      return false;
    }
    if (filters.readinessFilter === 'in_review' && item.latestRevision?.status !== 'in_review') {
      return false;
    }
    if (filters.readinessFilter === 'portal_visible' && !item.portalVisible) {
      return false;
    }
    if (needle.length > 0) {
      const hay = [
        item.drawingNumber,
        item.title,
        item.description,
        item.currentRevision?.revisionCode ?? '',
        item.latestRevision?.revisionCode ?? '',
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  });
}

export function sortDrawingRevisionsNewestFirst(
  revisions: readonly DrawingRevisionItem[],
): DrawingRevisionItem[] {
  return [...revisions].sort((a, b) => {
    const dt = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    return dt !== 0 ? dt : b.id.localeCompare(a.id);
  });
}

export function effectiveCanManageDrawings(input: {
  serverCanManage?: boolean | null;
  fallbackCanManage: boolean;
  projectStatus?: string | null;
  isTemplate?: boolean;
}): boolean {
  if (input.isTemplate) return false;
  if (input.projectStatus === 'archived') return false;
  if (typeof input.serverCanManage === 'boolean') return input.serverCanManage;
  return input.fallbackCanManage;
}

export function canMutateDrawing(
  drawing: Pick<DrawingView, 'status'>,
  canManage: boolean,
): boolean {
  return canManage && drawing.status === 'active';
}

export function canUploadDrawingRevision(
  drawing: Pick<DrawingView, 'status'>,
  revisionCount: number,
  canManage: boolean,
): boolean {
  return (
    canManage &&
    drawing.status === 'active' &&
    revisionCount < MAX_DRAWING_REVISIONS_PER_DRAWING
  );
}

export function canApproveIfcRevision(
  drawing: Pick<DrawingView, 'status'>,
  revision: Pick<DrawingRevisionItem, 'status'>,
  canManage: boolean,
): boolean {
  return (
    canManage &&
    drawing.status === 'active' &&
    (revision.status === 'draft' || revision.status === 'in_review')
  );
}

export function canSupersedeDrawingRevision(
  drawing: Pick<DrawingView, 'status'>,
  revision: Pick<DrawingRevisionItem, 'status'>,
  canManage: boolean,
): boolean {
  return canManage && drawing.status === 'active' && revision.status !== 'superseded';
}

export function canDeleteDrawingRevision(
  drawing: Pick<DrawingView, 'status'>,
  revision: Pick<DrawingRevisionItem, 'status'>,
  canManage: boolean,
): boolean {
  return (
    canManage &&
    drawing.status === 'active' &&
    (revision.status === 'draft' || revision.status === 'in_review')
  );
}

export function hasImmutableDrawingRevisions(
  drawing: Pick<DrawingView, 'currentRevision'>,
  revisions: ReadonlyArray<Pick<DrawingRevisionItem, 'status'>>,
): boolean {
  if (drawing.currentRevision !== null) return true;
  return revisions.some((r) => r.status === 'approved_ifc' || r.status === 'superseded');
}

export function canDeleteDrawing(
  drawing: Pick<DrawingView, 'currentRevision'>,
  revisions: ReadonlyArray<Pick<DrawingRevisionItem, 'status'>>,
  canManage: boolean,
): boolean {
  return canManage && !hasImmutableDrawingRevisions(drawing, revisions);
}

export function canShareDrawingPortalLink(
  drawing: Pick<DrawingView, 'portalVisible' | 'status' | 'currentRevision'>,
  options: { isOfflineOrReadOnly: boolean },
): boolean {
  return (
    !options.isOfflineOrReadOnly &&
    drawing.status === 'active' &&
    drawing.portalVisible &&
    drawing.currentRevision !== null
  );
}

export function drawingDisciplineLabelKey(discipline: DrawingDiscipline): MessageKey {
  switch (discipline) {
    case 'architectural':
      return 'teamwork.drawings.discipline.architectural';
    case 'structural':
      return 'teamwork.drawings.discipline.structural';
    case 'mep':
      return 'teamwork.drawings.discipline.mep';
    case 'interior':
      return 'teamwork.drawings.discipline.interior';
    case 'civil':
      return 'teamwork.drawings.discipline.civil';
    case 'shop_drawing':
      return 'teamwork.drawings.discipline.shop_drawing';
    case 'other':
      return 'teamwork.drawings.discipline.other';
  }
}

export function drawingRevisionStatusLabelKey(status: DrawingRevisionStatus): MessageKey {
  switch (status) {
    case 'draft':
      return 'teamwork.drawings.revStatus.draft';
    case 'in_review':
      return 'teamwork.drawings.revStatus.in_review';
    case 'approved_ifc':
      return 'teamwork.drawings.revStatus.approved_ifc';
    case 'superseded':
      return 'teamwork.drawings.revStatus.superseded';
  }
}

export function drawingRevisionStatusTone(status: DrawingRevisionStatus): DrawingBadgeTone {
  switch (status) {
    case 'approved_ifc':
      return 'success';
    case 'superseded':
      return 'danger';
    case 'in_review':
      return 'warn';
    case 'draft':
      return 'info';
  }
}

export function formatDrawingByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function buildProjectDrawingWebUrl(
  serverUrl: string,
  orgSlug: string,
  projectId: string,
): { url: string; allowedOrigin: string } | null {
  const webOrigin = resolveWebAppOrigin(serverUrl);
  if (!webOrigin || !isValidOrgSlug(orgSlug) || !isValidUuid(projectId)) return null;
  const path = `/projects/${encodeURIComponent(projectId)}?view=drawings`;
  const url = buildWebUrl(webOrigin, orgSlug, path);
  if (!url || !isSafeExternalWebUrl(url, webOrigin)) return null;
  return { url, allowedOrigin: webOrigin };
}

// ============================================================================
// Encrypted Per-(orgId, projectId) Offline Read Cache (strict org-switch wipe)
// ============================================================================

const DRAWINGS_CACHE_KEY = 'ludy.teamwork.drawings.cache.v1';
const DRAWINGS_CACHE_VERSION = 1 as const;
const MAX_CACHED_PROJECTS = 10;
const MAX_CACHED_DRAWINGS_PER_PROJECT = 120;
const MAX_CACHED_DETAILS_PER_PROJECT = 30;
const MAX_CACHED_REVISIONS_PER_DRAWING = 100;
const MAX_KV_CHUNK_BYTES = 1600;
const MAX_KV_CHUNKS = 96;
const MAX_CACHE_SERIALIZED_BYTES = MAX_KV_CHUNK_BYTES * MAX_KV_CHUNKS - 1024;

export const sharedDrawingsIdempotencyStore = createScopedFieldOpsIdempotencyStore();

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
  }
  return bytes;
}

function splitUtf8IntoChunks(value: string, maxBytes = MAX_KV_CHUNK_BYTES): string[] {
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    const chBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (current.length > 0 && currentBytes + chBytes > maxBytes) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0 || chunks.length === 0) {
    chunks.push(current);
  }
  return chunks;
}

interface KvChunkMeta {
  gen: number;
  count: number;
}

function createKvChunkedStore(kv: KeyValue, baseKey: string) {
  const metaKey = `${baseKey}.meta`;
  const stageKey = `${baseKey}.stage`;
  const chunkKey = (gen: number, index: number) => `${baseKey}.g${gen}.c${index}`;
  const legacyChunkKey = (index: number) => `${baseKey}.c${index}`;

  async function readRecord(key: string): Promise<KvChunkMeta | null> {
    const raw = await kv.get(key);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { gen?: unknown; count?: unknown };
      if (typeof parsed.count !== 'number' || !Number.isInteger(parsed.count) || parsed.count <= 0) {
        return null;
      }
      const gen =
        typeof parsed.gen === 'number' && Number.isInteger(parsed.gen) && parsed.gen >= 0
          ? parsed.gen
          : 0;
      return { gen, count: Math.min(parsed.count, MAX_KV_CHUNKS) };
    } catch {
      return null;
    }
  }

  async function deleteChunks(gen: number, count: number): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      const key = gen === 0 ? legacyChunkKey(i) : chunkKey(gen, i);
      await kv.remove(key).catch(() => undefined);
    }
  }

  async function cleanupStaleStage(activeMeta: KvChunkMeta | null): Promise<number> {
    const stage = await readRecord(stageKey);
    if (!stage) return 0;
    if (!activeMeta || stage.gen !== activeMeta.gen) {
      await deleteChunks(stage.gen, stage.count);
    }
    await kv.remove(stageKey).catch(() => undefined);
    return stage.gen;
  }

  return {
    async get(): Promise<string | null> {
      const meta = await readRecord(metaKey);
      if (!meta) return null;
      const parts: string[] = [];
      for (let i = 0; i < meta.count; i += 1) {
        const key = meta.gen === 0 ? legacyChunkKey(i) : chunkKey(meta.gen, i);
        const chunk = await kv.get(key);
        if (chunk === null) return null;
        parts.push(chunk);
      }
      return parts.join('');
    },
    async set(value: string): Promise<void> {
      const chunks = splitUtf8IntoChunks(value, MAX_KV_CHUNK_BYTES);
      if (chunks.length > MAX_KV_CHUNKS) {
        throw new Error('DRAWINGS_STORAGE_LIMIT_EXCEEDED');
      }
      const prevMeta = await readRecord(metaKey);
      const staleStageGen = await cleanupStaleStage(prevMeta);
      const nextGen = Math.max(prevMeta?.gen ?? 0, staleStageGen) + 1;
      const stagePayload = JSON.stringify({ gen: nextGen, count: chunks.length });
      try {
        await kv.set(stageKey, stagePayload);
        for (let i = 0; i < chunks.length; i += 1) {
          await kv.set(chunkKey(nextGen, i), chunks[i] ?? '');
        }
        await kv.set(metaKey, stagePayload);
      } catch (err) {
        await deleteChunks(nextGen, chunks.length);
        await kv.remove(stageKey).catch(() => undefined);
        throw err;
      }
      await kv.remove(stageKey).catch(() => undefined);
      if (prevMeta && prevMeta.gen !== nextGen) {
        await deleteChunks(prevMeta.gen, prevMeta.count);
      }
    },
    async remove(): Promise<void> {
      const prevMeta = await readRecord(metaKey);
      const prevStage = await readRecord(stageKey);
      await kv.remove(metaKey).catch(() => undefined);
      await kv.remove(stageKey).catch(() => undefined);
      if (prevMeta) {
        await deleteChunks(prevMeta.gen, prevMeta.count);
      }
      if (prevStage && (!prevMeta || prevStage.gen !== prevMeta.gen)) {
        await deleteChunks(prevStage.gen, prevStage.count);
      }
      for (let i = 0; i < 4; i += 1) {
        await kv.remove(legacyChunkKey(i)).catch(() => undefined);
      }
    },
  };
}

export interface CachedProjectDrawingsSnapshot {
  projectId: string;
  items: DrawingView[];
  summary: DrawingSummary;
  canManage: boolean;
  savedAt: number;
  truncated?: boolean;
}

export interface CachedDrawingDetailSnapshot {
  projectId: string;
  drawing: DrawingView;
  revisions: DrawingRevisionItem[];
  canManage: boolean;
  savedAt: number;
}

interface DrawingsCacheEnvelope {
  v: typeof DRAWINGS_CACHE_VERSION;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  projects: Record<string, CachedProjectDrawingsSnapshot>;
  details: Record<string, CachedDrawingDetailSnapshot>;
}

export interface TeamworkDrawingsCache {
  epoch(): number;
  loadProject(
    scope: TeamworkQueueScope,
    projectId: string,
  ): Promise<CachedProjectDrawingsSnapshot | null>;
  saveProject(
    scope: TeamworkQueueScope,
    snapshot: CachedProjectDrawingsSnapshot,
    options?: { expectedEpoch?: number },
  ): Promise<void>;
  loadDetail(
    scope: TeamworkQueueScope,
    projectId: string,
    drawingId: string,
  ): Promise<CachedDrawingDetailSnapshot | null>;
  saveDetail(
    scope: TeamworkQueueScope,
    snapshot: CachedDrawingDetailSnapshot,
    options?: { expectedEpoch?: number },
  ): Promise<void>;
  evictDrawing(scope: TeamworkQueueScope, projectId: string, drawingId: string): Promise<void>;
  evictProject(scope: TeamworkQueueScope, projectId: string): Promise<void>;
  clear(): Promise<void>;
  wipe(): Promise<void>;
}

function normalizeScope(scope: TeamworkQueueScope): TeamworkQueueScope | null {
  const origin = normalizeServerUrl(scope.serverUrl);
  if (!origin || !isValidUuid(scope.orgId) || !isValidOrgSlug(scope.orgSlug) || !scope.userId.trim()) {
    return null;
  }
  return {
    serverUrl: origin,
    orgId: scope.orgId.toLowerCase(),
    orgSlug: scope.orgSlug.trim().toLowerCase(),
    userId: scope.userId.trim(),
  };
}

function envelopeMatchesScope(
  env: DrawingsCacheEnvelope,
  scope: TeamworkQueueScope,
): boolean {
  return (
    env.v === DRAWINGS_CACHE_VERSION &&
    env.serverUrl === scope.serverUrl &&
    env.orgId === scope.orgId &&
    env.orgSlug === scope.orgSlug &&
    env.userId === scope.userId
  );
}

function detailCacheKey(projectId: string, drawingId: string): string {
  return `${projectId.toLowerCase()}:${drawingId.toLowerCase()}`;
}

function sanitizeCachedRevision(rev: DrawingRevisionItem, compact = false): DrawingRevisionItem {
  const noteCap = compact ? 120 : 600;
  return {
    id: rev.id,
    projectId: rev.projectId,
    drawingId: rev.drawingId,
    revisionCode: rev.revisionCode.slice(0, MAX_DRAWING_REVISION_CODE_LEN),
    status: rev.status,
    isCurrent: Boolean(rev.isCurrent),
    filename: rev.filename.slice(0, 255),
    mimeType: rev.mimeType,
    byteSize: rev.byteSize,
    sha256: rev.sha256,
    changeSummary: rev.changeSummary.slice(0, noteCap),
    reviewNote: rev.reviewNote.slice(0, noteCap),
    approvedBy: rev.approvedBy,
    approvedByName: rev.approvedByName,
    approvedAt: rev.approvedAt,
    supersededAt: rev.supersededAt,
    createdBy: rev.createdBy,
    createdByName: rev.createdByName,
    createdAt: rev.createdAt,
    updatedAt: rev.updatedAt,
  };
}

function sanitizeCachedDrawing(item: DrawingView, compact = false): DrawingView {
  const descCap = compact ? 160 : 600;
  return {
    id: item.id,
    projectId: item.projectId,
    drawingNumber: item.drawingNumber.slice(0, MAX_DRAWING_NUMBER_LEN),
    title: item.title.slice(0, MAX_DRAWING_TITLE_LEN),
    discipline: item.discipline,
    sheetSize: item.sheetSize.slice(0, MAX_DRAWING_SHEET_SIZE_LEN),
    scaleLabel: item.scaleLabel.slice(0, MAX_DRAWING_SCALE_LEN),
    description: item.description.slice(0, descCap),
    status: item.status,
    portalVisible: Boolean(item.portalVisible),
    revisionCount: item.revisionCount,
    currentRevision: item.currentRevision
      ? sanitizeCachedRevision(item.currentRevision, compact)
      : null,
    latestRevision: item.latestRevision
      ? sanitizeCachedRevision(item.latestRevision, compact)
      : null,
    createdBy: item.createdBy,
    createdByName: item.createdByName,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function pruneCacheEnvelope(env: DrawingsCacheEnvelope): DrawingsCacheEnvelope {
  const projectEntries = Object.entries(env.projects)
    .sort((a, b) => b[1].savedAt - a[1].savedAt)
    .slice(0, MAX_CACHED_PROJECTS);
  const keptProjects: Record<string, CachedProjectDrawingsSnapshot> = {};
  for (const [pId, snap] of projectEntries) {
    const trimmed = snap.items.length > MAX_CACHED_DRAWINGS_PER_PROJECT;
    keptProjects[pId] = {
      ...snap,
      items: snap.items
        .slice(0, MAX_CACHED_DRAWINGS_PER_PROJECT)
        .map((it) => sanitizeCachedDrawing(it, true)),
      ...(trimmed || snap.truncated ? { truncated: true } : {}),
    };
  }
  const detailEntries = Object.entries(env.details)
    .filter(([, det]) => Boolean(keptProjects[det.projectId.toLowerCase()]))
    .sort((a, b) => b[1].savedAt - a[1].savedAt)
    .slice(0, MAX_CACHED_DETAILS_PER_PROJECT);
  const keptDetails: Record<string, CachedDrawingDetailSnapshot> = {};
  for (const [key, det] of detailEntries) {
    keptDetails[key] = {
      ...det,
      drawing: sanitizeCachedDrawing(det.drawing, false),
      revisions: det.revisions
        .slice(0, MAX_CACHED_REVISIONS_PER_DRAWING)
        .map((r) => sanitizeCachedRevision(r, false)),
    };
  }
  const next: DrawingsCacheEnvelope = {
    ...env,
    projects: keptProjects,
    details: keptDetails,
  };
  let serialized = JSON.stringify(next);
  while (utf8ByteLength(serialized) > MAX_CACHE_SERIALIZED_BYTES) {
    const detKeys = Object.keys(next.details).sort(
      (a, b) => (next.details[a]?.savedAt ?? 0) - (next.details[b]?.savedAt ?? 0),
    );
    if (detKeys.length > 0 && detKeys[0]) {
      delete next.details[detKeys[0]];
      serialized = JSON.stringify(next);
      continue;
    }
    const projKeys = Object.keys(next.projects).sort(
      (a, b) => (next.projects[a]?.savedAt ?? 0) - (next.projects[b]?.savedAt ?? 0),
    );
    if (projKeys.length > 1 && projKeys[0]) {
      delete next.projects[projKeys[0]];
      serialized = JSON.stringify(next);
      continue;
    }
    // Last resort: progressively trim items of the sole remaining project so it always fits
    // under UTF-8 storage limits and marks truncated=true rather than failing & leaving stale data.
    const soleKey = projKeys[0];
    const soleSnap = soleKey ? next.projects[soleKey] : undefined;
    if (soleKey && soleSnap && soleSnap.items.length > 1) {
      const nextCount = Math.max(1, Math.floor(soleSnap.items.length * 0.75));
      next.projects[soleKey] = {
        ...soleSnap,
        items: soleSnap.items.slice(0, nextCount),
        truncated: true,
      };
      serialized = JSON.stringify(next);
      continue;
    }
    break;
  }
  return next;
}

export function createTeamworkDrawingsCache(kv: KeyValue): TeamworkDrawingsCache {
  const chunked = createKvChunkedStore(kv, DRAWINGS_CACHE_KEY);
  let writeEpoch = 0;
  let mutex: Promise<void> = Promise.resolve();

  function withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = mutex.then(fn, fn);
    mutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function readEnvelope(scope: TeamworkQueueScope): Promise<DrawingsCacheEnvelope | null> {
    const raw = await chunked.get();
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      const env = parsed as DrawingsCacheEnvelope;
      if (!envelopeMatchesScope(env, scope)) {
        return null;
      }
      return {
        v: DRAWINGS_CACHE_VERSION,
        serverUrl: env.serverUrl,
        orgId: env.orgId,
        orgSlug: env.orgSlug,
        userId: env.userId,
        projects: env.projects && typeof env.projects === 'object' ? { ...env.projects } : {},
        details: env.details && typeof env.details === 'object' ? { ...env.details } : {},
      };
    } catch {
      return null;
    }
  }

  async function writeEnvelopeLocked(
    env: DrawingsCacheEnvelope,
    expectedEpoch?: number,
    fallbackEvictProjectId?: string,
  ): Promise<void> {
    if (expectedEpoch !== undefined && expectedEpoch !== writeEpoch) return;
    const pruned = pruneCacheEnvelope(env);
    if (expectedEpoch !== undefined && expectedEpoch !== writeEpoch) return;
    try {
      await chunked.set(JSON.stringify(pruned));
    } catch {
      // Never leave an outdated superseded snapshot behind when a fresh write cannot fit.
      if (fallbackEvictProjectId) {
        delete env.projects[fallbackEvictProjectId];
        for (const k of Object.keys(env.details)) {
          if (k.startsWith(`${fallbackEvictProjectId}:`)) {
            delete env.details[k];
          }
        }
        try {
          await chunked.set(JSON.stringify(pruneCacheEnvelope(env)));
        } catch {
          await chunked.remove().catch(() => undefined);
        }
      } else {
        await chunked.remove().catch(() => undefined);
      }
    }
  }

  return {
    epoch: () => writeEpoch,
    async loadProject(rawScope, projectId) {
      const scope = normalizeScope(rawScope);
      if (!scope || !isValidUuid(projectId)) return null;
      return withLock(async () => {
        const env = await readEnvelope(scope);
        return env?.projects[projectId.toLowerCase()] ?? null;
      });
    },
    async saveProject(rawScope, snapshot, options) {
      const scope = normalizeScope(rawScope);
      if (!scope || !isValidUuid(snapshot.projectId)) return;
      const expectedEpoch = options?.expectedEpoch ?? writeEpoch;
      await withLock(async () => {
        if (expectedEpoch !== writeEpoch) return;
        const existing = await readEnvelope(scope);
        const env: DrawingsCacheEnvelope = existing ?? {
          v: DRAWINGS_CACHE_VERSION,
          serverUrl: scope.serverUrl,
          orgId: scope.orgId,
          orgSlug: scope.orgSlug,
          userId: scope.userId,
          projects: {},
          details: {},
        };
        const key = snapshot.projectId.toLowerCase();
        // Drop any cached drawing detail whose register entry has a newer updatedAt or changed
        // IFC/revision metadata (checked against ALL incoming items before the 120-item trim)
        // so offline detail view never displays a superseded revision as the official IFC.
        for (const incoming of snapshot.items) {
          const dKey = detailCacheKey(key, incoming.id);
          const cachedDetail = env.details[dKey];
          if (!cachedDetail) continue;
          const incomingMs = Date.parse(incoming.updatedAt);
          const cachedMs = Date.parse(cachedDetail.drawing.updatedAt);
          const isNewerTimestamp =
            Number.isFinite(incomingMs) && Number.isFinite(cachedMs)
              ? incomingMs > cachedMs
              : incoming.updatedAt !== cachedDetail.drawing.updatedAt;
          const currentRevChanged =
            (incoming.currentRevision?.id ?? null) !==
              (cachedDetail.drawing.currentRevision?.id ?? null) ||
            (incoming.currentRevision?.status ?? null) !==
              (cachedDetail.drawing.currentRevision?.status ?? null) ||
            incoming.revisionCount !== cachedDetail.drawing.revisionCount ||
            incoming.status !== cachedDetail.drawing.status;
          if (isNewerTimestamp || currentRevChanged) {
            delete env.details[dKey];
          }
        }
        const trimmed = snapshot.items.length > MAX_CACHED_DRAWINGS_PER_PROJECT;
        env.projects[key] = {
          projectId: key,
          items: snapshot.items
            .slice(0, MAX_CACHED_DRAWINGS_PER_PROJECT)
            .map((it) => sanitizeCachedDrawing(it, true)),
          summary: snapshot.summary,
          canManage: Boolean(snapshot.canManage),
          savedAt: snapshot.savedAt,
          ...(trimmed || snapshot.truncated ? { truncated: true } : {}),
        };
        await writeEnvelopeLocked(env, expectedEpoch, key);
      });
    },
    async loadDetail(rawScope, projectId, drawingId) {
      const scope = normalizeScope(rawScope);
      if (!scope || !isValidUuid(projectId) || !isValidUuid(drawingId)) return null;
      return withLock(async () => {
        const env = await readEnvelope(scope);
        return env?.details[detailCacheKey(projectId, drawingId)] ?? null;
      });
    },
    async saveDetail(rawScope, snapshot, options) {
      const scope = normalizeScope(rawScope);
      if (!scope || !isValidUuid(snapshot.projectId) || !isValidUuid(snapshot.drawing.id)) return;
      const expectedEpoch = options?.expectedEpoch ?? writeEpoch;
      await withLock(async () => {
        if (expectedEpoch !== writeEpoch) return;
        const existing = await readEnvelope(scope);
        const env: DrawingsCacheEnvelope = existing ?? {
          v: DRAWINGS_CACHE_VERSION,
          serverUrl: scope.serverUrl,
          orgId: scope.orgId,
          orgSlug: scope.orgSlug,
          userId: scope.userId,
          projects: {},
          details: {},
        };
        const pKey = snapshot.projectId.toLowerCase();
        const dKey = detailCacheKey(pKey, snapshot.drawing.id);
        env.details[dKey] = {
          projectId: pKey,
          drawing: sanitizeCachedDrawing(snapshot.drawing, false),
          revisions: snapshot.revisions
            .slice(0, MAX_CACHED_REVISIONS_PER_DRAWING)
            .map((r) => sanitizeCachedRevision(r, false)),
          canManage: Boolean(snapshot.canManage),
          savedAt: snapshot.savedAt,
        };
        const existingProject = env.projects[pKey];
        if (existingProject) {
          const idx = existingProject.items.findIndex((it) => it.id === snapshot.drawing.id);
          const updatedItem = sanitizeCachedDrawing(snapshot.drawing, true);
          if (idx >= 0) {
            existingProject.items = existingProject.items.map((it, i) =>
              i === idx ? updatedItem : it,
            );
          }
        }
        await writeEnvelopeLocked(env, expectedEpoch);
      });
    },
    async evictDrawing(rawScope, projectId, drawingId) {
      const scope = normalizeScope(rawScope);
      if (!scope || !isValidUuid(projectId) || !isValidUuid(drawingId)) return;
      await withLock(async () => {
        const env = await readEnvelope(scope);
        if (!env) return;
        const pKey = projectId.toLowerCase();
        delete env.details[detailCacheKey(pKey, drawingId)];
        if (env.projects[pKey]) {
          env.projects[pKey] = {
            ...env.projects[pKey],
            items: env.projects[pKey].items.filter((it) => it.id !== drawingId),
          };
        }
        await writeEnvelopeLocked(env, writeEpoch);
      });
    },
    async evictProject(rawScope, projectId) {
      const scope = normalizeScope(rawScope);
      if (!scope || !isValidUuid(projectId)) return;
      await withLock(async () => {
        const env = await readEnvelope(scope);
        if (!env) return;
        const pKey = projectId.toLowerCase();
        delete env.projects[pKey];
        for (const k of Object.keys(env.details)) {
          if (k.startsWith(`${pKey}:`)) {
            delete env.details[k];
          }
        }
        await writeEnvelopeLocked(env, writeEpoch);
      });
    },
    async clear() {
      writeEpoch += 1;
      await withLock(async () => {
        writeEpoch += 1;
        await chunked.remove();
      });
    },
    async wipe() {
      writeEpoch += 1;
      await withLock(async () => {
        writeEpoch += 1;
        await chunked.remove();
      });
    },
  };
}

// ============================================================================
// Encrypted Offline Field Upload & Action Queue (retry/backoff, strict wipe)
// ============================================================================

const DRAWINGS_QUEUE_KEY = 'ludy.teamwork.drawings.queue.v1';
const DRAWINGS_QUEUE_VERSION = 1 as const;
export const MAX_QUEUED_DRAWINGS = 20;
export const MAX_QUEUED_DRAWING_REVISIONS = 30;
export const MAX_QUEUED_DRAWING_ACTIONS = 30;
export const DRAWINGS_QUEUE_MAX_ATTEMPTS = 5;
export const DRAWINGS_IDEMPOTENCY_WINDOW_MS = 6 * 24 * 60 * 60 * 1000;

export type QueuedDrawingItemStatus = 'pending' | 'uploading' | 'failed';

export interface QueuedDrawingCreate {
  localId: string;
  projectId: string;
  drawingNumber: string;
  title: string;
  discipline: DrawingDiscipline;
  sheetSize: string;
  scaleLabel: string;
  description: string;
  portalVisible: boolean;
  idempotencyKey: string;
  status: QueuedDrawingItemStatus;
  attempts: number;
  nextRetryAt: number | null;
  lastErrorCode: string | null;
  lastError: string | null;
  retryable: boolean;
  outcomeUnknown: boolean;
  createdAt: number;
}

export interface QueuedDrawingRevisionUpload {
  localId: string;
  clientUploadToken?: string;
  projectId: string;
  drawingId: string;
  drawingNumber: string;
  revisionCode: string;
  revisionStatus: DrawingRevisionCreateStatus;
  changeSummary: string;
  reviewNote: string;
  localUri: string;
  filename: string;
  mimeType: DrawingRevisionAllowedMime;
  sizeBytes: number;
  sha256: string | null;
  status: QueuedDrawingItemStatus;
  attempts: number;
  nextRetryAt: number | null;
  lastErrorCode: string | null;
  lastError: string | null;
  retryable: boolean;
  outcomeUnknown?: boolean;
  createdAt: number;
}

export interface QueuedDrawingAction {
  localId: string;
  projectId: string;
  drawingId: string;
  drawingNumber: string;
  revisionId: string;
  revisionCode: string;
  kind: 'approve_ifc' | 'supersede';
  reviewNote: string;
  expectedUpdatedAt: string | null;
  expectedCurrentRevisionId?: string | null;
  idempotencyKey: string;
  status: QueuedDrawingItemStatus;
  attempts: number;
  nextRetryAt: number | null;
  lastErrorCode: string | null;
  lastError: string | null;
  retryable: boolean;
  outcomeUnknown: boolean;
  createdAt: number;
}

export interface DrawingsQueueState {
  drawings: QueuedDrawingCreate[];
  revisions: QueuedDrawingRevisionUpload[];
  actions: QueuedDrawingAction[];
}

interface DrawingsQueueEnvelope {
  v: typeof DRAWINGS_QUEUE_VERSION;
  serverUrl: string;
  orgId: string;
  orgSlug: string;
  userId: string;
  state: DrawingsQueueState;
}

export function emptyDrawingsQueueState(): DrawingsQueueState {
  return { drawings: [], revisions: [], actions: [] };
}

export function countDrawingsQueueItems(state: DrawingsQueueState): number {
  return state.drawings.length + state.revisions.length + state.actions.length;
}

export function countDrawingsQueueItemsForProject(
  state: DrawingsQueueState,
  projectId: string,
): number {
  const p = projectId.toLowerCase();
  return (
    state.drawings.filter((d) => d.projectId.toLowerCase() === p).length +
    state.revisions.filter((r) => r.projectId.toLowerCase() === p).length +
    state.actions.filter((a) => a.projectId.toLowerCase() === p).length
  );
}

export function computeDrawingsRetryDelayMs(attempts: number): number {
  const clamped = Math.max(1, Math.min(attempts, DRAWINGS_QUEUE_MAX_ATTEMPTS));
  const table = [5_000, 15_000, 45_000, 120_000, 300_000] as const;
  return table[clamped - 1] ?? 300_000;
}

export function isQueuedDrawingOpAutoRetryEligible(
  item: Pick<
    QueuedDrawingCreate | QueuedDrawingAction,
    'status' | 'retryable' | 'attempts' | 'outcomeUnknown' | 'createdAt'
  >,
  nowMs = Date.now(),
): boolean {
  if (!item.retryable) return false;
  if (item.attempts >= DRAWINGS_QUEUE_MAX_ATTEMPTS) return false;
  if (item.outcomeUnknown && nowMs - item.createdAt > DRAWINGS_IDEMPOTENCY_WINDOW_MS) {
    return false;
  }
  return item.status === 'pending' || item.status === 'uploading';
}

export function isQueuedDrawingRevisionAutoRetryEligible(
  item: Pick<QueuedDrawingRevisionUpload, 'status' | 'retryable' | 'attempts'>,
): boolean {
  if (!item.retryable) return false;
  if (item.attempts >= DRAWINGS_QUEUE_MAX_ATTEMPTS) return false;
  return item.status === 'pending' || item.status === 'uploading';
}

export function computeNextDrawingsQueueRetryAt(
  state: DrawingsQueueState,
  options?: { projectId?: string | null; nowMs?: number },
): { eligibleNow: boolean; earliestRetryAt: number | null } {
  const nowMs = options?.nowMs ?? Date.now();
  const projectFilter = options?.projectId ? options.projectId.toLowerCase() : null;
  let earliestRetryAt: number | null = null;

  for (const d of state.drawings) {
    if (projectFilter && d.projectId.toLowerCase() !== projectFilter) continue;
    if (!isQueuedDrawingOpAutoRetryEligible(d, nowMs)) continue;
    if (d.nextRetryAt === null || d.nextRetryAt <= nowMs) {
      return { eligibleNow: true, earliestRetryAt: null };
    }
    if (earliestRetryAt === null || d.nextRetryAt < earliestRetryAt) {
      earliestRetryAt = d.nextRetryAt;
    }
  }
  for (const r of state.revisions) {
    if (projectFilter && r.projectId.toLowerCase() !== projectFilter) continue;
    if (!isQueuedDrawingRevisionAutoRetryEligible(r)) continue;
    if (r.nextRetryAt === null || r.nextRetryAt <= nowMs) {
      return { eligibleNow: true, earliestRetryAt: null };
    }
    if (earliestRetryAt === null || r.nextRetryAt < earliestRetryAt) {
      earliestRetryAt = r.nextRetryAt;
    }
  }
  for (const a of state.actions) {
    if (projectFilter && a.projectId.toLowerCase() !== projectFilter) continue;
    if (!isQueuedDrawingOpAutoRetryEligible(a, nowMs)) continue;
    if (a.nextRetryAt === null || a.nextRetryAt <= nowMs) {
      return { eligibleNow: true, earliestRetryAt: null };
    }
    if (earliestRetryAt === null || a.nextRetryAt < earliestRetryAt) {
      earliestRetryAt = a.nextRetryAt;
    }
  }
  return { eligibleNow: false, earliestRetryAt };
}

export interface SyncDrawingPendingReviewOptions {
  /** Exact count of `in_review` revisions on the previous drawing version, when known. */
  existingPendingReviewCount?: number;
  /** Exact count of `in_review` revisions on the updated drawing version, when known. */
  updatedPendingReviewCount?: number;
  /** Full revision list for the updated drawing, used to compute the exact `in_review` count. */
  updatedRevisions?: readonly Pick<DrawingRevisionItem, 'status'>[];
}

export function countPendingReviewRevisions(
  revisions: readonly Pick<DrawingRevisionItem, 'status'>[],
): number {
  let count = 0;
  for (const rev of revisions) {
    if (rev.status === 'in_review') count += 1;
  }
  return count;
}

function normalizeOptionalCount(value: number | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.trunc(value));
}

function exactPendingReviewCountFromDrawing(drawing: DrawingView): number | null {
  if (drawing.revisionCount === 0) return 0;
  const current = drawing.currentRevision;
  const latest = drawing.latestRevision;
  if (drawing.revisionCount === 1) {
    const only = latest ?? current;
    if (!only) return null;
    return only.status === 'in_review' ? 1 : 0;
  }
  if (drawing.revisionCount === 2 && current && latest && current.id !== latest.id) {
    return (current.status === 'in_review' ? 1 : 0) + (latest.status === 'in_review' ? 1 : 0);
  }
  return null;
}

export function hasExactPendingReviewCount(drawing: DrawingView): boolean {
  return exactPendingReviewCountFromDrawing(drawing) !== null;
}

/**
 * Returns a single `${drawingId}:${updatedAt}` reconciliation key when an older list response
 * is merged with a fresher detail and the older list item has hidden non-head revisions whose
 * `in_review` count cannot be proven from `DrawingView` alone.
 */
export function findAmbiguousMergedDrawingKey(
  rawItems: readonly DrawingView[],
  fresherByDrawingId: ReadonlyMap<string, DrawingView>,
  alreadyReconciledKeys: ReadonlySet<string>,
): string | null {
  for (const candidate of rawItems) {
    const fresher = fresherByDrawingId.get(candidate.id);
    if (!fresher) continue;
    const fresherMs = Date.parse(fresher.updatedAt);
    const candidateMs = Date.parse(candidate.updatedAt);
    if (
      Number.isFinite(fresherMs) &&
      Number.isFinite(candidateMs) &&
      fresherMs > candidateMs &&
      !hasExactPendingReviewCount(candidate)
    ) {
      const key = `${fresher.id}:${fresher.updatedAt}`;
      if (!alreadyReconciledKeys.has(key)) return key;
    }
  }
  return null;
}

/**
 * Determines whether opening/refreshing a drawing detail should trigger a background list reload
 * so register badges and the authoritative server `pendingReviewRevisions` summary stay current.
 */
export function shouldReloadListAfterDrawingDetail(
  prevItem: DrawingView | undefined,
  nextDrawing: DrawingView,
  prevPendingCount: number | undefined,
  nextPendingCount: number,
): boolean {
  if (!prevItem) return false;
  if (
    (prevItem.currentRevision?.id ?? null) !== (nextDrawing.currentRevision?.id ?? null) ||
    (prevItem.latestRevision?.id ?? null) !== (nextDrawing.latestRevision?.id ?? null) ||
    (prevItem.latestRevision?.status ?? null) !== (nextDrawing.latestRevision?.status ?? null) ||
    prevItem.revisionCount !== nextDrawing.revisionCount ||
    prevItem.status !== nextDrawing.status ||
    prevItem.portalVisible !== nextDrawing.portalVisible
  ) {
    return true;
  }
  if (prevPendingCount !== undefined && prevPendingCount !== nextPendingCount) {
    return true;
  }
  return (
    prevPendingCount === undefined &&
    prevItem.updatedAt !== nextDrawing.updatedAt &&
    (prevItem.revisionCount >= 2 || nextDrawing.revisionCount >= 2)
  );
}

function computePendingReviewDelta(
  existing: DrawingView,
  updated: DrawingView,
  options?: SyncDrawingPendingReviewOptions,
): number {
  const existingExact =
    normalizeOptionalCount(options?.existingPendingReviewCount) ??
    exactPendingReviewCountFromDrawing(existing);
  const updatedExact =
    normalizeOptionalCount(options?.updatedPendingReviewCount) ??
    (options?.updatedRevisions !== undefined
      ? countPendingReviewRevisions(options.updatedRevisions)
      : exactPendingReviewCountFromDrawing(updated));

  if (existingExact !== null && updatedExact !== null) {
    return updatedExact - existingExact;
  }

  const prevLatest = existing.latestRevision;
  const nextLatest = updated.latestRevision;
  const prevLatestPending = prevLatest?.status === 'in_review' ? 1 : 0;
  const nextLatestPending = nextLatest?.status === 'in_review' ? 1 : 0;

  // Same head revision: count transitions on that revision (e.g., in_review -> approved_ifc,
  // draft -> in_review, in_review -> superseded).
  if ((prevLatest?.id ?? null) === (nextLatest?.id ?? null)) {
    return nextLatestPending - prevLatestPending;
  }

  // Head revision changed because a revision was added on top: existing revisions keep their
  // review status on the server (approving a new revision only supersedes the prior IFC row).
  if (updated.revisionCount > existing.revisionCount) {
    return nextLatestPending;
  }

  // Head revision changed because the head revision was removed.
  // Non-head deletions cannot be observed from DrawingView alone without exact counts;
  // ProjectDrawingsSheet reconciles those via list reload when revisionCount changes.
  if (updated.revisionCount < existing.revisionCount) {
    return -prevLatestPending;
  }

  // Same revision count but different head revision (e.g., delete + add between polls).
  return nextLatestPending - prevLatestPending;
}

export function syncDrawingInSnapshot(
  prev: CachedProjectDrawingsSnapshot | null,
  updated: DrawingView,
  options?: SyncDrawingPendingReviewOptions,
): CachedProjectDrawingsSnapshot | null {
  if (!prev || prev.projectId.toLowerCase() !== updated.projectId.toLowerCase()) {
    return prev;
  }
  const idx = prev.items.findIndex((it) => it.id === updated.id);
  if (idx < 0) return prev;
  const existing = prev.items[idx]!;
  const incomingMs = Date.parse(updated.updatedAt);
  const existingMs = Date.parse(existing.updatedAt);
  if (Number.isFinite(incomingMs) && Number.isFinite(existingMs) && incomingMs < existingMs) {
    return prev;
  }

  const nextItems = prev.items.map((it, i) => (i === idx ? updated : it));

  const wasActive = existing.status === 'active';
  const isActive = updated.status === 'active';
  const activeDelta = (isActive ? 1 : 0) - (wasActive ? 1 : 0);
  const archivedDelta =
    (updated.status === 'archived' ? 1 : 0) - (existing.status === 'archived' ? 1 : 0);
  const hadIfc = wasActive && existing.currentRevision !== null;
  const hasIfc = isActive && updated.currentRevision !== null;
  const ifcDelta = (hasIfc ? 1 : 0) - (hadIfc ? 1 : 0);
  const hadPortal = wasActive && existing.portalVisible;
  const hasPortal = isActive && updated.portalVisible;
  const portalDelta = (hasPortal ? 1 : 0) - (hadPortal ? 1 : 0);
  const revCountDelta = updated.revisionCount - existing.revisionCount;
  const pendingReviewDelta = computePendingReviewDelta(existing, updated, options);

  const activeDrawings = Math.max(0, prev.summary.activeDrawings + activeDelta);
  const archivedDrawings = Math.max(0, prev.summary.archivedDrawings + archivedDelta);
  const withCurrentIfc = Math.max(
    0,
    Math.min(activeDrawings, prev.summary.withCurrentIfc + ifcDelta),
  );
  const missingIfc = Math.max(0, activeDrawings - withCurrentIfc);
  const portalVisibleCount = Math.max(
    0,
    Math.min(activeDrawings, prev.summary.portalVisibleCount + portalDelta),
  );
  const totalRevisions = Math.max(0, prev.summary.totalRevisions + revCountDelta);
  const pendingReviewRevisions = Math.max(
    0,
    Math.min(totalRevisions, prev.summary.pendingReviewRevisions + pendingReviewDelta),
  );

  return {
    ...prev,
    items: nextItems,
    summary: {
      ...prev.summary,
      activeDrawings,
      archivedDrawings,
      withCurrentIfc,
      missingIfc,
      portalVisibleCount,
      totalRevisions,
      pendingReviewRevisions,
    },
  };
}

/**
 * Prevents an older concurrent list response from rolling back drawings that were already
 * refreshed from a newer live detail response.
 */
export function mergeNewerDrawingsIntoSnapshot(
  incoming: CachedProjectDrawingsSnapshot,
  fresherByDrawingId: ReadonlyMap<string, DrawingView>,
  fresherPendingReviewCounts?: ReadonlyMap<string, { updatedAt: string; count: number }>,
): CachedProjectDrawingsSnapshot {
  let merged = incoming;
  for (const fresher of fresherByDrawingId.values()) {
    if (fresher.projectId.toLowerCase() !== incoming.projectId.toLowerCase()) continue;
    const idx = merged.items.findIndex((it) => it.id === fresher.id);
    if (idx < 0) continue;
    const candidate = merged.items[idx]!;
    const fresherMs = Date.parse(fresher.updatedAt);
    const candidateMs = Date.parse(candidate.updatedAt);
    if (Number.isFinite(fresherMs) && Number.isFinite(candidateMs) && fresherMs > candidateMs) {
      const pendingEntry = fresherPendingReviewCounts?.get(fresher.id);
      const updatedPendingReviewCount =
        pendingEntry && pendingEntry.updatedAt === fresher.updatedAt
          ? pendingEntry.count
          : undefined;
      merged =
        syncDrawingInSnapshot(
          merged,
          fresher,
          updatedPendingReviewCount !== undefined ? { updatedPendingReviewCount } : undefined,
        ) ?? merged;
    }
  }
  return merged;
}

export function shouldApplyCachedDrawingDetail(
  current: { drawingId: string | null; source: 'none' | 'cache' | 'live' },
  targetDrawingId: string,
): boolean {
  return !(current.drawingId === targetDrawingId && current.source === 'live');
}

export function shouldApplyCachedProjectList(
  current: { projectId: string | null; source: 'none' | 'cache' | 'live' },
  targetProjectId: string,
): boolean {
  return !(
    current.source === 'live' &&
    current.projectId !== null &&
    current.projectId.toLowerCase() === targetProjectId.toLowerCase()
  );
}

export function computeDrawingsFlushCooldownMs(
  stoppedReason: DrawingsFlushStoppedReason,
): number {
  if (stoppedReason === 'busy') return 2_000;
  if (stoppedReason === 'offline' || stoppedReason === 'storage_error') return 10_000;
  return 0;
}

const REVISION_RECONCILE_WINDOW_MS = 120_000;
const REVISION_METADATA_STRIP_OVERHEAD_BYTES = 64;

/**
 * Matches a queued revision upload against an existing server revision after a
 * PROJECT_DRAWING_REVISION_CODE_TAKEN conflict.
 * - PDFs are stored verbatim by the server, so an exact SHA-256 match is required.
 * - Raster images (JPEG/PNG/WebP) have EXIF/metadata stripped server-side before hashing,
 *   so raw and server hashes legitimately differ; when a prior send had an unknown outcome
 *   (`outcomeUnknown === true`), we verify exact identity across revision code, authenticated
 *   uploader (`createdBy === userId`), sanitized filename, MIME type, status, changeSummary,
 *   reviewNote, bounded post-strip byte size, and creation-time window.
 */
export function matchesReconciledServerRevision(
  item: Pick<
    QueuedDrawingRevisionUpload,
    | 'revisionCode'
    | 'revisionStatus'
    | 'filename'
    | 'mimeType'
    | 'sizeBytes'
    | 'sha256'
    | 'changeSummary'
    | 'reviewNote'
    | 'outcomeUnknown'
    | 'createdAt'
  >,
  serverRevision: Pick<
    DrawingRevisionItem,
    | 'revisionCode'
    | 'status'
    | 'filename'
    | 'mimeType'
    | 'byteSize'
    | 'sha256'
    | 'changeSummary'
    | 'reviewNote'
    | 'createdBy'
    | 'createdAt'
  >,
  context: { userId: string; nowMs: number },
): boolean {
  if (serverRevision.revisionCode.toLowerCase() !== item.revisionCode.toLowerCase()) {
    return false;
  }
  if (item.sha256 && serverRevision.sha256.toLowerCase() === item.sha256.toLowerCase()) {
    return true;
  }
  if (!item.outcomeUnknown || item.mimeType === 'application/pdf') {
    return false;
  }
  if (serverRevision.createdBy !== context.userId) {
    return false;
  }
  if (serverRevision.mimeType.toLowerCase() !== item.mimeType.toLowerCase()) {
    return false;
  }
  if (serverRevision.status !== item.revisionStatus) {
    return false;
  }
  const expectedFilename = sanitizeReceiptFilename(item.filename, item.mimeType);
  if (serverRevision.filename !== expectedFilename) {
    return false;
  }
  if (serverRevision.changeSummary.trim() !== item.changeSummary.trim()) {
    return false;
  }
  if (serverRevision.reviewNote.trim() !== item.reviewNote.trim()) {
    return false;
  }
  if (
    serverRevision.byteSize <= 0 ||
    serverRevision.byteSize > item.sizeBytes + REVISION_METADATA_STRIP_OVERHEAD_BYTES
  ) {
    return false;
  }
  const serverCreatedMs = Date.parse(serverRevision.createdAt);
  if (!Number.isFinite(serverCreatedMs)) {
    return false;
  }
  return (
    serverCreatedMs >= item.createdAt - REVISION_RECONCILE_WINDOW_MS &&
    serverCreatedMs <= context.nowMs + REVISION_RECONCILE_WINDOW_MS
  );
}

export interface TeamworkDrawingsQueue {
  load(scope: TeamworkQueueScope): Promise<DrawingsQueueState>;
  save(scope: TeamworkQueueScope, state: DrawingsQueueState): Promise<void>;
  enqueueDrawing(
    scope: TeamworkQueueScope,
    input: Omit<
      QueuedDrawingCreate,
      | 'localId'
      | 'idempotencyKey'
      | 'status'
      | 'attempts'
      | 'nextRetryAt'
      | 'lastErrorCode'
      | 'lastError'
      | 'retryable'
      | 'outcomeUnknown'
      | 'createdAt'
    > & { idempotencyKey?: string; outcomeUnknown?: boolean },
    crypto: RandomBytesPort,
    nowMs?: number,
    options?: { expectedEpoch?: number },
  ): Promise<{ ok: true; item: QueuedDrawingCreate; state: DrawingsQueueState } | { ok: false; reason: 'duplicate' | 'full' | 'invalid_scope' | 'stale_scope' }>;
  enqueueRevision(
    scope: TeamworkQueueScope,
    input: Omit<
      QueuedDrawingRevisionUpload,
      | 'localId'
      | 'clientUploadToken'
      | 'status'
      | 'attempts'
      | 'nextRetryAt'
      | 'lastErrorCode'
      | 'lastError'
      | 'retryable'
      | 'outcomeUnknown'
      | 'createdAt'
    > & { clientUploadToken?: string; outcomeUnknown?: boolean },
    crypto: RandomBytesPort,
    nowMs?: number,
    options?: { expectedEpoch?: number },
  ): Promise<{ ok: true; item: QueuedDrawingRevisionUpload; state: DrawingsQueueState } | { ok: false; reason: 'duplicate' | 'full' | 'invalid_scope' | 'stale_scope' }>;
  enqueueAction(
    scope: TeamworkQueueScope,
    input: Omit<
      QueuedDrawingAction,
      | 'localId'
      | 'idempotencyKey'
      | 'status'
      | 'attempts'
      | 'nextRetryAt'
      | 'lastErrorCode'
      | 'lastError'
      | 'retryable'
      | 'outcomeUnknown'
      | 'createdAt'
    > & { idempotencyKey?: string; outcomeUnknown?: boolean },
    crypto: RandomBytesPort,
    nowMs?: number,
    options?: { expectedEpoch?: number },
  ): Promise<{ ok: true; item: QueuedDrawingAction; state: DrawingsQueueState } | { ok: false; reason: 'duplicate' | 'full' | 'invalid_scope' | 'stale_scope' }>;
  removeItem(
    scope: TeamworkQueueScope,
    bucket: 'drawings' | 'revisions' | 'actions',
    localId: string,
  ): Promise<DrawingsQueueState>;
  resetItemForRetry(
    scope: TeamworkQueueScope,
    bucket: 'drawings' | 'revisions' | 'actions',
    localId: string,
  ): Promise<DrawingsQueueState>;
  subscribe(listener: () => void): () => void;
  countForAccountScope(scope: {
    serverUrl: string;
    orgSlug: string;
    userId: string;
    orgId?: string | null;
  }): Promise<number>;
  epoch(): number;
  update(
    scope: TeamworkQueueScope,
    mutator: (current: DrawingsQueueState) => DrawingsQueueState,
    options?: { expectedEpoch?: number },
  ): Promise<{ applied: boolean; state: DrawingsQueueState }>;
  clear(): Promise<void>;
  wipe(): Promise<void>;
}

export function createTeamworkDrawingsQueue(kv: KeyValue): TeamworkDrawingsQueue {
  const chunked = createKvChunkedStore(kv, DRAWINGS_QUEUE_KEY);
  const listeners = new Set<() => void>();
  let writeEpoch = 0;
  let mutex: Promise<void> = Promise.resolve();

  function notify() {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Best-effort listener notification.
      }
    }
  }

  function withLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = mutex.then(fn, fn);
    mutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function readInternal(scope: TeamworkQueueScope): Promise<DrawingsQueueState> {
    const raw = await chunked.get();
    if (!raw) return emptyDrawingsQueueState();
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return emptyDrawingsQueueState();
      }
      const env = parsed as DrawingsQueueEnvelope;
      if (
        env.v !== DRAWINGS_QUEUE_VERSION ||
        env.serverUrl !== scope.serverUrl ||
        env.orgId !== scope.orgId ||
        env.orgSlug !== scope.orgSlug ||
        env.userId !== scope.userId
      ) {
        return emptyDrawingsQueueState();
      }
      return {
        drawings: Array.isArray(env.state?.drawings) ? [...env.state.drawings] : [],
        revisions: Array.isArray(env.state?.revisions) ? [...env.state.revisions] : [],
        actions: Array.isArray(env.state?.actions) ? [...env.state.actions] : [],
      };
    } catch {
      return emptyDrawingsQueueState();
    }
  }

  async function writeInternal(scope: TeamworkQueueScope, state: DrawingsQueueState): Promise<void> {
    const total = countDrawingsQueueItems(state);
    if (total === 0) {
      await chunked.remove();
      notify();
      return;
    }
    const env: DrawingsQueueEnvelope = {
      v: DRAWINGS_QUEUE_VERSION,
      serverUrl: scope.serverUrl,
      orgId: scope.orgId,
      orgSlug: scope.orgSlug,
      userId: scope.userId,
      state,
    };
    await chunked.set(JSON.stringify(env));
    notify();
  }

  return {
    epoch: () => writeEpoch,
    async load(rawScope) {
      const scope = normalizeScope(rawScope);
      if (!scope) return emptyDrawingsQueueState();
      return withLock(() => readInternal(scope));
    },
    async save(rawScope, state) {
      const scope = normalizeScope(rawScope);
      if (!scope) return;
      await withLock(async () => {
        await writeInternal(scope, state);
      });
    },
    async update(rawScope, mutator, options) {
      const scope = normalizeScope(rawScope);
      if (!scope) return { applied: false, state: emptyDrawingsQueueState() };
      return withLock(async () => {
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== writeEpoch) {
          return { applied: false, state: emptyDrawingsQueueState() };
        }
        const cur = await readInternal(scope);
        const next = mutator(cur);
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== writeEpoch) {
          return { applied: false, state: emptyDrawingsQueueState() };
        }
        await writeInternal(scope, next);
        return { applied: true, state: next };
      });
    },
    async enqueueDrawing(rawScope, input, crypto, nowMs = Date.now(), options) {
      const scope = normalizeScope(rawScope);
      if (!scope) return { ok: false, reason: 'invalid_scope' };
      return withLock(async () => {
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== writeEpoch) {
          return { ok: false as const, reason: 'stale_scope' as const };
        }
        const cur = await readInternal(scope);
        const dup = cur.drawings.some(
          (d) =>
            d.projectId.toLowerCase() === input.projectId.toLowerCase() &&
            d.drawingNumber.toLowerCase() === input.drawingNumber.trim().toLowerCase(),
        );
        if (dup) return { ok: false as const, reason: 'duplicate' as const };
        if (cur.drawings.length >= MAX_QUEUED_DRAWINGS) {
          return { ok: false as const, reason: 'full' as const };
        }
        const reusedKey =
          input.idempotencyKey && isValidUuid(input.idempotencyKey)
            ? input.idempotencyKey
            : createIdempotencyKey(crypto);
        const item: QueuedDrawingCreate = {
          projectId: input.projectId,
          drawingNumber: input.drawingNumber.trim(),
          title: input.title.trim(),
          discipline: input.discipline,
          sheetSize: input.sheetSize,
          scaleLabel: input.scaleLabel,
          description: input.description,
          portalVisible: input.portalVisible,
          localId: createIdempotencyKey(crypto),
          idempotencyKey: reusedKey,
          status: 'pending',
          attempts: 0,
          nextRetryAt: null,
          lastErrorCode: null,
          lastError: null,
          retryable: true,
          outcomeUnknown: Boolean(input.outcomeUnknown),
          createdAt: nowMs,
        };
        const next: DrawingsQueueState = {
          ...cur,
          drawings: [...cur.drawings, item],
        };
        try {
          await writeInternal(scope, next);
        } catch {
          return { ok: false as const, reason: 'full' as const };
        }
        return { ok: true as const, item, state: next };
      });
    },
    async enqueueRevision(rawScope, input, crypto, nowMs = Date.now(), options) {
      const scope = normalizeScope(rawScope);
      if (!scope) return { ok: false, reason: 'invalid_scope' };
      return withLock(async () => {
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== writeEpoch) {
          return { ok: false as const, reason: 'stale_scope' as const };
        }
        const cur = await readInternal(scope);
        const revCodeNorm = input.revisionCode.trim().toLowerCase();
        const dup = cur.revisions.some(
          (r) =>
            r.projectId.toLowerCase() === input.projectId.toLowerCase() &&
            r.drawingId.toLowerCase() === input.drawingId.toLowerCase() &&
            (r.revisionCode.toLowerCase() === revCodeNorm ||
              (input.sha256 !== null && r.sha256 === input.sha256)),
        );
        if (dup) return { ok: false as const, reason: 'duplicate' as const };
        if (cur.revisions.length >= MAX_QUEUED_DRAWING_REVISIONS) {
          return { ok: false as const, reason: 'full' as const };
        }
        const localId = createIdempotencyKey(crypto);
        const clientUploadToken =
          input.clientUploadToken && isValidUuid(input.clientUploadToken)
            ? input.clientUploadToken.toLowerCase()
            : localId;
        const item: QueuedDrawingRevisionUpload = {
          projectId: input.projectId,
          drawingId: input.drawingId,
          drawingNumber: input.drawingNumber,
          revisionCode: input.revisionCode.trim(),
          revisionStatus: input.revisionStatus,
          changeSummary: input.changeSummary,
          reviewNote: input.reviewNote,
          localUri: input.localUri,
          filename: input.filename,
          mimeType: input.mimeType,
          sizeBytes: input.sizeBytes,
          sha256: input.sha256,
          localId,
          clientUploadToken,
          status: 'pending',
          attempts: 0,
          nextRetryAt: null,
          lastErrorCode: null,
          lastError: null,
          retryable: true,
          outcomeUnknown: Boolean(input.outcomeUnknown),
          createdAt: nowMs,
        };
        const next: DrawingsQueueState = {
          ...cur,
          revisions: [...cur.revisions, item],
        };
        try {
          await writeInternal(scope, next);
        } catch {
          return { ok: false as const, reason: 'full' as const };
        }
        return { ok: true as const, item, state: next };
      });
    },
    async enqueueAction(rawScope, input, crypto, nowMs = Date.now(), options) {
      const scope = normalizeScope(rawScope);
      if (!scope) return { ok: false, reason: 'invalid_scope' };
      return withLock(async () => {
        if (options?.expectedEpoch !== undefined && options.expectedEpoch !== writeEpoch) {
          return { ok: false as const, reason: 'stale_scope' as const };
        }
        const cur = await readInternal(scope);
        const dup = cur.actions.some(
          (a) =>
            a.projectId.toLowerCase() === input.projectId.toLowerCase() &&
            a.drawingId.toLowerCase() === input.drawingId.toLowerCase() &&
            a.revisionId.toLowerCase() === input.revisionId.toLowerCase() &&
            a.kind === input.kind,
        );
        if (dup) return { ok: false as const, reason: 'duplicate' as const };
        if (cur.actions.length >= MAX_QUEUED_DRAWING_ACTIONS) {
          return { ok: false as const, reason: 'full' as const };
        }
        const reusedKey =
          input.idempotencyKey && isValidUuid(input.idempotencyKey)
            ? input.idempotencyKey
            : createIdempotencyKey(crypto);
        const item: QueuedDrawingAction = {
          projectId: input.projectId,
          drawingId: input.drawingId,
          drawingNumber: input.drawingNumber,
          revisionId: input.revisionId,
          revisionCode: input.revisionCode,
          kind: input.kind,
          reviewNote: input.reviewNote,
          expectedUpdatedAt: input.expectedUpdatedAt,
          expectedCurrentRevisionId: input.expectedCurrentRevisionId ?? null,
          localId: createIdempotencyKey(crypto),
          idempotencyKey: reusedKey,
          status: 'pending',
          attempts: 0,
          nextRetryAt: null,
          lastErrorCode: null,
          lastError: null,
          retryable: true,
          outcomeUnknown: Boolean(input.outcomeUnknown),
          createdAt: nowMs,
        };
        const next: DrawingsQueueState = {
          ...cur,
          actions: [...cur.actions, item],
        };
        try {
          await writeInternal(scope, next);
        } catch {
          return { ok: false as const, reason: 'full' as const };
        }
        return { ok: true as const, item, state: next };
      });
    },
    async removeItem(rawScope, bucket, localId) {
      const scope = normalizeScope(rawScope);
      if (!scope) return emptyDrawingsQueueState();
      return withLock(async () => {
        const cur = await readInternal(scope);
        const next: DrawingsQueueState = {
          drawings:
            bucket === 'drawings'
              ? cur.drawings.filter((d) => d.localId !== localId)
              : cur.drawings,
          revisions:
            bucket === 'revisions'
              ? cur.revisions.filter((r) => r.localId !== localId)
              : cur.revisions,
          actions:
            bucket === 'actions'
              ? cur.actions.filter((a) => a.localId !== localId)
              : cur.actions,
        };
        await writeInternal(scope, next);
        return next;
      });
    },
    async resetItemForRetry(rawScope, bucket, localId) {
      const scope = normalizeScope(rawScope);
      if (!scope) return emptyDrawingsQueueState();
      const nowMs = Date.now();
      return withLock(async () => {
        const cur = await readInternal(scope);
        const next: DrawingsQueueState = {
          drawings:
            bucket === 'drawings'
              ? cur.drawings.map((d) =>
                  d.localId === localId
                    ? isQueuedDrawingIdempotencyExpired(d, nowMs)
                      ? {
                          ...d,
                          status: 'failed' as const,
                          nextRetryAt: null,
                          retryable: false,
                          lastError: null,
                          lastErrorCode: DRAWING_IDEMPOTENCY_EXPIRED_CODE,
                        }
                      : {
                          ...d,
                          status: 'pending' as const,
                          attempts: 0,
                          nextRetryAt: null,
                          retryable: true,
                          lastError: null,
                          lastErrorCode: null,
                        }
                    : d,
                )
              : cur.drawings,
          revisions:
            bucket === 'revisions'
              ? cur.revisions.map((r) =>
                  r.localId === localId
                    ? {
                        ...r,
                        status: 'pending' as const,
                        attempts: 0,
                        nextRetryAt: null,
                        retryable: true,
                        lastError: null,
                        lastErrorCode: null,
                      }
                    : r,
                )
              : cur.revisions,
          actions:
            bucket === 'actions'
              ? cur.actions.map((a) =>
                  a.localId === localId
                    ? isQueuedDrawingIdempotencyExpired(a, nowMs)
                      ? {
                          ...a,
                          status: 'failed' as const,
                          nextRetryAt: null,
                          retryable: false,
                          lastError: null,
                          lastErrorCode: DRAWING_IDEMPOTENCY_EXPIRED_CODE,
                        }
                      : {
                          ...a,
                          status: 'pending' as const,
                          attempts: 0,
                          nextRetryAt: null,
                          retryable: true,
                          lastError: null,
                          lastErrorCode: null,
                        }
                    : a,
                )
              : cur.actions,
        };
        await writeInternal(scope, next);
        return next;
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async countForAccountScope(rawScope) {
      const origin = normalizeServerUrl(rawScope.serverUrl);
      if (!origin || !isValidOrgSlug(rawScope.orgSlug) || !rawScope.userId.trim()) return 0;
      const raw = await chunked.get();
      if (!raw) return 0;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 0;
        const env = parsed as DrawingsQueueEnvelope;
        if (
          env.v !== DRAWINGS_QUEUE_VERSION ||
          env.serverUrl !== origin ||
          env.orgSlug !== rawScope.orgSlug.trim().toLowerCase() ||
          env.userId !== rawScope.userId.trim()
        ) {
          return 0;
        }
        if (rawScope.orgId && env.orgId !== rawScope.orgId.toLowerCase()) {
          return 0;
        }
        return (
          (Array.isArray(env.state?.drawings) ? env.state.drawings.length : 0) +
          (Array.isArray(env.state?.revisions) ? env.state.revisions.length : 0) +
          (Array.isArray(env.state?.actions) ? env.state.actions.length : 0)
        );
      } catch {
        return 0;
      }
    },
    async clear() {
      writeEpoch += 1;
      await withLock(async () => {
        writeEpoch += 1;
        await chunked.remove();
        notify();
      });
    },
    async wipe() {
      writeEpoch += 1;
      await withLock(async () => {
        writeEpoch += 1;
        await chunked.remove();
        notify();
      });
    },
  };
}

export function watchDrawingsQueuePendingCount(
  queue: TeamworkDrawingsQueue,
  scope: {
    serverUrl: string;
    orgSlug: string;
    userId: string;
    orgId?: string | null;
  } | null,
  onCount: (count: number) => void,
): () => void {
  if (!scope) {
    onCount(0);
    return () => {};
  }
  let cancelled = false;
  const refresh = () => {
    void queue.countForAccountScope(scope).then((count) => {
      if (!cancelled) onCount(count);
    });
  };
  refresh();
  const unsub = queue.subscribe(refresh);
  return () => {
    cancelled = true;
    unsub();
  };
}

export const DRAWING_IDEMPOTENCY_EXPIRED_CODE = 'PROJECT_DRAWING_IDEMPOTENCY_EXPIRED' as const;

export function isQueuedDrawingIdempotencyExpired(
  item: Pick<QueuedDrawingCreate | QueuedDrawingAction, 'outcomeUnknown' | 'createdAt' | 'lastErrorCode'>,
  nowMs: number,
): boolean {
  return (
    item.lastErrorCode === DRAWING_IDEMPOTENCY_EXPIRED_CODE ||
    (Boolean(item.outcomeUnknown) && nowMs - item.createdAt > DRAWINGS_IDEMPOTENCY_WINDOW_MS)
  );
}

export function isDrawingsProjectAccessRevokedKind(
  kind: DrawingsErrorKind,
): kind is 'forbidden' | 'not-found' | 'module-disabled' {
  return kind === 'forbidden' || kind === 'not-found' || kind === 'module-disabled';
}

export async function purgeDrawingsCacheOnError(params: {
  kind: DrawingsErrorKind;
  cache: Pick<TeamworkDrawingsCache, 'evictProject' | 'evictDrawing'>;
  scope: TeamworkQueueScope | null;
  projectId: string;
  drawingId?: string;
}): Promise<boolean> {
  if (!params.scope) return false;
  if (params.kind === 'forbidden' || params.kind === 'module-disabled') {
    await params.cache.evictProject(params.scope, params.projectId).catch(() => undefined);
    return true;
  }
  if (params.kind === 'not-found') {
    if (params.drawingId) {
      await params.cache
        .evictDrawing(params.scope, params.projectId, params.drawingId)
        .catch(() => undefined);
    } else {
      await params.cache.evictProject(params.scope, params.projectId).catch(() => undefined);
    }
    return true;
  }
  return false;
}

export interface DrawingRevisionPreviewState {
  revisionId: string | null;
  loading: boolean;
  data: DrawingRevisionPreviewData | null;
  error: string | null;
}

/**
 * When the device loses connectivity while a drawing revision preview is already loaded
 * in memory (including in fullscreen view on site), preserve the loaded preview instead
 * of blanking it out. Only show the offline error if nothing is loaded for that revision.
 */
export function resolveOfflinePreviewState(
  prev: DrawingRevisionPreviewState,
  revisionId: string,
  offlineError: string,
): DrawingRevisionPreviewState {
  if (prev.revisionId === revisionId && prev.data !== null) {
    return {
      ...prev,
      loading: false,
      error: null,
    };
  }
  return {
    revisionId,
    loading: false,
    data: null,
    error: offlineError,
  };
}

export interface DrawingsSessionSource {
  state(): SessionState;
  boundUserId(): string | null;
  subscribe(listener: () => void): () => void;
}

/**
 * Binds strict org-switch, server-switch, user-switch, and sign-out wipe across BOTH
 * the encrypted drawings cache and offline drawings queue so zero tenant data ever persists across orgs.
 */
export function bindDrawingsSessionWipe(
  sessionSource: DrawingsSessionSource,
  cache: Pick<TeamworkDrawingsCache, 'wipe'>,
  queue: Pick<TeamworkDrawingsQueue, 'wipe'>,
): () => void {
  const initial = sessionSource.state();
  let prevServerUrl: string | null = initial.status === 'active' ? initial.serverUrl : null;
  let prevOrgSlug: string | null =
    initial.status === 'active' && initial.orgSlug ? initial.orgSlug.toLowerCase() : null;
  let prevUserId: string | null = initial.status === 'active' ? sessionSource.boundUserId() : null;
  let lastStatus = initial.status;

  const triggerWipe = () => {
    sharedDrawingsIdempotencyStore.clearAll();
    void cache.wipe().catch(() => undefined);
    void queue.wipe().catch(() => undefined);
  };

  return sessionSource.subscribe(() => {
    const nextState = sessionSource.state();
    if (nextState.status === 'signed-out') {
      prevServerUrl = null;
      prevOrgSlug = null;
      prevUserId = null;
      if (lastStatus !== 'signed-out') {
        triggerWipe();
      }
      lastStatus = nextState.status;
      return;
    }

    if (nextState.status === 'active') {
      const nextServerUrl = nextState.serverUrl;
      const nextOrgSlug = nextState.orgSlug ? nextState.orgSlug.toLowerCase() : null;
      const nextUserId = sessionSource.boundUserId();

      const serverChanged = prevServerUrl !== null && nextServerUrl !== prevServerUrl;
      const orgChanged =
        prevOrgSlug !== null && nextOrgSlug !== null && nextOrgSlug !== prevOrgSlug;
      const userChanged =
        prevUserId !== null && nextUserId !== null && nextUserId !== prevUserId;

      if (serverChanged || orgChanged || userChanged) {
        triggerWipe();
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

// ============================================================================
// Error Classification & Hermes-safe Chunked Base64 Encoder
// ============================================================================

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function encodeDrawingBytesToBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  if (len === 0) return '';
  const chunks: string[] = [];
  const CHUNK_TRIPLETS = 4096 * 3;
  for (let offset = 0; offset < len; offset += CHUNK_TRIPLETS) {
    const end = Math.min(len, offset + CHUNK_TRIPLETS);
    let out = '';
    let i = offset;
    for (; i + 2 < end; i += 3) {
      const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
      out +=
        BASE64_ALPHABET.charAt((n >>> 18) & 63) +
        BASE64_ALPHABET.charAt((n >>> 12) & 63) +
        BASE64_ALPHABET.charAt((n >>> 6) & 63) +
        BASE64_ALPHABET.charAt(n & 63);
    }
    const rem = end - i;
    if (rem === 1) {
      const n = (bytes[i] ?? 0) << 16;
      out += BASE64_ALPHABET.charAt((n >>> 18) & 63) + BASE64_ALPHABET.charAt((n >>> 12) & 63) + '==';
    } else if (rem === 2) {
      const n = ((bytes[i] ?? 0) << 16) | ((bytes[i + 1] ?? 0) << 8);
      out +=
        BASE64_ALPHABET.charAt((n >>> 18) & 63) +
        BASE64_ALPHABET.charAt((n >>> 12) & 63) +
        BASE64_ALPHABET.charAt((n >>> 6) & 63) +
        '=';
    }
    chunks.push(out);
  }
  return chunks.join('');
}

export function classifyDrawingsError(
  error: unknown,
  onKernelError?: (err: unknown) => void,
): Extract<DrawingsActionOutcome<never>, { ok: false }> {
  const { code, status } = readErrorCodeAndStatus(error);
  const message =
    error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : null;

  if (
    status === 401 ||
    status === 403 ||
    isUnauthenticated(error) ||
    isOrgAccessRevoked(error) ||
    isMfaRequired(error) ||
    isStepUpRequired(error)
  ) {
    onKernelError?.(error);
  }
  if (isMfaRequired(error) || isStepUpRequired(error)) {
    return { ok: false, kind: 'mfa', code, message, status };
  }
  if (isUnauthenticated(error) || status === 401) {
    return { ok: false, kind: 'auth', code, message, status };
  }
  if (code === 'AI_BUDGET_EXHAUSTED' || status === 402) {
    return { ok: false, kind: 'budget_exhausted', code: code ?? 'AI_BUDGET_EXHAUSTED', message, status: status ?? 402 };
  }
  if (code === 'AI_BUSY' || status === 429) {
    return { ok: false, kind: 'busy', code: code ?? 'RATE_LIMITED', message, status };
  }
  if (code === 'MODULE_OFF' || code === 'MODULE_DISABLED') {
    return { ok: false, kind: 'module-disabled', code, message, status };
  }
  if (isOrgAccessRevoked(error) || status === 403) {
    return { ok: false, kind: 'forbidden', code, message, status };
  }
  if (status === 404 || code === 'NOT_FOUND' || code === 'PROJECT_DRAWING_NOT_FOUND' || code === 'PROJECT_DRAWING_REVISION_NOT_FOUND') {
    return { ok: false, kind: 'not-found', code, message, status };
  }
  if (
    status === 409 ||
    code === 'PROJECT_DRAWING_STALE' ||
    code === 'PROJECT_DRAWING_REVISION_STALE' ||
    code === 'PROJECT_DRAWING_NUMBER_TAKEN' ||
    code === 'PROJECT_DRAWING_ARCHIVED' ||
    code === 'PROJECT_DRAWING_HAS_IMMUTABLE_REVISIONS' ||
    code === 'PROJECT_DRAWING_REVISION_CODE_TAKEN' ||
    code === 'PROJECT_DRAWING_REVISION_IMMUTABLE' ||
    code === 'PROJECT_DRAWING_REVISION_LIMIT' ||
    code === 'PROJECT_DRAWING_REVISION_ALREADY_SUPERSEDED'
  ) {
    return { ok: false, kind: 'conflict', code, message, status };
  }
  if (status === 413 || status === 415 || status === 422 || code === 'VALIDATION') {
    return { ok: false, kind: 'validation', code, message, status };
  }
  if (isLikelyNetworkError(error)) {
    return { ok: false, kind: 'offline', code, message, status };
  }
  return { ok: false, kind: 'unknown', code, message, status };
}

export function mapDrawingErrorToMessageKey(
  outcome: Pick<Extract<DrawingsActionOutcome<never>, { ok: false }>, 'kind' | 'code'>,
): MessageKey {
  switch (outcome.code) {
    case 'PROJECT_DRAWING_IFC_CHANGED':
      return 'teamwork.drawings.error.ifcChanged';
    case 'PROJECT_DRAWING_STALE':
    case 'PROJECT_DRAWING_REVISION_STALE':
      return 'teamwork.drawings.error.stale';
    case 'PROJECT_DRAWING_NUMBER_TAKEN':
      return 'teamwork.drawings.error.numberTaken';
    case 'PROJECT_DRAWING_ARCHIVED':
      return 'teamwork.drawings.error.archived';
    case 'PROJECT_DRAWING_HAS_IMMUTABLE_REVISIONS':
      return 'teamwork.drawings.error.hasImmutableRevisions';
    case 'PROJECT_DRAWING_REVISION_CODE_TAKEN':
      return 'teamwork.drawings.error.revisionCodeTaken';
    case 'PROJECT_DRAWING_REVISION_IMMUTABLE':
      return 'teamwork.drawings.error.revisionImmutable';
    case 'PROJECT_DRAWING_REVISION_LIMIT':
      return 'teamwork.drawings.error.revisionLimit';
    case 'PROJECT_DRAWING_REVISION_ALREADY_SUPERSEDED':
      return 'teamwork.drawings.error.alreadySuperseded';
    case 'UNSUPPORTED_FILE_TYPE':
      return 'teamwork.drawings.error.unsupportedFile';
    case 'TOO_LARGE':
      return 'teamwork.drawings.error.fileTooLarge';
    case 'INVALID_FILE':
      return 'teamwork.drawings.error.invalidFile';
    default:
      break;
  }
  switch (outcome.kind) {
    case 'budget_exhausted':
      return 'teamwork.drawings.advisor.aiState.budget_exhausted';
    case 'busy':
      return outcome.code === 'AI_BUSY'
        ? 'teamwork.drawings.advisor.aiState.busy'
        : 'teamwork.drawings.error.rateLimited';
    case 'forbidden':
      return 'teamwork.drawings.error.forbidden';
    case 'not-found':
      return 'teamwork.drawings.error.notFound';
    case 'module-disabled':
      return 'teamwork.drawings.error.moduleDisabled';
    case 'offline':
      return 'teamwork.drawings.error.offline';
    default:
      return 'teamwork.drawings.error.generic';
  }
}

export function formatDrawingOutcomeError(
  outcome: Pick<Extract<DrawingsActionOutcome<never>, { ok: false }>, 'kind' | 'code' | 'message'>,
  translate: (key: MessageKey, params?: Record<string, string>) => string,
  gmName: string = DEFAULT_COWORKERS.gm,
): string {
  const key = mapDrawingErrorToMessageKey(outcome);
  if (key === 'teamwork.drawings.advisor.aiState.busy') {
    return translate(key, { gm: gmName });
  }
  if (key !== 'teamwork.drawings.error.generic') {
    return translate(key);
  }
  return outcome.message || translate('teamwork.drawings.error.generic');
}

export async function computeBytesSha256Hex(
  bytes: Uint8Array,
  sha256Fn?: (data: Uint8Array) => Promise<Uint8Array>,
): Promise<string | null> {
  try {
    let digestBytes: Uint8Array | null = null;
    if (sha256Fn) {
      digestBytes = await sha256Fn(bytes);
    } else if (typeof globalThis.crypto?.subtle?.digest === 'function') {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const buf = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
      digestBytes = new Uint8Array(buf);
    }
    if (!digestBytes || digestBytes.length === 0) return null;
    let hex = '';
    for (let i = 0; i < digestBytes.length; i += 1) {
      hex += (digestBytes[i] ?? 0).toString(16).padStart(2, '0');
    }
    return hex;
  } catch {
    return null;
  }
}

export interface DrawingUpdatePatch {
  drawingNumber?: string;
  title?: string;
  discipline?: DrawingDiscipline;
  sheetSize?: string;
  scaleLabel?: string;
  description?: string;
  portalVisible?: boolean;
}

/**
 * Builds a minimal partial-update payload containing only fields whose value actually changed
 * relative to the live drawing snapshot so untouched fields (such as long descriptions) are never
 * overwritten.
 */
export function buildDrawingUpdatePayload(
  original: Pick<
    DrawingView,
    'drawingNumber' | 'title' | 'discipline' | 'sheetSize' | 'scaleLabel' | 'description' | 'portalVisible'
  >,
  next: DrawingFormInput,
): { changed: boolean; patch: DrawingUpdatePatch } {
  const patch: DrawingUpdatePatch = {};
  if (next.drawingNumber !== original.drawingNumber) patch.drawingNumber = next.drawingNumber;
  if (next.title !== original.title) patch.title = next.title;
  if (next.discipline !== original.discipline) patch.discipline = next.discipline;
  if (next.sheetSize !== original.sheetSize) patch.sheetSize = next.sheetSize;
  if (next.scaleLabel !== original.scaleLabel) patch.scaleLabel = next.scaleLabel;
  if (next.description !== original.description) patch.description = next.description;
  if (next.portalVisible !== original.portalVisible) patch.portalVisible = next.portalVisible;
  return { changed: Object.keys(patch).length > 0, patch };
}

// ============================================================================
// oRPC Wrappers (exact contract endpoints)
// ============================================================================

export async function listDrawingsOnServer(
  client: DrawingsClient,
  input: {
    projectId: string;
    discipline?: DrawingDiscipline;
    status?: DrawingStatus;
    portalVisible?: boolean;
    search?: string;
    limit?: number;
  },
  onKernelError?: (err: unknown) => void,
): Promise<DrawingsActionOutcome<DrawingListApiResult>> {
  if (!isValidUuid(input.projectId)) {
    return { ok: false, kind: 'validation', code: 'INVALID_PROJECT_ID', message: null };
  }
  try {
    const res = await client.projects.drawings.list({
      projectId: input.projectId,
      ...(input.discipline ? { discipline: input.discipline } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(typeof input.portalVisible === 'boolean' ? { portalVisible: input.portalVisible } : {}),
      ...(input.search?.trim() ? { search: input.search.trim() } : {}),
      limit: input.limit ?? DRAWINGS_LIST_LIMIT,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyDrawingsError(error, onKernelError);
  }
}

export async function getDrawingOnServer(
  client: DrawingsClient,
  input: { projectId: string; drawingId: string },
  onKernelError?: (err: unknown) => void,
): Promise<DrawingsActionOutcome<DrawingGetApiResult>> {
  if (!isValidUuid(input.projectId) || !isValidUuid(input.drawingId)) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res = await client.projects.drawings.get({
      projectId: input.projectId,
      drawingId: input.drawingId,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyDrawingsError(error, onKernelError);
  }
}

export async function createDrawingOnServer(
  client: DrawingsClient,
  input: DrawingFormInput & { projectId: string; idempotencyKey: string },
  onKernelError?: (err: unknown) => void,
): Promise<DrawingsActionOutcome<DrawingCreateApiResult>> {
  if (!isValidUuid(input.projectId) || !isValidUuid(input.idempotencyKey)) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  const checked = validateDrawingFormInput(input);
  if (!checked.ok) {
    return { ok: false, kind: 'validation', code: checked.code, message: null };
  }
  try {
    const res = await client.projects.drawings.create({
      projectId: input.projectId,
      drawingNumber: checked.value.drawingNumber,
      title: checked.value.title,
      discipline: checked.value.discipline,
      sheetSize: checked.value.sheetSize,
      scaleLabel: checked.value.scaleLabel,
      description: checked.value.description,
      portalVisible: checked.value.portalVisible,
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyDrawingsError(error, onKernelError);
  }
}

export async function updateDrawingOnServer(
  client: DrawingsClient,
  input: {
    projectId: string;
    drawingId: string;
    drawingNumber?: string;
    title?: string;
    discipline?: DrawingDiscipline;
    sheetSize?: string;
    scaleLabel?: string;
    description?: string;
    portalVisible?: boolean;
    expectedUpdatedAt?: string;
    idempotencyKey: string;
  },
  onKernelError?: (err: unknown) => void,
): Promise<DrawingsActionOutcome<DrawingUpdateApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.drawingId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  if (
    input.drawingNumber !== undefined &&
    !isValidProjectDrawingCode(input.drawingNumber, MAX_DRAWING_NUMBER_LEN)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_DRAWING_NUMBER', message: null };
  }
  if (
    input.title !== undefined &&
    (input.title.trim().length === 0 || input.title.trim().length > MAX_DRAWING_TITLE_LEN)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_TITLE', message: null };
  }
  try {
    const res = await client.projects.drawings.update({
      projectId: input.projectId,
      drawingId: input.drawingId,
      ...(input.drawingNumber !== undefined ? { drawingNumber: input.drawingNumber.trim() } : {}),
      ...(input.title !== undefined ? { title: input.title.trim() } : {}),
      ...(input.discipline !== undefined ? { discipline: input.discipline } : {}),
      ...(input.sheetSize !== undefined ? { sheetSize: input.sheetSize.trim() } : {}),
      ...(input.scaleLabel !== undefined ? { scaleLabel: input.scaleLabel.trim() } : {}),
      ...(input.description !== undefined ? { description: input.description.trim() } : {}),
      ...(typeof input.portalVisible === 'boolean' ? { portalVisible: input.portalVisible } : {}),
      ...(input.expectedUpdatedAt ? { expectedUpdatedAt: input.expectedUpdatedAt } : {}),
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyDrawingsError(error, onKernelError);
  }
}

export async function archiveDrawingOnServer(
  client: DrawingsClient,
  input: {
    projectId: string;
    drawingId: string;
    status: DrawingStatus;
    expectedUpdatedAt?: string;
    idempotencyKey: string;
  },
  onKernelError?: (err: unknown) => void,
): Promise<DrawingsActionOutcome<DrawingArchiveApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.drawingId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res = await client.projects.drawings.archive({
      projectId: input.projectId,
      drawingId: input.drawingId,
      status: input.status,
      ...(input.expectedUpdatedAt ? { expectedUpdatedAt: input.expectedUpdatedAt } : {}),
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyDrawingsError(error, onKernelError);
  }
}

export async function deleteDrawingOnServer(
  client: DrawingsClient,
  input: { projectId: string; drawingId: string; idempotencyKey: string },
  onKernelError?: (err: unknown) => void,
): Promise<DrawingsActionOutcome<DrawingDeleteApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.drawingId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res = await client.projects.drawings.delete({
      projectId: input.projectId,
      drawingId: input.drawingId,
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyDrawingsError(error, onKernelError);
  }
}

export type DrawingIfcPrecheckOutcome =
  | { ok: true; action: 'proceed'; currentRevisionId: string | null }
  | {
      ok: true;
      action: 'reconciled';
      targetStatus: 'approved_ifc' | 'superseded';
      currentRevisionId: string | null;
      approvedBy: string | null;
    }
  | {
      ok: false;
      kind: 'ifc_changed';
      serverCurrentRevisionId: string | null;
    }
  | Extract<DrawingsActionOutcome<never>, { ok: false }>;

/**
 * Shared IFC-drift safety precheck used by both online approval confirmation and the offline
 * queue flusher. Prevents a stale approval (opened offline/cached or queued before office
 * approved a newer IFC) from silently superseding a newer official IFC revision.
 */
export async function verifyDrawingIfcBeforeApprove(
  client: DrawingsClient,
  input: {
    projectId: string;
    drawingId: string;
    revisionId: string;
    expectedCurrentRevisionId: string | null;
  },
  onKernelError?: (err: unknown) => void,
): Promise<DrawingIfcPrecheckOutcome> {
  const precheck = await getDrawingOnServer(
    client,
    { projectId: input.projectId, drawingId: input.drawingId },
    onKernelError,
  );
  if (!precheck.ok) {
    return precheck;
  }
  const serverCurrentId = precheck.value.drawing.currentRevision?.id ?? null;
  const targetRev = precheck.value.revisions.find((r) => r.id === input.revisionId);
  if (targetRev?.status === 'approved_ifc' || targetRev?.status === 'superseded') {
    return {
      ok: true,
      action: 'reconciled',
      targetStatus: targetRev.status,
      currentRevisionId: serverCurrentId,
      approvedBy: targetRev.approvedBy ?? null,
    };
  }
  if (serverCurrentId !== input.expectedCurrentRevisionId) {
    return {
      ok: false,
      kind: 'ifc_changed',
      serverCurrentRevisionId: serverCurrentId,
    };
  }
  return {
    ok: true,
    action: 'proceed',
    currentRevisionId: serverCurrentId,
  };
}

export type ApproveDrawingIfcWithPrecheckOutcome =
  | { ok: true; value: { reconciled: boolean } }
  | (Extract<DrawingsActionOutcome<never>, { ok: false }> & { sentAttempt: boolean });

export async function approveDrawingIfcWithPrecheckOnServer(
  client: DrawingsClient,
  input: {
    projectId: string;
    drawingId: string;
    revisionId: string;
    reviewNote?: string;
    expectedUpdatedAt?: string;
    expectedCurrentRevisionId: string | null;
    confirmed: boolean;
    idempotencyKey: string;
  },
  onKernelError?: (err: unknown) => void,
): Promise<ApproveDrawingIfcWithPrecheckOutcome> {
  if (!input.confirmed) {
    return {
      ok: false,
      kind: 'validation',
      code: 'HUMAN_CONFIRMATION_REQUIRED',
      message: null,
      sentAttempt: false,
    };
  }
  const precheck = await verifyDrawingIfcBeforeApprove(
    client,
    {
      projectId: input.projectId,
      drawingId: input.drawingId,
      revisionId: input.revisionId,
      expectedCurrentRevisionId: input.expectedCurrentRevisionId,
    },
    onKernelError,
  );
  if (!precheck.ok) {
    if (precheck.kind === 'ifc_changed') {
      return {
        ok: false,
        kind: 'conflict',
        code: 'PROJECT_DRAWING_IFC_CHANGED',
        message: null,
        sentAttempt: false,
      };
    }
    return { ...precheck, sentAttempt: false };
  }
  if (precheck.action === 'reconciled') {
    if (precheck.targetStatus === 'approved_ifc') {
      return { ok: true, value: { reconciled: true } };
    }
    return {
      ok: false,
      kind: 'conflict',
      code: 'PROJECT_DRAWING_REVISION_ALREADY_SUPERSEDED',
      message: null,
      sentAttempt: false,
    };
  }
  const outcome = await approveDrawingIfcOnServer(
    client,
    {
      projectId: input.projectId,
      drawingId: input.drawingId,
      revisionId: input.revisionId,
      reviewNote: input.reviewNote,
      expectedUpdatedAt: input.expectedUpdatedAt,
      confirmed: input.confirmed,
      idempotencyKey: input.idempotencyKey,
    },
    onKernelError,
  );
  if (outcome.ok) {
    return { ok: true, value: { reconciled: false } };
  }
  return { ...outcome, sentAttempt: true };
}

export async function approveDrawingIfcOnServer(
  client: DrawingsClient,
  input: {
    projectId: string;
    drawingId: string;
    revisionId: string;
    reviewNote?: string;
    expectedUpdatedAt?: string;
    confirmed: boolean;
    idempotencyKey: string;
  },
  onKernelError?: (err: unknown) => void,
): Promise<DrawingsActionOutcome<DrawingApproveIfcApiResult>> {
  if (!input.confirmed) {
    return { ok: false, kind: 'validation', code: 'HUMAN_CONFIRMATION_REQUIRED', message: null };
  }
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.drawingId) ||
    !isValidUuid(input.revisionId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  const reviewNote = (input.reviewNote ?? '').trim();
  if (
    reviewNote.length > MAX_DRAWING_REVIEW_NOTE_LEN ||
    hasForbiddenControlChars(reviewNote, true)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_REVIEW_NOTE', message: null };
  }
  try {
    const res = await client.projects.drawings.approveIfc({
      projectId: input.projectId,
      drawingId: input.drawingId,
      revisionId: input.revisionId,
      ...(reviewNote ? { reviewNote } : {}),
      ...(input.expectedUpdatedAt ? { expectedUpdatedAt: input.expectedUpdatedAt } : {}),
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyDrawingsError(error, onKernelError);
  }
}

export async function supersedeDrawingRevisionOnServer(
  client: DrawingsClient,
  input: {
    projectId: string;
    drawingId: string;
    revisionId: string;
    expectedUpdatedAt?: string;
    idempotencyKey: string;
  },
  onKernelError?: (err: unknown) => void,
): Promise<DrawingsActionOutcome<DrawingSupersedeApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.drawingId) ||
    !isValidUuid(input.revisionId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res = await client.projects.drawings.supersede({
      projectId: input.projectId,
      drawingId: input.drawingId,
      revisionId: input.revisionId,
      ...(input.expectedUpdatedAt ? { expectedUpdatedAt: input.expectedUpdatedAt } : {}),
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyDrawingsError(error, onKernelError);
  }
}

export async function deleteDrawingRevisionOnServer(
  client: DrawingsClient,
  input: {
    projectId: string;
    drawingId: string;
    revisionId: string;
    idempotencyKey: string;
  },
  onKernelError?: (err: unknown) => void,
): Promise<DrawingsActionOutcome<DrawingDeleteRevisionApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.drawingId) ||
    !isValidUuid(input.revisionId) ||
    !isValidUuid(input.idempotencyKey)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res = await client.projects.drawings.deleteRevision({
      projectId: input.projectId,
      drawingId: input.drawingId,
      revisionId: input.revisionId,
      idempotencyKey: input.idempotencyKey,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyDrawingsError(error, onKernelError);
  }
}

/**
 * Click-only metered @Vy (gm) IFC Readiness Advisor.
 * Never call automatically on mount, project switch, drawing selection, or filter change.
 */
export async function runDrawingAdvisorOnServer(
  client: DrawingsClient,
  input: {
    projectId: string;
    drawingId?: string | null;
    locale: Locale;
  },
  onKernelError?: (err: unknown) => void,
): Promise<DrawingsActionOutcome<DrawingAdvisorApiResult>> {
  if (
    !isValidUuid(input.projectId) ||
    (input.drawingId !== undefined && input.drawingId !== null && !isValidUuid(input.drawingId))
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_ID', message: null };
  }
  try {
    const res = await client.projects.drawingAdvisor.analyze({
      projectId: input.projectId,
      ...(input.drawingId ? { drawingId: input.drawingId } : {}),
      locale: input.locale,
    });
    return { ok: true, value: res };
  } catch (error) {
    return classifyDrawingsError(error, onKernelError);
  }
}

// ============================================================================
// Authenticated HTTP Revision Upload & Header-Only File Preview Fetch
// ============================================================================

export interface DrawingRevisionUploadResult {
  drawing: DrawingView;
  revision: DrawingRevisionItem;
  summary: DrawingSummary;
}

export interface DrawingRevisionHttpDeps {
  fetchFn?: typeof fetch;
  getAccessToken: () => Promise<string | null>;
  blobPort?: ReceiptBlobPort;
  onKernelError?: (err: unknown) => void;
}

async function parseHttpProblem(
  response: Response,
): Promise<{ code: string | null; message: string | null }> {
  try {
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { code: null, message: null };
    }
    const o = raw as Record<string, unknown>;
    const code = typeof o['code'] === 'string' && o['code'].trim() ? o['code'].trim() : null;
    const message =
      typeof o['detail'] === 'string' && o['detail'].trim()
        ? o['detail'].trim()
        : typeof o['message'] === 'string' && o['message'].trim()
          ? o['message'].trim()
          : typeof o['title'] === 'string' && o['title'].trim()
            ? o['title'].trim()
            : null;
    return { code, message };
  } catch {
    return { code: null, message: null };
  }
}

function classifyHttpStatus(
  status: number,
  problem: { code: string | null; message: string | null },
  onKernelError?: (err: unknown) => void,
): Extract<DrawingsActionOutcome<never>, { ok: false }> {
  const synthetic = { status, code: problem.code, message: problem.message };
  if (status === 401 || status === 403 || problem.code === 'MFA_REQUIRED') {
    onKernelError?.(synthetic);
  }
  if (problem.code === 'MFA_REQUIRED' || problem.code === 'STEP_UP_REQUIRED') {
    return { ok: false, kind: 'mfa', code: problem.code, message: problem.message, status };
  }
  if (status === 401) {
    return { ok: false, kind: 'auth', code: problem.code, message: problem.message, status };
  }
  if (status === 402 || problem.code === 'AI_BUDGET_EXHAUSTED') {
    return {
      ok: false,
      kind: 'budget_exhausted',
      code: problem.code ?? 'AI_BUDGET_EXHAUSTED',
      message: problem.message,
      status,
    };
  }
  if (status === 429) {
    return { ok: false, kind: 'busy', code: problem.code ?? 'RATE_LIMITED', message: problem.message, status };
  }
  if (problem.code === 'MODULE_OFF' || problem.code === 'MODULE_DISABLED') {
    return {
      ok: false,
      kind: 'module-disabled',
      code: problem.code,
      message: problem.message,
      status,
    };
  }
  if (status === 403) {
    return { ok: false, kind: 'forbidden', code: problem.code, message: problem.message, status };
  }
  if (status === 404) {
    return { ok: false, kind: 'not-found', code: problem.code, message: problem.message, status };
  }
  if (status === 409) {
    return { ok: false, kind: 'conflict', code: problem.code, message: problem.message, status };
  }
  if (status === 413 || status === 415 || status === 422) {
    return { ok: false, kind: 'validation', code: problem.code, message: problem.message, status };
  }
  if (status >= 500) {
    return { ok: false, kind: 'offline', code: problem.code, message: problem.message, status };
  }
  return { ok: false, kind: 'unknown', code: problem.code, message: problem.message, status };
}

/**
 * Uploads a drawing revision via multipart FormData to
 * POST /api/projects/:projectId/drawings/:drawingId/revisions.
 * Passes auth strictly via Bearer + x-org-slug headers (zero URL tokens).
 */
export async function uploadSingleDrawingRevisionOnServer(
  input: {
    serverUrl: string;
    orgSlug: string;
    projectId: string;
    drawingId: string;
    revisionCode: string;
    status: DrawingRevisionCreateStatus;
    changeSummary?: string;
    reviewNote?: string;
    clientUploadToken?: string;
    asset: CapturedReceiptAsset;
  },
  deps: DrawingRevisionHttpDeps,
): Promise<DrawingsActionOutcome<DrawingRevisionUploadResult>> {
  const origin = normalizeServerUrl(input.serverUrl);
  if (
    !origin ||
    !isValidOrgSlug(input.orgSlug) ||
    !isValidUuid(input.projectId) ||
    !isValidUuid(input.drawingId)
  ) {
    return { ok: false, kind: 'validation', code: 'INVALID_TARGET', message: null };
  }

  const formCheck = validateDrawingRevisionFormInput({
    revisionCode: input.revisionCode,
    status: input.status,
    changeSummary: input.changeSummary,
    reviewNote: input.reviewNote,
  });
  if (!formCheck.ok) {
    return { ok: false, kind: 'validation', code: formCheck.code, message: null };
  }

  const assetCheck = validateDrawingRevisionAsset(input.asset);
  if (!assetCheck.ok) {
    return {
      ok: false,
      kind: 'validation',
      code:
        assetCheck.reason === 'too_large'
          ? 'TOO_LARGE'
          : assetCheck.reason === 'unsupported_mime' || assetCheck.reason === 'mime_mismatch'
            ? 'UNSUPPORTED_FILE_TYPE'
            : 'INVALID_FILE',
      message: null,
    };
  }

  let effectiveBytes = assetCheck.value.bytes;
  if (!effectiveBytes && assetCheck.value.uri && deps.blobPort) {
    try {
      const read = await deps.blobPort.readBytes(assetCheck.value.uri);
      const recheck = validateDrawingRevisionAsset({
        ...input.asset,
        bytes: read,
        sizeBytes: read.byteLength,
      });
      if (!recheck.ok) {
        return {
          ok: false,
          kind: 'validation',
          code:
            recheck.reason === 'too_large'
              ? 'TOO_LARGE'
              : recheck.reason === 'unsupported_mime' || recheck.reason === 'mime_mismatch'
                ? 'UNSUPPORTED_FILE_TYPE'
                : 'INVALID_FILE',
          message: null,
        };
      }
      effectiveBytes = read;
    } catch {
      return { ok: false, kind: 'validation', code: 'INVALID_FILE', message: null };
    }
  }

  const accessToken = await deps.getAccessToken();
  if (!accessToken) {
    return { ok: false, kind: 'offline', code: 'NO_TOKEN', message: null };
  }

  const url = `${origin}/api/projects/${encodeURIComponent(input.projectId)}/drawings/${encodeURIComponent(input.drawingId)}/revisions`;
  const normalizedUploadToken =
    input.clientUploadToken && isValidUuid(input.clientUploadToken)
      ? input.clientUploadToken.toLowerCase()
      : null;
  const headers = {
    ...requestHeaders(accessToken, input.orgSlug),
    ...(normalizedUploadToken
      ? {
          'x-drawing-upload-token': normalizedUploadToken,
          'x-drawing-revision-code': formCheck.value.revisionCode,
        }
      : {}),
  };
  const fetchFn = deps.fetchFn ?? fetch;

  try {
    const form = new FormData();
    const isReactNative =
      typeof navigator !== 'undefined' &&
      (navigator as { product?: string }).product === 'ReactNative';
    if (isReactNative && assetCheck.value.uri) {
      form.append(
        'file',
        {
          uri: assetCheck.value.uri,
          name: assetCheck.value.filename,
          type: assetCheck.value.mimeType,
        } as unknown as Blob,
      );
    } else if (effectiveBytes) {
      const copy = new Uint8Array(effectiveBytes.byteLength);
      copy.set(effectiveBytes);
      const blob = new Blob([copy], { type: assetCheck.value.mimeType });
      form.append('file', blob, assetCheck.value.filename);
    } else if (assetCheck.value.uri) {
      form.append(
        'file',
        {
          uri: assetCheck.value.uri,
          name: assetCheck.value.filename,
          type: assetCheck.value.mimeType,
        } as unknown as Blob,
      );
    } else {
      return { ok: false, kind: 'validation', code: 'INVALID_FILE', message: null };
    }
    form.append('revisionCode', formCheck.value.revisionCode);
    form.append('status', formCheck.value.status);
    if (formCheck.value.changeSummary) {
      form.append('changeSummary', formCheck.value.changeSummary);
    }
    if (formCheck.value.reviewNote) {
      form.append('reviewNote', formCheck.value.reviewNote);
    }
    if (normalizedUploadToken) {
      form.append('clientUploadToken', normalizedUploadToken);
    }

    const response = await fetchFn(url, {
      method: 'POST',
      headers,
      body: form,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
    });
    if (!response.ok) {
      const problem = await parseHttpProblem(response);
      const classified = classifyHttpStatus(response.status, problem, deps.onKernelError);
      if (response.headers.get('x-drawing-upload-token-checked') === '1') {
        return { ...classified, uploadTokenChecked: true };
      }
      return classified;
    }
    const raw: unknown = await response.json();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, kind: 'unknown', code: 'INVALID_RESPONSE', message: null };
    }
    const o = raw as Record<string, unknown>;
    const drawing = o['drawing'] as DrawingView | undefined;
    const revision = o['revision'] as DrawingRevisionItem | undefined;
    const summary = o['summary'] as DrawingSummary | undefined;
    if (
      !drawing ||
      !revision ||
      !summary ||
      typeof drawing.id !== 'string' ||
      typeof revision.id !== 'string'
    ) {
      return { ok: false, kind: 'unknown', code: 'INVALID_RESPONSE', message: null };
    }
    return { ok: true, value: { drawing, revision, summary } };
  } catch (error) {
    return classifyDrawingsError(error, deps.onKernelError);
  }
}

export type DrawingRevisionPreviewData =
  | {
      kind: 'image';
      mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
      dataUri: string;
      sizeBytes: number;
    }
  | {
      kind: 'pdf';
      mimeType: 'application/pdf';
      sizeBytes: number;
    };

/**
 * Fetches a drawing revision file strictly with Bearer + x-org-slug headers (ZERO query-string tokens)
 * from GET /api/projects/drawings/revisions/:id, verifies response MIME & magic bytes against
 * the 4-MIME allowlist, and converts images to an in-memory data URI.
 */
export async function fetchDrawingRevisionFileOnServer(
  input: {
    serverUrl: string;
    orgSlug: string;
    revisionId: string;
    signal?: AbortSignal;
  },
  deps: Pick<DrawingRevisionHttpDeps, 'fetchFn' | 'getAccessToken' | 'onKernelError'>,
): Promise<DrawingsActionOutcome<DrawingRevisionPreviewData>> {
  const origin = normalizeServerUrl(input.serverUrl);
  if (!origin || !isValidOrgSlug(input.orgSlug) || !isValidUuid(input.revisionId)) {
    return { ok: false, kind: 'validation', code: 'INVALID_TARGET', message: null };
  }

  const accessToken = await deps.getAccessToken();
  if (!accessToken) {
    return { ok: false, kind: 'offline', code: 'NO_TOKEN', message: null };
  }

  const url = `${origin}/api/projects/drawings/revisions/${encodeURIComponent(input.revisionId)}`;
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
      const classified = classifyHttpStatus(response.status, problem, deps.onKernelError);
      if (response.headers.get('x-drawing-upload-token-checked') === '1') {
        return { ...classified, uploadTokenChecked: true };
      }
      return classified;
    }

    const declaredMime = normalizeReceiptMimeType(response.headers.get('content-type'));
    if (!isAllowedDrawingRevisionMime(declaredMime)) {
      return { ok: false, kind: 'validation', code: 'UNSUPPORTED_FILE_TYPE', message: null };
    }

    const rawLength = response.headers.get('content-length');
    if (rawLength) {
      const parsedLen = Number(rawLength.trim());
      if (Number.isFinite(parsedLen) && parsedLen > MAX_DRAWING_REVISION_BYTES) {
        return { ok: false, kind: 'validation', code: 'TOO_LARGE', message: null };
      }
    }

    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_DRAWING_REVISION_BYTES) {
      return { ok: false, kind: 'validation', code: 'TOO_LARGE', message: null };
    }

    const sniffed = sniffReceiptBytes(bytes);
    if (!isAllowedDrawingRevisionMime(sniffed) || sniffed !== declaredMime) {
      return { ok: false, kind: 'validation', code: 'UNSUPPORTED_FILE_TYPE', message: null };
    }

    if (sniffed === 'application/pdf') {
      return {
        ok: true,
        value: {
          kind: 'pdf',
          mimeType: 'application/pdf',
          sizeBytes: bytes.byteLength,
        },
      };
    }

    const base64 = encodeDrawingBytesToBase64(bytes);
    return {
      ok: true,
      value: {
        kind: 'image',
        mimeType: sniffed,
        dataUri: `data:${sniffed};base64,${base64}`,
        sizeBytes: bytes.byteLength,
      },
    };
  } catch (error) {
    return classifyDrawingsError(error, deps.onKernelError);
  }
}

// ============================================================================
// Single-Flight FIFO Offline Queue Flusher (retry/backoff + conflict surfacing)
// ============================================================================

export type DrawingsFlushStoppedReason =
  | 'done'
  | 'offline'
  | 'auth'
  | 'mfa'
  | 'busy'
  | 'scope_changed'
  | 'storage_error';

export interface FlushDrawingsQueueResult {
  state: DrawingsQueueState;
  syncedCount: number;
  failedCount: number;
  remainingCount: number;
  stoppedReason: DrawingsFlushStoppedReason;
}

const activeFlushesByScope = new Set<string>();

function isRetryableOutcome(
  outcome: Extract<DrawingsActionOutcome<never>, { ok: false }>,
): boolean {
  return outcome.kind === 'offline' || outcome.kind === 'busy' || outcome.kind === 'unknown';
}

export async function flushDrawingsQueue(deps: {
  queue: TeamworkDrawingsQueue;
  scope: TeamworkQueueScope;
  client: DrawingsClient;
  getAccessToken: () => Promise<string | null>;
  blobPort?: ReceiptBlobPort;
  fetchFn?: typeof fetch;
  forceRetry?: boolean;
  isScopeStillActive?: () => boolean;
  onKernelError?: (err: unknown) => void;
  nowMs?: () => number;
}): Promise<FlushDrawingsQueueResult> {
  const scope = normalizeScope(deps.scope);
  if (!scope) {
    return {
      state: emptyDrawingsQueueState(),
      syncedCount: 0,
      failedCount: 0,
      remainingCount: 0,
      stoppedReason: 'scope_changed',
    };
  }
  const lockKey = `${scope.serverUrl}|${scope.orgId}|${scope.orgSlug}|${scope.userId}`;
  if (activeFlushesByScope.has(lockKey)) {
    const cur = await deps.queue.load(scope);
    return {
      state: cur,
      syncedCount: 0,
      failedCount: 0,
      remainingCount: countDrawingsQueueItems(cur),
      stoppedReason: 'busy',
    };
  }

  activeFlushesByScope.add(lockKey);
  const now = deps.nowMs ?? Date.now;
  let syncedCount = 0;
  let failedCount = 0;
  let stoppedReason: DrawingsFlushStoppedReason = 'done';

  try {
    const startEpoch = deps.queue.epoch();
    let state = await deps.queue.load(scope);
    if (countDrawingsQueueItems(state) === 0) {
      return { state, syncedCount: 0, failedCount: 0, remainingCount: 0, stoppedReason: 'done' };
    }

    const checkActive = (): boolean =>
      deps.queue.epoch() === startEpoch && (deps.isScopeStillActive ? deps.isScopeStillActive() : true);

    const commitUpdate = async (
      mutator: (current: DrawingsQueueState) => DrawingsQueueState,
    ): Promise<boolean> => {
      if (!checkActive()) {
        stoppedReason = 'scope_changed';
        return false;
      }
      const res = await deps.queue.update(scope, mutator, { expectedEpoch: startEpoch });
      if (!res.applied) {
        stoppedReason = 'scope_changed';
        return false;
      }
      state = res.state;
      return true;
    };

    // 1. Drain queued create-drawing drafts FIFO (re-reading each item by localId before send
    // so mid-flush discards are skipped and mid-flush enqueues/wipes are never overwritten).
    const drawingIds = state.drawings.map((d) => d.localId);
    for (const localId of drawingIds) {
      if (!checkActive()) {
        stoppedReason = 'scope_changed';
        break;
      }
      state = await deps.queue.load(scope);
      const item = state.drawings.find((d) => d.localId === localId);
      if (!item) continue;

      const nowMs = now();
      if (item.outcomeUnknown && nowMs - item.createdAt > DRAWINGS_IDEMPOTENCY_WINDOW_MS) {
        if (
          item.status !== 'failed' ||
          item.retryable ||
          item.lastErrorCode !== DRAWING_IDEMPOTENCY_EXPIRED_CODE
        ) {
          failedCount += 1;
          const ok = await commitUpdate((fresh) => ({
            ...fresh,
            drawings: fresh.drawings.map((d) =>
              d.localId === item.localId
                ? {
                    ...d,
                    status: 'failed' as const,
                    nextRetryAt: null,
                    lastErrorCode: DRAWING_IDEMPOTENCY_EXPIRED_CODE,
                    lastError: null,
                    retryable: false,
                  }
                : d,
            ),
          }));
          if (!ok) break;
        }
        continue;
      }
      if (!deps.forceRetry) {
        if (!isQueuedDrawingOpAutoRetryEligible(item, nowMs)) continue;
        if (item.nextRetryAt !== null && item.nextRetryAt > nowMs) continue;
      } else if (!item.retryable) {
        continue;
      }

      const outcome = await createDrawingOnServer(
        deps.client,
        {
          projectId: item.projectId,
          drawingNumber: item.drawingNumber,
          title: item.title,
          discipline: item.discipline,
          sheetSize: item.sheetSize,
          scaleLabel: item.scaleLabel,
          description: item.description,
          portalVisible: item.portalVisible,
          idempotencyKey: item.idempotencyKey,
        },
        deps.onKernelError,
      );

      if (outcome.ok) {
        syncedCount += 1;
        const ok = await commitUpdate((fresh) => ({
          ...fresh,
          drawings: fresh.drawings.filter((d) => d.localId !== item.localId),
        }));
        if (!ok) break;
        continue;
      }

      if (outcome.kind === 'mfa' || outcome.kind === 'auth') {
        stoppedReason = outcome.kind;
        break;
      }

      const nextAttempts = item.attempts + 1;
      const retryable = isRetryableOutcome(outcome);
      const canAutoRetry = retryable && nextAttempts < DRAWINGS_QUEUE_MAX_ATTEMPTS;
      const delayMs = computeDrawingsRetryDelayMs(nextAttempts);
      failedCount += 1;
      const ok = await commitUpdate((fresh) => ({
        ...fresh,
        drawings: fresh.drawings.map((d) =>
          d.localId === item.localId
            ? {
                ...d,
                status: canAutoRetry ? ('pending' as const) : ('failed' as const),
                attempts: nextAttempts,
                nextRetryAt: canAutoRetry ? now() + delayMs : null,
                lastErrorCode: outcome.code,
                lastError: outcome.message,
                retryable,
                outcomeUnknown:
                  Boolean(d.outcomeUnknown) ||
                  outcome.kind === 'offline' ||
                  outcome.kind === 'unknown',
              }
            : d,
        ),
      }));
      if (!ok) break;
      if (outcome.kind === 'offline') {
        stoppedReason = 'offline';
        break;
      }
    }

    // 2. Drain queued drawing revision uploads FIFO
    if (stoppedReason === 'done') {
      state = await deps.queue.load(scope);
      const revisionIds = state.revisions.map((r) => r.localId);
      for (const localId of revisionIds) {
        if (!checkActive()) {
          stoppedReason = 'scope_changed';
          break;
        }
        state = await deps.queue.load(scope);
        const item = state.revisions.find((r) => r.localId === localId);
        if (!item) continue;

        const nowMs = now();
        if (!deps.forceRetry) {
          if (!isQueuedDrawingRevisionAutoRetryEligible(item)) continue;
          if (item.nextRetryAt !== null && item.nextRetryAt > nowMs) continue;
        } else if (!item.retryable) {
          continue;
        }

        const priorOutcomeUnknown = Boolean(item.outcomeUnknown);
        if (!priorOutcomeUnknown) {
          // Persist outcomeUnknown before sending the multipart POST so if the app is killed
          // after the server commits (and strips EXIF, changing SHA-256) but before queue removal,
          // the next retry can safely reconcile the server revision on REVISION_CODE_TAKEN.
          const marked = await commitUpdate((fresh) => ({
            ...fresh,
            revisions: fresh.revisions.map((r) =>
              r.localId === item.localId ? { ...r, outcomeUnknown: true } : r,
            ),
          }));
          if (!marked) break;
        }

        const outcome = await uploadSingleDrawingRevisionOnServer(
          {
            serverUrl: scope.serverUrl,
            orgSlug: scope.orgSlug,
            projectId: item.projectId,
            drawingId: item.drawingId,
            revisionCode: item.revisionCode,
            status: item.revisionStatus,
            changeSummary: item.changeSummary,
            reviewNote: item.reviewNote,
            clientUploadToken: item.clientUploadToken ?? item.localId,
            asset: {
              uri: item.localUri,
              filename: item.filename,
              mimeType: item.mimeType,
              sizeBytes: item.sizeBytes,
            },
          },
          {
            fetchFn: deps.fetchFn,
            getAccessToken: deps.getAccessToken,
            blobPort: deps.blobPort,
            onKernelError: deps.onKernelError,
          },
        );

        if (outcome.ok) {
          syncedCount += 1;
          const ok = await commitUpdate((fresh) => ({
            ...fresh,
            revisions: fresh.revisions.filter((r) => r.localId !== item.localId),
          }));
          if (!ok) break;
          continue;
        }

        if (outcome.kind === 'mfa' || outcome.kind === 'auth') {
          if (!priorOutcomeUnknown) {
            await commitUpdate((fresh) => ({
              ...fresh,
              revisions: fresh.revisions.map((r) =>
                r.localId === item.localId ? { ...r, outcomeUnknown: false } : r,
              ),
            }));
          }
          stoppedReason = outcome.kind;
          break;
        }

        // When the server actually queried `clientUploadToken` and confirmed no match
        // (`x-drawing-upload-token-checked: 1`), never fall back to fuzzy metadata matching
        // (which could drop a different photo with the same revisionCode/filename). Still
        // allow an exact `sha256` + `revisionCode` match so uploads originally committed
        // pre-deploy with `client_upload_token = NULL` can reconcile safely.
        const serverCheckedToken = Boolean(
          (item.clientUploadToken ?? item.localId) && outcome.uploadTokenChecked === true,
        );
        if (
          (outcome.code === 'PROJECT_DRAWING_REVISION_CODE_TAKEN' ||
            outcome.code === 'PROJECT_DRAWING_REVISION_LIMIT') &&
          (item.sha256 || (!serverCheckedToken && item.outcomeUnknown))
        ) {
          const checkOutcome = await getDrawingOnServer(
            deps.client,
            { projectId: item.projectId, drawingId: item.drawingId },
            deps.onKernelError,
          );
          if (
            checkOutcome.ok &&
            checkOutcome.value.revisions.some((r) =>
              serverCheckedToken
                ? Boolean(
                    item.sha256 &&
                      r.revisionCode.toLowerCase() === item.revisionCode.toLowerCase() &&
                      r.sha256.toLowerCase() === item.sha256.toLowerCase(),
                  )
                : matchesReconciledServerRevision(item, r, { userId: scope.userId, nowMs: now() }),
            )
          ) {
            syncedCount += 1;
            const ok = await commitUpdate((fresh) => ({
              ...fresh,
              revisions: fresh.revisions.filter((r) => r.localId !== item.localId),
            }));
            if (!ok) break;
            continue;
          }
        }

        const nextAttempts = item.attempts + 1;
        const retryable = isRetryableOutcome(outcome);
        const canAutoRetry = retryable && nextAttempts < DRAWINGS_QUEUE_MAX_ATTEMPTS;
        const delayMs = computeDrawingsRetryDelayMs(nextAttempts);
        const nextOutcomeUnknown =
          priorOutcomeUnknown || outcome.kind === 'offline' || outcome.kind === 'unknown';
        failedCount += 1;
        const ok = await commitUpdate((fresh) => ({
          ...fresh,
          revisions: fresh.revisions.map((r) =>
            r.localId === item.localId
              ? {
                  ...r,
                  status: canAutoRetry ? ('pending' as const) : ('failed' as const),
                  attempts: nextAttempts,
                  nextRetryAt: canAutoRetry ? now() + delayMs : null,
                  lastErrorCode: outcome.code,
                  lastError: outcome.message,
                  retryable,
                  outcomeUnknown: nextOutcomeUnknown,
                }
              : r,
          ),
        }));
        if (!ok) break;
        if (outcome.kind === 'offline') {
          stoppedReason = 'offline';
          break;
        }
      }
    }

    // 3. Drain queued IFC approvals / supersede actions FIFO
    if (stoppedReason === 'done') {
      state = await deps.queue.load(scope);
      const actionIds = state.actions.map((a) => a.localId);
      for (const localId of actionIds) {
        if (!checkActive()) {
          stoppedReason = 'scope_changed';
          break;
        }
        state = await deps.queue.load(scope);
        const item = state.actions.find((a) => a.localId === localId);
        if (!item) continue;

        const nowMs = now();
        if (item.outcomeUnknown && nowMs - item.createdAt > DRAWINGS_IDEMPOTENCY_WINDOW_MS) {
          if (
            item.status !== 'failed' ||
            item.retryable ||
            item.lastErrorCode !== DRAWING_IDEMPOTENCY_EXPIRED_CODE
          ) {
            failedCount += 1;
            const ok = await commitUpdate((fresh) => ({
              ...fresh,
              actions: fresh.actions.map((a) =>
                a.localId === item.localId
                  ? {
                      ...a,
                      status: 'failed' as const,
                      nextRetryAt: null,
                      lastErrorCode: DRAWING_IDEMPOTENCY_EXPIRED_CODE,
                      lastError: null,
                      retryable: false,
                    }
                  : a,
              ),
            }));
            if (!ok) break;
          }
          continue;
        }
        if (!deps.forceRetry) {
          if (!isQueuedDrawingOpAutoRetryEligible(item, nowMs)) continue;
          if (item.nextRetryAt !== null && item.nextRetryAt > nowMs) continue;
        } else if (!item.retryable) {
          continue;
        }

        // Shared IFC-drift safety precheck for every queued IFC approval (including outcomeUnknown):
        if (item.kind === 'approve_ifc') {
          const precheck = await verifyDrawingIfcBeforeApprove(
            deps.client,
            {
              projectId: item.projectId,
              drawingId: item.drawingId,
              revisionId: item.revisionId,
              expectedCurrentRevisionId: item.expectedCurrentRevisionId ?? null,
            },
            deps.onKernelError,
          );
          if (!precheck.ok) {
            if (precheck.kind === 'ifc_changed') {
              failedCount += 1;
              const ok = await commitUpdate((fresh) => ({
                ...fresh,
                actions: fresh.actions.map((a) =>
                  a.localId === item.localId
                    ? {
                        ...a,
                        status: 'failed' as const,
                        attempts: a.attempts + 1,
                        nextRetryAt: null,
                        lastErrorCode: 'PROJECT_DRAWING_IFC_CHANGED',
                        lastError: null,
                        retryable: false,
                      }
                    : a,
                ),
              }));
              if (!ok) break;
              continue;
            }
            if (precheck.kind === 'mfa' || precheck.kind === 'auth') {
              stoppedReason = precheck.kind;
              break;
            }
            // Only abort the whole flush on genuine connectivity loss (no HTTP 5xx response);
            // a 5xx response on one drawing's precheck records attempts/backoff and continues so
            // it cannot spin-block other queued actions indefinitely.
            if (
              precheck.kind === 'offline' &&
              (precheck.status === undefined || precheck.status === null || precheck.status < 500)
            ) {
              stoppedReason = 'offline';
              break;
            }
            const nextAttempts = item.attempts + 1;
            const retryable = isRetryableOutcome(precheck);
            const canAutoRetry = retryable && nextAttempts < DRAWINGS_QUEUE_MAX_ATTEMPTS;
            const delayMs = computeDrawingsRetryDelayMs(nextAttempts);
            failedCount += 1;
            const ok = await commitUpdate((fresh) => ({
              ...fresh,
              actions: fresh.actions.map((a) =>
                a.localId === item.localId
                  ? {
                      ...a,
                      status: canAutoRetry ? ('pending' as const) : ('failed' as const),
                      attempts: nextAttempts,
                      nextRetryAt: canAutoRetry ? now() + delayMs : null,
                      lastErrorCode: precheck.code,
                      lastError: precheck.message,
                      retryable,
                    }
                  : a,
              ),
            }));
            if (!ok) break;
            continue;
          }

          if (precheck.action === 'reconciled') {
            const supersededWasAppliedByThisUser =
              precheck.targetStatus === 'superseded' &&
              Boolean(item.outcomeUnknown) &&
              precheck.approvedBy === scope.userId;

            if (precheck.targetStatus === 'superseded' && !supersededWasAppliedByThisUser) {
              failedCount += 1;
              const ok = await commitUpdate((fresh) => ({
                ...fresh,
                actions: fresh.actions.map((a) =>
                  a.localId === item.localId
                    ? {
                        ...a,
                        status: 'failed' as const,
                        attempts: a.attempts + 1,
                        nextRetryAt: null,
                        lastErrorCode: 'PROJECT_DRAWING_REVISION_ALREADY_SUPERSEDED',
                        lastError: null,
                        retryable: false,
                      }
                    : a,
                ),
              }));
              if (!ok) break;
              continue;
            }

            syncedCount += 1;
            const reconciledCurrentId = precheck.currentRevisionId;
            const prevExpectedId = item.expectedCurrentRevisionId ?? null;
            const ok = await commitUpdate((fresh) => {
              const itemIdx = fresh.actions.findIndex((a) => a.localId === item.localId);
              return {
                ...fresh,
                actions: fresh.actions.flatMap((a, idx) => {
                  if (a.localId === item.localId) return [];
                  if (
                    itemIdx >= 0 &&
                    idx > itemIdx &&
                    precheck.targetStatus === 'approved_ifc' &&
                    a.kind === 'approve_ifc' &&
                    a.projectId.toLowerCase() === item.projectId.toLowerCase() &&
                    a.drawingId.toLowerCase() === item.drawingId.toLowerCase() &&
                    (a.expectedCurrentRevisionId ?? null) === prevExpectedId
                  ) {
                    return [{ ...a, expectedCurrentRevisionId: reconciledCurrentId }];
                  }
                  return [a];
                }),
              };
            });
            if (!ok) break;
            continue;
          }
        }

        const outcome =
          item.kind === 'approve_ifc'
            ? await approveDrawingIfcOnServer(
                deps.client,
                {
                  projectId: item.projectId,
                  drawingId: item.drawingId,
                  revisionId: item.revisionId,
                  reviewNote: item.reviewNote || undefined,
                  expectedUpdatedAt: item.expectedUpdatedAt ?? undefined,
                  confirmed: true,
                  idempotencyKey: item.idempotencyKey,
                },
                deps.onKernelError,
              )
            : await supersedeDrawingRevisionOnServer(
                deps.client,
                {
                  projectId: item.projectId,
                  drawingId: item.drawingId,
                  revisionId: item.revisionId,
                  expectedUpdatedAt: item.expectedUpdatedAt ?? undefined,
                  idempotencyKey: item.idempotencyKey,
                },
                deps.onKernelError,
              );

        if (outcome.ok) {
          syncedCount += 1;
          const nextCurrentId = outcome.value.drawing.currentRevision?.id ?? null;
          const prevCurrentId =
            item.kind === 'supersede'
              ? item.revisionId
              : (item.expectedCurrentRevisionId ?? null);
          const ok = await commitUpdate((fresh) => {
            const itemIdx = fresh.actions.findIndex((a) => a.localId === item.localId);
            return {
              ...fresh,
              actions: fresh.actions.flatMap((a, idx) => {
                if (a.localId === item.localId) return [];
                if (
                  itemIdx >= 0 &&
                  idx > itemIdx &&
                  a.kind === 'approve_ifc' &&
                  a.projectId.toLowerCase() === item.projectId.toLowerCase() &&
                  a.drawingId.toLowerCase() === item.drawingId.toLowerCase() &&
                  (a.expectedCurrentRevisionId ?? null) === prevCurrentId
                ) {
                  return [{ ...a, expectedCurrentRevisionId: nextCurrentId }];
                }
                return [a];
              }),
            };
          });
          if (!ok) break;
          continue;
        }

        if (outcome.kind === 'mfa' || outcome.kind === 'auth') {
          stoppedReason = outcome.kind;
          break;
        }

        const nextAttempts = item.attempts + 1;
        const retryable = isRetryableOutcome(outcome);
        const canAutoRetry = retryable && nextAttempts < DRAWINGS_QUEUE_MAX_ATTEMPTS;
        const delayMs = computeDrawingsRetryDelayMs(nextAttempts);
        failedCount += 1;
        const ok = await commitUpdate((fresh) => ({
          ...fresh,
          actions: fresh.actions.map((a) =>
            a.localId === item.localId
              ? {
                  ...a,
                  status: canAutoRetry ? ('pending' as const) : ('failed' as const),
                  attempts: nextAttempts,
                  nextRetryAt: canAutoRetry ? now() + delayMs : null,
                  lastErrorCode: outcome.code,
                  lastError: outcome.message,
                  retryable,
                  outcomeUnknown:
                    Boolean(a.outcomeUnknown) ||
                    outcome.kind === 'offline' ||
                    outcome.kind === 'unknown',
                }
              : a,
          ),
        }));
        if (!ok) break;
        if (outcome.kind === 'offline') {
          stoppedReason = 'offline';
          break;
        }
      }
    }

    const finalState = checkActive()
      ? await deps.queue.load(scope).catch(() => state)
      : emptyDrawingsQueueState();
    return {
      state: finalState,
      syncedCount,
      failedCount,
      remainingCount: countDrawingsQueueItems(finalState),
      stoppedReason,
    };
  } catch {
    const fallback = await deps.queue.load(scope).catch(() => emptyDrawingsQueueState());
    return {
      state: fallback,
      syncedCount,
      failedCount,
      remainingCount: countDrawingsQueueItems(fallback),
      stoppedReason: 'storage_error',
    };
  } finally {
    activeFlushesByScope.delete(lockKey);
  }
}
