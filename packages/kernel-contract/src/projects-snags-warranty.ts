// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 37C Slice 1 (#11829): Pre-Handover Snag/Punch List, Post-Handover Warranty,
// Retention Holdback, Client Portal Warranty Card & Defect Intake contracts.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (s: string) => !s.includes('\u0000');

export const PROJECT_WARRANTY_TITLE_MAX = 200;
export const PROJECT_WARRANTY_SCOPE_MD_MAX = 8000;
export const PROJECT_WARRANTY_NOTE_MAX = 2000;
export const PROJECT_WARRANTY_MAX_PER_PROJECT = 50;
export const PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MIN = 1;
export const PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MAX = 720;
export const PROJECT_WARRANTY_SLA_RESPONSE_HOURS_DEFAULT = 24;
export const PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MIN = 1;
export const PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MAX = 2160;
export const PROJECT_WARRANTY_PORTAL_LIST_MAX = 20;

export const PROJECT_SNAG_TITLE_MAX = 200;
export const PROJECT_SNAG_DESCRIPTION_MAX = 4000;
export const PROJECT_SNAG_LOCATION_MAX = 200;
export const PROJECT_SNAG_REPORTER_NAME_MAX = 120;
export const PROJECT_SNAG_REPORTER_CONTACT_MAX = 200;
export const PROJECT_SNAG_PHOTO_FILENAME_MAX = 255;
export const PROJECT_SNAG_RESOLUTION_NOTE_MAX = 2000;
export const PROJECT_SNAG_MAX_PER_PROJECT = 500;
export const PROJECT_SNAG_PORTAL_DEFECT_MAX = 100;
export const PROJECT_SNAG_PORTAL_LIST_MAX = 50;
export const PROJECT_SNAG_PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export const PROJECT_SNAG_LIST_LIMIT_MAX = 200;

export const PROJECT_WARRANTY_CURRENCIES = ['VND', 'USD', 'EUR'] as const;
export type ProjectWarrantyCurrency = (typeof PROJECT_WARRANTY_CURRENCIES)[number];
export const zProjectWarrantyCurrency = z.enum(PROJECT_WARRANTY_CURRENCIES);

export const PROJECT_WARRANTY_RETENTION_STATUSES = [
  'none',
  'held',
  'release_proposed',
  'released',
  'forfeited',
] as const;
export type ProjectWarrantyRetentionStatus = (typeof PROJECT_WARRANTY_RETENTION_STATUSES)[number];
export const zProjectWarrantyRetentionStatus = z.enum(PROJECT_WARRANTY_RETENTION_STATUSES);

export const PROJECT_WARRANTY_MAINTENANCE_CADENCES = [
  'none',
  'monthly',
  'quarterly',
  'semi_annual',
  'annual',
] as const;
export type ProjectWarrantyMaintenanceCadence = (typeof PROJECT_WARRANTY_MAINTENANCE_CADENCES)[number];
export const zProjectWarrantyMaintenanceCadence = z.enum(PROJECT_WARRANTY_MAINTENANCE_CADENCES);

export const PROJECT_WARRANTY_STATUSES = ['active', 'expired', 'closed', 'voided'] as const;
export type ProjectWarrantyStatus = (typeof PROJECT_WARRANTY_STATUSES)[number];
export const zProjectWarrantyStatus = z.enum(PROJECT_WARRANTY_STATUSES);

export const PROJECT_SNAG_SEVERITIES = ['critical', 'major', 'minor'] as const;
export type ProjectSnagSeverity = (typeof PROJECT_SNAG_SEVERITIES)[number];
export const zProjectSnagSeverity = z.enum(PROJECT_SNAG_SEVERITIES);

export const PROJECT_SNAG_STATUSES = ['open', 'in_progress', 'fixed', 'verified', 'wont_fix'] as const;
export type ProjectSnagStatus = (typeof PROJECT_SNAG_STATUSES)[number];
export const zProjectSnagStatus = z.enum(PROJECT_SNAG_STATUSES);

export const PROJECT_SNAG_ORIGINS = ['internal', 'portal_defect'] as const;
export type ProjectSnagOrigin = (typeof PROJECT_SNAG_ORIGINS)[number];
export const zProjectSnagOrigin = z.enum(PROJECT_SNAG_ORIGINS);

export const PROJECT_SNAG_COVERAGE_VERDICTS = [
  'unassessed',
  'covered',
  'out_of_scope',
  'billable_change',
] as const;
export type ProjectSnagCoverageVerdict = (typeof PROJECT_SNAG_COVERAGE_VERDICTS)[number];
export const zProjectSnagCoverageVerdict = z.enum(PROJECT_SNAG_COVERAGE_VERDICTS);

