// SPDX-License-Identifier: AGPL-3.0-only
// Vendor-neutral External Accountant Period Review and Query Hub (Wave 25-6, issue #12905).
// Commands and queries through Runtime.execute() (R1 internal, entity-scoped):
// - finance.period_review.summary
// - finance.period_review.query_create
// - finance.period_review.query_reply
// - finance.period_review.query_resolve
// - finance.period_review.signoff_set (allowed for external_accountant, owner, admin,
//   finance.chief_accountant, finance.entity_chief_accountant)
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  vietnamMonth,
  vietnamToday,
  zPeriodReviewQueryCreateInput,
  zPeriodReviewQueryReplyInput,
  zPeriodReviewQueryResolveInput,
  zPeriodReviewSignoffSetInput,
  zPeriodReviewSummaryInput,
  type PeriodReviewQueryRow,
  type PeriodReviewReplyContract,
  type PeriodReviewSignoffView,
  type PeriodReviewSummaryOut,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { financeBooksHealthSummary } from './books-health.ts';
import { notFeedRemovedBankLine } from './bank-open-line.ts';
import { orgLocale } from './book-currency.ts';
import { monthBounds } from './domain/month-close.ts';
import { legalEntityError, resolveLegalEntity } from './legal-entity.ts';
import { financeTaxRiskAuditPeriod } from './tax-risk-audit.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MAX_QUERIES_RETURNED = 200;
const MAX_REPLIES_PER_QUERY = 50;
const MAX_RECENT_LINKS = 30;

const pgCode = (error: unknown) => (error as { code?: string } | null)?.code;
const pgMessage = (error: unknown) => (error as { message?: string } | null)?.message ?? '';

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function toIsoStringOrNull(value: Date | string | null | undefined): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function parseReplies(raw: unknown): PeriodReviewReplyContract[] {
  if (!Array.isArray(raw)) return [];
  const out: PeriodReviewReplyContract[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (
      typeof obj.id === 'string' &&
      typeof obj.authorUserId === 'string' &&
      typeof obj.authorRole === 'string' &&
      typeof obj.body === 'string' &&
      typeof obj.createdAt === 'string'
    ) {
      out.push({
        id: obj.id,
        authorUserId: obj.authorUserId,
        authorRole: obj.authorRole,
        body: obj.body,
        createdAt: obj.createdAt,
      });
    }
  }
  return out;
}

type ReviewStanding = {
  canWriteQueries: boolean;
  canSignOff: boolean;
  effectiveRole: string;
};

async function resolveReviewStanding(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role'>,
  legalEntityId: string,
): Promise<ReviewStanding> {
  if (ctx.actor.type !== 'user') {
    return { canWriteQueries: false, canSignOff: false, effectiveRole: ctx.actor.type };
  }
  if (ctx.role === 'owner' || ctx.role === 'admin') {
    return { canWriteQueries: true, canSignOff: true, effectiveRole: ctx.role };
  }

  const assignments = await ctx.trx
    .selectFrom('ludy_kernel.role_assignment')
    .select(['role_key', 'legal_entity_id'])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', ctx.actor.userId)
    .execute();

  let hasChiefAccountant = false;
  let hasEntityChiefAccountant = false;
  let hasExternalAccountant = false;

  const isViewer = ctx.role === 'viewer';
  for (const row of assignments) {
    if (!isViewer && row.role_key === 'finance.chief_accountant' && row.legal_entity_id === null) {
      hasChiefAccountant = true;
    } else if (
      !isViewer &&
      row.role_key === 'finance.entity_chief_accountant' &&
      (row.legal_entity_id === null || row.legal_entity_id === legalEntityId)
    ) {
      hasEntityChiefAccountant = true;
    } else if (
      row.role_key === 'external_accountant' &&
      (row.legal_entity_id === null || row.legal_entity_id === legalEntityId)
    ) {
      hasExternalAccountant = true;
    }
  }

  const canSignOff = hasChiefAccountant || hasEntityChiefAccountant || hasExternalAccountant;
  const canWriteQueries = ctx.role === 'member' || canSignOff;
  const effectiveRole = hasChiefAccountant
    ? 'finance.chief_accountant'
    : hasEntityChiefAccountant
      ? 'finance.entity_chief_accountant'
      : hasExternalAccountant
        ? 'external_accountant'
        : ctx.role ?? 'viewer';

  return { canWriteQueries, canSignOff, effectiveRole };
}

