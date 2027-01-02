// SPDX-License-Identifier: AGPL-3.0-only
// Read-only queries for Wave 64a (issue #7911):
// 1. finance.tax_risk_audit.period: runs bounded read-only checks across all 6 cross-audit pairs
//    for one (org_id, legal_entity_id, month) under caller RLS + resolveLegalEntity, returning
//    deterministic severity counts, 0-100 Tax Risk Score, and mutually exclusive risk band.
// 2. finance.managerial_pnl.period: bounded read-only query over posted ledger lines for the
//    requested period + legal entity (and immediately preceding calendar month), excluding 911%
//    closing entries and reversed entries/reversals, broken down by sales channel, top SKUs, and
//    top customers (duplicate_of folded), with 100% unattributed reconciliation.
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  CIT_RATE_FIRST_YEAR,
  PAYROLL_PAYMENT_COMMAND,
  PAYROLL_POSTING_COMMAND,
  voucherCode,
  zId,
  zMonth,
  type VatFilingPeriod,
  type VoucherType,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, money } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { bankBalanceChecks } from './bank-balance-check.ts';
import { BANK_LINE_PENDING_COMMANDS } from './bank-match.ts';
import { openBankLine } from './bank-open-line.ts';
import { financeCitEstimate, readYearInputs } from './cit-estimate.ts';
import { dailyCashNets } from './cash-balance.ts';
import { negativeCashDays } from './domain/cash-balance.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { JOURNAL_VOUCHER_SOURCE } from './domain/journal-voucher.ts';
import { canonical } from './domain/money.ts';
import {
  CIT_DECREE_441_EFFECTIVE_TAX_YEAR,
  DECREE_441_SCAN_CAP,
  evaluateCitDecree441Exceptions,
  extractCitDecree441SettlementLinks,
  findCitDecree441PurchaseCandidates,
  isCashPayrollOrBonusCandidate,
  isExcludedPayrollRemittanceKind,
  resolveCitDecree441VoucherPurchaseAmounts,
  scanPaginatedDecree441Rows,
  type CitDecree441ApVoucherDedupInput,
  type CitDecree441CashPayrollInput,
  type CitDecree441CashPurchaseInput,
  type CitDecree441FlaggedDocBudget,
} from './domain/cit-non-cash-decree-441.ts';
import { monthBounds, monthOver, portalPeriods, type MonthBounds } from './domain/month-close.ts';
import { salesNumberGaps } from './domain/number-gaps.ts';
import { closeCheckApplies, WAITING_SHORTAGE_ACCOUNT } from './domain/stock-close-check.ts';
import {
  MANAGERIAL_PNL_TOP_LIMIT_DEFAULT,
  MANAGERIAL_PNL_TOP_LIMIT_MAX,
  attachTaxRiskLegalCitations,
  buildManagerialPnl,
  evaluateTaxRiskAudit,
  findCashVouchersAboveThreshold,
  provisionalCitPaymentCutoff,
  sumProvisionalCitPayments3334,
  type ManagerialPnlChannelInput,
  type ManagerialPnlCustomerInput,
  type ManagerialPnlLedgerLine,
  type ManagerialPnlOverflowInput,
  type ManagerialPnlReport,
  type ManagerialPnlSkuInput,
  type TaxRiskAuditReport,
  type TaxRiskDecree441Candidate,
  type TaxRiskPair7Facts,
} from './domain/tax-risk-audit.ts';
import {
  DEFAULT_CIT_EXPOSURE_RATE,
  SUPPLIER_RISK_FINDINGS_CAP,
  SUPPLIER_RISK_SCAN_DOC_LIMIT,
  collectUnverifiedSupplierMstWarnings,
  normalizeSellerKey,
  scanSupplierRisk,
  type SupplierRiskDocumentInput,
  type SupplierRiskScanResult,
} from './domain/supplier-risk.ts';
import {
  DEFAULT_SUPPLIER_MST_HIT_TTL_MS,
  SupplierMstStatusCache,
  isRiskySupplierMstStatus,
  lookupSupplierMstStatus,
  validateSupplierMst,
  type SupplierMstLookupDeps,
  type SupplierMstStatusRecord,
} from './domain/supplier-mst-status.ts';
import { classifyMstOperatingStatus } from '@ludy/kernel-contract';
import {
  attachTaxRiskExplanations,
  parseTaxRiskEvidenceSnapshot,
  type TaxRiskExplanationDisposition,
  type TaxRiskExplanationLatest,
} from './domain/tax-risk-explanation.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { hasEntityAccountingActivity, type SharedPeriodReads, type SharedPortalCheck } from './period-shared.ts';
import { reconcilePeriod } from './portal-list.ts';
import { latestRevision, reversedSource } from './source-entry.ts';
import { statementsBooks } from './statements-regime.ts';
import { financeUnusualEntryOpenCounts } from './unusual-entries.ts';
import { loadVatReport } from './vat.ts';
import { readVatCutTransition } from './vat-cut-transition.ts';
import { vatLedgerTie } from './vat-ledger-tie.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const INVOICE_SOURCE = 'finance.purchase_document';
const BREAKDOWN_SQL_CAP = 500;
export const DECREE_441_SCAN_PAGE_SIZE = DECREE_441_SCAN_CAP;
export const DECREE_441_SCAN_HARD_CAP = 10_000;

export const zTaxRiskAuditPeriodInput = z.object({
  month: zMonth,
  legalEntityId: zId.optional(),
});
export type TaxRiskAuditPeriodInput = z.infer<typeof zTaxRiskAuditPeriodInput>;

export const zSupplierRiskScanInput = z.object({
  month: zMonth,
  legalEntityId: zId.optional(),
  limit: z.number().int().min(1).max(SUPPLIER_RISK_FINDINGS_CAP).optional(),
});
export type SupplierRiskScanInput = z.infer<typeof zSupplierRiskScanInput>;

export const zManagerialPnlPeriodInput = z.object({
  month: zMonth,
  legalEntityId: zId.optional(),
  topLimit: z.number().int().min(5).max(MANAGERIAL_PNL_TOP_LIMIT_MAX).optional(),
});
export type ManagerialPnlPeriodInput = z.infer<typeof zManagerialPnlPeriodInput>;

function previousMonthOf(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const prevYear = m === 1 ? y - 1 : y;
  const prevMonth = m === 1 ? 12 : m - 1;
  return `${prevYear}-${String(prevMonth).padStart(2, '0')}`;
}

function normalizeMarketplaceChannel(platform: string | null): 'shopee' | 'tiktok' | 'lazada' | null {
  if (platform === null) return null;
  const lower = platform.trim().toLowerCase();
  if (lower === 'shopee') return 'shopee';
  if (lower === 'tiktok' || lower === 'tiktok_shop' || lower === 'tiktokshop') return 'tiktok';
  if (lower === 'lazada') return 'lazada';
  return null;
}

async function readFilingPeriod(ctx: QueryContext): Promise<VatFilingPeriod | null> {
  const org = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('vat_filing_period')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return (org?.vat_filing_period as VatFilingPeriod | null | undefined) ?? null;
}

// Pair 1 helper: portal invoice lists reconciled against recorded purchase/sale documents.
async function readPortalCheck(
  ctx: QueryContext,
  entity: string,
  month: string,
  kind: VatFilingPeriod | null,
): Promise<{ portalListUploaded: boolean; missingPortalCount: number; amountMismatchCount: number }> {
  const preference = portalPeriods(month, kind);
  const lists = await ctx.trx
    .selectFrom('ludy_finance.portal_invoice_list')
    .select(['period', 'direction'])
    .distinct()
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('period', 'in', preference)
    .where('status', '=', 'done')
    .where('removed_at', 'is', null)
    .execute();

  let missingPortalCount = 0;
  let amountMismatchCount = 0;
  let uploadedCount = 0;

  for (const direction of ['purchase', 'sale'] as const) {
    const period = preference.find((p) => lists.some((l) => l.period === p && l.direction === direction));
    if (period === undefined) continue;
    uploadedCount += 1;
    const { reconciliation } = await reconcilePeriod(ctx, period, entity, direction);
    missingPortalCount += reconciliation.summary.missing;
    amountMismatchCount += reconciliation.summary.amountMismatch;
  }

  return {
    portalListUploaded: uploadedCount > 0,
    missingPortalCount,
    amountMismatchCount,
  };
}

// Pair 2 helper: whether 133/3331 ledger differences are explained by marketplace settlements or opening entries.
async function hasMarketplaceOrOpeningVat(ctx: QueryContext, entity: string, b: MonthBounds): Promise<boolean> {
  const { rows } = await sql<{ found: boolean }>`
    SELECT EXISTS (
      SELECT 1
      FROM ludy_finance.journal_entry e
      CROSS JOIN LATERAL (
        SELECT l.account_code
        FROM ludy_finance.journal_line l
        WHERE l.org_id = e.org_id AND l.entry_id = e.id
          AND (l.account_code LIKE '133%' OR (l.account_code LIKE '3331%' AND l.account_code NOT LIKE '33312%'))
        LIMIT 1
      ) vl
      LEFT JOIN ludy_finance.journal_voucher jv
        ON jv.org_id = e.org_id AND e.source_type = ${JOURNAL_VOUCHER_SOURCE} AND jv.id = e.source_id
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.entry_date >= ${b.from}::date
        AND e.entry_date <= ${b.last}::date
        AND e.reverses_entry_id IS NULL
        AND ${latestRevision('e')}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
        )
        AND (e.source_type = 'finance.opening_balance' OR jv.settlement_id IS NOT NULL)
    ) AS found`.execute(ctx.trx);
  return rows[0]?.found === true;
}

// Pair 3 helpers: unbooked bank lines, unallocated 131/331 lines, and open 141 advances.
async function readUnbookedBankLines(ctx: QueryContext, entity: string, b: MonthBounds): Promise<number> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.bank_line as l')
    .select(sql<string>`pg_catalog.count(*)`.as('n'))
    .where('l.org_id', '=', ctx.orgId)
    .where('l.legal_entity_id', '=', entity)
    .where('l.value_date', '>=', b.from)
    .where('l.value_date', '<', b.next)
    .where(openBankLine('l', BANK_LINE_PENDING_COMMANDS))
    .executeTakeFirst();
  return Number(row?.n ?? 0);
}

async function readUnallocatedArApLines(ctx: QueryContext, entity: string, b: MonthBounds): Promise<number> {
  const { rows } = await sql<{ n: string }>`
    SELECT pg_catalog.count(*)::text AS n
    FROM ludy_finance.journal_entry e
    CROSS JOIN LATERAL (
      SELECT l.account_code, l.party_id
      FROM ludy_finance.journal_line l
      WHERE l.org_id = e.org_id AND l.entry_id = e.id
        AND (l.account_code LIKE '131%' OR l.account_code LIKE '331%')
        AND l.party_id IS NULL
    ) al
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${entity}::uuid
      AND e.entry_date >= ${b.from}::date
      AND e.entry_date <= ${b.last}::date
      AND e.reverses_entry_id IS NULL
      AND ${latestRevision('e')}
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry r
        WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
      )`.execute(ctx.trx);
  return Number(rows[0]?.n ?? 0);
}

async function readOpenStaffAdvances(ctx: QueryContext, entity: string, b: MonthBounds): Promise<number> {
  const kept = sql`coalesce(dp.duplicate_of, l.party_id)`;
  const { rows } = await sql<{ n: string }>`
    SELECT pg_catalog.count(*)::text AS n
    FROM (
      SELECT ${kept} AS party_id, pg_catalog.sum(l.debit) - pg_catalog.sum(l.credit) AS balance
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry j ON j.org_id = l.org_id AND j.id = l.entry_id
      LEFT JOIN ludy_kernel.party dp ON dp.org_id = l.org_id AND dp.id = l.party_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${entity}::uuid
        AND ${prefixConditionSql(sql.ref('l.account_code'), '141')}
        AND j.entry_date <= ${b.last}::date
      GROUP BY ${kept}
    ) g
    JOIN ludy_kernel.party p ON p.org_id = ${ctx.orgId}::uuid AND p.id = g.party_id
    WHERE g.party_id IS NOT NULL AND g.balance > 0`.execute(ctx.trx);
  return Number(rows[0]?.n ?? 0);
}

// Pair 4 helper: reads only ludy_finance + ludy_kernel.proposal (preserves HR boundary).
async function readPayrollLedgerFacts(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
): Promise<{
  account334NetDebit: string;
  account338NetDebit: string;
  reversedUnreplacedPayrollRuns: number;
  pendingPayrollProposals: number;
}> {
  const { rows: balRows } = await sql<{ net_334: string; net_338: string }>`
    SELECT
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE l.account_code LIKE '334%'), 0)::text AS net_334,
      COALESCE(pg_catalog.sum(l.debit - l.credit) FILTER (WHERE l.account_code LIKE '3382%' OR l.account_code LIKE '3383%' OR l.account_code LIKE '3384%' OR l.account_code LIKE '3386%'), 0)::text AS net_338
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${entity}::uuid
      AND (${prefixConditionSql(sql.ref('l.account_code'), '334')} OR ${prefixConditionSql(sql.ref('l.account_code'), '338')})
      AND e.entry_date <= ${b.last}::date`.execute(ctx.trx);

  const { rows: revRows } = await sql<{ n: string }>`
    SELECT pg_catalog.count(DISTINCT v.payroll_run_id)::text AS n
    FROM ludy_finance.journal_voucher v
    WHERE v.org_id = ${ctx.orgId}::uuid
      AND v.legal_entity_id = ${entity}::uuid
      AND v.payroll_run_id IS NOT NULL
      AND v.voucher_date >= ${b.from}::date
      AND v.voucher_date <= ${b.last}::date
      AND ${reversedSource('v', JOURNAL_VOUCHER_SOURCE)}
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_voucher v2
        WHERE v2.org_id = v.org_id
          AND v2.legal_entity_id = v.legal_entity_id
          AND v2.payroll_run_id = v.payroll_run_id
          AND NOT ${reversedSource('v2', JOURNAL_VOUCHER_SOURCE)}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ludy_kernel.proposal p
        WHERE p.org_id = v.org_id
          AND p.legal_entity_id = v.legal_entity_id
          AND p.command = ${PAYROLL_POSTING_COMMAND}
          AND p.status = 'pending'
          AND pg_catalog.lower(p.request_input ->> 'runId') = pg_catalog.lower(v.payroll_run_id::text)
      )`.execute(ctx.trx);

  const { rows: propRows } = await sql<{ n: string }>`
    SELECT pg_catalog.count(*)::text AS n
    FROM ludy_kernel.proposal p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.legal_entity_id = ${entity}::uuid
      AND p.status = 'pending'
      AND p.command IN (${PAYROLL_POSTING_COMMAND}, ${PAYROLL_PAYMENT_COMMAND})`.execute(ctx.trx);

  return {
    account334NetDebit: canonical(money(balRows[0]?.net_334 ?? '0')),
    account338NetDebit: canonical(money(balRows[0]?.net_338 ?? '0')),
    reversedUnreplacedPayrollRuns: Number(revRows[0]?.n ?? 0),
    pendingPayrollProposals: Number(propRows[0]?.n ?? 0),
  };
}

