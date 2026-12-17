// SPDX-License-Identifier: AGPL-3.0-only

import {
  zDocumentRequestCreateInput,
  zDocumentRequestCancelInput,
  zDocumentRequestRemindInput,
  zDocumentRequestListInput,
  zDocumentRequestByBankLinesInput,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

export const documentRequestCreate = defineCommand({
  name: 'finance.document_request.create',
  input: zDocumentRequestCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  async handler(ctx, payload) {
    if (payload.bankLineIds.length > 50) {
      throw new DomainError('bank_lines_limit_exceeded', 400, 'Maximum 50 bank lines allowed per request');
    }

    if (payload.channel === 'email' && !ctx.proposalId) {
      throw new DomainError('FORBIDDEN', 403, 'Gửi email yêu cầu chứng từ cần đề xuất được duyệt');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_finance.document_request_item as item')
      .innerJoin('ludy_finance.document_request as req', 'item.request_id', 'req.id')
      .select('item.bank_line_id')
      .where('req.org_id', '=', ctx.orgId)
      .where('item.bank_line_id', 'in', payload.bankLineIds)
      .where('item.status', 'in', ['pending', 'received'])
      .execute();

    if (existing.length > 0) {
      throw new DomainError('document_request_conflict', 409, 'Some bank lines already have an active document request');
    }

    const dueDate = (payload.dueDate || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()).slice(0, 10);
    const remindEveryDays = payload.remindEveryDays ?? 3;

    const reqRes = await ctx.trx
      .insertInto('ludy_finance.document_request')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: payload.legalEntityId,
        recipient_name: payload.recipientName,
        recipient_email: payload.recipientEmail,
        channel: payload.channel,
        due_date: dueDate,
        remind_every_days: remindEveryDays,
        note: payload.note,
        status: 'draft',
        created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
      
    const requestId = reqRes.id;

    const itemsToInsert = payload.bankLineIds.map(bankLineId => ({
      org_id: ctx.orgId,
      legal_entity_id: payload.legalEntityId,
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
  }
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
      .set({ status: 'cancelled' })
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
  }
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
        next_remind_at: null 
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
  }
});

export const documentRequestList = defineQuery({
  name: 'finance.document_request.list',
  input: zDocumentRequestListInput,
  access: ['owner', 'admin', 'member', 'viewer'],
  async handler(ctx, payload) {
    let query = ctx.trx
      .selectFrom('ludy_finance.document_request')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', payload.legalEntityId);
      
    if (payload.status) {
      query = query.where('status', '=', payload.status);
    }
    
    return await query.execute();
  }
});

export const documentRequestByBankLines = defineQuery({
  name: 'finance.document_request.by_bank_lines',
  input: zDocumentRequestByBankLinesInput,
  access: ['owner', 'admin', 'member', 'viewer'],
  async handler(ctx, payload) {
    if (!payload.bankLineIds.length) return [];
    
    return await ctx.trx
      .selectFrom('ludy_finance.document_request as req')
      .innerJoin('ludy_finance.document_request_item as item', 'req.id', 'item.request_id')
      .selectAll('req')
      .select([
        'req.id as request_id',
        'item.bank_line_id as bank_line_id',
        'item.status as item_status',
        'item.matched_document_id',
      ])
      .where('req.status', '!=', 'cancelled')
      .where('req.org_id', '=', ctx.orgId)
      .where('item.bank_line_id', 'in', payload.bankLineIds)
      .execute();
  }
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

  const items = await trx
    .updateTable('ludy_finance.document_request_item')
    .set({ status: 'matched', resolved_at: new Date(), matched_document_id: matchedDocumentId ?? null })
    .where('org_id', '=', orgId)
    .where('bank_line_id', 'in', bankLineIds)
    .where('status', 'in', ['pending', 'received'])
    .returning('request_id')
    .execute();

  if (!items.length) return;

  const requestIds = [...new Set(items.map(r => r.request_id))];

  for (const reqId of requestIds) {
    const activeItems = await trx
      .selectFrom('ludy_finance.document_request_item')
      .select('id')
      .where('org_id', '=', orgId)
      .where('request_id', '=', reqId)
      .where('status', 'not in', ['matched', 'waived'])
      .execute();

    if (activeItems.length === 0) {
      await trx
        .updateTable('ludy_finance.document_request')
        .set({ status: 'completed', next_remind_at: null })
        .where('org_id', '=', orgId)
        .where('id', '=', reqId)
        .execute();
    }
  }
}
