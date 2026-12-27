// SPDX-License-Identifier: AGPL-3.0-only
// Read-only query handler for finance.fixed_asset.capitalization_guard (issues #10815, #12440).
// Tenant-scoped (org_id + ctx_le_scope() via resolveLegalEntity and RLS policies),
// regime-aware (Vietnam TT133/TT99 + Global US GAAP / UK GAAP / IFRS for SMEs via effectiveBooksRegime),
// currency-aware thresholds via capitalizationGuardThresholds(bookCurrency),
// sargable date/account prefix predicates using leakproof COLLATE pg_catalog.ucs_basic helpers,
// bounded row scan (limit <= 200), zero N+1 queries, zero ledger writes.
import { sql } from 'kysely';
import { createPiiShield, sanitizeCapitalizationDescription } from '@ludy/agent';
import type { MemberRole } from '@ludy/db';
import {
  CAPITALIZATION_GUARD_LIMIT_DEFAULT,
  CAPITALIZATION_GUARD_LIMIT_MAX,
  JOURNAL_VOUCHER_COMMAND,
  capitalizationGuardThresholds,
  isAccountingRegime,
  isInternationalRegime,
  zCapitalizationGuardInput,
  type AccountingRegime,
  type CapitalizationGuardInput,
  type CapitalizationGuardReport,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { orgLocale } from './book-currency.ts';
import { dayAfter, entityBooksRows } from './books.ts';
import {
  CAPITALIZATION_RECLASS_TAG_PREFIX,
  capitalizationAssetPrefixes,
  capitalizationClosingAccount,
  capitalizationCurrencyMinorUnits,
  capitalizationDepreciationCreditPrefixes,
  capitalizationExpensePrefixes,
  detectCapitalizationCandidates,
  resolveCrossRegimeCreditAccount,
  type PendingReclassificationProposal,
  type PriorReclassificationCredit,
  type RawExpenseDebitLine,
} from './domain/capitalization-guard.ts';
import { canonical } from './domain/money.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday, periodLockedThrough } from './period-lock.ts';
import { effectiveBooksRegime } from './statements-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const MAX_SCAN_SPAN_DAYS = 366;
const TSCD_SCAN_CAP = 500;
const PREPAID_SCAN_CAP = 800;
const RECLASS_SCAN_CAP = 1000;
const PENDING_PROPOSAL_SCAN_CAP = 500;

interface ExpenseLineRow {
  bucket: 'tscd' | 'prepaid';
  entry_id: string;
  line_no: number;
  entry_date: string;
  source_type: string;
  source_id: string | null;
  invoice_number: string | null;
  invoice_series: string | null;
  line_party_id: string | null;
  doc_party_id: string | null;
  entry_party_ids: string[] | null;
  account_code: string;
  debit: string;
  credit: string;
  entry_description: string;
  line_memo: string | null;
  purchase_descriptions: string | null;
  dominant_purchase_description: string | null;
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
      'INVALID_DATE_RANGE',
      422,
      `Khoảng thời gian rà soát tối đa ${MAX_SCAN_SPAN_DAYS} ngày (1 năm tài chính)`,
    );
  }
  return { fromDate, toDate };
}

function prefixesPredicate(col: ReturnType<typeof sql.ref>, prefixes: readonly string[]) {
  return sql<boolean>`(${sql.join(
    prefixes.map((p) => prefixConditionSql(col, p)),
    sql` OR `,
  )})`;
}

function activeRegimesInSpan(
  booksRows: readonly { regime: string; effectiveFrom: string }[],
  fromDate: string,
  toDate: string,
  fallbackRegime: AccountingRegime,
): AccountingRegime[] {
  const regimes = new Set<AccountingRegime>([fallbackRegime]);
  let onFrom: { regime: string; effectiveFrom: string } | null = null;
  for (const row of booksRows) {
    if (row.effectiveFrom <= fromDate && (onFrom === null || row.effectiveFrom > onFrom.effectiveFrom)) {
      onFrom = row;
    }
    if (row.effectiveFrom > fromDate && row.effectiveFrom <= toDate && isAccountingRegime(row.regime)) {
      regimes.add(row.regime);
    }
  }
  if (onFrom && isAccountingRegime(onFrom.regime)) {
    regimes.add(onFrom.regime);
  }
  return [...regimes];
}

