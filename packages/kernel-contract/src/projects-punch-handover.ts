// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 42B Slice 1 (#12670): Project Punch List / Snag List,
// Site Verification Photos, and Client Handover Sign-Off contracts.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (s: string) => !s.includes('\u0000');

export const PROJECT_PUNCH_ITEM_CODE_MAX = 64;
export const PROJECT_PUNCH_ITEM_TITLE_MAX = 200;
export const PROJECT_PUNCH_ITEM_DESCRIPTION_MAX = 4000;
export const PROJECT_PUNCH_ITEM_LOCATION_MAX = 200;
export const PROJECT_PUNCH_ITEM_RESOLUTION_NOTE_MAX = 4000;
export const PROJECT_PUNCH_ITEM_PHOTO_CAPTION_MAX = 500;
export const PROJECT_PUNCH_ITEM_PHOTO_FILENAME_MAX = 255;
export const PROJECT_PUNCH_ITEM_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export const PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM = 30;
export const PROJECT_PUNCH_ITEM_LIST_LIMIT_MAX = 100;

export const PROJECT_HANDOVER_NUMBER_MAX = 64;
export const PROJECT_HANDOVER_TITLE_MAX = 200;
export const PROJECT_HANDOVER_SCOPE_SUMMARY_MAX = 8000;
export const PROJECT_HANDOVER_CLIENT_NAME_MAX = 200;
export const PROJECT_HANDOVER_CLIENT_CONTACT_MAX = 200;
export const PROJECT_HANDOVER_SIGNED_BY_MAX = 200;
export const PROJECT_HANDOVER_LIST_LIMIT_MAX = 50;
export const PROJECT_HANDOVER_PORTAL_LIST_MAX = 20;

export const PROJECT_PUNCH_ITEM_SEVERITIES_CONTRACT = ['critical', 'major', 'minor'] as const;
export type ProjectPunchItemSeverityContract = (typeof PROJECT_PUNCH_ITEM_SEVERITIES_CONTRACT)[number];
export const zProjectPunchItemSeverity = z.enum(PROJECT_PUNCH_ITEM_SEVERITIES_CONTRACT);

export const PROJECT_PUNCH_ITEM_STATUSES_CONTRACT = [
  'open',
  'in_progress',
  'ready_for_verify',
  'verified',
  'waived',
] as const;
export type ProjectPunchItemStatusContract = (typeof PROJECT_PUNCH_ITEM_STATUSES_CONTRACT)[number];
export const zProjectPunchItemStatus = z.enum(PROJECT_PUNCH_ITEM_STATUSES_CONTRACT);

export const PROJECT_PUNCH_ITEM_PHOTO_KINDS_CONTRACT = ['before', 'after', 'verification'] as const;
export type ProjectPunchItemPhotoKindContract = (typeof PROJECT_PUNCH_ITEM_PHOTO_KINDS_CONTRACT)[number];
export const zProjectPunchItemPhotoKind = z.enum(PROJECT_PUNCH_ITEM_PHOTO_KINDS_CONTRACT);

export const PROJECT_PUNCH_ITEM_PHOTO_ALLOWED_MIMES = [
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;
export type ProjectPunchItemPhotoAllowedMime = (typeof PROJECT_PUNCH_ITEM_PHOTO_ALLOWED_MIMES)[number];
export const zProjectPunchItemPhotoAllowedMime = z.enum(PROJECT_PUNCH_ITEM_PHOTO_ALLOWED_MIMES);

export const PROJECT_HANDOVER_STATUSES_CONTRACT = ['draft', 'ready', 'signed', 'voided'] as const;
export type ProjectHandoverStatusContract = (typeof PROJECT_HANDOVER_STATUSES_CONTRACT)[number];
export const zProjectHandoverStatus = z.enum(PROJECT_HANDOVER_STATUSES_CONTRACT);

export const PROJECT_HANDOVER_PORTAL_STATUSES = ['ready', 'signed'] as const;
export type ProjectHandoverPortalStatus = (typeof PROJECT_HANDOVER_PORTAL_STATUSES)[number];
export const zProjectHandoverPortalStatus = z.enum(PROJECT_HANDOVER_PORTAL_STATUSES);

const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STORAGE_KEY_PATTERN = /^projects\/[0-9a-f-]{36}\/[0-9a-f-]{36}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

const zCodeInput = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_PUNCH_ITEM_CODE_MAX)
  .regex(CODE_PATTERN, 'Code must start with a letter or digit and use letters, digits, ., _, or -');