function mapQueryRow(row: {
  id: string;
  legal_entity_id: string;
  period_ym: string;
  voucher_id: string | null;
  bank_line_id: string | null;
  status: 'open' | 'answered' | 'resolved';
  subject: string;
  question: string | null;
  replies: unknown;
  created_by: string;
  created_at: Date | string;
  updated_at: Date | string;
  resolved_by: string | null;
  resolved_at: Date | string | null;
}): PeriodReviewQueryRow {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    periodYm: row.period_ym,
    voucherId: row.voucher_id,
    bankLineId: row.bank_line_id,
    status: row.status,
    subject: row.subject,
    question: row.question,
    replies: parseReplies(row.replies),
    createdBy: row.created_by,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    resolvedBy: row.resolved_by,
    resolvedAt: toIsoStringOrNull(row.resolved_at),
  };
}

function mapSignoffRow(row: {
  id: string;
  legal_entity_id: string;
  period_ym: string;
  status: 'in_review' | 'needs_changes' | 'ready_for_filing';
  reviewer_user_id: string;
  reviewer_role: string | null;
  notes: string | null;
  signed_at: Date | string;
  updated_at: Date | string;
}): PeriodReviewSignoffView {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    periodYm: row.period_ym,
    status: row.status,
    reviewerUserId: row.reviewer_user_id,
    reviewerRole: row.reviewer_role,
    notes: row.notes,
    signedAt: toIsoString(row.signed_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

async function verifyLinkedRecords(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  voucherId: string | null | undefined,
  bankLineId: string | null | undefined,
): Promise<void> {
  if (bankLineId) {
    const line = await ctx.trx
      .selectFrom('ludy_finance.bank_line as l')
      .select('l.id')
      .where('l.org_id', '=', ctx.orgId)
      .where('l.legal_entity_id', '=', legalEntityId)
      .where('l.id', '=', bankLineId)
      .where(notFeedRemovedBankLine('l'))
      .executeTakeFirst();
    if (!line) {
      throw new DomainError(
        'PERIOD_REVIEW_LINK_INVALID',
        422,
        'Dòng sao kê không tồn tại hoặc không thuộc pháp nhân đang chọn',
      );
    }
  }
  if (voucherId) {
    const [je, cv, jv] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_finance.journal_entry')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('id', '=', voucherId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_finance.cash_voucher')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('id', '=', voucherId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_finance.journal_voucher')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('id', '=', voucherId)
        .executeTakeFirst(),
    ]);
    if (!je && !cv && !jv) {
      throw new DomainError(
        'PERIOD_REVIEW_LINK_INVALID',
        422,
        'Chứng từ không tồn tại hoặc không thuộc pháp nhân đang chọn',
      );
    }
  }
}

