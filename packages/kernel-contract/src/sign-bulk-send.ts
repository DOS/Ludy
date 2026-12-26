// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 8a (#6296): Bulk Send from One Template contracts, bounds, and sanitization helpers.
import { z } from 'zod';
import { zId } from './schemas.ts';
import {
  SIGN_DELIVERY_MODES,
  SIGN_DOCX_MAX_VAR_VALUE_CHARS,
  zSignDeliveryMode,
  zSignDocxMergeValues,
  zSignTemplateRoleKey,
} from './sign.ts';

export const SIGN_BULK_MAX_RECIPIENTS = 200;
export const SIGN_BULK_MAX_ACTIVE_BATCHES_PER_ORG = 5;
export const SIGN_BULK_MAX_RECIPIENTS_24H = 1000;
export const SIGN_BULK_MFA_THRESHOLD = 25;
export const SIGN_BULK_MAX_RETRY_ATTEMPTS = 5;
export const SIGN_BULK_CHECK_HEADERS_MAX = 60;
export const SIGN_BULK_CHECK_SAMPLE_ROWS_MAX = 5;
export const SIGN_BULK_CHECK_ROWS_MAX = 200;

export const SIGN_BULK_SOURCE_KINDS = ['csv', 'xlsx', 'crm', 'manual'] as const;
export type SignBulkSourceKind = (typeof SIGN_BULK_SOURCE_KINDS)[number];
export const zSignBulkSourceKind = z.enum(SIGN_BULK_SOURCE_KINDS);

export const SIGN_BULK_STATUSES = [
  'queued',
  'processing',
  'completed',
  'partial_failure',
  'failed',
  'cancelled',
] as const;
export type SignBulkStatus = (typeof SIGN_BULK_STATUSES)[number];
export const zSignBulkStatus = z.enum(SIGN_BULK_STATUSES);

export const SIGN_BULK_RECIPIENT_STATUSES = [
  'queued',
  'merging',
  'sent',
  'failed',
  'cancelled',
] as const;
export type SignBulkRecipientStatus = (typeof SIGN_BULK_RECIPIENT_STATUSES)[number];
export const zSignBulkRecipientStatus = z.enum(SIGN_BULK_RECIPIENT_STATUSES);

export const SIGN_BULK_OPS_STATUSES = [
  'queued',
  'sent',
  'viewed',
  'signed',
  'declined',
  'failed',
  'cancelled',
] as const;
export type SignBulkOpsStatus = (typeof SIGN_BULK_OPS_STATUSES)[number];
export const zSignBulkOpsStatus = z.enum(SIGN_BULK_OPS_STATUSES);

export type SignBulkStatusBreakdown = {
    queued: number;
    sent: number;
    viewed: number;
    signed: number;
    declined: number;
    failed: number;
    cancelled: number;
  };
export const zSignBulkStatusBreakdown: z.ZodType<SignBulkStatusBreakdown, SignBulkStatusBreakdown> = z.strictObject({
  queued: z.number().int().min(0),
  sent: z.number().int().min(0),
  viewed: z.number().int().min(0),
  signed: z.number().int().min(0),
  declined: z.number().int().min(0),
  failed: z.number().int().min(0),
  cancelled: z.number().int().min(0),
});

function stripBulkControlAndBidi(value: string, replaceChar: string, allowNewlines: boolean): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (allowNewlines && (code === 0x0a || code === 0x0d || code === 0x09)) {
      out += value[i]!;
      continue;
    }
    const isCtrl = code <= 0x1f || code === 0x7f;
    const isBidi =
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff;
    out += isCtrl || isBidi ? replaceChar : value[i]!;
  }
  return out;
}

export function sanitizeBulkSingleLineText(value: string): string {
  return stripBulkControlAndBidi(value, ' ', false).replace(/\s+/g, ' ').trim();
}

export function sanitizeBulkMultiLineText(value: string): string {
  return stripBulkControlAndBidi(value, '', true).trim();
}

