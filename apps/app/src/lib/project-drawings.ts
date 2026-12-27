// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 44B Slice 2: Typed client helpers, file pre-validation,
// RBAC and lifecycle guards, error code extractors, and authenticated
// multipart upload / blob download helpers for Project Drawing & Document
// Revision Studio.
import {
  PROJECT_DRAWING_LIST_LIMIT_MAX,
  PROJECT_DRAWING_REVISION_ALLOWED_MIMES,
  PROJECT_DRAWING_REVISION_CHANGE_SUMMARY_MAX,
  PROJECT_DRAWING_REVISION_CODE_MAX,
  PROJECT_DRAWING_REVISION_MAX_BYTES,
  PROJECT_DRAWING_REVISION_REVIEW_NOTE_MAX,
  PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING,
  zProjectDrawingRevisionMutateResult,
  type ProjectDrawingRevisionAllowedMime,
  type ProjectDrawingRevisionCreateStatusContract,
  type ProjectDrawingRevisionItem,
  type ProjectDrawingRevisionMutateResult,
  type ProjectDrawingRevisionStatusContract,
  type ProjectDrawingStatusContract,
  type ProjectDrawingView,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import { apiErrorFromResponse, retryWhileBusy } from './errors.ts';

export const PROJECT_DRAWING_INITIAL_LIMIT = 50;
export const PROJECT_DRAWING_PAGE_STEP = 50;
export const PROJECT_DRAWING_MAX_LIMIT = PROJECT_DRAWING_LIST_LIMIT_MAX;

// Matches kernel outbox event code constraint (packages/kernel-runtime/src/event-payload.ts):
// ASCII code token with no whitespace so drawing numbers and revision codes never fail
// outbox event validation on projects.drawing* commands.
export const PROJECT_DRAWING_CODE_PATTERN = /^[A-Za-z0-9+-][A-Za-z0-9_.:/+=,-]*$/;

export function isValidProjectDrawingCode(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length > 0 && PROJECT_DRAWING_CODE_PATTERN.test(trimmed);
}

export const PROJECT_DRAWING_REVISION_ALLOWED_EXTENSIONS = [
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
] as const;

export const PROJECT_DRAWING_REVISION_ACCEPT_ATTR =
  PROJECT_DRAWING_REVISION_ALLOWED_EXTENSIONS.join(',');

const ALLOWED_EXT_SET = new Set<string>(PROJECT_DRAWING_REVISION_ALLOWED_EXTENSIONS);
const ALLOWED_MIME_SET = new Set<string>(PROJECT_DRAWING_REVISION_ALLOWED_MIMES);
const IMAGE_MIME_SET = new Set<string>(['image/png', 'image/jpeg', 'image/webp']);
const BLOCKED_EXT_SET = new Set<string>([
  '.svg',
  '.svgz',
  '.html',
  '.htm',
  '.xhtml',
  '.xml',
  '.js',
  '.mjs',
  '.cjs',
  '.css',
]);
const BLOCKED_MIME_SET = new Set<string>([
  'image/svg+xml',
  'text/html',
  'application/xhtml+xml',
  'application/xml',
  'text/xml',
  'text/javascript',
  'application/javascript',
]);

export type ProjectDrawingIfcFilter = 'all' | 'has_ifc' | 'missing_ifc';
export type ProjectDrawingPortalFilter = 'all' | 'visible' | 'hidden';

export type ProjectDrawingFileValidationReason =
  | 'empty'
  | 'tooLarge'
  | 'blockedExtension'
  | 'unsupportedType';

export type ProjectDrawingFileValidationResult =
  | { ok: true }
  | { ok: false; reason: ProjectDrawingFileValidationReason };

// ---------------------------------------------------------------------------
// File Pre-Validation & MIME Classification
// ---------------------------------------------------------------------------

function extractLowerDotExtension(name: string | null | undefined): string {
  if (!name) return '';
  const trimmed = name.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) return '';
  return trimmed.slice(dot).toLowerCase();
}

function normalizeMime(type: string | null | undefined): string {
  if (!type) return '';
  return type.split(';')[0]?.trim().toLowerCase() ?? '';
}

function isBrowserAliasMimeForExt(mime: string, ext: string): boolean {
  if (ext === '.jpg' || ext === '.jpeg') {
    return mime === 'image/jpg' || mime === 'image/pjpeg';
  }
  if (ext === '.png') {
    return mime === 'image/x-png';
  }
  if (ext === '.pdf') {
    return mime === 'application/x-pdf';
  }
  return false;
}

