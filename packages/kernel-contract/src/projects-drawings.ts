// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 44B Slice 1 (#13028): Project Drawing & Document Revision
// Register contracts and Client Portal latest-only IFC schemas.
import { z } from 'zod';
import { zId } from './schemas.ts';

const noNul = (s: string) => !s.includes('\u0000');

export const PROJECT_DRAWING_NUMBER_MAX = 64;
export const PROJECT_DRAWING_TITLE_MAX = 200;
export const PROJECT_DRAWING_SHEET_SIZE_MAX = 32;
export const PROJECT_DRAWING_SCALE_LABEL_MAX = 32;
export const PROJECT_DRAWING_DESCRIPTION_MAX = 4000;
export const PROJECT_DRAWING_LIST_LIMIT_MAX = 200;
export const PROJECT_DRAWING_PORTAL_LIST_MAX = 200;

export const PROJECT_DRAWING_REVISION_CODE_MAX = 32;
export const PROJECT_DRAWING_REVISION_FILENAME_MAX = 255;
export const PROJECT_DRAWING_REVISION_CHANGE_SUMMARY_MAX = 4000;
export const PROJECT_DRAWING_REVISION_REVIEW_NOTE_MAX = 4000;
export const PROJECT_DRAWING_REVISION_MAX_BYTES = 25 * 1024 * 1024;
export const PROJECT_DRAWING_REVISIONS_MAX_PER_DRAWING = 100;

export const PROJECT_DRAWING_DISCIPLINES_CONTRACT = [
  'architectural',
  'structural',
  'mep',
  'interior',
  'civil',
  'shop_drawing',
  'other',
] as const;
export type ProjectDrawingDisciplineContract =
  (typeof PROJECT_DRAWING_DISCIPLINES_CONTRACT)[number];
export const zProjectDrawingDiscipline = z.enum(PROJECT_DRAWING_DISCIPLINES_CONTRACT);

// Matches kernel outbox event code constraint (packages/kernel-runtime/src/event-payload.ts):
// ASCII code token with no whitespace so drawing numbers and revision codes never fail
// outbox event validation on projects.drawing* commands.
export const PROJECT_DRAWING_CODE_PATTERN = /^[A-Za-z0-9+-][A-Za-z0-9_.:/+=,-]*$/;

export const PROJECT_DRAWING_STATUSES_CONTRACT = ['active', 'archived'] as const;
export type ProjectDrawingStatusContract = (typeof PROJECT_DRAWING_STATUSES_CONTRACT)[number];
export const zProjectDrawingStatus = z.enum(PROJECT_DRAWING_STATUSES_CONTRACT);

export const PROJECT_DRAWING_IFC_FILTERS_CONTRACT = ['all', 'has_ifc', 'missing_ifc'] as const;
export type ProjectDrawingIfcFilterContract =
  (typeof PROJECT_DRAWING_IFC_FILTERS_CONTRACT)[number];
export const zProjectDrawingIfcFilter = z.enum(PROJECT_DRAWING_IFC_FILTERS_CONTRACT);

export const PROJECT_DRAWING_REVISION_STATUSES_CONTRACT = [
  'draft',
  'in_review',
  'approved_ifc',
  'superseded',
] as const;
export type ProjectDrawingRevisionStatusContract =
  (typeof PROJECT_DRAWING_REVISION_STATUSES_CONTRACT)[number];
export const zProjectDrawingRevisionStatus = z.enum(PROJECT_DRAWING_REVISION_STATUSES_CONTRACT);

export const PROJECT_DRAWING_REVISION_CREATE_STATUSES_CONTRACT = ['draft', 'in_review'] as const;
export type ProjectDrawingRevisionCreateStatusContract =
  (typeof PROJECT_DRAWING_REVISION_CREATE_STATUSES_CONTRACT)[number];
export const zProjectDrawingRevisionCreateStatus = z.enum(
  PROJECT_DRAWING_REVISION_CREATE_STATUSES_CONTRACT,
);

export const PROJECT_DRAWING_REVISION_ALLOWED_MIMES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;
export type ProjectDrawingRevisionAllowedMime =
  (typeof PROJECT_DRAWING_REVISION_ALLOWED_MIMES)[number];
