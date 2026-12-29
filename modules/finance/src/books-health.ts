// SPDX-License-Identifier: AGPL-3.0-only
import { sql } from 'kysely';
import { defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import {
  type BankAccountBalanceCheck,
  type BooksHealthBand,
  type BooksHealthHintCode,
  type BooksHealthItemKey,
  type FinanceBooksHealthResult,
  type LocalizationPack,
  vietnamMonth,
  vietnamToday,
  zFinanceBooksHealthInput,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import type { MemberRole } from '@ludy/db';
import { bankBalanceChecks } from './bank-balance-check.ts';
import { orgLocale } from './book-currency.ts';
import { dailyCashNets } from './cash-balance.ts';
import { accountFor } from './domain/account-map.ts';
import { negativeCashDays } from './domain/cash-balance.ts';
import { monthBounds, monthOver } from './domain/month-close.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { financeMonthClose } from './month-close.ts';
import { databaseToday } from './period-lock.ts';
import {
  hasEntityAccountingActivity,
  readSharedOpenStaffAdvances,
  readSharedPeriodReads,
  readSharedUnbookedBankLines,
  type SharedPeriodReads,
} from './period-shared.ts';
import { effectiveBooksRegime } from './statements-regime.ts';
import { financeTaxRiskAuditPeriod } from './tax-risk-audit.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const CRITICAL_RATIO_THRESHOLD = new Decimal('0.6');

// Vietnam-only month-close keys excluded from Global month_close_readiness scoring.
const GLOBAL_EXCLUDED_MONTH_CLOSE_KEYS = new Set(['proposals', 'bank', 'invoices', 'cash', 'vat', 'marketplace']);
// Dedicated or separately-scored month-close keys excluded from Vietnam month_close_readiness scoring.
const VN_EXCLUDED_MONTH_CLOSE_KEYS = new Set(['proposals', 'bank', 'invoices', 'cash']);
// Period-end-only month-close keys that are not due until the calendar month has ended.
const PERIOD_END_ONLY_CLOSE_KEYS = new Set(['lock', 'vat']);
// Tax-risk hard-blocker codes already scored by dedicated continuous-close signals (avoid double deduction on VN).
const DEDICATED_DRIFT_TAX_RISK_CODES = new Set([
  'bank_112_balance_mismatch',
  'negative_cash_111_days',
  'bank_statement_balance_break',
]);

export interface BooksHealthRubricEntry {
  readonly key: BooksHealthItemKey;
  readonly maxWeight: number;
  readonly fullDeductionAt: number;
}

// Vietnam pack rubric: 8 signals, maxWeight sum = 20 + 18 + 16 + 14 + 10 + 8 + 7 + 7 = 100.
export const VN_BOOKS_HEALTH_RUBRIC: readonly BooksHealthRubricEntry[] = [
  { key: 'missing_purchase_invoices', maxWeight: 20, fullDeductionAt: 10 },
  { key: 'unmatched_bank_lines', maxWeight: 18, fullDeductionAt: 10 },
  { key: 'tax_risk_blockers', maxWeight: 16, fullDeductionAt: 4 },
  { key: 'month_close_readiness', maxWeight: 14, fullDeductionAt: 5 },
  { key: 'bank_balance_breaks', maxWeight: 10, fullDeductionAt: 3 },
  { key: 'negative_cash_days', maxWeight: 8, fullDeductionAt: 5 },
  { key: 'overdue_doc_requests', maxWeight: 7, fullDeductionAt: 5 },
  { key: 'pending_proposals', maxWeight: 7, fullDeductionAt: 5 },
];

// Global pack rubric (us_gaap, uk_gaap, ifrs_sme): 6 signals, maxWeight sum = 28 + 20 + 18 + 12 + 12 + 10 = 100.
export const GLOBAL_BOOKS_HEALTH_RUBRIC: readonly BooksHealthRubricEntry[] = [
  { key: 'unmatched_bank_lines', maxWeight: 28, fullDeductionAt: 10 },
  { key: 'month_close_readiness', maxWeight: 20, fullDeductionAt: 5 },
  { key: 'bank_balance_breaks', maxWeight: 18, fullDeductionAt: 3 },
  { key: 'negative_cash_days', maxWeight: 12, fullDeductionAt: 5 },
  { key: 'overdue_doc_requests', maxWeight: 12, fullDeductionAt: 5 },
  { key: 'pending_proposals', maxWeight: 10, fullDeductionAt: 5 },
];

export interface BooksHealthSignals {
  hasData?: boolean | undefined;
  unmatchedBankLines: number;
  missingPurchaseInvoices: number;
  pendingProposals: number;
  taxRiskBlockers: number;
  monthCloseReadiness: number;
  bankBalanceBreaks?: number | undefined;
  negativeCashDays?: number | undefined;
  receivedPendingReview?: number | undefined;
  overdueCount?: number | undefined;
}

export interface BooksHealthOptions {
  localizationPack?: LocalizationPack | undefined;
  bookCurrency?: string | undefined;
  locale?: 'en' | 'vi' | undefined;
}

function sanitizeCount(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.floor(raw));
}

/**
 * Deterministic graduated deduction using decimal.js (zero JS floating-point arithmetic).
 * Monotonically increases from 0 (at count = 0) up to maxWeight (at count >= fullDeductionAt).
 */
export function computeGraduatedDeduction(
  count: number,
  maxWeight: number,
  fullDeductionAt: number,
): { weightDeducted: number; severity: 'ok' | 'warning' | 'critical' } {
  const safeCount = sanitizeCount(count);
  const safeMaxWeight = sanitizeCount(maxWeight);
  const safeSaturation = Math.max(1, sanitizeCount(fullDeductionAt));
  if (safeCount === 0 || safeMaxWeight === 0) {
    return { weightDeducted: 0, severity: 'ok' };
  }

  const ratio = Decimal.min(new Decimal(1), new Decimal(safeCount).div(safeSaturation));
  const rawDeduction = new Decimal(safeMaxWeight).mul(ratio).toDecimalPlaces(0, Decimal.ROUND_HALF_UP);
  const weightDeducted = Decimal.min(new Decimal(safeMaxWeight), Decimal.max(new Decimal(1), rawDeduction)).toNumber();
  const severity: 'warning' | 'critical' = ratio.gte(CRITICAL_RATIO_THRESHOLD) ? 'critical' : 'warning';
  return { weightDeducted, severity };
}

/** Counts bank balance breaks across all accounts in shared.bankChecks. */
export function countBankBalanceBreaks(
  bankChecks: readonly Pick<BankAccountBalanceCheck, 'matched' | 'balanceBreakCount'>[],
): number {
  let total = 0;
  for (const check of bankChecks) {
    const breaks = sanitizeCount(check.balanceBreakCount);
    if (breaks > 0) total += breaks;
    else if (!check.matched) total += 1;
  }
  return total;
}

/** Counts Vietnam tax-risk hard blockers excluding drift codes already scored by dedicated signals. */
export function countTaxRiskBlockers(
  findings: readonly { hardBlocker: boolean; code: string }[],
): number {
  return findings.filter((f) => f.hardBlocker && !DEDICATED_DRIFT_TAX_RISK_CODES.has(f.code)).length;
}

/** Counts open month-close steps applicable to the org pack and whether the scored month has ended. */
export function countMonthCloseReadiness(
  items: readonly { key: string; count: number }[],
  options: { isGlobal: boolean; isMonthOver: boolean },
): number {
  const excluded = options.isGlobal ? GLOBAL_EXCLUDED_MONTH_CLOSE_KEYS : VN_EXCLUDED_MONTH_CLOSE_KEYS;
  let open = 0;
  for (const item of items) {
    if (excluded.has(item.key)) continue;
    if (!options.isMonthOver && PERIOD_END_ONLY_CLOSE_KEYS.has(item.key)) continue;
    if (item.count > 0) open += 1;
  }
  return open;
}

const PRIORITY_HINT_TEXT: Record<BooksHealthHintCode, { en: string; vi: string }> = {
  healthy: {
    en: 'All indicators are healthy.',
    vi: 'Mọi chỉ số đều tốt.',
  },
  no_data: {
    en: 'No accounting data yet.',
    vi: 'Chưa có dữ liệu kế toán.',
  },
  missing_purchase_invoices: {
    en: 'Prioritize adding missing purchase invoices.',
    vi: 'Cần ưu tiên bổ sung hóa đơn đầu vào.',
  },
  unmatched_bank_lines: {
    en: 'Prioritize matching bank statements.',
    vi: 'Cần ưu tiên khớp sổ phụ ngân hàng.',
  },
  tax_risk_blockers: {
    en: 'Prioritize resolving tax risks.',
    vi: 'Cần giải quyết rủi ro thuế.',
  },
  month_close_readiness: {
    en: 'Prioritize completing month-close steps.',
    vi: 'Cần hoàn thành các bước khóa sổ.',
  },
  bank_balance_breaks: {
    en: 'Prioritize reconciling bank balance breaks.',
    vi: 'Cần ưu tiên xử lý chênh lệch số dư ngân hàng.',
  },
  negative_cash_days: {
    en: 'Prioritize reviewing negative cash balance days.',
    vi: 'Cần kiểm tra các ngày quỹ tiền mặt âm.',
  },
  overdue_doc_requests: {
    en: 'Prioritize following up on overdue document requests.',
    vi: 'Cần đôn đốc các yêu cầu chứng từ quá hạn.',
  },
  pending_proposals: {
    en: 'Prioritize reviewing pending proposals.',
    vi: 'Cần duyệt các đề xuất đang chờ.',
  },
};

export function priorityHintText(hintCode: BooksHealthHintCode, locale: 'en' | 'vi'): string {
  return PRIORITY_HINT_TEXT[hintCode][locale];
}

function signalCountFor(key: BooksHealthItemKey, signals: BooksHealthSignals): number {
  switch (key) {
    case 'missing_purchase_invoices':
      return sanitizeCount(signals.missingPurchaseInvoices);
    case 'unmatched_bank_lines':
      return sanitizeCount(signals.unmatchedBankLines);
    case 'tax_risk_blockers':
      return sanitizeCount(signals.taxRiskBlockers);
    case 'month_close_readiness':
      return sanitizeCount(signals.monthCloseReadiness);
    case 'bank_balance_breaks':
      return sanitizeCount(signals.bankBalanceBreaks);
    case 'negative_cash_days':
      return sanitizeCount(signals.negativeCashDays);
    case 'overdue_doc_requests':
      return sanitizeCount(signals.overdueCount);
    case 'pending_proposals':
      return sanitizeCount(signals.pendingProposals);
  }
}

export function computeBooksHealth(
  signals: BooksHealthSignals,
  localeOrOptions: 'en' | 'vi' | BooksHealthOptions = 'vi',
): FinanceBooksHealthResult {
  const options: BooksHealthOptions =
    typeof localeOrOptions === 'string' ? { locale: localeOrOptions } : localeOrOptions;
  const localizationPack: LocalizationPack = options.localizationPack === 'global' ? 'global' : 'vn';
  const bookCurrency = options.bookCurrency ?? (localizationPack === 'global' ? 'USD' : 'VND');
  const locale: 'en' | 'vi' = options.locale ?? (localizationPack === 'global' ? 'en' : 'vi');
  const rubric = localizationPack === 'global' ? GLOBAL_BOOKS_HEALTH_RUBRIC : VN_BOOKS_HEALTH_RUBRIC;
  const hasData = signals.hasData !== false;

  if (!hasData) {
    return {
      month: '',
      legalEntityId: '',
      purchasePeriod: null,
      localizationPack,
      bookCurrency,
      hasData: false,
      score: 0,
      band: 'no_data',
      items: rubric.map((entry) => ({
        key: entry.key,
        count: 0,
        amountVnd: null,
        severity: 'ok' as const,
        weightDeducted: 0,
        maxWeight: entry.maxWeight,
        recoverablePoints: 0,
      })),
      priorityHint: {
        kind: 'deterministic',
        text: priorityHintText('no_data', locale),
        topKey: null,
        hintCode: 'no_data',
      },
      receivedPendingReview: 0,
      overdueCount: 0,
    };
  }

  let totalDeducted = new Decimal(0);
  const items: FinanceBooksHealthResult['items'] = [];

  for (const entry of rubric) {
    const count = signalCountFor(entry.key, signals);
    const { weightDeducted, severity } = computeGraduatedDeduction(count, entry.maxWeight, entry.fullDeductionAt);
    totalDeducted = totalDeducted.plus(weightDeducted);
    items.push({
      key: entry.key,
      count,
      amountVnd: null,
      severity,
      weightDeducted,
      maxWeight: entry.maxWeight,
      recoverablePoints: weightDeducted,
    });
  }

  const scoreDecimal = Decimal.max(new Decimal(0), Decimal.min(new Decimal(100), new Decimal(100).minus(totalDeducted)));
  const score = scoreDecimal.toNumber();
  const band: BooksHealthBand =
    scoreDecimal.lt(60) ? 'critical' : scoreDecimal.lt(85) ? 'attention' : 'healthy';

  let topKey: BooksHealthItemKey | null = null;
  let maxDeducted = new Decimal(0);
  for (const item of items) {
    const deducted = new Decimal(item.recoverablePoints ?? item.weightDeducted);
    if (deducted.gt(maxDeducted)) {
      maxDeducted = deducted;
      topKey = item.key;
    }
  }

  const hintCode: BooksHealthHintCode = topKey ?? 'healthy';

  return {
    month: '',
    legalEntityId: '',
    purchasePeriod: null,
    localizationPack,
    bookCurrency,
    hasData: true,
    score,
    band,
    items,
    priorityHint: {
      kind: 'deterministic',
      text: priorityHintText(hintCode, locale),
      topKey,
      hintCode,
    },
    receivedPendingReview: sanitizeCount(signals.receivedPendingReview),
    overdueCount: sanitizeCount(signals.overdueCount),
  };
}

/**
 * Shared period reads for Global orgs: skips Vietnam GDT portalCheck and VAT filing period queries
 * while still reusing bank balance checks, open bank lines, daily cash balances, and staff advances.
 */
async function readGlobalSharedPeriodReads(
  ctx: QueryContext,
  entity: string,
  month: string,
): Promise<SharedPeriodReads> {
  const bounds = monthBounds(month);
  const today = await databaseToday(ctx.trx);
  const cashUpTo = bounds.last < today ? bounds.last : today;
  const { regime } = await effectiveBooksRegime(ctx, entity, bounds.last);
  const advanceAccount = accountFor(regime, 'employee_advances');
  const cashOpts = { prefix: accountFor(regime, 'cash_on_hand'), upTo: cashUpTo };

  const [bankChecks, unbookedBankLines, cashNets, openStaffAdvances] = await Promise.all([
    bankBalanceChecks(ctx, entity, bounds.month, { diagnose: true }),
    readSharedUnbookedBankLines(ctx, entity, bounds),
    dailyCashNets(ctx, entity, cashOpts),
    readSharedOpenStaffAdvances(ctx, entity, bounds, advanceAccount),
  ]);

  return {
    entity,
    bounds,
    today,
    filingPeriod: null,
    portalCheck: { purchase: null, sale: null },
    bankChecks,
    unbookedBankLines,
    negativeCashDays: negativeCashDays(cashNets, bounds.from, cashUpTo).length,
    openStaffAdvances,
  };
}

export const financeBooksHealthSummary = defineQuery({
  name: 'finance.books_health.summary',
  input: zFinanceBooksHealthInput,
  access: ALL,
  handler: async (ctx, input): Promise<FinanceBooksHealthResult> => {
    const currentMonth = input.month || vietnamMonth();
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const { localizationPack, baseCurrency: bookCurrency } = await orgLocale(ctx);
    const isGlobal = localizationPack === 'global';
    const locale: 'en' | 'vi' = input.locale ?? (isGlobal ? 'en' : 'vi');

    // Read shared period data once; Global orgs skip VN-only GDT portal reconciliation and tax-risk audit.
    const shared = isGlobal
      ? await readGlobalSharedPeriodReads(ctx, legalEntityId, currentMonth)
      : await readSharedPeriodReads(ctx, legalEntityId, currentMonth);

    // Run independent reads in parallel: VN tax risk blockers, month-close checklist, doc requests, and activity EXISTS check (Global only; VN reuses audit.hasData).
    const today = vietnamToday();
    let auditHasData: boolean | undefined;
    const [taxRiskBlockers, monthClose, docReqResult, globalHasDbActivity] = await Promise.all([
      isGlobal
        ? Promise.resolve(0)
        : financeTaxRiskAuditPeriod(ctx, { legalEntityId, month: currentMonth }, shared).then((audit) => {
            auditHasData = audit.hasData;
            return countTaxRiskBlockers(audit.findings);
          }),
      financeMonthClose(ctx, { legalEntityId, month: currentMonth }, shared),
      sql<{ received_pending_review: string; overdue_count: string }>`
        SELECT
          COALESCE((
            SELECT pg_catalog.count(*)
            FROM ludy_finance.document_request_item i
            JOIN ludy_finance.document_request r
              ON r.org_id = i.org_id AND r.id = i.request_id
            WHERE r.org_id = ${ctx.orgId}::uuid
              AND r.legal_entity_id = ${legalEntityId}::uuid
              AND r.status IN ('draft', 'sent', 'partially_received')
              AND i.status IN ('pending', 'received')
              AND (pg_catalog.cardinality(i.received_file_ids) > 0 OR pg_catalog.cardinality(r.general_file_ids) > 0)
          ), 0)::text AS received_pending_review,
          COALESCE((
            SELECT pg_catalog.count(*)
            FROM ludy_finance.document_request r
            WHERE r.org_id = ${ctx.orgId}::uuid
              AND r.legal_entity_id = ${legalEntityId}::uuid
              AND r.status IN ('draft', 'sent', 'partially_received')
              AND r.due_date < ${today}::date
          ), 0)::text AS overdue_count
      `.execute(ctx.trx),
      isGlobal
        ? hasEntityAccountingActivity(ctx, legalEntityId, shared.bounds, {
            includePortalLists: false,
            portalPeriodFilter: undefined,
          })
        : Promise.resolve(false),
    ]);
    const hasDbActivity = isGlobal ? globalHasDbActivity : (auditHasData ?? false);

    let pendingProposals = 0;
    let unmatchedBankLines = 0;

    for (const item of monthClose.items) {
      if (item.key === 'proposals') pendingProposals = item.count;
      else if (item.key === 'bank') unmatchedBankLines = item.count;
    }

    const monthCloseReadiness = countMonthCloseReadiness(monthClose.items, {
      isGlobal,
      isMonthOver: monthOver(shared.bounds, shared.today),
    });

    // Continuous-close drift signals from already-fetched shared period reads.
    const bankBalanceBreaks = countBankBalanceBreaks(shared.bankChecks);
    const negativeCashDayCount = shared.negativeCashDays;

    // Missing + amount-mismatch purchase invoices from the shared GDT portal check (Vietnam pack only).
    const purchaseSummary = isGlobal ? null : shared.portalCheck.purchase;
    const purchasePeriod = purchaseSummary?.period ?? null;
    const missingPurchaseInvoices = purchaseSummary
      ? purchaseSummary.missing + purchaseSummary.amountMismatch
      : 0;

    const receivedPendingReview = Number.parseInt(docReqResult.rows[0]?.received_pending_review ?? '0', 10) || 0;
    const overdueCount = Number.parseInt(docReqResult.rows[0]?.overdue_count ?? '0', 10) || 0;

    const hasSignalActivity =
      unmatchedBankLines > 0 ||
      missingPurchaseInvoices > 0 ||
      pendingProposals > 0 ||
      taxRiskBlockers > 0 ||
      bankBalanceBreaks > 0 ||
      negativeCashDayCount > 0 ||
      receivedPendingReview > 0 ||
      overdueCount > 0;
    const hasData = hasDbActivity || hasSignalActivity;

    const result = computeBooksHealth(
      {
        hasData,
        unmatchedBankLines,
        missingPurchaseInvoices,
        pendingProposals,
        taxRiskBlockers,
        monthCloseReadiness,
        bankBalanceBreaks,
        negativeCashDays: negativeCashDayCount,
        receivedPendingReview,
        overdueCount,
      },
      { localizationPack, bookCurrency, locale },
    );

    result.month = currentMonth;
    result.legalEntityId = legalEntityId;
    result.purchasePeriod = purchasePeriod;
    return result;
  },
});

export const booksHealthQueries = [financeBooksHealthSummary];