export function isSafeDrawingRevisionMime(
  mime: string | null | undefined,
): mime is ProjectDrawingRevisionAllowedMime {
  return ALLOWED_MIME_SET.has(normalizeMime(mime));
}

export function isDrawingImageMime(mime: string | null | undefined): boolean {
  return IMAGE_MIME_SET.has(normalizeMime(mime));
}

export function isDrawingPdfMime(mime: string | null | undefined): boolean {
  return normalizeMime(mime) === 'application/pdf';
}

export function drawingMimeShortLabel(mime: ProjectDrawingRevisionAllowedMime): string {
  if (mime === 'application/pdf') return 'PDF';
  if (mime === 'image/png') return 'PNG';
  if (mime === 'image/jpeg') return 'JPEG';
  return 'WebP';
}

export function shortSha256(sha256: string): string {
  return sha256.trim().slice(0, 12);
}

/**
 * Client-side pre-validation matching Wave 44B S1 server enforcement:
 * <= 25 MiB, PDF/PNG/JPEG/WebP only, explicitly rejecting SVG/HTML/XML/JS.
 */
export function validateProjectDrawingRevisionFile(file: {
  name?: string | null;
  type?: string | null;
  size?: number | null;
}): ProjectDrawingFileValidationResult {
  if (typeof file.size === 'number' && file.size <= 0) {
    return { ok: false, reason: 'empty' };
  }
  if (typeof file.size === 'number' && file.size > PROJECT_DRAWING_REVISION_MAX_BYTES) {
    return { ok: false, reason: 'tooLarge' };
  }

  const ext = extractLowerDotExtension(file.name);
  const mime = normalizeMime(file.type);

  if (BLOCKED_EXT_SET.has(ext) || BLOCKED_MIME_SET.has(mime)) {
    return { ok: false, reason: 'blockedExtension' };
  }

  if (ext) {
    if (!ALLOWED_EXT_SET.has(ext)) {
      return { ok: false, reason: 'unsupportedType' };
    }
    if (
      mime &&
      mime !== 'application/octet-stream' &&
      !ALLOWED_MIME_SET.has(mime) &&
      !isBrowserAliasMimeForExt(mime, ext)
    ) {
      return { ok: false, reason: 'unsupportedType' };
    }
    return { ok: true };
  }

  if (mime && ALLOWED_MIME_SET.has(mime)) {
    return { ok: true };
  }

  return { ok: false, reason: 'unsupportedType' };
}

// ---------------------------------------------------------------------------
// Badge Variants & Client Filters
// ---------------------------------------------------------------------------

export function drawingStatusBadgeVariant(
  status: ProjectDrawingStatusContract,
): 'success' | 'outline' {
  return status === 'active' ? 'success' : 'outline';
}

export function drawingRevisionStatusBadgeVariant(
  status: ProjectDrawingRevisionStatusContract,
): 'success' | 'warning' | 'brand' | 'outline' {
  if (status === 'approved_ifc') return 'success';
  if (status === 'in_review') return 'warning';
  if (status === 'draft') return 'brand';
  return 'outline';
}

export function matchesDrawingIfcFilter(
  drawing: Pick<ProjectDrawingView, 'status' | 'currentRevision'>,
  filter: ProjectDrawingIfcFilter,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'has_ifc') return drawing.currentRevision !== null;
  return drawing.status === 'active' && drawing.currentRevision === null;
}

// ---------------------------------------------------------------------------
// RBAC & Lifecycle Guards (1:1 parity with modules/projects/src/drawings.ts)
// ---------------------------------------------------------------------------

export interface DrawingProjectGateOpts {
  canManage: boolean;
  projectStatus: ProjectStatus;
  isTemplate?: boolean | undefined;
}

export function effectiveCanManageDrawings(opts: DrawingProjectGateOpts): boolean {
  return opts.canManage === true && opts.projectStatus !== 'archived' && opts.isTemplate !== true;
}

export function canMutateDrawing(
  drawing: Pick<ProjectDrawingView, 'status'>,
  opts: DrawingProjectGateOpts,
): boolean {
  return effectiveCanManageDrawings(opts) && drawing.status === 'active';
}