// Pair 5 helper: stock sub-ledger vs 156/632 ledger and 1381 waiting shortage.
async function readStockLedgerFacts(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
  today: string,
  regime: 'tt133' | 'tt99',
): Promise<{
  hasStockActivity: boolean;
  stockCloseOpen: boolean;
  stockPeriodClosed: boolean;
  negativeClosingItems: number;
  inventory156Difference: string;
  waitingShortage1381Applies: boolean;
  waitingShortage1381Balance: string;
  cogs632Difference: string;
}> {
  const closedPeriod = await ctx.trx
    .selectFrom('ludy_finance.stock_period')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('period_month', '=', b.from)
    .limit(1)
    .executeTakeFirst();

  const laterClosed = closedPeriod
    ? closedPeriod
    : await ctx.trx
        .selectFrom('ludy_finance.stock_period')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', entity)
        .where('period_month', '>=', b.from)
        .limit(1)
        .executeTakeFirst();

  const { rows: moveRows } = await sql<{ has_any: boolean; pending_close: boolean }>`
    SELECT
      EXISTS (
        SELECT 1 FROM ludy_finance.stock_move m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.legal_entity_id = ${entity}::uuid
          AND m.move_date >= ${b.from}::date
          AND m.move_date < ${b.next}::date
      ) AS has_any,
      EXISTS (
        SELECT 1 FROM ludy_finance.stock_move m
        WHERE m.org_id = ${ctx.orgId}::uuid
          AND m.legal_entity_id = ${entity}::uuid
          AND m.move_date < ${b.next}::date
          AND m.move_date >= COALESCE(
            (SELECT pg_catalog.max(p.period_month) + INTERVAL '1 month'
             FROM ludy_finance.stock_period p
             WHERE p.org_id = ${ctx.orgId}::uuid AND p.legal_entity_id = ${entity}::uuid AND p.period_month < ${b.from}::date),
            DATE '0001-01-01'
          )
      ) AS pending_close`.execute(ctx.trx);

  const hasStockActivity = moveRows[0]?.has_any === true || closedPeriod !== undefined;
  const stockCloseOpen = monthOver(b, today) && laterClosed === undefined && moveRows[0]?.pending_close === true;

  const { rows: shortageRows } = await sql<{ balance_1381: string }>`
    SELECT COALESCE(pg_catalog.sum(l.debit - l.credit), 0)::text AS balance_1381
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${entity}::uuid
      AND l.account_code COLLATE pg_catalog.ucs_basic = ${WAITING_SHORTAGE_ACCOUNT}
      AND e.entry_date <= ${b.last}::date`.execute(ctx.trx);

  const raw1381 = money(shortageRows[0]?.balance_1381 ?? '0').toDecimalPlaces(0).toFixed();
  const balance1381 = raw1381 === '-0' ? '0' : raw1381;
  const waitingShortage1381Applies = closeCheckApplies(regime, balance1381);

  if (!closedPeriod) {
    return {
      hasStockActivity,
      stockCloseOpen,
      stockPeriodClosed: false,
      negativeClosingItems: 0,
      inventory156Difference: '0',
      waitingShortage1381Applies,
      waitingShortage1381Balance: balance1381,
      cogs632Difference: '0',
    };
  }

  const { rows: subRows } = await sql<{ closing_total: string; out_total: string; negative_count: string }>`
    SELECT
      COALESCE(pg_catalog.sum(closing_value), 0)::text AS closing_total,
      COALESCE(pg_catalog.sum(out_value), 0)::text AS out_total,
      pg_catalog.count(*) FILTER (WHERE closing_quantity < 0 OR closing_value < 0)::text AS negative_count
    FROM ludy_finance.stock_period_item
    WHERE org_id = ${ctx.orgId}::uuid
      AND legal_entity_id = ${entity}::uuid
      AND period_id = ${closedPeriod.id}::uuid`.execute(ctx.trx);

  const { rows: inv156Rows } = await sql<{ balance_156: string }>`
    SELECT COALESCE(pg_catalog.sum(l.debit - l.credit), 0)::text AS balance_156
    FROM ludy_finance.journal_line l
    JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.legal_entity_id = ${entity}::uuid
      AND ${prefixConditionSql(sql.ref('l.account_code'), '156')}
      AND e.entry_date <= ${b.last}::date`.execute(ctx.trx);

  const { rows: cogs632Rows } = await sql<{ cogs_632: string }>`
    SELECT COALESCE(pg_catalog.sum(l.debit - l.credit), 0)::text AS cogs_632
    FROM ludy_finance.journal_entry e
    CROSS JOIN LATERAL (
      SELECT jl.debit, jl.credit
      FROM ludy_finance.journal_line jl
      WHERE jl.org_id = e.org_id AND jl.entry_id = e.id
        AND jl.account_code LIKE '632%'
    ) l
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${entity}::uuid
      AND e.entry_date >= ${b.from}::date
      AND e.entry_date <= ${b.last}::date
      AND e.reverses_entry_id IS NULL
      AND ${latestRevision('e')}
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry r
        WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
      )
      AND (
        SELECT pg_catalog.bool_or(c.account_code LIKE '911%')
        FROM ludy_finance.journal_line c
        WHERE c.org_id = e.org_id AND c.entry_id = e.id
      ) IS NOT TRUE`.execute(ctx.trx);

  const subClosing = money(subRows[0]?.closing_total ?? '0');
  const subOut = money(subRows[0]?.out_total ?? '0');
  const ledger156 = money(inv156Rows[0]?.balance_156 ?? '0');
  const ledger632 = money(cogs632Rows[0]?.cogs_632 ?? '0');

  return {
    hasStockActivity: true,
    stockCloseOpen,
    stockPeriodClosed: true,
    negativeClosingItems: Number(subRows[0]?.negative_count ?? 0),
    inventory156Difference: canonical(ledger156.minus(subClosing)),
    waitingShortage1381Applies,
    waitingShortage1381Balance: balance1381,
    cogs632Difference: canonical(ledger632.minus(subOut)),
  };
}

// Pair 6 helper: posted, unreversed 111% cash payment vouchers dated in the month.
async function readCashPaymentVouchersAboveThreshold(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
): Promise<{ count: number; total: string }> {
  const { rows } = await sql<{ id: string; voucher_date: string; amount: string; party_id: string | null }>`
    SELECT
      v.id,
      pg_catalog.to_char(v.voucher_date, 'YYYY-MM-DD') AS voucher_date,
      v.amount::text AS amount,
      COALESCE(p.duplicate_of, v.party_id) AS party_id
    FROM ludy_finance.cash_voucher v
    LEFT JOIN ludy_kernel.party p
      ON p.org_id = v.org_id AND p.id = v.party_id
    WHERE v.org_id = ${ctx.orgId}::uuid
      AND v.legal_entity_id = ${entity}::uuid
      AND v.voucher_type = 'cash_payment'
      AND v.cash_account LIKE '111%'
      AND v.voucher_date >= ${b.from}::date
      AND v.voucher_date <= ${b.last}::date
      AND NOT ${reversedSource('v', VOUCHER_SOURCE)}`.execute(ctx.trx);

  const flagged = findCashVouchersAboveThreshold(
    rows.map((r) => ({ id: r.id, voucherDate: r.voucher_date, amount: r.amount, partyId: r.party_id })),
  );
  let total = money(0);
  for (const r of rows) {
    if (flagged.has(r.id)) total = total.plus(money(r.amount).abs());
  }
  return { count: flagged.size, total: canonical(total) };
}

// Shared bounded lookup of verified bank settlements per purchase document:
// latest input_vat_check = 'paid_by_bank', paid VND supplier_payment rows, and matched bank_debit vouchers.
async function readVerifiedBankSettlementsByDoc(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entity: string,
  docIds: readonly string[],
): Promise<{
  paidByCheck: Set<string>;
  bankSettledByDoc: Map<string, ReturnType<typeof money>>;
}> {
  if (docIds.length === 0) {
    return { paidByCheck: new Set(), bankSettledByDoc: new Map() };
  }
  const [vatChecksRes, paidPaymentsRes, matchedVouchersRes] = await Promise.all([
    sql<{ document_id: string; outcome: string }>`
      SELECT DISTINCT ON (c.document_id)
        c.document_id::text AS document_id,
        c.outcome
      FROM ludy_finance.input_vat_check c
      WHERE c.org_id = ${ctx.orgId}::uuid
        AND c.legal_entity_id = ${entity}::uuid
        AND c.document_id = ANY(${docIds}::uuid[])
      ORDER BY c.document_id, c.created_at DESC, c.id DESC`.execute(ctx.trx),
    sql<{ document_id: string; paid_amount: string }>`
      SELECT
        sp.purchase_document_id::text AS document_id,
        COALESCE(pg_catalog.sum(sp.amount), 0)::text AS paid_amount
      FROM ludy_finance.supplier_payment sp
      WHERE sp.org_id = ${ctx.orgId}::uuid
        AND sp.legal_entity_id = ${entity}::uuid
        AND sp.purchase_document_id = ANY(${docIds}::uuid[])
        AND sp.status = 'paid'
        AND pg_catalog.upper(pg_catalog.btrim(sp.currency)) = 'VND'
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.cash_voucher cv
          WHERE cv.org_id = sp.org_id
            AND cv.legal_entity_id = sp.legal_entity_id
            AND cv.supplier_payment_id = sp.id
            AND ${reversedSource('cv', VOUCHER_SOURCE)}
        )
      GROUP BY sp.purchase_document_id`.execute(ctx.trx),
    sql<{ document_id: string; voucher_amount: string }>`
      WITH target_docs AS (
        SELECT
          d.id,
          COALESCE(pd.duplicate_of, d.party_id) AS party_group_id,
          d.invoice_series,
          d.invoice_number
        FROM ludy_finance.purchase_document d
        LEFT JOIN ludy_kernel.party pd
          ON pd.org_id = d.org_id AND pd.id = d.party_id
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.legal_entity_id = ${entity}::uuid
          AND d.id = ANY(${docIds}::uuid[])
      ),
      target_party_ids AS (
        SELECT
          p.id AS raw_party_id,
          COALESCE(p.duplicate_of, p.id) AS party_group_id
        FROM ludy_kernel.party p
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND (
            p.id IN (SELECT party_group_id FROM target_docs WHERE party_group_id IS NOT NULL)
            OR p.duplicate_of IN (SELECT party_group_id FROM target_docs WHERE party_group_id IS NOT NULL)
          )
      ),
      active_bank_vouchers AS (
        SELECT
          cv.org_id,
          cv.id AS voucher_id,
          tp.party_group_id,
          cv.amount,
          cv.fx_settlements,
          q.payload AS proposal_payload
        FROM target_party_ids tp
        JOIN ludy_finance.cash_voucher cv
          ON cv.org_id = ${ctx.orgId}::uuid
         AND cv.party_id = tp.raw_party_id
         AND cv.party_id IS NOT NULL
         AND cv.legal_entity_id = ${entity}::uuid
         AND cv.voucher_type = 'bank_debit'
         AND cv.supplier_payment_id IS NULL
        LEFT JOIN ludy_kernel.proposal q
          ON q.org_id = cv.org_id
         AND q.id = cv.proposal_id
      ),
      per_voucher_doc AS (
        SELECT
          td.id AS document_id,
          bv.org_id,
          bv.voucher_id,
          (elem ->> 'amount')::numeric AS applied
        FROM active_bank_vouchers bv
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
          CASE
            WHEN bv.proposal_payload IS NOT NULL
              AND pg_catalog.jsonb_typeof(bv.proposal_payload -> 'invoiceAllocations') = 'array'
            THEN bv.proposal_payload -> 'invoiceAllocations'
            ELSE '[]'::jsonb
          END
        ) AS elem
        JOIN target_docs td
          ON td.party_group_id = bv.party_group_id
         AND td.id::text = pg_catalog.lower(elem ->> 'documentId')
        WHERE (elem ->> 'amount') ~ '^[0-9]{1,15}$'
        UNION ALL
        SELECT
          td.id AS document_id,
          bv.org_id,
          bv.voucher_id,
          (bv.proposal_payload #>> '{feeSettlement,invoiceOpenAmount}')::numeric AS applied
        FROM active_bank_vouchers bv
        JOIN target_docs td
          ON td.party_group_id = bv.party_group_id
         AND td.id::text = pg_catalog.lower(bv.proposal_payload #>> '{feeSettlement,documentId}')
        WHERE bv.proposal_payload IS NOT NULL
          AND pg_catalog.jsonb_typeof(bv.proposal_payload -> 'feeSettlement') = 'object'
          AND (bv.proposal_payload #>> '{feeSettlement,invoiceOpenAmount}') ~ '^[0-9]{1,15}$'
        UNION ALL
        SELECT
          td.id AS document_id,
          bv.org_id,
          bv.voucher_id,
          (elem ->> 'bookVnd')::numeric AS applied
        FROM active_bank_vouchers bv
        CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
          CASE
            WHEN bv.fx_settlements IS NOT NULL
              AND pg_catalog.jsonb_typeof(bv.fx_settlements) = 'array'
            THEN bv.fx_settlements
            ELSE '[]'::jsonb
          END
        ) AS elem
        JOIN target_docs td
          ON td.id::text = pg_catalog.lower(elem ->> 'documentId')
        WHERE (elem ->> 'bookVnd') ~ '^[0-9]+(\\.[0-9]+)?$'
        UNION ALL
        SELECT
          td.id AS document_id,
          bv.org_id,
          bv.voucher_id,
          GREATEST(0, LEAST(bv.amount::numeric, COALESCE(x.settled_331, 0))) AS applied
        FROM active_bank_vouchers bv
        JOIN target_docs td
          ON td.party_group_id = bv.party_group_id
         AND td.invoice_series = bv.proposal_payload #>> '{matchedBy,invoice,series}'
         AND td.invoice_number = bv.proposal_payload #>> '{matchedBy,invoice,number}'
        CROSS JOIN LATERAL (
          SELECT COALESCE(pg_catalog.sum(l.debit - l.credit), 0) AS settled_331
          FROM ludy_finance.journal_entry e
          JOIN ludy_finance.journal_line l
            ON l.org_id = e.org_id AND l.entry_id = e.id
          WHERE e.org_id = ${ctx.orgId}::uuid
            AND e.legal_entity_id = ${entity}::uuid
            AND e.source_type = ${VOUCHER_SOURCE}
            AND e.source_id = bv.voucher_id
            AND e.reverses_entry_id IS NULL
            AND ${latestRevision('e')}
            AND ${prefixConditionSql(sql.ref('l.account_code'), '331')}
        ) x
        WHERE bv.fx_settlements IS NULL
          AND bv.proposal_payload IS NOT NULL
          AND pg_catalog.jsonb_typeof(bv.proposal_payload -> 'invoiceAllocations') IS DISTINCT FROM 'array'
          AND pg_catalog.jsonb_typeof(bv.proposal_payload -> 'feeSettlement') IS DISTINCT FROM 'object'
          AND bv.proposal_payload #>> '{matchedBy,invoice,number}' IS NOT NULL
      ),
      deduped AS (
        SELECT document_id, org_id, voucher_id AS id, pg_catalog.max(applied) AS applied
        FROM per_voucher_doc
        GROUP BY document_id, org_id, voucher_id
      ),
      live_deduped AS (
        SELECT d.document_id, d.applied
        FROM deduped d
        WHERE NOT ${reversedSource('d', VOUCHER_SOURCE)}
      )
      SELECT
        document_id::text AS document_id,
        COALESCE(pg_catalog.sum(applied), 0)::text AS voucher_amount
      FROM live_deduped
      GROUP BY document_id`.execute(ctx.trx),
  ]);

  const paidByCheck = new Set<string>();
  for (const r of vatChecksRes.rows) {
    if (r.outcome === 'paid_by_bank') paidByCheck.add(r.document_id);
  }
  const bankSettledByDoc = new Map<string, ReturnType<typeof money>>();
  for (const r of paidPaymentsRes.rows) {
    bankSettledByDoc.set(r.document_id, money(r.paid_amount));
  }
  for (const r of matchedVouchersRes.rows) {
    const prev = bankSettledByDoc.get(r.document_id) ?? money(0);
    bankSettledByDoc.set(r.document_id, prev.plus(money(r.voucher_amount)));
  }
  return { paidByCheck, bankSettledByDoc };
}

