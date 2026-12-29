// SPDX-License-Identifier: AGPL-3.0-only
// The 30/60/90-day cash-flow forecast (#4391) as pure functions: nothing here reads the database or calls a model. The reads (cash-forecast.ts) hand over what the books hold; this file
// decides every figure. Money is decimal strings and decimal.js throughout, never a JS number.
//
// The rules (the design and the PO's decisions are on #4391):
// - Day 0 is the as-of day. The opening cash is the booked 111 + 112 on it, so the balance of day 0 is that cash plus the items dated day 0.
// - A receipt is an open sales invoice on its due date (invoice date + terms). A receipt already overdue is NOT counted (its money has not come): it is returned apart. The part of 131 no
//   invoice covers is also not counted.
// - A payable is an open purchase invoice dated on its due_date when present (#4395), else its invoice date + PAYABLE_TERMS_DAYS
//   (flagged as an estimate), and an overdue one on day 0: a debt owed is expected to be paid, a receivable that is late is not expected.
//   The part of 331 no purchase invoice covers is counted on day 0.
// - An approved supplier payment is dated on the first day its bank file may go. Its amount is still inside the party's 331 until a bank line is matched, so it is taken out of that
//   party's pool first (and its invoice out of the allocation): nothing is counted twice. What it counts for is capped by the party's 331 balance, so a payment already booked by hand does not
//   leave twice.
// - An item the owner entered (#5326) falls on each of its dates in the window (domain/cash-forecast-items.ts) as entered_in or entered_out. Entering one takes its category off the left-out line (loan: loans;
//   other: recurring costs, only when it repeats); the books' own figures are unchanged. Nothing else is derived from its label, which never gets here.
// - Items past day 90 are left out. The lowest balance is the earliest day on a tie.
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import {
  CASH_FORECAST_CHECKPOINTS,
  CASH_FORECAST_DAYS,
  CASH_FORECAST_DIP_WINDOW_DAYS,
  CASH_FORECAST_NOT_INCLUDED,
  CASH_FORECAST_TAX_ESTIMATES_MAX,
  CASH_FORECAST_TOP_ITEMS,
  PAYABLE_TERMS_DAYS,
  taxDues,
  type CashForecast,
  type CashForecastCashDipAlert,
  type CashForecastCheckpoint,
  type CashForecastDipActionLink,
  type CashForecastEnteredCategory,
  type CashForecastEnteredDirection,
  type CashForecastEnteredRecurrence,
  type CashForecastItem,
  type CashForecastNotIncluded,
  type CashForecastPayrollEstimate,
  type CashForecastPayrollOccurrence,
  type CashForecastProjectInflowItem,
  type CashForecastProjectInflowsSummary,
  type CashForecastRecurringArSummary,
  type CashForecastRecurringExpense,
  type CashForecastScheduledDisbursementSummary,
  type CashForecastTaxEstimate,
  type CashForecastTaxMarker,
  type ExpenseBudgetCategory,
  type PitFilingPeriod,
  type VatFilingPeriod,
} from '@ludy/kernel-contract';
import { occurrencesOf } from './cash-forecast-items.ts';
import { computeTroughWarning } from './cash-forecast-sources.ts';
import { canonical } from './money.ts';
import { addDays, allocateReceivable, daysBetween, type OpenInvoice, type SaleInvoice } from './payment-reminder.ts';
import { clampDayToMonth } from './recurring-expenses.ts';
import { vatPeriod } from './vat-return.ts';

const ZERO = new Decimal(0);
const sumOf = (values: readonly DecimalValue[]): DecimalValue => values.reduce((total, v) => total.plus(v), ZERO);

export interface ApprovedPayment {
  // The purchase invoice it pays (one payment per invoice) and what it pays, a decimal string above zero.
  documentId: string;
  amount: string;
  // The first day its bank file may go: its 24-hour hold's day, else the as-of day (never earlier than that).
  payableOn: string;
}

export interface PayableDocument extends SaleInvoice {
  dueDate?: string | null | undefined;
}

export interface OpenPayable extends OpenInvoice {
  dueDateEstimated: boolean;
}

export interface PayablePool {
  open: OpenPayable[];
  // The 331 balance no purchase invoice covers (positive), counted on day 0.
  unlinked: string;
  // The approved payments that count, each capped so that together they never exceed the party's 331 balance.
  approved: ApprovedPayment[];
}

// Lays one supplier's 331 balance (credit minus debit, a decimal string) over its purchase invoices, after taking its approved payments out: the payments count first, in the order of their day, up to the
// balance, and what each counts for comes off its own invoice (the whole invoice leaves the allocation only when the payment covers all of it; a partial payment leaves the rest of the invoice to be laid
// over). A balance at or below zero (nothing owed, or overpaid) counts nothing, and neither does an approved payment of a supplier with no positive balance. Open invoices use their explicit dueDate when
// present, else invoice date + PAYABLE_TERMS_DAYS (flagged dueDateEstimated).
export function allocatePayable(documents: readonly PayableDocument[], balance: string, approved: readonly ApprovedPayment[], today: string): PayablePool {
  let left = Decimal.max(new Decimal(balance), 0);
  const counted: ApprovedPayment[] = [];
  const paidOn = new Map<string, DecimalValue>();
  for (const payment of [...approved].sort((a, b) => a.payableOn.localeCompare(b.payableOn) || a.documentId.localeCompare(b.documentId))) {
    if (left.lessThanOrEqualTo(0)) break;
    const amount = Decimal.min(new Decimal(payment.amount), left);
    if (amount.lessThanOrEqualTo(0)) continue;
    left = left.minus(amount);
    counted.push({ ...payment, amount: amount.toFixed() });
    paidOn.set(payment.documentId, (paidOn.get(payment.documentId) ?? new Decimal(0)).plus(amount));
  }
  const remaining = documents.flatMap((d) => {
    const paid = paidOn.get(d.id);
    if (!paid) return [d];
    const rest = new Decimal(d.total).minus(paid);
    return rest.greaterThan(0) ? [{ ...d, total: rest.toFixed() }] : [];
  });
  const byId = new Map(remaining.map((d) => [d.id, d]));
  const rest = allocateReceivable(remaining, left.toFixed(), today, PAYABLE_TERMS_DAYS);
  const open: OpenPayable[] = rest.open.map((inv) => {
    const docDue = byId.get(inv.id)?.dueDate ?? null;
    const dueDate = docDue ?? inv.dueDate;
    return {
      ...inv,
      dueDate,
      daysOverdue: daysBetween(dueDate, today),
      dueDateEstimated: docDue === null,
    };
  });
  return { open, unlinked: rest.other, approved: counted };
}

