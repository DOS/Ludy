// SPDX-License-Identifier: AGPL-3.0-only
// Read-only query handler for finance.fixed_asset.capitalization_guard (issue #10815).
// Tenant-scoped (org_id + ctx_le_scope() via resolveLegalEntity and RLS policies),
// sargable date/account prefix predicates using leakproof COLLATE pg_catalog.ucs_basic helpers,
// bounded row scan (limit <= 200), zero N+1 queries, zero ledger writes.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  CAPITALIZATION_GUARD_LIMIT_DEFAULT,
  CAPITALIZATION_GUARD_LIMIT_MAX,
  zCapitalizationGuardInput,
  type CapitalizationGuardInput,
  type CapitalizationGuardReport,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { booksOn, dayAfter } from './books.ts';
import {
  CAPITALIZATION_PREPAID_MIN_VND,
  CAPITALIZATION_TSCD_THRESHOLD_VND,
  detectCapitalizationCandidates,
  type PriorReclassificationCredit,
  type RawExpenseDebitLine,
} from './domain/capitalization-guard.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday, periodLockedThrough } from './period-lock.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MAX_SCAN_SPAN_DAYS = 366;
const TSCD_SCAN_CAP = CAPITALIZATION_GUARD_LIMIT_MAX + 1;
const PREPAID_SCAN_CAP = 400;
const RECLASS_SCAN_CAP = 500;

interface ExpenseLineRow {
  entry_id: string;
  line_no: number;
  entry_date: string;
  source_type: string;
  source_id: string | null;
  invoice_number: string | null;
  invoice_series: string | null;
  party_id: string | null;
  account_code: string;
  debit: string;
  credit: string;
  entry_description: string;
  line_memo: string | null;
  purchase_descriptions: string | null;
}

interface ReclassCreditRow {
  entry_id: string;
  entry_date: string;
  credit_account_code: string;
  credit_amount: string;
  description: string;
  memo: string | null;
}

