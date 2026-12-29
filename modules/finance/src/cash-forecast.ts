// SPDX-License-Identifier: AGPL-3.0-only
// finance.cash_forecast (#4391): the 30/60/90-day cash-flow forecast of ONE legal entity, read only. The books as of day 0 are read here, in the caller's one transaction; every figure is decided by
// domain/cash-forecast.ts (pure, tested), and nothing is posted, paid or stored. Booked cash (111 + 112), the open sales invoices (the reminders' own loader, loadCustomers), the 331 balance laid over the
// open purchase invoices, the approved supplier payments and the tax due dates (markers, no amount) are what it reads; payroll, insurance, tax payments and recurring costs are in it only as items the owner entered (#5326, finance.cash_forecast_items), and the answer says what is still left out.
//
// Cost (performance is on the review checklist): four aggregate reads on ludy_finance.journal_line by (org_id, legal_entity_id, account_code prefix, entry_date <= day 0), the same predicates the overview and the
// customers list already run, then the invoices of the parties found. The reads are bounded: at most CASH_FORECAST_PARTIES_MAX customers and as many suppliers (the largest balances first), CASH_FORECAST_DOCUMENTS_MAX
// purchase invoices (newest first) and CASH_FORECAST_PAYMENTS_MAX approved payments; the sales invoices are all those of the customers read (loadCustomers has no row limit on them, so they are bounded by the customer bound).
// Beyond a bound the forecast is partial and says so (`truncated`). An invoice dated after day 0 is not laid under the balance of day 0.
import { sql } from 'kysely';
import type { ExpenseBudgetCategory, MemberRole, RecurringSalesInvoiceCadence } from '@ludy/db';
import {
  CASH_FORECAST_DAYS,
  CASH_FORECAST_DOCUMENTS_MAX,
  CASH_FORECAST_ITEMS_MAX,
  CASH_FORECAST_PARTIES_MAX,
  CASH_FORECAST_PAYMENTS_MAX,
  CIT_RATE_FIRST_YEAR,
  RECURRING_EXPENSE_TEMPLATES_MAX,
  RECURRING_SALES_INVOICES_MAX,
  VIETNAM_TIME_ZONE,
  isGlobalPack,
  isInternationalRegime,
  zFinanceCashForecastInput,
  type AccountingRegime,
  type CashForecast,
  type CashForecastProjectInflowConfidence,
  type CashForecastProjectInflowItem,
  type CashForecastProjectInflowSourceKind,
  type CashForecastTaxEstimate,
  type CashForecastTaxMarker,
  type FinanceCashForecastInput,
  type PitFilingPeriod,
  type ProjectBudgetCurrency,
  type ProjectCashForecastUpcomingInflowsResult,
} from '@ludy/kernel-contract';
import type { VatFilingPeriod } from '@ludy/kernel-contract';
import { taxDuesOf } from '@ludy/kernel';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, PAYABLE_ACCOUNT, type DecimalValue } from '@ludy/l10n-vn';
import { prefixConditionSql } from './account-prefix-sql.ts';
import { orgLocale } from './book-currency.ts';
import { booksFromRows, entityBooksRows, regimeOf, type BooksRow } from './books.ts';
import { financeCitEstimate } from './cit-estimate.ts';
import { accountFor } from './domain/account-map.ts';
import {
  allocatePayable,
  buildCashForecast,
  citProvisionalDueDate,
  derivePitWithholdingEstimate,
  horizonMonths,
  lastEndedPitPeriod,
  lastEndedQuarter,
  lastEndedVatPeriod,
  pitWithholdingDueDate,
  vatDueDate,
  type ApprovedPayment,
  type EnteredForecastItem,
  type PayrollLedgerRow,
  type ProjectInflowsForecastInput,
  type RecurringExpenseDedupSignals,
  type RecurringExpenseSchedule,
} from './domain/cash-forecast.ts';
import {
  projectRecurringInvoiceInflows,
  projectScheduledDisbursements,
  recurringInvoiceDedupPeriods,
  type RecurringInvoiceDedupRun,
  type RecurringInvoiceScheduleInput,
  type ScheduledDisbursementRowInput,
} from './domain/cash-forecast-sources.ts';
import { VOUCHER_SOURCE } from './domain/cash-voucher.ts';
import { addDays } from './domain/payment-reminder.ts';
import { canonical } from './domain/money.ts';
import { computeRecurringInvoiceLines, parseStoredRecurringInvoiceLines } from './domain/recurring-invoices.ts';
import { HtkkAmountError, form01XmlValues } from './domain/vat-01gtgt-xml.ts';
import { vatPeriod } from './domain/vat-return.ts';
import { readFiscalYearEndMonth } from './fiscal-year.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { databaseToday } from './period-lock.ts';
import { partylessPayables, payableParties, purchaseDocuments } from './open-payables.ts';
import { loadCustomers } from './payment-reminders.ts';
import { reversedSource } from './source-entry.ts';
import { balances } from './statements.ts';
import { effectiveBooksRegime } from './statements-regime.ts';
import { deriveFctCashForecastEstimates, receiptKey } from './domain/tax-calendar-hub.ts';
import { loadActiveFctAssessments, loadLatestTaxReceipts } from './tax-calendar-hub.ts';
import { loadVatReport } from './vat.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const PAYROLL_LOOKBACK_DAYS = 185;
const DEDUP_ROWS_MAX = 500;
const PAYROLL_ROWS_MAX = 500;

export interface CashForecastAccountPrefixes {
  readonly cash: readonly string[];
  readonly receivable: string;
  readonly payable: string;
  readonly payrollWages: string;
  readonly payrollInsurance: readonly string[];
}

export function cashForecastPrefixesForRegime(regime: AccountingRegime): CashForecastAccountPrefixes {
  if (isInternationalRegime(regime)) {
    return {
      cash: [
        accountFor(regime, 'cash_on_hand'),
        accountFor(regime, 'bank_account'),
        accountFor(regime, 'cash_in_transit'),
      ],
      receivable: accountFor(regime, 'accounts_receivable'),
      payable: accountFor(regime, 'accounts_payable'),
      payrollWages: accountFor(regime, 'payroll_payable'),
      payrollInsurance: [accountFor(regime, 'social_insurance_payable')],
    };
  }
  return {
    cash: [accountFor(regime, 'cash_on_hand'), accountFor(regime, 'bank_account')],
    receivable: accountFor(regime, 'accounts_receivable'),
    payable: accountFor(regime, 'accounts_payable'),
    payrollWages: accountFor(regime, 'payroll_payable'),
    payrollInsurance: regime === 'tt133' ? ['3382', '3383', '3384', '3385'] : ['3382', '3383', '3384', '3386'],
  };
}

export function activeRegimesInWindow(
  booksRows: readonly BooksRow[],
  lookback: string,
  today: string,
): Set<AccountingRegime> {
  const regimes = new Set<AccountingRegime>([
    regimeOf(booksFromRows(booksRows, lookback)),
    regimeOf(booksFromRows(booksRows, today)),
  ]);
  for (const br of booksRows) {
    if (br.effectiveFrom > lookback && br.effectiveFrom <= today) {
      regimes.add(regimeOf(br.regime));
    }
  }
  return regimes;
}

export function payrollPrefixesForRegimes(activeRegimes: ReadonlySet<AccountingRegime>): string[] {
  const prefixes = new Set<string>();
  for (const regime of activeRegimes) {
    const resolved = cashForecastPrefixesForRegime(regime);
    prefixes.add(resolved.payrollWages);
    for (const ins of resolved.payrollInsurance) prefixes.add(ins);
  }
  return [...prefixes];
}