export const periodReviewSummary = defineQuery({
  name: 'finance.period_review.summary',
  input: zPeriodReviewSummaryInput,
  access: ALL,
  async handler(ctx, input): Promise<PeriodReviewSummaryOut> {
    const periodYm = input.periodYm ?? vietnamMonth();
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const { localizationPack, baseCurrency: bookCurrency } = await orgLocale(ctx);
    const isGlobal = localizationPack === 'global';
    const locale: 'en' | 'vi' = input.locale ?? (isGlobal ? 'en' : 'vi');
    const bounds = monthBounds(periodYm);
    const today = vietnamToday();

    const [
      standing,
      booksHealth,
      taxRiskAudit,
      docReqSummaryRows,
      queryCountRows,
      queryRows,
      signoffRow,
      recentVouchers,
      recentBankLines,
    ] = await Promise.all([
        resolveReviewStanding(ctx, legalEntityId),
        financeBooksHealthSummary.handler(ctx, { month: periodYm, legalEntityId, locale }),
        isGlobal
          ? Promise.resolve(null)
          : financeTaxRiskAuditPeriod(ctx, { legalEntityId, month: periodYm }),
        sql<{
          total: string;
          open_count: string;
          overdue_count: string;
          completed_count: string;
        }>`
          SELECT
            pg_catalog.count(*)::text AS total,
            pg_catalog.count(*) FILTER (WHERE status IN ('draft', 'sent', 'partially_received'))::text AS open_count,
            pg_catalog.count(*) FILTER (
              WHERE status IN ('draft', 'sent', 'partially_received')
                AND due_date < ${today}::date
            )::text AS overdue_count,
            pg_catalog.count(*) FILTER (WHERE status = 'completed')::text AS completed_count
          FROM ludy_finance.document_request
          WHERE org_id = ${ctx.orgId}::uuid
            AND legal_entity_id = ${legalEntityId}::uuid
        `.execute(ctx.trx),
        sql<{
          open_count: string;
          answered_count: string;
          resolved_count: string;
          total_count: string;
        }>`
          SELECT
            pg_catalog.count(*) FILTER (WHERE status = 'open')::text AS open_count,
            pg_catalog.count(*) FILTER (WHERE status = 'answered')::text AS answered_count,
            pg_catalog.count(*) FILTER (WHERE status = 'resolved')::text AS resolved_count,
            pg_catalog.count(*)::text AS total_count
          FROM ludy_finance.period_review_query
          WHERE org_id = ${ctx.orgId}::uuid
            AND legal_entity_id = ${legalEntityId}::uuid
            AND period_ym = ${periodYm}
        `.execute(ctx.trx),
        ctx.trx
          .selectFrom('ludy_finance.period_review_query')
          .selectAll()
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('period_ym', '=', periodYm)
          .orderBy(sql`CASE WHEN status = 'open' THEN 0 WHEN status = 'answered' THEN 1 ELSE 2 END`, 'asc')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(MAX_QUERIES_RETURNED)
          .execute(),
        ctx.trx
          .selectFrom('ludy_finance.period_review_signoff')
          .selectAll()
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('period_ym', '=', periodYm)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_finance.journal_entry')
          .select(['id', 'entry_date', 'description', 'source_type'])
          .where('org_id', '=', ctx.orgId)
          .where('legal_entity_id', '=', legalEntityId)
          .where('entry_date', '>=', bounds.from)
          .where('entry_date', '<=', bounds.last)
          .orderBy('entry_date', 'desc')
          .orderBy('id', 'desc')
          .limit(MAX_RECENT_LINKS)
          .execute(),
        ctx.trx
          .selectFrom('ludy_finance.bank_line as l')
          .select(['l.id', 'l.value_date', 'l.description', 'l.amount'])
          .where('l.org_id', '=', ctx.orgId)
          .where('l.legal_entity_id', '=', legalEntityId)
          .where('l.value_date', '>=', bounds.from)
          .where('l.value_date', '<=', bounds.last)
          .where(notFeedRemovedBankLine('l'))
          .orderBy('l.value_date', 'desc')
          .orderBy('l.id', 'desc')
          .limit(MAX_RECENT_LINKS)
          .execute(),
      ]);

    const docStats = docReqSummaryRows.rows[0];
    const queryStats = queryCountRows.rows[0];
    const queries = queryRows.map(mapQueryRow);
    const open = Number.parseInt(queryStats?.open_count ?? '0', 10) || 0;
    const answered = Number.parseInt(queryStats?.answered_count ?? '0', 10) || 0;
    const resolved = Number.parseInt(queryStats?.resolved_count ?? '0', 10) || 0;
    const totalQueries = Number.parseInt(queryStats?.total_count ?? '0', 10) || 0;

    let hardBlockerCount = 0;
    let highCount = 0;
    let mediumCount = 0;
    let totalFindings = 0;
    if (taxRiskAudit) {
      totalFindings = taxRiskAudit.findings.length;
      for (const f of taxRiskAudit.findings) {
        if (f.hardBlocker) hardBlockerCount += 1;
        if (f.severity === 'high') highCount += 1;
        else if (f.severity === 'medium') mediumCount += 1;
      }
    }

    return {
      periodYm,
      legalEntityId,
      localizationPack,
      bookCurrency,
      canWriteQueries: standing.canWriteQueries,
      canSignOff: standing.canSignOff,
      booksHealth: {
        ...(booksHealth.hasData !== undefined ? { hasData: booksHealth.hasData } : {}),
        score: booksHealth.score,
        band: booksHealth.band,
        priorityHintText: booksHealth.priorityHint.text,
        overdueDocRequests: booksHealth.overdueCount ?? 0,
        receivedPendingReview: booksHealth.receivedPendingReview ?? 0,
      },
      taxRisk: {
        applicable: !isGlobal,
        band: taxRiskAudit ? taxRiskAudit.riskBand : null,
        hardBlockerCount,
        highCount,
        mediumCount,
        totalFindings,
      },
      documentRequests: {
        total: Number.parseInt(docStats?.total ?? '0', 10) || 0,
        openCount: Number.parseInt(docStats?.open_count ?? '0', 10) || 0,
        overdueCount: Number.parseInt(docStats?.overdue_count ?? '0', 10) || 0,
        receivedPendingReview: booksHealth.receivedPendingReview ?? 0,
        completedCount: Number.parseInt(docStats?.completed_count ?? '0', 10) || 0,
      },
      queryCounts: {
        open,
        answered,
        resolved,
        total: totalQueries,
      },
      queries,
      signoff: signoffRow ? mapSignoffRow(signoffRow) : null,
      recentVouchers: recentVouchers.map((v) => ({
        id: v.id,
        entryDate: v.entry_date,
        description: v.description,
        sourceType: v.source_type,
      })),
      recentBankLines: recentBankLines.map((b) => ({
        id: b.id,
        valueDate: b.value_date,
        description: b.description,
        amount: b.amount,
      })),
    };
  },
});