export function canDeleteDrawing(
  revisions: readonly Pick<ProjectDrawingRevisionItem, 'status'>[],
  opts: DrawingProjectGateOpts,
): boolean {
  if (!effectiveCanManageDrawings(opts)) return false;
  return !revisions.some((r) => r.status === 'approved_ifc' || r.status === 'superseded');
}

export function canUploadDrawingRevision(
  drawing: Pick<ProjectDrawingView, 'status'>,
  revisionCount: number,
  opts: DrawingProjectGateOpts,
): boolean {
  return (
    canMutateDrawing(drawing, opts) && revisionCount < PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING
  );
}

export function canApproveIfcRevision(
  drawing: Pick<ProjectDrawingView, 'status'>,
  revision: Pick<ProjectDrawingRevisionItem, 'status'>,
  opts: DrawingProjectGateOpts,
): boolean {
  return (
    canMutateDrawing(drawing, opts) &&
    (revision.status === 'draft' || revision.status === 'in_review')
  );
}

export function canSupersedeRevision(
  drawing: Pick<ProjectDrawingView, 'status'>,
  revision: Pick<ProjectDrawingRevisionItem, 'status'>,
  opts: DrawingProjectGateOpts,
): boolean {
  return canMutateDrawing(drawing, opts) && revision.status !== 'superseded';
}

export function canDeleteDrawingRevision(
  drawing: Pick<ProjectDrawingView, 'status'>,
  revision: Pick<ProjectDrawingRevisionItem, 'status'>,
  opts: DrawingProjectGateOpts,
): boolean {
  return (
    canMutateDrawing(drawing, opts) &&
    (revision.status === 'draft' || revision.status === 'in_review')
  );
}

// ---------------------------------------------------------------------------
// Error Code Extractors
// ---------------------------------------------------------------------------

export function extractDrawingErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: unknown; data?: { code?: unknown } };
  if (typeof e.data?.code === 'string' && e.data.code) return e.data.code;
  if (typeof e.code === 'string' && e.code) return e.code;
  return null;
}

export function isDrawingStaleError(err: unknown): boolean {
  return extractDrawingErrorCode(err) === 'PROJECT_DRAWING_STALE';
}

export function isDrawingRevisionStaleError(err: unknown): boolean {
  return extractDrawingErrorCode(err) === 'PROJECT_DRAWING_REVISION_STALE';
}

export function isDrawingNumberTakenError(err: unknown): boolean {
  return extractDrawingErrorCode(err) === 'PROJECT_DRAWING_NUMBER_TAKEN';
}

export function isDrawingArchivedError(err: unknown): boolean {
  return extractDrawingErrorCode(err) === 'PROJECT_DRAWING_ARCHIVED';
}

export function isDrawingHasImmutableRevisionsError(err: unknown): boolean {
  return extractDrawingErrorCode(err) === 'PROJECT_DRAWING_HAS_IMMUTABLE_REVISIONS';
}

export function isDrawingRevisionCodeTakenError(err: unknown): boolean {
  return extractDrawingErrorCode(err) === 'PROJECT_DRAWING_REVISION_CODE_TAKEN';
}

export function isDrawingRevisionImmutableError(err: unknown): boolean {
  return extractDrawingErrorCode(err) === 'PROJECT_DRAWING_REVISION_IMMUTABLE';
}

export function isDrawingRevisionLimitError(err: unknown): boolean {
  return extractDrawingErrorCode(err) === 'PROJECT_DRAWING_REVISION_LIMIT';
}

export function isDrawingRevisionAlreadySupersededError(err: unknown): boolean {
  return extractDrawingErrorCode(err) === 'PROJECT_DRAWING_REVISION_ALREADY_SUPERSEDED';
}

// ---------------------------------------------------------------------------
// Authenticated Drawing Revision HTTP Upload & Download Helpers
// ---------------------------------------------------------------------------

