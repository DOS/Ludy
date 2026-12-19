// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const DOCUMENT_REQUEST_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const zDocumentRequestChannel = z.enum(['email', 'zalo_copy', 'link']);
export type DocumentRequestChannel = z.infer<typeof zDocumentRequestChannel>;

export const zDocumentRequestStatus = z.enum(['draft', 'sent', 'partially_received', 'completed', 'cancelled']);
export type DocumentRequestStatus = z.infer<typeof zDocumentRequestStatus>;

export const zDocumentRequestItemStatus = z.enum(['pending', 'received', 'matched', 'waived']);
export type DocumentRequestItemStatus = z.infer<typeof zDocumentRequestItemStatus>;

export const zDocumentRequestCreateInput = z.object({
  legalEntityId: zId,
  bankLineIds: z.array(zId).min(1).max(50),
  recipientName: z.string().trim().min(1).max(200),
  recipientEmail: z.string().trim().email().max(320).optional(),
  channel: zDocumentRequestChannel,
  dueDate: zLocalDate.optional(),
  remindEveryDays: z.number().int().min(1).max(30).optional(),
  note: z.string().trim().max(2000).optional(),
  generateLink: z.boolean().optional(),
  maxUploads: z.number().int().min(1).max(50).optional(),
});
export type DocumentRequestCreateInput = z.infer<typeof zDocumentRequestCreateInput>;

export const zDocumentRequestCreateResult = z.object({
  id: zId,
  uploadToken: z.string().regex(DOCUMENT_REQUEST_TOKEN_PATTERN).optional(),
  linkExpiresAt: z.string().nullable().optional(),
});
export type DocumentRequestCreateResult = z.infer<typeof zDocumentRequestCreateResult>;

export const zDocumentRequestCancelInput = z.object({
  requestId: zId,
});
export type DocumentRequestCancelInput = z.infer<typeof zDocumentRequestCancelInput>;

export const zDocumentRequestRemindInput = z.object({
  requestId: zId,
});
export type DocumentRequestRemindInput = z.infer<typeof zDocumentRequestRemindInput>;

export const zDocumentRequestRemindResult = z.object({
  success: z.boolean(),
  nextRemindAt: z.string().nullable().optional(),
});
export type DocumentRequestRemindResult = z.infer<typeof zDocumentRequestRemindResult>;

export const zDocumentRequestLinkRotateInput = z.object({
  requestId: zId,
});
export type DocumentRequestLinkRotateInput = z.infer<typeof zDocumentRequestLinkRotateInput>;

export const zDocumentRequestLinkRotateResult = z.object({
  requestId: zId,
  uploadToken: z.string().regex(DOCUMENT_REQUEST_TOKEN_PATTERN),
  linkExpiresAt: z.string(),
});
export type DocumentRequestLinkRotateResult = z.infer<typeof zDocumentRequestLinkRotateResult>;

export const zDocumentRequestLinkRevokeInput = z.object({
  requestId: zId,
});
export type DocumentRequestLinkRevokeInput = z.infer<typeof zDocumentRequestLinkRevokeInput>;

export const zDocumentRequestLinkRevokeResult = z.object({
  requestId: zId,
  revoked: z.boolean(),
  linkRevokedAt: z.string(),
});
export type DocumentRequestLinkRevokeResult = z.infer<typeof zDocumentRequestLinkRevokeResult>;

export const zDocumentRequestListInput = z.object({
  legalEntityId: zId,
  status: zDocumentRequestStatus.optional(),
});
export type DocumentRequestListInput = z.infer<typeof zDocumentRequestListInput>;

export const zDocumentRequestRow = z.object({
  org_id: zId,
  id: zId,
  legal_entity_id: zId,
  recipient_name: z.string(),
  recipient_email: z.string().nullable(),
  channel: zDocumentRequestChannel,
  status: zDocumentRequestStatus,
  due_date: zLocalDate,
  remind_every_days: z.number().int(),
  next_remind_at: z.string().nullable(),
  last_reminded_at: z.string().nullable(),
  note: z.string().nullable(),
  created_by: zId.nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  hasActiveLink: z.boolean(),
  linkExpiresAt: z.string().nullable(),
  linkRevokedAt: z.string().nullable(),
  uploadCount: z.number().int().nonnegative(),
  maxUploads: z.number().int().min(1).max(50),
  openItemCount: z.number().int().nonnegative(),
  receivedPendingReview: z.number().int().nonnegative(),
  generalFileCount: z.number().int().nonnegative(),
  overdue: z.boolean(),
  overdueCount: z.number().int().nonnegative(),
  reminderDraft: z.string().nullable(),
});
export type DocumentRequestRow = z.infer<typeof zDocumentRequestRow>;

export const zDocumentRequestByBankLinesInput = z.object({
  bankLineIds: z.array(zId).max(500),
});
export type DocumentRequestByBankLinesInput = z.infer<typeof zDocumentRequestByBankLinesInput>;

export const zDocumentRequestByBankLineRow = z.object({
  id: zId,
  request_id: zId,
  bank_line_id: zId,
  status: zDocumentRequestStatus,
  item_status: zDocumentRequestItemStatus,
  due_date: zLocalDate,
  channel: zDocumentRequestChannel,
  recipient_name: z.string(),
  recipient_email: z.string().nullable(),
  matched_document_id: zId.nullable(),
  hasActiveLink: z.boolean(),
  linkExpiresAt: z.string().nullable(),
  linkRevokedAt: z.string().nullable(),
  uploadCount: z.number().int().nonnegative(),
  maxUploads: z.number().int().min(1).max(50),
  receivedCount: z.number().int().nonnegative(),
});
export type DocumentRequestByBankLineRow = z.infer<typeof zDocumentRequestByBankLineRow>;

