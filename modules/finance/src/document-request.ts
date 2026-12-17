// SPDX-License-Identifier: AGPL-3.0-only

import {
  vietnamToday,
  zDocumentRequestCreateInput,
  zDocumentRequestCancelInput,
  zDocumentRequestRemindInput,
  zDocumentRequestListInput,
  zDocumentRequestByBankLinesInput,
  type DocumentRequestByBankLineRow,
  type DocumentRequestChannel,
  type DocumentRequestItemStatus,
  type DocumentRequestRow,
  type DocumentRequestStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { addDays } from './domain/payment-reminder.ts';
import { legalEntityError, resolveLegalEntity } from './legal-entity.ts';

const pgCode = (error: unknown) => (error as { code?: string } | null)?.code;
const pgMessage = (error: unknown) => (error as { message?: string } | null)?.message ?? '';

function bankLineInvalidError(): DomainError {
  return new DomainError(
    'DOCUMENT_REQUEST_BANK_LINE_INVALID',
    422,
    'Một hoặc nhiều dòng sao kê không tồn tại hoặc không thuộc pháp nhân đang chọn',
  );
}

function conflictError(): DomainError {
  return new DomainError(
    'document_request_conflict',
    409,
    'Some bank lines already have an active document request',
  );
}

function toIsoStringOrNull(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

export const documentRequestCreate = defineCommand({
  name: 'finance.document_request.create',
  input: zDocumentRequestCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  async handler(ctx, payload) {
    const uniqueBankLineIds = [...new Set(payload.bankLineIds)];
    if (uniqueBankLineIds.length > 50) {
      throw new DomainError('bank_lines_limit_exceeded', 400, 'Maximum 50 bank lines allowed per request');
    }

    const legalEntityId = await resolveLegalEntity(ctx, payload.legalEntityId);

    if (payload.channel === 'email' && !ctx.proposalId) {
      throw new DomainError('FORBIDDEN', 403, 'Gửi email yêu cầu chứng từ cần đề xuất được duyệt');
    }

    const ownedLines = await ctx.trx
      .selectFrom('ludy_finance.bank_line')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where('id', 'in', uniqueBankLineIds)
      .execute();

    if (ownedLines.length !== uniqueBankLineIds.length) {
      throw bankLineInvalidError();
    }

    const existing = await ctx.trx
      .selectFrom('ludy_finance.document_request_item as item')
      .innerJoin('ludy_finance.document_request as req', (join) =>
        join.onRef('item.org_id', '=', 'req.org_id').onRef('item.request_id', '=', 'req.id'),
      )
      .select('item.bank_line_id')
      .where('req.org_id', '=', ctx.orgId)
      .where('req.legal_entity_id', '=', legalEntityId)
      .where('item.bank_line_id', 'in', uniqueBankLineIds)
      .where('item.status', 'in', ['pending', 'received'])
      .execute();

    if (existing.length > 0) {
      throw conflictError();
    }

    const dueDate = payload.dueDate ?? addDays(vietnamToday(), 7);
    const remindEveryDays = payload.remindEveryDays ?? 3;

    try {
      const reqRes = await ctx.trx
        .insertInto('ludy_finance.document_request')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          recipient_name: payload.recipientName,
          recipient_email: payload.recipientEmail ?? null,
          channel: payload.channel,
          due_date: dueDate,
          remind_every_days: remindEveryDays,
          note: payload.note ?? null,
          status: 'draft',
          created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      const requestId = reqRes.id;

      const itemsToInsert = uniqueBankLineIds.map((bankLineId) => ({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        request_id: requestId,
        bank_line_id: bankLineId,
        status: 'pending' as const,
      }));

      if (itemsToInsert.length > 0) {
        await ctx.trx
          .insertInto('ludy_finance.document_request_item')
          .values(itemsToInsert)
          .execute();
      }

      return { id: requestId };
    } catch (error) {
      const leErr = legalEntityError(error);
      if (leErr) throw leErr;
      const code = pgCode(error);
      if (code === '23505') throw conflictError();
      if (code === '23503') throw bankLineInvalidError();
      if (code === '23514' && /DOCUMENT_REQUEST_(?:BANK_LINE_)?ENTITY_MISMATCH/.test(pgMessage(error))) {
        throw bankLineInvalidError();
      }
      throw error;
    }
  },
});

export const documentRequestCancel = defineCommand({
  name: 'finance.document_request.cancel',
  input: zDocumentRequestCancelInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  async handler(ctx, payload) {
    const req = await ctx.trx
      .updateTable('ludy_finance.document_request')
      .set({ status: 'cancelled', updated_at: new Date() })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', payload.requestId)
      .where('status', 'in', ['draft', 'sent', 'partially_received'])
      .returning('id')
      .executeTakeFirst();
    if (!req) throw new DomainError('not_found', 404, 'Yêu cầu không tồn tại hoặc không thể hủy');

    await ctx.trx
      .updateTable('ludy_finance.document_request_item')
      .set({ status: 'waived', resolved_at: new Date() })
      .where('org_id', '=', ctx.orgId)
      .where('request_id', '=', req.id)
      .where('status', 'in', ['pending', 'received'])
      .execute();

    return { success: true };
  },
});

export const documentRequestRemind = defineCommand({
  name: 'finance.document_request.remind',
  input: zDocumentRequestRemindInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  async handler(ctx, payload) {
    const req = await ctx.trx
      .updateTable('ludy_finance.document_request')
      .set({
        last_reminded_at: new Date(),
        next_remind_at: null,
        updated_at: new Date(),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', payload.requestId)
      .where('status', 'in', ['draft', 'sent', 'partially_received'])
      .returning(['id', 'channel'])
      .executeTakeFirst();

    if (!req) throw new DomainError('not_found', 404, 'Yêu cầu không khả dụng');

    if (req.channel === 'email' && !ctx.proposalId) {
      throw new DomainError('FORBIDDEN', 403, 'Gửi email nhắc nhở cần đề xuất được duyệt');
    }

    return { success: true };
  },
});

export const documentRequestList = defineQuery({
  name: 'finance.document_request.list',
  input: zDocumentRequestListInput,
  access: ['owner', 'admin', 'member', 'viewer'],
  async handler(ctx, payload): Promise<DocumentRequestRow[]> {
    const legalEntityId = await resolveLegalEntity(ctx, payload.legalEntityId);

    let query = ctx.trx
      .selectFrom('ludy_finance.document_request')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .orderBy('created_at', 'desc')
      .limit(200);

    if (payload.status) {
      query = query.where('status', '=', payload.status);
    }

    const rows = await query.execute();
    return rows.map((row) => ({
      org_id: row.org_id,
      id: row.id,
      legal_entity_id: row.legal_entity_id,
      recipient_name: row.recipient_name,
      recipient_email: row.recipient_email,
      channel: row.channel as DocumentRequestChannel,
      status: row.status as DocumentRequestStatus,
      due_date: row.due_date,
      remind_every_days: row.remind_every_days,
      next_remind_at: toIsoStringOrNull(row.next_remind_at),
      last_reminded_at: toIsoStringOrNull(row.last_reminded_at),
      note: row.note,
      created_by: row.created_by,
      created_at: toIsoString(row.created_at),
      updated_at: toIsoString(row.updated_at),
    }));
  },
});

export const documentRequestByBankLines = defineQuery({
  name: 'finance.document_request.by_bank_lines',
  input: zDocumentRequestByBankLinesInput,
  access: ['owner', 'admin', 'member', 'viewer'],
  async handler(ctx, payload): Promise<DocumentRequestByBankLineRow[]> {
    if (!payload.bankLineIds.length) return [];

    const rows = await ctx.trx
      .selectFrom('ludy_finance.document_request as req')
      .innerJoin('ludy_finance.document_request_item as item', (join) =>
        join.onRef('req.org_id', '=', 'item.org_id').onRef('req.id', '=', 'item.request_id'),
      )
      .select([
        'req.id',
        'req.id as request_id',
        'item.bank_line_id',
        'req.status',
        'item.status as item_status',
        'req.due_date',
        'req.channel',
        'req.recipient_name',
        'req.recipient_email',
        'item.matched_document_id',
      ])
      .where('req.status', '!=', 'cancelled')
      .where('item.status', '!=', 'waived')
      .where('req.org_id', '=', ctx.orgId)
      .where('item.bank_line_id', 'in', payload.bankLineIds)
      .orderBy('item.created_at', 'desc')
      .execute();

    return rows.map((row) => ({
      id: row.id,
      request_id: row.request_id,
      bank_line_id: row.bank_line_id,
      status: row.status as DocumentRequestStatus,
      item_status: row.item_status as DocumentRequestItemStatus,
      due_date: row.due_date,
      channel: row.channel as DocumentRequestChannel,
      recipient_name: row.recipient_name,
      recipient_email: row.recipient_email,
      matched_document_id: row.matched_document_id,
    }));
  },
});

export const documentRequestCommands = [
  documentRequestCreate,
  documentRequestCancel,
  documentRequestRemind,
];

export const documentRequestQueries = [
  documentRequestList,
  documentRequestByBankLines,
];

export async function autoCloseDocumentRequestsForBankLines(trx: QueryContext['trx'], orgId: string, bankLineIds: string[], matchedDocumentId?: string) {
  if (!bankLineIds.length) return;

  // Identify and lock parent document_request rows in deterministic order BEFORE updating child items,
  // matching documentRequestCancel's parent-before-child lock order to prevent deadlocks.
  const candidateRows = await trx
    .selectFrom('ludy_finance.document_request_item')
    .select('request_id')
    .where('org_id', '=', orgId)
    .where('bank_line_id', 'in', bankLineIds)
    .where('status', 'in', ['pending', 'received'])
    .execute();

  if (!candidateRows.length) return;

  const candidateRequestIds = [...new Set(candidateRows.map((r) => r.request_id))].sort();
  for (const reqId of candidateRequestIds) {
    await trx
      .selectFrom('ludy_finance.document_request')
      .select('id')
      .where('org_id', '=', orgId)
      .where('id', '=', reqId)
      .forUpdate()
      .executeTakeFirst();
  }

  const items = await trx
    .updateTable('ludy_finance.document_request_item')
    .set({ status: 'matched', resolved_at: new Date(), matched_document_id: matchedDocumentId ?? null })
    .where('org_id', '=', orgId)
    .where('bank_line_id', 'in', bankLineIds)
    .where('status', 'in', ['pending', 'received'])
    .returning('request_id')
    .execute();

  if (!items.length) return;

  const requestIds = [...new Set(items.map((r) => r.request_id))].sort();

  for (const reqId of requestIds) {
    const activeItems = await trx
      .selectFrom('ludy_finance.document_request_item')
      .select('id')
      .where('org_id', '=', orgId)
      .where('request_id', '=', reqId)
      .where('status', 'not in', ['matched', 'waived'])
      .limit(1)
      .execute();

    if (activeItems.length === 0) {
      await trx
        .updateTable('ludy_finance.document_request')
        .set({ status: 'completed', next_remind_at: null, updated_at: new Date() })
        .where('org_id', '=', orgId)
        .where('id', '=', reqId)
        .where('status', 'in', ['draft', 'sent', 'partially_received'])
        .execute();
    }
  }
}
