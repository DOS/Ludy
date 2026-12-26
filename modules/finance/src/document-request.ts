// SPDX-License-Identifier: AGPL-3.0-only

import { randomBytes } from 'node:crypto';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  VOUCHER_COMMAND,
  defaultCounterAccount,
  vietnamToday,
  zDocumentRequestCreateInput,
  zDocumentRequestCancelInput,
  zDocumentRequestRemindInput,
  zDocumentRequestLinkRotateInput,
  zDocumentRequestLinkRevokeInput,
  zDocumentRequestListInput,
  zDocumentRequestByBankLinesInput,
  zDocumentRequestMatchCandidatesInput,
  zDocumentRequestApproveMatchInput,
  type CashVoucherRequest,
  type DocumentRequestApproveMatchResult,
  type DocumentRequestByBankLineRow,
  type DocumentRequestChannel,
  type DocumentRequestCreateResult,
  type DocumentRequestItemMatchCandidates,
  type DocumentRequestItemStatus,
  type DocumentRequestLinkRevokeResult,
  type DocumentRequestLinkRotateResult,
  type DocumentRequestMatchCandidatesResult,
  type DocumentRequestPendingFile,
  type DocumentRequestRemindResult,
  type DocumentRequestRow,
  type DocumentRequestStatus,
} from '@ludy/kernel-contract';
import type { Db } from '@ludy/db';
import { notifyMembers, ownersAndAdmins } from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, sha256Hex, type Actor, type QueryContext, type Runtime } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { bankLineStates, bankVoucherType, findBankLine } from './bank-match.ts';
import { notFeedRemovedBankLine } from './bank-open-line.ts';
import { minorUnits, orgLocale } from './book-currency.ts';
import { canonical } from './domain/money.ts';
import {
  DOCUMENT_REQUEST_EXTENDED_DATE_DAYS,
  buildDocumentRequestReminderDraft,
  rankDocumentRequestCandidates,
  type DocumentRequestCandidateDoc,
} from './domain/document-request-match.ts';
import { addDays } from './domain/payment-reminder.ts';
import { legalEntityError, resolveLegalEntity } from './legal-entity.ts';

export const DOCUMENT_REQUEST_REMINDER_DUE = 'finance.document_request_reminder_due';
export const DOCUMENT_REQUEST_REMINDER_SWEEP_MS = 60 * 60 * 1000;
const REMINDER_SWEEP_ORG_PAGE_SIZE = 100;
const REMINDER_SWEEP_ACTOR: Actor = { type: 'system', component: 'worker:finance-document-request-reminders' };

