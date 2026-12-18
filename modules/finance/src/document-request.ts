// SPDX-License-Identifier: AGPL-3.0-only

import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { ingestFileRow } from '@ludy/kernel';
import {
  vietnamToday,
  zDocumentRequestCreateInput,
  zDocumentRequestCancelInput,
  zDocumentRequestRemindInput,
  zDocumentRequestLinkRotateInput,
  zDocumentRequestLinkRevokeInput,
  zDocumentRequestRecordPublicUploadInput,
  zDocumentRequestListInput,
  zDocumentRequestByBankLinesInput,
  type DocumentRequestByBankLineRow,
  type DocumentRequestChannel,
  type DocumentRequestCreateResult,
  type DocumentRequestItemStatus,
  type DocumentRequestLinkRevokeResult,
  type DocumentRequestLinkRotateResult,
  type DocumentRequestPublicUploadResult,
  type DocumentRequestRow,
  type DocumentRequestStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, sha256Hex, type QueryContext } from '@ludy/kernel-runtime';
import { addDays } from './domain/payment-reminder.ts';
import { legalEntityError, resolveLegalEntity } from './legal-entity.ts';

const DAY_MS = 86_400_000;
const LINK_EXPIRY_DUE_GRACE_DAYS = 7;
const LINK_EXPIRY_MIN_DAYS = 14;
const LINK_EXPIRY_MAX_DAYS = 90;
const DEFAULT_MAX_UPLOADS = 20;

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

function linkInvalidError(): DomainError {
  return new DomainError(
    'DOCUMENT_REQUEST_LINK_INVALID',
    404,
    'Liên kết gửi chứng từ không hợp lệ, đã bị thu hồi hoặc đã hết hạn',
  );
}

function uploadLimitError(): DomainError {
  return new DomainError(
    'DOCUMENT_REQUEST_UPLOAD_LIMIT',
    422,
    'Liên kết gửi chứng từ đã đạt giới hạn số tệp tải lên',
  );
}

function itemInvalidError(): DomainError {
  return new DomainError(
    'DOCUMENT_REQUEST_ITEM_INVALID',
    422,
    'Dòng sao kê không hợp lệ hoặc đã hoàn tất đối soát',
  );
}