const zExpectedUpdatedAt = z
  .string()
  .min(1)
  .max(64)
  .refine(noNul, 'NUL is not allowed');

// ---------------------------------------------------------------------------
// Punch Item & Photo DTOs
// ---------------------------------------------------------------------------

export interface ProjectPunchItemPhotoItem {
  id: string;
  projectId: string;
  punchItemId: string;
  kind: ProjectPunchItemPhotoKindContract;
  storageKey: string;
  caption: string;
  filename: string;
  contentType: ProjectPunchItemPhotoAllowedMime | null;
  sizeBytes: number | null;
  sha256: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
}

export const zProjectPunchItemPhotoItem: z.ZodType<
  ProjectPunchItemPhotoItem,
  ProjectPunchItemPhotoItem
> = z.strictObject({
  id: zId,
  projectId: zId,
  punchItemId: zId,
  kind: zProjectPunchItemPhotoKind,
  storageKey: z.string().min(1).max(300),
  caption: z.string().max(PROJECT_PUNCH_ITEM_PHOTO_CAPTION_MAX),
  filename: z.string().max(PROJECT_PUNCH_ITEM_PHOTO_FILENAME_MAX),
  contentType: zProjectPunchItemPhotoAllowedMime.nullable(),
  sizeBytes: z.number().int().min(1).max(PROJECT_PUNCH_ITEM_PHOTO_MAX_BYTES).nullable(),
  sha256: z.string().regex(SHA256_PATTERN).nullable(),
  createdBy: zId,
  createdByName: z.string().nullable(),
  createdAt: z.string(),
});