export function sanitizeBulkMergeValue(value: string): { value: string; hadTagInjection: boolean } {
  const withoutControls = stripBulkControlAndBidi(value, '', true);
  const stripped = withoutControls.replace(/\{\{|\}\}/g, '');
  return {
    value: stripped.trim(),
    hadTagInjection: stripped !== withoutControls,
  };
}

export type SignBulkRecipientInput = {
    name: string;
    email?: string | null | undefined;
    phone?: string | null | undefined;
    crmPartyId?: string | null | undefined;
    mergeValues?: Record<string, string> | undefined;
  };
export const zSignBulkRecipientInput: z.ZodType<SignBulkRecipientInput, SignBulkRecipientInput> = z.strictObject({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().max(320).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  crmPartyId: zId.nullable().optional(),
  mergeValues: zSignDocxMergeValues.optional(),
});

export const zSignBulkCreateInput = z.strictObject({
  templateId: zId,
  expectedTemplateVersion: z.number().int().min(1).optional(),
  title: z.string().trim().min(1).max(300),
  subject: z.string().trim().max(300).nullable().optional(),
  message: z.string().trim().max(5000).nullable().optional(),
  targetRoleKey: zSignTemplateRoleKey.optional(),
  deliveryMode: zSignDeliveryMode,
  requireEmailOtp: z.boolean().optional(),
  allowDelegation: z.boolean().default(false),
  expiresAt: z.iso.datetime({ offset: true }).nullable().optional(),
  sourceKind: zSignBulkSourceKind.default('manual'),
  aiChecked: z.boolean().default(false),
  confirmedCount: z.number().int().min(1).max(SIGN_BULK_MAX_RECIPIENTS),
  recipients: z.array(zSignBulkRecipientInput).min(1).max(SIGN_BULK_MAX_RECIPIENTS),
  idempotencyKey: zId.optional(),
});
export type SignBulkCreateInput = z.infer<typeof zSignBulkCreateInput>;

export type SignBulkCreateResult = {
    bulkSendId: string;
    status: (typeof SIGN_BULK_STATUSES)[number];
    recipientCount: number;
    version: number;
    createdAt: string;
  };
export const zSignBulkCreateResult: z.ZodType<SignBulkCreateResult, SignBulkCreateResult> = z.strictObject({
  bulkSendId: zId,
  status: zSignBulkStatus,
  recipientCount: z.number().int().min(1).max(SIGN_BULK_MAX_RECIPIENTS),
  version: z.number().int().min(1),
  createdAt: z.string(),
});

export type SignBulkCancelInput = {
    bulkSendId: string;
    idempotencyKey?: string | undefined;
  };
export const zSignBulkCancelInput: z.ZodType<SignBulkCancelInput, SignBulkCancelInput> = z.strictObject({
  bulkSendId: zId,
  idempotencyKey: zId.optional(),
});

export type SignBulkCancelResult = {
    bulkSendId: string;
    status: (typeof SIGN_BULK_STATUSES)[number];
    cancelledCount: number;
    version: number;
  };
export const zSignBulkCancelResult: z.ZodType<SignBulkCancelResult, SignBulkCancelResult> = z.strictObject({
  bulkSendId: zId,
  status: zSignBulkStatus,
  cancelledCount: z.number().int().min(0),
  version: z.number().int().min(1),
});