function chooseDisplayDescription(row: ExpenseLineRow): string {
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

/**
 * Picks item-only text for AI sanitization: when purchase_line descriptions exist, use them alone
 * so vendor names embedded in journalMemo() never enter the AI sanitization path.
 */
function chooseAiDescription(row: ExpenseLineRow): string {
  if (row.purchase_descriptions && row.purchase_descriptions.trim() !== '') {
    return row.purchase_descriptions.trim().slice(0, 500);
  }
  if (row.line_memo && row.line_memo.trim() !== '') {
    return row.line_memo.trim().slice(0, 500);
  }
  return row.entry_description.trim().slice(0, 500);
}

export async function financeCapitalizationGuard(
  ctx: QueryContext,
  input: CapitalizationGuardInput = {},
): Promise<CapitalizationGuardReport> {
  // resolveLegalEntity enforces both org_id and ctx_le_scope() via ludy_kernel.legal_entity RLS.
  const [legalEntityId, localeInfo, today] = await Promise.all([
    resolveLegalEntity(ctx, input.legalEntityId),
    orgLocale(ctx),
    databaseToday(ctx.trx),
  ]);
  const bookCurrency = localeInfo.baseCurrency;
  const localizationPack = localeInfo.localizationPack;
  const { fromDate, toDate } = resolveCapitalizationDateSpan(input, today);

  const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
  const openFallbackDate = lockedThrough && today <= lockedThrough ? dayAfter(lockedThrough) : today;
  // Read active effective books via effectiveBooksRegime (never coercing international regimes to tt133)
  // and entity books history once so each reclassification proposal resolves the chart in force on its date.
  const [effectiveBooks, booksRows] = await Promise.all([
    effectiveBooksRegime(ctx, legalEntityId, openFallbackDate),
    entityBooksRows(ctx, legalEntityId),
  ]);
  const regime: AccountingRegime = effectiveBooks.regime;
  const chartVersion = effectiveBooks.chartVersion;
  const thresholds = capitalizationGuardThresholds(bookCurrency);
  const spanRegimes = activeRegimesInSpan(booksRows, fromDate, toDate, regime);
  const expensePrefixes = [...new Set(spanRegimes.flatMap((r) => capitalizationExpensePrefixes(r)))];
  const assetPrefixes = [...new Set(spanRegimes.flatMap((r) => capitalizationAssetPrefixes(r)))];
  const closingAccounts = [...new Set(spanRegimes.map((r) => capitalizationClosingAccount(r)))];
  const deprCreditPrefixes = [...new Set(spanRegimes.flatMap((r) => capitalizationDepreciationCreditPrefixes(r)))];
  const limit = Math.min(
    Math.max(1, Math.trunc(input.limit ?? CAPITALIZATION_GUARD_LIMIT_DEFAULT)),
    CAPITALIZATION_GUARD_LIMIT_MAX,
  );

  // Query 1: sargable scan driven by journal_entry_entity_date_idx + leakproof account prefixes.
  // Filters high-value expense debit lines BEFORE checking depreciation_line, purchase_document_void,
  // fixed_asset, or aggregating purchase_line descriptions/parties so non-expense entries incur zero extra probes.
  const { rows: expenseRows } = await sql<ExpenseLineRow>`
    WITH raw_expense_lines AS (
      SELECT
        e.org_id,
        e.id AS entry_id,
        jl.line_no,
        e.entry_date,
        e.source_type,
        e.source_id,
        e.description AS entry_description,
        jl.account_code,
        jl.debit,
        jl.credit,
        jl.party_id AS line_party_id,
        jl.memo AS line_memo
      FROM ludy_finance.journal_entry e
      CROSS JOIN LATERAL (
        SELECT l.line_no, l.account_code, l.debit, l.credit, l.party_id, l.memo
        FROM ludy_finance.journal_line l
        WHERE l.org_id = e.org_id
          AND l.legal_entity_id = ${legalEntityId}::uuid
          AND l.entry_id = e.id
          AND l.debit >= ${thresholds.prepaidMin}::numeric
          AND ${prefixesPredicate(sql.ref('l.account_code'), expensePrefixes)}
      ) jl
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${legalEntityId}::uuid
        AND e.entry_date >= ${fromDate}::date
        AND e.entry_date <= ${toDate}::date
        AND e.reverses_entry_id IS NULL
        AND e.source_type <> 'finance.opening_balance'
        AND NOT EXISTS (
          SELECT 1
          FROM ludy_finance.journal_entry rv
          WHERE rv.org_id = e.org_id
            AND rv.legal_entity_id = ${legalEntityId}::uuid
            AND rv.reverses_entry_id = e.id
        )
        AND (
          e.source_type <> 'finance.journal_voucher'
          OR NOT EXISTS (
            SELECT 1
            FROM ludy_finance.depreciation_line dl
            WHERE dl.org_id = e.org_id
              AND dl.legal_entity_id = ${legalEntityId}::uuid
              AND dl.month = pg_catalog.date_trunc('month', e.entry_date)::date
              AND dl.entry_id = e.id
          )
        )
        AND (
          e.source_type <> 'finance.purchase_document'
          OR e.source_id IS NULL
          OR NOT EXISTS (
            SELECT 1
            FROM ludy_finance.purchase_document_void pv
            WHERE pv.org_id = e.org_id
              AND pv.legal_entity_id = ${legalEntityId}::uuid
              AND pv.document_id = e.source_id
          )
        )
        AND (
          -- Exclude year-end closing entries (911 VN / 8900 Global) and pure depreciation/prepaid allocation entries
          -- (entries where EVERY credit line is on 214/242 VN or 1510/1610/1300 Global); mixed vouchers stay visible.
          SELECT (
            COALESCE(pg_catalog.bool_or(${prefixesPredicate(sql.ref('c.account_code'), closingAccounts)}), false)
            OR COALESCE(
              pg_catalog.bool_and(${prefixesPredicate(sql.ref('c.account_code'), deprCreditPrefixes)})
              FILTER (WHERE c.credit > 0),
              false
            )
          )
          FROM ludy_finance.journal_line c
          WHERE c.org_id = e.org_id
            AND c.legal_entity_id = ${legalEntityId}::uuid
            AND c.entry_id = e.id
        ) IS NOT TRUE
        AND (
          -- Scope fixed_asset exclusion to the same purchase_line debit_account so an asset
          -- registered on a 211/242 line of a mixed invoice never hides a direct-expensed 64x/627/154 line.
          -- Do not filter on ended_month IS NULL: disposed assets were already capitalized and must not re-flag.
          e.source_type <> 'finance.purchase_document'
          OR e.source_id IS NULL
          OR NOT EXISTS (
            SELECT 1
            FROM ludy_finance.fixed_asset fa
            JOIN ludy_finance.purchase_line fpl
              ON fpl.org_id = fa.org_id
              AND fpl.legal_entity_id = ${legalEntityId}::uuid
              AND fpl.document_id = fa.source_document_id
              AND fpl.line_no = fa.source_line_no
            WHERE fa.org_id = e.org_id
              AND fa.legal_entity_id = ${legalEntityId}::uuid
              AND fa.source_document_id = e.source_id
              AND fpl.debit_account = jl.account_code
          )
        )
    ),
    tscd_bounded AS (
      SELECT 'tscd'::text AS bucket, r.*
      FROM raw_expense_lines r
      WHERE r.debit >= ${thresholds.tscdMin}::numeric
      ORDER BY r.debit DESC, r.entry_date DESC, r.entry_id, r.line_no
      LIMIT ${TSCD_SCAN_CAP}
    ),
    prepaid_bounded AS (
      SELECT 'prepaid'::text AS bucket, r.*
      FROM raw_expense_lines r
      WHERE r.debit < ${thresholds.tscdMin}::numeric
      ORDER BY r.debit DESC, r.entry_date DESC, r.entry_id, r.line_no
      LIMIT ${PREPAID_SCAN_CAP}
    ),
    bounded_lines AS (
      SELECT * FROM tscd_bounded
      UNION ALL
      SELECT * FROM prepaid_bounded
    )
    SELECT
      b.bucket,
      b.entry_id,
      b.line_no,
      pg_catalog.to_char(b.entry_date, 'YYYY-MM-DD') AS entry_date,
      b.source_type,
      b.source_id,
      pd.invoice_number,
      pd.invoice_series,
      b.line_party_id,
      pd.party_id AS doc_party_id,
      ARRAY(
        SELECT DISTINCT plp.party_id
        FROM ludy_finance.journal_line plp
        WHERE plp.org_id = b.org_id
          AND plp.legal_entity_id = ${legalEntityId}::uuid
          AND plp.entry_id = b.entry_id
          AND plp.party_id IS NOT NULL
      ) AS entry_party_ids,
      b.account_code,
      b.debit::text AS debit,
      b.credit::text AS credit,
      b.entry_description,
      b.line_memo,
      CASE
        WHEN b.source_type = 'finance.purchase_document' AND b.source_id IS NOT NULL THEN (
          SELECT pg_catalog.string_agg(pl.description, '; ' ORDER BY pl.line_no)
          FROM ludy_finance.purchase_line pl
          WHERE pl.org_id = b.org_id
            AND pl.legal_entity_id = ${legalEntityId}::uuid
            AND pl.document_id = b.source_id
            AND pl.debit_account = b.account_code
        )
        ELSE NULL
      END AS purchase_descriptions,
      CASE
        WHEN b.source_type = 'finance.purchase_document' AND b.source_id IS NOT NULL THEN (
          SELECT pl.description
          FROM ludy_finance.purchase_line pl
          WHERE pl.org_id = b.org_id
            AND pl.legal_entity_id = ${legalEntityId}::uuid
            AND pl.document_id = b.source_id
            AND pl.debit_account = b.account_code
          ORDER BY pl.amount DESC, pl.line_no ASC
          LIMIT 1
        )
        ELSE NULL
      END AS dominant_purchase_description
    FROM bounded_lines b
    LEFT JOIN ludy_finance.purchase_document pd
      ON pd.org_id = b.org_id
      AND pd.legal_entity_id = ${legalEntityId}::uuid
      AND b.source_type = 'finance.purchase_document'
      AND pd.id = b.source_id
  `.execute(ctx.trx);

  if (expenseRows.length === 0) {
    return detectCapitalizationCandidates({
      legalEntityId,
      regime,
      chartVersion,
      bookCurrency,
      localizationPack,
      fromDate,
      toDate,
      lockedThrough,
      openFallbackDate,
      booksRows,
      scanCapped: false,
      lines: [],
      priorReclassifications: [],
      limit,
      language: input.language,
    });
  }

  let tscdScanned = 0;
  let prepaidScanned = 0;
  for (const r of expenseRows) {
    if (r.bucket === 'tscd') tscdScanned += 1;
    else prepaidScanned += 1;
  }

  // Query 2: bounded read of non-reversed asset-debit entries (211/213/242 VN or 1500/1600/1300 Global) dated >= fromDate
  // that credit one of the candidate (or cross-regime mapped prefix) accounts with an exact or currency-scale-rounded amount,
  // driven by journal_entry_entity_date_idx + journal_line_entity_acct_pat_idx.
  const matchedAccounts = [...new Set(expenseRows.map((r) => r.account_code))];
  const mappedPrefixSet = new Set<string>();
  for (const r of expenseRows) {
    const tt99Mapped = resolveCrossRegimeCreditAccount(r.account_code, 'tt133', 'tt99');
    const tt133Mapped = resolveCrossRegimeCreditAccount(r.account_code, 'tt99', 'tt133');
    if (tt99Mapped !== r.account_code) mappedPrefixSet.add(tt99Mapped);
    if (tt133Mapped !== r.account_code) mappedPrefixSet.add(tt133Mapped);
    if (isInternationalRegime(regime)) {
      const intlFromTt133 = resolveCrossRegimeCreditAccount(r.account_code, 'tt133', regime);
      const intlFromTt99 = resolveCrossRegimeCreditAccount(r.account_code, 'tt99', regime);
      if (intlFromTt133 !== r.account_code) mappedPrefixSet.add(intlFromTt133);
      if (intlFromTt99 !== r.account_code) mappedPrefixSet.add(intlFromTt99);
    }
  }
  const mappedPrefixes = [...mappedPrefixSet];
  const creditAccountPredicate =
    mappedPrefixes.length > 0
      ? sql<boolean>`(rc.account_code = ANY(${matchedAccounts}::text[]) OR ${sql.join(
          mappedPrefixes.map((p) => prefixConditionSql(sql.ref('rc.account_code'), p)),
          sql` OR `,
        )})`
      : sql<boolean>`rc.account_code = ANY(${matchedAccounts}::text[])`;
  const currencyScale = capitalizationCurrencyMinorUnits(bookCurrency);
  const matchedAmounts = [
    ...new Set(
      expenseRows.flatMap((r) => {
        const net = money(r.debit).minus(money(r.credit));
        if (!net.greaterThan(0)) return [];
        const exactText = canonical(net);
        const roundedText = canonical(net.toDecimalPlaces(currencyScale, Decimal.ROUND_HALF_UP));
        return roundedText === exactText ? [exactText] : [exactText, roundedText];
      }),
    ),
  ];

  // Collect every party referenced across candidate rows (including multi-party manual vouchers where
  // resolved party_id is null) for a single batched read and one shared PiiShield per scan.
  const partyIdSet = new Set<string>();
  for (const r of expenseRows) {
    if (r.line_party_id) partyIdSet.add(r.line_party_id);
    if (r.doc_party_id) partyIdSet.add(r.doc_party_id);
    for (const ep of r.entry_party_ids ?? []) {
      if (ep) partyIdSet.add(ep);
    }
  }
  const partyIds = [...partyIdSet];

  const [reclassResult, partyRows, pendingProposalsResult] = await Promise.all([
    matchedAmounts.length > 0
      ? sql<ReclassCreditRow>`
          WITH dated_asset_entries AS (
            SELECT DISTINCT re.org_id, re.id, re.entry_date, re.description
            FROM ludy_finance.journal_entry re
            JOIN ludy_finance.journal_line al
              ON al.org_id = re.org_id
              AND al.legal_entity_id = ${legalEntityId}::uuid
              AND al.entry_id = re.id
              AND al.debit >= ${thresholds.prepaidMin}::numeric
              AND ${prefixesPredicate(sql.ref('al.account_code'), assetPrefixes)}
            WHERE re.org_id = ${ctx.orgId}::uuid
              AND re.legal_entity_id = ${legalEntityId}::uuid
              AND re.entry_date >= ${fromDate}::date
              AND re.reverses_entry_id IS NULL
              AND NOT EXISTS (
                SELECT 1
                FROM ludy_finance.journal_entry rv
                WHERE rv.org_id = re.org_id
                  AND rv.legal_entity_id = ${legalEntityId}::uuid
                  AND rv.reverses_entry_id = re.id
              )
          )
          SELECT
            re.id AS entry_id,
            pg_catalog.to_char(re.entry_date, 'YYYY-MM-DD') AS entry_date,
            rc.account_code AS credit_account_code,
            rc.credit::text AS credit_amount,
            re.description,
            rc.memo
          FROM dated_asset_entries re
          JOIN ludy_finance.journal_line rc
            ON rc.org_id = re.org_id
            AND rc.legal_entity_id = ${legalEntityId}::uuid
            AND rc.entry_id = re.id
            AND ${creditAccountPredicate}
            AND rc.credit = ANY(${matchedAmounts}::numeric[])
          ORDER BY re.entry_date ASC, re.id, rc.line_no
          LIMIT ${RECLASS_SCAN_CAP}
        `.execute(ctx.trx)
      : Promise.resolve({ rows: [] as ReclassCreditRow[] }),
    partyIds.length > 0
      ? ctx.trx
          .selectFrom('ludy_kernel.party')
          .select(['id', 'name', 'tax_code'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', partyIds)
          .execute()
      : Promise.resolve([] as Array<{ id: string; name: string; tax_code: string | null }>),
    // Query 4: bounded pending proposal read hitting proposal_status_idx (org_id, status, created_at DESC).
    sql<PendingReclassificationProposal>`
      SELECT
        p.id::text AS id,
        COALESCE(p.payload ->> 'description', '') AS description
      FROM ludy_kernel.proposal p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND p.status = 'pending'
        AND p.legal_entity_id = ${legalEntityId}::uuid
        AND p.command = ${JOURNAL_VOUCHER_COMMAND}
        AND pg_catalog.strpos(
          pg_catalog.lower(COALESCE(p.payload ->> 'description', '')),
          ${CAPITALIZATION_RECLASS_TAG_PREFIX}
        ) > 0
      ORDER BY p.created_at DESC
      LIMIT ${PENDING_PROPOSAL_SCAN_CAP}
    `.execute(ctx.trx),
  ]);

  const reclassRows = reclassResult.rows;
  const pendingProposals = pendingProposalsResult.rows;

  const scanCapped =
    tscdScanned >= TSCD_SCAN_CAP ||
    prepaidScanned >= PREPAID_SCAN_CAP ||
    reclassRows.length >= RECLASS_SCAN_CAP ||
    pendingProposals.length >= PENDING_PROPOSAL_SCAN_CAP;

  // Register all batch-loaded party names and tax codes into one shared PiiShield per scan
  // so multi-party manual vouchers (where resolved party_id is null) never leak vendor PII.
  const parties = new Map<string, { name: string; taxCode: string | null }>();
  const allPartyNames: string[] = [];
  const allPartyTaxCodes: string[] = [];
  for (const p of partyRows) {
    parties.set(p.id, { name: p.name, taxCode: p.tax_code });
    if (p.name) allPartyNames.push(p.name);
    if (p.tax_code) allPartyTaxCodes.push(p.tax_code);
  }
  const scanPiiShield = createPiiShield({
    parties: allPartyNames,
    taxCodes: allPartyTaxCodes,
  });

  const lines: RawExpenseDebitLine[] = expenseRows.map((row) => {
    const resolvedPartyId =
      row.line_party_id ??
      row.doc_party_id ??
      (row.entry_party_ids && row.entry_party_ids.length === 1 ? (row.entry_party_ids[0] ?? null) : null);
    const party = resolvedPartyId ? parties.get(resolvedPartyId) : undefined;
    const aiDescription = chooseAiDescription(row);
    const sanitizedDescription = sanitizeCapitalizationDescription(scanPiiShield.maskText(aiDescription));
    return {
      entryId: row.entry_id,
      lineNo: row.line_no,
      entryDate: row.entry_date,
      sourceType: row.source_type,
      sourceId: row.source_id,
      invoiceNumber: row.invoice_number,
      invoiceSeries: row.invoice_series,
      partyId: resolvedPartyId,
      partyName: party?.name ?? null,
      partyTaxCode: party?.taxCode ?? null,
      accountCode: row.account_code,
      debitAmount: row.debit,
      creditAmount: row.credit,
      description: chooseDisplayDescription(row),
      aiDescription,
      dominantItemDescription: row.dominant_purchase_description ?? undefined,
      sanitizedDescription,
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
    chartVersion,
    bookCurrency,
    localizationPack,
    fromDate,
    toDate,
    lockedThrough,
    openFallbackDate,
    booksRows,
    scanCapped,
    lines,
    priorReclassifications,
    pendingProposals,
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
