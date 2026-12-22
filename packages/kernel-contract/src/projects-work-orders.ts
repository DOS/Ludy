// SPDX-License-Identifier: AGPL-3.0-only
// Projects External Subcontractor / Freelancer Work Orders contract (#11031, Wave 36A Slice 1).
// Leaf module: never imports ./projects.ts so ESM module loading has no circular TDZ.
import { z } from 'zod';
import { zAccountCode, zId, zLocalDate } from './schemas.ts';

export const WORK_ORDER_TOKEN_HEADER = 'x-work-order-token';
export const PROJECT_WORK_ORDER_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const PROJECT_WORK_ORDER_PAGE_PREFIX = '/-/work-order#';

export const PROJECT_WORK_ORDER_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const PROJECT_WORK_ORDER_MAX_ATTACHMENTS_PER_SUBMISSION = 5;
export const PROJECT_WORK_ORDER_MAX_ATTACHMENTS_TOTAL = 20;
export const PROJECT_WORK_ORDER_MAX_ROUNDS = 20;
export const PROJECT_WORK_ORDER_DEFAULT_TTL_DAYS = 30;
export const PROJECT_WORK_ORDER_MAX_TTL_DAYS = 90;
export const PROJECT_WORK_ORDER_PIT_THRESHOLD_VND = '2000000';

export const PROJECT_WORK_ORDER_VIEWS_PER_MINUTE = 60;
export const PROJECT_WORK_ORDER_TOKEN_VIEWS_PER_MINUTE = 30;
export const PROJECT_WORK_ORDER_SUBMITS_PER_MINUTE = 15;
export const PROJECT_WORK_ORDER_TOKEN_SUBMITS_PER_MINUTE = 10;
export const PROJECT_WORK_ORDER_UPLOADS_PER_MINUTE = 20;
export const PROJECT_WORK_ORDER_TOKEN_UPLOADS_PER_MINUTE = 15;
export const PROJECT_WORK_ORDER_ATTACHMENT_DELETES_PER_MINUTE = 30;
export const PROJECT_WORK_ORDER_TOKEN_ATTACHMENT_DELETES_PER_MINUTE = 20;

export const PROJECT_WORK_ORDER_VENDOR_NAME_MAX = 120;
export const PROJECT_WORK_ORDER_VENDOR_CONTACT_MAX = 200;
export const PROJECT_WORK_ORDER_VENDOR_TAX_CODE_MAX = 32;
export const PROJECT_WORK_ORDER_TITLE_MAX = 200;
export const PROJECT_WORK_ORDER_SCOPE_MD_MAX = 8000;
export const PROJECT_WORK_ORDER_DELIVERY_NOTE_MAX = 4000;
export const PROJECT_WORK_ORDER_INVOICE_REF_MAX = 120;
export const PROJECT_WORK_ORDER_SUBMITTER_NAME_MAX = 120;
export const PROJECT_WORK_ORDER_DECISION_NOTE_MAX = 2000;
export const PROJECT_WORK_ORDER_FILENAME_MAX = 255;

export const PROJECT_WORK_ORDER_VENDOR_KINDS = ['person', 'company'] as const;
export type ProjectWorkOrderVendorKind = (typeof PROJECT_WORK_ORDER_VENDOR_KINDS)[number];
export const zProjectWorkOrderVendorKind = z.enum(PROJECT_WORK_ORDER_VENDOR_KINDS);

export const PROJECT_WORK_ORDER_CURRENCIES = ['VND', 'USD', 'EUR'] as const;
export type ProjectWorkOrderCurrency = (typeof PROJECT_WORK_ORDER_CURRENCIES)[number];
export const zProjectWorkOrderCurrency = z.enum(PROJECT_WORK_ORDER_CURRENCIES);

export const PROJECT_WORK_ORDER_VAT_RATES = ['KCT', '0%', '5%', '8%', '10%'] as const;
export type ProjectWorkOrderVatRate = (typeof PROJECT_WORK_ORDER_VAT_RATES)[number];
export const zProjectWorkOrderVatRate = z.enum(PROJECT_WORK_ORDER_VAT_RATES);

