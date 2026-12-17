// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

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
});
export type DocumentRequestCreateInput = z.infer<typeof zDocumentRequestCreateInput>;

export const zDocumentRequestCancelInput = z.object({
  requestId: zId,
});
export type DocumentRequestCancelInput = z.infer<typeof zDocumentRequestCancelInput>;

export const zDocumentRequestRemindInput = z.object({
  requestId: zId,
});
export type DocumentRequestRemindInput = z.infer<typeof zDocumentRequestRemindInput>;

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
});
export type DocumentRequestByBankLineRow = z.infer<typeof zDocumentRequestByBankLineRow>;