export interface CitDecree441ScanResult {
  purchaseCount: number;
  purchaseAmount: string;
  payrollCount: number;
  payrollAmount: string;
  candidates: TaxRiskDecree441Candidate[];
  vouchersScanned: number;
  purchaseDocumentsScanned: number;
  vouchersTruncated: boolean;
  purchaseDocumentsTruncated: boolean;
  truncated: boolean;
}

export interface CitDecree441ScanOptions {
  pageSize?: number | undefined;
  hardCap?: number | undefined;
}

async function readVerifiedBankSettlementsChunked(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entity: string,
  docIds: readonly string[],
  chunkSize: number,
): Promise<{
  paidByCheck: Set<string>;
  bankSettledByDoc: Map<string, ReturnType<typeof money>>;
}> {
  const paidByCheck = new Set<string>();
  const bankSettledByDoc = new Map<string, ReturnType<typeof money>>();
  const step = Math.max(1, Math.floor(chunkSize));
  for (let i = 0; i < docIds.length; i += step) {
    const part = await readVerifiedBankSettlementsByDoc(ctx, entity, docIds.slice(i, i + step));
    for (const id of part.paidByCheck) paidByCheck.add(id);
    for (const [id, amt] of part.bankSettledByDoc) {
      const prev = bankSettledByDoc.get(id) ?? money(0);
      bankSettledByDoc.set(id, prev.plus(amt));
    }
  }
  return { paidByCheck, bankSettledByDoc };
}

// Pair 7 helper: Decree 441/2026/ND-CP CIT non-cash payment exception candidates (tax year 2026+, #11958, #12020, #12060).
// Keyset-paginated, bounded, tenant-scoped read-only scan under caller RLS; never auto-concludes tax deductibility.
export async function readCitDecree441Candidates(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entity: string,
  b: MonthBounds,
  options?: CitDecree441ScanOptions,
): Promise<CitDecree441ScanResult> {
  const rawPageSize = options?.pageSize ?? DECREE_441_SCAN_PAGE_SIZE;
  const rawHardCap = options?.hardCap ?? DECREE_441_SCAN_HARD_CAP;
  const pageSize = Number.isFinite(rawPageSize) ? Math.max(1, Math.floor(rawPageSize)) : DECREE_441_SCAN_PAGE_SIZE;
  const hardCap = Number.isFinite(rawHardCap) ? Math.max(1, Math.floor(rawHardCap)) : DECREE_441_SCAN_HARD_CAP;

  interface Decree441VoucherRow {
    id: string;
    voucher_type: VoucherType;
    number: number;
    voucher_date: string;
    amount: string;
    party_id: string | null;
    party_kind: string | null;
    party_name: string | null;
    party_tax_code: string | null;
    person_name: string | null;
    description: string | null;
    payroll_run_id: string | null;
    payroll_payment_kind: string | null;
    supplier_payment_id: string | null;
    fx_settlements: unknown;
    invoice_allocations: unknown;
    fee_settlement: unknown;
    matched_invoice_series: string | null;
    matched_invoice_number: string | null;
    debit_334_amount: string;
    debit_purchase_amount: string;
    debit_331_amount: string;
    touches_141: boolean;
    touches_remittance_333_338: boolean;
  }

  interface Decree441PurchaseDocRow {
    id: string;
    invoice_date: string;
    invoice_series: string;
    invoice_number: string;
    currency: string;
    vat_amount: string;
    total: string;
    foreign_total: string | null;
    exchange_rate: string | null;
    payment_method: string | null;
    party_id: string | null;
    party_kind: string | null;
    party_name: string | null;
    party_tax_code: string | null;
    has_live_je: boolean;
    credit_331_amount: string;
    je_entry_date: string | null;
  }

  const [voucherScan, purchaseDocScan] = await Promise.all([
    scanPaginatedDecree441Rows<Decree441VoucherRow>({
      pageSize,
      hardCap,
      cursorOf: (row) => ({ date: row.voucher_date, id: row.id }),
      fetchPage: async (cursor, limit) => {
        const cursorClause = cursor
          ? sql`AND (v.voucher_date, v.id) > (${cursor.date}::date, ${cursor.id}::uuid)`
          : sql``;
        const { rows } = await sql<Decree441VoucherRow>`
          SELECT
            v.id::text AS id,
            v.voucher_type,
            v.number,
            pg_catalog.to_char(v.voucher_date, 'YYYY-MM-DD') AS voucher_date,
            v.amount::text AS amount,
            COALESCE(p.duplicate_of, v.party_id)::text AS party_id,
            COALESCE(kp.kind, p.kind) AS party_kind,
            COALESCE(kp.name, p.name) AS party_name,
            COALESCE(NULLIF(pg_catalog.btrim(kp.tax_code), ''), NULLIF(pg_catalog.btrim(p.tax_code), '')) AS party_tax_code,
            v.person_name,
            v.description,
            v.payroll_run_id::text AS payroll_run_id,
            v.payroll_payment_kind,
            v.supplier_payment_id::text AS supplier_payment_id,
            v.fx_settlements,
            q.payload -> 'invoiceAllocations' AS invoice_allocations,
            q.payload -> 'feeSettlement' AS fee_settlement,
            q.payload #>> '{matchedBy,invoice,series}' AS matched_invoice_series,
            q.payload #>> '{matchedBy,invoice,number}' AS matched_invoice_number,
            COALESCE(je_stats.debit_334_amount, 0)::text AS debit_334_amount,
            COALESCE(je_stats.debit_purchase_amount, 0)::text AS debit_purchase_amount,
            COALESCE(je_stats.debit_331_amount, 0)::text AS debit_331_amount,
            COALESCE(je_stats.touches_141, false) AS touches_141,
            COALESCE(je_stats.touches_remittance_333_338, false) AS touches_remittance_333_338
          FROM ludy_finance.cash_voucher v
          LEFT JOIN ludy_kernel.party p
            ON p.org_id = v.org_id AND p.id = v.party_id
          LEFT JOIN ludy_kernel.party kp
            ON kp.org_id = p.org_id AND kp.id = p.duplicate_of
          LEFT JOIN ludy_kernel.proposal q
            ON q.org_id = v.org_id AND q.id = v.proposal_id
          LEFT JOIN LATERAL (
            SELECT
              COALESCE(pg_catalog.sum(jl.debit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), '334')}), 0) AS debit_334_amount,
              COALESCE(pg_catalog.sum(jl.debit) FILTER (WHERE
                ${prefixConditionSql(sql.ref('jl.account_code'), '15')}
                OR ${prefixConditionSql(sql.ref('jl.account_code'), '21')}
                OR ${prefixConditionSql(sql.ref('jl.account_code'), '241')}
                OR ${prefixConditionSql(sql.ref('jl.account_code'), '242')}
                OR ${prefixConditionSql(sql.ref('jl.account_code'), '611')}
                OR ${prefixConditionSql(sql.ref('jl.account_code'), '62')}
                OR ${prefixConditionSql(sql.ref('jl.account_code'), '632')}
                OR ${prefixConditionSql(sql.ref('jl.account_code'), '64')}
              ), 0) AS debit_purchase_amount,
              COALESCE(pg_catalog.sum(jl.debit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), '331')}), 0) AS debit_331_amount,
              COALESCE(pg_catalog.bool_or(${prefixConditionSql(sql.ref('jl.account_code'), '141')}), false) AS touches_141,
              COALESCE(pg_catalog.bool_or(
                ${prefixConditionSql(sql.ref('jl.account_code'), '333')}
                OR ${prefixConditionSql(sql.ref('jl.account_code'), '338')}
              ), false) AS touches_remittance_333_338
            FROM ludy_finance.journal_entry e
            JOIN ludy_finance.journal_line jl
              ON jl.org_id = e.org_id AND jl.entry_id = e.id
            WHERE e.org_id = v.org_id
              AND e.legal_entity_id = v.legal_entity_id
              AND e.source_type = ${VOUCHER_SOURCE}
              AND e.source_id = v.id
              AND e.reverses_entry_id IS NULL
              AND ${latestRevision('e')}
          ) je_stats ON true
          WHERE v.org_id = ${ctx.orgId}::uuid
            AND v.legal_entity_id = ${entity}::uuid
            AND v.voucher_type = 'cash_payment'
            AND v.cash_account LIKE '111%'
            AND v.voucher_date >= ${b.from}::date
            AND v.voucher_date <= ${b.last}::date
            AND NOT ${reversedSource('v', VOUCHER_SOURCE)}
            ${cursorClause}
          ORDER BY v.voucher_date ASC, v.id ASC
          LIMIT ${limit}`.execute(ctx.trx);
        return rows;
      },
    }),
    scanPaginatedDecree441Rows<Decree441PurchaseDocRow>({
      pageSize,
      hardCap,
      cursorOf: (row) => ({ date: row.invoice_date, id: row.id }),
      fetchPage: async (cursor, limit) => {
        const cursorClause = cursor
          ? sql`AND (d.invoice_date, d.id) > (${cursor.date}::date, ${cursor.id}::uuid)`
          : sql``;
        const { rows } = await sql<Decree441PurchaseDocRow>`
          SELECT
            d.id::text AS id,
            pg_catalog.to_char(d.invoice_date, 'YYYY-MM-DD') AS invoice_date,
            d.invoice_series,
            d.invoice_number,
            d.currency,
            d.vat_amount::text AS vat_amount,
            d.total::text AS total,
            d.foreign_total::text AS foreign_total,
            d.exchange_rate::text AS exchange_rate,
            d.payment_method,
            COALESCE(p.duplicate_of, d.party_id)::text AS party_id,
            COALESCE(kp.kind, p.kind) AS party_kind,
            COALESCE(kp.name, p.name) AS party_name,
            COALESCE(NULLIF(pg_catalog.btrim(kp.tax_code), ''), NULLIF(pg_catalog.btrim(p.tax_code), '')) AS party_tax_code,
            COALESCE(doc_je.has_live_je, false) AS has_live_je,
            COALESCE(doc_je.credit_331_amount, 0)::text AS credit_331_amount,
            doc_je.je_entry_date
          FROM ludy_finance.purchase_document d
          LEFT JOIN ludy_kernel.party p
            ON p.org_id = d.org_id AND p.id = d.party_id
          LEFT JOIN ludy_kernel.party kp
            ON kp.org_id = p.org_id AND kp.id = p.duplicate_of
          LEFT JOIN LATERAL (
            SELECT
              pg_catalog.count(DISTINCT e.id) > 0 AS has_live_je,
              GREATEST(
                COALESCE(
                  pg_catalog.sum(jl.credit - jl.debit) FILTER (WHERE ${prefixConditionSql(sql.ref('jl.account_code'), '331')}),
                  0
                ),
                0
              ) AS credit_331_amount,
              pg_catalog.to_char(pg_catalog.max(e.entry_date), 'YYYY-MM-DD') AS je_entry_date
            FROM ludy_finance.journal_entry e
            JOIN ludy_finance.journal_line jl
              ON jl.org_id = e.org_id AND jl.entry_id = e.id
            WHERE e.org_id = d.org_id
              AND e.legal_entity_id = d.legal_entity_id
              AND e.source_type = ${INVOICE_SOURCE}
              AND e.source_id = d.id
              AND e.reverses_entry_id IS NULL
              AND ${latestRevision('e')}
              AND NOT EXISTS (
                SELECT 1 FROM ludy_finance.journal_entry r
                WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
              )
          ) doc_je ON true
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND d.legal_entity_id = ${entity}::uuid
            AND d.direction = 'purchase'
            AND d.invoice_date >= ${b.from}::date
            AND d.invoice_date <= ${b.last}::date
            AND (
              pg_catalog.lower(COALESCE(kp.kind, p.kind, '')) IN ('person', 'individual', 'household', 'household_business')
              OR (pg_catalog.btrim(d.invoice_number) = '' AND d.vat_amount = 0)
              OR pg_catalog.lower(COALESCE(kp.name, p.name, '')) LIKE '%hộ kinh doanh%'
              OR pg_catalog.lower(COALESCE(kp.name, p.name, '')) LIKE '%ho kinh doanh%'
              OR pg_catalog.lower(COALESCE(kp.name, p.name, '')) LIKE '%hkd %'
            )
            AND NOT EXISTS (
              SELECT 1 FROM ludy_finance.purchase_document_void v
              WHERE v.org_id = d.org_id AND v.document_id = d.id
            )
            ${cursorClause}
          ORDER BY d.invoice_date ASC, d.id ASC
          LIMIT ${limit}`.execute(ctx.trx);
        return rows;
      },
    }),
  ]);

  const docSettlements = await readVerifiedBankSettlementsChunked(
    ctx,
    entity,
    purchaseDocScan.rows.map((d) => d.id),
    pageSize,
  );

  const docPurchases: CitDecree441CashPurchaseInput[] = [];
  const docMetaById = new Map<
    string,
    {
      reference: string;
      counterparty: string | null;
      partyId: string | null;
      invoiceDate: string;
      postingDate: string | null;
      invoiceSeries: string;
      invoiceNumber: string;
      apEligibleAmount: ReturnType<typeof money>;
    }
  >();
  for (const d of purchaseDocScan.rows) {
    const isVnd = d.currency.trim().toUpperCase() === 'VND';
    const vndAmount = isVnd
      ? d.total
      : d.exchange_rate !== null
        ? canonical(money(d.foreign_total ?? d.total).times(money(d.exchange_rate)))
        : null;
    if (vndAmount === null) continue;
    const totalDec = money(vndAmount);
    const settledDec = docSettlements.paidByCheck.has(d.id)
      ? totalDec
      : (docSettlements.bankSettledByDoc.get(d.id) ?? money(0));
    const hasVerifiedBankSettlement =
      docSettlements.paidByCheck.has(d.id) || (totalDec.greaterThan(0) && settledDec.greaterThanOrEqualTo(totalDec));
    const unpaidDec = Decimal.max(money(0), totalDec.minus(settledDec));
    const apEligibleAmount = d.has_live_je ? Decimal.min(unpaidDec, money(d.credit_331_amount)) : money(0);
    const isForm01TndnDocument = d.invoice_number.trim() === '' && money(d.vat_amount).isZero();
    const series = d.invoice_series.trim();
    const num = d.invoice_number.trim();
    const reference = series && num ? `${series}-${num}` : num || series || '01/TNDN';
    docMetaById.set(d.id, {
      reference,
      counterparty: d.party_name?.trim() || null,
      partyId: d.party_id,
      invoiceDate: d.invoice_date,
      postingDate: d.je_entry_date,
      invoiceSeries: d.invoice_series,
      invoiceNumber: d.invoice_number,
      apEligibleAmount,
    });
    docPurchases.push({
      id: d.id,
      sourceKind: 'purchase_document',
      transactionDate: d.invoice_date,
      amount: vndAmount,
      paymentMethod: d.payment_method,
      partyId: d.party_id,
      partyKind: d.party_kind,
      sellerName: d.party_name,
      sellerTaxCode: d.party_tax_code,
      isAgriculturalOrList01Tndn: isForm01TndnDocument,
      hasVerifiedBankSettlement,
    });
  }

  // Scope Dr 331 cash voucher deduplication strictly to explicitly linked flagged documents first,
  // then chronologically to same-party flagged documents dated on or before the voucher date (#12060).
  const flaggedDocCandidates = findCitDecree441PurchaseCandidates(docPurchases);
  const flaggedDocBudgets: CitDecree441FlaggedDocBudget[] = [];
  for (const c of flaggedDocCandidates) {
    const meta = docMetaById.get(c.id);
    if (!meta) continue;
    const budget = Decimal.min(money(c.amount), meta.apEligibleAmount);
    if (!budget.greaterThan(0)) continue;
    flaggedDocBudgets.push({
      documentId: c.id,
      partyId: meta.partyId,
      invoiceDate: meta.invoiceDate,
      postingDate: meta.postingDate,
      invoiceSeries: meta.invoiceSeries,
      invoiceNumber: meta.invoiceNumber,
      apDedupBudget: canonical(budget),
    });
  }

  const payrollPayments: CitDecree441CashPayrollInput[] = [];
  const purchaseCandidateVouchers: Decree441VoucherRow[] = [];
  const voucherDedupInputs: CitDecree441ApVoucherDedupInput[] = [];
  const voucherMetaById = new Map<string, { reference: string; counterparty: string | null }>();

  for (const v of voucherScan.rows) {
    voucherMetaById.set(v.id, {
      reference: voucherCode(v.voucher_type, Number(v.number)),
      counterparty: v.party_name?.trim() || v.person_name?.trim() || null,
    });
    if (isExcludedPayrollRemittanceKind(v.payroll_payment_kind)) continue;

    const debit334 = money(v.debit_334_amount);
    const touches334 = debit334.greaterThan(0);
    const payrollAmount = touches334 ? canonical(debit334) : v.amount;
    const payrollInput: CitDecree441CashPayrollInput = {
      id: v.id,
      voucherDate: v.voucher_date,
      amount: payrollAmount,
      partyId: v.party_id,
      personName: v.person_name,
      description: v.description,
      payrollRunId: v.payroll_run_id,
      payrollPaymentKind: v.payroll_payment_kind,
      touchesAccount334: touches334,
      touchesRemittanceAccount: v.touches_remittance_333_338,
    };
    if (isCashPayrollOrBonusCandidate(payrollInput)) {
      payrollPayments.push(payrollInput);
      continue;
    }

    if (v.touches_141 || v.supplier_payment_id !== null) continue;

    purchaseCandidateVouchers.push(v);
    voucherDedupInputs.push({
      voucherId: v.id,
      voucherDate: v.voucher_date,
      partyId: v.party_id,
      debitPurchaseAmount: v.debit_purchase_amount,
      debit331Amount: v.debit_331_amount,
      settlementLinks: extractCitDecree441SettlementLinks({
        fxSettlements: v.fx_settlements,
        invoiceAllocations: v.invoice_allocations,
        feeSettlement: v.fee_settlement,
        matchedInvoiceSeries: v.matched_invoice_series,
        matchedInvoiceNumber: v.matched_invoice_number,
      }),
    });
  }

  const resolvedPurchaseAmountByVoucher = resolveCitDecree441VoucherPurchaseAmounts({
    flaggedDocs: flaggedDocBudgets,
    vouchers: voucherDedupInputs,
  });

  const voucherPurchases: CitDecree441CashPurchaseInput[] = [];
  for (const v of purchaseCandidateVouchers) {
    const purchaseAmt = resolvedPurchaseAmountByVoucher.get(v.id);
    if (purchaseAmt === undefined) continue;
    voucherPurchases.push({
      id: v.id,
      sourceKind: 'cash_voucher',
      transactionDate: v.voucher_date,
      amount: purchaseAmt,
      partyId: v.party_id,
      partyKind: v.party_kind,
      sellerName: v.party_name ?? v.person_name,
      sellerTaxCode: v.party_tax_code,
      description: v.description,
      isEmployeeAdvance: v.touches_141,
      hasPurchaseDebitAccount: true,
    });
  }

  const evaluated = evaluateCitDecree441Exceptions({
    purchases: [...docPurchases, ...voucherPurchases],
    payrollPayments,
  });

  const candidates: TaxRiskDecree441Candidate[] = [
    ...evaluated.purchaseCandidates.map((c): TaxRiskDecree441Candidate => {
      const docMeta = docMetaById.get(c.id);
      const voucherMeta = voucherMetaById.get(c.id);
      const sourceKind: 'cash_voucher' | 'purchase_document' = docMeta ? 'purchase_document' : 'cash_voucher';
      const meta = docMeta ?? voucherMeta;
      return {
        id: c.id,
        findingCode: 'cit_decree441_cash_purchase_review',
        sourceKind,
        reference: meta?.reference ?? '01/TNDN',
        transactionDate: c.transactionDate,
        counterparty: meta?.counterparty ?? null,
        amount: c.amount,
        groupDayTotal: c.groupDayTotal,
        category: c.category,
        triggerReason: c.triggerReason,
        legalRefId: c.legalRefId,
      };
    }),
    ...evaluated.payrollCandidates.map((c): TaxRiskDecree441Candidate => {
      const meta = voucherMetaById.get(c.id);
      return {
        id: c.id,
        findingCode: 'cit_decree441_cash_payroll_review',
        sourceKind: 'cash_voucher',
        reference: meta?.reference ?? 'PC',
        transactionDate: c.transactionDate,
        counterparty: meta?.counterparty ?? null,
        amount: c.amount,
        groupDayTotal: c.groupDayTotal,
        category: c.category,
        triggerReason: c.triggerReason,
        legalRefId: c.legalRefId,
      };
    }),
  ].sort((a, bItem) => {
    if (a.transactionDate !== bItem.transactionDate) {
      return bItem.transactionDate.localeCompare(a.transactionDate);
    }
    if (a.findingCode !== bItem.findingCode) {
      return a.findingCode.localeCompare(bItem.findingCode);
    }
    if (a.reference !== bItem.reference) {
      return a.reference.localeCompare(bItem.reference);
    }
    return a.id.localeCompare(bItem.id);
  });

  return {
    purchaseCount: evaluated.purchaseCandidateCount,
    purchaseAmount: evaluated.purchaseCandidateTotal,
    payrollCount: evaluated.payrollCandidateCount,
    payrollAmount: evaluated.payrollCandidateTotal,
    candidates,
    vouchersScanned: voucherScan.rows.length,
    purchaseDocumentsScanned: purchaseDocScan.rows.length,
    vouchersTruncated: voucherScan.truncated,
    purchaseDocumentsTruncated: purchaseDocScan.truncated,
    truncated: voucherScan.truncated || purchaseDocScan.truncated,
  };
}