function lastDayOfMonth(period: string): string {
  const [y, m] = period.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

function parseUtcDate(isoDate: string): number {
  const [y, m, d] = isoDate.split('-').map(Number) as [number, number, number];
  return Date.UTC(y, m - 1, d);
}

function daysBetweenInclusive(fromDate: string, toDate: string): number {
  return Math.floor((parseUtcDate(toDate) - parseUtcDate(fromDate)) / 86_400_000) + 1;
}

function addDays(isoDate: string, days: number): string {
  return new Date(parseUtcDate(isoDate) + days * 86_400_000).toISOString().slice(0, 10);
}

export function resolveCapitalizationDateSpan(
  input: Pick<CapitalizationGuardInput, 'period' | 'fromDate' | 'toDate'>,
  today: string,
): { fromDate: string; toDate: string } {
  let fromDate: string;
  let toDate: string;

  if (input.fromDate && input.toDate) {
    fromDate = input.fromDate;
    toDate = input.toDate;
  } else if (input.fromDate) {
    fromDate = input.fromDate;
    const maxTo = addDays(fromDate, MAX_SCAN_SPAN_DAYS - 1);
    toDate = today < fromDate ? fromDate : today > maxTo ? maxTo : today;
  } else if (input.toDate) {
    toDate = input.toDate;
    fromDate = `${toDate.slice(0, 4)}-01-01`;
  } else if (input.period) {
    fromDate = `${input.period}-01`;
    toDate = lastDayOfMonth(input.period);
  } else {
    fromDate = `${today.slice(0, 4)}-01-01`;
    toDate = today;
  }

  if (fromDate > toDate) {
    throw new DomainError(
      'INVALID_DATE_RANGE',
      422,
      'Ngày bắt đầu không được sau ngày kết thúc khi rà soát vốn hóa tài sản',
    );
  }
  if (daysBetweenInclusive(fromDate, toDate) > MAX_SCAN_SPAN_DAYS) {
    throw new DomainError(
      'DATE_RANGE_TOO_WIDE',
      422,
      `Khoảng thời gian rà soát tối đa ${MAX_SCAN_SPAN_DAYS} ngày (1 năm tài chính)`,
    );
  }
  return { fromDate, toDate };
}

function expensePrefixPredicate(col: ReturnType<typeof sql.ref>) {
  return sql<boolean>`(
    ${prefixConditionSql(col, '641')}
    OR ${prefixConditionSql(col, '642')}
    OR ${prefixConditionSql(col, '627')}
    OR ${prefixConditionSql(col, '154')}
  )`;
}

function assetPrefixPredicate(col: ReturnType<typeof sql.ref>) {
  return sql<boolean>`(
    ${prefixConditionSql(col, '211')}
    OR ${prefixConditionSql(col, '213')}
    OR ${prefixConditionSql(col, '242')}
  )`;
}

function chooseLineDescription(row: ExpenseLineRow): string {
  const parts: string[] = [];
  if (row.purchase_descriptions && row.purchase_descriptions.trim() !== '') {
    parts.push(row.purchase_descriptions.trim());
  }
  if (row.line_memo && row.line_memo.trim() !== '' && !parts.includes(row.line_memo.trim())) {
    parts.push(row.line_memo.trim());
  }
  if (parts.length === 0 && row.entry_description.trim() !== '') {
    parts.push(row.entry_description.trim());
  }
  return parts.join(' - ').slice(0, 500);
}

export async function financeCapitalizationGuard(
  ctx: QueryContext,
  input: CapitalizationGuardInput = {},
): Promise<CapitalizationGuardReport> {
  // resolveLegalEntity enforces both org_id and ctx_le_scope() via ludy_kernel.legal_entity RLS.
  const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
  const today = await databaseToday(ctx.trx);
  const { fromDate, toDate } = resolveCapitalizationDateSpan(input, today);

  const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
  const openFallbackDate = lockedThrough && today <= lockedThrough ? dayAfter(lockedThrough) : today;
  const books = await booksOn(ctx, legalEntityId, openFallbackDate);
  const regime: 'tt133' | 'tt99' = books.regime === 'tt99' ? 'tt99' : 'tt133';
  const limit = Math.min(
    Math.max(1, Math.trunc(input.limit ?? CAPITALIZATION_GUARD_LIMIT_DEFAULT)),
    CAPITALIZATION_GUARD_LIMIT_MAX,
  );

  // Query 1: single bounded CTE driven by journal_entry_entity_date_idx + leakproof account prefixes.
  // Separates >= 30M TSCD candidates (zero false negatives) from 10M-30M prepaid candidates so
  // lower-value expense lines can never crowd out high-severity >= 30M candidates.
  const { rows: expenseRows } = await sql<ExpenseLineRow>`
    WITH window_entries AS MATERIALIZED (
      SELECT e.org_id, e.id, e.entry_date, e.source_type, e.source_id, e.description
      FROM ludy_finance.journal_entry e
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${legalEntityId}::uuid
        AND e.entry_date >= ${fromDate}::date
        AND e.entry_date <= ${toDate}::date
        AND e.reverses_entry_id IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_finance.journal_entry rv
          WHERE rv.org_id = e.org_id
            AND rv.reverses_entry_id = e.id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_finance.depreciation_line dl
          WHERE dl.org_id = e.org_id
            AND dl.entry_id = e.id
        )
        AND (
          e.source_type <> 'finance.purchase_document'
          OR NOT EXISTS (
            SELECT 1
            FROM ludy_finance.purchase_document_void pv
            WHERE pv.org_id = e.org_id
              AND pv.document_id = e.source_id
          )
        )
        AND (
          SELECT pg_catalog.bool_or(
            c.account_code LIKE '911%'
            OR (c.credit > 0 AND (c.account_code LIKE '214%' OR c.account_code LIKE '242%'))
          )
          FROM ludy_finance.journal_line c
          WHERE c.org_id = e.org_id
            AND c.entry_id = e.id
        ) IS NOT TRUE
    ),
    candidate_lines AS MATERIALIZED (
      SELECT
        e.id AS entry_id,
        jl.line_no,
        pg_catalog.to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date,
        e.source_type,
        e.source_id,
        pd.invoice_number,
        pd.invoice_series,
        COALESCE(
          jl.party_id,
          pd.party_id,
          (
            SELECT CASE
              WHEN pg_catalog.min(plp.party_id::text) = pg_catalog.max(plp.party_id::text)
              THEN pg_catalog.min(plp.party_id::text)::uuid
            END
            FROM ludy_finance.journal_line plp
            WHERE plp.org_id = e.org_id
              AND plp.entry_id = e.id
              AND plp.party_id IS NOT NULL
          )
        ) AS party_id,
        jl.account_code,
        jl.debit::text AS debit,
        jl.credit::text AS credit,
        e.description AS entry_description,
        jl.memo AS line_memo,
        CASE
          WHEN e.source_type = 'finance.purchase_document' AND e.source_id IS NOT NULL THEN (
            SELECT pg_catalog.string_agg(pl.description, '; ' ORDER BY pl.line_no)
            FROM ludy_finance.purchase_line pl
            WHERE pl.org_id = e.org_id
              AND pl.document_id = e.source_id
              AND pl.debit_account = jl.account_code
          )
          ELSE NULL
        END AS purchase_descriptions,
        jl.debit AS debit_num
      FROM window_entries e
      CROSS JOIN LATERAL (
        SELECT l.line_no, l.account_code, l.debit, l.credit, l.party_id, l.memo
        FROM ludy_finance.journal_line l
        WHERE l.org_id = e.org_id
          AND l.legal_entity_id = ${legalEntityId}::uuid
          AND l.entry_id = e.id
          AND l.debit >= ${CAPITALIZATION_PREPAID_MIN_VND}::numeric
          AND ${expensePrefixPredicate(sql.ref('l.account_code'))}
      ) jl
      LEFT JOIN ludy_finance.purchase_document pd
        ON pd.org_id = e.org_id
        AND e.source_type = 'finance.purchase_document'
        AND pd.id = e.source_id
      WHERE (
        e.source_type <> 'finance.purchase_document'
        OR e.source_id IS NULL
        OR NOT EXISTS (
          SELECT 1
          FROM ludy_finance.fixed_asset fa
          WHERE fa.org_id = e.org_id
            AND fa.legal_entity_id = ${legalEntityId}::uuid
            AND fa.source_document_id = e.source_id
            AND fa.ended_month IS NULL
        )
      )
    ),
    tscd_rows AS (
      SELECT
        entry_id, line_no, entry_date, source_type, source_id,
        invoice_number, invoice_series, party_id, account_code,
        debit, credit, entry_description, line_memo, purchase_descriptions
      FROM candidate_lines
      WHERE debit_num >= ${CAPITALIZATION_TSCD_THRESHOLD_VND}::numeric
      ORDER BY debit_num DESC, entry_date DESC, entry_id, line_no
      LIMIT ${TSCD_SCAN_CAP}
    ),
    prepaid_rows AS (
      SELECT
        entry_id, line_no, entry_date, source_type, source_id,
        invoice_number, invoice_series, party_id, account_code,
        debit, credit, entry_description, line_memo, purchase_descriptions
      FROM candidate_lines
      WHERE debit_num < ${CAPITALIZATION_TSCD_THRESHOLD_VND}::numeric
      ORDER BY debit_num DESC, entry_date DESC, entry_id, line_no
      LIMIT ${PREPAID_SCAN_CAP}
    )
    SELECT * FROM tscd_rows
    UNION ALL
    SELECT * FROM prepaid_rows
  `.execute(ctx.trx);

  if (expenseRows.length === 0) {
    return detectCapitalizationCandidates({
      legalEntityId,
      regime,
      chartVersion: books.version,
      fromDate,
      toDate,
      lockedThrough,
      openFallbackDate,
      lines: [],
      priorReclassifications: [],
      limit,
      language: input.language,
    });
  }

  // Query 2: single bounded read of non-reversed asset-debit entries (211/213/242) that credit one
  // of the scanned expense accounts on or after fromDate, using journal_line_entity_acct_pat_idx.
  const matchedAccounts = [...new Set(expenseRows.map((r) => r.account_code))];
  const { rows: reclassRows } = await sql<ReclassCreditRow>`
    WITH asset_debits AS MATERIALIZED (
      SELECT DISTINCT al.org_id, al.entry_id
      FROM ludy_finance.journal_line al
      WHERE al.org_id = ${ctx.orgId}::uuid
        AND al.legal_entity_id = ${legalEntityId}::uuid
        AND al.debit >= ${CAPITALIZATION_PREPAID_MIN_VND}::numeric
        AND ${assetPrefixPredicate(sql.ref('al.account_code'))}
    )
    SELECT
      re.id AS entry_id,
      pg_catalog.to_char(re.entry_date, 'YYYY-MM-DD') AS entry_date,
      rc.account_code AS credit_account_code,
      rc.credit::text AS credit_amount,
      re.description,
      rc.memo
    FROM asset_debits ad
    JOIN ludy_finance.journal_entry re
      ON re.org_id = ad.org_id
      AND re.id = ad.entry_id
      AND re.legal_entity_id = ${legalEntityId}::uuid
      AND re.entry_date >= ${fromDate}::date
      AND re.reverses_entry_id IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM ludy_finance.journal_entry rv
        WHERE rv.org_id = re.org_id
          AND rv.reverses_entry_id = re.id
      )
    JOIN ludy_finance.journal_line rc
      ON rc.org_id = re.org_id
      AND rc.legal_entity_id = ${legalEntityId}::uuid
      AND rc.entry_id = re.id
      AND rc.credit >= ${CAPITALIZATION_PREPAID_MIN_VND}::numeric
      AND rc.account_code = ANY(${matchedAccounts}::text[])
    ORDER BY re.entry_date DESC, re.id, rc.line_no
    LIMIT ${RECLASS_SCAN_CAP}
  `.execute(ctx.trx);

  // Query 3: single batched read of counterparty names and tax codes (tax codes are used strictly
  // inside PiiShield registration so they are masked out of AI payloads and never leave the server).
  const partyIds = [...new Set(expenseRows.flatMap((r) => (r.party_id ? [r.party_id] : [])))];
  const parties = new Map<string, { name: string; taxCode: string | null }>();
  if (partyIds.length > 0) {
    const partyRows = await ctx.trx
      .selectFrom('ludy_kernel.party')
      .select(['id', 'name', 'tax_code'])
      .where('org_id', '=', ctx.orgId)
      .where('id', 'in', partyIds)
      .execute();
    for (const p of partyRows) {
      parties.set(p.id, { name: p.name, taxCode: p.tax_code });
    }
  }

  const lines: RawExpenseDebitLine[] = expenseRows.map((row) => {
    const party = row.party_id ? parties.get(row.party_id) : undefined;
    return {
      entryId: row.entry_id,
      lineNo: row.line_no,
      entryDate: row.entry_date,
      sourceType: row.source_type,
      sourceId: row.source_id,
      invoiceNumber: row.invoice_number,
      invoiceSeries: row.invoice_series,
      partyId: row.party_id,
      partyName: party?.name ?? null,
      partyTaxCode: party?.taxCode ?? null,
      accountCode: row.account_code,
      debitAmount: row.debit,
      creditAmount: row.credit,
      description: chooseLineDescription(row),
    };
  });

  const priorReclassifications: PriorReclassificationCredit[] = reclassRows.map((r) => ({
    entryId: r.entry_id,
    entryDate: r.entry_date,
    creditAccountCode: r.credit_account_code,
    creditAmount: r.credit_amount,
    hasAssetDebit: true,
    description: r.description,
    memo: r.memo,
  }));

  return detectCapitalizationCandidates({
    legalEntityId,
    regime,
    chartVersion: books.version,
    fromDate,
    toDate,
    lockedThrough,
    openFallbackDate,
    lines,
    priorReclassifications,
    limit,
    language: input.language,
  });
}

export const financeFixedAssetCapitalizationGuardQuery = defineQuery({
  name: 'finance.fixed_asset.capitalization_guard',
  input: zCapitalizationGuardInput,
  access: ALL,
  handler: (ctx, input): Promise<CapitalizationGuardReport> => financeCapitalizationGuard(ctx, input),
});