export const periodReviewQueryCreate = defineCommand({
  name: 'finance.period_review.query_create',
  input: zPeriodReviewQueryCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL,
  async handler(ctx, input): Promise<PeriodReviewQueryRow> {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới có thể tạo câu hỏi soát xét');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const standing = await resolveReviewStanding(ctx, legalEntityId);
    if (!standing.canWriteQueries) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền tạo câu hỏi soát xét kỳ kế toán');
    }

    await verifyLinkedRecords(ctx, legalEntityId, input.voucherId, input.bankLineId);

    try {
      const inserted = await ctx.trx
        .insertInto('ludy_finance.period_review_query')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: legalEntityId,
          period_ym: input.periodYm,
          voucher_id: input.voucherId ?? null,
          bank_line_id: input.bankLineId ?? null,
          status: 'open',
          subject: input.subject,
          question: input.question ?? null,
          replies: '[]',
          created_by: ctx.actor.userId,
          resolved_by: null,
          resolved_at: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      ctx.audit({
        queryId: inserted.id,
        legalEntityId,
        periodYm: input.periodYm,
        hasVoucher: Boolean(input.voucherId),
        hasBankLine: Boolean(input.bankLineId),
      });

      return mapQueryRow(inserted);
    } catch (error) {
      const leErr = legalEntityError(error);
      if (leErr) throw leErr;
      if (pgCode(error) === '23514' && pgMessage(error).includes('PERIOD_REVIEW_BANK_LINE_ENTITY_MISMATCH')) {
        throw new DomainError(
          'PERIOD_REVIEW_LINK_INVALID',
          422,
          'Dòng sao kê không thuộc pháp nhân đang chọn',
        );
      }
      throw error;
    }
  },
});

export const periodReviewQueryReply = defineCommand({
  name: 'finance.period_review.query_reply',
  input: zPeriodReviewQueryReplyInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL,
  async handler(ctx, input): Promise<PeriodReviewQueryRow> {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới có thể phản hồi câu hỏi soát xét');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_finance.period_review_query')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.queryId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('not_found', 404, 'Câu hỏi soát xét không tồn tại');
    }
    if (input.legalEntityId && existing.legal_entity_id !== input.legalEntityId) {
      throw new DomainError('LEGAL_ENTITY_NOT_ALLOWED', 403, 'Câu hỏi soát xét thuộc pháp nhân khác');
    }

    const standing = await resolveReviewStanding(ctx, existing.legal_entity_id);
    if (!standing.canWriteQueries) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền phản hồi câu hỏi soát xét');
    }
    if (existing.status === 'resolved') {
      throw new DomainError('PERIOD_REVIEW_QUERY_RESOLVED', 409, 'Câu hỏi đã được đóng; hãy mở lại trước khi phản hồi');
    }

    const currentReplies = parseReplies(existing.replies);
    if (currentReplies.length >= MAX_REPLIES_PER_QUERY) {
      throw new DomainError('PERIOD_REVIEW_REPLY_LIMIT', 422, 'Đã đạt giới hạn 50 phản hồi cho mỗi câu hỏi');
    }

    const now = new Date();
    const nextReplies: PeriodReviewReplyContract[] = [
      ...currentReplies,
      {
        id: randomUUID(),
        authorUserId: ctx.actor.userId,
        authorRole: standing.effectiveRole,
        body: input.body,
        createdAt: now.toISOString(),
      },
    ];

    const nextStatus = ctx.actor.userId === existing.created_by ? 'open' : 'answered';
    const updated = await ctx.trx
      .updateTable('ludy_finance.period_review_query')
      .set({
        status: nextStatus,
        replies: JSON.stringify(nextReplies),
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      queryId: existing.id,
      legalEntityId: existing.legal_entity_id,
      periodYm: existing.period_ym,
      replyCount: nextReplies.length,
    });

    return mapQueryRow(updated);
  },
});

