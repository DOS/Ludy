// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect finance queries and org-facing inbox handlers (#11699, #11953, Refs #11267, ADR-0070):
// - Tenant-scoped read access to ludy_finance.partner_access_audit for owners and admins.
// - Tenant-scoped inbox query surfacing partner-originated document requests and partner proposals
//   inside Ludy Finance UI (auto-hides with a single index lookup when the org has no partner grants).
// - Tenant-scoped command to fulfill a partner document request with an uploaded evidence file.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  vietnamToday,
  zPartnerDocumentRequestFulfillInput,
  zPartnerInboxInput,
  type DocumentRequestItemStatus,
  type DocumentRequestStatus,
  type PartnerDocumentRequestFulfillResult,
  type PartnerInboxDocumentRequest,
  type PartnerInboxDocumentRequestItem,
  type PartnerInboxProposal,
  type PartnerInboxResponse,
  type PartnerProposalKind,
  type PartnerProposalStatus,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { orgBookCurrency } from './book-currency.ts';
import { canonical } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';

const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const FINANCE_MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const OPEN_REQUEST_STATUSES = ['draft', 'sent', 'partially_received'] as const;
const PARTNER_AUDIT_SCOPES = [
  'finance:partner:read',
  'finance:partner:dossier',
  'finance:partner:doc-request',
  'finance:partner:propose',
] as const;

export interface PartnerAccessAuditEntry {
  id: string;
  grantId: string;
  clientId: string;
  scopeUsed: string | null;
  httpMethod: string;
  endpoint: string;
  httpStatus: number;
  requestRef: string | null;
  createdAt: string;
}

export const zFinancePartnerAuditList = z.strictObject({
  grantId: z.uuid().optional(),
  scopeUsed: z.enum(PARTNER_AUDIT_SCOPES).optional(),
  limit: z.number().int().min(1).max(200).default(50),
});

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function formatMoney(value: string | null | undefined): string {
  if (!value) return '0';
  return canonical(money(value));
}

function mapProposalStatus(dbStatus: string): PartnerProposalStatus {
  switch (dbStatus) {
    case 'pending':
      return 'pending_approval';
    case 'approved':
      return 'approved';
    case 'executed':
      return 'applied';
    default:
      return 'rejected';
  }
}

export const financePartnerAuditList = defineQuery({
  name: 'finance.partner.audit.list',
  input: zFinancePartnerAuditList,
  access: GRANTORS,
  handler: async (ctx, input): Promise<PartnerAccessAuditEntry[]> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp || ctx.actor.partner) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới xem được nhật ký truy cập đối tác kế toán');
    }
    const grantId = input.grantId ?? null;
    const scopeUsed = input.scopeUsed ?? null;
    const { rows } = await sql<{
      id: string;
      grant_id: string;
      client_id: string;
      scope_used: string | null;
      http_method: string;
      endpoint: string;
      http_status: number;
      request_ref: string | null;
      created_at: Date;
    }>`
      SELECT id, grant_id, client_id, scope_used, http_method, endpoint, http_status, request_ref, created_at
      FROM ludy_finance.partner_access_audit
      WHERE org_id = ${ctx.orgId}::uuid
        AND (${grantId}::uuid IS NULL OR grant_id = ${grantId}::uuid)
        AND (${scopeUsed}::text IS NULL OR scope_used = ${scopeUsed}::text)
      ORDER BY created_at DESC, id DESC
      LIMIT ${input.limit}
    `.execute(ctx.trx);
    return rows.map((r) => ({
      id: r.id,
      grantId: r.grant_id,
      clientId: r.client_id,
      scopeUsed: r.scope_used,
      httpMethod: r.http_method,
      endpoint: r.endpoint,
      httpStatus: r.http_status,
      requestRef: r.request_ref,
      createdAt: toIso(r.created_at),
    }));
  },
});