export type SignBulkCancelPendingInput = {
    bulkSendId: string;
    reason?: string | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignBulkCancelPendingInput: z.ZodType<SignBulkCancelPendingInput, SignBulkCancelPendingInput> = z.strictObject({
  bulkSendId: zId,
  reason: z.string().trim().max(300).optional(),
  idempotencyKey: zId.optional(),
});

export type SignBulkCancelPendingResult = {
    bulkSendId: string;
    status: (typeof SIGN_BULK_STATUSES)[number];
    cancelledCount: number;
    remainingMergingCount: number;
    version: number;
  };
export const zSignBulkCancelPendingResult: z.ZodType<SignBulkCancelPendingResult, SignBulkCancelPendingResult> = z.strictObject({
  bulkSendId: zId,
  status: zSignBulkStatus,
  cancelledCount: z.number().int().min(0),
  remainingMergingCount: z.number().int().min(0),
  version: z.number().int().min(1),
});

export type SignBulkRetryFailedInput = {
    bulkSendId: string;
    recipientIds?: string[] | undefined;
    idempotencyKey?: string | undefined;
  };
export const zSignBulkRetryFailedInput: z.ZodType<SignBulkRetryFailedInput, SignBulkRetryFailedInput> = z.strictObject({
  bulkSendId: zId,
  recipientIds: z.array(zId).min(1).max(SIGN_BULK_MAX_RECIPIENTS).optional(),
  idempotencyKey: zId.optional(),
});

export type SignBulkRetryFailedResult = {
    bulkSendId: string;
    status: (typeof SIGN_BULK_STATUSES)[number];
    retriedCount: number;
    version: number;
  };
export const zSignBulkRetryFailedResult: z.ZodType<SignBulkRetryFailedResult, SignBulkRetryFailedResult> = z.strictObject({
  bulkSendId: zId,
  status: zSignBulkStatus,
  retriedCount: z.number().int().min(0),
  version: z.number().int().min(1),
});

export const zSignBulkMintLinkInput = z.strictObject({
  bulkSendId: zId,
  recipientId: zId,
  expiresInHours: z.number().int().min(1).max(720).default(168),
});
export type SignBulkMintLinkInput = z.infer<typeof zSignBulkMintLinkInput>;

export type SignBulkMarkRecipientFailedInput = {
    bulkSendId: string;
    recipientId: string;
    errorCode: string;
    expectedEnvelopeId?: string | null | undefined;
  };
export const zSignBulkMarkRecipientFailedInput: z.ZodType<SignBulkMarkRecipientFailedInput, SignBulkMarkRecipientFailedInput> = z.strictObject({
  bulkSendId: zId,
  recipientId: zId,
  errorCode: z.string().regex(/^[A-Z0-9_]{1,64}$/),
  expectedEnvelopeId: zId.nullable().optional(),
});

export type SignBulkMintLinkResult = {
    bulkSendId: string;
    recipientId: string;
    envelopeId: string;
    signerId: string;
    tokenId: string;
    token: string;
    expiresAt: string;
  };
export const zSignBulkMintLinkResult: z.ZodType<SignBulkMintLinkResult, SignBulkMintLinkResult> = z.strictObject({
  bulkSendId: zId,
  recipientId: zId,
  envelopeId: zId,
  signerId: zId,
  tokenId: zId,
  token: z.string(),
  expiresAt: z.string(),
});

export type SignBulkSummary = {
    id: string;
    templateId: string;
    title: string;
    subject: string | null;
    message: string | null;
    targetRoleKey: string;
    deliveryMode: (typeof SIGN_DELIVERY_MODES)[number];
    requireEmailOtp: boolean;
    allowDelegation: boolean;
    expiresAt: string | null;
    sourceKind: (typeof SIGN_BULK_SOURCE_KINDS)[number];
    status: (typeof SIGN_BULK_STATUSES)[number];
    recipientCount: number;
    sentCount: number;
    failedCount: number;
    cancelledCount: number;
    aiChecked: boolean;
    createdBy: string;
    startedAt: string | null;
    finishedAt: string | null;
    cancelledAt: string | null;
    cancelledBy: string | null;
    version: number;
    createdAt: string;
    updatedAt: string;
  };
export const zSignBulkSummary: z.ZodType<SignBulkSummary, SignBulkSummary> = z.strictObject({
  id: zId,
  templateId: zId,
  title: z.string(),
  subject: z.string().nullable(),
  message: z.string().nullable(),
  targetRoleKey: z.string(),
  deliveryMode: z.enum(SIGN_DELIVERY_MODES),
  requireEmailOtp: z.boolean(),
  allowDelegation: z.boolean(),
  expiresAt: z.string().nullable(),
  sourceKind: zSignBulkSourceKind,
  status: zSignBulkStatus,
  recipientCount: z.number().int().min(1),
  sentCount: z.number().int().min(0),
  failedCount: z.number().int().min(0),
  cancelledCount: z.number().int().min(0),
  aiChecked: z.boolean(),
  createdBy: zId,
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  cancelledAt: z.string().nullable(),
  cancelledBy: zId.nullable(),
  version: z.number().int().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type SignBulkRecipientSummary = {
    id: string;
    rowIndex: number;
    recipientName: string;
    recipientEmail: string | null;
    recipientPhone: string | null;
    crmPartyId: string | null;
    envelopeId: string | null;
    status: (typeof SIGN_BULK_RECIPIENT_STATUSES)[number];
    opsStatus?: SignBulkOpsStatus | undefined;
    errorCode: string | null;
    attempts: number;
    processedAt: string | null;
    sentAt?: string | null | undefined;
    viewedAt?: string | null | undefined;
    signedAt?: string | null | undefined;
    envelopeStatus?: string | null | undefined;
    createdAt: string;
    updatedAt: string;
  };
export const zSignBulkRecipientSummary: z.ZodType<SignBulkRecipientSummary, SignBulkRecipientSummary> = z.strictObject({
  id: zId,
  rowIndex: z.number().int().min(1).max(SIGN_BULK_MAX_RECIPIENTS),
  recipientName: z.string(),
  recipientEmail: z.string().nullable(),
  recipientPhone: z.string().nullable(),
  crmPartyId: zId.nullable(),
  envelopeId: zId.nullable(),
  status: zSignBulkRecipientStatus,
  opsStatus: zSignBulkOpsStatus.optional(),
  errorCode: z.string().nullable(),
  attempts: z.number().int().min(0),
  processedAt: z.string().nullable(),
  sentAt: z.string().nullable().optional(),
  viewedAt: z.string().nullable().optional(),
  signedAt: z.string().nullable().optional(),
  envelopeStatus: z.string().nullable().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const zSignBulkListInput = z.strictObject({
  status: zSignBulkStatus.optional(),
  templateId: zId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type SignBulkListInput = z.infer<typeof zSignBulkListInput>;

export type SignBulkListResult = {
    items: SignBulkSummary[];
  };
export const zSignBulkListResult: z.ZodType<SignBulkListResult, SignBulkListResult> = z.strictObject({
  items: z.array(zSignBulkSummary),
});

export type SignBulkGetInput = {
    bulkSendId: string;
  };
export const zSignBulkGetInput: z.ZodType<SignBulkGetInput, SignBulkGetInput> = z.strictObject({
  bulkSendId: zId,
});

export type SignBulkGetResult = {
    batch: SignBulkSummary;
    templateTitle: string;
    canManage: boolean;
    statusBreakdown?: SignBulkStatusBreakdown | undefined;
    recipients: SignBulkRecipientSummary[];
  };
export const zSignBulkGetResult: z.ZodType<SignBulkGetResult, SignBulkGetResult> = z.strictObject({
  batch: zSignBulkSummary,
  templateTitle: z.string(),
  canManage: z.boolean(),
  statusBreakdown: zSignBulkStatusBreakdown.optional(),
  recipients: z.array(zSignBulkRecipientSummary),
});

export type SignBulkExportCsvInput = {
    bulkSendId: string;
    statusFilter?: SignBulkOpsStatus | 'all' | undefined;
    locale?: 'vi' | 'en' | undefined;
  };
export const zSignBulkExportCsvInput: z.ZodType<SignBulkExportCsvInput, SignBulkExportCsvInput> = z.strictObject({
  bulkSendId: zId,
  statusFilter: z.union([z.literal('all'), zSignBulkOpsStatus]).optional(),
  locale: z.enum(['vi', 'en']).optional(),
});

export type SignBulkExportCsvResult = {
    bulkSendId: string;
    filename: string;
    csv: string;
    rowCount: number;
  };
export const zSignBulkExportCsvResult: z.ZodType<SignBulkExportCsvResult, SignBulkExportCsvResult> = z.strictObject({
  bulkSendId: zId,
  filename: z.string().min(1).max(160),
  csv: z.string(),
  rowCount: z.number().int().min(0),
});

export type SignBulkAnomalyReasonGroup = {
    errorCode: string;
    count: number;
  };
export const zSignBulkAnomalyReasonGroup: z.ZodType<SignBulkAnomalyReasonGroup, SignBulkAnomalyReasonGroup> = z.strictObject({
  errorCode: z.string().min(1).max(64),
  count: z.number().int().min(1),
});

export type SignBulkAnomalyCounts = {
    total: number;
    failed: number;
    retryableFailed: number;
    invalidEmailOrErased: number;
    stalledOver48h: number;
    declined: number;
    pendingQueued: number;
  };
export const zSignBulkAnomalyCounts: z.ZodType<SignBulkAnomalyCounts, SignBulkAnomalyCounts> = z.strictObject({
  total: z.number().int().min(0),
  failed: z.number().int().min(0),
  retryableFailed: z.number().int().min(0),
  invalidEmailOrErased: z.number().int().min(0),
  stalledOver48h: z.number().int().min(0),
  declined: z.number().int().min(0),
  pendingQueued: z.number().int().min(0),
});

export type SignBulkAnomalySummaryInput = {
    bulkSendId: string;
    useAi?: boolean | undefined;
    language?: 'vi' | 'en' | undefined;
  };
export const zSignBulkAnomalySummaryInput: z.ZodType<SignBulkAnomalySummaryInput, SignBulkAnomalySummaryInput> = z.strictObject({
  bulkSendId: zId,
  useAi: z.boolean().optional(),
  language: z.enum(['vi', 'en']).optional(),
});

export type SignBulkAnomalySummaryResult = {
    ai: 'used' | 'off' | 'budget' | 'busy' | 'failed';
    source: 'ai' | 'deterministic';
    tainted: true;
    bulkSendId: string;
    counts: SignBulkAnomalyCounts;
    failureReasonGroups: SignBulkAnomalyReasonGroup[];
    stalledRecipientIds: string[];
    invalidRecipientIds: string[];
    summaryText: string;
    suggestedNextAction: string;
    language: 'vi' | 'en';
  };
export const zSignBulkAnomalySummaryResult: z.ZodType<SignBulkAnomalySummaryResult, SignBulkAnomalySummaryResult> = z.strictObject({
  ai: z.enum(['used', 'off', 'budget', 'busy', 'failed']),
  source: z.enum(['ai', 'deterministic']),
  tainted: z.literal(true),
  bulkSendId: zId,
  counts: zSignBulkAnomalyCounts,
  failureReasonGroups: z.array(zSignBulkAnomalyReasonGroup),
  stalledRecipientIds: z.array(zId),
  invalidRecipientIds: z.array(zId),
  summaryText: z.string().max(600),
  suggestedNextAction: z.string().max(400),
  language: z.enum(['vi', 'en']),
});

export type SignBulkCheckListRowInput = {
    rowIndex?: number | undefined;
    name?: string | undefined;
    email?: string | null | undefined;
    phone?: string | null | undefined;
    mergeValues?: Record<string, string> | undefined;
    rawCells?: Record<string, string> | undefined;
  };
export const zSignBulkCheckListRowInput: z.ZodType<SignBulkCheckListRowInput, SignBulkCheckListRowInput> = z.strictObject({
  rowIndex: z.number().int().min(1).max(SIGN_BULK_MAX_RECIPIENTS).optional(),
  name: z.string().max(200).optional(),
  email: z.string().max(320).nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  mergeValues: z.record(z.string().max(120), z.string().max(SIGN_DOCX_MAX_VAR_VALUE_CHARS)).optional(),
  rawCells: z.record(z.string().max(120), z.string().max(500)).optional(),
});

export const zSignBulkCheckListInput = z.strictObject({
  templateId: zId,
  deliveryMode: zSignDeliveryMode.default('email'),
  headers: z.array(z.string().trim().max(120)).max(SIGN_BULK_CHECK_HEADERS_MAX).default([]),
  rows: z.array(zSignBulkCheckListRowInput).min(1).max(SIGN_BULK_CHECK_ROWS_MAX),
  useAi: z.boolean().default(true),
  language: z.enum(['vi', 'en']).optional(),
});
export type SignBulkCheckListInput = z.infer<typeof zSignBulkCheckListInput>;

export type SignBulkHeaderMappingSuggestion = {
    header: string;
    targetField: string;
    confidence: 'high' | 'medium' | 'low';
    proposedByAi: boolean;
  };
export const zSignBulkHeaderMappingSuggestion: z.ZodType<SignBulkHeaderMappingSuggestion, SignBulkHeaderMappingSuggestion> = z.strictObject({
  header: z.string(),
  targetField: z.string(),
  confidence: z.enum(['high', 'medium', 'low']),
  proposedByAi: z.boolean(),
});

export const SIGN_BULK_ROW_ISSUE_CODES = [
  'missing_name',
  'invalid_email',
  'missing_email',
  'duplicate_email',
  'invalid_phone',
  'missing_merge_var',
  'unknown_merge_var',
  'merge_var_too_long',
  'tag_injection_stripped',
] as const;
export type SignBulkRowIssueCode = (typeof SIGN_BULK_ROW_ISSUE_CODES)[number];

export type SignBulkRowIssue = {
    rowIndex: number;
    code: (typeof SIGN_BULK_ROW_ISSUE_CODES)[number];
    field: string | null;
    detail: string;
  };
export const zSignBulkRowIssue: z.ZodType<SignBulkRowIssue, SignBulkRowIssue> = z.strictObject({
  rowIndex: z.number().int().min(1),
  code: z.enum(SIGN_BULK_ROW_ISSUE_CODES),
  field: z.string().nullable(),
  detail: z.string().max(300),
});

export type SignBulkCheckListResult = {
    ai: 'used' | 'off' | 'budget' | 'busy' | 'failed';
    tainted: true;
    templateId: string;
    mergeVariables: string[];
    totalRows: number;
    validRows: number;
    invalidRows: number;
    duplicateEmailCount: number;
    missingEmailCount: number;
    invalidEmailCount: number;
    missingNameCount: number;
    missingMergeVarCount: number;
    tagInjectionSanitizedCount: number;
    headerMappings: SignBulkHeaderMappingSuggestion[];
    issues: SignBulkRowIssue[];
    summaryText: string | null;
    warnings: string[];
  };
export const zSignBulkCheckListResult: z.ZodType<SignBulkCheckListResult, SignBulkCheckListResult> = z.strictObject({
  ai: z.enum(['used', 'off', 'budget', 'busy', 'failed']),
  tainted: z.literal(true),
  templateId: zId,
  mergeVariables: z.array(z.string()),
  totalRows: z.number().int().min(1),
  validRows: z.number().int().min(0),
  invalidRows: z.number().int().min(0),
  duplicateEmailCount: z.number().int().min(0),
  missingEmailCount: z.number().int().min(0),
  invalidEmailCount: z.number().int().min(0),
  missingNameCount: z.number().int().min(0),
  missingMergeVarCount: z.number().int().min(0),
  tagInjectionSanitizedCount: z.number().int().min(0),
  headerMappings: z.array(zSignBulkHeaderMappingSuggestion),
  issues: z.array(zSignBulkRowIssue),
  summaryText: z.string().nullable(),
  warnings: z.array(z.string()),
});