export const periodReviewQueryResolve = defineCommand({
  name: 'finance.period_review.query_resolve',
  input: zPeriodReviewQueryResolveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL,
  async handler(ctx, input): Promise<PeriodReviewQueryRow> {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên mới có thể cập nhật trạng thái câu hỏi soát xét');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_finance.period_review_query')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.queryId)
      .forUpdate()
      .executeTakeFirst();

    if (!existing) {
      throw new DomainError('not_found', 404, 'Câu hỏi soát xét không tồn tại');
    }
    if (input.legalEntityId && existing.legal_entity_id !== input.legalEntityId) {
      throw new DomainError('LEGAL_ENTITY_NOT_ALLOWED', 403, 'Câu hỏi soát xét thuộc pháp nhân khác');
    }

    const standing = await resolveReviewStanding(ctx, existing.legal_entity_id);
    if (!standing.canWriteQueries) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền đóng hoặc mở lại câu hỏi soát xét');
    }

    const now = new Date();
    const reopen = input.reopen === true;
    const nextStatus = reopen ? 'open' : 'resolved';

    const updated = await ctx.trx
      .updateTable('ludy_finance.period_review_query')
      .set({
        status: nextStatus,
        resolved_by: reopen ? null : ctx.actor.userId,
        resolved_at: reopen ? null : now,
        updated_at: now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      queryId: existing.id,
      legalEntityId: existing.legal_entity_id,
      periodYm: existing.period_ym,
      status: nextStatus,
    });

    return mapQueryRow(updated);
  },
});

export const periodReviewSignoffSet = defineCommand({
  name: 'finance.period_review.signoff_set',
  input: zPeriodReviewSignoffSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL,
  async handler(ctx, input): Promise<PeriodReviewSignoffView> {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng có quyền soát xét mới được xác nhận kỳ kế toán');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const standing = await resolveReviewStanding(ctx, legalEntityId);
    if (!standing.canSignOff) {
      throw new DomainError(
        'FORBIDDEN',
        403,
        'Chỉ kế toán dịch vụ, kế toán trưởng, chủ sở hữu hoặc quản trị viên mới có quyền xác nhận soát xét kỳ',
      );
    }

    const reviewerUserId = ctx.actor.userId;
    const now = new Date();
    const normalizedNotes = input.notes && input.notes.trim().length > 0 ? input.notes.trim() : null;

    const upserted = await ctx.trx
      .insertInto('ludy_finance.period_review_signoff')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        period_ym: input.periodYm,
        status: input.status,
        reviewer_user_id: reviewerUserId,
        reviewer_role: standing.effectiveRole,
        notes: normalizedNotes,
        signed_at: now,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'legal_entity_id', 'period_ym']).doUpdateSet({
          status: input.status,
          reviewer_user_id: reviewerUserId,
          reviewer_role: standing.effectiveRole,
          notes: normalizedNotes,
          signed_at: now,
          updated_at: now,
        }),
      )
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      signoffId: upserted.id,
      legalEntityId,
      periodYm: input.periodYm,
      status: input.status,
      reviewerRole: standing.effectiveRole,
    });

    return mapSignoffRow(upserted);
  },
});

export const periodReviewCommands = [
  periodReviewQueryCreate,
  periodReviewQueryReply,
  periodReviewQueryResolve,
  periodReviewSignoffSet,
];

export const periodReviewQueries = [periodReviewSummary];