// Pair 7 helper: CIT deductibility (Decree 132 30% EBITDA, Circular 96 TK 811 / charter capital / welfare,
// Decree 441/2026 non-cash exceptions) and 80% provisional CIT (Decree 126/2020 & Decree 91/2022).
// Returns applicable: false for household entities.
async function readCitDeductibilityProvisionalFacts(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
  today: string,
): Promise<TaxRiskPair7Facts> {
  const year = Number(b.month.slice(0, 4));
  const monthNumber = Number(b.month.slice(5, 7));
  const yearStart = `${year}-01-01`;

  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('kind')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', entity)
    .executeTakeFirstOrThrow();

  if (entityRow.kind === 'household') {
    return {
      applicable: false,
      year,
      monthNumber,
      today,
      hasRelatedPartyTransactions: false,
      interestExpense6351: '0',
      interestIncome515: '0',
      operatingProfit: '0',
      depreciation: '0',
      priorDisallowedInterestCarryforward: [],
      tk811TotalDebit: '0',
      tk811EntryCount: 0,
      tk811PenaltyEntryCount: 0,
      registeredCharterCapital: null,
      paidInCapital4111: '0',
      ytdWelfareExpense: '0',
      ytd334SalaryCredit: '0',
      citEstimateYtd: null,
      provisionalPaid3334: '0',
    };
  }

  const yearInputs = (await readYearInputs(ctx, entity, year)).thisYear;
  const paymentCutoff = provisionalCitPaymentCutoff(year, monthNumber, b.last);

  const [ytdRes, capRes, tk811Res, prov3334Res, decree441Res] = await Promise.all([
    sql<{
      interest_6351: string;
      interest_515: string;
      operating_profit: string;
      depreciation_214: string;
      welfare_3532: string;
      welfare_direct: string;
      salary_334_credit: string;
    }>`
      WITH scoped_lines AS (
        SELECT
          l.account_code,
          l.debit,
          l.credit,
          e.source_type,
          COALESCE(e.description, '') AS description,
          EXISTS (
            SELECT 1 FROM ludy_finance.journal_line c911
            WHERE c911.org_id = e.org_id AND c911.entry_id = e.id
              AND ${prefixConditionSql(sql.ref('c911.account_code'), '911')}
          ) AS touches_911,
          EXISTS (
            SELECT 1 FROM ludy_finance.journal_line c3532
            WHERE c3532.org_id = e.org_id AND c3532.entry_id = e.id
              AND ${prefixConditionSql(sql.ref('c3532.account_code'), '3532')}
          ) AS touches_3532
        FROM ludy_finance.journal_line l
        JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
        WHERE l.org_id = ${ctx.orgId}::uuid
          AND l.legal_entity_id = ${entity}::uuid
          AND e.entry_date >= ${yearStart}::date
          AND e.entry_date <= ${b.last}::date
          AND e.reverses_entry_id IS NULL
          AND ${latestRevision('e')}
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.journal_entry r
            WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
          )
          AND (
            ${prefixConditionSql(sql.ref('l.account_code'), '511')}
            OR ${prefixConditionSql(sql.ref('l.account_code'), '521')}
            OR ${prefixConditionSql(sql.ref('l.account_code'), '515')}
            OR ${prefixConditionSql(sql.ref('l.account_code'), '627')}
            OR ${prefixConditionSql(sql.ref('l.account_code'), '632')}
            OR ${prefixConditionSql(sql.ref('l.account_code'), '635')}
            OR ${prefixConditionSql(sql.ref('l.account_code'), '641')}
            OR ${prefixConditionSql(sql.ref('l.account_code'), '642')}
            OR ${prefixConditionSql(sql.ref('l.account_code'), '214')}
            OR ${prefixConditionSql(sql.ref('l.account_code'), '3532')}
            OR ${prefixConditionSql(sql.ref('l.account_code'), '334')}
          )
      )
      SELECT
        COALESCE(pg_catalog.sum(debit - credit) FILTER (
          WHERE NOT touches_911 AND ${prefixConditionSql(sql.ref('account_code'), '6351')}
        ), 0)::text AS interest_6351,
        COALESCE(pg_catalog.sum(credit - debit) FILTER (
          WHERE NOT touches_911 AND ${prefixConditionSql(sql.ref('account_code'), '515')}
        ), 0)::text AS interest_515,
        COALESCE(pg_catalog.sum(credit - debit) FILTER (
          WHERE NOT touches_911 AND (
            ${prefixConditionSql(sql.ref('account_code'), '511')}
            OR ${prefixConditionSql(sql.ref('account_code'), '521')}
            OR ${prefixConditionSql(sql.ref('account_code'), '515')}
            OR ${prefixConditionSql(sql.ref('account_code'), '632')}
            OR ${prefixConditionSql(sql.ref('account_code'), '635')}
            OR ${prefixConditionSql(sql.ref('account_code'), '641')}
            OR ${prefixConditionSql(sql.ref('account_code'), '642')}
          )
        ), 0)::text AS operating_profit,
        COALESCE(pg_catalog.sum(credit) FILTER (
          WHERE source_type <> 'finance.opening_balance' AND ${prefixConditionSql(sql.ref('account_code'), '214')}
        ), 0)::text AS depreciation_214,
        COALESCE(pg_catalog.sum(debit) FILTER (
          WHERE source_type <> 'finance.opening_balance' AND ${prefixConditionSql(sql.ref('account_code'), '3532')}
        ), 0)::text AS welfare_3532,
        COALESCE(pg_catalog.sum(debit) FILTER (
          WHERE NOT touches_911 AND NOT touches_3532
            AND (
              ${prefixConditionSql(sql.ref('account_code'), '641')}
              OR ${prefixConditionSql(sql.ref('account_code'), '642')}
              OR ${prefixConditionSql(sql.ref('account_code'), '627')}
            )
            AND (
              pg_catalog.lower(description) LIKE '%phúc lợi%'
              OR pg_catalog.lower(description) LIKE '%nghỉ mát%'
              OR pg_catalog.lower(description) LIKE '%hiếu hỉ%'
              OR pg_catalog.lower(description) LIKE '%du lịch nhân viên%'
              OR pg_catalog.lower(description) LIKE '%khám sức khỏe%'
              OR pg_catalog.lower(description) LIKE '%hỗ trợ gia đình%'
              OR pg_catalog.lower(description) LIKE '%welfare%'
            )
        ), 0)::text AS welfare_direct,
        COALESCE(pg_catalog.sum(credit) FILTER (
          WHERE source_type <> 'finance.opening_balance' AND ${prefixConditionSql(sql.ref('account_code'), '334')}
        ), 0)::text AS salary_334_credit
      FROM scoped_lines`.execute(ctx.trx),
    sql<{ paid_in_4111: string }>`
      SELECT COALESCE(pg_catalog.sum(l.credit - l.debit), 0)::text AS paid_in_4111
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${entity}::uuid
        AND ${prefixConditionSql(sql.ref('l.account_code'), '4111')}
        AND e.entry_date <= ${b.last}::date
        AND e.reverses_entry_id IS NULL
        AND ${latestRevision('e')}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
        )`.execute(ctx.trx),
    sql<{ debit_total: string; entry_count: string; penalty_entry_count: string }>`
      SELECT
        COALESCE(pg_catalog.sum(l.debit), 0)::text AS debit_total,
        pg_catalog.count(DISTINCT e.id)::text AS entry_count,
        pg_catalog.count(DISTINCT e.id) FILTER (
          WHERE pg_catalog.lower(COALESCE(e.description, '')) LIKE '%phạt%'
             OR pg_catalog.lower(COALESCE(e.description, '')) LIKE '%chậm nộp%'
             OR pg_catalog.lower(COALESCE(e.description, '')) LIKE '%vi phạm hành chính%'
             OR pg_catalog.lower(COALESCE(e.description, '')) LIKE '%truy thu%'
        )::text AS penalty_entry_count
      FROM ludy_finance.journal_line l
      JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${entity}::uuid
        AND ${prefixConditionSql(sql.ref('l.account_code'), '811')}
        AND l.debit > 0
        AND e.entry_date >= ${yearStart}::date
        AND e.entry_date <= ${b.last}::date
        AND e.reverses_entry_id IS NULL
        AND ${latestRevision('e')}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_line c
          WHERE c.org_id = e.org_id AND c.entry_id = e.id
            AND ${prefixConditionSql(sql.ref('c.account_code'), '911')}
        )`.execute(ctx.trx),
    monthNumber >= 10
      ? sql<{ entry_date: string; debit: string; description: string }>`
          SELECT
            pg_catalog.to_char(e.entry_date, 'YYYY-MM-DD') AS entry_date,
            COALESCE(pg_catalog.sum(l.debit), 0)::text AS debit,
            COALESCE(e.description, '') AS description
          FROM ludy_finance.journal_line l
          JOIN ludy_finance.journal_entry e ON e.org_id = l.org_id AND e.id = l.entry_id
          WHERE l.org_id = ${ctx.orgId}::uuid
            AND l.legal_entity_id = ${entity}::uuid
            AND ${prefixConditionSql(sql.ref('l.account_code'), '3334')}
            AND l.debit > 0
            AND e.source_type <> 'finance.opening_balance'
            AND e.entry_date >= ${yearStart}::date
            AND e.entry_date <= ${paymentCutoff}::date
            AND e.reverses_entry_id IS NULL
            AND ${latestRevision('e')}
            AND NOT EXISTS (
              SELECT 1 FROM ludy_finance.journal_entry r
              WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
            )
          GROUP BY e.entry_date, COALESCE(e.description, '')`.execute(ctx.trx)
      : Promise.resolve({ rows: [] as { entry_date: string; debit: string; description: string }[] }),
    year >= CIT_DECREE_441_EFFECTIVE_TAX_YEAR
      ? readCitDecree441Candidates(ctx, entity, b)
      : Promise.resolve<CitDecree441ScanResult>({
          purchaseCount: 0,
          purchaseAmount: '0',
          payrollCount: 0,
          payrollAmount: '0',
          candidates: [] as TaxRiskDecree441Candidate[],
          vouchersScanned: 0,
          purchaseDocumentsScanned: 0,
          vouchersTruncated: false,
          purchaseDocumentsTruncated: false,
          truncated: false,
        }),
  ]);

  const ytdRow = ytdRes.rows[0];
  const ytdWelfare = money(ytdRow?.welfare_3532 ?? '0').plus(money(ytdRow?.welfare_direct ?? '0'));
  const tk811Row = tk811Res.rows[0];
  const tk811Total = money(tk811Row?.debit_total ?? '0');
  const tk811EntryCount = Number(tk811Row?.entry_count ?? 0);
  const tk811PenaltyEntryCount = Number(tk811Row?.penalty_entry_count ?? 0);

  let citEstimateYtd: string | null = null;
  let citCalendarYear = true;
  if (monthNumber >= 10 && year >= CIT_RATE_FIRST_YEAR) {
    const est = await financeCitEstimate(ctx, { quarter: `${year}-Q4`, legalEntityId: entity }, b.last);
    citCalendarYear = est.calendarYear;
    if (est.calendarYear) {
      citEstimateYtd = est.estimateYtd;
    }
  }

  const provisionalPaid3334 = sumProvisionalCitPayments3334({
    year,
    monthNumber,
    periodLastDate: b.last,
    entries: prov3334Res.rows.map((r) => ({
      entryDate: r.entry_date,
      debit: r.debit,
      description: r.description,
    })),
  });

  return {
    applicable: true,
    year,
    monthNumber,
    today,
    hasRelatedPartyTransactions: yearInputs.hasRelatedPartyTransactions,
    interestExpense6351: canonical(money(ytdRow?.interest_6351 ?? '0')),
    interestIncome515: canonical(money(ytdRow?.interest_515 ?? '0')),
    operatingProfit: canonical(money(ytdRow?.operating_profit ?? '0')),
    depreciation: canonical(money(ytdRow?.depreciation_214 ?? '0')),
    priorDisallowedInterestCarryforward: yearInputs.priorDisallowedInterestCarryforward,
    tk811TotalDebit: canonical(tk811Total),
    tk811EntryCount,
    tk811PenaltyEntryCount,
    registeredCharterCapital: yearInputs.registeredCharterCapital,
    paidInCapital4111: canonical(money(capRes.rows[0]?.paid_in_4111 ?? '0')),
    ytdWelfareExpense: canonical(ytdWelfare),
    ytd334SalaryCredit: canonical(money(ytdRow?.salary_334_credit ?? '0')),
    citEstimateYtd,
    provisionalPaid3334,
    calendarYear: citCalendarYear,
    decree441PurchaseCandidateCount: decree441Res.purchaseCount,
    decree441PurchaseCandidateAmount: decree441Res.purchaseAmount,
    decree441PayrollCandidateCount: decree441Res.payrollCount,
    decree441PayrollCandidateAmount: decree441Res.payrollAmount,
    decree441Candidates: decree441Res.candidates,
    decree441Truncated: decree441Res.truncated,
    decree441VouchersScanned: decree441Res.vouchersScanned,
    decree441PurchaseDocumentsScanned: decree441Res.purchaseDocumentsScanned,
    decree441VouchersTruncated: decree441Res.vouchersTruncated,
    decree441PurchaseDocumentsTruncated: decree441Res.purchaseDocumentsTruncated,
    decree441ScanTruncated: decree441Res.truncated,
  };
}

