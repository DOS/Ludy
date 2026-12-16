// SPDX-License-Identifier: AGPL-3.0-only

import { Type } from '@sinclair/typebox';
import { declareCommand, declareQuery } from './contract.ts';

export const financeDocumentRequestCreateCommand = declareCommand({
  id: 'finance.document_request.create',
  payload: Type.Object({
    legalEntityId: Type.String(),
    bankLineIds: Type.Array(Type.String(), { minItems: 1, maxItems: 50 }),
    recipientName: Type.String(),
    recipientEmail: Type.Optional(Type.String()),
    channel: Type.Union([
      Type.Literal('email'),
      Type.Literal('zalo_copy'),
      Type.Literal('link'),
    ]),
    dueDate: Type.Optional(Type.String()),
    remindEveryDays: Type.Optional(Type.Number()),
    note: Type.Optional(Type.String()),
  }),
});

export const financeDocumentRequestCancelCommand = declareCommand({
  id: 'finance.document_request.cancel',
  payload: Type.Object({
    requestId: Type.String(),
  }),
});

export const financeDocumentRequestRemindCommand = declareCommand({
  id: 'finance.document_request.remind',
  payload: Type.Object({
    requestId: Type.String(),
  }),
});

export const financeDocumentRequestListQuery = declareQuery({
  id: 'finance.document_request.list',
  query: Type.Object({
    legalEntityId: Type.String(),
    status: Type.Optional(Type.String()),
  }),
  response: Type.Any(), // To be properly typed based on actual response
});

export const financeDocumentRequestByBankLinesQuery = declareQuery({
  id: 'finance.document_request.by_bank_lines',
  query: Type.Object({
    bankLineIds: Type.Array(Type.String()),
  }),
  response: Type.Any(), // To be properly typed based on actual response
});