const DAY_MS = 86_400_000;
const LINK_EXPIRY_DUE_GRACE_DAYS = 7;
const LINK_EXPIRY_MIN_DAYS = 14;
const LINK_EXPIRY_MAX_DAYS = 90;
const DEFAULT_MAX_UPLOADS = 20;
const MATCH_CANDIDATE_DOCS_MAX = 500;
const VOUCHER_DESCRIPTION_MAX = 300;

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
      .selectFrom('ludy_finance.bank_line as l')
      .select('l.id')
      .where('l.org_id', '=', ctx.orgId)
      .where('l.legal_entity_id', '=', legalEntityId)
      .where('l.id', 'in', uniqueBankLineIds)
      .where(notFeedRemovedBankLine('l'))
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
    const now = new Date();
    const nextRemindAt = new Date(now.getTime() + remindEveryDays * DAY_MS);
    const shouldMintLink = payload.channel === 'link' || payload.generateLink === true;
    const uploadToken = shouldMintLink ? mintUploadToken() : undefined;
    const linkTokenHash = uploadToken ? sha256Hex(uploadToken) : null;
    const linkExpiresAt = uploadToken ? computeLinkExpiresAt(dueDate, now) : null;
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
          next_remind_at: nextRemindAt,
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
  async handler(ctx, payload): Promise<DocumentRequestRemindResult> {
    const existing = await ctx.trx
      .selectFrom('ludy_finance.document_request')
      .select(['id', 'legal_entity_id', 'channel', 'remind_every_days'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', payload.requestId)
      .where('status', 'in', ['draft', 'sent', 'partially_received'])
      .forUpdate()
      .executeTakeFirst();

    if (!existing) throw new DomainError('not_found', 404, 'Yêu cầu không khả dụng');

    if (existing.channel === 'email' && !ctx.proposalId) {
      throw new DomainError('FORBIDDEN', 403, 'Gửi email nhắc nhở cần đề xuất được duyệt');
    }

    const now = new Date();
    const remindDays = Math.max(1, existing.remind_every_days || 3);
    const nextRemindAt = new Date(now.getTime() + remindDays * DAY_MS);

    await ctx.trx
      .updateTable('ludy_finance.document_request')
      .set({
        last_reminded_at: now,
        next_remind_at: nextRemindAt,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      requestId: existing.id,
      legalEntityId: existing.legal_entity_id,
      nextRemindAt: nextRemindAt.toISOString(),
    });

    return { success: true, nextRemindAt: nextRemindAt.toISOString() };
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
      .where('status', 'in', ['draft', 'sent', 'partially_received'])
      .where('link_token_hash', 'is not', null)
      .where('link_revoked_at', 'is', null)
      .returning(['id', 'legal_entity_id'])
      .executeTakeFirst();

    if (!req) {
      throw new DomainError('not_found', 404, 'Không tìm thấy liên kết đang hoạt động để thu hồi');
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
        'general_file_ids',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .orderBy('created_at', 'desc')
      .limit(200);

    if (payload.status) {
      query = query.where('status', '=', payload.status);
    }

    const rows = await query.execute();
    if (rows.length === 0) return [];

    const requestIds = rows.map((r) => r.id);
    const { rows: itemCounts } = await sql<{
      request_id: string;
      open_item_count: string;
      received_pending_review: string;
    }>`
      SELECT
        i.request_id,
        pg_catalog.count(*) FILTER (WHERE i.status IN ('pending', 'received'))::text AS open_item_count,
        pg_catalog.count(*) FILTER (
          WHERE r.status IN ('draft', 'sent', 'partially_received')
            AND i.status IN ('pending', 'received')
            AND (pg_catalog.cardinality(i.received_file_ids) > 0 OR pg_catalog.cardinality(r.general_file_ids) > 0)
        )::text AS received_pending_review
      FROM ludy_finance.document_request_item i
      JOIN ludy_finance.document_request r
        ON r.org_id = i.org_id AND r.id = i.request_id
      WHERE i.org_id = ${ctx.orgId}::uuid
        AND r.legal_entity_id = ${legalEntityId}::uuid
        AND i.request_id = ANY(${requestIds}::uuid[])
      GROUP BY i.request_id
    `.execute(ctx.trx);

    const countsByReq = new Map(
      itemCounts.map((c) => [
        c.request_id,
        {
          openItemCount: Number.parseInt(c.open_item_count, 10) || 0,
          receivedPendingReview: Number.parseInt(c.received_pending_review, 10) || 0,
        },
      ]),
    );

    const org = await orgLocale(ctx);
    const isGlobalPack = org.localizationPack === 'global';
    const defaultLocale = isGlobalPack ? 'en' : 'vi';
    const today = vietnamToday();
    const nowMs = Date.now();
    return rows.map((row) => {
      const status = row.status as DocumentRequestStatus;
      const channel = row.channel as DocumentRequestChannel;
      const isOpen = status === 'draft' || status === 'sent' || status === 'partially_received';
      const counts = countsByReq.get(row.id) ?? { openItemCount: 0, receivedPendingReview: 0 };
      const generalFileCount = Array.isArray(row.general_file_ids) ? row.general_file_ids.length : 0;
      const overdue = isOpen && row.due_date < today;
      return {
        org_id: row.org_id,
        id: row.id,
        legal_entity_id: row.legal_entity_id,
        recipient_name: row.recipient_name,
        recipient_email: row.recipient_email,
        channel,
        status,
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
        openItemCount: counts.openItemCount,
        receivedPendingReview: counts.receivedPendingReview,
        generalFileCount,
        overdue,
        overdueCount: overdue ? 1 : 0,
        reminderDraft:
          isOpen && counts.openItemCount > 0
            ? buildDocumentRequestReminderDraft({
                openItemCount: counts.openItemCount,
                dueDate: row.due_date,
                overdue,
                channel,
                locale: defaultLocale,
                isGlobalPack,
                bookCurrency: org.baseCurrency,
              })
            : null,
      };
    });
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

    const matchedLineIds = [...new Set(rows.filter((r) => r.item_status === 'matched').map((r) => r.bank_line_id))];
    const lineStates = matchedLineIds.length > 0 ? await bankLineStates(ctx, matchedLineIds) : new Map();
    const liveRows = rows.filter(
      (row) => row.item_status !== 'matched' || lineStates.get(row.bank_line_id)?.status === 'matched',
    );

    const nowMs = Date.now();
    return liveRows.map((row) => ({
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

export const documentRequestMatchCandidates = defineQuery({
  name: 'finance.document_request.match_candidates',
  input: zDocumentRequestMatchCandidatesInput,
  access: ['owner', 'admin', 'member', 'viewer'],
  async handler(ctx, payload): Promise<DocumentRequestMatchCandidatesResult> {
    const req = await ctx.trx
      .selectFrom('ludy_finance.document_request')
      .select(['id', 'legal_entity_id', 'status', 'due_date', 'channel', 'general_file_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', payload.requestId)
      .executeTakeFirst();

    if (!req) {
      throw new DomainError('not_found', 404, 'Không tìm thấy yêu cầu chứng từ');
    }

    const legalEntityId = await resolveLegalEntity(ctx, req.legal_entity_id);
    const org = await orgLocale(ctx);
    const isGlobalPack = org.localizationPack === 'global';
    const locale = payload.language ?? (isGlobalPack ? 'en' : 'vi');
    const itemRows = await ctx.trx
      .selectFrom('ludy_finance.document_request_item as item')
      .innerJoin('ludy_finance.bank_line as line', (join) =>
        join
          .onRef('line.org_id', '=', 'item.org_id')
          .onRef('line.id', '=', 'item.bank_line_id')
          .onRef('line.legal_entity_id', '=', 'item.legal_entity_id'),
      )
      .select([
        'item.id as item_id',
        'item.bank_line_id',
        'item.status as item_status',
        'item.received_file_ids',
        'line.value_date',
        'line.amount',
        'line.description',
        'line.bank_ref',
      ])
      .where('item.org_id', '=', ctx.orgId)
      .where('item.legal_entity_id', '=', legalEntityId)
      .where('item.request_id', '=', req.id)
      .orderBy('line.value_date', 'asc')
      .orderBy('item.id', 'asc')
      .execute();

    const generalFileIds = Array.isArray(req.general_file_ids) ? req.general_file_ids : [];
    const generalFileSet = new Set(generalFileIds.map((id) => id.toLowerCase()));
    const allUploadedFileIds = new Set<string>(generalFileIds);
    for (const item of itemRows) {
      for (const fid of item.received_file_ids ?? []) {
        allUploadedFileIds.add(fid);
      }
    }

    const uploadedIdList = [...allUploadedFileIds];
    const fileMetaById = new Map<string, { id: string; filename: string; contentType: string }>();
    if (uploadedIdList.length > 0) {
      const files = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['id', 'filename', 'content_type'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', uploadedIdList)
        .execute();
      for (const f of files) {
        fileMetaById.set(f.id.toLowerCase(), { id: f.id, filename: f.filename, contentType: f.content_type });
      }
    }

    let minDate: string | null = null;
    let maxDate: string | null = null;
    for (const item of itemRows) {
      if (minDate === null || item.value_date < minDate) minDate = item.value_date;
      if (maxDate === null || item.value_date > maxDate) maxDate = item.value_date;
    }

    type RawDocRow = {
      id: string;
      party_id: string;
      party_name: string;
      party_tax_code: string | null;
      invoice_series: string;
      invoice_number: string;
      invoice_date: string;
      total: string;
      currency: string;
      direction: string;
      source_file_id: string | null;
    };

    let rawDocs: RawDocRow[] = [];
    if (itemRows.length > 0 && minDate !== null && maxDate !== null) {
      const windowFrom = addDays(minDate, -DOCUMENT_REQUEST_EXTENDED_DATE_DAYS);
      const windowTo = addDays(maxDate, DOCUMENT_REQUEST_EXTENDED_DATE_DAYS);
      rawDocs = await ctx.trx
        .selectFrom('ludy_finance.purchase_document as d')
        .innerJoin('ludy_kernel.party as p', (join) =>
          join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'),
        )
        .leftJoin('ludy_finance.purchase_document_void as v', (join) =>
          join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'),
        )
        .select([
          'd.id',
          'd.party_id',
          'p.name as party_name',
          'p.tax_code as party_tax_code',
          'd.invoice_series',
          'd.invoice_number',
          'd.invoice_date',
          'd.total',
          'd.currency',
          'd.direction',
          'd.source_file_id',
        ])
        .where('d.org_id', '=', ctx.orgId)
        .where('d.legal_entity_id', '=', legalEntityId)
        .where('v.document_id', 'is', null)
        .where((eb) => {
          const inWindow = eb.and([eb('d.invoice_date', '>=', windowFrom), eb('d.invoice_date', '<=', windowTo)]);
          if (uploadedIdList.length > 0) {
            return eb.or([eb('d.source_file_id', 'in', uploadedIdList), inWindow]);
          }
          return inWindow;
        })
        .$if(uploadedIdList.length > 0, (qb) =>
          qb.orderBy(sql`CASE WHEN d.source_file_id = ANY(${uploadedIdList}::uuid[]) THEN 0 ELSE 1 END`, 'asc'),
        )
        .orderBy('d.invoice_date', 'desc')
        .limit(MATCH_CANDIDATE_DOCS_MAX)
        .execute();
    }

    const docIdBySourceFile = new Map<string, string>();
    for (const d of rawDocs) {
      if (d.source_file_id) {
        docIdBySourceFile.set(d.source_file_id.toLowerCase(), d.id);
      }
    }

    const toCandidateDoc = (d: RawDocRow): DocumentRequestCandidateDoc => ({
      id: d.id,
      partyId: d.party_id,
      partyName: d.party_name,
      partyTaxCode: d.party_tax_code,
      invoiceSeries: d.invoice_series,
      invoiceNumber: d.invoice_number,
      invoiceDate: d.invoice_date,
      total: new Decimal(d.total).toFixed(),
      currency: d.currency,
      sourceFileId: d.source_file_id,
    });

    const items: DocumentRequestItemMatchCandidates[] = itemRows.map((row) => {
      const received = row.received_file_ids ?? [];
      const itemFileSet = new Set(received.map((id) => id.toLowerCase()));
      const inflow = new Decimal(row.amount).isPositive();
      const expectedDirection = inflow ? 'sale' : 'purchase';

      const eligibleDocs = rawDocs
        .filter((d) => {
          const src = d.source_file_id ? d.source_file_id.toLowerCase() : null;
          if (src && (itemFileSet.has(src) || generalFileSet.has(src))) return true;
          return d.direction === expectedDirection;
        })
        .map(toCandidateDoc);

      const candidates = rankDocumentRequestCandidates(
        {
          id: row.bank_line_id,
          date: row.value_date,
          amount: new Decimal(row.amount).toFixed(),
          description: row.description,
          reference: row.bank_ref,
        },
        eligibleDocs,
        itemFileSet,
        generalFileSet,
        {
          bookCurrency: org.baseCurrency,
          locale,
          isGlobalPack,
        },
      );

      const pendingFiles: DocumentRequestPendingFile[] = received.map((fid) => {
        const key = fid.toLowerCase();
        const meta = fileMetaById.get(key);
        return {
          fileId: meta?.id ?? fid,
          filename: meta?.filename ?? 'uploaded-file',
          contentType: meta?.contentType ?? 'application/octet-stream',
          source: 'item_upload',
          extractedDocumentId: docIdBySourceFile.get(key) ?? null,
        };
      });

      return {
        itemId: row.item_id,
        bankLineId: row.bank_line_id,
        bankDate: row.value_date,
        bankAmount: new Decimal(row.amount).toFixed(),
        bankDescription: row.description,
        itemStatus: row.item_status as DocumentRequestItemStatus,
        receivedCount: received.length,
        candidates,
        pendingFiles,
      };
    });

    const generalFiles: DocumentRequestPendingFile[] = generalFileIds.map((fid) => {
      const key = fid.toLowerCase();
      const meta = fileMetaById.get(key);
      return {
        fileId: meta?.id ?? fid,
        filename: meta?.filename ?? 'uploaded-file',
        contentType: meta?.contentType ?? 'application/octet-stream',
        source: 'general_upload',
        extractedDocumentId: docIdBySourceFile.get(key) ?? null,
      };
    });

    const status = req.status as DocumentRequestStatus;
    const isOpen = status === 'draft' || status === 'sent' || status === 'partially_received';
    const overdue = isOpen && req.due_date < vietnamToday();
    const openItemCount = items.filter((i) => i.itemStatus === 'pending' || i.itemStatus === 'received').length;

    return {
      requestId: req.id,
      legalEntityId,
      status,
      dueDate: req.due_date,
      overdue,
      reminderDraft: buildDocumentRequestReminderDraft({
        openItemCount,
        dueDate: req.due_date,
        overdue,
        channel: req.channel as DocumentRequestChannel,
        locale,
        isGlobalPack,
        bookCurrency: org.baseCurrency,
      }),
      items,
      generalFiles,
    };
  },
});

export const documentRequestApproveMatch = defineCommand({
  name: 'finance.document_request.approve_match',
  input: zDocumentRequestApproveMatchInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ['owner', 'admin', 'member'],
  async handler(ctx, payload): Promise<DocumentRequestApproveMatchResult> {
    const item = await ctx.trx
      .selectFrom('ludy_finance.document_request_item as i')
      .innerJoin('ludy_finance.document_request as r', (join) =>
        join.onRef('r.org_id', '=', 'i.org_id').onRef('r.id', '=', 'i.request_id'),
      )
      .select([
        'i.id as item_id',
        'i.request_id',
        'i.bank_line_id',
        'i.status as item_status',
        'r.legal_entity_id',
        'r.status as request_status',
      ])
      .where('i.org_id', '=', ctx.orgId)
      .where('i.request_id', '=', payload.requestId)
      .where('i.id', '=', payload.itemId)
      .executeTakeFirst();

    if (!item) {
      throw new DomainError('not_found', 404, 'Không tìm thấy dòng yêu cầu chứng từ');
    }

    const legalEntityId = await resolveLegalEntity(ctx, item.legal_entity_id);
    const openReqStatuses = new Set(['draft', 'sent', 'partially_received']);
    if (!openReqStatuses.has(item.request_status) || (item.item_status !== 'pending' && item.item_status !== 'received')) {
      throw new DomainError('DOCUMENT_REQUEST_ITEM_CLOSED', 409, 'Dòng yêu cầu chứng từ đã được xử lý');
    }

    let doc: {
      id: string;
      party_id: string;
      invoice_date: string;
      total: string;
      currency: string;
      direction: string;
    } | null = null;
    if (payload.documentId) {
      const found = await ctx.trx
        .selectFrom('ludy_finance.purchase_document as d')
        .leftJoin('ludy_finance.purchase_document_void as v', (join) =>
          join.onRef('v.org_id', '=', 'd.org_id').onRef('v.document_id', '=', 'd.id'),
        )
        .select(['d.id', 'd.party_id', 'd.invoice_date', 'd.total', 'd.currency', 'd.direction'])
        .where('d.org_id', '=', ctx.orgId)
        .where('d.legal_entity_id', '=', legalEntityId)
        .where('d.id', '=', payload.documentId)
        .where('v.document_id', 'is', null)
        .executeTakeFirst();
      if (!found) {
        throw new DomainError('DOCUMENT_NOT_FOUND', 404, 'Không tìm thấy chứng từ hợp lệ trong pháp nhân đang chọn');
      }
      doc = found;
    }

    const assertVoucherMatchesDoc = async (voucherId: string): Promise<void> => {
      if (!doc) return;
      const voucher = await ctx.trx
        .selectFrom('ludy_finance.cash_voucher')
        .select('party_id')
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('id', '=', voucherId)
        .executeTakeFirst();
      if (!voucher || voucher.party_id !== doc.party_id) {
        throw new DomainError('DOCUMENT_VOUCHER_MISMATCH', 422, 'Đối tượng trên chứng từ ngân hàng không khớp hóa đơn đã chọn');
      }
    };

    const checkCompleted = async (): Promise<boolean> => {
      const row = await ctx.trx
        .selectFrom('ludy_finance.document_request')
        .select('status')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', item.request_id)
        .executeTakeFirst();
      return row?.status === 'completed';
    };

    // Path 1: Link an existing posted voucher to the bank line (atomic link + auto-close inside Runtime.execute()).
    if (payload.voucherId) {
      await assertVoucherMatchesDoc(payload.voucherId);
      const linked = await ctx.run<{ linkId: string; bankLineId: string; voucherId: string }>(
        'finance.bank.link_voucher',
        { bankLineId: item.bank_line_id, voucherId: payload.voucherId },
      );
      if (doc) {
        await ctx.trx
          .updateTable('ludy_finance.document_request_item')
          .set({ matched_document_id: doc.id })
          .where('org_id', '=', ctx.orgId)
          .where('request_id', '=', item.request_id)
          .where('id', '=', item.item_id)
          .where('status', '=', 'matched')
          .execute();
      }
      const requestCompleted = await checkCompleted();
      ctx.audit({
        requestId: item.request_id,
        itemId: item.item_id,
        bankLineId: item.bank_line_id,
        voucherId: linked.voucherId,
        linkId: linked.linkId,
        matchedDocumentId: doc?.id ?? null,
        requestCompleted,
      });
      return {
        requestId: item.request_id,
        itemId: item.item_id,
        bankLineId: item.bank_line_id,
        outcome: 'matched',
        matchedDocumentId: doc?.id ?? null,
        voucherId: linked.voucherId,
        linkId: linked.linkId,
        proposalId: null,
        requestCompleted,
      };
    }

    // Path 2 & 3: Document-based 1-click approve-and-match.
    const state = (await bankLineStates(ctx, [item.bank_line_id])).get(item.bank_line_id) ?? { status: 'open' as const };
    if (state.status === 'matched') {
      await assertVoucherMatchesDoc(state.voucherId);
      await autoCloseDocumentRequestsForBankLines(ctx.trx, ctx.orgId, [item.bank_line_id], doc?.id);
      const requestCompleted = await checkCompleted();
      ctx.audit({
        requestId: item.request_id,
        itemId: item.item_id,
        bankLineId: item.bank_line_id,
        voucherId: state.voucherId,
        matchedDocumentId: doc?.id ?? null,
        requestCompleted,
      });
      return {
        requestId: item.request_id,
        itemId: item.item_id,
        bankLineId: item.bank_line_id,
        outcome: 'matched',
        matchedDocumentId: doc?.id ?? null,
        voucherId: state.voucherId,
        linkId: state.linkId ?? null,
        proposalId: null,
        requestCompleted,
      };
    }

    if (state.status === 'proposed') {
      throw new DomainError('BANK_LINE_PROPOSED', 409, 'Dòng sao kê này đang có đề xuất chứng từ chờ duyệt', {
        proposalId: state.proposalId,
      });
    }

    const line = await findBankLine(ctx, item.bank_line_id);
    if (!line || line.legalEntityId !== legalEntityId) {
      throw bankLineInvalidError();
    }

    const org = await orgLocale(ctx);
    const bookCurrency = org.baseCurrency;
    const isGlobalPack = org.localizationPack === 'global';
    const scale = minorUnits(bookCurrency);
    const lineAbs = money(line.amount).abs();
    if (lineAbs.decimalPlaces() > scale || lineAbs.greaterThanOrEqualTo('1e15') || lineAbs.isZero()) {
      throw new DomainError(
        'BANK_LINE_AMOUNT_INVALID',
        422,
        bookCurrency === 'VND'
          ? 'Dòng sao kê phải là số đồng chẵn dương để lập phiếu tự động'
          : `Dòng sao kê phải là số dương đúng độ chính xác của ${bookCurrency} để lập phiếu tự động`,
      );
    }

    const type = bankVoucherType(line.amount);
    const inflow = type === 'bank_credit';
    const regime = regimeOf(await booksOn(ctx, line.legalEntityId, line.date));
    const counterAccount = payload.counterAccount ?? defaultCounterAccount(type, regime);
    const description =
      line.description.replace(/\s+/g, ' ').trim().slice(0, VOUCHER_DESCRIPTION_MAX).trim() ||
      (isGlobalPack
        ? inflow
          ? 'Bank receipt'
          : 'Bank payment'
        : inflow
          ? 'Thu tiền qua ngân hàng'
          : 'Chi tiền qua ngân hàng');

    const controlPrefix = isInternationalRegime(regime)
      ? accountFor(regime, inflow ? 'accounts_receivable' : 'accounts_payable')
      : inflow
        ? '131'
        : '331';
    const isControlAccount = counterAccount === controlPrefix || counterAccount.startsWith(`${controlPrefix}.`) || (!isInternationalRegime(regime) && counterAccount.slice(0, 3) === controlPrefix);
    const canAllocateDoc =
      doc !== null &&
      isControlAccount &&
      doc.currency.trim().toUpperCase() === bookCurrency &&
      doc.direction === (inflow ? 'sale' : 'purchase') &&
      doc.invoice_date <= line.date &&
      money(doc.total).greaterThanOrEqualTo(lineAbs);

    const amountStr = canonical(lineAbs);
    const voucherRequest: CashVoucherRequest = {
      type,
      date: line.date,
      cashAccount: line.bankAccount,
      ...(doc ? { partyId: doc.party_id } : {}),
      description,
      lines: [{ account: counterAccount, amount: amountStr }],
      ...(canAllocateDoc && doc ? { invoiceAllocations: [{ documentId: doc.id, amount: amountStr }] } : {}),
      bankLineId: line.id,
      matchedBy: { kind: 'manual' },
      legalEntityId,
    };

    const proposal = await ctx.run<{ proposalId: string }>('kernel.proposal.request', {
      command: VOUCHER_COMMAND,
      input: voucherRequest,
    });

    const allocatedDocumentId = canAllocateDoc && doc ? doc.id : null;
    ctx.audit({
      requestId: item.request_id,
      itemId: item.item_id,
      bankLineId: item.bank_line_id,
      proposalId: proposal.proposalId,
      matchedDocumentId: allocatedDocumentId,
    });

    return {
      requestId: item.request_id,
      itemId: item.item_id,
      bankLineId: item.bank_line_id,
      outcome: 'proposal_created',
      matchedDocumentId: allocatedDocumentId,
      voucherId: null,
      linkId: null,
      proposalId: proposal.proposalId,
      requestCompleted: false,
    };
  },
});

export const documentRequestQueueDueReminders = defineCommand({
  name: 'finance.document_request.queue_due_reminders',
  input: z.object({ limit: z.number().int().min(1).max(100).optional() }),
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  async handler(ctx, payload): Promise<{ checked: number; queued: number }> {
    const org = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select('status')
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (org?.status !== 'active') return { checked: 0, queued: 0 };

    const { rows: lockRows } = await sql<{ locked: boolean }>`
      SELECT pg_catalog.pg_try_advisory_xact_lock(
        pg_catalog.hashtextextended(${`finance.document_request_reminders:${ctx.orgId}`}, 0)
      ) AS locked
    `.execute(ctx.trx);
    if (!lockRows[0]?.locked) return { checked: 0, queued: 0 };

    const limit = payload.limit ?? 50;
    const now = new Date();
    const today = vietnamToday();

    const { rows } = await sql<{
      id: string;
      legal_entity_id: string;
      channel: string;
      due_date: string;
      remind_every_days: number;
      next_remind_at: Date | string;
      open_items: string;
    }>`
      SELECT
        r.id,
        r.legal_entity_id,
        r.channel,
        r.due_date::text AS due_date,
        r.remind_every_days,
        r.next_remind_at,
        pg_catalog.count(i.id)::text AS open_items
      FROM ludy_finance.document_request r
      JOIN ludy_finance.document_request_item i
        ON i.org_id = r.org_id AND i.request_id = r.id
      WHERE r.org_id = ${ctx.orgId}::uuid
        AND r.status IN ('draft', 'sent', 'partially_received')
        AND r.next_remind_at IS NOT NULL
        AND r.next_remind_at <= ${now.toISOString()}::timestamptz
        AND i.status IN ('pending', 'received')
      GROUP BY r.id, r.legal_entity_id, r.channel, r.due_date, r.remind_every_days, r.next_remind_at
      ORDER BY r.next_remind_at ASC, r.id ASC
      LIMIT ${limit}::int
    `.execute(ctx.trx);

    if (rows.length === 0) return { checked: 0, queued: 0 };

    // Lock/update selected rows in deterministic id ASC order to prevent AB-BA deadlocks with
    // autoCloseDocumentRequestsForBankLines and documentRequestCancel.
    const orderedRows = [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const users = await ownersAndAdmins(ctx);
    let queued = 0;

    for (const row of orderedRows) {
      // Advance next_remind_at by remind_every_days so un-acted cards never starve newer due requests
      // (last_reminded_at stays untouched until a human approves/executes finance.document_request.remind).
      // Guard UPDATE with next_remind_at <= now so a concurrent manual remind cannot be overwritten.
      const remindDays = Math.max(1, row.remind_every_days || 3);
      const nextCycleAt = new Date(now.getTime() + remindDays * DAY_MS);
      const updated = await ctx.trx
        .updateTable('ludy_finance.document_request')
        .set({ next_remind_at: nextCycleAt, updated_at: now })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .where('status', 'in', ['draft', 'sent', 'partially_received'])
        .where('next_remind_at', '<=', now)
        .returning('id')
        .executeTakeFirst();
      if (!updated) continue;

      const cycleDate = toIsoString(row.next_remind_at).slice(0, 10);
      const openItems = Number.parseInt(row.open_items, 10) || 1;
      const overdue = row.due_date < today;
      const sent = await notifyMembers(ctx, {
        kind: DOCUMENT_REQUEST_REMINDER_DUE,
        users,
        key: `document_request_remind:${row.id}:${cycleDate}`,
        subject: { type: 'finance.document_request', id: row.id },
        legalEntityId: row.legal_entity_id,
        detail: {
          dueDate: row.due_date,
          openItems: String(openItems),
          channel: row.channel,
          overdue: String(overdue),
          proposalCommand: 'finance.document_request.remind',
        },
      });

      if (sent > 0) {
        queued += 1;
        await ctx.emit('finance.document_request.reminder_proposed', {
          requestId: row.id,
          legalEntityId: row.legal_entity_id,
          channel: row.channel,
          dueDate: row.due_date,
          openItems,
          overdue,
        });
      }
    }

    if (queued > 0) {
      ctx.audit({ checked: rows.length, queued });
    }
    return { checked: rows.length, queued };
  },
});

export const documentRequestCommands = [
  documentRequestCreate,
  documentRequestCancel,
  documentRequestRemind,
  documentRequestLinkRotate,
  documentRequestLinkRevoke,
  documentRequestApproveMatch,
  documentRequestQueueDueReminders,
];

export const documentRequestQueries = [
  documentRequestList,
  documentRequestByBankLines,
  documentRequestMatchCandidates,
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
    .set({
      status: 'matched',
      resolved_at: now,
      matched_document_id: matchedDocumentId ?? null,
    })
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

/**
 * Hourly zero-egress worker sweep for Finance Document Request 3-day reminders (Wave 6A-1; Refs #10430, #10569).
 * Pages through due active orgs via ludy_finance.document_request_reminders_due and queues human-approved
 * reminder cards via finance.document_request.queue_due_reminders (never auto-sends outbound email without human approval).
 */
export async function sweepFinanceDocumentRequestReminders(deps: {
  runtime: Runtime;
  workerDb: Db;
  pageSize?: number;
}): Promise<{ orgs: number; queued: number }> {
  const pageSize = Math.max(1, Math.min(deps.pageSize ?? REMINDER_SWEEP_ORG_PAGE_SIZE, REMINDER_SWEEP_ORG_PAGE_SIZE));
  let after: string | null = null;
  let orgs = 0;
  let queued = 0;

  for (;;) {
    const { rows }: { rows: Array<{ org_id: string }> } = await sql<{ org_id: string }>`
      SELECT org_id
        FROM ludy_finance.document_request_reminders_due(${after}::uuid, ${pageSize}::int)
    `.execute(deps.workerDb);
    if (rows.length === 0) break;

    for (const row of rows) {
      try {
        if (!(await deps.runtime.appOn(row.org_id, 'finance', { fresh: true }))) continue;
        const result = await deps.runtime.execute<{ checked: number; queued: number }>(
          'finance.document_request.queue_due_reminders',
          {},
          { actor: REMINDER_SWEEP_ACTOR, orgId: row.org_id },
        );
        orgs += 1;
        queued += result.queued;
      } catch (error) {
        if (error instanceof DomainError && error.code === 'MODULE_OFF') continue;
        console.warn(
          `[finance-document-request-reminders] org ${row.org_id.slice(0, 8)}`,
          error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error',
        );
      }
    }

    if (rows.length < pageSize) break;
    after = rows.at(-1)?.org_id ?? null;
    if (!after) break;
  }

  return { orgs, queued };
}