async function readLatestTaxRiskExplanations(
  ctx: QueryContext,
  entity: string,
  period: string,
): Promise<Map<string, TaxRiskExplanationLatest>> {
  const { rows } = await sql<{
    finding_key: string;
    version: number;
    disposition: TaxRiskExplanationDisposition;
    evidence_fingerprint: string;
    evidence_snapshot: unknown;
    created_at: Date | string;
  }>`
    SELECT DISTINCT ON (e.finding_key)
      e.finding_key,
      e.version,
      e.disposition,
      e.evidence_fingerprint,
      e.evidence_snapshot,
      e.created_at
    FROM ludy_finance.tax_risk_explanation e
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.legal_entity_id = ${entity}::uuid
      AND e.period = ${period}
    ORDER BY e.finding_key, e.version DESC
    LIMIT 200`.execute(ctx.trx);

  const map = new Map<string, TaxRiskExplanationLatest>();
  for (const row of rows) {
    const createdAt = row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at);
    map.set(row.finding_key, {
      findingKey: row.finding_key,
      version: Number(row.version),
      disposition: row.disposition,
      evidenceFingerprint: row.evidence_fingerprint,
      evidenceSnapshot: parseTaxRiskEvidenceSnapshot(row.evidence_snapshot),
      createdAt,
    });
  }
  return map;
}

function portalCheckFromShared(shared: SharedPortalCheck): {
  portalListUploaded: boolean;
  missingPortalCount: number;
  amountMismatchCount: number;
} {
  return {
    portalListUploaded: shared.purchase !== null || shared.sale !== null,
    missingPortalCount: (shared.purchase?.missing ?? 0) + (shared.sale?.missing ?? 0),
    amountMismatchCount: (shared.purchase?.amountMismatch ?? 0) + (shared.sale?.amountMismatch ?? 0),
  };
}

async function resolveSupplierRiskCitRate(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
): Promise<string> {
  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('kind')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', entity)
    .executeTakeFirst();
  if (entityRow?.kind === 'household') return '0';

  const year = Number(b.month.slice(0, 4));
  const monthNumber = Number(b.month.slice(5, 7));
  if (!Number.isInteger(year) || year < CIT_RATE_FIRST_YEAR) {
    return DEFAULT_CIT_EXPOSURE_RATE;
  }
  const quarter = `${year}-Q${Math.ceil(monthNumber / 3)}`;
  try {
    const est = await financeCitEstimate(ctx, { quarter, legalEntityId: entity }, b.last);
    return money(est.rate.percent).dividedBy(100).toFixed();
  } catch (err) {
    if (err instanceof DomainError && err.code === 'CIT_TT58_PERCENTAGE_METHOD') {
      return '0';
    }
    return DEFAULT_CIT_EXPOSURE_RATE;
  }
}

export interface SupplierRiskScanDeps {
  readonly mstStatusCache?: SupplierMstStatusCache | undefined;
  readonly fetchMstStatus?: SupplierMstLookupDeps['fetchStatus'];
}