export const financePartnerInbox = defineQuery({
  name: 'finance.partner.inbox',
  input: zPartnerInboxInput,
  access: FINANCE_MEMBERS,
  handler: async (ctx, input): Promise<PartnerInboxResponse> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp || ctx.actor.partner) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên tổ chức mới xem được hộp thư yêu cầu từ đối tác kế toán');
    }

    // Fast path for non-partner SMEs: a single tenant-scoped index lookup on partner_grant avoids
    // touching audit_event, document_request, or proposal when no partner has ever been connected.
    const { rows: grantRows } = await sql<{
      id: string;
      client_id: string;
      client_name: string;
      is_active: boolean;
    }>`
      SELECT
        id,
        client_id,
        client_name,
        (revoked_at IS NULL AND (expires_at IS NULL OR expires_at > pg_catalog.now())) AS is_active
      FROM ludy_kernel.partner_grant
      WHERE org_id = ${ctx.orgId}::uuid
      ORDER BY created_at DESC, id DESC
      LIMIT 200
    `.execute(ctx.trx);

    if (grantRows.length === 0) {
      return {
        hasPartnerGrants: false,
        activeGrantCount: 0,
        documentRequests: [],
        proposals: [],
      };
    }

    const activeGrantCount = grantRows.filter((g) => g.is_active).length;
    const grantNameById = new Map<string, string>();
    const grantNameByClientId = new Map<string, string>();
    for (const g of grantRows) {
      grantNameById.set(g.id, g.client_name);
      if (!grantNameByClientId.has(g.client_id)) {
        grantNameByClientId.set(g.client_id, g.client_name);
      }
    }

    const legalEntityId = input.legalEntityId ? await resolveLegalEntity(ctx, input.legalEntityId) : null;
    const currency = await orgBookCurrency(ctx);
    const today = vietnamToday();

    // 1. Open partner-originated document requests for this org (respecting le_scope RLS),
    //    filtering by partner origin in SQL before ORDER BY ... LIMIT so internal requests
    //    cannot crowd out partner requests. Bounding audit_event.occurred_at around dr.created_at
    //    uses audit_event_time_idx (org_id, occurred_at DESC) without scanning old history.
    const { rows: partnerReqRows } = await sql<{
      id: string;
      legal_entity_id: string;
      status: DocumentRequestStatus;
      recipient_name: string;
      due_date: string;
      note: string | null;
      general_file_count: number;
      created_at: Date;
      updated_at: Date;
      partner_grant_id: string | null;
    }>`
      SELECT
        dr.id,
        dr.legal_entity_id,
        dr.status,
        dr.recipient_name,
        pg_catalog.to_char(dr.due_date, 'YYYY-MM-DD') AS due_date,
        dr.note,
        COALESCE(pg_catalog.cardinality(dr.general_file_ids), 0)::int AS general_file_count,
        dr.created_at,
        dr.updated_at,
        origin.partner_grant_id
      FROM ludy_finance.document_request dr
      JOIN LATERAL (
        SELECT
          CASE
            WHEN (ae.detail ->> 'partner_grant_id') ~* '^[0-9a-f-]{36}$' THEN ae.detail ->> 'partner_grant_id'
            ELSE NULL
          END AS partner_grant_id
        FROM ludy_kernel.audit_event ae
        WHERE ae.org_id = dr.org_id
          AND ae.occurred_at >= dr.created_at - interval '5 minutes'
          AND ae.occurred_at <= dr.created_at + interval '5 minutes'
          AND ae.command = 'finance.partner.document_request.create'
          AND ae.outcome = 'ok'
          AND (ae.detail ->> 'document_request_id') = dr.id::text
        ORDER BY ae.occurred_at DESC, ae.id DESC
        LIMIT 1
      ) origin ON true
      WHERE dr.org_id = ${ctx.orgId}::uuid
        AND dr.status IN ('draft', 'sent', 'partially_received')
        AND (${legalEntityId}::uuid IS NULL OR dr.legal_entity_id = ${legalEntityId}::uuid)
      ORDER BY dr.due_date ASC, dr.created_at DESC, dr.id DESC
      LIMIT ${input.limit}
    `.execute(ctx.trx);

    const documentRequests: PartnerInboxDocumentRequest[] = [];
    if (partnerReqRows.length > 0) {
      const partnerReqIds = partnerReqRows.map((r) => r.id);
      const { rows: itemRows } = await sql<{
        id: string;
        request_id: string;
        bank_line_id: string;
        status: DocumentRequestItemStatus;
        received_file_count: number;
        bank_account: string;
        value_date: string;
        amount: string;
        description: string;
      }>`
        SELECT
          item.id,
          item.request_id,
          item.bank_line_id,
          item.status,
          COALESCE(pg_catalog.cardinality(item.received_file_ids), 0)::int AS received_file_count,
          bl.bank_account,
          pg_catalog.to_char(bl.value_date, 'YYYY-MM-DD') AS value_date,
          bl.amount::text AS amount,
          bl.description
        FROM ludy_finance.document_request_item item
        JOIN ludy_finance.bank_line bl
          ON bl.org_id = item.org_id AND bl.id = item.bank_line_id
        WHERE item.org_id = ${ctx.orgId}::uuid
          AND item.request_id = ANY(${partnerReqIds}::uuid[])
        ORDER BY bl.value_date ASC, item.id ASC
      `.execute(ctx.trx);

      const itemsByReq = new Map<string, PartnerInboxDocumentRequestItem[]>();
      for (const item of itemRows) {
        const list = itemsByReq.get(item.request_id) ?? [];
        list.push({
          id: item.id,
          bankLineId: item.bank_line_id,
          status: item.status,
          receivedFileCount: Number(item.received_file_count),
          bankAccount: item.bank_account,
          valueDate: item.value_date,
          amount: formatMoney(item.amount),
          currency,
          description: item.description,
        });
        itemsByReq.set(item.request_id, list);
      }

      for (const req of partnerReqRows) {
        const partnerGrantId = req.partner_grant_id ?? null;
        const items = itemsByReq.get(req.id) ?? [];
        const openItemCount = items.filter((i) => i.status === 'pending').length;
        const receivedItemCount = items.filter((i) => i.status === 'received' || i.status === 'matched').length;
        documentRequests.push({
          id: req.id,
          legalEntityId: req.legal_entity_id,
          status: req.status,
          partnerGrantId,
          partnerName: partnerGrantId ? (grantNameById.get(partnerGrantId) ?? null) : null,
          recipientName: req.recipient_name,
          dueDate: req.due_date,
          overdue: req.due_date < today,
          note: req.note,
          openItemCount,
          receivedItemCount,
          totalItemCount: items.length,
          generalFileCount: Number(req.general_file_count),
          items,
          createdAt: toIso(req.created_at),
          updatedAt: toIso(req.updated_at),
        });
      }
    }

    // 2. Open partner-originated journal and reconciliation proposals awaiting human review/posting.
    const { rows: proposalRows } = await sql<{
      id: string;
      legal_entity_id: string | null;
      status: string;
      title: string;
      partner_kind: string | null;
      partner_grant_id: string | null;
      partner_client_id: string | null;
      payload: Record<string, unknown> | null;
      decision_note: string | null;
      created_at: Date;
      decided_at: Date | null;
    }>`
      SELECT
        p.id,
        p.legal_entity_id,
        p.status,
        p.title,
        p.request_input ->> '_partnerProposalKind' AS partner_kind,
        CASE
          WHEN (p.request_input ->> '_partnerGrantId') ~* '^[0-9a-f-]{36}$' THEN p.request_input ->> '_partnerGrantId'
          ELSE NULL
        END AS partner_grant_id,
        p.request_input ->> '_partnerClientId' AS partner_client_id,
        p.payload,
        p.decision_note,
        p.created_at,
        p.decided_at
      FROM ludy_kernel.proposal p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.status IN ('pending', 'approved')
        AND p.request_input ->> '_partnerProposalKind' IN ('journal', 'reconciliation')
        AND (${legalEntityId}::uuid IS NULL OR p.legal_entity_id = ${legalEntityId}::uuid)
        AND (
          '*' = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
          OR p.legal_entity_id IS NULL
          OR p.legal_entity_id::text = ANY ((SELECT ludy_kernel.ctx_le_scope())::text[])
        )
      ORDER BY CASE WHEN p.status = 'pending' THEN 0 ELSE 1 END, p.created_at DESC, p.id DESC
      LIMIT ${input.limit}
    `.execute(ctx.trx);

    const proposals: PartnerInboxProposal[] = proposalRows.map((row) => {
      const kind: PartnerProposalKind = row.partner_kind === 'reconciliation' ? 'reconciliation' : 'journal';
      const payload = row.payload ?? {};
      const rawCurrency = typeof payload.currency === 'string' ? payload.currency : currency;
      const rawAmount =
        typeof payload.total === 'string'
          ? payload.total
          : typeof payload.matchedAmount === 'string'
            ? payload.matchedAmount
            : '0';
      const partnerName =
        (row.partner_grant_id ? grantNameById.get(row.partner_grant_id) : undefined) ??
        (row.partner_client_id ? grantNameByClientId.get(row.partner_client_id) : undefined) ??
        null;
      return {
        id: row.id,
        kind,
        status: mapProposalStatus(row.status),
        legalEntityId: row.legal_entity_id,
        partnerGrantId: row.partner_grant_id,
        partnerName,
        summary: row.title,
        currency: /^[A-Z]{3}$/.test(rawCurrency) ? rawCurrency : currency,
        totalAmount: formatMoney(rawAmount),
        reviewerNote: row.decision_note,
        createdAt: toIso(row.created_at),
        decidedAt: row.decided_at ? toIso(row.decided_at) : null,
      };
    });

    return {
      hasPartnerGrants: true,
      activeGrantCount,
      documentRequests,
      proposals,
    };
  },
});

