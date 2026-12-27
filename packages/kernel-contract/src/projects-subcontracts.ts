// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 40B Slice 1 (#12415): Subcontractor / Freelancer Work Packages,
// Progress Acceptance Certificates, BOQ Reconciliation, and Human-Approved Expense Handoff contracts.
import { z } from 'zod';
import { zProjectMarginSummary, type ProjectMarginSummary } from './projects.ts';
import { zId, zLocalDate } from './schemas.ts';

const noNul = (s: string) => !s.includes('\u0000');

export const PROJECT_SUBCONTRACT_CODE_MAX = 32;
export const PROJECT_SUBCONTRACT_VENDOR_NAME_MAX = 200;
export const PROJECT_SUBCONTRACT_VENDOR_CONTACT_MAX = 300;
export const PROJECT_SUBCONTRACT_TITLE_MAX = 200;
export const PROJECT_SUBCONTRACT_SCOPE_SUMMARY_MAX = 4000;
export const PROJECT_SUBCONTRACT_WORK_SUMMARY_MAX = 4000;
export const PROJECT_SUBCONTRACT_INSPECTION_NOTES_MAX = 4000;
export const PROJECT_SUBCONTRACT_LIST_LIMIT_MAX = 100;
export const PROJECT_SUBCONTRACT_CERTS_MAX_PER_PACKAGE = 200;
export const PROJECT_SUBCONTRACT_AMOUNT_MAX = '99999999999999.99';
export const PROJECT_SUBCONTRACT_RETENTION_PERCENT_MAX = '50.00';

export const PROJECT_SUBCONTRACT_CURRENCIES_CONTRACT = ['VND', 'USD'] as const;
export type ProjectSubcontractCurrencyContract = (typeof PROJECT_SUBCONTRACT_CURRENCIES_CONTRACT)[number];
export const zProjectSubcontractCurrency = z.enum(PROJECT_SUBCONTRACT_CURRENCIES_CONTRACT);

export const PROJECT_SUBCONTRACT_STATUSES_CONTRACT = ['draft', 'active', 'completed', 'terminated'] as const;
export type ProjectSubcontractStatusContract = (typeof PROJECT_SUBCONTRACT_STATUSES_CONTRACT)[number];
export const zProjectSubcontractStatus = z.enum(PROJECT_SUBCONTRACT_STATUSES_CONTRACT);

export const PROJECT_SUBCONTRACT_CERT_STATUSES_CONTRACT = ['draft', 'submitted', 'approved', 'rejected'] as const;
export type ProjectSubcontractCertStatusContract = (typeof PROJECT_SUBCONTRACT_CERT_STATUSES_CONTRACT)[number];
export const zProjectSubcontractCertStatus = z.enum(PROJECT_SUBCONTRACT_CERT_STATUSES_CONTRACT);

export const PROJECT_SUBCONTRACT_CERT_EDITABLE_STATUSES = ['draft', 'submitted'] as const;
export type ProjectSubcontractCertEditableStatus = (typeof PROJECT_SUBCONTRACT_CERT_EDITABLE_STATUSES)[number];
export const zProjectSubcontractCertEditableStatus = z.enum(PROJECT_SUBCONTRACT_CERT_EDITABLE_STATUSES);

export const PROJECT_SUBCONTRACT_CERT_DECISIONS = ['approve', 'reject'] as const;
export type ProjectSubcontractCertDecision = (typeof PROJECT_SUBCONTRACT_CERT_DECISIONS)[number];
export const zProjectSubcontractCertDecision = z.enum(PROJECT_SUBCONTRACT_CERT_DECISIONS);

const DECIMAL_NON_NEGATIVE_INPUT_RE = /^\d{1,16}(?:\.\d{1,4})?$/;
const DECIMAL_OUTPUT_2DP_RE = /^-?\d+\.\d{2}$/;
const SUBCONTRACT_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/;

const zNonNegativeDecimalInput = z
  .string()
  .trim()
  .regex(DECIMAL_NON_NEGATIVE_INPUT_RE, 'Amount must be a non-negative decimal string');

const zRetentionPercentInput = z
  .string()
  .trim()
  .regex(/^\d{1,2}(?:\.\d{1,2})?$/, 'Retention percent must be between 0 and 50');