// Wave 7A-1A (#10814): bounded, tenant-scoped (org_id + legal_entity_id under caller RLS)
// Supplier Risk & 5M Split-Invoice Scanner. Zero N+1 loops: 1 bounded document query + batched
// SQL-aggregated enrichment queries over scanned docIds and normalized seller tax codes.
// Wave 32-1 (#13399): resolves supplier MST operating status via entity-scoped SupplierMstStatusCache
// and lookupSupplierMstStatus (zero-egress safe when unconfigured), preserving expired risky statuses
// and emitting SUPPLIER_MST_STATUS_UNVERIFIED / missing_source warnings rather than fabricating 'active'.
async function readSupplierRiskScan(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
  today: string,
  limit?: number,
  deps?: SupplierRiskScanDeps,
): Promise<SupplierRiskScanResult> {
  // Use actual current date for overdue evaluation so mid-month checks never flag future due dates as overdue.
  const asOfDate = today;

  const [rawDocsRes, citRate] = await Promise.all([
    sql<{
      id: string;
      invoice_date: string;
      due_date: string | null;
      canonical_party_id: string | null;
      tax_code: string | null;
      invoice_series: string;
      invoice_number: string;
      subtotal: string;
      vat_amount: string;
      total: string;
      payment_method: string | null;
    }>`
      SELECT
        d.id,
        pg_catalog.to_char(d.invoice_date, 'YYYY-MM-DD') AS invoice_date,
        pg_catalog.to_char(d.due_date, 'YYYY-MM-DD') AS due_date,
        COALESCE(p.duplicate_of, d.party_id)::text AS canonical_party_id,
        COALESCE(NULLIF(pg_catalog.btrim(kp.tax_code), ''), NULLIF(pg_catalog.btrim(p.tax_code), '')) AS tax_code,
        d.invoice_series,
        d.invoice_number,
        d.subtotal::text AS subtotal,
        d.vat_amount::text AS vat_amount,
        d.total::text AS total,
        d.payment_method
      FROM ludy_finance.purchase_document d
      LEFT JOIN ludy_kernel.party p
        ON p.org_id = d.org_id AND p.id = d.party_id
      LEFT JOIN ludy_kernel.party kp
        ON kp.org_id = p.org_id AND kp.id = p.duplicate_of
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.legal_entity_id = ${entity}::uuid
        AND d.direction = 'purchase'
        AND d.invoice_date >= (${b.from}::date - 6)
        AND d.invoice_date <= ${b.last}::date
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.purchase_document_void v
          WHERE v.org_id = d.org_id AND v.document_id = d.id
        )
      ORDER BY d.invoice_date DESC, d.id ASC
      LIMIT ${SUPPLIER_RISK_SCAN_DOC_LIMIT + 1}`.execute(ctx.trx),
    resolveSupplierRiskCitRate(ctx, entity, b),
  ]);
  const rawDocs = rawDocsRes.rows;

  const sourceTruncated = rawDocs.length > SUPPLIER_RISK_SCAN_DOC_LIMIT;
  const docs = sourceTruncated ? rawDocs.slice(0, SUPPLIER_RISK_SCAN_DOC_LIMIT) : rawDocs;

  if (docs.length === 0) {
    return scanSupplierRisk([], {
      asOfDate,
      periodFrom: b.from,
      periodTo: b.last,
      ...(limit !== undefined ? { limit } : {}),
      sourceTruncated: false,
    });
  }

  const docIds = docs.map((d) => d.id);
  const taxCodeSet = new Set<string>();
  for (const d of docs) {
    const raw = d.tax_code?.trim();
    if (raw) {
      taxCodeSet.add(raw);
      const seller = normalizeSellerKey(raw, null);
      if (seller?.normalizedTaxCode) taxCodeSet.add(seller.normalizedTaxCode);
    }
  }
  const taxCodes = [...taxCodeSet];

  const [vatChecksRes, paidPaymentsRes, matchedVouchersRes, lineFlagsRes, ledgerFlagsRes, stockMoveRes, supportFilesRes, taxCacheRes] =
    await Promise.all([
      sql<{ document_id: string; outcome: string }>`
        SELECT DISTINCT ON (c.document_id)
          c.document_id::text AS document_id,
          c.outcome
        FROM ludy_finance.input_vat_check c
        WHERE c.org_id = ${ctx.orgId}::uuid
          AND c.legal_entity_id = ${entity}::uuid
          AND c.document_id = ANY(${docIds}::uuid[])
        ORDER BY c.document_id, c.created_at DESC, c.id DESC`.execute(ctx.trx),
      sql<{ document_id: string; paid_amount: string }>`
        SELECT
          sp.purchase_document_id::text AS document_id,
          COALESCE(pg_catalog.sum(sp.amount), 0)::text AS paid_amount
        FROM ludy_finance.supplier_payment sp
        WHERE sp.org_id = ${ctx.orgId}::uuid
          AND sp.legal_entity_id = ${entity}::uuid
          AND sp.purchase_document_id = ANY(${docIds}::uuid[])
          AND sp.status = 'paid'
          AND pg_catalog.upper(pg_catalog.btrim(sp.currency)) = 'VND'
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.cash_voucher cv
            WHERE cv.org_id = sp.org_id
              AND cv.legal_entity_id = sp.legal_entity_id
              AND cv.supplier_payment_id = sp.id
              AND ${reversedSource('cv', VOUCHER_SOURCE)}
          )
        GROUP BY sp.purchase_document_id`.execute(ctx.trx),
      sql<{ document_id: string; voucher_amount: string }>`
        WITH target_docs AS (
          SELECT
            d.id,
            COALESCE(pd.duplicate_of, d.party_id) AS party_group_id,
            d.invoice_series,
            d.invoice_number
          FROM ludy_finance.purchase_document d
          LEFT JOIN ludy_kernel.party pd
            ON pd.org_id = d.org_id AND pd.id = d.party_id
          WHERE d.org_id = ${ctx.orgId}::uuid
            AND d.legal_entity_id = ${entity}::uuid
            AND d.id = ANY(${docIds}::uuid[])
        ),
        target_party_ids AS (
          SELECT
            p.id AS raw_party_id,
            COALESCE(p.duplicate_of, p.id) AS party_group_id
          FROM ludy_kernel.party p
          WHERE p.org_id = ${ctx.orgId}::uuid
            AND (
              p.id IN (SELECT party_group_id FROM target_docs WHERE party_group_id IS NOT NULL)
              OR p.duplicate_of IN (SELECT party_group_id FROM target_docs WHERE party_group_id IS NOT NULL)
            )
        ),
        active_bank_vouchers AS (
          SELECT
            cv.org_id,
            cv.id AS voucher_id,
            tp.party_group_id,
            cv.amount,
            cv.fx_settlements,
            q.payload AS proposal_payload
          FROM target_party_ids tp
          JOIN ludy_finance.cash_voucher cv
            ON cv.org_id = ${ctx.orgId}::uuid
           AND cv.party_id = tp.raw_party_id
           AND cv.party_id IS NOT NULL
           AND cv.legal_entity_id = ${entity}::uuid
           AND cv.voucher_type = 'bank_debit'
           AND cv.supplier_payment_id IS NULL
          LEFT JOIN ludy_kernel.proposal q
            ON q.org_id = cv.org_id
           AND q.id = cv.proposal_id
        ),
        per_voucher_doc AS (
          -- 1. Explicit per-invoice allocations (payload.invoiceAllocations)
          SELECT
            td.id AS document_id,
            bv.org_id,
            bv.voucher_id,
            (elem ->> 'amount')::numeric AS applied
          FROM active_bank_vouchers bv
          CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
            CASE
              WHEN bv.proposal_payload IS NOT NULL
                AND pg_catalog.jsonb_typeof(bv.proposal_payload -> 'invoiceAllocations') = 'array'
              THEN bv.proposal_payload -> 'invoiceAllocations'
              ELSE '[]'::jsonb
            END
          ) AS elem
          JOIN target_docs td
            ON td.party_group_id = bv.party_group_id
           AND td.id::text = pg_catalog.lower(elem ->> 'documentId')
          WHERE (elem ->> 'amount') ~ '^[0-9]{1,15}$'
          UNION ALL
          -- 2. Net-of-fee bank settlements (payload.feeSettlement)
          SELECT
            td.id AS document_id,
            bv.org_id,
            bv.voucher_id,
            (bv.proposal_payload #>> '{feeSettlement,invoiceOpenAmount}')::numeric AS applied
          FROM active_bank_vouchers bv
          JOIN target_docs td
            ON td.party_group_id = bv.party_group_id
           AND td.id::text = pg_catalog.lower(bv.proposal_payload #>> '{feeSettlement,documentId}')
          WHERE bv.proposal_payload IS NOT NULL
            AND pg_catalog.jsonb_typeof(bv.proposal_payload -> 'feeSettlement') = 'object'
            AND (bv.proposal_payload #>> '{feeSettlement,invoiceOpenAmount}') ~ '^[0-9]{1,15}$'
          UNION ALL
          -- 3. FX settlements (cash_voucher.fx_settlements bookVnd)
          SELECT
            td.id AS document_id,
            bv.org_id,
            bv.voucher_id,
            (elem ->> 'bookVnd')::numeric AS applied
          FROM active_bank_vouchers bv
          CROSS JOIN LATERAL pg_catalog.jsonb_array_elements(
            CASE
              WHEN bv.fx_settlements IS NOT NULL
                AND pg_catalog.jsonb_typeof(bv.fx_settlements) = 'array'
              THEN bv.fx_settlements
              ELSE '[]'::jsonb
            END
          ) AS elem
          JOIN target_docs td
            ON td.id::text = pg_catalog.lower(elem ->> 'documentId')
          WHERE (elem ->> 'bookVnd') ~ '^[0-9]+(\\.[0-9]+)?$'
          UNION ALL
          -- 4. Single-invoice proposal matchedBy.invoice fallback (capped to actual 331 payable debit)
          SELECT
            td.id AS document_id,
            bv.org_id,
            bv.voucher_id,
            GREATEST(0, LEAST(bv.amount::numeric, COALESCE(x.settled_331, 0))) AS applied
          FROM active_bank_vouchers bv
          JOIN target_docs td
            ON td.party_group_id = bv.party_group_id
           AND td.invoice_series = bv.proposal_payload #>> '{matchedBy,invoice,series}'
           AND td.invoice_number = bv.proposal_payload #>> '{matchedBy,invoice,number}'
          CROSS JOIN LATERAL (
            SELECT COALESCE(pg_catalog.sum(l.debit - l.credit), 0) AS settled_331
            FROM ludy_finance.journal_entry e
            JOIN ludy_finance.journal_line l
              ON l.org_id = e.org_id AND l.entry_id = e.id
            WHERE e.org_id = ${ctx.orgId}::uuid
              AND e.legal_entity_id = ${entity}::uuid
              AND e.source_type = ${VOUCHER_SOURCE}
              AND e.source_id = bv.voucher_id
              AND e.reverses_entry_id IS NULL
              AND ${latestRevision('e')}
              AND ${prefixConditionSql(sql.ref('l.account_code'), '331')}
          ) x
          WHERE bv.fx_settlements IS NULL
            AND bv.proposal_payload IS NOT NULL
            AND pg_catalog.jsonb_typeof(bv.proposal_payload -> 'invoiceAllocations') IS DISTINCT FROM 'array'
            AND pg_catalog.jsonb_typeof(bv.proposal_payload -> 'feeSettlement') IS DISTINCT FROM 'object'
            AND bv.proposal_payload #>> '{matchedBy,invoice,number}' IS NOT NULL
        ),
        deduped AS (
          SELECT document_id, org_id, voucher_id AS id, pg_catalog.max(applied) AS applied
          FROM per_voucher_doc
          GROUP BY document_id, org_id, voucher_id
        ),
        live_deduped AS (
          SELECT d.document_id, d.applied
          FROM deduped d
          WHERE NOT ${reversedSource('d', VOUCHER_SOURCE)}
        )
        SELECT
          document_id::text AS document_id,
          COALESCE(pg_catalog.sum(applied), 0)::text AS voucher_amount
        FROM live_deduped
        GROUP BY document_id`.execute(ctx.trx),
      sql<{
        document_id: string;
        has_expense: boolean;
        has_inventory_or_asset: boolean;
        has_po_link: boolean;
      }>`
        SELECT
          pl.document_id::text AS document_id,
          COALESCE(pg_catalog.bool_or(
            pl.debit_account LIKE '641%'
            OR pl.debit_account LIKE '642%'
            OR pl.debit_account LIKE '627%'
            OR pl.debit_account LIKE '154%'
            OR pl.debit_account LIKE '242%'
            OR pl.debit_account LIKE '635%'
            OR pl.debit_account LIKE '811%'
          ), false) AS has_expense,
          COALESCE(pg_catalog.bool_or(
            pl.debit_account LIKE '152%'
            OR pl.debit_account LIKE '153%'
            OR pl.debit_account LIKE '156%'
            OR pl.debit_account LIKE '157%'
            OR pl.debit_account LIKE '211%'
            OR pl.debit_account LIKE '213%'
          ), false) AS has_inventory_or_asset,
          COALESCE(pg_catalog.bool_or(pl.source_kind IS NOT NULL), false) AS has_po_link
        FROM ludy_finance.purchase_line pl
        WHERE pl.org_id = ${ctx.orgId}::uuid
          AND pl.legal_entity_id = ${entity}::uuid
          AND pl.document_id = ANY(${docIds}::uuid[])
        GROUP BY pl.document_id`.execute(ctx.trx),
      sql<{
        document_id: string;
        has_expense: boolean;
        has_inventory_or_asset: boolean;
      }>`
        SELECT
          e.source_id::text AS document_id,
          COALESCE(pg_catalog.bool_or(
            jl.account_code LIKE '641%'
            OR jl.account_code LIKE '642%'
            OR jl.account_code LIKE '627%'
            OR jl.account_code LIKE '154%'
            OR jl.account_code LIKE '242%'
            OR jl.account_code LIKE '635%'
            OR jl.account_code LIKE '811%'
          ), false) AS has_expense,
          COALESCE(pg_catalog.bool_or(
            jl.account_code LIKE '152%'
            OR jl.account_code LIKE '153%'
            OR jl.account_code LIKE '156%'
            OR jl.account_code LIKE '157%'
            OR jl.account_code LIKE '211%'
            OR jl.account_code LIKE '213%'
          ), false) AS has_inventory_or_asset
        FROM ludy_finance.journal_entry e
        JOIN ludy_finance.journal_line jl
          ON jl.org_id = e.org_id AND jl.entry_id = e.id
        WHERE e.org_id = ${ctx.orgId}::uuid
          AND e.legal_entity_id = ${entity}::uuid
          AND e.source_type = ${INVOICE_SOURCE}
          AND e.source_id = ANY(${docIds}::uuid[])
          AND e.reverses_entry_id IS NULL
          AND ${latestRevision('e')}
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.journal_entry r
            WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
          )
          AND jl.debit > 0
          AND jl.account_code NOT LIKE '133%'
        GROUP BY e.source_id`.execute(ctx.trx),
      sql<{ document_id: string }>`
        SELECT DISTINCT sm.document_id::text AS document_id
        FROM ludy_finance.stock_move sm
        WHERE sm.org_id = ${ctx.orgId}::uuid
          AND sm.legal_entity_id = ${entity}::uuid
          AND sm.document_id = ANY(${docIds}::uuid[])
          AND sm.reverses_move_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.stock_move rv
            WHERE rv.org_id = sm.org_id
              AND rv.legal_entity_id = sm.legal_entity_id
              AND rv.reverses_move_id = sm.id
          )`.execute(ctx.trx),
      sql<{ document_id: string }>`
        SELECT DISTINCT dri.matched_document_id::text AS document_id
        FROM ludy_finance.document_request_item dri
        WHERE dri.org_id = ${ctx.orgId}::uuid
          AND dri.legal_entity_id = ${entity}::uuid
          AND dri.matched_document_id = ANY(${docIds}::uuid[])
          AND COALESCE(pg_catalog.array_length(dri.received_file_ids, 1), 0) > 0`.execute(ctx.trx),
      taxCodes.length > 0
        ? sql<{ tax_code: string; found: boolean; status_text: string | null; is_fresh: boolean }>`
            SELECT
              t.tax_code,
              t.found,
              t.status_text,
              (t.expires_at > pg_catalog.now()) AS is_fresh
            FROM ludy_kernel.tax_lookup_cache t
            WHERE t.org_id = ${ctx.orgId}::uuid
              AND t.tax_code = ANY(${taxCodes}::text[])`.execute(ctx.trx)
        : Promise.resolve({ rows: [] as { tax_code: string; found: boolean; status_text: string | null; is_fresh: boolean }[] }),
    ]);

  const paidByCheck = new Set<string>();
  for (const r of vatChecksRes.rows) {
    if (r.outcome === 'paid_by_bank') paidByCheck.add(r.document_id);
  }

  const bankSettledByDoc = new Map<string, ReturnType<typeof money>>();
  for (const r of paidPaymentsRes.rows) {
    bankSettledByDoc.set(r.document_id, money(r.paid_amount));
  }
  for (const r of matchedVouchersRes.rows) {
    const prev = bankSettledByDoc.get(r.document_id) ?? money(0);
    bankSettledByDoc.set(r.document_id, prev.plus(money(r.voucher_amount)));
  }

  const accountFlagsByDoc = new Map<string, { hasExpense: boolean; hasInventoryOrAsset: boolean }>();
  const poLinkedDocs = new Set<string>();
  for (const r of lineFlagsRes.rows) {
    if (r.has_po_link) poLinkedDocs.add(r.document_id);
    accountFlagsByDoc.set(r.document_id, {
      hasExpense: r.has_expense,
      hasInventoryOrAsset: r.has_inventory_or_asset,
    });
  }
  for (const r of ledgerFlagsRes.rows) {
    const prev = accountFlagsByDoc.get(r.document_id);
    accountFlagsByDoc.set(r.document_id, {
      hasExpense: (prev?.hasExpense ?? false) || r.has_expense,
      hasInventoryOrAsset: (prev?.hasInventoryOrAsset ?? false) || r.has_inventory_or_asset,
    });
  }

  const stockMoveDocs = new Set<string>(stockMoveRes.rows.map((r) => r.document_id));
  const supportFileDocs = new Set<string>(supportFilesRes.rows.map((r) => r.document_id));

  const mstScope = { orgId: ctx.orgId, legalEntityId: entity };
  let cacheClockMs = Date.now();
  const mstCache = deps?.mstStatusCache ?? new SupplierMstStatusCache({ now: () => cacheClockMs });
  const seededExpiredRisky = new Map<string, SupplierMstStatusRecord>();

  for (const r of taxCacheRes.rows) {
    const validated = validateSupplierMst(r.tax_code);
    if (!validated.valid) continue;
    const status = r.found ? classifyMstOperatingStatus(r.status_text) : 'not_found';
    if (r.is_fresh) {
      if (status !== 'unknown') {
        mstCache.set(mstScope, {
          canonicalMst: validated.canonicalMst,
          status,
          statusText: r.found ? r.status_text : null,
          source: 'tax_lookup_cache',
        });
      }
    } else if (isRiskySupplierMstStatus(status)) {
      if (deps?.mstStatusCache) {
        // Keep caller-supplied cache clean while still preserving expired risky DB snapshots on outage.
        seededExpiredRisky.set(validated.canonicalMst, {
          orgId: ctx.orgId,
          legalEntityId: entity,
          canonicalMst: validated.canonicalMst,
          status,
          statusText: r.found ? r.status_text : null,
          source: 'tax_lookup_cache',
          verified: true,
          fetchedAtMs: cacheClockMs - 2 * DEFAULT_SUPPLIER_MST_HIT_TTL_MS,
          expiresAtMs: cacheClockMs - 1,
          stale: true,
          preservedRiskyStatus: true,
          warningCode: 'SUPPLIER_MST_STATUS_UNVERIFIED',
        });
      } else {
        const savedClock = cacheClockMs;
        cacheClockMs = savedClock - 2 * DEFAULT_SUPPLIER_MST_HIT_TTL_MS;
        mstCache.set(mstScope, {
          canonicalMst: validated.canonicalMst,
          status,
          statusText: r.found ? r.status_text : null,
          source: 'tax_lookup_cache',
        });
        cacheClockMs = savedClock;
      }
    }
  }

  const distinctDocTaxCodes = [...new Set(docs.map((d) => d.tax_code?.trim() ?? '').filter((c) => c.length > 0))];
  const mstOutcomeByCode = new Map<string, SupplierMstStatusRecord | null>();
  for (const rawCode of distinctDocTaxCodes) {
    const outcome = await lookupSupplierMstStatus(mstScope, rawCode, {
      cache: mstCache,
      fetchStatus: deps?.fetchMstStatus ?? null,
    });
    if (!outcome.ok) {
      mstOutcomeByCode.set(rawCode, null);
      continue;
    }
    if (outcome.record.status === 'missing_source') {
      const preserved = seededExpiredRisky.get(outcome.record.canonicalMst);
      mstOutcomeByCode.set(rawCode, preserved ?? outcome.record);
      continue;
    }
    mstOutcomeByCode.set(rawCode, outcome.record);
  }

  const inputs: SupplierRiskDocumentInput[] = docs.map((d) => {
    const totalDec = money(d.total);
    const settledDec = paidByCheck.has(d.id)
      ? totalDec
      : (bankSettledByDoc.get(d.id) ?? money(0));
    const hasVerifiedBankSettlement =
      paidByCheck.has(d.id) || (totalDec.greaterThan(0) && settledDec.greaterThanOrEqualTo(totalDec));
    const flags = accountFlagsByDoc.get(d.id);
    const hasStockMove = stockMoveDocs.has(d.id);
    const hasPo = poLinkedDocs.has(d.id);
    const hasFiles = supportFileDocs.has(d.id);

    const rawCode = d.tax_code?.trim() ?? '';
    const resolvedMst = rawCode ? mstOutcomeByCode.get(rawCode) : undefined;
    const isNotFound = resolvedMst?.status === 'not_found';
    const isMissingSource =
      rawCode === '' ||
      resolvedMst === undefined ||
      resolvedMst === null ||
      resolvedMst.status === 'missing_source';
    const operatingStatus =
      resolvedMst && resolvedMst.status !== 'not_found' && resolvedMst.status !== 'missing_source'
        ? resolvedMst.status
        : null;

    return {
      id: d.id,
      invoiceDate: d.invoice_date,
      dueDate: d.due_date,
      partyId: d.canonical_party_id,
      sellerTaxCode: d.tax_code,
      subtotal: d.subtotal,
      vatAmount: d.vat_amount,
      total: d.total,
      paymentMethod: d.payment_method,
      hasVerifiedBankSettlement,
      nonCashSettledAmount: canonical(settledDec),
      isServiceOrExpense: !hasStockMove && (flags?.hasExpense ?? false) && !(flags?.hasInventoryOrAsset ?? false),
      hasSupportingEvidence: hasPo || hasFiles,
      hasContractOrPoRef: hasPo,
      sellerMstStatus: operatingStatus,
      sellerMstStatusText: resolvedMst?.statusText ?? null,
      sellerMstNotFound: isNotFound,
      sellerMstMissingSource: isMissingSource || resolvedMst?.warningCode === 'SUPPLIER_MST_STATUS_UNVERIFIED',
    };
  });

  const scan = scanSupplierRisk(inputs, {
    asOfDate,
    periodFrom: b.from,
    periodTo: b.last,
    citRate,
    ...(limit !== undefined ? { limit } : {}),
    sourceTruncated,
  });
  const inPeriodInputs = inputs.filter((d) => d.invoiceDate >= b.from && d.invoiceDate <= b.last);
  const unverifiedMstWarnings = collectUnverifiedSupplierMstWarnings(inPeriodInputs);
  return {
    ...scan,
    ...(unverifiedMstWarnings.length > 0 ? { unverifiedMstWarnings } : {}),
  };
}

export async function financeSupplierRiskScan(
  ctx: QueryContext,
  input: SupplierRiskScanInput,
  deps?: SupplierRiskScanDeps,
): Promise<SupplierRiskScanResult> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const b = monthBounds(input.month);
  const today = await databaseToday(ctx.trx);
  return readSupplierRiskScan(ctx, entity, b, today, input.limit, deps);
}