export interface RawPayrollLedgerRow {
  entry_date: string;
  vn_is_cash_settlement: boolean;
  intl_is_cash_settlement: boolean;
  vn_wages_debit: string;
  vn_wages_net_credit: string;
  base_ins_debit: string;
  base_ins_net_credit: string;
  ins_3385_debit: string;
  ins_3385_net_credit: string;
  ins_3386_debit: string;
  ins_3386_net_credit: string;
  intl_wages_debit: string;
  intl_wages_net_credit: string;
  intl_ins_debit: string;
  intl_ins_net_credit: string;
}

export function mapPayrollLedgerRow(row: RawPayrollLedgerRow, regime: AccountingRegime): PayrollLedgerRow {
  if (isInternationalRegime(regime)) {
    return {
      entryDate: row.entry_date,
      isCashSettlement: Boolean(row.intl_is_cash_settlement),
      wagesDebit: new Decimal(row.intl_wages_debit).toFixed(),
      wagesNetCredit: new Decimal(row.intl_wages_net_credit).toFixed(),
      insuranceDebit: new Decimal(row.intl_ins_debit).toFixed(),
      insuranceNetCredit: new Decimal(row.intl_ins_net_credit).toFixed(),
    };
  }
  const isTt133 = regime === 'tt133';
  const insuranceDebit = new Decimal(row.base_ins_debit).plus(isTt133 ? row.ins_3385_debit : row.ins_3386_debit).toFixed();
  const insuranceNetCredit = new Decimal(row.base_ins_net_credit).plus(isTt133 ? row.ins_3385_net_credit : row.ins_3386_net_credit).toFixed();
  return {
    entryDate: row.entry_date,
    isCashSettlement: Boolean(row.vn_is_cash_settlement),
    wagesDebit: new Decimal(row.vn_wages_debit).toFixed(),
    wagesNetCredit: new Decimal(row.vn_wages_net_credit).toFixed(),
    insuranceDebit,
    insuranceNetCredit,
  };
}

// Computes opening cash matching finance.overview's cash card for the active regime:
// - Vietnam TT133/TT99 (B01 line 110): sums only debit-balance (> 0) cash/bank accounts (111, 112) so an overdrawn bank account does not reduce line 110.
// - International regimes (US GAAP, UK GAAP, IFRS for SMEs): matches buildInternationalBalanceSheet cash_and_equivalents (1000, 1010, 1020 netDebit),
//   summing net debit minus credit across cash accounts including bank overdrafts so shortfall alerts reflect true liquidity.
export function computeOpeningCash(
  rows: ReadonlyArray<{ account_code: string; debit: string | null; credit: string | null }>,
  regime: AccountingRegime,
): string {
  const net = new Map<string, DecimalValue>();
  for (const r of rows) {
    net.set(r.account_code, (net.get(r.account_code) ?? new Decimal(0)).plus(r.debit ?? '0').minus(r.credit ?? '0'));
  }
  if (isInternationalRegime(regime)) {
    return canonical([...net.values()].reduce((total, v) => total.plus(v), new Decimal(0)));
  }
  return canonical([...net.values()].reduce((total, v) => (v.greaterThan(0) ? total.plus(v) : total), new Decimal(0)));
}

async function openingCash(
  ctx: QueryContext,
  entity: string,
  today: string,
  cashPrefixes: readonly string[],
  regime: AccountingRegime,
): Promise<string> {
  const rows = await balances(ctx, entity, null, today, false, cashPrefixes, undefined, regime).execute();
  return computeOpeningCash(rows, regime);
}

// The approved supplier payments of the entity (#3113), in the book currency (a payment in another currency cannot be added to the books' cash, and its invoice stays in the 331 pool), by the
// supplier they are made to, with the first day their bank file may go: the end of the 24-hour hold of a new account, else today.
async function approvedPayments(
  ctx: QueryContext,
  entity: string,
  today: string,
  currency: string,
  limit: number,
): Promise<Array<ApprovedPayment & { id: string; partyId: string }>> {
  const kept = sql<string>`coalesce(x.duplicate_of, x.id)`;
  const rows = await ctx.trx
    .selectFrom('ludy_finance.supplier_payment as p')
    .innerJoin('ludy_kernel.party as x', (join) => join.onRef('x.org_id', '=', 'p.org_id').onRef('x.id', '=', 'p.party_id'))
    .select(kept.as('party_id'))
    .select(['p.id', 'p.purchase_document_id', 'p.amount'])
    .select(sql<string | null>`pg_catalog.to_char(p.payable_after AT TIME ZONE ${VIETNAM_TIME_ZONE}::text, 'YYYY-MM-DD')`.as('payable_on'))
    .where('p.org_id', '=', ctx.orgId)
    .where('p.legal_entity_id', '=', entity)
    .where('p.status', '=', 'approved')
    .where('p.currency', '=', currency)
    .orderBy('p.approved_at')
    .orderBy('p.id')
    .limit(limit)
    .execute();
  return rows.map((r) => ({
    id: r.id,
    partyId: r.party_id,
    documentId: r.purchase_document_id,
    amount: r.amount,
    payableOn: r.payable_on !== null && r.payable_on > today ? r.payable_on : today,
  }));
}