export interface ProjectPunchItemView {
  id: string;
  projectId: string;
  code: string;
  title: string;
  description: string;
  location: string;
  severity: ProjectPunchItemSeverityContract;
  status: ProjectPunchItemStatusContract;
  assigneeMemberId: string | null;
  assigneeMemberName: string | null;
  subcontractId: string | null;
  subcontractCode: string | null;
  subcontractTitle: string | null;
  taskId: string | null;
  dueDate: string | null;
  verifiedBy: string | null;
  verifiedByName: string | null;
  verifiedAt: string | null;
  resolutionNote: string;
  tainted: boolean;
  photoCount: number;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectPunchItemView: z.ZodType<
  ProjectPunchItemView,
  ProjectPunchItemView
> = z.strictObject({
  id: zId,
  projectId: zId,
  code: z.string().min(1).max(PROJECT_PUNCH_ITEM_CODE_MAX),
  title: z.string().min(1).max(PROJECT_PUNCH_ITEM_TITLE_MAX),
  description: z.string().max(PROJECT_PUNCH_ITEM_DESCRIPTION_MAX),
  location: z.string().max(PROJECT_PUNCH_ITEM_LOCATION_MAX),
  severity: zProjectPunchItemSeverity,
  status: zProjectPunchItemStatus,
  assigneeMemberId: zId.nullable(),
  assigneeMemberName: z.string().nullable(),
  subcontractId: zId.nullable(),
  subcontractCode: z.string().nullable(),
  subcontractTitle: z.string().nullable(),
  taskId: zId.nullable(),
  dueDate: zLocalDate.nullable(),
  verifiedBy: zId.nullable(),
  verifiedByName: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  resolutionNote: z.string().max(PROJECT_PUNCH_ITEM_RESOLUTION_NOTE_MAX),
  tainted: z.boolean(),
  photoCount: z.number().int().nonnegative(),
  createdBy: zId,
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectPunchListSummary {
  projectId: string;
  total: number;
  openCount: number;
  inProgressCount: number;
  readyForVerifyCount: number;
  verifiedCount: number;
  waivedCount: number;
  openCriticalCount: number;
  openMajorCount: number;
  openMinorCount: number;
  overdueCount: number;
  readyForHandover: boolean;
}

export const zProjectPunchListSummary: z.ZodType<
  ProjectPunchListSummary,
  ProjectPunchListSummary
> = z.strictObject({
  projectId: zId,
  total: z.number().int().nonnegative(),
  openCount: z.number().int().nonnegative(),
  inProgressCount: z.number().int().nonnegative(),
  readyForVerifyCount: z.number().int().nonnegative(),
  verifiedCount: z.number().int().nonnegative(),
  waivedCount: z.number().int().nonnegative(),
  openCriticalCount: z.number().int().nonnegative(),
  openMajorCount: z.number().int().nonnegative(),
  openMinorCount: z.number().int().nonnegative(),
  overdueCount: z.number().int().nonnegative(),
  readyForHandover: z.boolean(),
});

// ---------------------------------------------------------------------------
// Handover DTOs
// ---------------------------------------------------------------------------

export interface ProjectHandoverView {
  id: string;
  projectId: string;
  handoverNumber: string;
  title: string;
  handoverDate: string;
  status: ProjectHandoverStatusContract;
  scopeSummary: string;
  clientName: string;
  clientContact: string;
  signedByClientName: string | null;
  signedAt: string | null;
  signEnvelopeId: string | null;
  portalVisible: boolean;
  openCriticalAcknowledged: boolean;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectHandoverView: z.ZodType<
  ProjectHandoverView,
  ProjectHandoverView
> = z.strictObject({
  id: zId,
  projectId: zId,
  handoverNumber: z.string().min(1).max(PROJECT_HANDOVER_NUMBER_MAX),
  title: z.string().min(1).max(PROJECT_HANDOVER_TITLE_MAX),
  handoverDate: zLocalDate,
  status: zProjectHandoverStatus,
  scopeSummary: z.string().max(PROJECT_HANDOVER_SCOPE_SUMMARY_MAX),
  clientName: z.string().max(PROJECT_HANDOVER_CLIENT_NAME_MAX),
  clientContact: z.string().max(PROJECT_HANDOVER_CLIENT_CONTACT_MAX),
  signedByClientName: z.string().max(PROJECT_HANDOVER_SIGNED_BY_MAX).nullable(),
  signedAt: z.string().nullable(),
  signEnvelopeId: zId.nullable(),
  portalVisible: z.boolean(),
  openCriticalAcknowledged: z.boolean(),
  createdBy: zId,
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

// ---------------------------------------------------------------------------
// Client Portal Public Handover DTOs (strict allowlist; zero internal PII)
// ---------------------------------------------------------------------------

export interface ProjectPortalPublicHandover {
  id: string;
  handoverNumber: string;
  title: string;
  handoverDate: string;
  status: ProjectHandoverPortalStatus;
  scopeSummary: string;
  clientName: string;
  signedByClientName: string | null;
  signedAt: string | null;
  updatedAt: string;
}

export const zProjectPortalPublicHandover: z.ZodType<
  ProjectPortalPublicHandover,
  ProjectPortalPublicHandover
> = z.strictObject({
  id: zId,
  handoverNumber: z.string().min(1).max(PROJECT_HANDOVER_NUMBER_MAX),
  title: z.string().min(1).max(PROJECT_HANDOVER_TITLE_MAX),
  handoverDate: zLocalDate,
  status: zProjectHandoverPortalStatus,
  scopeSummary: z.string().max(PROJECT_HANDOVER_SCOPE_SUMMARY_MAX),
  clientName: z.string().max(PROJECT_HANDOVER_CLIENT_NAME_MAX),
  signedByClientName: z.string().max(PROJECT_HANDOVER_SIGNED_BY_MAX).nullable(),
  signedAt: z.string().nullable(),
  updatedAt: z.string(),
});

export interface ProjectPortalPublicPunchReadiness {
  total: number;
  openCritical: number;
  openMajor: number;
  openMinor: number;
  readyForVerify: number;
  verified: number;
  waived: number;
}

export const zProjectPortalPublicPunchReadiness: z.ZodType<
  ProjectPortalPublicPunchReadiness,
  ProjectPortalPublicPunchReadiness
> = z.strictObject({
  total: z.number().int().nonnegative(),
  openCritical: z.number().int().nonnegative(),
  openMajor: z.number().int().nonnegative(),
  openMinor: z.number().int().nonnegative(),
  readyForVerify: z.number().int().nonnegative(),
  verified: z.number().int().nonnegative(),
  waived: z.number().int().nonnegative(),
});

// ---------------------------------------------------------------------------
// Punch Item Query Inputs & Outputs
// ---------------------------------------------------------------------------

export const zProjectPunchItemListInput = z.strictObject({
  projectId: zId,
  status: zProjectPunchItemStatus.optional(),
  severity: zProjectPunchItemSeverity.optional(),
  subcontractId: zId.optional(),
  assigneeMemberId: zId.optional(),
  search: z.string().trim().max(120).refine(noNul, 'NUL is not allowed').optional(),
  limit: z.number().int().min(1).max(PROJECT_PUNCH_ITEM_LIST_LIMIT_MAX).default(50),
});
export type ProjectPunchItemListInput = z.input<typeof zProjectPunchItemListInput>;

export interface ProjectPunchItemListResult {
  projectId: string;
  items: ProjectPunchItemView[];
  summary: ProjectPunchListSummary;
  canManage: boolean;
}

export const zProjectPunchItemListResult: z.ZodType<
  ProjectPunchItemListResult,
  ProjectPunchItemListResult
> = z.strictObject({
  projectId: zId,
  items: z.array(zProjectPunchItemView).max(PROJECT_PUNCH_ITEM_LIST_LIMIT_MAX),
  summary: zProjectPunchListSummary,
  canManage: z.boolean(),
});

export const zProjectPunchItemGetInput = z.strictObject({
  projectId: zId,
  punchItemId: zId,
});
export type ProjectPunchItemGetInput = z.input<typeof zProjectPunchItemGetInput>;

export interface ProjectPunchItemDetail {
  item: ProjectPunchItemView;
  photos: ProjectPunchItemPhotoItem[];
  canEdit: boolean;
  canManage: boolean;
}

export const zProjectPunchItemDetail: z.ZodType<
  ProjectPunchItemDetail,
  ProjectPunchItemDetail
> = z.strictObject({
  item: zProjectPunchItemView,
  photos: z.array(zProjectPunchItemPhotoItem).max(PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM),
  canEdit: z.boolean(),
  canManage: z.boolean(),
});

export const zProjectPunchItemPhotoDownloadMetaInput = z.strictObject({
  photoId: zId,
});
export type ProjectPunchItemPhotoDownloadMetaInput = z.input<
  typeof zProjectPunchItemPhotoDownloadMetaInput
>;

export const zProjectPunchListSummaryInput = z.strictObject({
  projectId: zId,
});
export type ProjectPunchListSummaryInput = z.input<typeof zProjectPunchListSummaryInput>;

export interface ProjectPunchListSummaryResult {
  summary: ProjectPunchListSummary;
  canManage: boolean;
}

export const zProjectPunchListSummaryResult: z.ZodType<
  ProjectPunchListSummaryResult,
  ProjectPunchListSummaryResult
> = z.strictObject({
  summary: zProjectPunchListSummary,
  canManage: z.boolean(),
});

// ---------------------------------------------------------------------------
// Punch Item & Photo Command Inputs & Outputs
// ---------------------------------------------------------------------------

export const zProjectPunchItemCreateInput = z.strictObject({
  projectId: zId,
  code: zCodeInput.optional(),
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_PUNCH_ITEM_TITLE_MAX)
    .refine(noNul, 'NUL is not allowed'),
  description: z
    .string()
    .trim()
    .max(PROJECT_PUNCH_ITEM_DESCRIPTION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  location: z
    .string()
    .trim()
    .max(PROJECT_PUNCH_ITEM_LOCATION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  severity: zProjectPunchItemSeverity.default('major'),
  assigneeMemberId: zId.nullable().optional(),
  subcontractId: zId.nullable().optional(),
  taskId: zId.nullable().optional(),
  dueDate: zLocalDate.nullable().optional(),
});
export type ProjectPunchItemCreateInput = z.input<typeof zProjectPunchItemCreateInput>;

export const zProjectPunchItemUpdateInput = z.strictObject({
  projectId: zId,
  punchItemId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
  code: zCodeInput.optional(),
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_PUNCH_ITEM_TITLE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  description: z
    .string()
    .trim()
    .max(PROJECT_PUNCH_ITEM_DESCRIPTION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  location: z
    .string()
    .trim()
    .max(PROJECT_PUNCH_ITEM_LOCATION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  severity: zProjectPunchItemSeverity.optional(),
  assigneeMemberId: zId.nullable().optional(),
  subcontractId: zId.nullable().optional(),
  taskId: zId.nullable().optional(),
  dueDate: zLocalDate.nullable().optional(),
  resolutionNote: z
    .string()
    .trim()
    .max(PROJECT_PUNCH_ITEM_RESOLUTION_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
});
export type ProjectPunchItemUpdateInput = z.input<typeof zProjectPunchItemUpdateInput>;

export const zProjectPunchItemTransitionInput = z.strictObject({
  projectId: zId,
  punchItemId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
  status: zProjectPunchItemStatus,
  resolutionNote: z
    .string()
    .trim()
    .max(PROJECT_PUNCH_ITEM_RESOLUTION_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
});
export type ProjectPunchItemTransitionInput = z.input<typeof zProjectPunchItemTransitionInput>;

export const zProjectPunchItemDeleteInput = z.strictObject({
  projectId: zId,
  punchItemId: zId,
});
export type ProjectPunchItemDeleteInput = z.input<typeof zProjectPunchItemDeleteInput>;

export interface ProjectPunchItemMutateResult {
  item: ProjectPunchItemView;
  summary: ProjectPunchListSummary;
}

export const zProjectPunchItemMutateResult: z.ZodType<
  ProjectPunchItemMutateResult,
  ProjectPunchItemMutateResult
> = z.strictObject({
  item: zProjectPunchItemView,
  summary: zProjectPunchListSummary,
});

export interface ProjectPunchItemDeleteResult {
  projectId: string;
  punchItemId: string;
  deleted: boolean;
  storageKeys: string[];
  summary: ProjectPunchListSummary;
}

export const zProjectPunchItemDeleteResult: z.ZodType<
  ProjectPunchItemDeleteResult,
  ProjectPunchItemDeleteResult
> = z.strictObject({
  projectId: zId,
  punchItemId: zId,
  deleted: z.boolean(),
  storageKeys: z.array(z.string().max(300)).max(PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM),
  summary: zProjectPunchListSummary,
});

export const zProjectPunchItemPhotoAttachInput = z.strictObject({
  photoId: zId,
  projectId: zId,
  punchItemId: zId,
  kind: zProjectPunchItemPhotoKind.default('before'),
  storageKey: z.string().regex(STORAGE_KEY_PATTERN, 'Invalid punch photo storage key'),
  caption: z
    .string()
    .trim()
    .max(PROJECT_PUNCH_ITEM_PHOTO_CAPTION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  filename: z
    .string()
    .trim()
    .max(PROJECT_PUNCH_ITEM_PHOTO_FILENAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  contentType: zProjectPunchItemPhotoAllowedMime.nullable().optional(),
  sizeBytes: z.number().int().min(1).max(PROJECT_PUNCH_ITEM_PHOTO_MAX_BYTES).nullable().optional(),
  sha256: z.string().regex(SHA256_PATTERN).nullable().optional(),
  storageReservationId: zId.optional(),
});
export type ProjectPunchItemPhotoAttachInput = z.input<typeof zProjectPunchItemPhotoAttachInput>;

export interface ProjectPunchItemPhotoMutateResult {
  photo: ProjectPunchItemPhotoItem;
}

export const zProjectPunchItemPhotoMutateResult: z.ZodType<
  ProjectPunchItemPhotoMutateResult,
  ProjectPunchItemPhotoMutateResult
> = z.strictObject({
  photo: zProjectPunchItemPhotoItem,
});

export const zProjectPunchItemPhotoDeleteInput = z.strictObject({
  projectId: zId,
  punchItemId: zId,
  photoId: zId,
});
export type ProjectPunchItemPhotoDeleteInput = z.input<typeof zProjectPunchItemPhotoDeleteInput>;

export interface ProjectPunchItemPhotoDeleteResult {
  projectId: string;
  punchItemId: string;
  photoId: string;
  deleted: boolean;
  storageKey: string;
}

export const zProjectPunchItemPhotoDeleteResult: z.ZodType<
  ProjectPunchItemPhotoDeleteResult,
  ProjectPunchItemPhotoDeleteResult
> = z.strictObject({
  projectId: zId,
  punchItemId: zId,
  photoId: zId,
  deleted: z.boolean(),
  storageKey: z.string().max(300),
});

// ---------------------------------------------------------------------------
// Handover Query & Command Inputs & Outputs
// ---------------------------------------------------------------------------

export const zProjectHandoverListInput = z.strictObject({
  projectId: zId,
  status: zProjectHandoverStatus.optional(),
  limit: z.number().int().min(1).max(PROJECT_HANDOVER_LIST_LIMIT_MAX).default(20),
});
export type ProjectHandoverListInput = z.input<typeof zProjectHandoverListInput>;

export interface ProjectHandoverListResult {
  projectId: string;
  items: ProjectHandoverView[];
  punchSummary: ProjectPunchListSummary;
  canManage: boolean;
}

export const zProjectHandoverListResult: z.ZodType<
  ProjectHandoverListResult,
  ProjectHandoverListResult
> = z.strictObject({
  projectId: zId,
  items: z.array(zProjectHandoverView).max(PROJECT_HANDOVER_LIST_LIMIT_MAX),
  punchSummary: zProjectPunchListSummary,
  canManage: z.boolean(),
});

export const zProjectHandoverGetInput = z.strictObject({
  projectId: zId,
  handoverId: zId,
});
export type ProjectHandoverGetInput = z.input<typeof zProjectHandoverGetInput>;

export interface ProjectHandoverDetail {
  handover: ProjectHandoverView;
  punchSummary: ProjectPunchListSummary;
  canManage: boolean;
}

export const zProjectHandoverDetail: z.ZodType<
  ProjectHandoverDetail,
  ProjectHandoverDetail
> = z.strictObject({
  handover: zProjectHandoverView,
  punchSummary: zProjectPunchListSummary,
  canManage: z.boolean(),
});

export const zProjectHandoverCreateInput = z.strictObject({
  projectId: zId,
  handoverNumber: zCodeInput.optional(),
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_HANDOVER_TITLE_MAX)
    .refine(noNul, 'NUL is not allowed'),
  handoverDate: zLocalDate,
  scopeSummary: z
    .string()
    .trim()
    .max(PROJECT_HANDOVER_SCOPE_SUMMARY_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  clientName: z
    .string()
    .trim()
    .max(PROJECT_HANDOVER_CLIENT_NAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  clientContact: z
    .string()
    .trim()
    .max(PROJECT_HANDOVER_CLIENT_CONTACT_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  signEnvelopeId: zId.nullable().optional(),
  portalVisible: z.boolean().default(false),
});
export type ProjectHandoverCreateInput = z.input<typeof zProjectHandoverCreateInput>;

export const zProjectHandoverUpdateInput = z.strictObject({
  projectId: zId,
  handoverId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
  handoverNumber: zCodeInput.optional(),
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_HANDOVER_TITLE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  handoverDate: zLocalDate.optional(),
  scopeSummary: z
    .string()
    .trim()
    .max(PROJECT_HANDOVER_SCOPE_SUMMARY_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  clientName: z
    .string()
    .trim()
    .max(PROJECT_HANDOVER_CLIENT_NAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  clientContact: z
    .string()
    .trim()
    .max(PROJECT_HANDOVER_CLIENT_CONTACT_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  signEnvelopeId: zId.nullable().optional(),
  portalVisible: z.boolean().optional(),
});
export type ProjectHandoverUpdateInput = z.input<typeof zProjectHandoverUpdateInput>;

export const zProjectHandoverMarkReadyInput = z.strictObject({
  projectId: zId,
  handoverId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
  acknowledgeOpenCritical: z.boolean().default(false),
  portalVisible: z.boolean().optional(),
});
export type ProjectHandoverMarkReadyInput = z.input<typeof zProjectHandoverMarkReadyInput>;

export const zProjectHandoverSignInput = z.strictObject({
  projectId: zId,
  handoverId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
  signedByClientName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_HANDOVER_SIGNED_BY_MAX)
    .refine(noNul, 'NUL is not allowed'),
  signEnvelopeId: zId.nullable().optional(),
  acknowledgeOpenCritical: z.boolean().default(false),
  portalVisible: z.boolean().optional(),
});
export type ProjectHandoverSignInput = z.input<typeof zProjectHandoverSignInput>;

export const zProjectHandoverVoidInput = z.strictObject({
  projectId: zId,
  handoverId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt.optional(),
});
export type ProjectHandoverVoidInput = z.input<typeof zProjectHandoverVoidInput>;

export const zProjectHandoverDeleteInput = z.strictObject({
  projectId: zId,
  handoverId: zId,
});
export type ProjectHandoverDeleteInput = z.input<typeof zProjectHandoverDeleteInput>;

export interface ProjectHandoverMutateResult {
  handover: ProjectHandoverView;
  punchSummary: ProjectPunchListSummary;
}

export const zProjectHandoverMutateResult: z.ZodType<
  ProjectHandoverMutateResult,
  ProjectHandoverMutateResult
> = z.strictObject({
  handover: zProjectHandoverView,
  punchSummary: zProjectPunchListSummary,
});

export interface ProjectHandoverDeleteResult {
  projectId: string;
  handoverId: string;
  deleted: boolean;
}

export const zProjectHandoverDeleteResult: z.ZodType<
  ProjectHandoverDeleteResult,
  ProjectHandoverDeleteResult
> = z.strictObject({
  projectId: zId,
  handoverId: zId,
  deleted: z.boolean(),
});