export async function evaluateFinanceTaxRiskAuditPeriodRaw(
  ctx: QueryContext,
  input: TaxRiskAuditPeriodInput,
  shared?: SharedPeriodReads,
): Promise<TaxRiskAuditReport> {
  const entity = shared?.entity ?? (await resolveLegalEntity(ctx, input.legalEntityId));
  const b = shared?.bounds ?? monthBounds(input.month);
  const today = shared?.today ?? (await databaseToday(ctx.trx));
  const kind = shared !== undefined ? shared.filingPeriod : await readFilingPeriod(ctx);
  const books = await statementsBooks(ctx, entity, b.last, [{ from: b.from, to: b.last }]);

  const [
    portalCheck,
    vatReport,
    bankChecks,
    unbookedBankLines,
    unallocatedArApLines,
    openStaffAdvances,
    payrollFacts,
    stockFacts,
    cashThreshold,
    citPair7Facts,
    supplierRisk,
    hasDbActivity,
  ] = await Promise.all([
    shared ? Promise.resolve(portalCheckFromShared(shared.portalCheck)) : readPortalCheck(ctx, entity, b.month, kind),
    loadVatReport(ctx, b.month, entity),
    shared ? Promise.resolve(shared.bankChecks) : bankBalanceChecks(ctx, entity, b.month, { diagnose: true }),
    shared ? Promise.resolve(shared.unbookedBankLines) : readUnbookedBankLines(ctx, entity, b),
    readUnallocatedArApLines(ctx, entity, b),
    shared ? Promise.resolve(shared.openStaffAdvances) : readOpenStaffAdvances(ctx, entity, b),
    readPayrollLedgerFacts(ctx, entity, b),
    readStockLedgerFacts(ctx, entity, b, today, books.regime),
    readCashPaymentVouchersAboveThreshold(ctx, entity, b),
    readCitDeductibilityProvisionalFacts(ctx, entity, b, today),
    readSupplierRiskScan(ctx, entity, b, today),
    hasEntityAccountingActivity(ctx, entity, b, {
      includePortalLists: true,
      portalPeriodFilter: portalPeriods(b.month, kind),
    }),
  ]);

  const tie = await vatLedgerTie(
    ctx,
    entity,
    { from: b.from, to: b.last },
    { input: vatReport.input.totals.vat, output: vatReport.output.totals.vat },
  );
  const explainedByMarketplaceOrOpening =
    !money(tie.input.difference).isZero() || !money(tie.output.difference).isZero()
      ? await hasMarketplaceOrOpeningVat(ctx, entity, b)
      : false;

  const vatCutTransition = await readVatCutTransition(ctx, entity, b, vatReport);

  const gaps = salesNumberGaps(
    vatReport.output.documents.map((d) => ({ series: d.series, number: d.number, issueDate: d.issueDate })),
    { period: { from: b.from, to: b.last } },
  );
  const rateSplitWarningCount =
    vatReport.input.documents.filter((d) => d.warnings.includes('rate_split')).length +
    vatReport.output.documents.filter((d) => d.warnings.includes('rate_split')).length;

  const cashUpTo = b.last < today ? b.last : today;
  const negCashDays =
    shared !== undefined
      ? shared.negativeCashDays
      : negativeCashDays(await dailyCashNets(ctx, entity, { upTo: cashUpTo }), b.from, cashUpTo).length;

  let bankMismatchCount = 0;
  let bankMismatchTotal = money(0);
  let balanceBreakCount = 0;
  let duplicateLineCount = 0;
  let manualBankVoucherCount = 0;
  for (const check of bankChecks) {
    if (!check.matched) {
      bankMismatchCount += 1;
      bankMismatchTotal = bankMismatchTotal.plus(money(check.difference).abs());
    }
    balanceBreakCount += check.balanceBreakCount;
    duplicateLineCount += check.duplicateLineCount;
    manualBankVoucherCount += check.manualVoucherCount;
  }

  let unreviewedDuplicateInvoices = 0;
  let unreviewedControlManual = 0;
  let unreviewedAmountOutliers = 0;
  let unreviewedNewAccounts = 0;
  let unreviewedOffDay = 0;
  if (monthOver(b, today)) {
    const counts = await financeUnusualEntryOpenCounts(ctx, { month: b.month, legalEntityId: entity });
    unreviewedDuplicateInvoices = counts.duplicate_invoice;
    unreviewedControlManual = counts.control_manual;
    unreviewedAmountOutliers = counts.amount_outlier;
    unreviewedNewAccounts = counts.new_account;
    unreviewedOffDay = counts.off_day;
  }

  const hasSignalActivity =
    portalCheck.portalListUploaded ||
    vatReport.input.documents.length > 0 ||
    vatReport.output.documents.length > 0 ||
    vatReport.supplementary.documents.length > 0 ||
    !money(tie.input.difference).isZero() ||
    !money(tie.output.difference).isZero() ||
    bankChecks.length > 0 ||
    bankMismatchCount > 0 ||
    balanceBreakCount > 0 ||
    duplicateLineCount > 0 ||
    manualBankVoucherCount > 0 ||
    negCashDays > 0 ||
    unbookedBankLines > 0 ||
    unallocatedArApLines > 0 ||
    openStaffAdvances > 0 ||
    !money(payrollFacts.account334NetDebit).isZero() ||
    !money(payrollFacts.account338NetDebit).isZero() ||
    payrollFacts.pendingPayrollProposals > 0 ||
    payrollFacts.reversedUnreplacedPayrollRuns > 0 ||
    stockFacts.hasStockActivity ||
    stockFacts.stockCloseOpen ||
    stockFacts.stockPeriodClosed ||
    cashThreshold.count > 0 ||
    (citPair7Facts.decree441PurchaseCandidateCount ?? 0) > 0 ||
    (citPair7Facts.decree441PayrollCandidateCount ?? 0) > 0 ||
    (citPair7Facts.hasRelatedPartyTransactions &&
      citPair7Facts.priorDisallowedInterestCarryforward.length > 0) ||
    supplierRisk.summary.scannedDocumentCount > 0 ||
    unreviewedDuplicateInvoices > 0 ||
    unreviewedControlManual > 0 ||
    unreviewedAmountOutliers > 0 ||
    unreviewedNewAccounts > 0 ||
    unreviewedOffDay > 0;
  const hasData = hasDbActivity || hasSignalActivity;

  const evaluated = evaluateTaxRiskAudit({
    month: b.month,
    legalEntityId: entity,
    regime: books.regime,
    hasData,
    pair1InvoicesVat: {
      portalListUploaded: portalCheck.portalListUploaded,
      missingPortalCount: portalCheck.missingPortalCount,
      amountMismatchCount: portalCheck.amountMismatchCount,
      supplementarySalesCount: vatReport.supplementary.documents.length,
      salesNumberGapCount: gaps.missingCount,
      rateSplitWarningCount,
    },
    pair2VatLedger: {
      inputDifference: tie.input.difference,
      outputDifference: tie.output.difference,
      explainedByMarketplaceOrOpening,
    },
    pair3BankCashArAp: {
      bankMismatchCount,
      bankMismatchTotal: canonical(bankMismatchTotal),
      negativeCashDays: negCashDays,
      balanceBreakCount,
      unbookedBankLines,
      duplicateLineCount,
      unallocatedArApLines,
      openStaffAdvances,
      manualBankVoucherCount,
    },
    pair4PayrollLedger: payrollFacts,
    pair5StockLedger: stockFacts,
    pair6CashThresholdUnusual: {
      unresolvedNonCashInvoices: vatReport.paymentChecks.unchecked,
      unresolvedNonCashVatAtRisk: vatReport.paymentChecks.vatAtRisk,
      cashVouchersAboveThreshold: cashThreshold.count,
      cashVouchersAboveThresholdTotal: cashThreshold.total,
      unreviewedDuplicateInvoices,
      unreviewedControlManual,
      unreviewedAmountOutliers,
      unreviewedNewAccounts,
      unreviewedOffDay,
    },
    pair7CitDeductibilityProvisional: citPair7Facts,
    vatCutTransition: vatCutTransition ?? undefined,
  });

  const withCitations = attachTaxRiskLegalCitations(evaluated, b.last);
  return {
    ...withCitations,
    supplierRisk,
  };
}

export async function financeTaxRiskAuditPeriod(
  ctx: QueryContext,
  input: TaxRiskAuditPeriodInput,
  shared?: SharedPeriodReads,
): Promise<TaxRiskAuditReport> {
  const raw = await evaluateFinanceTaxRiskAuditPeriodRaw(ctx, input, shared);
  const latestByKey = await readLatestTaxRiskExplanations(ctx, raw.legalEntityId, raw.month);
  return attachTaxRiskExplanations(raw, latestByKey);
}

// ---------------------------------------------------------------------------
// Managerial P&L query (finance.managerial_pnl.period)
// ---------------------------------------------------------------------------

async function readPnlLedgerLines(
  ctx: QueryContext,
  entity: string,
  from: string,
  to: string,
): Promise<ManagerialPnlLedgerLine[]> {
  const { rows } = await sql<{
    account_code: string;
    entry_touches_521: boolean;
    debit: string;
    credit: string;
  }>`
    WITH live_entries AS (
      SELECT
        e.org_id,
        e.id,
        (
          SELECT pg_catalog.bool_or(c2.account_code LIKE '521%')
          FROM ludy_finance.journal_line c2
          WHERE c2.org_id = e.org_id AND c2.entry_id = e.id
        ) IS TRUE AS entry_touches_521
      FROM ludy_finance.journal_entry e
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.entry_date >= ${from}::date
        AND e.entry_date <= ${to}::date
        AND e.reverses_entry_id IS NULL
        AND ${latestRevision('e')}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
        )
        AND (
          SELECT pg_catalog.bool_or(c.account_code LIKE '911%')
          FROM ludy_finance.journal_line c
          WHERE c.org_id = e.org_id AND c.entry_id = e.id
        ) IS NOT TRUE
    )
    SELECT
      l.account_code,
      le.entry_touches_521,
      COALESCE(pg_catalog.sum(l.debit), 0)::text AS debit,
      COALESCE(pg_catalog.sum(l.credit), 0)::text AS credit
    FROM live_entries le
    CROSS JOIN LATERAL (
      SELECT jl.account_code, jl.debit, jl.credit
      FROM ludy_finance.journal_line jl
      WHERE jl.org_id = le.org_id AND jl.entry_id = le.id
        AND (
          jl.account_code LIKE '511%'
          OR jl.account_code LIKE '521%'
          OR jl.account_code LIKE '632%'
          OR jl.account_code LIKE '641%'
          OR jl.account_code LIKE '642%'
        )
    ) l
    GROUP BY l.account_code, le.entry_touches_521`.execute(ctx.trx);

  return rows.map((r) => ({
    accountCode: r.account_code,
    debit: r.debit,
    credit: r.credit,
    entryTouches521: r.entry_touches_521,
  }));
}

async function readChannelBreakdown(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
  regime: 'tt133' | 'tt99',
  stockPeriodId: string | null,
): Promise<ManagerialPnlChannelInput[]> {
  const feePrefix = regime === 'tt99' ? '641%' : '6421%';
  const { rows: revFeeRows } = await sql<{
    channel: string;
    net_revenue: string;
    platform_fees: string;
  }>`
    WITH live_entries AS (
      SELECT
        e.org_id,
        e.id,
        CASE
          WHEN e.source_type = ${JOURNAL_VOUCHER_SOURCE} AND cs.platform IS NOT NULL THEN pg_catalog.lower(cs.platform)
          WHEN e.source_type = ${INVOICE_SOURCE} AND pd.direction = 'sale' THEN 'direct'
          ELSE NULL
        END AS channel,
        (
          SELECT pg_catalog.bool_or(c2.account_code LIKE '521%')
          FROM ludy_finance.journal_line c2
          WHERE c2.org_id = e.org_id AND c2.entry_id = e.id
        ) IS TRUE AS touches_521
      FROM ludy_finance.journal_entry e
      LEFT JOIN ludy_finance.journal_voucher jv
        ON jv.org_id = e.org_id AND e.source_type = ${JOURNAL_VOUCHER_SOURCE} AND jv.id = e.source_id
      LEFT JOIN ludy_finance.channel_settlement cs
        ON cs.org_id = e.org_id AND cs.id = jv.settlement_id
      LEFT JOIN ludy_finance.purchase_document pd
        ON pd.org_id = e.org_id AND e.source_type = ${INVOICE_SOURCE} AND pd.id = e.source_id
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.entry_date >= ${b.from}::date
        AND e.entry_date <= ${b.last}::date
        AND e.reverses_entry_id IS NULL
        AND ${latestRevision('e')}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
        )
        AND (
          SELECT pg_catalog.bool_or(c.account_code LIKE '911%')
          FROM ludy_finance.journal_line c
          WHERE c.org_id = e.org_id AND c.entry_id = e.id
        ) IS NOT TRUE
    )
    SELECT
      le.channel,
      COALESCE(pg_catalog.sum(
        CASE
          WHEN l.account_code LIKE '511%' THEN
            l.credit - CASE WHEN ${regime}::text = 'tt99' AND le.touches_521 THEN 0 ELSE l.debit END
          WHEN ${regime}::text = 'tt99' AND l.account_code LIKE '521%' THEN -l.debit
          ELSE 0
        END
      ), 0)::text AS net_revenue,
      COALESCE(pg_catalog.sum(
        CASE
          WHEN le.channel <> 'direct' AND l.account_code LIKE ${feePrefix} THEN l.debit - l.credit
          ELSE 0
        END
      ), 0)::text AS platform_fees
    FROM live_entries le
    CROSS JOIN LATERAL (
      SELECT jl.account_code, jl.debit, jl.credit
      FROM ludy_finance.journal_line jl
      WHERE jl.org_id = le.org_id AND jl.entry_id = le.id
        AND (jl.account_code LIKE '511%' OR jl.account_code LIKE '521%' OR jl.account_code LIKE ${feePrefix})
    ) l
    WHERE le.channel IS NOT NULL
    GROUP BY le.channel`.execute(ctx.trx);

  const cogsByChannel = new Map<string, string>();
  if (stockPeriodId !== null) {
    const { rows: cogsRows } = await sql<{ channel: string; cogs: string }>`
      SELECT
        CASE
          WHEN co.platform IS NOT NULL THEN pg_catalog.lower(co.platform)
          WHEN pd.direction = 'sale' THEN 'direct'
          ELSE NULL
        END AS channel,
        COALESCE(pg_catalog.sum(pg_catalog.abs(m.quantity) * COALESCE(spi.unit_cost, 0)), 0)::text AS cogs
      FROM ludy_finance.stock_move m
      JOIN ludy_finance.stock_period_item spi
        ON spi.org_id = m.org_id AND spi.legal_entity_id = m.legal_entity_id
       AND spi.period_id = ${stockPeriodId}::uuid AND spi.item_id = m.item_id
      LEFT JOIN ludy_finance.channel_order_line col
        ON col.org_id = m.org_id AND col.id = m.order_line_id
      LEFT JOIN ludy_finance.channel_order co
        ON co.org_id = col.org_id AND co.id = col.order_id
      LEFT JOIN ludy_finance.purchase_document pd
        ON pd.org_id = m.org_id AND pd.id = m.document_id
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${entity}::uuid
        AND m.move_date >= ${b.from}::date
        AND m.move_date < ${b.next}::date
        AND m.quantity < 0
        AND m.reverses_move_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id AND rm.reverses_move_id = m.id
        )
      GROUP BY 1`.execute(ctx.trx);
    for (const r of cogsRows) {
      if (r.channel) cogsByChannel.set(r.channel, r.cogs);
    }
  }

  const out: ManagerialPnlChannelInput[] = [];
  const seen = new Set<string>();
  for (const r of revFeeRows) {
    const ch = r.channel === 'direct' ? 'direct' : normalizeMarketplaceChannel(r.channel);
    if (ch === null) continue;
    seen.add(r.channel);
    out.push({
      channel: ch,
      netRevenue: r.net_revenue,
      cogs: cogsByChannel.get(r.channel) ?? '0',
      platformFees: r.platform_fees,
    });
  }
  for (const [rawChannel, cogs] of cogsByChannel.entries()) {
    if (seen.has(rawChannel)) continue;
    const ch = rawChannel === 'direct' ? 'direct' : normalizeMarketplaceChannel(rawChannel);
    if (ch === null) continue;
    out.push({ channel: ch, netRevenue: '0', cogs, platformFees: '0' });
  }
  return out;
}

