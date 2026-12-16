// SPDX-License-Identifier: AGPL-3.0-only

import { z } from 'zod';
import { declareCommand, declareQuery } from './contract.ts';
import { zId } from './schema/common.ts';

export const financeDocumentRequestCreateCommand = declareCommand({
  id: 'finance.document_request.create',
  payload: z.object({
    legalEntityId: zId,
    bankLineIds: z.array(zId).min(1).max(50),
    recipientName: z.string(),
    recipientEmail: z.string().optional(),
    channel: z.enum(['email', 'zalo_copy', 'link']),
    dueDate: z.string().optional(),
    remindEveryDays: z.number().optional(),
    note: z.string().optional(),
  }),
});

export const financeDocumentRequestCancelCommand = declareCommand({
  id: 'finance.document_request.cancel',
  payload: z.object({
    requestId: zId,
  }),
});

export const financeDocumentRequestRemindCommand = declareCommand({
  id: 'finance.document_request.remind',
  payload: z.object({
    requestId: zId,
  }),
});

export const financeDocumentRequestListQuery = declareQuery({
  id: 'finance.document_request.list',
  query: z.object({
    legalEntityId: zId,
    status: z.string().optional(),
  }),
  response: z.any(),
});

export const financeDocumentRequestByBankLinesQuery = declareQuery({
  id: 'finance.document_request.by_bank_lines',
  query: z.object({
    bankLineIds: z.array(zId),
  }),
  response: z.any(),
});