const zSubcontractCodeInput = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_SUBCONTRACT_CODE_MAX)
  .regex(SUBCONTRACT_CODE_RE, 'Subcontract code must use letters, digits, ., _, or -');

const zExpectedUpdatedAt = z
  .string()
  .min(1)
  .max(64)
  .refine(noNul, 'NUL is not allowed');

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

export interface ProjectSubcontractBudgetLineBrief {
  id: string;
  code: string;
  name: string;
  category: string;
  revisedAmount: string;
  currency: string;
  status: string;
}

export const zProjectSubcontractBudgetLineBrief: z.ZodType<
  ProjectSubcontractBudgetLineBrief,
  ProjectSubcontractBudgetLineBrief
> = z.strictObject({
  id: zId,
  code: z.string(),
  name: z.string(),
  category: z.string(),
  revisedAmount: z.string(),
  currency: z.string(),
  status: z.string(),
});

export interface ProjectSubcontractItem {
  id: string;
  projectId: string;
  budgetLineId: string | null;
  budgetLineCode: string | null;
  budgetLineName: string | null;
  code: string;
  vendorName: string;
  vendorContact: string;
  title: string;
  scopeSummary: string;
  contractAmount: string;
  currency: ProjectSubcontractCurrencyContract;
  retentionPercent: string;
  startDate: string | null;
  dueDate: string | null;
  status: ProjectSubcontractStatusContract;
  cumulativeCertified: string;
  cumulativeRetentionHeld: string;
  cumulativeNetPayable: string;
  remainingBalance: string;
  certifiedPercent: string;
  certCount: number;
  approvedCertCount: number;
  pendingCertCount: number;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectSubcontractItem: z.ZodType<ProjectSubcontractItem, ProjectSubcontractItem> =
  z.strictObject({
    id: zId,
    projectId: zId,
    budgetLineId: zId.nullable(),
    budgetLineCode: z.string().nullable(),
    budgetLineName: z.string().nullable(),
    code: z.string().min(1).max(PROJECT_SUBCONTRACT_CODE_MAX),
    vendorName: z.string().min(1).max(PROJECT_SUBCONTRACT_VENDOR_NAME_MAX),
    vendorContact: z.string().max(PROJECT_SUBCONTRACT_VENDOR_CONTACT_MAX),
    title: z.string().min(1).max(PROJECT_SUBCONTRACT_TITLE_MAX),
    scopeSummary: z.string().max(PROJECT_SUBCONTRACT_SCOPE_SUMMARY_MAX),
    contractAmount: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
    currency: zProjectSubcontractCurrency,
    retentionPercent: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
    startDate: zLocalDate.nullable(),
    dueDate: zLocalDate.nullable(),
    status: zProjectSubcontractStatus,
    cumulativeCertified: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
    cumulativeRetentionHeld: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
    cumulativeNetPayable: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
    remainingBalance: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
    certifiedPercent: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
    certCount: z.number().int().nonnegative(),
    approvedCertCount: z.number().int().nonnegative(),
    pendingCertCount: z.number().int().nonnegative(),
    createdBy: zId,
    createdByName: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  });

export interface ProjectSubcontractCertItem {
  id: string;
  projectId: string;
  subcontractId: string;
  certNo: number;
  periodFrom: string | null;
  periodTo: string | null;
  siteLogId: string | null;
  siteLogDate: string | null;
  siteLogTitle: string | null;
  siteLogPhotoCount: number;
  claimedAmount: string;
  certifiedAmount: string;
  retentionHeld: string;
  netPayable: string;
  currency: ProjectSubcontractCurrencyContract;
  workSummary: string;
  inspectionNotes: string;
  status: ProjectSubcontractCertStatusContract;
  approvedBy: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
  expenseId: string | null;
  createdBy: string;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectSubcontractCertItem: z.ZodType<
  ProjectSubcontractCertItem,
  ProjectSubcontractCertItem
> = z.strictObject({
  id: zId,
  projectId: zId,
  subcontractId: zId,
  certNo: z.number().int().min(1),
  periodFrom: zLocalDate.nullable(),
  periodTo: zLocalDate.nullable(),
  siteLogId: zId.nullable(),
  siteLogDate: zLocalDate.nullable(),
  siteLogTitle: z.string().nullable(),
  siteLogPhotoCount: z.number().int().nonnegative(),
  claimedAmount: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  certifiedAmount: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  retentionHeld: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  netPayable: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  currency: zProjectSubcontractCurrency,
  workSummary: z.string().max(PROJECT_SUBCONTRACT_WORK_SUMMARY_MAX),
  inspectionNotes: z.string().max(PROJECT_SUBCONTRACT_INSPECTION_NOTES_MAX),
  status: zProjectSubcontractCertStatus,
  approvedBy: zId.nullable(),
  approvedByName: z.string().nullable(),
  approvedAt: z.string().nullable(),
  expenseId: zId.nullable(),
  createdBy: zId,
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectSubcontractSummary {
  projectId: string;
  subcontractCount: number;
  activeCount: number;
  completedCount: number;
  totalContracted: string;
  totalCertified: string;
  totalRetentionHeld: string;
  totalNetPayable: string;
  totalRemaining: string;
  pendingCertCount: number;
  currency: ProjectSubcontractCurrencyContract;
}

export const zProjectSubcontractSummary: z.ZodType<
  ProjectSubcontractSummary,
  ProjectSubcontractSummary
> = z.strictObject({
  projectId: zId,
  subcontractCount: z.number().int().nonnegative(),
  activeCount: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
  totalContracted: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  totalCertified: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  totalRetentionHeld: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  totalNetPayable: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  totalRemaining: z.string().regex(DECIMAL_OUTPUT_2DP_RE),
  pendingCertCount: z.number().int().nonnegative(),
  currency: zProjectSubcontractCurrency,
});

// ---------------------------------------------------------------------------
// Query Inputs & Outputs
// ---------------------------------------------------------------------------

export interface ProjectSubcontractListCursor {
  updatedAt: string;
  id: string;
}

export const zProjectSubcontractListCursor: z.ZodType<
  ProjectSubcontractListCursor,
  ProjectSubcontractListCursor
> = z.strictObject({
  updatedAt: zExpectedUpdatedAt,
  id: zId,
});

export const zProjectSubcontractListInput = z.strictObject({
  projectId: zId,
  status: zProjectSubcontractStatus.optional(),
  budgetLineId: zId.optional(),
  limit: z.number().int().min(1).max(PROJECT_SUBCONTRACT_LIST_LIMIT_MAX).default(50),
  cursor: zProjectSubcontractListCursor.optional(),
});
export type ProjectSubcontractListInput = z.input<typeof zProjectSubcontractListInput>;

export interface ProjectSubcontractListResult {
  projectId: string;
  items: ProjectSubcontractItem[];
  nextCursor: ProjectSubcontractListCursor | null;
  summary: ProjectSubcontractSummary;
  canManage: boolean;
}

export const zProjectSubcontractListResult: z.ZodType<
  ProjectSubcontractListResult,
  ProjectSubcontractListResult
> = z.strictObject({
  projectId: zId,
  items: z.array(zProjectSubcontractItem).max(PROJECT_SUBCONTRACT_LIST_LIMIT_MAX),
  nextCursor: zProjectSubcontractListCursor.nullable(),
  summary: zProjectSubcontractSummary,
  canManage: z.boolean(),
});

export const zProjectSubcontractGetInput = z.strictObject({
  projectId: zId,
  subcontractId: zId,
});
export type ProjectSubcontractGetInput = z.input<typeof zProjectSubcontractGetInput>;

export interface ProjectSubcontractDetail {
  subcontract: ProjectSubcontractItem;
  certs: ProjectSubcontractCertItem[];
  budgetLine: ProjectSubcontractBudgetLineBrief | null;
  canManage: boolean;
}

export const zProjectSubcontractDetail: z.ZodType<
  ProjectSubcontractDetail,
  ProjectSubcontractDetail
> = z.strictObject({
  subcontract: zProjectSubcontractItem,
  certs: z.array(zProjectSubcontractCertItem).max(PROJECT_SUBCONTRACT_CERTS_MAX_PER_PACKAGE),
  budgetLine: zProjectSubcontractBudgetLineBrief.nullable(),
  canManage: z.boolean(),
});

export const zProjectSubcontractSummaryInput = z.strictObject({
  projectId: zId,
});
export type ProjectSubcontractSummaryInput = z.input<typeof zProjectSubcontractSummaryInput>;

export interface ProjectSubcontractSummaryResult {
  summary: ProjectSubcontractSummary;
  canManage: boolean;
}

export const zProjectSubcontractSummaryResult: z.ZodType<
  ProjectSubcontractSummaryResult,
  ProjectSubcontractSummaryResult
> = z.strictObject({
  summary: zProjectSubcontractSummary,
  canManage: z.boolean(),
});

// ---------------------------------------------------------------------------
// Command Inputs & Outputs
// ---------------------------------------------------------------------------

export const zProjectSubcontractCreateInput = z.strictObject({
  projectId: zId,
  budgetLineId: zId.nullable().optional(),
  code: zSubcontractCodeInput.optional(),
  vendorName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_SUBCONTRACT_VENDOR_NAME_MAX)
    .refine(noNul, 'NUL is not allowed'),
  vendorContact: z
    .string()
    .trim()
    .max(PROJECT_SUBCONTRACT_VENDOR_CONTACT_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_SUBCONTRACT_TITLE_MAX)
    .refine(noNul, 'NUL is not allowed'),
  scopeSummary: z
    .string()
    .trim()
    .max(PROJECT_SUBCONTRACT_SCOPE_SUMMARY_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  contractAmount: zNonNegativeDecimalInput,
  currency: zProjectSubcontractCurrency.optional(),
  retentionPercent: zRetentionPercentInput.default('0.00'),
  startDate: zLocalDate.nullable().optional(),
  dueDate: zLocalDate.nullable().optional(),
  status: zProjectSubcontractStatus.default('draft'),
});
export type ProjectSubcontractCreateInput = z.input<typeof zProjectSubcontractCreateInput>;

export const zProjectSubcontractUpdateInput = z.strictObject({
  projectId: zId,
  subcontractId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt,
  budgetLineId: zId.nullable().optional(),
  code: zSubcontractCodeInput.optional(),
  vendorName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_SUBCONTRACT_VENDOR_NAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  vendorContact: z
    .string()
    .trim()
    .max(PROJECT_SUBCONTRACT_VENDOR_CONTACT_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_SUBCONTRACT_TITLE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  scopeSummary: z
    .string()
    .trim()
    .max(PROJECT_SUBCONTRACT_SCOPE_SUMMARY_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  contractAmount: zNonNegativeDecimalInput.optional(),
  retentionPercent: zRetentionPercentInput.optional(),
  startDate: zLocalDate.nullable().optional(),
  dueDate: zLocalDate.nullable().optional(),
  status: zProjectSubcontractStatus.optional(),
});
export type ProjectSubcontractUpdateInput = z.input<typeof zProjectSubcontractUpdateInput>;

export const zProjectSubcontractDeleteInput = z.strictObject({
  projectId: zId,
  subcontractId: zId,
});
export type ProjectSubcontractDeleteInput = z.input<typeof zProjectSubcontractDeleteInput>;

export interface ProjectSubcontractMutateResult {
  subcontract: ProjectSubcontractItem;
  summary: ProjectSubcontractSummary;
}

export const zProjectSubcontractMutateResult: z.ZodType<
  ProjectSubcontractMutateResult,
  ProjectSubcontractMutateResult
> = z.strictObject({
  subcontract: zProjectSubcontractItem,
  summary: zProjectSubcontractSummary,
});

export interface ProjectSubcontractDeleteResult {
  projectId: string;
  subcontractId: string;
  deleted: boolean;
  summary: ProjectSubcontractSummary;
}

export const zProjectSubcontractDeleteResult: z.ZodType<
  ProjectSubcontractDeleteResult,
  ProjectSubcontractDeleteResult
> = z.strictObject({
  projectId: zId,
  subcontractId: zId,
  deleted: z.boolean(),
  summary: zProjectSubcontractSummary,
});

export const zProjectSubcontractCertCreateInput = z.strictObject({
  projectId: zId,
  subcontractId: zId,
  periodFrom: zLocalDate.nullable().optional(),
  periodTo: zLocalDate.nullable().optional(),
  siteLogId: zId.nullable().optional(),
  claimedAmount: zNonNegativeDecimalInput,
  certifiedAmount: zNonNegativeDecimalInput.optional(),
  retentionHeld: zNonNegativeDecimalInput.optional(),
  workSummary: z
    .string()
    .trim()
    .max(PROJECT_SUBCONTRACT_WORK_SUMMARY_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  inspectionNotes: z
    .string()
    .trim()
    .max(PROJECT_SUBCONTRACT_INSPECTION_NOTES_MAX)
    .refine(noNul, 'NUL is not allowed')
    .default(''),
  status: zProjectSubcontractCertEditableStatus.default('draft'),
});
export type ProjectSubcontractCertCreateInput = z.input<typeof zProjectSubcontractCertCreateInput>;

export const zProjectSubcontractCertUpdateInput = z.strictObject({
  projectId: zId,
  subcontractId: zId,
  certId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt,
  periodFrom: zLocalDate.nullable().optional(),
  periodTo: zLocalDate.nullable().optional(),
  siteLogId: zId.nullable().optional(),
  claimedAmount: zNonNegativeDecimalInput.optional(),
  certifiedAmount: zNonNegativeDecimalInput.optional(),
  retentionHeld: zNonNegativeDecimalInput.optional(),
  workSummary: z
    .string()
    .trim()
    .max(PROJECT_SUBCONTRACT_WORK_SUMMARY_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  inspectionNotes: z
    .string()
    .trim()
    .max(PROJECT_SUBCONTRACT_INSPECTION_NOTES_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  status: zProjectSubcontractCertEditableStatus.optional(),
});
export type ProjectSubcontractCertUpdateInput = z.input<typeof zProjectSubcontractCertUpdateInput>;

export const zProjectSubcontractCertDecideInput = z.strictObject({
  projectId: zId,
  subcontractId: zId,
  certId: zId,
  expectedUpdatedAt: zExpectedUpdatedAt,
  expectedSubcontractUpdatedAt: zExpectedUpdatedAt.optional(),
  decision: zProjectSubcontractCertDecision,
  certifiedAmount: zNonNegativeDecimalInput.optional(),
  retentionHeld: zNonNegativeDecimalInput.optional(),
  inspectionNotes: z
    .string()
    .trim()
    .max(PROJECT_SUBCONTRACT_INSPECTION_NOTES_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  allowOverContract: z.boolean().default(false),
  recordExpense: z.boolean().default(true),
  incurredOn: zLocalDate.optional(),
  billable: z.boolean().default(false),
});
export type ProjectSubcontractCertDecideInput = z.input<typeof zProjectSubcontractCertDecideInput>;

export const zProjectSubcontractCertDeleteInput = z.strictObject({
  projectId: zId,
  subcontractId: zId,
  certId: zId,
});
export type ProjectSubcontractCertDeleteInput = z.input<typeof zProjectSubcontractCertDeleteInput>;

export interface ProjectSubcontractCertMutateResult {
  cert: ProjectSubcontractCertItem;
  subcontract: ProjectSubcontractItem;
  summary: ProjectSubcontractSummary;
}

export const zProjectSubcontractCertMutateResult: z.ZodType<
  ProjectSubcontractCertMutateResult,
  ProjectSubcontractCertMutateResult
> = z.strictObject({
  cert: zProjectSubcontractCertItem,
  subcontract: zProjectSubcontractItem,
  summary: zProjectSubcontractSummary,
});

export interface ProjectSubcontractCertDecideResult {
  cert: ProjectSubcontractCertItem;
  subcontract: ProjectSubcontractItem;
  expenseId: string | null;
  summary: ProjectSubcontractSummary;
  marginSummary: ProjectMarginSummary | null;
}

export const zProjectSubcontractCertDecideResult: z.ZodType<
  ProjectSubcontractCertDecideResult,
  ProjectSubcontractCertDecideResult
> = z.strictObject({
  cert: zProjectSubcontractCertItem,
  subcontract: zProjectSubcontractItem,
  expenseId: zId.nullable(),
  summary: zProjectSubcontractSummary,
  marginSummary: zProjectMarginSummary.nullable(),
});

export interface ProjectSubcontractCertDeleteResult {
  projectId: string;
  subcontractId: string;
  certId: string;
  deleted: boolean;
  subcontract: ProjectSubcontractItem;
  summary: ProjectSubcontractSummary;
}

export const zProjectSubcontractCertDeleteResult: z.ZodType<
  ProjectSubcontractCertDeleteResult,
  ProjectSubcontractCertDeleteResult
> = z.strictObject({
  projectId: zId,
  subcontractId: zId,
  certId: zId,
  deleted: z.boolean(),
  subcontract: zProjectSubcontractItem,
  summary: zProjectSubcontractSummary,
});