export const zDocumentRequestPublicItem = z.strictObject({
  id: zId,
  bankDate: zLocalDate,
  amount: z.string(),
  description: z.string(),
  status: zDocumentRequestItemStatus,
  receivedCount: z.number().int().nonnegative(),
});
export type DocumentRequestPublicItem = z.infer<typeof zDocumentRequestPublicItem>;

export const zDocumentRequestPublicView = z.strictObject({
  orgName: z.string(),
  dueDate: zLocalDate,
  note: z.string().nullable(),
  status: zDocumentRequestStatus,
  uploadCount: z.number().int().nonnegative(),
  maxUploads: z.number().int().min(1).max(50),
  items: z.array(zDocumentRequestPublicItem),
});
export type DocumentRequestPublicView = z.infer<typeof zDocumentRequestPublicView>;

export const zDocumentRequestPublicUploadResult = z.strictObject({
  uploaded: z.literal(true),
  itemId: zId.nullable(),
  uploadCount: z.number().int().nonnegative(),
  maxUploads: z.number().int().min(1).max(50),
});
export type DocumentRequestPublicUploadResult = z.infer<typeof zDocumentRequestPublicUploadResult>;

export const zDocumentRequestMatchCandidatesInput = z.object({
  requestId: zId,
  language: z.enum(['vi', 'en']).optional(),
});
export type DocumentRequestMatchCandidatesInput = z.infer<typeof zDocumentRequestMatchCandidatesInput>;

export const zDocumentRequestMatchCandidate = z.object({
  documentId: zId,
  partyId: zId,
  partyName: z.string(),
  partyTaxCode: z.string().nullable(),
  invoiceSeries: z.string(),
  invoiceNumber: z.string(),
  invoiceDate: zLocalDate,
  total: z.string(),
  currency: z.string(),
  sourceFileId: zId.nullable(),
  fileSource: z.enum(['item_upload', 'general_upload', 'extracted_books']),
  score: z.number().int().min(0).max(100),
  confidence: z.enum(['high', 'medium', 'low']),
  amountMatch: z.enum(['exact', 'near', 'none']),
  amountVariance: z.string(),
  daysDiff: z.number().int(),
  dateMatch: z.boolean(),
  taxCodeMatch: z.boolean(),
  invoiceNumberMatch: z.boolean(),
  reason: z.string(),
});
export type DocumentRequestMatchCandidate = z.infer<typeof zDocumentRequestMatchCandidate>;

export const zDocumentRequestPendingFile = z.object({
  fileId: zId,
  filename: z.string(),
  contentType: z.string(),
  source: z.enum(['item_upload', 'general_upload']),
  extractedDocumentId: zId.nullable(),
});
export type DocumentRequestPendingFile = z.infer<typeof zDocumentRequestPendingFile>;

export const zDocumentRequestItemMatchCandidates = z.object({
  itemId: zId,
  bankLineId: zId,
  bankDate: zLocalDate,
  bankAmount: z.string(),
  bankDescription: z.string(),
  itemStatus: zDocumentRequestItemStatus,
  receivedCount: z.number().int().nonnegative(),
  candidates: z.array(zDocumentRequestMatchCandidate),
  pendingFiles: z.array(zDocumentRequestPendingFile),
});
export type DocumentRequestItemMatchCandidates = z.infer<typeof zDocumentRequestItemMatchCandidates>;

export const zDocumentRequestAssistExplanation = z.object({
  ai: z.enum(['used', 'off', 'quiet', 'budget', 'busy', 'failed']),
  text: z.string().nullable(),
  fallbackText: z.string().nullable(),
});
export type DocumentRequestAssistExplanation = z.infer<typeof zDocumentRequestAssistExplanation>;

export const zDocumentRequestMatchCandidatesResult = z.object({
  requestId: zId,
  legalEntityId: zId,
  status: zDocumentRequestStatus,
  dueDate: zLocalDate,
  overdue: z.boolean(),
  reminderDraft: z.string(),
  items: z.array(zDocumentRequestItemMatchCandidates),
  generalFiles: z.array(zDocumentRequestPendingFile),
  lyAssist: zDocumentRequestAssistExplanation.optional(),
});
export type DocumentRequestMatchCandidatesResult = z.infer<typeof zDocumentRequestMatchCandidatesResult>;

export const zDocumentRequestApproveMatchInput = z
  .object({
    requestId: zId,
    itemId: zId,
    documentId: zId.optional(),
    voucherId: zId.optional(),
    counterAccount: z.string().trim().min(1).max(20).optional(),
  })
  .refine((v) => v.documentId !== undefined || v.voucherId !== undefined, {
    message: 'Either documentId or voucherId is required',
  });
export type DocumentRequestApproveMatchInput = z.infer<typeof zDocumentRequestApproveMatchInput>;

export const zDocumentRequestApproveMatchResult = z.object({
  requestId: zId,
  itemId: zId,
  bankLineId: zId,
  outcome: z.enum(['matched', 'proposal_created']),
  matchedDocumentId: zId.nullable(),
  voucherId: zId.nullable(),
  linkId: zId.nullable(),
  proposalId: zId.nullable(),
  requestCompleted: z.boolean(),
});
export type DocumentRequestApproveMatchResult = z.infer<typeof zDocumentRequestApproveMatchResult>;