export const PROJECT_WORK_ORDER_STATUSES = [
  'draft',
  'sent',
  'submitted',
  'revision_requested',
  'accepted',
  'cancelled',
] as const;
export type ProjectWorkOrderStatus = (typeof PROJECT_WORK_ORDER_STATUSES)[number];
export const zProjectWorkOrderStatus = z.enum(PROJECT_WORK_ORDER_STATUSES);

export const PROJECT_WORK_ORDER_PAYABLE_STATUSES = [
  'none',
  'proposal_pending',
  'manual_recorded',
] as const;
export type ProjectWorkOrderPayableStatus = (typeof PROJECT_WORK_ORDER_PAYABLE_STATUSES)[number];
export const zProjectWorkOrderPayableStatus = z.enum(PROJECT_WORK_ORDER_PAYABLE_STATUSES);

export const PROJECT_WORK_ORDER_SUBMISSION_DECISIONS = [
  'pending',
  'accepted',
  'revision_requested',
] as const;
export type ProjectWorkOrderSubmissionDecision =
  (typeof PROJECT_WORK_ORDER_SUBMISSION_DECISIONS)[number];
export const zProjectWorkOrderSubmissionDecision = z.enum(
  PROJECT_WORK_ORDER_SUBMISSION_DECISIONS,
);

export const PROJECT_WORK_ORDER_ATTACHMENT_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/zip',
] as const;
export type ProjectWorkOrderAttachmentMimeType =
  (typeof PROJECT_WORK_ORDER_ATTACHMENT_MIME_TYPES)[number];
export const zProjectWorkOrderAttachmentMimeType = z.enum(
  PROJECT_WORK_ORDER_ATTACHMENT_MIME_TYPES,
);

export const PROJECT_WORK_ORDER_FINANCE_PROPOSAL_STATUSES = [
  'pending',
  'approved',
  'executed',
  'rejected',
  'failed',
  'cancelled',
  'expired',
] as const;
export type ProjectWorkOrderFinanceProposalStatus =
  (typeof PROJECT_WORK_ORDER_FINANCE_PROPOSAL_STATUSES)[number];
export const zProjectWorkOrderFinanceProposalStatus = z.enum(
  PROJECT_WORK_ORDER_FINANCE_PROPOSAL_STATUSES,
);

const noNul = (s: string) => !s.includes('\u0000');

const POSITIVE_DECIMAL_4_RE =
  /^(?:0\.(?:[1-9]\d{0,3}|0[1-9]\d{0,2}|00[1-9]\d?|000[1-9])|[1-9]\d{0,11}(?:\.\d{1,4})?)$/;

export const zProjectWorkOrderAmount = z
  .string()
  .trim()
  .refine((s) => POSITIVE_DECIMAL_4_RE.test(s), {
    message: 'Amount must be a positive decimal string with at most 4 decimal places',
  });