function toIsoStringOrNull(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function mintUploadToken(): string {
  return randomBytes(32).toString('base64url');
}

function computeLinkExpiresAt(dueDate: string, now = new Date()): Date {
  const parts = dueDate.split('-').map((p) => Number.parseInt(p, 10));
  const y = parts[0] ?? now.getUTCFullYear();
  const m = parts[1] ?? now.getUTCMonth() + 1;
  const d = parts[2] ?? now.getUTCDate();
  const dueEndOfDayMs = Date.UTC(y, m - 1, d, 23, 59, 59, 999);
  const duePlusGraceMs = dueEndOfDayMs + LINK_EXPIRY_DUE_GRACE_DAYS * DAY_MS;
  const minMs = now.getTime() + LINK_EXPIRY_MIN_DAYS * DAY_MS;
  const maxMs = now.getTime() + LINK_EXPIRY_MAX_DAYS * DAY_MS;
  return new Date(Math.min(Math.max(duePlusGraceMs, minMs), maxMs));
}

function computeHasActiveLink(
  row: {
    link_token_hash: string | null;
    link_revoked_at: Date | string | null;
    link_expires_at: Date | string | null;
    status: string;
  },
  nowMs = Date.now(),
): boolean {
  if (!row.link_token_hash || row.link_revoked_at !== null || !row.link_expires_at) return false;
  if (row.status !== 'draft' && row.status !== 'sent' && row.status !== 'partially_received') return false;
  const expMs = row.link_expires_at instanceof Date ? row.link_expires_at.getTime() : Date.parse(String(row.link_expires_at));
  return Number.isFinite(expMs) && expMs > nowMs;
}

export const documentRequestCreate = defineCommand({
  name: 'finance.document_request.create',
  input: zDocumentRequestCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  noIdempotency: true,
  async handler(ctx, payload): Promise<DocumentRequestCreateResult> {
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
    const shouldMintLink = payload.channel === 'link' || payload.generateLink === true;
    const uploadToken = shouldMintLink ? mintUploadToken() : undefined;
    const linkTokenHash = uploadToken ? sha256Hex(uploadToken) : null;
    const linkExpiresAt = uploadToken ? computeLinkExpiresAt(dueDate) : null;
    const maxUploads = payload.maxUploads ?? DEFAULT_MAX_UPLOADS;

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
          link_token_hash: linkTokenHash,
          link_expires_at: linkExpiresAt,
          link_revoked_at: null,
          link_issued_by: uploadToken && ctx.actor.type === 'user' ? ctx.actor.userId : null,
          max_uploads: maxUploads,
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

      ctx.audit({
        requestId,
        legalEntityId,
        channel: payload.channel,
        lineCount: uniqueBankLineIds.length,
        hasLink: Boolean(uploadToken),
        maxUploads,
      });

      return uploadToken
        ? { id: requestId, uploadToken, linkExpiresAt: linkExpiresAt!.toISOString() }
        : { id: requestId };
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
    const now = new Date();
    const req = await ctx.trx
      .updateTable('ludy_finance.document_request')
      .set({ status: 'cancelled', link_revoked_at: now, updated_at: now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', payload.requestId)
      .where('status', 'in', ['draft', 'sent', 'partially_received'])
      .returning(['id', 'legal_entity_id'])
      .executeTakeFirst();
    if (!req) throw new DomainError('not_found', 404, 'Yêu cầu không tồn tại hoặc không thể hủy');

    await ctx.trx
      .updateTable('ludy_finance.document_request_item')
      .set({ status: 'waived', resolved_at: now })
      .where('org_id', '=', ctx.orgId)
      .where('request_id', '=', req.id)
      .where('status', 'in', ['pending', 'received'])
      .execute();

    ctx.audit({ requestId: req.id, legalEntityId: req.legal_entity_id });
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

export const documentRequestLinkRotate = defineCommand({
  name: 'finance.document_request.link_rotate',
  input: zDocumentRequestLinkRotateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  noIdempotency: true,
  async handler(ctx, payload): Promise<DocumentRequestLinkRotateResult> {
    const existing = await ctx.trx
      .selectFrom('ludy_finance.document_request')
      .select(['id', 'legal_entity_id', 'due_date', 'link_issued_by'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', payload.requestId)
      .where('status', 'in', ['draft', 'sent', 'partially_received'])
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('not_found', 404, 'Yêu cầu không tồn tại hoặc không thể tạo lại liên kết');
    }

    const now = new Date();
    const uploadToken = mintUploadToken();
    const linkTokenHash = sha256Hex(uploadToken);
    const linkExpiresAt = computeLinkExpiresAt(existing.due_date, now);

    await ctx.trx
      .updateTable('ludy_finance.document_request')
      .set({
        link_token_hash: linkTokenHash,
        link_revoked_at: null,
        link_expires_at: linkExpiresAt,
        link_issued_by: ctx.actor.type === 'user' ? ctx.actor.userId : existing.link_issued_by,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      requestId: existing.id,
      legalEntityId: existing.legal_entity_id,
      linkExpiresAt: linkExpiresAt.toISOString(),
    });

    return {
      requestId: existing.id,
      uploadToken,
      linkExpiresAt: linkExpiresAt.toISOString(),
    };
  },
});

export const documentRequestLinkRevoke = defineCommand({
  name: 'finance.document_request.link_revoke',
  input: zDocumentRequestLinkRevokeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  async handler(ctx, payload): Promise<DocumentRequestLinkRevokeResult> {
    const now = new Date();
    const req = await ctx.trx
      .updateTable('ludy_finance.document_request')
      .set({
        link_revoked_at: now,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', payload.requestId)
      .returning(['id', 'legal_entity_id'])
      .executeTakeFirst();

    if (!req) {
      throw new DomainError('not_found', 404, 'Yêu cầu không tồn tại');
    }

    ctx.audit({
      requestId: req.id,
      legalEntityId: req.legal_entity_id,
    });

    return {
      requestId: req.id,
      revoked: true,
      linkRevokedAt: now.toISOString(),
    };
  },
});

export const documentRequestRecordPublicUpload = defineCommand({
  name: 'finance.document_request.record_public_upload',
  input: zDocumentRequestRecordPublicUploadInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  async handler(ctx, payload): Promise<DocumentRequestPublicUploadResult> {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới ghi nhận được tệp tải lên qua liên kết công khai');
    }

    const now = new Date();
    const req = await ctx.trx
      .selectFrom('ludy_finance.document_request')
      .select([
        'id',
        'legal_entity_id',
        'status',
        'link_expires_at',
        'link_revoked_at',
        'link_issued_by',
        'upload_count',
        'max_uploads',
        'created_by',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('link_token_hash', '=', payload.tokenHash)
      .forUpdate()
      .executeTakeFirst();

    const issuerUserId = req?.link_issued_by ?? req?.created_by ?? null;
    if (
      !req ||
      req.link_revoked_at !== null ||
      req.link_expires_at === null ||
      new Date(req.link_expires_at).getTime() <= now.getTime() ||
      (req.status !== 'draft' && req.status !== 'sent' && req.status !== 'partially_received') ||
      !issuerUserId
    ) {
      throw linkInvalidError();
    }

    const activeCreator = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member as tm')
      .innerJoin('ludy_kernel.user_account as u', 'u.id', 'tm.user_id')
      .select('tm.user_id')
      .where('tm.org_id', '=', ctx.orgId)
      .where('tm.user_id', '=', issuerUserId)
      .where('tm.role', 'in', ['owner', 'admin', 'member'])
      .where('u.disabled_at', 'is', null)
      .executeTakeFirst();

    if (!activeCreator) {
      throw linkInvalidError();
    }

    if (req.upload_count >= req.max_uploads) {
      throw uploadLimitError();
    }

    const itemId = payload.itemId ?? null;
    let lockedItem: { id: string; status: DocumentRequestItemStatus } | undefined;
    if (itemId !== null) {
      lockedItem = await ctx.trx
        .selectFrom('ludy_finance.document_request_item')
        .select(['id', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('request_id', '=', req.id)
        .where('id', '=', itemId)
        .where('status', 'in', ['pending', 'received'])
        .forUpdate()
        .executeTakeFirst();

      if (!lockedItem) {
        throw itemInvalidError();
      }
    }

    const filed = await ingestFileRow(
      ctx,
      {
        filename: payload.filename,
        contentType: payload.contentType,
        sizeBytes: payload.sizeBytes,
        sha256: payload.sha256,
        storageKey: payload.storageKey,
        generation: payload.generation,
        source: 'upload',
        legalEntityId: req.legal_entity_id,
      },
      null,
    );

    if (lockedItem) {
      await ctx.trx
        .updateTable('ludy_finance.document_request_item')
        .set({
          received_file_ids: sql<string[]>`CASE WHEN ${filed.fileId}::uuid = ANY(received_file_ids) THEN received_file_ids ELSE array_append(received_file_ids, ${filed.fileId}::uuid) END`,
          received_at: now,
          status: lockedItem.status === 'pending' ? 'received' : lockedItem.status,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', lockedItem.id)
        .execute();
    }

    const nextStatus: DocumentRequestStatus =
      req.status === 'draft' || req.status === 'sent' ? 'partially_received' : req.status;

    const updated = await ctx.trx
      .updateTable('ludy_finance.document_request')
      .set({
        upload_count: sql<number>`upload_count + 1`,
        status: nextStatus,
        updated_at: now,
        ...(lockedItem
          ? {}
          : {
              general_file_ids: sql<string[]>`CASE WHEN ${filed.fileId}::uuid = ANY(general_file_ids) THEN general_file_ids ELSE array_append(general_file_ids, ${filed.fileId}::uuid) END`,
            }),
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', req.id)
      .returning(['upload_count', 'max_uploads'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      requestId: req.id,
      legalEntityId: req.legal_entity_id,
      itemId,
      fileId: filed.fileId,
      duplicate: filed.duplicate,
      uploadCount: updated.upload_count,
      maxUploads: updated.max_uploads,
    });

    return {
      uploaded: true,
      itemId,
      uploadCount: updated.upload_count,
      maxUploads: updated.max_uploads,
    };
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
      .select([
        'org_id',
        'id',
        'legal_entity_id',
        'recipient_name',
        'recipient_email',
        'channel',
        'status',
        'due_date',
        'remind_every_days',
        'next_remind_at',
        'last_reminded_at',
        'note',
        'created_by',
        'created_at',
        'updated_at',
        'link_token_hash',
        'link_expires_at',
        'link_revoked_at',
        'upload_count',
        'max_uploads',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .orderBy('created_at', 'desc')
      .limit(200);

    if (payload.status) {
      query = query.where('status', '=', payload.status);
    }

    const rows = await query.execute();
    const nowMs = Date.now();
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
      hasActiveLink: computeHasActiveLink(row, nowMs),
      linkExpiresAt: toIsoStringOrNull(row.link_expires_at),
      linkRevokedAt: toIsoStringOrNull(row.link_revoked_at),
      uploadCount: row.upload_count,
      maxUploads: row.max_uploads,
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
        'req.link_token_hash',
        'req.link_expires_at',
        'req.link_revoked_at',
        'req.upload_count',
        'req.max_uploads',
        sql<number>`pg_catalog.cardinality(item.received_file_ids)`.as('received_count'),
      ])
      .where('req.status', '!=', 'cancelled')
      .where('item.status', '!=', 'waived')
      .where('req.org_id', '=', ctx.orgId)
      .where('item.bank_line_id', 'in', payload.bankLineIds)
      .orderBy('item.created_at', 'desc')
      .execute();

    const nowMs = Date.now();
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
      hasActiveLink: computeHasActiveLink(row, nowMs),
      linkExpiresAt: toIsoStringOrNull(row.link_expires_at),
      linkRevokedAt: toIsoStringOrNull(row.link_revoked_at),
      uploadCount: row.upload_count,
      maxUploads: row.max_uploads,
      receivedCount: Number(row.received_count ?? 0),
    }));
  },
});

export const documentRequestCommands = [
  documentRequestCreate,
  documentRequestCancel,
  documentRequestRemind,
  documentRequestLinkRotate,
  documentRequestLinkRevoke,
  documentRequestRecordPublicUpload,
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
    .distinct()
    .where('org_id', '=', orgId)
    .where('bank_line_id', 'in', bankLineIds)
    .where('status', 'in', ['pending', 'received'])
    .execute();

  if (!candidateRows.length) return;

  const candidateRequestIds = candidateRows.map((r) => r.request_id).sort();
  await trx
    .selectFrom('ludy_finance.document_request')
    .select('id')
    .where('org_id', '=', orgId)
    .where('id', 'in', candidateRequestIds)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();

  const now = new Date();
  const items = await trx
    .updateTable('ludy_finance.document_request_item')
    .set({ status: 'matched', resolved_at: now, matched_document_id: matchedDocumentId ?? null })
    .where('org_id', '=', orgId)
    .where('bank_line_id', 'in', bankLineIds)
    .where('status', 'in', ['pending', 'received'])
    .returning('request_id')
    .execute();

  if (!items.length) return;

  const requestIds = [...new Set(items.map((r) => r.request_id))];

  await trx
    .updateTable('ludy_finance.document_request as req')
    .set({ status: 'completed', next_remind_at: null, updated_at: now })
    .where('req.org_id', '=', orgId)
    .where('req.id', 'in', requestIds)
    .where('req.status', 'in', ['draft', 'sent', 'partially_received'])
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('ludy_finance.document_request_item as item')
            .select('item.id')
            .whereRef('item.org_id', '=', 'req.org_id')
            .whereRef('item.request_id', '=', 'req.id')
            .where('item.status', 'not in', ['matched', 'waived']),
        ),
      ),
    )
    .execute();
}