// Active recurring sales invoice schedules of this entity (#13049, unified #13038), without name or buyer PII (#5333).
async function loadActiveRecurringInvoiceTemplates(
  ctx: QueryContext,
  entity: string,
  international: boolean,
): Promise<{ templates: RecurringInvoiceScheduleInput[]; truncated: boolean }> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.recurring_sales_invoice')
    .select(['id', 'cadence', 'day_of_month', 'start_date', 'end_date', 'currency', 'lines'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('status', '=', 'active')
    .orderBy('day_of_month', 'asc')
    .orderBy('id', 'asc')
    .limit(RECURRING_SALES_INVOICES_MAX + 1)
    .execute();
  const isTruncated = rows.length > RECURRING_SALES_INVOICES_MAX;
  const templates: RecurringInvoiceScheduleInput[] = [];
  for (const row of rows.slice(0, RECURRING_SALES_INVOICES_MAX)) {
    const storedLines = parseStoredRecurringInvoiceLines(row.lines);
    const calc = computeRecurringInvoiceLines(storedLines, row.currency, { international });
    if (calc.error !== null) continue;
    templates.push({
      id: row.id,
      frequency: row.cadence as RecurringSalesInvoiceCadence,
      dayOfMonth: Number(row.day_of_month),
      startDate: row.start_date,
      endDate: row.end_date,
      currency: row.currency,
      total: calc.computed.total,
    });
  }
  return { templates, truncated: isTruncated };
}

// Existing recurring_sales_invoice_run rows for the entity and horizon periods (#13049, unified #13038) so already-billed/drafted
// periods are strictly excluded from recurring AR projections (zero double-counting with AR 131).
async function loadRecurringInvoiceGenerations(
  ctx: QueryContext,
  entity: string,
  templates: readonly RecurringInvoiceScheduleInput[],
  months: readonly string[],
): Promise<{ generatedTemplatePeriods: Set<string>; generatedRuns: RecurringInvoiceDedupRun[]; truncated: boolean }> {
  if (templates.length === 0 || months.length === 0) {
    return { generatedTemplatePeriods: new Set<string>(), generatedRuns: [], truncated: false };
  }
  const templateIds = templates.map((t) => t.id);
  const periods = recurringInvoiceDedupPeriods(months, templates);
  if (periods.length === 0) {
    return { generatedTemplatePeriods: new Set<string>(), generatedRuns: [], truncated: false };
  }
  const { rows } = await sql<{ schedule_id: string; billing_period: string; run_date: string }>`
    SELECT r.schedule_id, r.billing_period, r.run_date::text AS run_date
    FROM ludy_finance.recurring_sales_invoice_run r
    LEFT JOIN ludy_finance.payment_collection_intent pi
      ON pi.org_id = r.org_id AND pi.id = r.payment_collection_intent_id
    WHERE r.org_id = ${ctx.orgId}::uuid
      AND r.legal_entity_id = ${entity}::uuid
      AND r.schedule_id = ANY(${templateIds}::uuid[])
      AND r.billing_period = ANY(${periods}::text[])
      AND r.status = 'generated'
      AND (r.einvoice_draft_id IS NOT NULL OR pi.status IN ('paid', 'partial'))
    ORDER BY r.billing_period DESC, r.run_date DESC, r.schedule_id ASC
    LIMIT ${DEDUP_ROWS_MAX + 1}
  `.execute(ctx.trx);
  const hitLimit = rows.length > DEDUP_ROWS_MAX;
  const generatedTemplatePeriods = new Set<string>();
  const generatedRuns: RecurringInvoiceDedupRun[] = [];
  for (const row of rows.slice(0, DEDUP_ROWS_MAX)) {
    generatedTemplatePeriods.add(`${row.schedule_id}:${row.billing_period}`);
    generatedRuns.push({
      templateId: row.schedule_id,
      billingPeriod: row.billing_period,
      runDate: row.run_date,
    });
  }
  return { generatedTemplatePeriods, generatedRuns, truncated: hitLimit };
}

// Queued / approved / in-flight supplier disbursement batch items of this entity (#13049), in the book currency.
// Strictly scoped by (org_id, legal_entity_id) and PII-free (no supplier names or bank accounts).
async function loadScheduledDisbursements(
  ctx: QueryContext,
  entity: string,
  currency: string,
  limit: number,
): Promise<{ rows: ScheduledDisbursementRowInput[]; truncated: boolean }> {
  const { rows } = await sql<{
    batch_id: string;
    item_id: string;
    supplier_payment_id: string;
    purchase_document_id: string;
    party_id: string;
    amount: string;
    currency: string;
    status: string;
    provider: 'disbursement_tingee' | 'disbursement_sandbox';
    cap_date: string | null;
    hold_until_date: string | null;
    payable_after_date: string | null;
  }>`
    SELECT
      i.batch_id,
      i.id AS item_id,
      i.supplier_payment_id,
      i.purchase_document_id,
      coalesce(x.duplicate_of, x.id) AS party_id,
      i.amount::text AS amount,
      b.currency,
      i.status,
      b.provider,
      pg_catalog.to_char(i.cap_date, 'YYYY-MM-DD') AS cap_date,
      pg_catalog.to_char(b.hold_until AT TIME ZONE ${VIETNAM_TIME_ZONE}::text, 'YYYY-MM-DD') AS hold_until_date,
      pg_catalog.to_char(p.payable_after AT TIME ZONE ${VIETNAM_TIME_ZONE}::text, 'YYYY-MM-DD') AS payable_after_date
    FROM ludy_finance.disbursement_batch_item i
    INNER JOIN ludy_finance.disbursement_batch b
      ON b.org_id = i.org_id AND b.id = i.batch_id AND b.legal_entity_id = i.legal_entity_id
    INNER JOIN ludy_finance.supplier_payment p
      ON p.org_id = i.org_id AND p.id = i.supplier_payment_id AND p.legal_entity_id = i.legal_entity_id
    INNER JOIN ludy_kernel.party x
      ON x.org_id = p.org_id AND x.id = p.party_id
    WHERE i.org_id = ${ctx.orgId}::uuid
      AND i.legal_entity_id = ${entity}::uuid
      AND i.status IN ('queued', 'submitting', 'submitted', 'ambiguous')
      AND b.status IN ('queued', 'submitting', 'submitted', 'partial', 'ambiguous')
      AND b.currency = ${currency}
    ORDER BY i.created_at ASC, i.id ASC
    LIMIT ${limit + 1}
  `.execute(ctx.trx);
  const isTruncated = rows.length > limit;
  return {
    truncated: isTruncated,
    rows: rows.slice(0, limit).map((r) => ({
      batchId: r.batch_id,
      itemId: r.item_id,
      supplierPaymentId: r.supplier_payment_id,
      purchaseDocumentId: r.purchase_document_id,
      partyId: r.party_id,
      amount: new Decimal(r.amount).toFixed(),
      currency: r.currency,
      status: r.status,
      provider: r.provider,
      capDate: r.cap_date,
      holdUntilDate: r.hold_until_date,
      payableAfterDate: r.payable_after_date,
    })),
  };
}

// The items the owner entered for this entity (#5326), without their label: the figures never need the owner's words. At most CASH_FORECAST_ITEMS_MAX rows (the table's own cap), read by the entity index.
async function enteredItems(ctx: QueryContext, entity: string): Promise<EnteredForecastItem[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.cash_forecast_item')
    .select(['category', 'direction', 'amount', 'first_date', 'recurrence', 'end_date'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .orderBy('id')
    .limit(CASH_FORECAST_ITEMS_MAX)
    .execute();
  return rows.map((r) => ({ category: r.category, direction: r.direction, amount: new Decimal(r.amount).toFixed(), firstDate: r.first_date, recurrence: r.recurrence, endDate: r.end_date }));
}

// Active recurring fixed-expense templates of this entity (#10610), without their label (PII-free, #5333).
async function loadActiveRecurringTemplates(
  ctx: QueryContext,
  entity: string,
): Promise<{ templates: RecurringExpenseSchedule[]; truncated: boolean }> {
  const rows = await ctx.trx
    .selectFrom('ludy_finance.recurring_expense_template')
    .select(['id', 'category', 'amount', 'party_id', 'expense_account', 'day_of_month'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('active', '=', true)
    .orderBy('day_of_month', 'asc')
    .orderBy('id', 'asc')
    .limit(RECURRING_EXPENSE_TEMPLATES_MAX + 1)
    .execute();
  const isTruncated = rows.length > RECURRING_EXPENSE_TEMPLATES_MAX;
  return {
    truncated: isTruncated,
    templates: rows.slice(0, RECURRING_EXPENSE_TEMPLATES_MAX).map((r) => ({
      id: r.id,
      category: r.category as ExpenseBudgetCategory,
      amount: new Decimal(r.amount).toFixed(),
      partyId: r.party_id,
      expenseAccount: r.expense_account,
      dayOfMonth: Number(r.day_of_month),
    })),
  };
}

// Deduplication signals for recurring fixed expenses (#10610): executed non-reversed generated vouchers dated <= today,
// plus non-reversed, non-void posted purchase documents (total is in book currency) and non-AP-settlement payment vouchers already posted in the current month up to `today`.
async function loadRecurringDedupSignals(
  ctx: QueryContext,
  entity: string,
  today: string,
  templates: readonly RecurringExpenseSchedule[],
  months: readonly string[],
  payablePrefix: string = PAYABLE_ACCOUNT,
): Promise<{ signals: RecurringExpenseDedupSignals; truncated: boolean }> {
  if (templates.length === 0) {
    return {
      signals: { postedTemplatePeriods: new Set<string>(), postedPartyAmounts: [], postedAccountAmounts: [] },
      truncated: false,
    };
  }
  let hitLimit = false;
  const templateIds = templates.map((t) => t.id);
  const firstMonthStart = `${today.slice(0, 7)}-01`;

  const generated = await sql<{ template_id: string; period_ym: string; proposal_id: string }>`
    SELECT g.template_id, g.period_ym, g.proposal_id
    FROM ludy_finance.recurring_expense_generation g
    INNER JOIN ludy_kernel.proposal pr
      ON pr.org_id = g.org_id AND pr.id = g.proposal_id
    WHERE g.org_id = ${ctx.orgId}
      AND g.legal_entity_id = ${entity}
      AND g.template_id = ANY(${templateIds}::uuid[])
      AND g.period_ym = ANY(${[...months]}::text[])
      AND pr.status = 'executed'
      AND EXISTS (
        SELECT 1 FROM ludy_finance.cash_voucher v
        WHERE v.org_id = g.org_id
          AND v.legal_entity_id = g.legal_entity_id
          AND v.proposal_id = g.proposal_id
          AND v.voucher_date <= ${today}::date
          AND NOT ${reversedSource('v', VOUCHER_SOURCE)}
      )
    ORDER BY g.period_ym ASC, g.template_id ASC
    LIMIT ${DEDUP_ROWS_MAX + 1}`.execute(ctx.trx);

  if (generated.rows.length > DEDUP_ROWS_MAX) hitLimit = true;
  const postedTemplatePeriods = new Set<string>();
  const generatedProposalIds: string[] = [];
  for (const row of generated.rows.slice(0, DEDUP_ROWS_MAX)) {
    postedTemplatePeriods.add(`${row.template_id}:${row.period_ym}`);
    generatedProposalIds.push(row.proposal_id);
  }

  const partyIds = [...new Set(templates.map((t) => t.partyId).filter((id): id is string => id !== null))];
  const postedPartyAmounts: Array<{ partyId: string; period: string; amount: string }> = [];
  if (partyIds.length > 0) {
    const [vouchers, docs] = await Promise.all([
      sql<{ party_id: string; period_ym: string; amount: string }>`
        SELECT v.party_id, pg_catalog.to_char(v.voucher_date, 'YYYY-MM') AS period_ym, v.amount::text AS amount
        FROM ludy_finance.cash_voucher v
        WHERE v.org_id = ${ctx.orgId}::uuid
          AND v.legal_entity_id = ${entity}::uuid
          AND v.voucher_type IN ('cash_payment', 'bank_debit')
          AND v.party_id = ANY(${partyIds}::uuid[])
          AND v.supplier_payment_id IS NULL
          AND (v.proposal_id IS NULL OR NOT (v.proposal_id = ANY(${generatedProposalIds}::uuid[])))
          AND v.voucher_date >= ${firstMonthStart}::date
          AND v.voucher_date <= ${today}::date
          AND NOT ${reversedSource('v', VOUCHER_SOURCE)}
          AND NOT EXISTS (
            SELECT 1
            FROM ludy_finance.journal_entry je
            INNER JOIN ludy_finance.journal_line jl
              ON jl.org_id = je.org_id AND jl.entry_id = je.id AND jl.legal_entity_id = je.legal_entity_id
            WHERE je.org_id = v.org_id
              AND je.legal_entity_id = v.legal_entity_id
              AND je.source_type = ${VOUCHER_SOURCE}
              AND je.source_id = v.id
              AND je.reverses_entry_id IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM ludy_finance.journal_entry r
                WHERE r.org_id = je.org_id AND r.reverses_entry_id = je.id
              )
              AND ${prefixConditionSql(sql.ref('jl.account_code'), payablePrefix)}
              AND jl.debit > 0
          )
        ORDER BY v.voucher_date DESC, v.id DESC
        LIMIT ${DEDUP_ROWS_MAX + 1}`.execute(ctx.trx),
      sql<{ party_id: string; period_ym: string; amount: string }>`
        SELECT d.party_id, pg_catalog.to_char(d.invoice_date, 'YYYY-MM') AS period_ym, d.total::text AS amount
        FROM ludy_finance.purchase_document d
        WHERE d.org_id = ${ctx.orgId}::uuid
          AND d.legal_entity_id = ${entity}::uuid
          AND d.direction = 'purchase'
          AND d.party_id = ANY(${partyIds}::uuid[])
          AND d.invoice_date >= ${firstMonthStart}::date
          AND d.invoice_date <= ${today}::date
          AND NOT EXISTS (
            SELECT 1 FROM ludy_finance.purchase_document_void pdv
            WHERE pdv.org_id = d.org_id AND pdv.document_id = d.id
          )
          AND EXISTS (
            SELECT 1 FROM ludy_finance.journal_entry e
            WHERE e.org_id = d.org_id
              AND e.legal_entity_id = d.legal_entity_id
              AND e.source_type = 'finance.purchase_document'
              AND e.source_id = d.id
              AND e.reverses_entry_id IS NULL
              AND e.entry_date <= ${today}::date
              AND NOT EXISTS (
                SELECT 1 FROM ludy_finance.journal_entry r
                WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
              )
          )
        ORDER BY d.invoice_date DESC, d.id DESC
        LIMIT ${DEDUP_ROWS_MAX + 1}`.execute(ctx.trx),
    ]);
    if (vouchers.rows.length > DEDUP_ROWS_MAX || docs.rows.length > DEDUP_ROWS_MAX) hitLimit = true;
    for (const r of vouchers.rows.slice(0, DEDUP_ROWS_MAX)) postedPartyAmounts.push({ partyId: r.party_id, period: r.period_ym, amount: r.amount });
    for (const r of docs.rows.slice(0, DEDUP_ROWS_MAX)) postedPartyAmounts.push({ partyId: r.party_id, period: r.period_ym, amount: r.amount });
  }

  // Account-level voucher dedup excludes vouchers already matched by recurring generation or party_id above so one voucher cannot suppress two distinct templates.
  const expenseAccounts = [...new Set(templates.map((t) => t.expenseAccount))];
  const accountVouchers = await sql<{ expense_account: string; period_ym: string; amount: string; party_id: string | null }>`
    SELECT jl.account_code AS expense_account, pg_catalog.to_char(je.entry_date, 'YYYY-MM') AS period_ym, jl.debit::text AS amount, COALESCE(v.party_id, jl.party_id) AS party_id
    FROM ludy_finance.journal_line jl
    INNER JOIN ludy_finance.journal_entry je
      ON je.org_id = jl.org_id AND je.id = jl.entry_id AND je.legal_entity_id = jl.legal_entity_id
    INNER JOIN ludy_finance.cash_voucher v
      ON v.org_id = je.org_id AND v.id = je.source_id AND v.legal_entity_id = je.legal_entity_id
    WHERE jl.org_id = ${ctx.orgId}::uuid
      AND jl.legal_entity_id = ${entity}::uuid
      AND jl.account_code COLLATE pg_catalog.ucs_basic = ANY(${expenseAccounts}::text[])
      AND jl.debit > 0
      AND je.org_id = ${ctx.orgId}::uuid
      AND je.legal_entity_id = ${entity}::uuid
      AND je.source_type = ${VOUCHER_SOURCE}
      AND je.reverses_entry_id IS NULL
      AND je.entry_date >= ${firstMonthStart}::date
      AND je.entry_date <= ${today}::date
      AND v.voucher_type IN ('cash_payment', 'bank_debit')
      AND v.supplier_payment_id IS NULL
      AND (v.proposal_id IS NULL OR NOT (v.proposal_id = ANY(${generatedProposalIds}::uuid[])))
      AND (v.party_id IS NULL OR NOT (v.party_id = ANY(${partyIds}::uuid[])))
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry r
        WHERE r.org_id = je.org_id AND r.reverses_entry_id = je.id
      )
    ORDER BY je.entry_date DESC, je.id DESC
    LIMIT ${DEDUP_ROWS_MAX + 1}`.execute(ctx.trx);

  if (accountVouchers.rows.length > DEDUP_ROWS_MAX) hitLimit = true;
  const postedAccountAmounts = accountVouchers.rows.slice(0, DEDUP_ROWS_MAX).map((r) => ({
    expenseAccount: r.expense_account,
    period: r.period_ym,
    amount: r.amount,
    partyId: r.party_id,
  }));

  return {
    signals: { postedTemplatePeriods, postedPartyAmounts, postedAccountAmounts },
    truncated: hitLimit,
  };
}

// Trailing 6-month payroll ledger rows from ludy_finance (regime-aware: TK 334 + 338x under VN TT133/TT99, or 2110 payroll_payable + 2120 social_insurance_payable under international regimes; zero dependency on ludy_hr, #10610, #12342).
// Under TT133, 3385 is unemployment insurance (BHTN) and 3386 is deposits received; under TT99/TT200, 3386 is BHTN and 3385 is equitization payables.
async function loadPayrollLedgerRows(ctx: QueryContext, entity: string, today: string): Promise<{ rows: PayrollLedgerRow[]; truncated: boolean }> {
  const lookback = addDays(today, -PAYROLL_LOOKBACK_DAYS);
  const booksRows = await entityBooksRows(ctx, entity);
  const activeRegimes = activeRegimesInWindow(booksRows, lookback, today);
  const payrollPrefixes = payrollPrefixesForRegimes(activeRegimes);

  // Drive from per-prefix UNION branches on journal_line using leakproof COLLATE pg_catalog.ucs_basic bounds
  // (Index-Only Scan on journal_line_entity_acct_pat_idx under RLS), joined to journal_entry inside each branch
  // so entry_date bounds and opening-balance exclusion prune historical rows before UNION deduplication and LIMIT 501.
  const payrollEntriesUnion = sql.join(
    payrollPrefixes.map(
      (prefix) => sql`
        SELECT p.entry_id, je.entry_date
        FROM ludy_finance.journal_line p
        INNER JOIN ludy_finance.journal_entry je
          ON je.org_id = p.org_id AND je.id = p.entry_id AND je.legal_entity_id = p.legal_entity_id
        WHERE p.org_id = ${ctx.orgId}::uuid
          AND p.legal_entity_id = ${entity}::uuid
          AND ${prefixConditionSql(sql.ref('p.account_code'), prefix)}
          AND je.reverses_entry_id IS NULL
          AND je.source_type <> 'finance.opening_balance'
          AND je.entry_date >= ${lookback}::date
          AND je.entry_date <= ${today}::date`,
    ),
    sql` UNION `,
  );

  const result = await sql<RawPayrollLedgerRow>`
    WITH payroll_entries AS (
      SELECT matched.entry_id, matched.entry_date
      FROM (
        ${payrollEntriesUnion}
      ) AS matched
      WHERE NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry r
        WHERE r.org_id = ${ctx.orgId}::uuid AND r.reverses_entry_id = matched.entry_id
      )
      ORDER BY matched.entry_date DESC, matched.entry_id DESC
      LIMIT ${PAYROLL_ROWS_MAX + 1}
    )
    SELECT
      pg_catalog.to_char(pe.entry_date, 'YYYY-MM-DD') AS entry_date,
      BOOL_OR((jl.account_code LIKE '111%' OR jl.account_code LIKE '112%') AND jl.credit > 0) AS vn_is_cash_settlement,
      BOOL_OR((jl.account_code LIKE '1000%' OR jl.account_code LIKE '1010%') AND jl.credit > 0) AS intl_is_cash_settlement,
      COALESCE(SUM(CASE WHEN jl.account_code LIKE '334%' THEN jl.debit ELSE 0 END), 0)::text AS vn_wages_debit,
      COALESCE(SUM(CASE WHEN jl.account_code LIKE '334%' THEN jl.credit - jl.debit ELSE 0 END), 0)::text AS vn_wages_net_credit,
      COALESCE(SUM(CASE WHEN jl.account_code LIKE '3382%' OR jl.account_code LIKE '3383%' OR jl.account_code LIKE '3384%' THEN jl.debit ELSE 0 END), 0)::text AS base_ins_debit,
      COALESCE(SUM(CASE WHEN jl.account_code LIKE '3382%' OR jl.account_code LIKE '3383%' OR jl.account_code LIKE '3384%' THEN jl.credit - jl.debit ELSE 0 END), 0)::text AS base_ins_net_credit,
      COALESCE(SUM(CASE WHEN jl.account_code LIKE '3385%' THEN jl.debit ELSE 0 END), 0)::text AS ins_3385_debit,
      COALESCE(SUM(CASE WHEN jl.account_code LIKE '3385%' THEN jl.credit - jl.debit ELSE 0 END), 0)::text AS ins_3385_net_credit,
      COALESCE(SUM(CASE WHEN jl.account_code LIKE '3386%' THEN jl.debit ELSE 0 END), 0)::text AS ins_3386_debit,
      COALESCE(SUM(CASE WHEN jl.account_code LIKE '3386%' THEN jl.credit - jl.debit ELSE 0 END), 0)::text AS ins_3386_net_credit,
      COALESCE(SUM(CASE WHEN jl.account_code LIKE '2110%' THEN jl.debit ELSE 0 END), 0)::text AS intl_wages_debit,
      COALESCE(SUM(CASE WHEN jl.account_code LIKE '2110%' THEN jl.credit - jl.debit ELSE 0 END), 0)::text AS intl_wages_net_credit,
      COALESCE(SUM(CASE WHEN jl.account_code LIKE '2120%' THEN jl.debit ELSE 0 END), 0)::text AS intl_ins_debit,
      COALESCE(SUM(CASE WHEN jl.account_code LIKE '2120%' THEN jl.credit - jl.debit ELSE 0 END), 0)::text AS intl_ins_net_credit
    FROM payroll_entries pe
    INNER JOIN ludy_finance.journal_line jl
      ON jl.org_id = ${ctx.orgId}::uuid AND jl.entry_id = pe.entry_id AND jl.legal_entity_id = ${entity}::uuid
    GROUP BY pe.entry_id, pe.entry_date
    ORDER BY pe.entry_date DESC, pe.entry_id DESC`.execute(ctx.trx);

  const isTruncated = result.rows.length > PAYROLL_ROWS_MAX;
  return {
    truncated: isTruncated,
    rows: result.rows.slice(0, PAYROLL_ROWS_MAX).map((r) => mapPayrollLedgerRow(r, regimeOf(booksFromRows(booksRows, r.entry_date)))),
  };
}

// The tax due dates of the horizon as markers with no amount: the tax calendar's own window (the next 30 days, so fewer than the 90 days), of this entity, plus any open FCT 10-day deadlines within 90 days (#9886).
async function taxMarkers(
  ctx: QueryContext,
  entity: string,
  today: string,
  kind: VatFilingPeriod | null,
  fctMarkers: readonly CashForecastTaxMarker[],
): Promise<CashForecastTaxMarker[]> {
  const last = addDays(today, CASH_FORECAST_DAYS);
  const statutory =
    kind === null
      ? []
      : (await taxDuesOf(ctx, kind, today))
          // Of this entity (an obligation every other entity has marked done is not its marker), within the horizon.
          .filter((d) => d.dueDate >= today && d.dueDate <= last && d.openEntities.some((e) => e.id === entity))
          .map((d) => ({ obligation: d.obligation, period: String(d.period), dueDate: d.dueDate }));
  return [...statutory, ...fctMarkers];
}

async function obligationDone(ctx: QueryContext, entity: string, obligation: 'vat_return' | 'cit_provisional' | 'pit_withholding', period: string): Promise<boolean> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.tax_obligation_done')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', entity)
    .where('obligation', '=', obligation)
    .where('period', '=', period)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

// Open PIT withholding (TK 3335) payable attributable to `periodKey` as of `today` (#13683):
// - Sums net TK 3335 lines whose effective date (the original entry's date for a reversal, else the entry's own date) is <= `periodEnd`
//   so a reversal of a prior-period accrual reduces that period while a reversal of a current-period accrual never bleeds backward.
// - Subtracts non-reversal net-debit payment entries posted strictly after `periodEnd` and up to `today`.
// - Floors at 0. Current-period accruals posted after `periodEnd` are intentionally excluded so they land on their own next-period due date.
async function openPit3335BalanceForPeriod(
  ctx: QueryContext,
  entity: string,
  periodEnd: string,
  today: string,
): Promise<string> {
  const p3335 = prefixConditionSql(sql.ref('l.account_code'), '3335');
  const { rows } = await sql<{ accrued: string; settled_after: string }>`
    WITH entry_net AS (
      SELECT
        e.id AS entry_id,
        e.entry_date,
        e.reverses_entry_id,
        EXISTS (
          SELECT 1 FROM ludy_finance.journal_entry r
          WHERE r.org_id = e.org_id
            AND r.legal_entity_id = e.legal_entity_id
            AND r.reverses_entry_id = e.id
            AND r.entry_date <= ${today}::date
        ) AS is_reversed,
        COALESCE(orig.entry_date, e.entry_date) AS effective_date,
        pg_catalog.sum(l.credit - l.debit) AS net_credit
      FROM ludy_finance.journal_line l
      INNER JOIN ludy_finance.journal_entry e
        ON e.org_id = l.org_id AND e.id = l.entry_id AND e.legal_entity_id = l.legal_entity_id
      LEFT JOIN ludy_finance.journal_entry orig
        ON orig.org_id = e.org_id AND orig.id = e.reverses_entry_id AND orig.legal_entity_id = e.legal_entity_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.legal_entity_id = ${entity}::uuid
        AND e.entry_date <= ${today}::date
        AND ${p3335}
      GROUP BY e.org_id, e.legal_entity_id, e.id, e.entry_date, e.reverses_entry_id, orig.entry_date
    )
    SELECT
      COALESCE(pg_catalog.sum(net_credit) FILTER (WHERE effective_date <= ${periodEnd}::date), 0)::text AS accrued,
      COALESCE(pg_catalog.sum(-net_credit) FILTER (
        WHERE effective_date > ${periodEnd}::date
          AND reverses_entry_id IS NULL
          AND NOT is_reversed
          AND net_credit < 0
      ), 0)::text AS settled_after
    FROM entry_net`.execute(ctx.trx);
  const accrued = new Decimal(rows[0]?.accrued ?? '0');
  const settledAfter = new Decimal(rows[0]?.settled_after ?? '0');
  return Decimal.max(accrued.minus(settledAfter), 0).toFixed();
}

// Reads the org's configured PIT withholding filing cadence from tax_profile; falls back to vat_filing_period (Decree 126/2020 Art. 9 default alignment) when no explicit PIT cadence is configured.
async function resolvePitFilingPeriod(ctx: QueryContext, vatKind: VatFilingPeriod | null): Promise<PitFilingPeriod | null> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.tax_profile')
    .select(['pit_filing_period'])
    .where('org_id', '=', ctx.orgId)
    .orderBy('created_at')
    .orderBy('id')
    .limit(1)
    .executeTakeFirst();
  const explicit = (row?.pit_filing_period as PitFilingPeriod | null | undefined) ?? null;
  return explicit ?? vatKind;
}

// Up to seven derived read-only tax estimate rows from the books (#6773, #9886, #13683):
// 1. Net VAT payable (> 0) of the last ended VAT period on its statutory due date, when not marked filed/done.
// 2. Provisional CIT estimate (> 0) of the last ended quarter on its statutory due date, for non-household calendar-year entities when not marked done.
// 3. Open PIT withholding payable (TK 3335 > 0) of the last ended monthly/quarterly period on its statutory due date, for non-household entities when not marked done or backed by a 05/KK-TNCN receipt.
// 4. Unpaid/unfiled active FCT assessments (no fct_01_ntnn receipt, 10-day conservative due date within 90d).
async function derivedTaxEstimates(
  ctx: QueryContext,
  entity: string,
  today: string,
  vatKind: VatFilingPeriod | null,
  fctEstimates: readonly CashForecastTaxEstimate[],
): Promise<{ estimates: CashForecastTaxEstimate[]; truncated: boolean }> {
  const last = addDays(today, CASH_FORECAST_DAYS);
  const estimates: CashForecastTaxEstimate[] = [];
  let truncated = false;

  if (vatKind !== null) {
    const vatPeriodKey = lastEndedVatPeriod(today, vatKind);
    const dueDate = vatDueDate(vatPeriodKey, vatKind);
    if (dueDate !== null && dueDate >= today && dueDate <= last && !(await obligationDone(ctx, entity, 'vat_return', vatPeriodKey))) {
      try {
        const report = await loadVatReport(ctx, vatPeriodKey, entity);
        if (report.filed === null) {
          const values = form01XmlValues(report.indicators, {
            carriedForward: report.carryForward.amount,
            deductible: report.paymentChecks.suggested25,
          });
          const payable = new Decimal(values['40']);
          if (payable.greaterThan(0)) {
            estimates.push({
              kind: 'vat_payable',
              obligation: 'vat_return',
              period: vatPeriodKey,
              dueDate,
              amount: canonical(payable),
              source: 'derived_tax',
            });
          }
        }
      } catch (error: unknown) {
        if ((error instanceof DomainError && error.code === 'VAT_PERIOD_LIMIT') || error instanceof HtkkAmountError) {
          truncated = true;
        } else {
          throw error;
        }
      }
    }
  }

  const entityRow = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('kind')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', entity)
    .executeTakeFirst();
  if (entityRow && entityRow.kind !== 'household') {
    const [fiscalEnd, pitKind] = await Promise.all([
      readFiscalYearEndMonth(ctx, entity),
      resolvePitFilingPeriod(ctx, vatKind),
    ]);

    if (fiscalEnd === 12) {
      const quarterKey = lastEndedQuarter(today);
      const quarterYear = Number(quarterKey.slice(0, 4));
      if (quarterYear >= CIT_RATE_FIRST_YEAR) {
        const dueDate = citProvisionalDueDate(quarterKey);
        if (dueDate !== null && dueDate >= today && dueDate <= last && !(await obligationDone(ctx, entity, 'cit_provisional', quarterKey))) {
          const cit = await financeCitEstimate(ctx, { quarter: quarterKey, legalEntityId: entity }, today);
          const amount = new Decimal(cit.estimateQuarter);
          if (amount.greaterThan(0)) {
            estimates.push({
              kind: 'cit_provisional',
              obligation: 'cit_provisional',
              period: quarterKey,
              dueDate,
              amount: canonical(amount),
              source: 'derived_tax',
            });
          }
        }
      }
    }

    if (pitKind !== null) {
      const pitPeriodKey = lastEndedPitPeriod(today, pitKind);
      const pitDue = pitWithholdingDueDate(pitPeriodKey, pitKind);
      // Gate the TK 3335 aggregation on the statutory due date falling inside the 90-day horizon (matching VAT and CIT).
      if (pitDue !== null && pitDue >= today && pitDue <= last) {
        const pitPeriodEnd = vatPeriod(pitPeriodKey).to;
        const openPit3335 = await openPit3335BalanceForPeriod(ctx, entity, pitPeriodEnd, today);
        if (new Decimal(openPit3335).greaterThan(0)) {
          const [done, pitReceipts] = await Promise.all([
            obligationDone(ctx, entity, 'pit_withholding', pitPeriodKey),
            loadLatestTaxReceipts(ctx, entity, 'pit_05_kk'),
          ]);
          if (pitReceipts.truncated) truncated = true;
          const pitEstimate = derivePitWithholdingEstimate({
            today,
            pitFilingPeriod: pitKind,
            openBalance3335: openPit3335,
            done,
            hasReceipt: pitReceipts.byKey.has(receiptKey('pit_05_kk', pitPeriodKey)),
          });
          if (pitEstimate !== null) estimates.push(pitEstimate);
        }
      }
    }
  }

  for (const fct of fctEstimates) {
    estimates.push(fct);
  }

  return { estimates, truncated };
}

const UNAVAILABLE_PROJECT_INFLOWS: ProjectInflowsForecastInput = {
  available: false,
  items: [],
  excludedAlreadyInvoicedCount: 0,
  otherCurrenciesCount: 0,
  truncated: false,
};

function asSupportedProjectCurrency(raw: string): ProjectBudgetCurrency | null {
  const normalized = raw.trim().toUpperCase();
  if (normalized === 'VND' || normalized === 'USD' || normalized === 'EUR') return normalized;
  return null;
}

// Read-only cross-module consumption via ctx.query('projects.cash_forecast.upcoming_inflows') with summaryOnly: true.
// Zero imports from modules/projects and zero direct Projects-schema SQL (#10863).
async function loadProjectCashInflows(
  ctx: QueryContext,
  today: string,
  bookCurrencyCode: string,
): Promise<ProjectInflowsForecastInput> {
  const unavailable: ProjectInflowsForecastInput = { ...UNAVAILABLE_PROJECT_INFLOWS, currency: bookCurrencyCode };
  if (!ctx.installed('projects')) return unavailable;
  if (ctx.appEnabled && !(await ctx.appEnabled('projects'))) return unavailable;
  const projectCurrency = asSupportedProjectCurrency(bookCurrencyCode);
  if (projectCurrency === null) return unavailable;

  try {
    const res = await ctx.query<ProjectCashForecastUpcomingInflowsResult>(
      'projects.cash_forecast.upcoming_inflows',
      {
        asOf: today,
        horizonDays: CASH_FORECAST_DAYS,
        currency: projectCurrency,
        summaryOnly: true,
      },
    );
    if (res.status !== 'ok') return unavailable;
    const payload = res.value;
    // Distinguish lack of project financial access (viewer or non-managing member) from zero upcoming inflows.
    if (!payload.canManageAny) return { ...UNAVAILABLE_PROJECT_INFLOWS, currency: projectCurrency };
    // Explicitly project only PII-free scalar fields (zero project/milestone/client names or UUIDs).
    const items: CashForecastProjectInflowItem[] = payload.items.map((item) => ({
      expectedDate: item.expectedDate,
      amount: item.amount,
      confidence: item.confidence as CashForecastProjectInflowConfidence,
      sourceKind: item.sourceKind as CashForecastProjectInflowSourceKind,
      periodKey: item.periodKey ?? null,
    }));
    return {
      available: true,
      currency: projectCurrency,
      items,
      excludedAlreadyInvoicedCount: payload.excludedAlreadyInvoicedCount,
      otherCurrenciesCount: payload.otherCurrenciesCount,
      truncated: payload.truncated,
    };
  } catch (err) {
    if (err instanceof DomainError && (err.code === 'MODULE_OFF' || err.code === 'FORBIDDEN')) {
      return unavailable;
    }
    throw err;
  }
}

export async function financeCashForecast(ctx: QueryContext, input: FinanceCashForecastInput): Promise<CashForecast> {
  const entity = await resolveLegalEntity(ctx, input.legalEntityId);
  const today = input.asOf ?? (await databaseToday(ctx.trx));
  const locale = await orgLocale(ctx);
  const isGlobal = isGlobalPack({ localizationPack: locale.localizationPack });
  const currency = locale.baseCurrency;
  const { regime } = await effectiveBooksRegime(ctx, entity, today);
  const prefixes = cashForecastPrefixesForRegime(regime);
  let truncated = false;

  const opening = await openingCash(ctx, entity, today, prefixes.cash, regime);
  const any = await ctx.trx.selectFrom('ludy_finance.journal_entry').select('id').where('org_id', '=', ctx.orgId).where('legal_entity_id', '=', entity).limit(1).executeTakeFirst();

  // Receipts: the customers' open invoices, dated by their terms. One read more than the bound tells whether the bound was hit.
  const seen = { documents: 0 };
  const customers = await loadCustomers(ctx, entity, today, undefined, {
    customers: CASH_FORECAST_PARTIES_MAX + 1,
    documents: CASH_FORECAST_DOCUMENTS_MAX,
    entriesTo: today,
    seen,
    accountPrefix: prefixes.receivable,
  });
  if (customers.length > CASH_FORECAST_PARTIES_MAX || seen.documents > CASH_FORECAST_DOCUMENTS_MAX) truncated = true;
  const owed = customers.slice(0, CASH_FORECAST_PARTIES_MAX);
  const receivables = owed.flatMap((c) => c.receivable.open.map((i) => ({ dueDate: i.dueDate, amountDue: i.amountDue })));
  const unlinkedReceivables = owed.reduce((total, c) => total.plus(c.receivable.other), new Decimal(0));

  // Payments: the payable balance (331 for VN, 2000 for international) of each supplier laid over its purchase invoices, the approved payments taken out first.
  const found = await payableParties(ctx, entity, today, CASH_FORECAST_PARTIES_MAX + 1, prefixes.payable);
  if (found.length > CASH_FORECAST_PARTIES_MAX) truncated = true;
  // A payment that names no supplier lowers what is owed, the largest supplier first; a debt that names none is counted on day 0 with the rest no invoice covers.
  const partyless = new Decimal(await partylessPayables(ctx, entity, today, prefixes.payable));
  let unnamedPaid = partyless.isNegative() ? partyless.negated() : new Decimal(0);
  const suppliers = found.slice(0, CASH_FORECAST_PARTIES_MAX).map((supplier) => {
    const take = Decimal.min(unnamedPaid, supplier.balance);
    unnamedPaid = unnamedPaid.minus(take);
    return { partyId: supplier.partyId, balance: new Decimal(supplier.balance).minus(take).toFixed() };
  });
  const supplierIds = suppliers.map((s) => s.partyId);
  const [probed, approved, scheduledDisbResult] = await Promise.all([
    purchaseDocuments(ctx, entity, today, supplierIds, CASH_FORECAST_DOCUMENTS_MAX + 1, prefixes.payable),
    approvedPayments(ctx, entity, today, currency, CASH_FORECAST_PAYMENTS_MAX + 1),
    loadScheduledDisbursements(ctx, entity, currency, CASH_FORECAST_PAYMENTS_MAX),
  ]);
  if (probed.length > CASH_FORECAST_DOCUMENTS_MAX) truncated = true;
  const documents = probed.slice(0, CASH_FORECAST_DOCUMENTS_MAX);
  if (approved.length > CASH_FORECAST_PAYMENTS_MAX) truncated = true;
  if (scheduledDisbResult.truncated) truncated = true;

  // Deduplicate queued/in-flight Tingee disbursement batch items against approvedPayments and AP 331 bills
  // so a supplier payment in a scheduled disbursement batch is counted once as `scheduled_disbursement` (#13049).
  const disbursementPaymentIds = new Set(scheduledDisbResult.rows.map((r) => r.supplierPaymentId));
  const disbursementAmountByParty = new Map<string, DecimalValue>();
  const disbursementAmountByDoc = new Map<string, DecimalValue>();
  for (const row of scheduledDisbResult.rows) {
    const amt = new Decimal(row.amount);
    if (amt.lessThanOrEqualTo(0)) continue;
    disbursementAmountByParty.set(row.partyId, (disbursementAmountByParty.get(row.partyId) ?? new Decimal(0)).plus(amt));
    disbursementAmountByDoc.set(row.purchaseDocumentId, (disbursementAmountByDoc.get(row.purchaseDocumentId) ?? new Decimal(0)).plus(amt));
  }
  const approvedWindow = approved.slice(0, CASH_FORECAST_PAYMENTS_MAX).filter((p) => !disbursementPaymentIds.has(p.id));
  const documentsByParty = new Map<string, Array<(typeof documents)[number]>>();
  for (const doc of documents) {
    const coveredByDisb = disbursementAmountByDoc.get(doc.id);
    const adjustedTotal = coveredByDisb ? new Decimal(doc.total).minus(coveredByDisb) : new Decimal(doc.total);
    if (adjustedTotal.lessThanOrEqualTo(0)) continue;
    let list = documentsByParty.get(doc.partyId);
    if (!list) {
      list = [];
      documentsByParty.set(doc.partyId, list);
    }
    list.push(coveredByDisb ? { ...doc, total: adjustedTotal.toFixed() } : doc);
  }
  const approvedByParty = new Map<string, Array<(typeof approvedWindow)[number]>>();
  for (const pay of approvedWindow) {
    let list = approvedByParty.get(pay.partyId);
    if (!list) {
      list = [];
      approvedByParty.set(pay.partyId, list);
    }
    list.push(pay);
  }
  const payables: Array<{ dueDate: string; amountDue: string; estimated: boolean }> = [];
  const counted: ApprovedPayment[] = [];
  let unlinkedPayables = partyless.greaterThan(0) ? partyless : new Decimal(0);
  for (const supplier of suppliers) {
    const disbForParty = disbursementAmountByParty.get(supplier.partyId) ?? new Decimal(0);
    const remainingBalance = Decimal.max(new Decimal(supplier.balance).minus(disbForParty), 0);
    const mine = documentsByParty.get(supplier.partyId) ?? [];
    const pool = allocatePayable(mine, remainingBalance.toFixed(), approvedByParty.get(supplier.partyId) ?? [], today);
    payables.push(...pool.open.map((i) => ({ dueDate: i.dueDate, amountDue: i.amountDue, estimated: i.dueDateEstimated })));
    unlinkedPayables = unlinkedPayables.plus(pool.unlinked);
    counted.push(...pool.approved);
  }
  const scheduledDisbursements = projectScheduledDisbursements(
    scheduledDisbResult.rows,
    today,
    currency,
    CASH_FORECAST_DAYS,
    scheduledDisbResult.truncated,
  );

  // Vietnam-only tax schedules (VAT 01/GTGT, CIT provisional, FCT 01/NTNN, VN statutory tax calendar) are gated off for Global pack orgs (#12342).
  const includeTaxEstimates = input.includeTaxEstimates ?? true;
  let vatKind: VatFilingPeriod | null = null;
  let fctMarkers: CashForecastTaxMarker[] = [];
  let derivedTax: { estimates: CashForecastTaxEstimate[]; truncated: boolean } = { estimates: [], truncated: false };
  if (!isGlobal) {
    const org = await ctx.trx.selectFrom('ludy_kernel.tenant').select('vat_filing_period').where('org_id', '=', ctx.orgId).executeTakeFirst();
    vatKind = (org?.vat_filing_period as VatFilingPeriod | null | undefined) ?? null;
    const [fctData, fctReceipts] = await Promise.all([
      loadActiveFctAssessments(ctx, entity),
      loadLatestTaxReceipts(ctx, entity, 'fct_01_ntnn'),
    ]);
    const fctDerived = deriveFctCashForecastEstimates(fctData.assessments, fctReceipts.byKey, today, CASH_FORECAST_DAYS);
    if (includeTaxEstimates && (fctData.truncated || fctReceipts.truncated || fctDerived.truncated)) {
      truncated = true;
    }
    fctMarkers = fctDerived.markers;
    derivedTax = includeTaxEstimates
      ? await derivedTaxEstimates(ctx, entity, today, vatKind, fctDerived.estimates)
      : { estimates: [], truncated: false };
    if (derivedTax.truncated) truncated = true;
  }

  const months = horizonMonths(today, CASH_FORECAST_DAYS);
  const [entered, recurringResult, recurringArResult, payrollResult, markers] = await Promise.all([
    enteredItems(ctx, entity),
    loadActiveRecurringTemplates(ctx, entity),
    loadActiveRecurringInvoiceTemplates(ctx, entity, isGlobal),
    loadPayrollLedgerRows(ctx, entity, today),
    isGlobal ? Promise.resolve<CashForecastTaxMarker[]>([]) : taxMarkers(ctx, entity, today, vatKind, fctMarkers),
  ]);
  if (recurringResult.truncated || recurringArResult.truncated || payrollResult.truncated) truncated = true;
  const recurringTemplates = recurringResult.templates;
  const [recurringDedupResult, recurringArDedupResult] = await Promise.all([
    loadRecurringDedupSignals(ctx, entity, today, recurringTemplates, months, prefixes.payable),
    loadRecurringInvoiceGenerations(ctx, entity, recurringArResult.templates, months),
  ]);
  if (recurringDedupResult.truncated || recurringArDedupResult.truncated) truncated = true;
  const recurringAr = projectRecurringInvoiceInflows(
    recurringArResult.templates,
    today,
    currency,
    {
      generatedTemplatePeriods: recurringArDedupResult.generatedTemplatePeriods,
      generatedRuns: recurringArDedupResult.generatedRuns,
    },
    CASH_FORECAST_DAYS,
    recurringArResult.truncated || recurringArDedupResult.truncated,
  );

  const includeProjectInflows = input.includeProjectInflows === true;
  const projectInflows = includeProjectInflows ? await loadProjectCashInflows(ctx, today, currency) : undefined;
  if (projectInflows?.truncated) truncated = true;

  const includeOpenArAp = input.includeOpenArAp ?? true;
  const includeRecurringAr = input.includeRecurringAr ?? true;
  const includeScheduledDisbursements = input.includeScheduledDisbursements ?? true;
  const includeManualItems = input.includeManualItems ?? true;

  return buildCashForecast({
    legalEntityId: entity,
    today,
    openingCash: opening,
    empty: any === undefined,
    receivables,
    unlinkedReceivables: unlinkedReceivables.toFixed(),
    payables,
    unlinkedPayables: unlinkedPayables.toFixed(),
    approvedPayments: counted,
    taxMarkers: markers,
    taxEstimates: derivedTax.estimates,
    includeTaxEstimates,
    entered,
    recurringTemplates,
    recurringDedup: recurringDedupResult.signals,
    payrollRows: payrollResult.rows,
    includeProjectInflows,
    projectInflows,
    includeOpenArAp,
    includeRecurringAr,
    includeScheduledDisbursements,
    includeManualItems,
    recurringAr,
    scheduledDisbursements,
    truncated,
  });
}

export const financeCashForecastQuery = defineQuery({
  name: 'finance.cash_forecast',
  input: zFinanceCashForecastInput,
  access: ALL,
  handler: (ctx, input): Promise<CashForecast> => financeCashForecast(ctx, input),
});