export const financePartnerDocumentRequestFulfill = defineCommand({
  name: 'finance.partner.document_request.fulfill',
  input: zPartnerDocumentRequestFulfillInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: FINANCE_MEMBERS,
  handler: async (ctx, input): Promise<PartnerDocumentRequestFulfillResult> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp || ctx.actor.partner) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên tổ chức mới tải lên chứng từ cho yêu cầu đối tác');
    }

    const req = await ctx.trx
      .selectFrom('ludy_finance.document_request')
      .select(['id', 'legal_entity_id', 'status', 'general_file_ids', 'upload_count', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.requestId)
      .forUpdate()
      .executeTakeFirst();

    if (!req) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy yêu cầu chứng từ');
    }

    const { rows: partnerOriginRows } = await sql<{ found: boolean }>`
      SELECT true AS found
      FROM ludy_kernel.audit_event ae
      WHERE ae.org_id = ${ctx.orgId}::uuid
        AND ae.occurred_at >= ${req.created_at}::timestamptz - interval '5 minutes'
        AND ae.occurred_at <= ${req.created_at}::timestamptz + interval '5 minutes'
        AND ae.command = 'finance.partner.document_request.create'
        AND ae.outcome = 'ok'
        AND (ae.detail ->> 'document_request_id') = ${req.id}::text
      LIMIT 1
    `.execute(ctx.trx);

    if (partnerOriginRows.length === 0) {
      throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy yêu cầu chứng từ từ đối tác kế toán');
    }

    const legalEntityId = await resolveLegalEntity(ctx, req.legal_entity_id);
    if (!(OPEN_REQUEST_STATUSES as readonly string[]).includes(req.status)) {
      throw new DomainError('DOCUMENT_REQUEST_CLOSED', 409, 'Yêu cầu chứng từ này đã hoàn tất hoặc bị hủy');
    }

    const file = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'source', 'upload_entity_id', 'original_deleted_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.fileId)
      .executeTakeFirst();

    if (
      !file ||
      file.original_deleted_at !== null ||
      !['upload', 'email', 'social', 'expense_receipt'].includes(file.source) ||
      (file.upload_entity_id !== null && file.upload_entity_id !== legalEntityId)
    ) {
      throw new DomainError('FILE_NOT_FOUND', 404, 'Không tìm thấy tệp chứng từ hợp lệ trong pháp nhân đang chọn');
    }

    if (file.source === 'expense_receipt') {
      const promotedExtraction = await ctx.trx
        .selectFrom('ludy_kernel.extraction')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('file_id', '=', file.id)
        .limit(1)
        .executeTakeFirst();
      const promotedActivity = promotedExtraction
        ? promotedExtraction
        : await ctx.trx
            .selectFrom('ludy_kernel.activity')
            .select('id')
            .where('org_id', '=', ctx.orgId)
            .where('record_type', '=', 'kernel.file')
            .where('record_id', '=', file.id)
            .where('kind', '=', 'file.received')
            .limit(1)
            .executeTakeFirst();
      if (!promotedActivity) {
        throw new DomainError('FILE_NOT_FOUND', 404, 'Không tìm thấy tệp chứng từ hợp lệ trong pháp nhân đang chọn');
      }
    }

    const now = ctx.now;
    let alreadyAttached = false;
    let itemId: string | null = null;
    let itemStatus: DocumentRequestItemStatus | null = null;

    if (input.itemId) {
      const item = await ctx.trx
        .selectFrom('ludy_finance.document_request_item')
        .select(['id', 'status', 'received_file_ids', 'received_at'])
        .where('org_id', '=', ctx.orgId)
        .where('request_id', '=', req.id)
        .where('id', '=', input.itemId)
        .forUpdate()
        .executeTakeFirst();

      if (!item) {
        throw new DomainError('DOCUMENT_REQUEST_ITEM_INVALID', 404, 'Không tìm thấy dòng sao kê thuộc yêu cầu chứng từ');
      }
      if (item.status !== 'pending' && item.status !== 'received') {
        throw new DomainError('DOCUMENT_REQUEST_ITEM_CLOSED', 409, 'Dòng sao kê này đã được đối soát hoặc miễn chứng từ');
      }

      const existingIds = Array.isArray(item.received_file_ids) ? item.received_file_ids : [];
      alreadyAttached = existingIds.includes(file.id);
      const nextFileIds = alreadyAttached ? existingIds : [...existingIds, file.id];
      const nextItemStatus: DocumentRequestItemStatus = 'received';

      await ctx.trx
        .updateTable('ludy_finance.document_request_item')
        .set({
          received_file_ids: nextFileIds,
          status: nextItemStatus,
          received_at: item.received_at ?? now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', item.id)
        .execute();

      itemId = item.id;
      itemStatus = nextItemStatus;
    } else {
      const existingGeneral = Array.isArray(req.general_file_ids) ? req.general_file_ids : [];
      alreadyAttached = existingGeneral.includes(file.id);
      if (!alreadyAttached) {
        await ctx.trx
          .updateTable('ludy_finance.document_request')
          .set({
            general_file_ids: [...existingGeneral, file.id],
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', req.id)
          .execute();
      }
    }

    const nextRequestStatus: DocumentRequestStatus =
      req.status === 'draft' || req.status === 'sent' ? 'partially_received' : (req.status as DocumentRequestStatus);

    // Leave upload_count untouched: it enforces the public-link max_uploads cap for external uploaders.
    await ctx.trx
      .updateTable('ludy_finance.document_request')
      .set({
        status: nextRequestStatus,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', req.id)
      .execute();

    ctx.audit({
      request_id: req.id,
      item_id: itemId,
      file_id: file.id,
      legal_entity_id: legalEntityId,
      already_attached: alreadyAttached,
    });

    return {
      requestId: req.id,
      itemId,
      fileId: file.id,
      requestStatus: nextRequestStatus,
      itemStatus,
      alreadyAttached,
    };
  },
});

export const financePartnerQueries = [financePartnerAuditList, financePartnerInbox];
export const financePartnerCommands = [financePartnerDocumentRequestFulfill];