export const zProjectDrawingRevisionAllowedMime = z.enum(PROJECT_DRAWING_REVISION_ALLOWED_MIMES);

const STORAGE_KEY_PATTERN =
  /^projects\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

const zExpectedUpdatedAt = z
  .string()
  .min(1)
  .max(64)
  .refine(noNul, 'NUL is not allowed');

// ---------------------------------------------------------------------------
// Internal Authenticated DTOs
// ---------------------------------------------------------------------------

export interface ProjectDrawingRevisionItem {
  id: string;
  projectId: string;
  drawingId: string;
  revisionCode: string;
  status: ProjectDrawingRevisionStatusContract;
  isCurrent: boolean;
  filename: string;
  mimeType: ProjectDrawingRevisionAllowedMime;
  byteSize: number;
  sha256: string;
  changeSummary: string;
  reviewNote: string;
  approvedBy: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
  supersededAt: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectDrawingRevisionItem: z.ZodType<
  ProjectDrawingRevisionItem,
  ProjectDrawingRevisionItem
> = z.strictObject({
  id: zId,
  projectId: zId,
  drawingId: zId,
  revisionCode: z.string().min(1).max(PROJECT_DRAWING_REVISION_CODE_MAX),
  status: zProjectDrawingRevisionStatus,
  isCurrent: z.boolean(),
  filename: z.string().min(1).max(PROJECT_DRAWING_REVISION_FILENAME_MAX),
  mimeType: zProjectDrawingRevisionAllowedMime,
  byteSize: z.number().int().min(1).max(PROJECT_DRAWING_REVISION_MAX_BYTES),
  sha256: z.string().regex(SHA256_PATTERN),
  changeSummary: z.string().max(PROJECT_DRAWING_REVISION_CHANGE_SUMMARY_MAX),
  reviewNote: z.string().max(PROJECT_DRAWING_REVISION_REVIEW_NOTE_MAX),
  approvedBy: zId.nullable(),
  approvedByName: z.string().nullable(),
  approvedAt: z.string().nullable(),
  supersededAt: z.string().nullable(),
  createdBy: zId,
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectDrawingView {
  id: string;
  projectId: string;
  drawingNumber: string;
  title: string;
  discipline: ProjectDrawingDisciplineContract;
  sheetSize: string;
  scaleLabel: string;
  description: string;
  status: ProjectDrawingStatusContract;
  portalVisible: boolean;
  revisionCount: number;
  currentRevision: ProjectDrawingRevisionItem | null;
  latestRevision: ProjectDrawingRevisionItem | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectDrawingView: z.ZodType<ProjectDrawingView, ProjectDrawingView> =
  z.strictObject({
    id: zId,
    projectId: zId,
    drawingNumber: z.string().min(1).max(PROJECT_DRAWING_NUMBER_MAX),
    title: z.string().min(1).max(PROJECT_DRAWING_TITLE_MAX),
    discipline: zProjectDrawingDiscipline,
    sheetSize: z.string().max(PROJECT_DRAWING_SHEET_SIZE_MAX),
    scaleLabel: z.string().max(PROJECT_DRAWING_SCALE_LABEL_MAX),
    description: z.string().max(PROJECT_DRAWING_DESCRIPTION_MAX),
    status: zProjectDrawingStatus,
    portalVisible: z.boolean(),
    revisionCount: z.number().int().nonnegative(),
    currentRevision: zProjectDrawingRevisionItem.nullable(),
    latestRevision: zProjectDrawingRevisionItem.nullable(),
    createdBy: zId,
    createdByName: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  });

export interface ProjectDrawingSummary {
  totalDrawings: number;
  activeDrawings: number;
  archivedDrawings: number;
  withCurrentIfc: number;
  missingIfc: number;
  portalVisibleCount: number;
  totalRevisions: number;
  pendingReviewRevisions: number;
}

export const zProjectDrawingSummary: z.ZodType<ProjectDrawingSummary, ProjectDrawingSummary> =
  z.strictObject({
    totalDrawings: z.number().int().nonnegative(),
    activeDrawings: z.number().int().nonnegative(),
    archivedDrawings: z.number().int().nonnegative(),
    withCurrentIfc: z.number().int().nonnegative(),
    missingIfc: z.number().int().nonnegative(),
    portalVisibleCount: z.number().int().nonnegative(),
    totalRevisions: z.number().int().nonnegative(),
    pendingReviewRevisions: z.number().int().nonnegative(),
  });

export interface ProjectDrawingListResult {
  items: ProjectDrawingView[];
  summary: ProjectDrawingSummary;
  canManage: boolean;
}

export const zProjectDrawingListResult: z.ZodType<
  ProjectDrawingListResult,
  ProjectDrawingListResult
> = z.strictObject({
  items: z.array(zProjectDrawingView),
  summary: zProjectDrawingSummary,
  canManage: z.boolean(),
});

export interface ProjectDrawingDetail {
  drawing: ProjectDrawingView;
  revisions: ProjectDrawingRevisionItem[];
  canManage: boolean;
}

export const zProjectDrawingDetail: z.ZodType<ProjectDrawingDetail, ProjectDrawingDetail> =
  z.strictObject({
    drawing: zProjectDrawingView,
    revisions: z.array(zProjectDrawingRevisionItem),
    canManage: z.boolean(),
  });

export interface ProjectDrawingMutateResult {
  drawing: ProjectDrawingView;
  summary: ProjectDrawingSummary;
}

export const zProjectDrawingMutateResult: z.ZodType<
  ProjectDrawingMutateResult,
  ProjectDrawingMutateResult
> = z.strictObject({
  drawing: zProjectDrawingView,
  summary: zProjectDrawingSummary,
});

export interface ProjectDrawingDeleteResult {
  projectId: string;
  drawingId: string;
  deleted: true;
  summary: ProjectDrawingSummary;
}

export const zProjectDrawingDeleteResult: z.ZodType<
  ProjectDrawingDeleteResult,
  ProjectDrawingDeleteResult
> = z.strictObject({
  projectId: zId,
  drawingId: zId,
  deleted: z.literal(true),
  summary: zProjectDrawingSummary,
});

export interface ProjectDrawingRevisionListResult {
  items: ProjectDrawingRevisionItem[];
}

export const zProjectDrawingRevisionListResult: z.ZodType<
  ProjectDrawingRevisionListResult,
  ProjectDrawingRevisionListResult
> = z.strictObject({
  items: z.array(zProjectDrawingRevisionItem),
});

export interface ProjectDrawingRevisionMutateResult {
  drawing: ProjectDrawingView;
  revision: ProjectDrawingRevisionItem;
  summary: ProjectDrawingSummary;
}

export const zProjectDrawingRevisionMutateResult: z.ZodType<
  ProjectDrawingRevisionMutateResult,
  ProjectDrawingRevisionMutateResult
> = z.strictObject({
  drawing: zProjectDrawingView,
  revision: zProjectDrawingRevisionItem,
  summary: zProjectDrawingSummary,
});

export interface ProjectDrawingRevisionDeleteResult {
  projectId: string;
  drawingId: string;
  revisionId: string;
  deleted: true;
  summary: ProjectDrawingSummary;
}

export const zProjectDrawingRevisionDeleteResult: z.ZodType<
  ProjectDrawingRevisionDeleteResult,
  ProjectDrawingRevisionDeleteResult
> = z.strictObject({
  projectId: zId,
  drawingId: zId,
  revisionId: zId,
  deleted: z.literal(true),
  summary: zProjectDrawingSummary,
});

// ---------------------------------------------------------------------------
// Client Portal Public DTOs (latest-only current approved_ifc)
// ---------------------------------------------------------------------------

export interface ProjectPortalPublicDrawingRevision {
  id: string;
  revisionCode: string;
  filename: string;
  mimeType: ProjectDrawingRevisionAllowedMime;
  byteSize: number;
  changeSummary: string;
  approvedAt: string;
}

export const zProjectPortalPublicDrawingRevision: z.ZodType<
  ProjectPortalPublicDrawingRevision,
  ProjectPortalPublicDrawingRevision
> = z.strictObject({
  id: zId,
  revisionCode: z.string().min(1).max(PROJECT_DRAWING_REVISION_CODE_MAX),
  filename: z.string().min(1).max(PROJECT_DRAWING_REVISION_FILENAME_MAX),
  mimeType: zProjectDrawingRevisionAllowedMime,
  byteSize: z.number().int().min(1).max(PROJECT_DRAWING_REVISION_MAX_BYTES),
  changeSummary: z.string().max(PROJECT_DRAWING_REVISION_CHANGE_SUMMARY_MAX),
  approvedAt: z.string(),
});

export interface ProjectPortalPublicDrawing {
  id: string;
  drawingNumber: string;
  title: string;
  discipline: ProjectDrawingDisciplineContract;
  sheetSize: string;
  scaleLabel: string;
  description: string;
  currentRevision: ProjectPortalPublicDrawingRevision;
}

export const zProjectPortalPublicDrawing: z.ZodType<
  ProjectPortalPublicDrawing,
  ProjectPortalPublicDrawing
> = z.strictObject({
  id: zId,
  drawingNumber: z.string().min(1).max(PROJECT_DRAWING_NUMBER_MAX),
  title: z.string().min(1).max(PROJECT_DRAWING_TITLE_MAX),
  discipline: zProjectDrawingDiscipline,
  sheetSize: z.string().max(PROJECT_DRAWING_SHEET_SIZE_MAX),
  scaleLabel: z.string().max(PROJECT_DRAWING_SCALE_LABEL_MAX),
  description: z.string().max(PROJECT_DRAWING_DESCRIPTION_MAX),
  currentRevision: zProjectPortalPublicDrawingRevision,
});

// ---------------------------------------------------------------------------
// Command & Query Inputs
// ---------------------------------------------------------------------------

export const zProjectDrawingListInput = z.strictObject({
  projectId: zId,
  discipline: zProjectDrawingDiscipline.optional(),
  status: zProjectDrawingStatus.optional(),
  ifcFilter: zProjectDrawingIfcFilter.optional(),
  portalVisible: z.boolean().optional(),
  search: z.string().trim().max(120).refine(noNul, 'NUL is not allowed').optional(),
  limit: z.number().int().min(1).max(PROJECT_DRAWING_LIST_LIMIT_MAX).default(100),
});
export type ProjectDrawingListInput = z.infer<typeof zProjectDrawingListInput>;

export const zProjectDrawingGetInput = z.strictObject({
  projectId: zId,
  drawingId: zId,
});
export type ProjectDrawingGetInput = z.infer<typeof zProjectDrawingGetInput>;

export const zProjectDrawingCreateInput = z.strictObject({
  projectId: zId,
  drawingNumber: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_DRAWING_NUMBER_MAX)
    .refine(noNul, 'NUL is not allowed')
    .regex(
      PROJECT_DRAWING_CODE_PATTERN,
      'Drawing number must be an ASCII code without whitespace',
    ),
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_DRAWING_TITLE_MAX)
    .refine(noNul, 'NUL is not allowed'),
  discipline: zProjectDrawingDiscipline.default('other'),
  sheetSize: z
    .string()
    .trim()
    .max(PROJECT_DRAWING_SHEET_SIZE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  scaleLabel: z
    .string()
    .trim()
    .max(PROJECT_DRAWING_SCALE_LABEL_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  description: z
    .string()
    .trim()
    .max(PROJECT_DRAWING_DESCRIPTION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  portalVisible: z.boolean().default(false),
});
export type ProjectDrawingCreateInput = z.infer<typeof zProjectDrawingCreateInput>;

export const zProjectDrawingUpdateInput = z.strictObject({
  projectId: zId,
  drawingId: zId,
  drawingNumber: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_DRAWING_NUMBER_MAX)
    .refine(noNul, 'NUL is not allowed')
    .regex(
      PROJECT_DRAWING_CODE_PATTERN,
      'Drawing number must be an ASCII code without whitespace',
    )
    .optional(),
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_DRAWING_TITLE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  discipline: zProjectDrawingDiscipline.optional(),
  sheetSize: z
    .string()
    .trim()
    .max(PROJECT_DRAWING_SHEET_SIZE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  scaleLabel: z
    .string()
    .trim()
    .max(PROJECT_DRAWING_SCALE_LABEL_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  description: z
    .string()
    .trim()
    .max(PROJECT_DRAWING_DESCRIPTION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  portalVisible: z.boolean().optional(),
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
});
export type ProjectDrawingUpdateInput = z.infer<typeof zProjectDrawingUpdateInput>;

export const zProjectDrawingArchiveInput = z.strictObject({
  projectId: zId,
  drawingId: zId,
  status: zProjectDrawingStatus.default('archived'),
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
});
export type ProjectDrawingArchiveInput = z.infer<typeof zProjectDrawingArchiveInput>;

export const zProjectDrawingDeleteInput = z.strictObject({
  projectId: zId,
  drawingId: zId,
});
export type ProjectDrawingDeleteInput = z.infer<typeof zProjectDrawingDeleteInput>;

export const zProjectDrawingRevisionListInput = z.strictObject({
  projectId: zId,
  drawingId: zId,
});
export type ProjectDrawingRevisionListInput = z.infer<typeof zProjectDrawingRevisionListInput>;

// Internal command input used by POST /api/projects/:projectId/drawings/:drawingId/revisions.
// Not exposed over oRPC so clients cannot register forged storage_keys without uploading bytes.
export const zProjectDrawingRevisionCreateInput = z.strictObject({
  projectId: zId,
  drawingId: zId,
  revisionId: zId,
  revisionCode: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_DRAWING_REVISION_CODE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .regex(
      PROJECT_DRAWING_CODE_PATTERN,
      'Revision code must be an ASCII code without whitespace',
    ),
  status: zProjectDrawingRevisionCreateStatus.default('draft'),
  storageKey: z.string().regex(STORAGE_KEY_PATTERN, 'Invalid drawing revision storage key'),
  filename: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_DRAWING_REVISION_FILENAME_MAX)
    .refine(noNul, 'NUL is not allowed'),
  mimeType: zProjectDrawingRevisionAllowedMime,
  byteSize: z.number().int().min(1).max(PROJECT_DRAWING_REVISION_MAX_BYTES),
  sha256: z.string().regex(SHA256_PATTERN, 'Invalid SHA-256 digest'),
  changeSummary: z
    .string()
    .trim()
    .max(PROJECT_DRAWING_REVISION_CHANGE_SUMMARY_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  reviewNote: z
    .string()
    .trim()
    .max(PROJECT_DRAWING_REVISION_REVIEW_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  storageReservationId: zId.optional(),
  clientUploadToken: zId.optional(),
});
export type ProjectDrawingRevisionCreateInput = z.infer<
  typeof zProjectDrawingRevisionCreateInput
>;

export const zProjectDrawingRevisionFindByUploadTokenInput = z.strictObject({
  projectId: zId,
  drawingId: zId,
  clientUploadToken: zId,
});
export type ProjectDrawingRevisionFindByUploadTokenInput = z.infer<
  typeof zProjectDrawingRevisionFindByUploadTokenInput
>;

export const zProjectDrawingRevisionApproveIfcInput = z.strictObject({
  projectId: zId,
  drawingId: zId,
  revisionId: zId,
  reviewNote: z
    .string()
    .trim()
    .max(PROJECT_DRAWING_REVISION_REVIEW_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
});
export type ProjectDrawingRevisionApproveIfcInput = z.infer<
  typeof zProjectDrawingRevisionApproveIfcInput
>;

export const zProjectDrawingRevisionSupersedeInput = z.strictObject({
  projectId: zId,
  drawingId: zId,
  revisionId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
});
export type ProjectDrawingRevisionSupersedeInput = z.infer<
  typeof zProjectDrawingRevisionSupersedeInput
>;

export const zProjectDrawingRevisionDeleteInput = z.strictObject({
  projectId: zId,
  drawingId: zId,
  revisionId: zId,
});
export type ProjectDrawingRevisionDeleteInput = z.infer<
  typeof zProjectDrawingRevisionDeleteInput
>;

export const zProjectDrawingRevisionDownloadMetaInput = z.strictObject({
  revisionId: zId,
});
export type ProjectDrawingRevisionDownloadMetaInput = z.infer<
  typeof zProjectDrawingRevisionDownloadMetaInput
>;
