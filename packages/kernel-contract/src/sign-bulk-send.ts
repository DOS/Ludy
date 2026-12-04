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

export const zSignBulkRecipientInput = z.strictObject({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().max(320).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  crmPartyId: zId.nullable().optional(),
  mergeValues: zSignDocxMergeValues.optional(),
});
export type SignBulkRecipientInput = z.infer<typeof zSignBulkRecipientInput>;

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

export const zSignBulkCreateResult = z.strictObject({
  bulkSendId: zId,
  status: zSignBulkStatus,
  recipientCount: z.number().int().min(1).max(SIGN_BULK_MAX_RECIPIENTS),
  version: z.number().int().min(1),
  createdAt: z.string(),
});
export type SignBulkCreateResult = z.infer<typeof zSignBulkCreateResult>;

export const zSignBulkCancelInput = z.strictObject({
  bulkSendId: zId,
  idempotencyKey: zId.optional(),
});
export type SignBulkCancelInput = z.infer<typeof zSignBulkCancelInput>;

export const zSignBulkCancelResult = z.strictObject({
  bulkSendId: zId,
  status: zSignBulkStatus,
  cancelledCount: z.number().int().min(0),
  version: z.number().int().min(1),
});
export type SignBulkCancelResult = z.infer<typeof zSignBulkCancelResult>;

export const zSignBulkRetryFailedInput = z.strictObject({
  bulkSendId: zId,
  recipientIds: z.array(zId).min(1).max(SIGN_BULK_MAX_RECIPIENTS).optional(),
  idempotencyKey: zId.optional(),
});
export type SignBulkRetryFailedInput = z.infer<typeof zSignBulkRetryFailedInput>;

export const zSignBulkRetryFailedResult = z.strictObject({
  bulkSendId: zId,
  status: zSignBulkStatus,
  retriedCount: z.number().int().min(0),
  version: z.number().int().min(1),
});
export type SignBulkRetryFailedResult = z.infer<typeof zSignBulkRetryFailedResult>;

export const zSignBulkMintLinkInput = z.strictObject({
  bulkSendId: zId,
  recipientId: zId,
  expiresInHours: z.number().int().min(1).max(720).default(168),
});
export type SignBulkMintLinkInput = z.infer<typeof zSignBulkMintLinkInput>;

export const zSignBulkMarkRecipientFailedInput = z.strictObject({
  bulkSendId: zId,
  recipientId: zId,
  errorCode: z.string().regex(/^[A-Z0-9_]{1,64}$/),
  expectedEnvelopeId: zId.nullable().optional(),
});
export type SignBulkMarkRecipientFailedInput = z.infer<typeof zSignBulkMarkRecipientFailedInput>;

export const zSignBulkMintLinkResult = z.strictObject({
  bulkSendId: zId,
  recipientId: zId,
  envelopeId: zId,
  signerId: zId,
  tokenId: zId,
  token: z.string(),
  expiresAt: z.string(),
});
export type SignBulkMintLinkResult = z.infer<typeof zSignBulkMintLinkResult>;

export const zSignBulkSummary = z.strictObject({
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
export type SignBulkSummary = z.infer<typeof zSignBulkSummary>;

export const zSignBulkRecipientSummary = z.strictObject({
  id: zId,
  rowIndex: z.number().int().min(1).max(SIGN_BULK_MAX_RECIPIENTS),
  recipientName: z.string(),
  recipientEmail: z.string().nullable(),
  recipientPhone: z.string().nullable(),
  crmPartyId: zId.nullable(),
  envelopeId: zId.nullable(),
  status: zSignBulkRecipientStatus,
  errorCode: z.string().nullable(),
  attempts: z.number().int().min(0),
  processedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SignBulkRecipientSummary = z.infer<typeof zSignBulkRecipientSummary>;

export const zSignBulkListInput = z.strictObject({
  status: zSignBulkStatus.optional(),
  templateId: zId.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export type SignBulkListInput = z.infer<typeof zSignBulkListInput>;

export const zSignBulkListResult = z.strictObject({
  items: z.array(zSignBulkSummary),
});
export type SignBulkListResult = z.infer<typeof zSignBulkListResult>;

export const zSignBulkGetInput = z.strictObject({
  bulkSendId: zId,
});
export type SignBulkGetInput = z.infer<typeof zSignBulkGetInput>;

export const zSignBulkGetResult = z.strictObject({
  batch: zSignBulkSummary,
  templateTitle: z.string(),
  canManage: z.boolean(),
  recipients: z.array(zSignBulkRecipientSummary),
});
export type SignBulkGetResult = z.infer<typeof zSignBulkGetResult>;

export const zSignBulkCheckListRowInput = z.strictObject({
  rowIndex: z.number().int().min(1).max(SIGN_BULK_MAX_RECIPIENTS).optional(),
  name: z.string().max(200).optional(),
  email: z.string().max(320).nullable().optional(),
  phone: z.string().max(40).nullable().optional(),
  mergeValues: z.record(z.string().max(120), z.string().max(SIGN_DOCX_MAX_VAR_VALUE_CHARS)).optional(),
  rawCells: z.record(z.string().max(120), z.string().max(500)).optional(),
});
export type SignBulkCheckListRowInput = z.infer<typeof zSignBulkCheckListRowInput>;

export const zSignBulkCheckListInput = z.strictObject({
  templateId: zId,
  deliveryMode: zSignDeliveryMode.default('email'),
  headers: z.array(z.string().trim().max(120)).max(SIGN_BULK_CHECK_HEADERS_MAX).default([]),
  rows: z.array(zSignBulkCheckListRowInput).min(1).max(SIGN_BULK_CHECK_ROWS_MAX),
  useAi: z.boolean().default(true),
  language: z.enum(['vi', 'en']).optional(),
});
export type SignBulkCheckListInput = z.infer<typeof zSignBulkCheckListInput>;

export const zSignBulkHeaderMappingSuggestion = z.strictObject({
  header: z.string(),
  targetField: z.string(),
  confidence: z.enum(['high', 'medium', 'low']),
  proposedByAi: z.boolean(),
});
export type SignBulkHeaderMappingSuggestion = z.infer<typeof zSignBulkHeaderMappingSuggestion>;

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

export const zSignBulkRowIssue = z.strictObject({
  rowIndex: z.number().int().min(1),
  code: z.enum(SIGN_BULK_ROW_ISSUE_CODES),
  field: z.string().nullable(),
  detail: z.string().max(300),
});
export type SignBulkRowIssue = z.infer<typeof zSignBulkRowIssue>;

export const zSignBulkCheckListResult = z.strictObject({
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
export type SignBulkCheckListResult = z.infer<typeof zSignBulkCheckListResult>;