// An item the owner entered, as the forecast needs it: no label (the owner's words never reach the figures, the audit or the model).
export interface EnteredForecastItem {
  category: CashForecastEnteredCategory;
  direction: CashForecastEnteredDirection;
  // Whole dong above zero, a decimal string.
  amount: string;
  firstDate: string;
  recurrence: CashForecastEnteredRecurrence;
  endDate: string | null;
}

// What an entered item brings into the forecast, so the left-out line stops naming it. A one-off "other" is no recurring cost, so it leaves that line alone.
const COVERS: Readonly<Record<CashForecastEnteredCategory, CashForecastNotIncluded>> = { payroll: 'payroll', insurance: 'insurance', tax: 'tax', rent: 'rent', loan: 'loans', other: 'recurring' };

export interface AutoCoveredCategories {
  recurringCategories?: readonly ExpenseBudgetCategory[] | undefined;
  hasPayroll?: boolean | undefined;
  hasInsurance?: boolean | undefined;
}

export function notIncludedAfter(
  entered: readonly Pick<EnteredForecastItem, 'category' | 'recurrence'>[],
  autoCovered?: AutoCoveredCategories,
): CashForecastNotIncluded[] {
  const covered = new Set<CashForecastNotIncluded>();
  for (const item of entered) {
    if (item.category === 'other' && item.recurrence === 'once') continue;
    covered.add(COVERS[item.category]);
  }
  if (autoCovered) {
    if (autoCovered.hasPayroll) covered.add('payroll');
    if (autoCovered.hasInsurance) covered.add('insurance');
    for (const cat of autoCovered.recurringCategories ?? []) {
      if (cat === 'rent') covered.add('rent');
      else if (cat === 'payroll_bhxh') {
        covered.add('payroll');
        covered.add('insurance');
      } else {
        covered.add('recurring');
      }
    }
  }
  return CASH_FORECAST_NOT_INCLUDED.filter((key) => !covered.has(key));
}

