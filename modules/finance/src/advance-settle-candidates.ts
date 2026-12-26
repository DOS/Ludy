// SPDX-License-Identifier: AGPL-3.0-only
// Read-only candidate purchase documents for settling a staff advance (account 141, #6927 slice 2).
// - Runs in a short read-only transaction and closes immediately so the out-of-transaction AI call in
//   apps/kernel/src/finance-advance-settle-ai.ts never holds a database connection open.
// - Uses only finance and kernel tables scoped by org_id (and legal_entity_id), never HR tables.
// - Resolves the employee's canonical party (handling duplicates), computes open 141 balance + FIFO oldest unsettled date,
//   maps party email(s) to accepted org members via ludy_kernel.member_invite + tenant_member, and returns eligible posted,
//   non-voided, non-supplier-paid VND purchase documents dated on/after oldestDate with total <= openBalance.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  ADVANCE_SETTLE_CANDIDATES_MAX,
  isInternationalRegime,
  zAdvanceSettleCandidates,
  zAdvanceSettleCandidatesInput,
  type AccountingRegime,
  type AdvanceSettleCandidate,
  type AdvanceSettleCandidates,
  type AdvanceSettleCandidatesInput,
  zAdvanceSettlePrepareInput,
  type AdvanceSettlePrepareInput,
  type JournalVoucherRequest,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { assertBookAmount, orgBookCurrency } from './book-currency.ts';
import { accountFor } from './domain/account-map.ts';
import { classifyAdvanceMatchReason, compactAdvanceSummary } from './domain/advance-settle.ts';
import { canonical } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const SETTLERS: readonly MemberRole[] = ['owner', 'admin', 'member'];

const usersOnly = () => new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới xem chứng từ quyết toán tạm ứng');
const partyNotFound = () => new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy đối tượng tạm ứng');

export interface AdvanceSettlementAccounts {
  readonly advance: string;
  readonly payable: string;
  readonly cash: string;
}

export function advanceSettlementAccountsForRegime(regime: AccountingRegime): AdvanceSettlementAccounts {
  return {
    advance: accountFor(regime, 'employee_advances'),
    payable: accountFor(regime, 'accounts_payable'),
    cash: accountFor(regime, 'cash_on_hand'),
  };
}