export const PROJECT_SNAG_PHOTO_ALLOWED_MIMES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
] as const;
export type ProjectSnagPhotoAllowedMime = (typeof PROJECT_SNAG_PHOTO_ALLOWED_MIMES)[number];
export const zProjectSnagPhotoAllowedMime = z.enum(PROJECT_SNAG_PHOTO_ALLOWED_MIMES);

const DECIMAL_NONNEG_RE = /^\d{1,14}(\.\d{1,4})?$/;
const DECIMAL_POS_RE = /^(?:0*[1-9]\d{0,13}(\.\d{1,4})?|0+\.(?:0*[1-9]\d{0,3}))$/;
const FX_RATE_RE = /^(?:0*[1-9]\d{0,9}(\.\d{1,6})?|0+\.(?:0*[1-9]\d{0,5}))$/;
const STORAGE_KEY_RE = /^projects\/[0-9a-f-]+\/[0-9a-f-]+$/;

export const zRetentionMoneyNonNeg = z
  .string()
  .trim()
  .regex(DECIMAL_NONNEG_RE, 'Số tiền giữ lại bảo hành không hợp lệ (tối đa 14 chữ số nguyên và 4 chữ số thập phân)');

export const zPositiveMoneyDecimal = z
  .string()
  .trim()
  .regex(DECIMAL_POS_RE, 'Số tiền phải lớn hơn 0 và đúng định dạng số thập phân');

export const zFxRateDecimal = z
  .string()
  .trim()
  .regex(FX_RATE_RE, 'Tỷ giá quy đổi sang VND phải lớn hơn 0');

// ---------------------------------------------------------------------------
// Snag / Punch List DTOs & Command / Query Schemas
// ---------------------------------------------------------------------------