export function projectDrawingRevisionUploadPath(projectId: string, drawingId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/drawings/${encodeURIComponent(drawingId)}/revisions`;
}

export function projectDrawingRevisionDownloadPath(revisionId: string): string {
  return `/api/projects/drawings/revisions/${encodeURIComponent(revisionId)}`;
}

export type AuthenticatedDrawingApiFetch = (
  path: string,
  init?: RequestInit & { orgSlug?: string | null },
) => Promise<Response>;

async function resolveApiFetch(
  doApiFetch?: AuthenticatedDrawingApiFetch,
): Promise<AuthenticatedDrawingApiFetch> {
  if (doApiFetch) return doApiFetch;
  const mod = await import('./http-fetch.ts');
  return mod.apiFetch;
}

/**
 * Uploads a PDF/PNG/JPEG/WebP drawing revision via multipart POST
 * `/api/projects/:projectId/drawings/:drawingId/revisions`.
 */
export async function uploadProjectDrawingRevision(input: {
  projectId: string;
  drawingId: string;
  file: File;
  revisionCode: string;
  status: ProjectDrawingRevisionCreateStatusContract;
  changeSummary?: string | null | undefined;
  reviewNote?: string | null | undefined;
  orgSlug?: string | null | undefined;
  doApiFetch?: AuthenticatedDrawingApiFetch | undefined;
}): Promise<ProjectDrawingRevisionMutateResult> {
  const checked = validateProjectDrawingRevisionFile(input.file);
  if (!checked.ok) {
    throw new Error(`PROJECT_DRAWING_FILE_INVALID:${checked.reason}`);
  }
  const revisionCode = input.revisionCode.trim();
  if (
    !revisionCode ||
    revisionCode.length > PROJECT_DRAWING_REVISION_CODE_MAX ||
    !isValidProjectDrawingCode(revisionCode)
  ) {
    throw new Error('PROJECT_DRAWING_REVISION_CODE_INVALID');
  }
  const changeSummary = (input.changeSummary ?? '').trim();
  if (changeSummary.length > PROJECT_DRAWING_REVISION_CHANGE_SUMMARY_MAX) {
    throw new Error('PROJECT_DRAWING_CHANGE_SUMMARY_TOO_LONG');
  }
  const reviewNote = (input.reviewNote ?? '').trim();
  if (reviewNote.length > PROJECT_DRAWING_REVISION_REVIEW_NOTE_MAX) {
    throw new Error('PROJECT_DRAWING_REVIEW_NOTE_TOO_LONG');
  }

  const form = new FormData();
  form.append('file', input.file, input.file.name || 'drawing-revision.pdf');
  form.append('revisionCode', revisionCode);
  form.append('status', input.status);
  if (changeSummary) {
    form.append('changeSummary', changeSummary);
  }
  if (reviewNote) {
    form.append('reviewNote', reviewNote);
  }

  const fetchImpl = await resolveApiFetch(input.doApiFetch);
  const response = await retryWhileBusy(async () => {
    const res = await fetchImpl(
      projectDrawingRevisionUploadPath(input.projectId, input.drawingId),
      {
        method: 'POST',
        body: form,
        ...(input.orgSlug === undefined ? {} : { orgSlug: input.orgSlug }),
      },
    );
    if (!res.ok) {
      throw await apiErrorFromResponse(res);
    }
    return res;
  });
  const json: unknown = await response.json();
  return zProjectDrawingRevisionMutateResult.parse(json);
}

/**
 * Fetches an authenticated drawing revision blob via GET
 * `/api/projects/drawings/revisions/:id` and verifies its MIME is PDF/PNG/JPEG/WebP.
 */
export async function fetchProjectDrawingRevisionBlob(input: {
  revisionId: string;
  orgSlug?: string | null | undefined;
  signal?: AbortSignal | undefined;
  doApiFetch?: AuthenticatedDrawingApiFetch | undefined;
}): Promise<Blob> {
  const fetchImpl = await resolveApiFetch(input.doApiFetch);
  const response = await fetchImpl(projectDrawingRevisionDownloadPath(input.revisionId), {
    method: 'GET',
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.orgSlug === undefined ? {} : { orgSlug: input.orgSlug }),
  });
  if (!response.ok) {
    throw await apiErrorFromResponse(response);
  }
  const headerMime = normalizeMime(response.headers.get('content-type'));
  if (!headerMime || BLOCKED_MIME_SET.has(headerMime) || !isSafeDrawingRevisionMime(headerMime)) {
    throw new Error('UNSUPPORTED_FILE_TYPE');
  }
  const blob = await response.blob();
  const blobMime = normalizeMime(blob.type);
  if (blobMime && (BLOCKED_MIME_SET.has(blobMime) || !isSafeDrawingRevisionMime(blobMime))) {
    throw new Error('UNSUPPORTED_FILE_TYPE');
  }
  return blob;
}