async function readSkuBreakdown(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
  stockPeriodId: string | null,
): Promise<{ items: ManagerialPnlSkuInput[]; overflow: ManagerialPnlOverflowInput | null }> {
  const { rows } = await sql<{
    item_id: string | null;
    sku_code: string | null;
    item_name: string | null;
    net_revenue: string;
    cogs: string;
    is_total: boolean;
    total_count: string;
  }>`
    WITH doc_rev AS (
      SELECT
        m.item_id,
        COALESCE(pg_catalog.sum(pl.amount), 0) AS rev
      FROM ludy_finance.stock_move m
      JOIN ludy_finance.purchase_document pd
        ON pd.org_id = m.org_id AND pd.id = m.document_id AND pd.direction = 'sale'
      JOIN ludy_finance.purchase_line pl
        ON pl.org_id = m.org_id AND pl.document_id = m.document_id AND pl.line_no = m.line_no
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${entity}::uuid
        AND m.move_date >= ${b.from}::date
        AND m.move_date < ${b.next}::date
        AND m.quantity < 0
        AND m.reverses_move_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id AND rm.reverses_move_id = m.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.purchase_document_void v
          WHERE v.org_id = pd.org_id AND v.document_id = pd.id
        )
      GROUP BY m.item_id
    ),
    mkt_rev AS (
      SELECT
        m.item_id,
        COALESCE(pg_catalog.sum(COALESCE(col.amount, 0)), 0) AS rev
      FROM ludy_finance.stock_move m
      JOIN ludy_finance.channel_order_line col
        ON col.org_id = m.org_id AND col.id = m.order_line_id
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${entity}::uuid
        AND m.move_date >= ${b.from}::date
        AND m.move_date < ${b.next}::date
        AND m.quantity < 0
        AND m.reverses_move_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id AND rm.reverses_move_id = m.id
        )
      GROUP BY m.item_id
    ),
    cogs_by_item AS (
      SELECT spi.item_id, COALESCE(spi.out_value, 0) AS cogs
      FROM ludy_finance.stock_period_item spi
      WHERE spi.org_id = ${ctx.orgId}::uuid
        AND spi.legal_entity_id = ${entity}::uuid
        AND ${stockPeriodId !== null ? sql`spi.period_id = ${stockPeriodId}::uuid` : sql`false`}
    ),
    all_items AS (
      SELECT item_id FROM doc_rev
      UNION SELECT item_id FROM mkt_rev
      UNION SELECT item_id FROM cogs_by_item
    ),
    active_items AS (
      SELECT
        ai.item_id,
        si.code AS sku_code,
        si.name AS item_name,
        (COALESCE(dr.rev, 0) + COALESCE(mr.rev, 0)) AS net_revenue,
        COALESCE(cb.cogs, 0) AS cogs
      FROM all_items ai
      JOIN ludy_finance.stock_item si
        ON si.org_id = ${ctx.orgId}::uuid AND si.id = ai.item_id
      LEFT JOIN doc_rev dr ON dr.item_id = ai.item_id
      LEFT JOIN mkt_rev mr ON mr.item_id = ai.item_id
      LEFT JOIN cogs_by_item cb ON cb.item_id = ai.item_id
      WHERE (COALESCE(dr.rev, 0) + COALESCE(mr.rev, 0)) <> 0 OR COALESCE(cb.cogs, 0) <> 0
    ),
    top_items AS (
      SELECT item_id, sku_code, item_name, net_revenue, cogs
      FROM active_items
      ORDER BY net_revenue DESC, sku_code ASC, item_id ASC
      LIMIT ${BREAKDOWN_SQL_CAP}
    )
    SELECT
      item_id,
      sku_code,
      item_name,
      net_revenue::text AS net_revenue,
      cogs::text AS cogs,
      false AS is_total,
      '0'::text AS total_count
    FROM top_items
    UNION ALL
    SELECT
      NULL::uuid AS item_id,
      NULL::text AS sku_code,
      NULL::text AS item_name,
      COALESCE(pg_catalog.sum(net_revenue), 0)::text AS net_revenue,
      COALESCE(pg_catalog.sum(cogs), 0)::text AS cogs,
      true AS is_total,
      pg_catalog.count(*)::text AS total_count
    FROM active_items`.execute(ctx.trx);

  const items: ManagerialPnlSkuInput[] = [];
  let totalCount = 0;
  let totalRev = money(0);
  let totalCogs = money(0);
  let topRev = money(0);
  let topCogs = money(0);
  for (const r of rows) {
    if (r.is_total) {
      totalCount = Number(r.total_count);
      totalRev = money(r.net_revenue);
      totalCogs = money(r.cogs);
    } else if (r.item_id !== null && r.sku_code !== null && r.item_name !== null) {
      items.push({
        itemId: r.item_id,
        skuCode: r.sku_code,
        itemName: r.item_name,
        netRevenue: r.net_revenue,
        cogs: r.cogs,
      });
      topRev = topRev.plus(money(r.net_revenue));
      topCogs = topCogs.plus(money(r.cogs));
    }
  }
  const overflowCount = Math.max(0, totalCount - items.length);
  const overflow: ManagerialPnlOverflowInput | null =
    overflowCount > 0
      ? { count: overflowCount, netRevenue: canonical(totalRev.minus(topRev)), cogs: canonical(totalCogs.minus(topCogs)) }
      : null;
  return { items, overflow };
}

async function readCustomerBreakdown(
  ctx: QueryContext,
  entity: string,
  b: MonthBounds,
  regime: 'tt133' | 'tt99',
  stockPeriodId: string | null,
): Promise<{ items: ManagerialPnlCustomerInput[]; overflow: ManagerialPnlOverflowInput | null }> {
  const { rows } = await sql<{
    party_id: string | null;
    customer_name: string | null;
    net_revenue: string;
    cogs: string;
    is_total: boolean;
    total_count: string;
  }>`
    WITH live_entries AS (
      SELECT
        e.org_id,
        e.id,
        (
          SELECT pg_catalog.bool_or(c2.account_code LIKE '521%')
          FROM ludy_finance.journal_line c2
          WHERE c2.org_id = e.org_id AND c2.entry_id = e.id
        ) IS TRUE AS touches_521
      FROM ludy_finance.journal_entry e
      WHERE e.org_id = ${ctx.orgId}::uuid
        AND e.legal_entity_id = ${entity}::uuid
        AND e.entry_date >= ${b.from}::date
        AND e.entry_date <= ${b.last}::date
        AND e.reverses_entry_id IS NULL
        AND ${latestRevision('e')}
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
        )
        AND (
          SELECT pg_catalog.bool_or(c.account_code LIKE '911%')
          FROM ludy_finance.journal_line c
          WHERE c.org_id = e.org_id AND c.entry_id = e.id
        ) IS NOT TRUE
    ),
    entry_lines AS (
      SELECT
        le.id AS entry_id,
        le.touches_521,
        l.account_code,
        l.debit,
        l.credit,
        COALESCE(
          l.party_id,
          CASE
            WHEN pg_catalog.min(l.party_id::text) OVER (PARTITION BY le.id) = pg_catalog.max(l.party_id::text) OVER (PARTITION BY le.id)
            THEN (pg_catalog.min(l.party_id::text) OVER (PARTITION BY le.id))::uuid
          END
        ) AS resolved_party_id
      FROM live_entries le
      CROSS JOIN LATERAL (
        SELECT jl.account_code, jl.debit, jl.credit, jl.party_id
        FROM ludy_finance.journal_line jl
        WHERE jl.org_id = le.org_id AND jl.entry_id = le.id
      ) l
    ),
    rev_by_party AS (
      SELECT
        COALESCE(dp.duplicate_of, el.resolved_party_id) AS party_id,
        COALESCE(pg_catalog.sum(
          CASE
            WHEN el.account_code LIKE '511%' THEN
              el.credit - CASE WHEN ${regime}::text = 'tt99' AND el.touches_521 THEN 0 ELSE el.debit END
            WHEN ${regime}::text = 'tt99' AND el.account_code LIKE '521%' THEN -el.debit
            ELSE 0
          END
        ), 0) AS net_revenue
      FROM entry_lines el
      LEFT JOIN ludy_kernel.party dp
        ON dp.org_id = ${ctx.orgId}::uuid AND dp.id = el.resolved_party_id
      WHERE el.resolved_party_id IS NOT NULL
        AND (el.account_code LIKE '511%' OR (${regime}::text = 'tt99' AND el.account_code LIKE '521%'))
      GROUP BY COALESCE(dp.duplicate_of, el.resolved_party_id)
    ),
    cogs_by_party AS (
      SELECT
        COALESCE(dp.duplicate_of, pd.party_id) AS party_id,
        COALESCE(pg_catalog.sum(pg_catalog.abs(m.quantity) * COALESCE(spi.unit_cost, 0)), 0) AS cogs
      FROM ludy_finance.stock_move m
      JOIN ludy_finance.purchase_document pd
        ON pd.org_id = m.org_id AND pd.id = m.document_id AND pd.direction = 'sale'
      JOIN ludy_finance.stock_period_item spi
        ON spi.org_id = m.org_id AND spi.legal_entity_id = m.legal_entity_id
       AND ${stockPeriodId !== null ? sql`spi.period_id = ${stockPeriodId}::uuid` : sql`false`}
       AND spi.item_id = m.item_id
      LEFT JOIN ludy_kernel.party dp
        ON dp.org_id = m.org_id AND dp.id = pd.party_id
      WHERE m.org_id = ${ctx.orgId}::uuid
        AND m.legal_entity_id = ${entity}::uuid
        AND m.move_date >= ${b.from}::date
        AND m.move_date < ${b.next}::date
        AND m.quantity < 0
        AND m.reverses_move_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM ludy_finance.stock_move rm
          WHERE rm.org_id = m.org_id AND rm.reverses_move_id = m.id
        )
      GROUP BY COALESCE(dp.duplicate_of, pd.party_id)
    ),
    active_customers AS (
      SELECT
        rp.party_id,
        p.name AS customer_name,
        rp.net_revenue,
        COALESCE(cp.cogs, 0) AS cogs
      FROM rev_by_party rp
      JOIN ludy_kernel.party p
        ON p.org_id = ${ctx.orgId}::uuid AND p.id = rp.party_id
      LEFT JOIN cogs_by_party cp ON cp.party_id = rp.party_id
      WHERE rp.net_revenue <> 0 OR COALESCE(cp.cogs, 0) <> 0
    ),
    top_customers AS (
      SELECT party_id, customer_name, net_revenue, cogs
      FROM active_customers
      ORDER BY net_revenue DESC, party_id ASC
      LIMIT ${BREAKDOWN_SQL_CAP}
    )
    SELECT
      party_id,
      customer_name,
      net_revenue::text AS net_revenue,
      cogs::text AS cogs,
      false AS is_total,
      '0'::text AS total_count
    FROM top_customers
    UNION ALL
    SELECT
      NULL::uuid AS party_id,
      NULL::text AS customer_name,
      COALESCE(pg_catalog.sum(net_revenue), 0)::text AS net_revenue,
      COALESCE(pg_catalog.sum(cogs), 0)::text AS cogs,
      true AS is_total,
      pg_catalog.count(*)::text AS total_count
    FROM active_customers`.execute(ctx.trx);

  const items: ManagerialPnlCustomerInput[] = [];
  let totalCount = 0;
  let totalRev = money(0);
  let totalCogs = money(0);
  let topRev = money(0);
  let topCogs = money(0);
  for (const r of rows) {
    if (r.is_total) {
      totalCount = Number(r.total_count);
      totalRev = money(r.net_revenue);
      totalCogs = money(r.cogs);
    } else if (r.party_id !== null && r.customer_name !== null) {
      items.push({
        partyId: r.party_id,
        duplicateOf: null,
        customerName: r.customer_name,
        netRevenue: r.net_revenue,
        cogs: r.cogs,
      });
      topRev = topRev.plus(money(r.net_revenue));
      topCogs = topCogs.plus(money(r.cogs));
    }
  }
  const overflowCount = Math.max(0, totalCount - items.length);
  const overflow: ManagerialPnlOverflowInput | null =
    overflowCount > 0
      ? { count: overflowCount, netRevenue: canonical(totalRev.minus(topRev)), cogs: canonical(totalCogs.minus(topCogs)) }
      : null;
  return { items, overflow };
}

export async function financeManagerialPnlPeriod(
  ctx: QueryContext,
  input: ManagerialPnlPeriodInput,
): Promise<ManagerialPnlReport> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const b = monthBounds(input.month);
  const prevB = monthBounds(previousMonthOf(input.month));
  const books = await statementsBooks(ctx, entity, b.last, [
    { from: b.from, to: b.last },
    { from: prevB.from, to: prevB.last },
  ]);

  const stockPeriod = await ctx.trx
    .selectFrom('ludy_finance.stock_period')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('period_month', '=', b.from)
    .limit(1)
    .executeTakeFirst();
  const stockPeriodId = stockPeriod?.id ?? null;

  const [lines, previousLines, channels, skuBreakdown, customerBreakdown] = await Promise.all([
    readPnlLedgerLines(ctx, entity, b.from, b.last),
    readPnlLedgerLines(ctx, entity, prevB.from, prevB.last),
    readChannelBreakdown(ctx, entity, b, books.regime, stockPeriodId),
    readSkuBreakdown(ctx, entity, b, stockPeriodId),
    readCustomerBreakdown(ctx, entity, b, books.regime, stockPeriodId),
  ]);

  return buildManagerialPnl({
    month: b.month,
    legalEntityId: entity,
    regime: books.regime,
    stockClosePending: stockPeriodId === null,
    topLimit: input.topLimit ?? MANAGERIAL_PNL_TOP_LIMIT_DEFAULT,
    lines,
    previousLines,
    channels,
    skus: skuBreakdown.items,
    customers: customerBreakdown.items,
    skuOverflow: skuBreakdown.overflow,
    customerOverflow: customerBreakdown.overflow,
  });
}

export const financeTaxRiskAuditQuery = defineQuery({
  name: 'finance.tax_risk_audit.period',
  input: zTaxRiskAuditPeriodInput,
  access: ALL,
  handler: (ctx, input): Promise<TaxRiskAuditReport> => financeTaxRiskAuditPeriod(ctx, input),
});

export const financeSupplierRiskScanQuery = defineQuery({
  name: 'finance.supplier_risk.scan',
  input: zSupplierRiskScanInput,
  access: ALL,
  handler: (ctx, input): Promise<SupplierRiskScanResult> => financeSupplierRiskScan(ctx, input),
});

export const financeManagerialPnlQuery = defineQuery({
  name: 'finance.managerial_pnl.period',
  input: zManagerialPnlPeriodInput,
  access: ALL,
  handler: (ctx, input): Promise<ManagerialPnlReport> => financeManagerialPnlPeriod(ctx, input),
});