export interface ProjectSnagItem {
  id: string;
  projectId: string;
  warrantyId: string | null;
  portalLinkId: string | null;
  seqNo: number;
  code: string;
  title: string;
  description: string | null;
  location: string | null;
  severity: ProjectSnagSeverity;
  status: ProjectSnagStatus;
  origin: ProjectSnagOrigin;
  tainted: boolean;
  coverageVerdict: ProjectSnagCoverageVerdict;
  reporterName: string | null;
  reporterContact: string | null;
  assigneeUserId: string | null;
  assigneeName: string | null;
  linkedTaskId: string | null;
  linkedWorkOrderId: string | null;
  dueOn: string | null;
  slaDueAt: string | null;
  slaBreached: boolean;
  hasPhoto: boolean;
  photoFilename: string | null;
  photoContentType: ProjectSnagPhotoAllowedMime | null;
  photoSizeBytes: number | null;
  hasResolvedPhoto: boolean;
  resolutionNote: string | null;
  fixedAt: string | null;
  verifiedBy: string | null;
  verifiedByName: string | null;
  verifiedAt: string | null;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectSnagItem: z.ZodType<ProjectSnagItem, ProjectSnagItem> = z.strictObject({
  id: zId,
  projectId: zId,
  warrantyId: zId.nullable(),
  portalLinkId: zId.nullable(),
  seqNo: z.number().int().positive(),
  code: z.string().regex(/^SNAG-[0-9]{3,}$/),
  title: z.string().min(1).max(PROJECT_SNAG_TITLE_MAX),
  description: z.string().max(PROJECT_SNAG_DESCRIPTION_MAX).nullable(),
  location: z.string().max(PROJECT_SNAG_LOCATION_MAX).nullable(),
  severity: zProjectSnagSeverity,
  status: zProjectSnagStatus,
  origin: zProjectSnagOrigin,
  tainted: z.boolean(),
  coverageVerdict: zProjectSnagCoverageVerdict,
  reporterName: z.string().max(PROJECT_SNAG_REPORTER_NAME_MAX).nullable(),
  reporterContact: z.string().max(PROJECT_SNAG_REPORTER_CONTACT_MAX).nullable(),
  assigneeUserId: zId.nullable(),
  assigneeName: z.string().nullable(),
  linkedTaskId: zId.nullable(),
  linkedWorkOrderId: zId.nullable(),
  dueOn: zLocalDate.nullable(),
  slaDueAt: z.string().nullable(),
  slaBreached: z.boolean(),
  hasPhoto: z.boolean(),
  photoFilename: z.string().max(PROJECT_SNAG_PHOTO_FILENAME_MAX).nullable(),
  photoContentType: zProjectSnagPhotoAllowedMime.nullable(),
  photoSizeBytes: z.number().int().positive().nullable(),
  hasResolvedPhoto: z.boolean(),
  resolutionNote: z.string().max(PROJECT_SNAG_RESOLUTION_NOTE_MAX).nullable(),
  fixedAt: z.string().nullable(),
  verifiedBy: zId.nullable(),
  verifiedByName: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectSnagSummary {
  total: number;
  open: number;
  inProgress: number;
  fixed: number;
  verified: number;
  wontFix: number;
  openCritical: number;
  portalDefectCount: number;
  slaBreachedCount: number;
}

export const zProjectSnagSummary: z.ZodType<ProjectSnagSummary, ProjectSnagSummary> = z.strictObject({
  total: z.number().int().nonnegative(),
  open: z.number().int().nonnegative(),
  inProgress: z.number().int().nonnegative(),
  fixed: z.number().int().nonnegative(),
  verified: z.number().int().nonnegative(),
  wontFix: z.number().int().nonnegative(),
  openCritical: z.number().int().nonnegative(),
  portalDefectCount: z.number().int().nonnegative(),
  slaBreachedCount: z.number().int().nonnegative(),
});

export const zProjectSnagListInput = z.strictObject({
  projectId: zId,
  status: zProjectSnagStatus.optional(),
  severity: zProjectSnagSeverity.optional(),
  origin: zProjectSnagOrigin.optional(),
  warrantyId: zId.optional(),
  coverageVerdict: zProjectSnagCoverageVerdict.optional(),
  limit: z.number().int().min(1).max(PROJECT_SNAG_LIST_LIMIT_MAX).default(100),
  offset: z.number().int().min(0).max(10_000).default(0),
});
export type ProjectSnagListInput = z.input<typeof zProjectSnagListInput>;

export interface ProjectSnagListResult {
  projectId: string;
  items: ProjectSnagItem[];
  total: number;
  summary: ProjectSnagSummary;
}

export const zProjectSnagListResult: z.ZodType<ProjectSnagListResult, ProjectSnagListResult> = z.strictObject({
  projectId: zId,
  items: z.array(zProjectSnagItem),
  total: z.number().int().nonnegative(),
  summary: zProjectSnagSummary,
});

export const zProjectSnagGetInput = z.strictObject({
  projectId: zId,
  snagId: zId,
});
export type ProjectSnagGetInput = z.input<typeof zProjectSnagGetInput>;

export interface ProjectSnagMutateResult {
  snag: ProjectSnagItem;
  summary: ProjectSnagSummary;
}

export const zProjectSnagMutateResult: z.ZodType<ProjectSnagMutateResult, ProjectSnagMutateResult> = z.strictObject({
  snag: zProjectSnagItem,
  summary: zProjectSnagSummary,
});

export const zProjectSnagCreateInput = z.strictObject({
  projectId: zId,
  title: z.string().trim().min(1).max(PROJECT_SNAG_TITLE_MAX).refine(noNul, 'NUL is not allowed'),
  description: z.string().trim().max(PROJECT_SNAG_DESCRIPTION_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
  location: z.string().trim().max(PROJECT_SNAG_LOCATION_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
  severity: zProjectSnagSeverity.default('major'),
  warrantyId: zId.nullable().optional(),
  coverageVerdict: zProjectSnagCoverageVerdict.default('unassessed'),
  assigneeUserId: zId.nullable().optional(),
  dueOn: zLocalDate.nullable().optional(),
  reporterName: z.string().trim().max(PROJECT_SNAG_REPORTER_NAME_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
  reporterContact: z.string().trim().max(PROJECT_SNAG_REPORTER_CONTACT_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
});
export type ProjectSnagCreateInput = z.input<typeof zProjectSnagCreateInput>;

export const zProjectSnagUpdateInput = z.strictObject({
  projectId: zId,
  snagId: zId,
  title: z.string().trim().min(1).max(PROJECT_SNAG_TITLE_MAX).refine(noNul, 'NUL is not allowed').optional(),
  description: z.string().trim().max(PROJECT_SNAG_DESCRIPTION_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
  location: z.string().trim().max(PROJECT_SNAG_LOCATION_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
  severity: zProjectSnagSeverity.optional(),
  warrantyId: zId.nullable().optional(),
  coverageVerdict: zProjectSnagCoverageVerdict.optional(),
  assigneeUserId: zId.nullable().optional(),
  dueOn: zLocalDate.nullable().optional(),
  resolutionNote: z.string().trim().max(PROJECT_SNAG_RESOLUTION_NOTE_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
  resolvedPhotoStorageKey: z.string().trim().regex(STORAGE_KEY_RE).nullable().optional(),
});
export type ProjectSnagUpdateInput = z.input<typeof zProjectSnagUpdateInput>;

export const zProjectSnagTransitionInput = z.strictObject({
  projectId: zId,
  snagId: zId,
  status: zProjectSnagStatus,
  resolutionNote: z.string().trim().max(PROJECT_SNAG_RESOLUTION_NOTE_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
  resolvedPhotoStorageKey: z.string().trim().regex(STORAGE_KEY_RE).nullable().optional(),
});
export type ProjectSnagTransitionInput = z.input<typeof zProjectSnagTransitionInput>;

export const zProjectSnagDeleteInput = z.strictObject({
  projectId: zId,
  snagId: zId,
});
export type ProjectSnagDeleteInput = z.input<typeof zProjectSnagDeleteInput>;

export interface ProjectSnagDeleteResult {
  deleted: true;
  snagId: string;
  summary: ProjectSnagSummary;
}

export const zProjectSnagDeleteResult: z.ZodType<ProjectSnagDeleteResult, ProjectSnagDeleteResult> = z.strictObject({
  deleted: z.literal(true),
  snagId: zId,
  summary: zProjectSnagSummary,
});

export const zProjectSnagLinkTaskInput = z.strictObject({
  projectId: zId,
  snagId: zId,
  taskId: zId.optional(),
  assigneePositionId: zId.nullable().optional(),
});
export type ProjectSnagLinkTaskInput = z.input<typeof zProjectSnagLinkTaskInput>;

export interface ProjectSnagLinkTaskResult {
  snag: ProjectSnagItem;
  taskId: string;
  createdTask: boolean;
}

export const zProjectSnagLinkTaskResult: z.ZodType<ProjectSnagLinkTaskResult, ProjectSnagLinkTaskResult> = z.strictObject({
  snag: zProjectSnagItem,
  taskId: zId,
  createdTask: z.boolean(),
});

export const zProjectSnagDispatchWorkOrderInput = z.strictObject({
  projectId: zId,
  snagId: zId,
  vendorPartyId: zId.nullable().optional(),
  vendorName: z.string().trim().min(1).max(120).refine(noNul, 'NUL is not allowed'),
  vendorKind: z.enum(['person', 'company']).default('person'),
  vendorContact: z.string().trim().max(200).refine(noNul, 'NUL is not allowed').nullable().optional(),
  vendorTaxCode: z.string().trim().max(32).refine(noNul, 'NUL is not allowed').nullable().optional(),
  agreedAmount: zPositiveMoneyDecimal,
  currency: zProjectWarrantyCurrency.optional(),
  vatRate: z.enum(['KCT', '0%', '5%', '8%', '10%']).default('KCT'),
  dueOn: zLocalDate.nullable().optional(),
  scopeMd: z.string().trim().max(8000).refine(noNul, 'NUL is not allowed').nullable().optional(),
  budgetLineId: zId.nullable().optional(),
  milestoneId: zId.nullable().optional(),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});
export type ProjectSnagDispatchWorkOrderInput = z.input<typeof zProjectSnagDispatchWorkOrderInput>;

export interface ProjectSnagDispatchWorkOrderResult {
  snag: ProjectSnagItem;
  workOrderId: string;
  magicUrl: string | null;
}

export const zProjectSnagDispatchWorkOrderResult: z.ZodType<
  ProjectSnagDispatchWorkOrderResult,
  ProjectSnagDispatchWorkOrderResult
> = z.strictObject({
  snag: zProjectSnagItem,
  workOrderId: zId,
  magicUrl: z.string().nullable(),
});

// ---------------------------------------------------------------------------
// Warranty & Retention Holdback DTOs & Command / Query Schemas
// ---------------------------------------------------------------------------

export interface ProjectWarrantyItem {
  id: string;
  projectId: string;
  seqNo: number;
  code: string;
  title: string;
  scopeMd: string | null;
  warrantyStartOn: string;
  warrantyEndOn: string;
  slaResponseHours: number;
  slaResolutionHours: number | null;
  retentionAmount: string | null;
  retentionCurrency: ProjectWarrantyCurrency | null;
  retentionReleaseDueOn: string | null;
  retentionStatus: ProjectWarrantyRetentionStatus | null;
  retentionReleasedAt: string | null;
  retentionMilestoneId: string | null;
  retentionFinanceProposalId: string | null;
  handoverPackId: string | null;
  maintenanceCadence: ProjectWarrantyMaintenanceCadence;
  maintenanceNextDueOn: string | null;
  maintenancePlaybookId: string | null;
  status: ProjectWarrantyStatus;
  note: string | null;
  openSnagCount: number;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectWarrantyItem: z.ZodType<ProjectWarrantyItem, ProjectWarrantyItem> = z.strictObject({
  id: zId,
  projectId: zId,
  seqNo: z.number().int().positive(),
  code: z.string().regex(/^WAR-[0-9]{3,}$/),
  title: z.string().min(1).max(PROJECT_WARRANTY_TITLE_MAX),
  scopeMd: z.string().max(PROJECT_WARRANTY_SCOPE_MD_MAX).nullable(),
  warrantyStartOn: zLocalDate,
  warrantyEndOn: zLocalDate,
  slaResponseHours: z.number().int().min(PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MIN).max(PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MAX),
  slaResolutionHours: z.number().int().min(PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MIN).max(PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MAX).nullable(),
  retentionAmount: z.string().nullable(),
  retentionCurrency: zProjectWarrantyCurrency.nullable(),
  retentionReleaseDueOn: zLocalDate.nullable(),
  retentionStatus: zProjectWarrantyRetentionStatus.nullable(),
  retentionReleasedAt: z.string().nullable(),
  retentionMilestoneId: zId.nullable(),
  retentionFinanceProposalId: zId.nullable(),
  handoverPackId: zId.nullable(),
  maintenanceCadence: zProjectWarrantyMaintenanceCadence,
  maintenanceNextDueOn: zLocalDate.nullable(),
  maintenancePlaybookId: zId.nullable(),
  status: zProjectWarrantyStatus,
  note: z.string().max(PROJECT_WARRANTY_NOTE_MAX).nullable(),
  openSnagCount: z.number().int().nonnegative(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const zProjectWarrantyListInput = z.strictObject({
  projectId: zId,
  status: zProjectWarrantyStatus.optional(),
  includeVoided: z.boolean().default(false),
});
export type ProjectWarrantyListInput = z.input<typeof zProjectWarrantyListInput>;

export interface ProjectWarrantyListResult {
  projectId: string;
  canManage: boolean;
  items: ProjectWarrantyItem[];
}

export const zProjectWarrantyListResult: z.ZodType<ProjectWarrantyListResult, ProjectWarrantyListResult> = z.strictObject({
  projectId: zId,
  canManage: z.boolean(),
  items: z.array(zProjectWarrantyItem),
});

export const zProjectWarrantySummaryInput = z.strictObject({
  projectId: zId,
});
export type ProjectWarrantySummaryInput = z.input<typeof zProjectWarrantySummaryInput>;

export interface ProjectWarrantySummaryResult {
  projectId: string;
  canManage: boolean;
  totalCount: number;
  activeCount: number;
  expiringSoonCount: number;
  expiredCount: number;
  retentionHeldByCurrency: Record<string, string> | null;
  retentionProposedByCurrency: Record<string, string> | null;
  retentionReleasedByCurrency: Record<string, string> | null;
  openSnagCount: number;
  openCriticalSnagCount: number;
  slaBreachedSnagCount: number;
  nextRetentionDueOn: string | null;
  nextMaintenanceDueOn: string | null;
}

export const zProjectWarrantySummaryResult: z.ZodType<
  ProjectWarrantySummaryResult,
  ProjectWarrantySummaryResult
> = z.strictObject({
  projectId: zId,
  canManage: z.boolean(),
  totalCount: z.number().int().nonnegative(),
  activeCount: z.number().int().nonnegative(),
  expiringSoonCount: z.number().int().nonnegative(),
  expiredCount: z.number().int().nonnegative(),
  retentionHeldByCurrency: z.record(z.string(), z.string()).nullable(),
  retentionProposedByCurrency: z.record(z.string(), z.string()).nullable(),
  retentionReleasedByCurrency: z.record(z.string(), z.string()).nullable(),
  openSnagCount: z.number().int().nonnegative(),
  openCriticalSnagCount: z.number().int().nonnegative(),
  slaBreachedSnagCount: z.number().int().nonnegative(),
  nextRetentionDueOn: zLocalDate.nullable(),
  nextMaintenanceDueOn: zLocalDate.nullable(),
});

export const zProjectWarrantyCreateInput = z.strictObject({
  projectId: zId,
  title: z.string().trim().min(1).max(PROJECT_WARRANTY_TITLE_MAX).refine(noNul, 'NUL is not allowed'),
  scopeMd: z.string().trim().max(PROJECT_WARRANTY_SCOPE_MD_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
  warrantyStartOn: zLocalDate,
  warrantyEndOn: zLocalDate,
  slaResponseHours: z
    .number()
    .int()
    .min(PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MIN)
    .max(PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MAX)
    .default(PROJECT_WARRANTY_SLA_RESPONSE_HOURS_DEFAULT),
  slaResolutionHours: z
    .number()
    .int()
    .min(PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MIN)
    .max(PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MAX)
    .nullable()
    .optional(),
  retentionAmount: zRetentionMoneyNonNeg.default('0'),
  retentionCurrency: zProjectWarrantyCurrency.optional(),
  retentionReleaseDueOn: zLocalDate.nullable().optional(),
  retentionMilestoneId: zId.nullable().optional(),
  handoverPackId: zId.nullable().optional(),
  maintenanceCadence: zProjectWarrantyMaintenanceCadence.default('none'),
  maintenanceNextDueOn: zLocalDate.nullable().optional(),
  maintenancePlaybookId: zId.nullable().optional(),
  note: z.string().trim().max(PROJECT_WARRANTY_NOTE_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
});
export type ProjectWarrantyCreateInput = z.input<typeof zProjectWarrantyCreateInput>;

export const zProjectWarrantyUpdateInput = z.strictObject({
  projectId: zId,
  warrantyId: zId,
  title: z.string().trim().min(1).max(PROJECT_WARRANTY_TITLE_MAX).refine(noNul, 'NUL is not allowed').optional(),
  scopeMd: z.string().trim().max(PROJECT_WARRANTY_SCOPE_MD_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
  warrantyStartOn: zLocalDate.optional(),
  warrantyEndOn: zLocalDate.optional(),
  slaResponseHours: z
    .number()
    .int()
    .min(PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MIN)
    .max(PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MAX)
    .optional(),
  slaResolutionHours: z
    .number()
    .int()
    .min(PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MIN)
    .max(PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MAX)
    .nullable()
    .optional(),
  retentionAmount: zRetentionMoneyNonNeg.optional(),
  retentionCurrency: zProjectWarrantyCurrency.optional(),
  retentionReleaseDueOn: zLocalDate.nullable().optional(),
  retentionMilestoneId: zId.nullable().optional(),
  handoverPackId: zId.nullable().optional(),
  maintenanceCadence: zProjectWarrantyMaintenanceCadence.optional(),
  maintenanceNextDueOn: zLocalDate.nullable().optional(),
  maintenancePlaybookId: zId.nullable().optional(),
  status: zProjectWarrantyStatus.optional(),
  note: z.string().trim().max(PROJECT_WARRANTY_NOTE_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
});
export type ProjectWarrantyUpdateInput = z.input<typeof zProjectWarrantyUpdateInput>;

export interface ProjectWarrantyMutateResult {
  warranty: ProjectWarrantyItem;
}

export const zProjectWarrantyMutateResult: z.ZodType<ProjectWarrantyMutateResult, ProjectWarrantyMutateResult> =
  z.strictObject({
    warranty: zProjectWarrantyItem,
  });

export const zProjectWarrantyDeleteInput = z.strictObject({
  projectId: zId,
  warrantyId: zId,
});
export type ProjectWarrantyDeleteInput = z.input<typeof zProjectWarrantyDeleteInput>;

export interface ProjectWarrantyDeleteResult {
  deleted: true;
  warrantyId: string;
}

export const zProjectWarrantyDeleteResult: z.ZodType<ProjectWarrantyDeleteResult, ProjectWarrantyDeleteResult> =
  z.strictObject({
    deleted: z.literal(true),
    warrantyId: zId,
  });

export const zProjectWarrantyRequestRetentionReleaseInput = z.strictObject({
  projectId: zId,
  warrantyId: zId,
  exchangeRate: zFxRateDecimal.nullable().optional(),
  voucherDate: zLocalDate.optional(),
  description: z.string().trim().min(1).max(300).refine(noNul, 'NUL is not allowed').optional(),
  debitAccount: z.string().trim().min(3).max(12).regex(/^[0-9A-Za-z.]+$/).optional(),
  creditAccount: z.string().trim().min(3).max(12).regex(/^[0-9A-Za-z.]+$/).optional(),
  partyId: zId.nullable().optional(),
  legalEntityId: zId.nullable().optional(),
});
export type ProjectWarrantyRequestRetentionReleaseInput = z.input<typeof zProjectWarrantyRequestRetentionReleaseInput>;

export interface ProjectWarrantyRequestRetentionReleaseResult {
  warranty: ProjectWarrantyItem;
  proposalId: string;
  voucherCommand: 'finance.journal_voucher.record';
  vndAmount: string;
  exchangeRate: string | null;
}

export const zProjectWarrantyRequestRetentionReleaseResult: z.ZodType<
  ProjectWarrantyRequestRetentionReleaseResult,
  ProjectWarrantyRequestRetentionReleaseResult
> = z.strictObject({
  warranty: zProjectWarrantyItem,
  proposalId: zId,
  voucherCommand: z.literal('finance.journal_voucher.record'),
  vndAmount: z.string(),
  exchangeRate: z.string().nullable(),
});

export const zProjectWarrantyMarkRetentionStatusInput = z.strictObject({
  projectId: zId,
  warrantyId: zId,
  retentionStatus: z.enum(['held', 'released', 'forfeited']),
  releasedAt: z.string().datetime().nullable().optional(),
  note: z.string().trim().max(PROJECT_WARRANTY_NOTE_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
});
export type ProjectWarrantyMarkRetentionStatusInput = z.input<typeof zProjectWarrantyMarkRetentionStatusInput>;

export const zProjectWarrantySpawnMaintenanceTaskInput = z.strictObject({
  projectId: zId,
  warrantyId: zId,
  runPlaybook: z.boolean().default(true),
  dueOn: zLocalDate.optional(),
  title: z.string().trim().min(1).max(200).refine(noNul, 'NUL is not allowed').optional(),
  description: z.string().trim().max(4000).refine(noNul, 'NUL is not allowed').nullable().optional(),
  assigneePositionId: zId.nullable().optional(),
});
export type ProjectWarrantySpawnMaintenanceTaskInput = z.input<typeof zProjectWarrantySpawnMaintenanceTaskInput>;

export interface ProjectWarrantySpawnMaintenanceTaskResult {
  warranty: ProjectWarrantyItem;
  spawnedMode: 'playbook' | 'task';
  taskId: string | null;
  playbookRunId: string | null;
  nextMaintenanceDueOn: string | null;
}

export const zProjectWarrantySpawnMaintenanceTaskResult: z.ZodType<
  ProjectWarrantySpawnMaintenanceTaskResult,
  ProjectWarrantySpawnMaintenanceTaskResult
> = z.strictObject({
  warranty: zProjectWarrantyItem,
  spawnedMode: z.enum(['playbook', 'task']),
  taskId: zId.nullable(),
  playbookRunId: zId.nullable(),
  nextMaintenanceDueOn: zLocalDate.nullable(),
});

// ---------------------------------------------------------------------------
// Handover Pack Snags / Warranty Snapshot Summary
// ---------------------------------------------------------------------------

export interface ProjectHandoverSnapshotSnags {
  totalSnags: number;
  openSnagCount: number;
  openCriticalSnagCount: number;
  fixedSnagCount: number;
  verifiedSnagCount: number;
  wontFixSnagCount: number;
  activeWarrantyCount: number;
  latestWarrantyEndOn: string | null;
}

export const zProjectHandoverSnapshotSnags: z.ZodType<
  ProjectHandoverSnapshotSnags,
  ProjectHandoverSnapshotSnags
> = z.strictObject({
  totalSnags: z.number().int().nonnegative(),
  openSnagCount: z.number().int().nonnegative(),
  openCriticalSnagCount: z.number().int().nonnegative(),
  fixedSnagCount: z.number().int().nonnegative(),
  verifiedSnagCount: z.number().int().nonnegative(),
  wontFixSnagCount: z.number().int().nonnegative(),
  activeWarrantyCount: z.number().int().nonnegative(),
  latestWarrantyEndOn: zLocalDate.nullable(),
});

// ---------------------------------------------------------------------------
// Client Portal Public Warranty Card & Defect Intake DTOs (STRICTLY CLIENT-SAFE)
// ---------------------------------------------------------------------------

export interface ProjectPortalPublicWarrantyItem {
  id: string;
  code: string;
  title: string;
  scopeMd: string | null;
  warrantyStartOn: string;
  warrantyEndOn: string;
  slaResponseHours: number;
  slaResolutionHours: number | null;
  maintenanceCadence: ProjectWarrantyMaintenanceCadence;
  maintenanceNextDueOn: string | null;
  status: ProjectWarrantyStatus;
}

export const zProjectPortalPublicWarrantyItem: z.ZodType<
  ProjectPortalPublicWarrantyItem,
  ProjectPortalPublicWarrantyItem
> = z.strictObject({
  id: zId,
  code: z.string().regex(/^WAR-[0-9]{3,}$/),
  title: z.string().max(PROJECT_WARRANTY_TITLE_MAX),
  scopeMd: z.string().max(PROJECT_WARRANTY_SCOPE_MD_MAX).nullable(),
  warrantyStartOn: zLocalDate,
  warrantyEndOn: zLocalDate,
  slaResponseHours: z.number().int().positive(),
  slaResolutionHours: z.number().int().positive().nullable(),
  maintenanceCadence: zProjectWarrantyMaintenanceCadence,
  maintenanceNextDueOn: zLocalDate.nullable(),
  status: zProjectWarrantyStatus,
});

export interface ProjectPortalPublicWarrantyCard {
  projectId: string;
  allowDefectIntake: boolean;
  warranties: ProjectPortalPublicWarrantyItem[];
}

export const zProjectPortalPublicWarrantyCard: z.ZodType<
  ProjectPortalPublicWarrantyCard,
  ProjectPortalPublicWarrantyCard
> = z.strictObject({
  projectId: zId,
  allowDefectIntake: z.boolean(),
  warranties: z.array(zProjectPortalPublicWarrantyItem).max(PROJECT_WARRANTY_PORTAL_LIST_MAX),
});

export interface ProjectPortalPublicDefectTicket {
  id: string;
  code: string;
  warrantyId: string | null;
  title: string;
  description: string | null;
  location: string | null;
  severity: ProjectSnagSeverity;
  status: ProjectSnagStatus;
  coverageVerdict: ProjectSnagCoverageVerdict;
  reporterName: string | null;
  slaDueAt: string | null;
  hasPhoto: boolean;
  photoFilename: string | null;
  photoContentType: ProjectSnagPhotoAllowedMime | null;
  photoSizeBytes: number | null;
  resolutionNote: string | null;
  fixedAt: string | null;
  verifiedAt: string | null;
  tainted: true;
  createdAt: string;
}

export const zProjectPortalPublicDefectTicket: z.ZodType<
  ProjectPortalPublicDefectTicket,
  ProjectPortalPublicDefectTicket
> = z.strictObject({
  id: zId,
  code: z.string().regex(/^SNAG-[0-9]{3,}$/),
  warrantyId: zId.nullable(),
  title: z.string().max(PROJECT_SNAG_TITLE_MAX),
  description: z.string().max(PROJECT_SNAG_DESCRIPTION_MAX).nullable(),
  location: z.string().max(PROJECT_SNAG_LOCATION_MAX).nullable(),
  severity: zProjectSnagSeverity,
  status: zProjectSnagStatus,
  coverageVerdict: zProjectSnagCoverageVerdict,
  reporterName: z.string().max(PROJECT_SNAG_REPORTER_NAME_MAX).nullable(),
  slaDueAt: z.string().nullable(),
  hasPhoto: z.boolean(),
  photoFilename: z.string().max(PROJECT_SNAG_PHOTO_FILENAME_MAX).nullable(),
  photoContentType: zProjectSnagPhotoAllowedMime.nullable(),
  photoSizeBytes: z.number().int().positive().nullable(),
  resolutionNote: z.string().max(PROJECT_SNAG_RESOLUTION_NOTE_MAX).nullable(),
  fixedAt: z.string().nullable(),
  verifiedAt: z.string().nullable(),
  tainted: z.literal(true),
  createdAt: z.string(),
});

export const zProjectPortalDefectSubmitInput = z.strictObject({
  title: z.string().trim().min(1).max(PROJECT_SNAG_TITLE_MAX).refine(noNul, 'NUL is not allowed'),
  description: z.string().trim().max(PROJECT_SNAG_DESCRIPTION_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
  location: z.string().trim().max(PROJECT_SNAG_LOCATION_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
  severity: zProjectSnagSeverity.default('major'),
  warrantyId: zId.nullable().optional(),
  reporterName: z.string().trim().min(1).max(PROJECT_SNAG_REPORTER_NAME_MAX).refine(noNul, 'NUL is not allowed'),
  reporterContact: z.string().trim().max(PROJECT_SNAG_REPORTER_CONTACT_MAX).refine(noNul, 'NUL is not allowed').nullable().optional(),
});
export type ProjectPortalDefectSubmitInput = z.input<typeof zProjectPortalDefectSubmitInput>;

export interface ProjectPortalDefectSubmitResult {
  defectTicket: ProjectPortalPublicDefectTicket;
}

export const zProjectPortalDefectSubmitResult: z.ZodType<
  ProjectPortalDefectSubmitResult,
  ProjectPortalDefectSubmitResult
> = z.strictObject({
  defectTicket: zProjectPortalPublicDefectTicket,
});