export function isStrictHttpsDeliverableUrl(raw: string): boolean {
  if (!raw || raw.length > 2000 || /[\p{Cc}\s]/u.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export const zProjectWorkOrderDeliverableLink = z.object({
  url: z
    .string()
    .trim()
    .min(8)
    .max(2000)
    .refine(isStrictHttpsDeliverableUrl, 'Deliverable link must be a valid https:// URL'),
  label: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
});
export type ProjectWorkOrderDeliverableLink = z.infer<typeof zProjectWorkOrderDeliverableLink>;

export const zProjectWorkOrderBankInfo = z.object({
  bankName: z.string().trim().min(1).max(120).refine(noNul, 'NUL is not allowed'),
  accountNumber: z.string().trim().min(1).max(64).refine(noNul, 'NUL is not allowed'),
  accountHolder: z.string().trim().min(1).max(120).refine(noNul, 'NUL is not allowed'),
  branch: z.string().trim().min(1).max(120).refine(noNul, 'NUL is not allowed').optional(),
});
export type ProjectWorkOrderBankInfo = z.infer<typeof zProjectWorkOrderBankInfo>;

export const zProjectWorkOrderVendorName = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_WORK_ORDER_VENDOR_NAME_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectWorkOrderVendorContact = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_WORK_ORDER_VENDOR_CONTACT_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectWorkOrderVendorTaxCode = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_WORK_ORDER_VENDOR_TAX_CODE_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectWorkOrderTitle = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_WORK_ORDER_TITLE_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectWorkOrderScopeMd = z
  .string()
  .max(PROJECT_WORK_ORDER_SCOPE_MD_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectWorkOrderDeliveryNote = z
  .string()
  .trim()
  .max(PROJECT_WORK_ORDER_DELIVERY_NOTE_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectWorkOrderInvoiceRef = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_WORK_ORDER_INVOICE_REF_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectWorkOrderSubmitterName = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_WORK_ORDER_SUBMITTER_NAME_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectWorkOrderDecisionNote = z
  .string()
  .trim()
  .max(PROJECT_WORK_ORDER_DECISION_NOTE_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectWorkOrderTtlDays = z
  .number()
  .int()
  .min(1)
  .max(PROJECT_WORK_ORDER_MAX_TTL_DAYS);

export const zProjectWorkOrderAttachmentItem = z.object({
  id: zId,
  workOrderId: zId,
  submissionId: zId.nullable(),
  filename: z.string(),
  contentType: zProjectWorkOrderAttachmentMimeType,
  sizeBytes: z.number().int().positive(),
  sha256: z.string(),
  tainted: z.literal(true),
  createdAt: z.string(),
});
export type ProjectWorkOrderAttachmentItem = z.infer<typeof zProjectWorkOrderAttachmentItem>;

export const zProjectWorkOrderSubmissionItem = z.object({
  id: zId,
  workOrderId: zId,
  roundNo: z.number().int().positive(),
  claimedAmount: z.string(),
  deliveryNote: z.string().nullable(),
  deliverableLinks: z.array(zProjectWorkOrderDeliverableLink),
  bankInfo: zProjectWorkOrderBankInfo.nullable(),
  invoiceRef: z.string().nullable(),
  submitterName: z.string().nullable(),
  tainted: z.literal(true),
  decision: zProjectWorkOrderSubmissionDecision,
  decisionNote: z.string().nullable(),
  decidedBy: zId.nullable(),
  decidedAt: z.string().nullable(),
  createdAt: z.string(),
  attachments: z.array(zProjectWorkOrderAttachmentItem),
});
export type ProjectWorkOrderSubmissionItem = z.infer<typeof zProjectWorkOrderSubmissionItem>;

export const zProjectWorkOrderFinanceProposalLive = z.object({
  proposalId: zId,
  latestProposalId: zId,
  status: zProjectWorkOrderFinanceProposalStatus,
  decidedAt: z.string().nullable(),
});
export type ProjectWorkOrderFinanceProposalLive = z.infer<
  typeof zProjectWorkOrderFinanceProposalLive
>;

export const zProjectWorkOrderItem = z.object({
  id: zId,
  projectId: zId,
  taskId: zId.nullable(),
  milestoneId: zId.nullable(),
  budgetLineId: zId.nullable(),
  vendorPartyId: zId.nullable(),
  vendorName: z.string(),
  vendorKind: zProjectWorkOrderVendorKind,
  vendorContact: z.string().nullable(),
  vendorTaxCode: z.string().nullable(),
  title: z.string(),
  scopeMd: z.string().nullable(),
  agreedAmount: z.string(),
  currency: zProjectWorkOrderCurrency,
  vatRate: zProjectWorkOrderVatRate,
  dueOn: zLocalDate.nullable(),
  status: zProjectWorkOrderStatus,
  acceptedAmount: z.string().nullable(),
  acceptedVatAmount: z.string().nullable(),
  acceptedAt: z.string().nullable(),
  acceptedBy: zId.nullable(),
  expenseId: zId.nullable(),
  financeProposalId: zId.nullable(),
  payableStatus: zProjectWorkOrderPayableStatus,
  hasActiveLink: z.boolean(),
  linkExpiresAt: z.string().nullable(),
  linkRevokedAt: z.string().nullable(),
  latestRoundNo: z.number().int().min(0),
  latestClaimedAmount: z.string().nullable(),
  pitReminderRequired: z.boolean(),
  createdBy: zId.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectWorkOrderItem = z.infer<typeof zProjectWorkOrderItem>;

export const zProjectWorkOrderDetail = zProjectWorkOrderItem.extend({
  submissions: z.array(zProjectWorkOrderSubmissionItem),
  unattachedAttachments: z.array(zProjectWorkOrderAttachmentItem),
  financeProposalLive: zProjectWorkOrderFinanceProposalLive.nullable(),
  financeEnabled: z.boolean(),
});
export type ProjectWorkOrderDetail = z.infer<typeof zProjectWorkOrderDetail>;

export const zProjectWorkOrderListInput = z.object({
  projectId: zId,
  budgetLineId: zId.optional(),
  status: zProjectWorkOrderStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
  offset: z.number().int().min(0).max(5000).default(0),
});
export type ProjectWorkOrderListInput = z.infer<typeof zProjectWorkOrderListInput>;

export const zProjectWorkOrderListSummary = z.object({
  totalCount: z.number().int().min(0),
  openCount: z.number().int().min(0),
  submittedCount: z.number().int().min(0),
  acceptedCount: z.number().int().min(0),
  agreedTotalByCurrency: z.record(z.string(), z.string()),
  acceptedTotalByCurrency: z.record(z.string(), z.string()),
});
export type ProjectWorkOrderListSummary = z.infer<typeof zProjectWorkOrderListSummary>;

export const zProjectWorkOrderListResult = z.object({
  projectId: zId,
  items: z.array(zProjectWorkOrderItem),
  total: z.number().int().min(0),
  summary: zProjectWorkOrderListSummary,
  financeEnabled: z.boolean(),
});
export type ProjectWorkOrderListResult = z.infer<typeof zProjectWorkOrderListResult>;

export const zProjectWorkOrderGetInput = z.object({
  projectId: zId,
  workOrderId: zId,
});
export type ProjectWorkOrderGetInput = z.infer<typeof zProjectWorkOrderGetInput>;

export const zProjectWorkOrderGetResult = z.object({
  workOrder: zProjectWorkOrderDetail,
});
export type ProjectWorkOrderGetResult = z.infer<typeof zProjectWorkOrderGetResult>;

export const zProjectWorkOrderCreateInput = z.object({
  projectId: zId,
  taskId: zId.nullable().optional(),
  milestoneId: zId.nullable().optional(),
  budgetLineId: zId.nullable().optional(),
  vendorPartyId: zId.nullable().optional(),
  vendorName: zProjectWorkOrderVendorName,
  vendorKind: zProjectWorkOrderVendorKind.default('person'),
  vendorContact: zProjectWorkOrderVendorContact.nullable().optional(),
  vendorTaxCode: zProjectWorkOrderVendorTaxCode.nullable().optional(),
  title: zProjectWorkOrderTitle,
  scopeMd: zProjectWorkOrderScopeMd.nullable().optional(),
  agreedAmount: zProjectWorkOrderAmount,
  currency: zProjectWorkOrderCurrency.default('VND'),
  vatRate: zProjectWorkOrderVatRate.default('KCT'),
  dueOn: zLocalDate.nullable().optional(),
  asDraft: z.boolean().default(false),
  linkTtlDays: zProjectWorkOrderTtlDays.optional(),
});
export type ProjectWorkOrderCreateInput = z.infer<typeof zProjectWorkOrderCreateInput>;

export const zProjectWorkOrderCreateResult = z.object({
  workOrder: zProjectWorkOrderItem,
  magicUrl: z.string().nullable(),
});
export type ProjectWorkOrderCreateResult = z.infer<typeof zProjectWorkOrderCreateResult>;

export const zProjectWorkOrderUpdateInput = z.object({
  projectId: zId,
  workOrderId: zId,
  taskId: zId.nullable().optional(),
  milestoneId: zId.nullable().optional(),
  budgetLineId: zId.nullable().optional(),
  vendorPartyId: zId.nullable().optional(),
  vendorName: zProjectWorkOrderVendorName.optional(),
  vendorKind: zProjectWorkOrderVendorKind.optional(),
  vendorContact: zProjectWorkOrderVendorContact.nullable().optional(),
  vendorTaxCode: zProjectWorkOrderVendorTaxCode.nullable().optional(),
  title: zProjectWorkOrderTitle.optional(),
  scopeMd: zProjectWorkOrderScopeMd.nullable().optional(),
  agreedAmount: zProjectWorkOrderAmount.optional(),
  currency: zProjectWorkOrderCurrency.optional(),
  vatRate: zProjectWorkOrderVatRate.optional(),
  dueOn: zLocalDate.nullable().optional(),
});
export type ProjectWorkOrderUpdateInput = z.infer<typeof zProjectWorkOrderUpdateInput>;

export const zProjectWorkOrderMutateResult = z.object({
  workOrder: zProjectWorkOrderItem,
});
export type ProjectWorkOrderMutateResult = z.infer<typeof zProjectWorkOrderMutateResult>;

export const zProjectWorkOrderRotateLinkInput = z.object({
  projectId: zId,
  workOrderId: zId,
  linkTtlDays: zProjectWorkOrderTtlDays.optional(),
});
export type ProjectWorkOrderRotateLinkInput = z.infer<typeof zProjectWorkOrderRotateLinkInput>;

export const zProjectWorkOrderRotateLinkResult = z.object({
  workOrder: zProjectWorkOrderItem,
  magicUrl: z.string(),
});
export type ProjectWorkOrderRotateLinkResult = z.infer<typeof zProjectWorkOrderRotateLinkResult>;

export const zProjectWorkOrderRevokeLinkInput = z.object({
  projectId: zId,
  workOrderId: zId,
});
export type ProjectWorkOrderRevokeLinkInput = z.infer<typeof zProjectWorkOrderRevokeLinkInput>;

export const zProjectWorkOrderCancelInput = z.object({
  projectId: zId,
  workOrderId: zId,
  reason: zProjectWorkOrderDecisionNote.optional(),
});
export type ProjectWorkOrderCancelInput = z.infer<typeof zProjectWorkOrderCancelInput>;

export const zProjectWorkOrderRequestRevisionInput = z.object({
  projectId: zId,
  workOrderId: zId,
  decisionNote: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_WORK_ORDER_DECISION_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed'),
});
export type ProjectWorkOrderRequestRevisionInput = z.infer<
  typeof zProjectWorkOrderRequestRevisionInput
>;

export const zProjectWorkOrderAcceptInput = z.object({
  projectId: zId,
  workOrderId: zId,
  acceptedAmount: zProjectWorkOrderAmount.optional(),
  vatRate: zProjectWorkOrderVatRate.optional(),
  deductibleVat: z.boolean().default(false),
  incurredOn: zLocalDate.optional(),
  billable: z.boolean().default(false),
  decisionNote: zProjectWorkOrderDecisionNote.optional(),
  createFinancePayableProposal: z.boolean().default(true),
  vendorPartyId: zId.nullable().optional(),
  createVendorPartyIfMissing: z.boolean().default(false),
  expenseAccount: zAccountCode.optional(),
  vatAccount: zAccountCode.optional(),
  payableAccount: zAccountCode.optional(),
  legalEntityId: zId.optional(),
  budgetLineId: zId.nullable().optional(),
});
export type ProjectWorkOrderAcceptInput = z.infer<typeof zProjectWorkOrderAcceptInput>;

export const zProjectWorkOrderAcceptResult = z.object({
  workOrder: zProjectWorkOrderItem,
  expenseId: zId,
  netAmount: z.string(),
  vatAmount: z.string(),
  grossTotal: z.string(),
  financeProposalId: zId.nullable(),
  payableStatus: zProjectWorkOrderPayableStatus,
  financeFallbackReason: z
    .enum(['opted_out', 'finance_inactive', 'non_vnd_currency', 'missing_vendor_party', 'books_unsupported'])
    .nullable(),
  pitReminderRequired: z.boolean(),
});
export type ProjectWorkOrderAcceptResult = z.infer<typeof zProjectWorkOrderAcceptResult>;

export const zProjectWorkOrderAttachmentDownloadMetaInput = z.object({
  attachmentId: zId,
});
export type ProjectWorkOrderAttachmentDownloadMetaInput = z.infer<
  typeof zProjectWorkOrderAttachmentDownloadMetaInput
>;

export const zProjectWorkOrderAttachmentDownloadMetaResult = z.object({
  attachmentId: zId,
  projectId: zId,
  workOrderId: zId,
  filename: z.string(),
  contentType: zProjectWorkOrderAttachmentMimeType,
  sizeBytes: z.number().int().positive(),
  sha256: z.string(),
  storageKey: z.string(),
});
export type ProjectWorkOrderAttachmentDownloadMetaResult = z.infer<
  typeof zProjectWorkOrderAttachmentDownloadMetaResult
>;

// Public zero-login magic-link request/response schemas (used by apps/kernel HTTP edge and Slice 2 UI).
export const zProjectWorkOrderPublicViewRequest = z.object({
  token: z.string().trim().regex(PROJECT_WORK_ORDER_TOKEN_PATTERN).optional(),
});

export const zProjectWorkOrderPublicSubmissionSummary = z.object({
  id: zId,
  roundNo: z.number().int().positive(),
  claimedAmount: z.string(),
  deliveryNote: z.string().nullable(),
  deliverableLinks: z.array(zProjectWorkOrderDeliverableLink),
  hasBankInfo: z.boolean(),
  invoiceRef: z.string().nullable(),
  submitterName: z.string().nullable(),
  decision: zProjectWorkOrderSubmissionDecision,
  decisionNote: z.string().nullable(),
  createdAt: z.string(),
  decidedAt: z.string().nullable(),
});

export const zProjectWorkOrderPublicAttachmentSummary = z.object({
  id: zId,
  submissionId: zId.nullable(),
  filename: z.string(),
  contentType: zProjectWorkOrderAttachmentMimeType,
  sizeBytes: z.number().int().positive(),
  createdAt: z.string(),
});

export const zProjectWorkOrderPublicViewResult = z.object({
  orgName: z.string(),
  projectName: z.string(),
  workOrder: z.object({
    id: zId,
    title: z.string(),
    vendorName: z.string(),
    vendorKind: zProjectWorkOrderVendorKind,
    scopeMd: z.string().nullable(),
    agreedAmount: z.string(),
    currency: zProjectWorkOrderCurrency,
    vatRate: zProjectWorkOrderVatRate,
    dueOn: zLocalDate.nullable(),
    status: z.enum(['sent', 'submitted', 'revision_requested']),
    linkExpiresAt: z.string().nullable(),
    canSubmit: z.boolean(),
  }),
  submissions: z.array(zProjectWorkOrderPublicSubmissionSummary),
  attachments: z.array(zProjectWorkOrderPublicAttachmentSummary),
});
export type ProjectWorkOrderPublicViewResult = z.infer<typeof zProjectWorkOrderPublicViewResult>;

export const zProjectWorkOrderPublicSubmitRequest = z.object({
  token: z.string().trim().regex(PROJECT_WORK_ORDER_TOKEN_PATTERN).optional(),
  claimedAmount: zProjectWorkOrderAmount,
  deliveryNote: zProjectWorkOrderDeliveryNote.nullable().optional(),
  deliverableLinks: z.array(zProjectWorkOrderDeliverableLink).max(10).default([]),
  bankInfo: zProjectWorkOrderBankInfo.nullable().optional(),
  invoiceRef: zProjectWorkOrderInvoiceRef.nullable().optional(),
  submitterName: zProjectWorkOrderSubmitterName.nullable().optional(),
  attachmentIds: z.array(zId).max(PROJECT_WORK_ORDER_MAX_ATTACHMENTS_PER_SUBMISSION).default([]),
});
export type ProjectWorkOrderPublicSubmitRequest = z.infer<
  typeof zProjectWorkOrderPublicSubmitRequest
>;

export const zProjectWorkOrderPublicSubmitResult = z.object({
  workOrderId: zId,
  workOrderStatus: z.literal('submitted'),
  submission: zProjectWorkOrderPublicSubmissionSummary.omit({ decisionNote: true, decidedAt: true }),
  linkedAttachmentIds: z.array(zId),
});
export type ProjectWorkOrderPublicSubmitResult = z.infer<
  typeof zProjectWorkOrderPublicSubmitResult
>;

export const zProjectWorkOrderPublicAttachmentResult = z.object({
  attachment: zProjectWorkOrderPublicAttachmentSummary.extend({
    workOrderId: zId,
  }),
});
export type ProjectWorkOrderPublicAttachmentResult = z.infer<
  typeof zProjectWorkOrderPublicAttachmentResult
>;

export const zProjectWorkOrderPublicDeleteAttachmentResult = z.object({
  ok: z.literal(true),
  id: zId,
});
export type ProjectWorkOrderPublicDeleteAttachmentResult = z.infer<
  typeof zProjectWorkOrderPublicDeleteAttachmentResult
>;

// Wave 36A Slice 3 (#11108): Metered @Vy Subcontractor Brief Drafter & Pre-Acceptance Delivery Auditor.
export const PROJECT_WORK_ORDER_AUDIT_BRIEF_PROMPT_MAX = 1500;

export const PROJECT_WORK_ORDER_AUDIT_FLAG_CODES = [
  'claimed_amount_mismatch',
  'missing_deliverables',
  'individual_pit_reminder',
  'late_submission',
  'scope_short_or_empty',
] as const;
export type ProjectWorkOrderAuditFlagCode =
  (typeof PROJECT_WORK_ORDER_AUDIT_FLAG_CODES)[number];
export const zProjectWorkOrderAuditFlagCode = z.enum(PROJECT_WORK_ORDER_AUDIT_FLAG_CODES);

export const PROJECT_WORK_ORDER_AUDIT_AI_STATES = [
  'ready',
  'off',
  'paused',
  'budget',
  'forbidden',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectWorkOrderAuditAiState =
  (typeof PROJECT_WORK_ORDER_AUDIT_AI_STATES)[number];
export const zProjectWorkOrderAuditAiState = z.enum(PROJECT_WORK_ORDER_AUDIT_AI_STATES);

export const PROJECT_WORK_ORDER_AUDIT_FALLBACK_REASONS = [
  'off',
  'paused',
  'budget',
  'forbidden',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectWorkOrderAuditFallbackReason =
  (typeof PROJECT_WORK_ORDER_AUDIT_FALLBACK_REASONS)[number];
export const zProjectWorkOrderAuditFallbackReason = z.enum(
  PROJECT_WORK_ORDER_AUDIT_FALLBACK_REASONS,
);

export const PROJECT_WORK_ORDER_AUDIT_RISK_LEVELS = ['critical', 'warn', 'healthy'] as const;
export type ProjectWorkOrderAuditRiskLevel =
  (typeof PROJECT_WORK_ORDER_AUDIT_RISK_LEVELS)[number];
export const zProjectWorkOrderAuditRiskLevel = z.enum(PROJECT_WORK_ORDER_AUDIT_RISK_LEVELS);

export const PROJECT_WORK_ORDER_AUDIT_FLAG_SEVERITIES = ['critical', 'warn', 'info'] as const;
export type ProjectWorkOrderAuditFlagSeverity =
  (typeof PROJECT_WORK_ORDER_AUDIT_FLAG_SEVERITIES)[number];
export const zProjectWorkOrderAuditFlagSeverity = z.enum(
  PROJECT_WORK_ORDER_AUDIT_FLAG_SEVERITIES,
);

export const PROJECT_WORK_ORDER_AUDIT_DELTA_DIRECTIONS = ['over', 'under', 'exact'] as const;
export type ProjectWorkOrderAuditDeltaDirection =
  (typeof PROJECT_WORK_ORDER_AUDIT_DELTA_DIRECTIONS)[number];
export const zProjectWorkOrderAuditDeltaDirection = z.enum(
  PROJECT_WORK_ORDER_AUDIT_DELTA_DIRECTIONS,
);

export const zProjectWorkOrderDraftBriefInput = z.object({
  projectId: zId,
  prompt: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_WORK_ORDER_AUDIT_BRIEF_PROMPT_MAX)
    .refine(noNul, 'NUL is not allowed'),
  taskId: zId.nullable().optional(),
  milestoneId: zId.nullable().optional(),
  vendorName: zProjectWorkOrderVendorName.nullable().optional(),
  vendorKind: zProjectWorkOrderVendorKind.optional(),
  agreedAmount: zProjectWorkOrderAmount.nullable().optional(),
  currency: zProjectWorkOrderCurrency.optional(),
  dueOn: zLocalDate.nullable().optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectWorkOrderDraftBriefInput = z.infer<typeof zProjectWorkOrderDraftBriefInput>;

export const zProjectWorkOrderDraftBriefPayload = z.object({
  title: z.string(),
  scopeMd: z.string(),
  acceptanceChecklist: z.array(z.string()),
  suggestedDeliverables: z.array(z.string()),
});
export type ProjectWorkOrderDraftBriefPayload = z.infer<typeof zProjectWorkOrderDraftBriefPayload>;

export const zProjectWorkOrderDraftBriefResult = z.object({
  projectId: zId,
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  agent: z.literal('gm'),
  operation: z.literal('projects.work_order_audit'),
  draft: zProjectWorkOrderDraftBriefPayload,
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectWorkOrderAuditAiState,
  aiUnavailable: z.boolean(),
  fallbackReason: zProjectWorkOrderAuditFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectWorkOrderDraftBriefResult = z.infer<typeof zProjectWorkOrderDraftBriefResult>;

export const zProjectWorkOrderAuditSubmissionInput = z.object({
  projectId: zId,
  workOrderId: zId,
  submissionId: zId.optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectWorkOrderAuditSubmissionInput = z.infer<
  typeof zProjectWorkOrderAuditSubmissionInput
>;

export const zProjectWorkOrderAuditFlag = z.object({
  code: zProjectWorkOrderAuditFlagCode,
  severity: zProjectWorkOrderAuditFlagSeverity,
  blocking: z.boolean(),
  detail: z.string(),
  deltaAmount: z.string().nullable(),
  deltaDirection: zProjectWorkOrderAuditDeltaDirection.nullable(),
  daysLate: z.number().int().nullable(),
});
export type ProjectWorkOrderAuditFlag = z.infer<typeof zProjectWorkOrderAuditFlag>;

export const zProjectWorkOrderAuditMetrics = z.object({
  currency: zProjectWorkOrderCurrency,
  vendorKind: zProjectWorkOrderVendorKind,
  vatRate: zProjectWorkOrderVatRate,
  agreedAmount: z.string(),
  claimedAmount: z.string(),
  effectiveAmount: z.string(),
  amountDelta: z.string(),
  amountDeltaDirection: zProjectWorkOrderAuditDeltaDirection,
  deliverableUrlCount: z.number().int().min(0),
  attachmentCount: z.number().int().min(0),
  dueOn: zLocalDate.nullable(),
  submittedOn: zLocalDate,
  daysLate: z.number().int().min(0),
  pitReminderRequired: z.boolean(),
  scopeCharCount: z.number().int().min(0),
  summaryCharCount: z.number().int().min(0),
  hasBankInfo: z.boolean(),
});
export type ProjectWorkOrderAuditMetrics = z.infer<typeof zProjectWorkOrderAuditMetrics>;

export const zProjectWorkOrderAuditSubmissionResult = z.object({
  projectId: zId,
  workOrderId: zId,
  submissionId: zId,
  roundNo: z.number().int().positive(),
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  agent: z.literal('gm'),
  operation: z.literal('projects.work_order_audit'),
  overallRisk: zProjectWorkOrderAuditRiskLevel,
  metrics: zProjectWorkOrderAuditMetrics,
  flags: z.array(zProjectWorkOrderAuditFlag),
  summary: z.string(),
  highlights: z.array(z.string()),
  checklistFindings: z.array(z.string()),
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectWorkOrderAuditAiState,
  aiUnavailable: z.boolean(),
  fallbackReason: zProjectWorkOrderAuditFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectWorkOrderAuditSubmissionResult = z.infer<
  typeof zProjectWorkOrderAuditSubmissionResult
>;
