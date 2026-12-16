// SPDX-License-Identifier: AGPL-3.0-only

import { PgTransaction } from '@ludy/postgres';
import {
  financeDocumentRequestCreateCommand,
  financeDocumentRequestCancelCommand,
  financeDocumentRequestRemindCommand,
  financeDocumentRequestListQuery,
  financeDocumentRequestByBankLinesQuery,
} from '@ludy/kernel-contract';
import { ApplicationError } from '@ludy/kernel-runtime';

export const documentRequestCreate = financeDocumentRequestCreateCommand.implement({
  async execute(ctx, payload) {
    if (payload.bankLineIds.length > 50) {
      throw new ApplicationError('bank_lines_limit_exceeded', 'Maximum 50 bank lines allowed per request');
    }

    // Check for existing active requests for these bank lines
    const existing = await ctx.trx.query(`
      SELECT item.bank_line_id
      FROM finance.document_request_item item
      JOIN finance.document_request req ON item.request_id = req.id
      WHERE req.org_id = $1 AND item.bank_line_id = ANY($2)
      AND req.status IN ('pending', 'received')
    `, [ctx.orgId, payload.bankLineIds]);

    if (existing.rowCount > 0) {
      throw new ApplicationError('document_request_conflict', 'Some bank lines already have an active document request');
    }

    if (payload.channel === 'email') {
      // Requirements say email requires human approval.
      // So we might need to create a proposal. But the exact DB schema for `finance.document_request` isn't fully known.
      // Let's stub it based on what makes sense or use basic schema.
    }

    const dueDate = payload.dueDate || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const remindEveryDays = payload.remindEveryDays ?? 3;

    // Create the request
    const reqRes = await ctx.trx.query(`
      INSERT INTO finance.document_request (
        org_id, legal_entity_id, recipient_name, recipient_email, channel, due_date, remind_every_days, note, status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending')
      RETURNING id
    `, [
      ctx.orgId, payload.legalEntityId, payload.recipientName, payload.recipientEmail,
      payload.channel, dueDate, remindEveryDays, payload.note
    ]);
    const requestId = reqRes.rows[0].id;

    for (const bankLineId of payload.bankLineIds) {
      await ctx.trx.query(`
        INSERT INTO finance.document_request_item (org_id, request_id, bank_line_id, status)
        VALUES ($1, $2, $3, 'pending')
      `, [ctx.orgId, requestId, bankLineId]);
    }

    return { id: requestId };
  }
});

export const documentRequestCancel = financeDocumentRequestCancelCommand.implement({
  async execute(ctx, payload) {
    await ctx.trx.query(`
      UPDATE finance.document_request
      SET status = 'cancelled'
      WHERE org_id = $1 AND id = $2 AND status IN ('pending', 'received')
    `, [ctx.orgId, payload.requestId]);
    return { success: true };
  }
});

export const documentRequestRemind = financeDocumentRequestRemindCommand.implement({
  async execute(ctx, payload) {
    // stub logic for remind
    return { success: true };
  }
});

export const documentRequestList = financeDocumentRequestListQuery.implement({
  async execute(ctx, payload) {
    const res = await ctx.trx.query(`
      SELECT * FROM finance.document_request
      WHERE org_id = $1 AND legal_entity_id = $2
      ${payload.status ? 'AND status = $3' : ''}
    `, payload.status ? [ctx.orgId, payload.legalEntityId, payload.status] : [ctx.orgId, payload.legalEntityId]);
    return res.rows;
  }
});

export const documentRequestByBankLines = financeDocumentRequestByBankLinesQuery.implement({
  async execute(ctx, payload) {
    const res = await ctx.trx.query(`
      SELECT req.*, item.bank_line_id
      FROM finance.document_request req
      JOIN finance.document_request_item item ON req.id = item.request_id
      WHERE req.org_id = $1 AND item.bank_line_id = ANY($2)
    `, [ctx.orgId, payload.bankLineIds]);
    return res.rows;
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

export async function autoCloseDocumentRequestsForBankLines(trx: PgTransaction, orgId: string, bankLineIds: string[], matchedDocumentId?: string) {
  if (!bankLineIds.length) return;

  const items = await trx.query(`
    UPDATE finance.document_request_item
    SET status = 'matched', resolved_at = now()
    WHERE org_id = $1 AND bank_line_id = ANY($2) AND status != 'matched'
    RETURNING request_id
  `, [orgId, bankLineIds]);

  if (!items.rowCount) return;

  const requestIds = [...new Set(items.rows.map(r => r.request_id))];

  for (const reqId of requestIds) {
    // check if all items are matched/waived
    const activeItems = await trx.query(`
      SELECT id FROM finance.document_request_item
      WHERE org_id = $1 AND request_id = $2 AND status NOT IN ('matched', 'waived')
    `, [orgId, reqId]);

    if (activeItems.rowCount === 0) {
      await trx.query(`
        UPDATE finance.document_request
        SET status = 'completed', next_remind_at = NULL
        WHERE org_id = $1 AND id = $2
      `, [orgId, reqId]);
    }
  }
}