export async function advanceSettleCandidates(ctx: QueryContext, input: AdvanceSettleCandidatesInput): Promise<AdvanceSettleCandidates> {
  if (ctx.actor.type !== 'user') throw usersOnly();
  const bookCurrency = await orgBookCurrency(ctx);
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const today = await databaseToday(ctx.trx);
  const asOf = input.asOf !== undefined && input.asOf < today ? input.asOf : today;
  const { regime } = await effectiveBooksRegime(ctx, entity, asOf);
  const { advance: advanceAccount } = advanceSettlementAccountsForRegime(regime);

  // Resolve input party to its canonical kept party within this org.
  const partyRow = await ctx.trx
    .selectFrom('ludy_kernel.party as p')
    .leftJoin('ludy_kernel.party as k', (join) => join.onRef('k.org_id', '=', 'p.org_id').onRef('k.id', '=', 'p.duplicate_of'))
    .select([
      sql<string>`coalesce(p.duplicate_of, p.id)`.as('kept_id'),
      sql<string>`coalesce(k.name, p.name)`.as('kept_name'),
    ])
    .where('p.org_id', '=', ctx.orgId)
    .where('p.id', '=', input.partyId)
    .executeTakeFirst();
  if (!partyRow) throw partyNotFound();

  const keptPartyId = partyRow.kept_id;
  const partyName = partyRow.kept_name.slice(0, 300);

  // Open employee advance balance for this canonical person in this entity through asOf.
  const partyGroupIds = sql`SELECT pg.id FROM ludy_kernel.party pg WHERE pg.org_id = ${ctx.orgId}::uuid AND (pg.id = ${keptPartyId}::uuid OR pg.duplicate_of = ${keptPartyId}::uuid)`;
  const balRes = await sql<{ balance: string | null }>`
    SELECT sum(l.debit) - sum(l.credit) AS balance
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${entity}::uuid
      AND ${prefixConditionSql(sql.ref('l.account_code'), advanceAccount)}
      AND j.entry_date <= ${asOf}::date
      AND l.party_id IN (${partyGroupIds})`.execute(ctx.trx);
  const rawBalance: InstanceType<typeof Decimal> = new Decimal(balRes.rows[0]?.balance ?? '0');
  if (!rawBalance.greaterThan(0)) {
    return zAdvanceSettleCandidates.parse({
      asOf,
      legalEntityId: entity,
      partyId: keptPartyId,
      partyName,
      openBalance: '0',
      oldestDate: null,
      candidates: [],
      truncated: false,
    });
  }
  const openBalance = canonical(rawBalance);

  // FIFO oldest unsettled advance date, matching finance.advance.list exactly.
  const oldestRes = await sql<{ oldest: string | null }>`
    SELECT pg_catalog.min(s.entry_date)::text AS oldest
    FROM (
      SELECT j.entry_date, l.debit,
        sum(l.debit) OVER (ORDER BY j.entry_date, j.id, l.line_no) AS cum_debit,
        sum(l.credit) OVER () AS total_credit
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${entity}::uuid
        AND ${prefixConditionSql(sql.ref('l.account_code'), advanceAccount)}
        AND j.entry_date <= ${asOf}::date
        AND l.party_id IN (${partyGroupIds})
        AND j.reverses_entry_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = j.org_id AND r.reverses_entry_id = j.id AND r.entry_date <= ${asOf}::date
        )
    ) s
    WHERE s.debit > 0 AND s.cum_debit > s.total_credit`.execute(ctx.trx);
  const oldestDate = oldestRes.rows[0]?.oldest ?? null;

  // Map non-empty emails on the employee's party group to accepted org members (strictly org_id-scoped, no HR tables).
  const memberRes = await sql<{ user_id: string }>`
    SELECT DISTINCT m.user_id::text AS user_id
    FROM ludy_kernel.party pg
    JOIN ludy_kernel.member_invite mi
      ON mi.org_id = pg.org_id
     AND mi.status = 'accepted'
     AND mi.accepted_by IS NOT NULL
     AND pg_catalog.lower(pg_catalog.btrim(mi.email)) = pg_catalog.lower(pg_catalog.btrim(pg.email))
    JOIN ludy_kernel.tenant_member m
      ON m.org_id = mi.org_id
     AND m.user_id = mi.accepted_by
    WHERE pg.org_id = ${ctx.orgId}::uuid
      AND (pg.id = ${keptPartyId}::uuid OR pg.duplicate_of = ${keptPartyId}::uuid)
      AND pg.email IS NOT NULL
      AND pg_catalog.btrim(pg.email) <> ''`.execute(ctx.trx);
  const matchedUserIds = memberRes.rows.map((r) => r.user_id);

  // Eligible posted, non-voided, non-supplier-paid VND purchase documents matching the employee by named party,
  // file uploader, or document creator, dated on/after oldestDate (when known), with single total <= openBalance.
  const dateFilter = oldestDate !== null ? sql`AND d.invoice_date >= ${oldestDate}::date` : sql``;
  const userMatchSql =
    matchedUserIds.length > 0
      ? sql`OR f.created_by = ANY(${sql.val(matchedUserIds)}::uuid[]) OR d.created_by = ANY(${sql.val(matchedUserIds)}::uuid[])`
      : sql``;
  const uploaderFlagSql =
    matchedUserIds.length > 0 ? sql`(f.created_by IS NOT NULL AND f.created_by = ANY(${sql.val(matchedUserIds)}::uuid[]))` : sql`false`;
  const creatorFlagSql =
    matchedUserIds.length > 0 ? sql`(d.created_by IS NOT NULL AND d.created_by = ANY(${sql.val(matchedUserIds)}::uuid[]))` : sql`false`;

  const docRes = await sql<{
    document_id: string;
    invoice_series: string;
    invoice_number: string;
    invoice_date: string;
    supplier_party_id: string;
    supplier_name: string;
    total: string;
    named_party: boolean;
    uploader: boolean;
    creator: boolean;
    first_line: string | null;
  }>`
    SELECT
      d.id::text AS document_id,
      coalesce(d.invoice_series, '') AS invoice_series,
      d.invoice_number,
      d.invoice_date::text AS invoice_date,
      coalesce(dp.duplicate_of, d.party_id)::text AS supplier_party_id,
      coalesce(kp.name, dp.name) AS supplier_name,
      d.total::text AS total,
      (coalesce(dp.duplicate_of, d.party_id) = ${keptPartyId}::uuid) AS named_party,
      ${uploaderFlagSql} AS uploader,
      ${creatorFlagSql} AS creator,
      fl.description AS first_line
    FROM ludy_finance.purchase_document d
    JOIN ludy_kernel.party dp ON dp.org_id = d.org_id AND dp.id = d.party_id
    LEFT JOIN ludy_kernel.party kp ON kp.org_id = dp.org_id AND kp.id = dp.duplicate_of
    LEFT JOIN ludy_kernel.file f ON f.org_id = d.org_id AND f.id = d.source_file_id
    LEFT JOIN LATERAL (
      SELECT pl.description
      FROM ludy_finance.purchase_line pl
      WHERE pl.org_id = d.org_id AND pl.legal_entity_id = d.legal_entity_id AND pl.document_id = d.id
      ORDER BY pl.line_no ASC
      LIMIT 1
    ) fl ON true
    WHERE d.org_id = ${ctx.orgId}::uuid
      AND d.legal_entity_id = ${entity}::uuid
      AND d.direction = 'purchase'
      AND pg_catalog.upper(pg_catalog.btrim(d.currency)) = ${bookCurrency}
      AND d.total > 0
      AND d.total <= ${openBalance}::numeric
      AND d.invoice_date <= ${asOf}::date
      ${dateFilter}
      AND EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry e
        WHERE e.org_id = d.org_id
          AND e.legal_entity_id = d.legal_entity_id
          AND e.source_type = 'finance.purchase_document'
          AND e.source_id = d.id
          AND e.entry_date <= ${asOf}::date
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.purchase_document_void v
        WHERE v.org_id = d.org_id AND v.legal_entity_id = d.legal_entity_id AND v.document_id = d.id
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.supplier_payment sp
        WHERE sp.org_id = d.org_id
          AND sp.legal_entity_id = d.legal_entity_id
          AND sp.purchase_document_id = d.id
          AND sp.status IN ('approved', 'paid')
      )
      AND (
        coalesce(dp.duplicate_of, d.party_id) = ${keptPartyId}::uuid
        ${userMatchSql}
      )
    ORDER BY d.invoice_date ASC, d.id ASC
    LIMIT ${ADVANCE_SETTLE_CANDIDATES_MAX + 1}`.execute(ctx.trx);

  const truncated = docRes.rows.length > ADVANCE_SETTLE_CANDIDATES_MAX;
    let isOverdue = false;
  if (oldestDate) {
    const asOfMs = new Date(asOf).getTime();
    const oldestMs = new Date(oldestDate).getTime();
    const daysOpen = Math.floor((asOfMs - oldestMs) / 86400000);
    isOverdue = daysOpen > 30;
  }

  const candidates: AdvanceSettleCandidate[] = [];
  for (const r of docRes.rows.slice(0, ADVANCE_SETTLE_CANDIDATES_MAX)) {
    const matchReason = classifyAdvanceMatchReason({
      namedParty: r.named_party,
      uploader: r.uploader,
      creator: r.creator,
    });
    if (!matchReason) continue;
    candidates.push({
      documentId: r.document_id,
      invoiceSeries: r.invoice_series.slice(0, 40),
      invoiceNumber: r.invoice_number.slice(0, 80),
      invoiceDate: r.invoice_date,
      supplierPartyId: r.supplier_party_id,
      supplierName: r.supplier_name.slice(0, 300),
      total: canonical(new Decimal(r.total)),
      matchReason,
      summary: compactAdvanceSummary(r.first_line, 200),
    });
  }

  return zAdvanceSettleCandidates.parse({
    asOf,
    legalEntityId: entity,
    partyId: keptPartyId,
    partyName,
    openBalance,
    oldestDate,
    isOverdue,
    candidates,
    truncated,
  });
}

