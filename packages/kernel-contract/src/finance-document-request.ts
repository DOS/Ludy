// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod';
import { zId } from './schemas.ts';


export const zDocumentRequestCreateInput = z.object({
  legalEntityId: zId,
  bankLineIds: z.array(zId).min(1).max(50),
  recipientName: z.string(),
  recipientEmail: z.string().optional(),
  channel: z.enum(['email', 'zalo_copy', 'link']),
  dueDate: z.string().optional(),
  remindEveryDays: z.number().optional(),
  note: z.string().optional(),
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
  status: z.enum(['draft', 'sent', 'partially_received', 'completed', 'cancelled']).optional(),
});
export type DocumentRequestListInput = z.infer<typeof zDocumentRequestListInput>;

export const zDocumentRequestByBankLinesInput = z.object({
  bankLineIds: z.array(zId),
});
export type DocumentRequestByBankLinesInput = z.infer<typeof zDocumentRequestByBankLinesInput>;

export const zDocumentRequestByBankLineRow = z.object({
  id: zId,
  request_id: zId,
  bank_line_id: zId,
  status: z.string(),
  item_status: z.string(),
  due_date: z.string(),
  channel: z.string(),
  recipient_name: z.string(),
  recipient_email: z.string().nullable(),
  matched_document_id: zId.nullable(),
});
export type DocumentRequestByBankLineRow = z.infer<typeof zDocumentRequestByBankLineRow>;