/** Ordered list of calendar months (YYYY-MM) overlapping [today, addDays(today, days)]. */
export function horizonMonths(today: string, days: number = CASH_FORECAST_DAYS): string[] {
  const last = addDays(today, days);
  const startYear = Number(today.slice(0, 4));
  const startMonth = Number(today.slice(5, 7));
  const endYear = Number(last.slice(0, 4));
  const endMonth = Number(last.slice(5, 7));
  const months: string[] = [];
  let y = startYear;
  let m = startMonth;
  const maxMonths = Math.ceil(days / 28) + 3;
  while ((y < endYear || (y === endYear && m <= endMonth)) && months.length < maxMonths) {
    months.push(`${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return months;
}

export interface RecurringExpenseSchedule {
  id: string;
  category: ExpenseBudgetCategory;
  amount: string;
  partyId: string | null;
  expenseAccount: string;
  dayOfMonth: number;
}

export interface RecurringExpenseDedupSignals {
  postedTemplatePeriods: ReadonlySet<string>;
  postedPartyAmounts: readonly { partyId: string; period: string; amount: string }[];
  postedAccountAmounts: readonly { expenseAccount: string; period: string; amount: string; partyId?: string | null | undefined }[];
}

const EMPTY_DEDUP: RecurringExpenseDedupSignals = {
  postedTemplatePeriods: new Set<string>(),
  postedPartyAmounts: [],
  postedAccountAmounts: [],
};

function recurringCategoryMatchesEntered(templateCat: ExpenseBudgetCategory, enteredCat: CashForecastEnteredCategory): boolean {
  if (templateCat === 'rent') return enteredCat === 'rent';
  if (templateCat === 'payroll_bhxh') return enteredCat === 'payroll' || enteredCat === 'insurance';
  return enteredCat === 'other';
}

/**
 * Projects active recurring_expense_template schedules within [today, today + days], deduplicating against
 * executed recurring voucher generations, already-posted purchase documents / payment vouchers, and manual cash_forecast_item outflows.
 * Past occurrences (dueDate < today) are intentionally omitted without day-0 catch-up, matching occurrencesOf for manual items.
 */
export function projectRecurringExpenses(
  templates: readonly RecurringExpenseSchedule[],
  today: string,
  entered: readonly EnteredForecastItem[],
  dedup: RecurringExpenseDedupSignals = EMPTY_DEDUP,
  days: number = CASH_FORECAST_DAYS,
): CashForecastRecurringExpense[] {
  if (templates.length === 0) return [];
  const last = addDays(today, days);
  const months = horizonMonths(today, days);

  const manualOutflows: Array<{ period: string; date: string; category: CashForecastEnteredCategory; amount: DecimalValue; used: boolean }> = [];
  for (const item of entered) {
    if (item.direction !== 'out') continue;
    const amount = new Decimal(item.amount);
    if (amount.lessThanOrEqualTo(0)) continue;
    for (const date of occurrencesOf(item, today, days)) {
      manualOutflows.push({ period: date.slice(0, 7), date, category: item.category, amount, used: false });
    }
  }

  const partyPool = dedup.postedPartyAmounts.map((p) => ({ ...p, amount: new Decimal(p.amount), used: false }));
  const accountPool = dedup.postedAccountAmounts.map((a) => ({ ...a, amount: new Decimal(a.amount), used: false }));

  const ordered = [...templates].sort((a, b) => a.dayOfMonth - b.dayOfMonth || a.id.localeCompare(b.id));
  const projected: CashForecastRecurringExpense[] = [];

  for (const tpl of ordered) {
    const amount = new Decimal(tpl.amount);
    if (amount.lessThanOrEqualTo(0)) continue;
    for (const period of months) {
      const dueDate = clampDayToMonth(period, tpl.dayOfMonth);
      if (dueDate < today || dueDate > last) continue;

      if (dedup.postedTemplatePeriods.has(`${tpl.id}:${period}`)) continue;

      if (tpl.partyId !== null) {
        const partyHit = partyPool.find((p) => !p.used && p.partyId === tpl.partyId && p.period === period && p.amount.equals(amount));
        if (partyHit) {
          partyHit.used = true;
          continue;
        }
      }

      const accountHit = accountPool.find(
        (a) =>
          !a.used &&
          a.expenseAccount === tpl.expenseAccount &&
          a.period === period &&
          a.amount.equals(amount) &&
          (tpl.partyId === null || a.partyId === null || a.partyId === undefined || a.partyId === tpl.partyId),
      );
      if (accountHit) {
        accountHit.used = true;
        continue;
      }

      const manualHit = manualOutflows.find(
        (m) => !m.used && m.period === period && recurringCategoryMatchesEntered(tpl.category, m.category) && m.amount.equals(amount),
      );
      if (manualHit) {
        manualHit.used = true;
        continue;
      }

      projected.push({
        templateId: tpl.id,
        category: tpl.category,
        period,
        dueDate,
        amount: canonical(amount),
        source: 'recurring_template',
      });
    }
  }

  return projected.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.templateId.localeCompare(b.templateId));
}

function prevMonthYm(periodYm: string): string {
  const year = Number(periodYm.slice(0, 4));
  const month = Number(periodYm.slice(5, 7));
  if (month === 1) return `${String(year - 1).padStart(4, '0')}-12`;
  return `${String(year).padStart(4, '0')}-${String(month - 1).padStart(2, '0')}`;
}

export interface PayrollLedgerRow {
  entryDate: string;
  isCashSettlement: boolean;
  wagesDebit: string;
  wagesNetCredit: string;
  insuranceDebit: string;
  insuranceNetCredit: string;
}

export interface PayrollBaseline {
  baselinePeriod: string | null;
  payDayOfMonth: number;
  insurancePayDayOfMonth: number;
  monthlyNetPay: string;
  monthlyStatutoryInsurance: string;
  monthlyTotal: string;
  settledWagesByPeriod: ReadonlyMap<string, string>;
  settledInsuranceByPeriod: ReadonlyMap<string, string>;
}

/**
 * Derives the latest approved/posted monthly payroll cash outflow from ludy_finance ledger rows (TK 334 and regime-specific statutory insurance TK 3382/3383/3384 + 3385 for TT133 or 3386 for TT99).
 * Prefers the latest completed month strictly before `today`'s month so a mid-month advance or partial settlement never shrinks the baseline or shifts the normal pay day; falls back to the current month only when no earlier period exists.
 * Prefers cash-settled payroll entries (giving exact outflow and pay day); falls back to latest net accrual (Cr 334 - Dr 334, default end-of-month).
 */
export function derivePayrollBaseline(rows: readonly PayrollLedgerRow[], today?: string): PayrollBaseline {
  const settledWagesByPeriod = new Map<string, string>();
  const settledInsuranceByPeriod = new Map<string, string>();

  interface MonthBucket {
    settledWages: DecimalValue;
    settledInsurance: DecimalValue;
    accruedWages: DecimalValue;
    accruedInsurance: DecimalValue;
    latestWagesPayDay: number;
    latestInsurancePayDay: number;
  }

  const byMonth = new Map<string, MonthBucket>();
  const bucketOf = (period: string): MonthBucket => {
    let b = byMonth.get(period);
    if (!b) {
      b = { settledWages: ZERO, settledInsurance: ZERO, accruedWages: ZERO, accruedInsurance: ZERO, latestWagesPayDay: 0, latestInsurancePayDay: 0 };
      byMonth.set(period, b);
    }
    return b;
  };

  for (const row of rows) {
    const period = row.entryDate.slice(0, 7);
    const day = Number(row.entryDate.slice(8, 10));
    const b = bucketOf(period);
    if (row.isCashSettlement) {
      const wd = new Decimal(row.wagesDebit);
      if (wd.greaterThan(0)) {
        b.settledWages = b.settledWages.plus(wd);
        if (day > b.latestWagesPayDay) b.latestWagesPayDay = day;
      }
      const id = new Decimal(row.insuranceDebit);
      if (id.greaterThan(0)) {
        b.settledInsurance = b.settledInsurance.plus(id);
        if (day > b.latestInsurancePayDay) b.latestInsurancePayDay = day;
      }
    } else {
      b.accruedWages = b.accruedWages.plus(new Decimal(row.wagesNetCredit));
      b.accruedInsurance = b.accruedInsurance.plus(new Decimal(row.insuranceNetCredit));
    }
  }

  for (const [period, b] of byMonth) {
    if (b.settledWages.greaterThan(0)) settledWagesByPeriod.set(period, canonical(b.settledWages));
    if (b.settledInsurance.greaterThan(0)) settledInsuranceByPeriod.set(period, canonical(b.settledInsurance));
  }

  const currentPeriod = today ? today.slice(0, 7) : null;
  const allPeriodsDesc = [...byMonth.keys()].sort((a, b) => b.localeCompare(a));
  // Prefer completed months strictly before currentPeriod; fall back to currentPeriod only when no completed month exists.
  const completedPeriodsDesc = currentPeriod ? allPeriodsDesc.filter((p) => p < currentPeriod) : allPeriodsDesc;
  const candidateOrder = currentPeriod
    ? [...completedPeriodsDesc, ...allPeriodsDesc.filter((p) => p >= currentPeriod)]
    : allPeriodsDesc;

  const latestSettledInsurance = (periods: readonly string[]): DecimalValue => {
    for (const p of periods) {
      const b = byMonth.get(p);
      if (b && b.settledInsurance.greaterThan(0)) return b.settledInsurance;
    }
    return ZERO;
  };

  // Path A: latest month (completed first) with cash-settled TK 334 wages.
  // Outlier guard: if the latest completed month's wages exceed 1.5x the immediately preceding completed calendar month's wages
  // (e.g., 13th-month Tet bonus, severance, or a 2-month catch-up), use the immediately preceding normal month as baseline.
  const settledCandidates = candidateOrder.filter((p) => {
    const b = byMonth.get(p);
    return b !== undefined && b.settledWages.greaterThan(0);
  });
  if (settledCandidates.length > 0) {
    let chosen = settledCandidates[0] as string;
    if (settledCandidates.length >= 2) {
      const latestBucket = byMonth.get(chosen);
      const priorPeriod = settledCandidates[1] as string;
      const priorBucket = byMonth.get(priorPeriod);
      const isAdjacentMonth = priorPeriod === prevMonthYm(chosen);
      const bothCompleted = !currentPeriod || (chosen < currentPeriod && priorPeriod < currentPeriod);
      if (isAdjacentMonth && bothCompleted && latestBucket && priorBucket && latestBucket.settledWages.greaterThan(priorBucket.settledWages.times(new Decimal('1.5')))) {
        chosen = priorPeriod;
      }
    }
    const latestSettledInsuranceBucket = (periods: readonly string[]): MonthBucket | null => {
      for (const p of periods) {
        const mb = byMonth.get(p);
        if (mb && mb.settledInsurance.greaterThan(0)) return mb;
      }
      return null;
    };
    const b = byMonth.get(chosen) as MonthBucket;
    const insPool = currentPeriod && chosen < currentPeriod ? completedPeriodsDesc : candidateOrder;
    const fallbackInsBucket = latestSettledInsuranceBucket(insPool);
    const fallbackIns = fallbackInsBucket ? fallbackInsBucket.settledInsurance : ZERO;
    const insurance = b.settledInsurance.greaterThan(0)
      ? b.settledInsurance
      : fallbackIns.greaterThan(0)
        ? fallbackIns
        : Decimal.max(b.accruedInsurance, ZERO);
    const payDay = b.latestWagesPayDay >= 1 && b.latestWagesPayDay <= 31 ? b.latestWagesPayDay : 31;
    const insDaySource = b.settledInsurance.greaterThan(0) ? b.latestInsurancePayDay : (fallbackInsBucket?.latestInsurancePayDay ?? 0);
    const insurancePayDay = insDaySource >= 1 && insDaySource <= 31 ? insDaySource : payDay;
    const total = b.settledWages.plus(insurance);
    return {
      baselinePeriod: chosen,
      payDayOfMonth: payDay,
      insurancePayDayOfMonth: insurancePayDay,
      monthlyNetPay: canonical(b.settledWages),
      monthlyStatutoryInsurance: canonical(insurance),
      monthlyTotal: canonical(total),
      settledWagesByPeriod,
      settledInsuranceByPeriod,
    };
  }

  // Path B: fallback to latest month (completed first) with positive net accrual on TK 334 (Cr 334 - Dr 334 = net pay).
  // Apply the same 1.5x adjacent-month outlier guard as Path A so a one-off bonus/catch-up accrual does not inflate future months.
  const accruedCandidates = candidateOrder.filter((p) => {
    const b = byMonth.get(p);
    return b !== undefined && b.accruedWages.greaterThan(0);
  });
  if (accruedCandidates.length > 0) {
    let chosen = accruedCandidates[0] as string;
    if (accruedCandidates.length >= 2) {
      const latestBucket = byMonth.get(chosen);
      const priorPeriod = accruedCandidates[1] as string;
      const priorBucket = byMonth.get(priorPeriod);
      const isAdjacentMonth = priorPeriod === prevMonthYm(chosen);
      const bothCompleted = !currentPeriod || (chosen < currentPeriod && priorPeriod < currentPeriod);
      if (isAdjacentMonth && bothCompleted && latestBucket && priorBucket && latestBucket.accruedWages.greaterThan(priorBucket.accruedWages.times(new Decimal('1.5')))) {
        chosen = priorPeriod;
      }
    }
    const b = byMonth.get(chosen) as MonthBucket;
    const insPool = currentPeriod && chosen < currentPeriod ? completedPeriodsDesc : candidateOrder;
    const insurance = b.accruedInsurance.greaterThan(0) ? b.accruedInsurance : latestSettledInsurance(insPool);
    const total = b.accruedWages.plus(insurance);
    return {
      baselinePeriod: chosen,
      payDayOfMonth: 31,
      insurancePayDayOfMonth: 31,
      monthlyNetPay: canonical(b.accruedWages),
      monthlyStatutoryInsurance: canonical(insurance),
      monthlyTotal: canonical(total),
      settledWagesByPeriod,
      settledInsuranceByPeriod,
    };
  }

  return {
    baselinePeriod: null,
    payDayOfMonth: 31,
    insurancePayDayOfMonth: 31,
    monthlyNetPay: '0',
    monthlyStatutoryInsurance: '0',
    monthlyTotal: '0',
    settledWagesByPeriod,
    settledInsuranceByPeriod,
  };
}

/**
 * Projects monthly payroll + statutory insurance outflows within [today, today + days], deduplicated against
 * already-paid current-month settlements and manual cash_forecast_item payroll/insurance entries (subtracting partial amounts
 * floored at 0 rather than wiping the whole month), and skipping periods where a payroll_bhxh recurring template is projected.
 */
export function projectPayrollEstimate(
  rows: readonly PayrollLedgerRow[],
  today: string,
  entered: readonly EnteredForecastItem[],
  recurringExpenses: readonly CashForecastRecurringExpense[],
  days: number = CASH_FORECAST_DAYS,
  coveredPayrollPeriods?: ReadonlySet<string>,
): CashForecastPayrollEstimate {
  const baseline = derivePayrollBaseline(rows, today);
  if (baseline.baselinePeriod === null || new Decimal(baseline.monthlyTotal).lessThanOrEqualTo(0)) {
    return {
      baselinePeriod: null,
      payDayOfMonth: 31,
      monthlyNetPay: '0',
      monthlyStatutoryInsurance: '0',
      monthlyTotal: '0',
      occurrences: [],
    };
  }

  const last = addDays(today, days);
  const months = horizonMonths(today, days);

  const manualPayrollByPeriod = new Map<string, DecimalValue>();
  const manualInsuranceByPeriod = new Map<string, DecimalValue>();
  for (const item of entered) {
    if (item.direction !== 'out') continue;
    const amount = new Decimal(item.amount);
    if (amount.lessThanOrEqualTo(0)) continue;
    if (item.category !== 'payroll' && item.category !== 'insurance') continue;
    for (const date of occurrencesOf(item, today, days)) {
      const period = date.slice(0, 7);
      if (item.category === 'payroll') {
        manualPayrollByPeriod.set(period, (manualPayrollByPeriod.get(period) ?? ZERO).plus(amount));
      } else {
        manualInsuranceByPeriod.set(period, (manualInsuranceByPeriod.get(period) ?? ZERO).plus(amount));
      }
    }
  }

  const recurringPayrollPeriods = new Set<string>(coveredPayrollPeriods);
  for (const r of recurringExpenses) {
    if (r.category === 'payroll_bhxh') recurringPayrollPeriods.add(r.period);
  }

  const baseNetPay = new Decimal(baseline.monthlyNetPay);
  const baseInsurance = new Decimal(baseline.monthlyStatutoryInsurance);
  const occurrences: CashForecastPayrollOccurrence[] = [];

  for (const period of months) {
    if (recurringPayrollPeriods.has(period)) continue;

    const wagesDueDate = clampDayToMonth(period, baseline.payDayOfMonth);
    const insuranceDueDate = clampDayToMonth(period, baseline.insurancePayDayOfMonth);
    const wagesInWindow = wagesDueDate >= today && wagesDueDate <= last;
    const insuranceInWindow = insuranceDueDate >= today && insuranceDueDate <= last;
    if (!wagesInWindow && !insuranceInWindow) continue;

    const settledWages = new Decimal(baseline.settledWagesByPeriod.get(period) ?? '0');
    const settledInsurance = new Decimal(baseline.settledInsuranceByPeriod.get(period) ?? '0');
    const manualWages = manualPayrollByPeriod.get(period) ?? ZERO;
    const manualInsurance = manualInsuranceByPeriod.get(period) ?? ZERO;
    const netPay = wagesInWindow ? Decimal.max(ZERO, baseNetPay.minus(settledWages).minus(manualWages)) : ZERO;
    const insurance = insuranceInWindow ? Decimal.max(ZERO, baseInsurance.minus(settledInsurance).minus(manualInsurance)) : ZERO;
    const total = netPay.plus(insurance);
    if (total.lessThanOrEqualTo(0)) continue;

    if (wagesDueDate !== insuranceDueDate && netPay.greaterThan(0) && insurance.greaterThan(0)) {
      occurrences.push(
        {
          period,
          dueDate: wagesDueDate,
          netPayAmount: canonical(netPay),
          statutoryInsuranceAmount: '0',
          totalAmount: canonical(netPay),
          source: 'payroll_estimate',
        },
        {
          period,
          dueDate: insuranceDueDate,
          netPayAmount: '0',
          statutoryInsuranceAmount: canonical(insurance),
          totalAmount: canonical(insurance),
          source: 'payroll_estimate',
        },
      );
    } else {
      const dueDate = wagesInWindow && netPay.greaterThan(0) ? wagesDueDate : insuranceInWindow ? insuranceDueDate : wagesDueDate;
      occurrences.push({
        period,
        dueDate,
        netPayAmount: canonical(netPay),
        statutoryInsuranceAmount: canonical(insurance),
        totalAmount: canonical(total),
        source: 'payroll_estimate',
      });
    }
  }

  occurrences.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.period.localeCompare(b.period));

  return {
    baselinePeriod: baseline.baselinePeriod,
    payDayOfMonth: baseline.payDayOfMonth,
    monthlyNetPay: baseline.monthlyNetPay,
    monthlyStatutoryInsurance: baseline.monthlyStatutoryInsurance,
    monthlyTotal: baseline.monthlyTotal,
    occurrences,
  };
}

/**
 * Deterministic 30-day cash-dip detector (AI-off): checks whether projected cash drops below zero within 30 days
 * (i.e. insufficient to cover upcoming payroll, tax, and other obligations in days 0..30), returning structured metadata
 * with actionable deep-link flags ('overdue_ar', 'ap_batch') when those levers exist.
 */
export function detectCashDipAlert(params: {
  today: string;
  balances: readonly DecimalValue[];
  items: readonly CashForecastItem[];
  entered: readonly EnteredForecastItem[];
  recurringExpenses: readonly CashForecastRecurringExpense[];
  overdueReceipts: DecimalValue;
}): CashForecastCashDipAlert | null {
  const { today, balances, items, entered, recurringExpenses, overdueReceipts } = params;
  const maxDay = Math.min(CASH_FORECAST_DIP_WINDOW_DAYS, balances.length - 1);
  if (maxDay < 0) return null;

  let minDay = 0;
  for (let d = 1; d <= maxDay; d++) {
    const cur = balances[d] ?? ZERO;
    const best = balances[minDay] ?? ZERO;
    if (cur.lessThan(best)) minDay = d;
  }

  const minBalance = balances[minDay] ?? ZERO;
  if (minBalance.greaterThanOrEqualTo(0)) return null;

  let payrollObligations = ZERO;
  let taxObligations = ZERO;
  let hasApIn30 = false;

  for (const item of items) {
    const at = indexOf(today, item.date);
    if (at < 0 || at > maxDay) continue;
    if (item.kind === 'payroll_estimate') {
      payrollObligations = payrollObligations.plus(item.amount);
    } else if (item.kind === 'derived_tax') {
      taxObligations = taxObligations.plus(item.amount);
    } else if (
      item.kind === 'payable' ||
      item.kind === 'unlinked_payable' ||
      item.kind === 'approved_payment' ||
      item.kind === 'scheduled_disbursement'
    ) {
      hasApIn30 = true;
    }
  }

  for (const rec of recurringExpenses) {
    if (rec.category !== 'payroll_bhxh') continue;
    const at = indexOf(today, rec.dueDate);
    if (at >= 0 && at <= maxDay) payrollObligations = payrollObligations.plus(rec.amount);
  }

  for (const e of entered) {
    if (e.direction !== 'out') continue;
    const amount = new Decimal(e.amount);
    if (amount.lessThanOrEqualTo(0)) continue;
    if (e.category !== 'payroll' && e.category !== 'insurance' && e.category !== 'tax') continue;
    const count = occurrencesOf(e, today, maxDay).length;
    if (count > 0) {
      const total = amount.times(count);
      if (e.category === 'tax') taxObligations = taxObligations.plus(total);
      else payrollObligations = payrollObligations.plus(total);
    }
  }

  const obligationsTotal = payrollObligations.plus(taxObligations);
  const actionLinks: CashForecastDipActionLink[] = [];
  if (overdueReceipts.greaterThan(0)) actionLinks.push('overdue_ar');
  if (hasApIn30) actionLinks.push('ap_batch');

  return {
    date: addDays(today, minDay),
    projectedBalance: canonical(minBalance),
    shortfall: canonical(minBalance.negated()),
    obligations: {
      payroll: canonical(payrollObligations),
      tax: canonical(taxObligations),
      total: canonical(obligationsTotal),
    },
    actionLinks,
  };
}

// The last ended calendar month or quarter strictly before `today` (YYYY-MM-DD), for VAT payable estimation (#6773).
export function lastEndedVatPeriod(today: string, kind: VatFilingPeriod): string {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  if (kind === 'month') {
    if (month === 1) return `${year - 1}-12`;
    return `${year}-${String(month - 1).padStart(2, '0')}`;
  }
  const quarter = Math.ceil(month / 3);
  if (quarter === 1) return `${year - 1}-Q4`;
  return `${year}-Q${quarter - 1}`;
}

// The last ended calendar quarter strictly before `today` (YYYY-MM-DD), for provisional CIT estimation (#6773).
export function lastEndedQuarter(today: string): string {
  return lastEndedVatPeriod(today, 'quarter');
}

// The statutory due date of a VAT return period from the tax calendar (weekends and Vietnam public holidays shifted to the next working day), or null if no rule covers the period.
export function vatDueDate(periodKey: string, kind: VatFilingPeriod): string | null {
  const year = Number(periodKey.slice(0, 4));
  if (year < 2000 || year > 2100) return null;
  const p = vatPeriod(periodKey);
  const dues = taxDues({ obligations: [], vatFilingPeriod: kind, pitFilingPeriod: null, fiscalYearEndMonth: 12 }, p.to, addDays(p.to, 60));
  return dues.find((d) => d.obligation === 'vat_return' && d.period === periodKey)?.dueDate ?? null;
}

// The statutory due date of a calendar-year provisional CIT quarter from the tax calendar (weekends and holidays shifted to the next working day), or null if no rule covers it.
export function citProvisionalDueDate(quarterKey: string): string | null {
  const year = Number(quarterKey.slice(0, 4));
  if (year < 2000 || year > 2100) return null;
  const p = vatPeriod(quarterKey);
  const dues = taxDues({ obligations: ['cit_provisional'], vatFilingPeriod: null, pitFilingPeriod: null, fiscalYearEndMonth: 12 }, p.to, addDays(p.to, 60));
  return dues.find((d) => d.obligation === 'cit_provisional' && d.period === quarterKey)?.dueDate ?? null;
}

// The last ended calendar month or quarter strictly before `today` (YYYY-MM-DD), for PIT withholding (TK 3335) estimation (#13683).
export function lastEndedPitPeriod(today: string, kind: PitFilingPeriod): string {
  return lastEndedVatPeriod(today, kind);
}

// The statutory due date of a PIT withholding (05/KK-TNCN) period from the tax calendar (monthly 20th, quarterly last day of next month, shifted past weekends and holidays), or null if outside calendar bounds.
export function pitWithholdingDueDate(periodKey: string, kind: PitFilingPeriod): string | null {
  const year = Number(periodKey.slice(0, 4));
  if (year < 2000 || year > 2100) return null;
  const p = vatPeriod(periodKey);
  const dues = taxDues({ obligations: ['pit_withholding'], vatFilingPeriod: null, pitFilingPeriod: kind, fiscalYearEndMonth: 12 }, p.to, addDays(p.to, 60));
  return dues.find((d) => d.obligation === 'pit_withholding' && d.period === periodKey)?.dueDate ?? null;
}

export interface PitWithholdingEstimateInput {
  today: string;
  pitFilingPeriod: PitFilingPeriod | null;
  // Open net TK 3335 balance (credit minus debit up to `today`), as a decimal string.
  openBalance3335: string;
  done: boolean;
  hasReceipt: boolean;
}

// Builds the deterministic read-only PIT withholding (TK 3335) derived tax estimate row when the open payable balance is positive,
// its statutory due date falls inside [today, today + CASH_FORECAST_DAYS], and the period is not marked done or backed by a 05/KK-TNCN receipt.
export function derivePitWithholdingEstimate(input: PitWithholdingEstimateInput): CashForecastTaxEstimate | null {
  if (input.pitFilingPeriod === null || input.done || input.hasReceipt) return null;
  const payable = new Decimal(input.openBalance3335);
  if (!payable.isFinite() || payable.lessThanOrEqualTo(0)) return null;
  const periodKey = lastEndedPitPeriod(input.today, input.pitFilingPeriod);
  const dueDate = pitWithholdingDueDate(periodKey, input.pitFilingPeriod);
  if (dueDate === null) return null;
  const at = indexOf(input.today, dueDate);
  if (at < 0 || at > CASH_FORECAST_DAYS) return null;
  return {
    kind: 'pit_withholding',
    obligation: 'pit_withholding',
    period: periodKey,
    dueDate,
    amount: canonical(payable),
    source: 'derived_tax',
  };
}

export interface ProjectInflowsForecastInput {
  available: boolean;
  currency?: string | undefined;
  items: readonly CashForecastProjectInflowItem[];
  excludedAlreadyInvoicedCount: number;
  otherCurrenciesCount: number;
  truncated: boolean;
}

export interface CashForecastInput {
  legalEntityId: string;
  // Day 0, YYYY-MM-DD.
  today: string;
  // The booked 111 + 112 on day 0, a decimal string (it may be negative: an overdraft).
  openingCash: string;
  empty: boolean;
  // Open sales invoices (any date) and the 131 no invoice covers.
  receivables: readonly { dueDate: string; amountDue: string }[];
  unlinkedReceivables: string;
  // The open purchase invoices of every supplier, from allocatePayable, the 331 no invoice covers and the approved payments that count.
  payables: readonly { dueDate: string; amountDue: string; estimated?: boolean | undefined }[];
  unlinkedPayables: string;
  approvedPayments: readonly ApprovedPayment[];
  taxMarkers: readonly CashForecastTaxMarker[];
  // Up to six derived read-only tax estimate rows from the books (VAT payable, provisional CIT, and unpaid/unfiled FCT) on their statutory due dates (#6773, #9886).
  taxEstimates?: readonly CashForecastTaxEstimate[] | undefined;
  // Whether derived tax estimates are included in the forecast projection (true by default).
  includeTaxEstimates?: boolean | undefined;
  // The items the owner entered for this entity (at most CASH_FORECAST_ITEMS_MAX), empty when there are none.
  entered: readonly EnteredForecastItem[];
  // Active recurring fixed-expense templates and deduplication signals (#10610).
  recurringTemplates?: readonly RecurringExpenseSchedule[] | undefined;
  recurringDedup?: RecurringExpenseDedupSignals | undefined;
  // Trailing payroll ledger rows from ludy_finance (TK 334 / TK 3382..3386) for deterministic monthly payroll projection (#10610).
  payrollRows?: readonly PayrollLedgerRow[] | undefined;
  // Opt-in unbilled project milestone & retainer inflows read via cross-module contract query (false by default, #10863).
  includeProjectInflows?: boolean | undefined;
  projectInflows?: ProjectInflowsForecastInput | undefined;
  // Source toggles and projected summaries for recurring customer invoices and scheduled Tingee disbursement batches (#13049).
  includeOpenArAp?: boolean | undefined;
  includeRecurringAr?: boolean | undefined;
  includeScheduledDisbursements?: boolean | undefined;
  includeManualItems?: boolean | undefined;
  recurringAr?: CashForecastRecurringArSummary | undefined;
  scheduledDisbursements?: CashForecastScheduledDisbursementSummary | undefined;
  truncated: boolean;
}

// The day index of a date from day 0: below 0 is before today, above CASH_FORECAST_DAYS is past the horizon.
const indexOf = (today: string, date: string): number => daysBetween(today, date);

export function buildCashForecast(input: CashForecastInput): CashForecast {
  const { today } = input;
  const includeOpenArAp = input.includeOpenArAp ?? true;
  const includeRecurringAr = input.includeRecurringAr ?? true;
  const includeScheduledDisbursements = input.includeScheduledDisbursements ?? true;
  const includeManualItems = input.includeManualItems ?? true;

  const items: CashForecastItem[] = [];
  let overdueReceipts = ZERO;
  let estimatedPayables = false;
  if (includeOpenArAp) {
    for (const r of input.receivables) {
      const amount = new Decimal(r.amountDue);
      if (amount.lessThanOrEqualTo(0)) continue;
      const at = indexOf(today, r.dueDate);
      if (at < 0) overdueReceipts = overdueReceipts.plus(amount);
      else if (at <= CASH_FORECAST_DAYS) items.push({ kind: 'receipt', date: r.dueDate, amount: canonical(amount) });
    }
    for (const p of input.payables) {
      const amount = new Decimal(p.amountDue);
      if (amount.lessThanOrEqualTo(0)) continue;
      const at = indexOf(today, p.dueDate);
      // An overdue payable is expected to be paid at once: day 0.
      if (at <= CASH_FORECAST_DAYS) {
        const estimated = p.estimated ?? true;
        if (estimated) estimatedPayables = true;
        items.push({ kind: 'payable', date: at < 0 ? today : p.dueDate, amount: canonical(amount), estimated });
      }
    }
    const unlinkedPayables = new Decimal(input.unlinkedPayables);
    if (unlinkedPayables.greaterThan(0)) items.push({ kind: 'unlinked_payable', date: today, amount: canonical(unlinkedPayables) });
    for (const a of input.approvedPayments) {
      const amount = new Decimal(a.amount);
      if (amount.lessThanOrEqualTo(0)) continue;
      const at = indexOf(today, a.payableOn);
      if (at <= CASH_FORECAST_DAYS) items.push({ kind: 'approved_payment', date: at < 0 ? today : a.payableOn, amount: canonical(amount) });
    }
  }
  if (includeManualItems) {
    for (const e of input.entered) {
      const amount = new Decimal(e.amount);
      if (amount.lessThanOrEqualTo(0)) continue;
      for (const date of occurrencesOf(e, today)) items.push({ kind: e.direction === 'in' ? 'entered_in' : 'entered_out', date, amount: canonical(amount) });
    }
  }
  const includeTaxEstimates = input.includeTaxEstimates ?? true;
  const taxEstimates: CashForecastTaxEstimate[] = [];
  if (includeTaxEstimates && input.taxEstimates) {
    const ordered = [...input.taxEstimates].sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.kind.localeCompare(b.kind));
    for (const est of ordered) {
      const amount = new Decimal(est.amount);
      if (amount.lessThanOrEqualTo(0)) continue;
      const at = indexOf(today, est.dueDate);
      if (at < 0 || at > CASH_FORECAST_DAYS) continue;
      const normalized = canonical(amount);
      taxEstimates.push({ ...est, amount: normalized, source: 'derived_tax' });
      items.push({ kind: 'derived_tax', date: est.dueDate, amount: normalized, estimated: true });
      if (taxEstimates.length >= CASH_FORECAST_TAX_ESTIMATES_MAX) break;
    }
  }

  const recurringTemplates = input.recurringTemplates ?? [];
  const recurringDedup = input.recurringDedup ?? EMPTY_DEDUP;
  const recurringExpenses = projectRecurringExpenses(
    recurringTemplates,
    today,
    input.entered,
    recurringDedup,
    CASH_FORECAST_DAYS,
  );
  for (const rec of recurringExpenses) {
    items.push({ kind: 'recurring_expense', date: rec.dueDate, amount: rec.amount, estimated: true });
  }

  // Periods covered by an active payroll_bhxh template (projected in window, deduplicated as paid in window, or executed via recurring generation).
  // A past-due template (dueDate < today) with no execution record does NOT suppress an unpaid payroll estimate later in the same month.
  const coveredPayrollPeriods = new Set<string>();
  const last = addDays(today, CASH_FORECAST_DAYS);
  const months = horizonMonths(today, CASH_FORECAST_DAYS);
  for (const tpl of recurringTemplates) {
    if (tpl.category !== 'payroll_bhxh' || new Decimal(tpl.amount).lessThanOrEqualTo(0)) continue;
    for (const period of months) {
      const dueDate = clampDayToMonth(period, tpl.dayOfMonth);
      if ((dueDate >= today && dueDate <= last) || recurringDedup.postedTemplatePeriods.has(`${tpl.id}:${period}`)) {
        coveredPayrollPeriods.add(period);
      }
    }
  }

  const payrollEstimate = projectPayrollEstimate(
    input.payrollRows ?? [],
    today,
    input.entered,
    recurringExpenses,
    CASH_FORECAST_DAYS,
    coveredPayrollPeriods,
  );
  for (const occ of payrollEstimate.occurrences) {
    items.push({ kind: 'payroll_estimate', date: occ.dueDate, amount: occ.totalAmount, estimated: true });
  }

  const includeProjectInflows = input.includeProjectInflows === true;
  let projectInflowsSummary: CashForecastProjectInflowsSummary | undefined;
  let truncated = input.truncated;
  if (includeProjectInflows) {
    if (input.projectInflows?.available === true) {
      let total30 = ZERO;
      let total60 = ZERO;
      let total90 = ZERO;
      let high = ZERO;
      let medium = ZERO;
      let projected = ZERO;
      const normalizedItems: CashForecastProjectInflowItem[] = [];
      for (const inflow of input.projectInflows.items) {
        const amount = new Decimal(inflow.amount);
        if (!amount.isFinite() || amount.lessThanOrEqualTo(0)) continue;
        const at = indexOf(today, inflow.expectedDate);
        if (at < 0 || at > CASH_FORECAST_DAYS) continue;
        const normalized = canonical(amount);
        if (at <= 30) total30 = total30.plus(amount);
        if (at <= 60) total60 = total60.plus(amount);
        total90 = total90.plus(amount);
        if (inflow.confidence === 'high') high = high.plus(amount);
        else if (inflow.confidence === 'medium') medium = medium.plus(amount);
        else projected = projected.plus(amount);
        normalizedItems.push({
          expectedDate: inflow.expectedDate,
          amount: normalized,
          confidence: inflow.confidence,
          sourceKind: inflow.sourceKind,
          periodKey: inflow.periodKey ?? null,
        });
        items.push({ kind: 'project_inflow', date: inflow.expectedDate, amount: normalized, estimated: true });
      }
      if (input.projectInflows.truncated) truncated = true;
      projectInflowsSummary = {
        available: true,
        ...(input.projectInflows.currency ? { currency: input.projectInflows.currency } : {}),
        total30: canonical(total30),
        total60: canonical(total60),
        total90: canonical(total90),
        byConfidence: {
          high: canonical(high),
          medium: canonical(medium),
          projected: canonical(projected),
        },
        itemCount: normalizedItems.length,
        excludedAlreadyInvoicedCount: input.projectInflows.excludedAlreadyInvoicedCount,
        otherCurrenciesCount: input.projectInflows.otherCurrenciesCount,
        orgScopedNote: true,
        truncated: input.projectInflows.truncated,
        items: normalizedItems,
      };
    } else {
      projectInflowsSummary = {
        available: false,
        ...(input.projectInflows?.currency ? { currency: input.projectInflows.currency } : {}),
        total30: '0',
        total60: '0',
        total90: '0',
        byConfidence: { high: '0', medium: '0', projected: '0' },
        itemCount: 0,
        excludedAlreadyInvoicedCount: 0,
        otherCurrenciesCount: 0,
        orgScopedNote: true,
        truncated: false,
        items: [],
      };
    }
  }

  if (includeRecurringAr && input.recurringAr) {
    if (input.recurringAr.truncated) truncated = true;
    for (const recAr of input.recurringAr.items) {
      const amount = new Decimal(recAr.amount);
      if (amount.lessThanOrEqualTo(0)) continue;
      const at = indexOf(today, recAr.dueDate);
      if (at < 0 || at > CASH_FORECAST_DAYS) continue;
      items.push({ kind: 'recurring_ar', date: recAr.dueDate, amount: canonical(amount), estimated: true });
    }
  }

  if (includeScheduledDisbursements && input.scheduledDisbursements) {
    if (input.scheduledDisbursements.truncated) truncated = true;
    for (const disb of input.scheduledDisbursements.items) {
      const amount = new Decimal(disb.amount);
      if (amount.lessThanOrEqualTo(0)) continue;
      const at = indexOf(today, disb.scheduledDate);
      if (at < 0 || at > CASH_FORECAST_DAYS) continue;
      items.push({ kind: 'scheduled_disbursement', date: disb.scheduledDate, amount: canonical(amount), estimated: false });
    }
  }

  const opening = new Decimal(input.openingCash);
  const inOf: DecimalValue[] = Array.from({ length: CASH_FORECAST_DAYS + 1 }, () => ZERO);
  const outOf: DecimalValue[] = Array.from({ length: CASH_FORECAST_DAYS + 1 }, () => ZERO);
  for (const item of items) {
    const at = indexOf(today, item.date);
    if (item.kind === 'receipt' || item.kind === 'entered_in' || item.kind === 'project_inflow' || item.kind === 'recurring_ar') {
      inOf[at] = (inOf[at] ?? ZERO).plus(item.amount);
    } else {
      outOf[at] = (outOf[at] ?? ZERO).plus(item.amount);
    }
  }
  const series: { date: string; balance: string }[] = [];
  const balances: DecimalValue[] = [];
  let running = opening;
  let low = 0;
  for (let day = 0; day <= CASH_FORECAST_DAYS; day++) {
    running = running.plus(inOf[day] ?? ZERO).minus(outOf[day] ?? ZERO);
    balances.push(running);
    series.push({ date: addDays(today, day), balance: canonical(running) });
    if (running.lessThan(balances[low] ?? running)) low = day;
  }
  const checkpoints: CashForecastCheckpoint[] = CASH_FORECAST_CHECKPOINTS.map((days) => ({
    days,
    date: addDays(today, days),
    balance: canonical(balances[days] ?? opening),
    receipts: canonical(sumOf(inOf.slice(0, days + 1))),
    payments: canonical(sumOf(outOf.slice(0, days + 1))),
  }));
  const topItems = items
    .filter((item) => indexOf(today, item.date) <= low)
    .sort((a, b) => new Decimal(b.amount).comparedTo(a.amount) || a.date.localeCompare(b.date) || a.kind.localeCompare(b.kind))
    .slice(0, CASH_FORECAST_TOP_ITEMS);
  const unlinkedReceivables = includeOpenArAp ? Decimal.max(new Decimal(input.unlinkedReceivables), 0) : ZERO;
  const cashDipAlert = detectCashDipAlert({
    today,
    balances,
    items,
    entered: includeManualItems ? input.entered : [],
    recurringExpenses,
    overdueReceipts,
  });
  const troughWarning = computeTroughWarning({
    today,
    openingCash: canonical(opening),
    series,
    items,
  });
  const notIncluded = notIncludedAfter(includeManualItems ? input.entered : [], {
    recurringCategories: recurringExpenses.map((r) => r.category),
    hasPayroll: payrollEstimate.occurrences.some((o) => new Decimal(o.netPayAmount).greaterThan(0)),
    hasInsurance: payrollEstimate.occurrences.some((o) => new Decimal(o.statutoryInsuranceAmount).greaterThan(0)),
  });
  return {
    legalEntityId: input.legalEntityId,
    asOf: today,
    openingCash: canonical(opening),
    empty: input.empty,
    series,
    checkpoints,
    low: series[low] ?? { date: today, balance: canonical(opening) },
    topItems,
    overdueReceiptsNotCounted: canonical(overdueReceipts),
    unlinkedReceivablesNotCounted: canonical(unlinkedReceivables),
    payableTermsDays: PAYABLE_TERMS_DAYS,
    estimatedPayables,
    notIncluded,
    taxMarkers: [...input.taxMarkers].sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.obligation.localeCompare(b.obligation)),
    taxEstimates,
    includeTaxEstimates,
    recurringExpenses,
    payrollEstimate,
    cashDipAlert,
    ...(includeProjectInflows ? { includeProjectInflows: true, projectInflows: projectInflowsSummary } : {}),
    ...(input.recurringAr !== undefined ? { recurringAr: input.recurringAr } : {}),
    ...(input.scheduledDisbursements !== undefined ? { scheduledDisbursements: input.scheduledDisbursements } : {}),
    troughWarning,
    sourceToggles: {
      openArAp: includeOpenArAp,
      recurringAr: includeRecurringAr,
      scheduledDisbursements: includeScheduledDisbursements,
      manual: includeManualItems,
    },
    truncated,
  };
}