export const financeAdvanceSettleCandidatesQuery = defineQuery({
  name: 'finance.advance.settle_candidates',
  input: zAdvanceSettleCandidatesInput,
  access: SETTLERS,
  handler: (ctx, input) => advanceSettleCandidates(ctx, input),
});

export async function advanceSettlePrepare(ctx: QueryContext, input: AdvanceSettlePrepareInput): Promise<JournalVoucherRequest> {
  const bookCurrency = await orgBookCurrency(ctx);
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const today = await databaseToday(ctx.trx);
  const asOf = input.asOf !== undefined && input.asOf < today ? input.asOf : today;
  const { regime } = await effectiveBooksRegime(ctx, entity, asOf);
  const accounts = advanceSettlementAccountsForRegime(regime);

  const partyRow = await ctx.trx
    .selectFrom('ludy_kernel.party as p')
    .leftJoin('ludy_kernel.party as k', (join) => join.onRef('k.org_id', '=', 'p.org_id').onRef('k.id', '=', 'p.duplicate_of'))
    .select([
      sql<string>`coalesce(p.duplicate_of, p.id)`.as('kept_id'),
    ])
    .where('p.org_id', '=', ctx.orgId)
    .where('p.id', '=', input.partyId)
    .executeTakeFirst();
  if (!partyRow) throw partyNotFound();
  const keptPartyId = partyRow.kept_id;

  const partyGroupIds = sql`SELECT pg.id FROM ludy_kernel.party pg WHERE pg.org_id = ${ctx.orgId}::uuid AND (pg.id = ${keptPartyId}::uuid OR pg.duplicate_of = ${keptPartyId}::uuid)`;
  const balRes = await sql<{ balance: string | null }>`
    SELECT sum(l.debit) - sum(l.credit) AS balance
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${entity}::uuid
      AND ${prefixConditionSql(sql.ref('l.account_code'), accounts.advance)}
      AND j.entry_date <= ${asOf}::date
      AND l.party_id IN (${partyGroupIds})`.execute(ctx.trx);
  const rawBalance = new Decimal(balRes.rows[0]?.balance ?? '0');

  const lines: { account: string; partyId: string | null; debit: string; credit: string }[] = [];
  let totalDebit = new Decimal(0);

  if (input.selectedIds.length > 0) {
    const docs = await ctx.trx
      .selectFrom('ludy_finance.purchase_document as d')
      .leftJoin('ludy_kernel.party as p', (join) => join.onRef('p.org_id', '=', 'd.org_id').onRef('p.id', '=', 'd.party_id'))
      .select([
        'd.id',
        'd.total',
        sql<string>`coalesce(p.duplicate_of, p.id)`.as('supplier_party_id'),
      ])
      .where('d.org_id', '=', ctx.orgId)
      .where('d.legal_entity_id', '=', entity)
      .where('d.id', 'in', input.selectedIds)
      .where('d.direction', '=', 'purchase')
      .where(sql`pg_catalog.upper(pg_catalog.btrim(d.currency))`, '=', bookCurrency)
      .where('d.total', '>', '0')
      .where(sql<boolean>`EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry e
        WHERE e.org_id = d.org_id
          AND e.legal_entity_id = d.legal_entity_id
          AND e.source_type = 'finance.purchase_document'
          AND e.source_id = d.id
          AND e.entry_date <= ${asOf}::date
      )`)
      .where(sql<boolean>`NOT EXISTS (
        SELECT 1 FROM ludy_finance.purchase_document_void v
        WHERE v.org_id = d.org_id AND v.legal_entity_id = d.legal_entity_id AND v.document_id = d.id
      )`)
      .where(sql<boolean>`NOT EXISTS (
        SELECT 1 FROM ludy_finance.supplier_payment sp
        WHERE sp.org_id = d.org_id
          AND sp.legal_entity_id = d.legal_entity_id
          AND sp.purchase_document_id = d.id
          AND sp.status IN ('approved', 'paid')
      )`)
      .execute();

    if (docs.length !== new Set(input.selectedIds).size) {
      throw new DomainError('JOURNAL_VOUCHER_INVALID', 422, 'Chứng từ được chọn không hợp lệ hoặc đã được thanh toán.', { problems: ['INVALID_DOCUMENT'] });
    }

    for (const doc of docs) {
      const docTotal = new Decimal(doc.total);
      totalDebit = totalDebit.plus(docTotal);
      lines.push({ account: accounts.payable, partyId: doc.supplier_party_id, debit: canonical(docTotal), credit: '0' });
    }
  }

  if (input.refundAmount && new Decimal(input.refundAmount).greaterThan(0)) {
    const refundStr = assertBookAmount(input.refundAmount, bookCurrency, { account: accounts.cash });
    const refund = new Decimal(refundStr);
    totalDebit = totalDebit.plus(refund);
    lines.push({ account: accounts.cash, partyId: null, debit: refundStr, credit: '0' });
  }

  if (totalDebit.lessThanOrEqualTo(0) || totalDebit.greaterThan(rawBalance)) {
    const msg = isInternationalRegime(regime)
      ? `Settlement total exceeds open employee advance balance (Account ${accounts.advance}).`
      : 'Tổng quyết toán vượt quá số dư tạm ứng TK 141 đang mở.';
    throw new DomainError('JOURNAL_VOUCHER_INVALID', 422, msg, { problems: ['EXCEEDS_OPEN_141'] });
  }

  lines.push({ account: accounts.advance, partyId: keptPartyId, debit: '0', credit: canonical(totalDebit) });

  return {
    date: asOf,
    description: isInternationalRegime(regime) ? 'Staff advance settlement' : 'Quyết toán tạm ứng',
    legalEntityId: entity,
    lines,
  };
}

export const financeAdvanceSettlePrepareQuery = defineQuery({
  name: 'finance.advance.prepare_settlement',
  input: zAdvanceSettlePrepareInput,
  access: SETTLERS,
  handler: (ctx, input) => advanceSettlePrepare(ctx, input),
});
