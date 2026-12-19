// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain engine for the Unified Tax Compliance Calendar & Filing Readiness Hub (Wave 5A-1, #9886; Refs #9885).
// Zero DB or network dependencies; all money arithmetic uses decimal.js via @ludy/l10n-vn.
import {
  TAX_CALENDAR_OBLIGATIONS,
  addCalendarDays,
  onOrAfterWorkingDay,
  taxDues,
  type CashForecastTaxEstimate,
  type CashForecastTaxMarker,
  type FctCadence,
  type FctEventDateSource,
  type PitFilingPeriod,
  type TaxCalendarHorizon,
  type TaxCalendarHubItem,
  type TaxCalendarHubOut,
  type TaxCalendarHubSummary,
  type TaxCalendarObligation,
  type TaxCalendarReadiness,
  type TaxCalendarReceiptRef,
  type TaxCalendarReturnKind,
  type TaxProfileSettings,
  type VatFilingPeriod,
} from '@ludy/kernel-contract';
import { Decimal, type DecimalValue } from '@ludy/l10n-vn';
import { canonical } from './money.ts';
import { daysBetween } from './payment-reminder.ts';

export const FCT_CIRCULAR_103_LEGAL_BASIS =
  'Thông tư 103/2014/TT-BTC; Nghị định 126/2020/NĐ-CP Điều 8 khoản 4 điểm k; Nghị định 252/2026/NĐ-CP Điều 10';

export const TAX_CALENDAR_OVERDUE_LOOKBACK_DAYS = 365;
export const TAX_CALENDAR_HORIZON_90D = 90;
export const CASH_FORECAST_FCT_ESTIMATES_MAX = 4;

export interface FctAssessmentCalendarInput {
  id: string;
  period: string;
  status: 'draft' | 'posted' | 'voided';
  contractMode?: 'gross' | 'net' | undefined;
  citAmountVnd: string;
  vatAmountVnd: string;
  supplierPaymentDate: string | null;
  journalEntryDate: string | null;
  invoiceDate: string | null;
  createdAtVnDate: string;
}

export interface TaxCalendarReadinessSupplement {
  estimatedAmountVnd?: string | null | undefined;
  blockerCount?: number | undefined;
  attentionCount?: number | undefined;
  readinessNotes?: readonly string[] | undefined;
}

export interface TaxCalendarRiskPeriodCounts {
  hardBlockers: number;
  nonHardFindings: number;
}

export interface BuildTaxCalendarHubInput {
  legalEntityId: string;
  entityKind: string;
  entityIsDefault?: boolean | undefined;
  entityCreatedVnDate?: string | null | undefined;
  today: string;
  horizon: TaxCalendarHorizon;
  year?: number | undefined;
  fctCadence: FctCadence;
  profile: TaxProfileSettings & { since: string | null };
  doneKeys: ReadonlySet<string>;
  receiptsByKey: ReadonlyMap<string, TaxCalendarReceiptRef>;
  canMarkObligation: (obligation: TaxCalendarObligation) => boolean;
  fctAssessments: readonly FctAssessmentCalendarInput[];
  supplements?: ReadonlyMap<string, TaxCalendarReadinessSupplement> | undefined;
  riskByPeriod?: ReadonlyMap<string, TaxCalendarRiskPeriodCounts> | undefined;
  truncated?: boolean | undefined;
}

export interface TaxCalendarBriefUrgentFact {
  obligation: TaxCalendarObligation;
  period: string;
  daysLeft: number;
  overdue: boolean;
  readiness: TaxCalendarReadiness;
  blockerCount: number;
  attentionCount: number;
}

export interface TaxCalendarBriefFactsData {
  language: 'vi' | 'en';
  horizon: TaxCalendarHorizon;
  counts: {
    totalItems: number;
    overdueCount: number;
    dueSoon7dCount: number;
    dueSoon30dCount: number;
    blockedCount: number;
    attentionCount: number;
    fctOpenCount: number;
  };
  urgentItems: TaxCalendarBriefUrgentFact[];
}

const ZERO = new Decimal(0);

const pad2 = (n: number): string => String(n).padStart(2, '0');

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function monthBounds(ym: string): { start: string; end: string } {
  const year = Number(ym.slice(0, 4));
  const month = Number(ym.slice(5, 7));
  return {
    start: `${year}-${pad2(month)}-01`,
    end: `${year}-${pad2(month)}-${pad2(lastDayOfMonth(year, month))}`,
  };
}

/**
 * Resolves the FCT taxable event anchor date per Circular 103/2014/TT-BTC priority:
 * supplier_payment VN date -> journal_entry.entry_date -> purchase_document.invoice_date -> fct_assessment.created_at VN date.
 */
export function resolveFctEventDate(input: {
  supplierPaymentDate: string | null;
  journalEntryDate: string | null;
  invoiceDate: string | null;
  createdAtVnDate: string;
}): { eventDate: string; source: FctEventDateSource } {
  if (input.supplierPaymentDate) {
    return { eventDate: input.supplierPaymentDate, source: 'supplier_payment' };
  }
  if (input.journalEntryDate) {
    return { eventDate: input.journalEntryDate, source: 'journal_entry' };
  }
  if (input.invoiceDate) {
    return { eventDate: input.invoiceDate, source: 'purchase_document' };
  }
  return { eventDate: input.createdAtVnDate, source: 'created_at' };
}

/**
 * Computes the FCT filing/payment due date from the event date:
 * - per_occurrence: 10th calendar day after eventDate, shifted to next Vietnam working day.
 * - monthly: 20th day of the next calendar month, shifted to next Vietnam working day.
 */
export function fctDueDate(eventDate: string, cadence: FctCadence): string {
  if (cadence === 'per_occurrence') {
    return onOrAfterWorkingDay(addCalendarDays(eventDate, 10));
  }
  const year = Number(eventDate.slice(0, 4));
  const month = Number(eventDate.slice(5, 7));
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  return onOrAfterWorkingDay(`${nextYear}-${pad2(nextMonth)}-20`);
}

export function returnKindForObligation(
  obligation: TaxCalendarObligation,
  entityKind: string,
): TaxCalendarReturnKind | null {
  switch (obligation) {
    case 'vat_return':
      return entityKind === 'household' ? 'vat_01_cnkd' : 'vat_01_gtgt';
    case 'pit_withholding':
      return 'pit_05_kk';
    case 'pit_finalization':
      return 'pit_05_qtt';
    case 'cit_finalization':
      return 'cit_03_tndn';
    case 'financial_statements':
      return 'fs_annual';
    case 'fct_withholding':
      return 'fct_01_ntnn';
    case 'cit_provisional':
    case 'license_fee':
      return null;
  }
}

export function receiptKey(returnKind: TaxCalendarReturnKind, period: string): string {
  return `${returnKind}:${period}`;
}

export function obligationKey(obligation: TaxCalendarObligation, period: string): string {
  return `${obligation}:${period}`;
}

export function taxCalendarBounds(
  today: string,
  horizon: TaxCalendarHorizon,
  year?: number,
  profileSince?: string | null,
): { year: number; from: string; to: string; recurringFrom: string } {
  const todayYear = Number(today.slice(0, 4));
  if (horizon === 'year') {
    const resolvedYear = year ?? todayYear;
    const from = `${resolvedYear}-01-01`;
    const to = `${resolvedYear}-12-31`;
    // Apply the same profileSince / today floor as the 90d view so orgs with a mid-year profile
    // or no saved profile do not get false overdue filings for earlier months of the year.
    const floor = profileSince ?? today;
    const recurringFrom = floor > from ? floor : from;
    return { year: resolvedYear, from, to, recurringFrom };
  }
  const overdueFloor = addCalendarDays(today, -TAX_CALENDAR_OVERDUE_LOOKBACK_DAYS);
  const to = addCalendarDays(today, TAX_CALENDAR_HORIZON_90D);
  // Mirror taxDuesOf (packages/kernel/src/tax-calendar.ts): without a saved tax_profile, start at today
  // so an org with only vat_filing_period set is not shown a year of false overdue VAT returns.
  let recurringFrom = today;
  if (profileSince) {
    const clamped = profileSince > overdueFloor ? profileSince : overdueFloor;
    recurringFrom = clamped < today ? clamped : today;
  }
  return { year: year ?? todayYear, from: overdueFloor, to, recurringFrom };
}

export function resolveTaxCalendarReadiness(input: {
  hasReceipt: boolean;
  doneMarked: boolean;
  blockerCount: number;
  attentionCount: number;
  overdue: boolean;
  daysLeft: number;
}): { readiness: TaxCalendarReadiness; filingStatus: 'not_filed' | 'filed' | 'receipt_stored' } {
  if (input.hasReceipt) {
    return { readiness: 'receipt_stored', filingStatus: 'receipt_stored' };
  }
  if (input.doneMarked) {
    return { readiness: 'filed', filingStatus: 'filed' };
  }
  if (input.blockerCount > 0) {
    return { readiness: 'blocked', filingStatus: 'not_filed' };
  }
  if (input.attentionCount > 0 || input.overdue || input.daysLeft <= 7) {
    return { readiness: 'attention', filingStatus: 'not_filed' };
  }
  return { readiness: 'ready', filingStatus: 'not_filed' };
}

function summarizeItems(items: readonly TaxCalendarHubItem[]): TaxCalendarHubSummary {
  let overdueCount = 0;
  let dueSoon7dCount = 0;
  let dueSoon30dCount = 0;
  let blockedCount = 0;
  let attentionCount = 0;
  let readyCount = 0;
  let filedCount = 0;
  let receiptStoredCount = 0;
  let fctOpenCount = 0;
  let estimatedOpenOutflow = ZERO;
  let estimatedFctOutflow = ZERO;

  for (const item of items) {
    if (item.overdue) overdueCount += 1;
    const isOpen = item.filingStatus === 'not_filed';
    if (isOpen && item.daysLeft >= 0 && item.daysLeft <= 7) dueSoon7dCount += 1;
    if (isOpen && item.daysLeft >= 0 && item.daysLeft <= 30) dueSoon30dCount += 1;
    if (item.readiness === 'blocked') blockedCount += 1;
    else if (item.readiness === 'attention') attentionCount += 1;
    else if (item.readiness === 'ready') readyCount += 1;
    else if (item.readiness === 'filed') filedCount += 1;
    else if (item.readiness === 'receipt_stored') receiptStoredCount += 1;

    if (isOpen && item.obligation === 'fct_withholding') fctOpenCount += 1;
    if (isOpen && item.estimatedAmountVnd !== null) {
      const amount = new Decimal(item.estimatedAmountVnd);
      if (amount.greaterThan(0)) {
        estimatedOpenOutflow = estimatedOpenOutflow.plus(amount);
        if (item.obligation === 'fct_withholding') {
          estimatedFctOutflow = estimatedFctOutflow.plus(amount);
        }
      }
    }
  }

  return {
    totalItems: items.length,
    overdueCount,
    dueSoon7dCount,
    dueSoon30dCount,
    blockedCount,
    attentionCount,
    readyCount,
    filedCount,
    receiptStoredCount,
    fctOpenCount,
    estimatedOpenOutflowVnd: canonical(estimatedOpenOutflow),
    estimatedFctOutflowVnd: canonical(estimatedFctOutflow),
  };
}

function sortItems(items: TaxCalendarHubItem[]): TaxCalendarHubItem[] {
  const order = (o: TaxCalendarObligation): number => TAX_CALENDAR_OBLIGATIONS.indexOf(o);
  return items.sort(
    (a, b) =>
      a.dueDate.localeCompare(b.dueDate) ||
      order(a.obligation) - order(b.obligation) ||
      a.period.localeCompare(b.period) ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Builds the unified 90-day or annual Tax Calendar Hub timeline by merging recurring statutory dues
 * from taxDues(settings, from, to) with FCT Circular 103 assessments.
 */
export function buildTaxCalendarHub(input: BuildTaxCalendarHubInput): TaxCalendarHubOut {
  const bounds = taxCalendarBounds(input.today, input.horizon, input.year, input.profile.since);
  const items: TaxCalendarHubItem[] = [];

  // 1. Recurring statutory obligations from taxDues(settings, from, to)
  const entityIsDefault = input.entityIsDefault ?? true;
  const entityCreatedVnDate = input.entityCreatedVnDate ?? null;
  const dues = bounds.recurringFrom <= bounds.to ? taxDues(input.profile, bounds.recurringFrom, bounds.to) : [];
  for (const d of dues) {
    // Non-default entities only owe periods ending on or after the day the entity was created (mirroring taxDuesOf).
    if (!entityIsDefault && entityCreatedVnDate !== null && d.periodEnd < entityCreatedVnDate) {
      continue;
    }
    const returnKind = returnKindForObligation(d.obligation, input.entityKind);
    const receipt = returnKind ? (input.receiptsByKey.get(receiptKey(returnKind, d.period)) ?? null) : null;
    const doneMarked = input.doneKeys.has(obligationKey(d.obligation, d.period));
    const supplement = input.supplements?.get(obligationKey(d.obligation, d.period));
    const risk = input.riskByPeriod?.get(d.period);
    const blockerCount = (supplement?.blockerCount ?? 0) + (risk?.hardBlockers ?? 0);
    const attentionCount = (supplement?.attentionCount ?? 0) + (risk?.nonHardFindings ?? 0);
    const daysLeft = daysBetween(input.today, d.dueDate);
    const { readiness, filingStatus } = resolveTaxCalendarReadiness({
      hasReceipt: receipt !== null,
      doneMarked,
      blockerCount,
      attentionCount,
      overdue: filingStatusPreview(receipt !== null, doneMarked) === 'not_filed' && daysLeft < 0,
      daysLeft,
    });
    const overdue = filingStatus === 'not_filed' && daysLeft < 0;

    // In 90d horizon, past items are shown only when still open (overdue).
    if (input.horizon === '90d' && d.dueDate < input.today && !overdue) {
      continue;
    }

    const notes = [...(supplement?.readinessNotes ?? [])];
    if (risk && risk.hardBlockers > 0 && notes.length < 5) {
      notes.push(`risk_hard_blockers:${risk.hardBlockers}`);
    }
    if (risk && risk.nonHardFindings > 0 && notes.length < 5) {
      notes.push(`risk_findings:${risk.nonHardFindings}`);
    }

    items.push({
      id: `${d.obligation}:${d.period}`,
      obligation: d.obligation,
      period: d.period,
      periodStart: d.periodStart,
      periodEnd: d.periodEnd,
      dueDate: d.dueDate,
      daysLeft,
      overdue,
      legalBasis: d.legalBasis,
      confirmed: d.confirmed,
      readiness,
      filingStatus,
      returnKind,
      doneMarked,
      canMark: input.canMarkObligation(d.obligation),
      receipt,
      estimatedAmountVnd: supplement?.estimatedAmountVnd ?? null,
      blockerCount,
      attentionCount,
      readinessNotes: notes.slice(0, 5),
    });
  }

  // 2. Foreign Contractor Tax (FCT) obligations per Circular 103/2014/TT-BTC
  interface FctGroup {
    period: string;
    dueDate: string;
    earliestEventDate: string;
    eventDateSource: FctEventDateSource;
    assessmentIds: string[];
    draftCount: number;
    postedCount: number;
    totalTax: DecimalValue;
    receipt: TaxCalendarReceiptRef | null;
  }
  const fctGroups = new Map<string, FctGroup>();
  const sourcePriority: readonly FctEventDateSource[] = [
    'supplier_payment',
    'journal_entry',
    'purchase_document',
    'created_at',
  ];

  for (const a of input.fctAssessments) {
    if (a.status === 'voided') continue;
    const anchor = resolveFctEventDate(a);
    const dueDate = fctDueDate(anchor.eventDate, input.fctCadence);
    if (dueDate < bounds.from || dueDate > bounds.to) continue;

    const groupPeriod = input.fctCadence === 'monthly' ? anchor.eventDate.slice(0, 7) : a.period;
    const receipt = coveringFctReceipt(input.receiptsByKey, a.period, anchor.eventDate);
    const receiptTag = receipt ? `rcpt:${receipt.id}` : 'open';
    const groupKey = `${groupPeriod}:${dueDate}:${receiptTag}`;
    const taxVnd = new Decimal(a.citAmountVnd).plus(new Decimal(a.vatAmountVnd));

    const existing = fctGroups.get(groupKey);
    if (!existing) {
      fctGroups.set(groupKey, {
        period: groupPeriod,
        dueDate,
        earliestEventDate: anchor.eventDate,
        eventDateSource: anchor.source,
        assessmentIds: [a.id],
        draftCount: a.status === 'draft' ? 1 : 0,
        postedCount: a.status === 'posted' ? 1 : 0,
        totalTax: taxVnd,
        receipt,
      });
    } else {
      if (
        anchor.eventDate < existing.earliestEventDate ||
        (anchor.eventDate === existing.earliestEventDate &&
          sourcePriority.indexOf(anchor.source) < sourcePriority.indexOf(existing.eventDateSource))
      ) {
        existing.earliestEventDate = anchor.eventDate;
        existing.eventDateSource = anchor.source;
      }
      if (existing.assessmentIds.length < 200) {
        existing.assessmentIds.push(a.id);
      }
      if (a.status === 'draft') existing.draftCount += 1;
      if (a.status === 'posted') existing.postedCount += 1;
      existing.totalTax = existing.totalTax.plus(taxVnd);
    }
  }

  for (const g of fctGroups.values()) {
    const receipt = g.receipt;
    const daysLeft = daysBetween(input.today, g.dueDate);
    const isOpen = receipt === null;
    const overdue = isOpen && daysLeft < 0;
    if (input.horizon === '90d' && g.dueDate < input.today && !overdue) {
      continue;
    }

    const blockerCount = isOpen && overdue && g.draftCount > 0 ? g.draftCount : 0;
    const attentionCount = isOpen && !overdue && g.draftCount > 0 ? g.draftCount : 0;
    const { readiness, filingStatus } = resolveTaxCalendarReadiness({
      hasReceipt: receipt !== null,
      doneMarked: false,
      blockerCount,
      attentionCount,
      overdue,
      daysLeft,
    });

    const notes: string[] = [];
    if (g.draftCount > 0 && isOpen) {
      notes.push(`fct_draft_assessments:${g.draftCount}`);
    }
    const mb = monthBounds(g.earliestEventDate.slice(0, 7));

    items.push({
      id: receipt
        ? `fct_withholding:${g.period}:${g.dueDate}:filed:${receipt.id}`
        : `fct_withholding:${g.period}:${g.dueDate}`,
      obligation: 'fct_withholding',
      period: g.period,
      periodStart: input.fctCadence === 'monthly' ? mb.start : g.earliestEventDate,
      periodEnd: input.fctCadence === 'monthly' ? mb.end : g.earliestEventDate,
      dueDate: g.dueDate,
      daysLeft,
      overdue,
      legalBasis: FCT_CIRCULAR_103_LEGAL_BASIS,
      confirmed: false,
      readiness,
      filingStatus,
      returnKind: 'fct_01_ntnn',
      doneMarked: false,
      canMark: false,
      receipt,
      estimatedAmountVnd: g.totalTax.greaterThan(0) ? canonical(g.totalTax) : null,
      blockerCount,
      attentionCount,
      readinessNotes: notes,
      fctMeta: {
        cadence: input.fctCadence,
        eventDate: g.earliestEventDate,
        eventDateSource: g.eventDateSource,
        assessmentIds: g.assessmentIds,
        assessmentCount: g.draftCount + g.postedCount,
        draftCount: g.draftCount,
        postedCount: g.postedCount,
      },
    });
  }

  sortItems(items);

  return {
    legalEntityId: input.legalEntityId,
    entityKind: input.entityKind,
    today: input.today,
    horizon: input.horizon,
    year: bounds.year,
    from: bounds.from,
    to: bounds.to,
    fctCadence: input.fctCadence,
    vatFilingPeriod: input.profile.vatFilingPeriod as VatFilingPeriod | null,
    pitFilingPeriod: input.profile.pitFilingPeriod as PitFilingPeriod | null,
    fiscalYearEndMonth: input.profile.fiscalYearEndMonth,
    summary: summarizeItems(items),
    items,
    truncated: input.truncated ?? false,
  };
}

// A receipt covers an FCT assessment only when submitted on or after its taxable event date,
// so an earlier receipt in the same month never hides a later taxable event's 10-day deadline.
// Checks both the assessment period and the payment/event month (YYYY-MM), picking the latest
// covering receipt by submittedOn so an assessment created in month M and paid/filed in month M+1 is covered.
function coveringFctReceipt(
  receiptsByKey: ReadonlyMap<string, TaxCalendarReceiptRef>,
  assessmentPeriod: string,
  eventDate: string,
): TaxCalendarReceiptRef | null {
  const direct = receiptsByKey.get(receiptKey('fct_01_ntnn', assessmentPeriod));
  const validDirect = direct && direct.submittedOn >= eventDate ? direct : null;
  const eventMonth = eventDate.slice(0, 7);
  if (eventMonth === assessmentPeriod) return validDirect;
  const byEventMonth = receiptsByKey.get(receiptKey('fct_01_ntnn', eventMonth));
  const validByEventMonth = byEventMonth && byEventMonth.submittedOn >= eventDate ? byEventMonth : null;
  if (!validDirect) return validByEventMonth;
  if (!validByEventMonth) return validDirect;
  return validByEventMonth.submittedOn > validDirect.submittedOn ? validByEventMonth : validDirect;
}

function filingStatusPreview(hasReceipt: boolean, doneMarked: boolean): 'not_filed' | 'filed' | 'receipt_stored' {
  if (hasReceipt) return 'receipt_stored';
  if (doneMarked) return 'filed';
  return 'not_filed';
}

/**
 * Overlays month-end tax risk audit blocker counts (from monthEndReportCache) onto open items
 * matching those periods and recomputes readiness and summary deterministically.
 */
export function applyRiskBlockersToHub(
  hub: TaxCalendarHubOut,
  riskByPeriod: ReadonlyMap<string, TaxCalendarRiskPeriodCounts>,
): TaxCalendarHubOut {
  if (riskByPeriod.size === 0) return hub;
  let changed = false;
  const items = hub.items.map((item) => {
    if (item.filingStatus !== 'not_filed') return item;
    if (item.obligation !== 'vat_return' && item.obligation !== 'pit_withholding' && item.obligation !== 'fct_withholding') {
      return item;
    }
    const risk = riskByPeriod.get(item.period);
    if (!risk || (risk.hardBlockers === 0 && risk.nonHardFindings === 0)) return item;

    changed = true;
    const blockerCount = item.blockerCount + risk.hardBlockers;
    const attentionCount = item.attentionCount + risk.nonHardFindings;
    const { readiness } = resolveTaxCalendarReadiness({
      hasReceipt: item.receipt !== null,
      doneMarked: item.doneMarked,
      blockerCount,
      attentionCount,
      overdue: item.overdue,
      daysLeft: item.daysLeft,
    });
    const notes = [...item.readinessNotes];
    if (risk.hardBlockers > 0 && notes.length < 5) {
      notes.push(`risk_hard_blockers:${risk.hardBlockers}`);
    }
    if (risk.nonHardFindings > 0 && notes.length < 5) {
      notes.push(`risk_findings:${risk.nonHardFindings}`);
    }
    return {
      ...item,
      blockerCount,
      attentionCount,
      readiness,
      readinessNotes: notes.slice(0, 5),
    };
  });

  if (!changed) return hub;
  return {
    ...hub,
    items,
    summary: summarizeItems(items),
  };
}

/**
 * Derives conservative 10-day FCT cash-forecast estimates and markers for unpaid/unfiled active
 * fct_assessment rows (no covering fct_01_ntnn receipt submitted on/after eventDate) with due dates within [today, today + horizonDays].
 */
export function deriveFctCashForecastEstimates(
  assessments: readonly FctAssessmentCalendarInput[],
  fctReceiptsByKey: ReadonlyMap<string, TaxCalendarReceiptRef>,
  today: string,
  horizonDays: number = TAX_CALENDAR_HORIZON_90D,
): { estimates: CashForecastTaxEstimate[]; markers: CashForecastTaxMarker[]; truncated: boolean } {
  const last = addCalendarDays(today, horizonDays);
  const grouped = new Map<string, { period: string; dueDate: string; amount: DecimalValue }>();

  for (const a of assessments) {
    if (a.status === 'voided') continue;
    // A draft GROSS FCT is still inside TK 331 until posted (Dr 331 / Cr 33382), so skip it to avoid double-counting.
    if (a.status === 'draft' && a.contractMode === 'gross') continue;
    const { eventDate } = resolveFctEventDate(a);
    if (coveringFctReceipt(fctReceiptsByKey, a.period, eventDate) !== null) continue;
    const dueDate = fctDueDate(eventDate, 'per_occurrence');
    if (dueDate < today || dueDate > last) continue;

    const tax = new Decimal(a.citAmountVnd).plus(new Decimal(a.vatAmountVnd));
    if (tax.lessThanOrEqualTo(0)) continue;

    const key = `${a.period}:${dueDate}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.amount = existing.amount.plus(tax);
    } else {
      grouped.set(key, { period: a.period, dueDate, amount: tax });
    }
  }

  const ordered = [...grouped.values()].sort(
    (a, b) => a.dueDate.localeCompare(b.dueDate) || a.period.localeCompare(b.period),
  );

  const estimates: CashForecastTaxEstimate[] = ordered
    .slice(0, CASH_FORECAST_FCT_ESTIMATES_MAX)
    .map((g) => ({
      kind: 'fct_payable',
      obligation: 'fct_withholding',
      period: g.period,
      dueDate: g.dueDate,
      amount: canonical(g.amount),
      source: 'derived_tax',
    }));

  const markers: CashForecastTaxMarker[] = ordered.map((g) => ({
    obligation: 'fct_withholding',
    period: g.period,
    dueDate: g.dueDate,
  }));

  return { estimates, markers, truncated: ordered.length > CASH_FORECAST_FCT_ESTIMATES_MAX };
}

/**
 * Extracts strictly PII-free facts from TaxCalendarHubOut for Ly's autonomous priority brief:
 * counts, obligation codes, periods, daysLeft, readiness states, and blocker/attention counts only.
 * Zero amounts, zero party names, zero tax codes, zero receipt numbers, zero file names.
 */
export function buildTaxCalendarBriefFacts(
  hub: TaxCalendarHubOut,
  language: 'vi' | 'en',
): TaxCalendarBriefFactsData {
  const openItems = hub.items.filter((item) => item.filingStatus === 'not_filed');
  const order = (o: TaxCalendarObligation): number => TAX_CALENDAR_OBLIGATIONS.indexOf(o);
  const ranked = [...openItems].sort((a, b) => {
    if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
    const aBlocked = a.readiness === 'blocked';
    const bBlocked = b.readiness === 'blocked';
    if (aBlocked !== bBlocked) return aBlocked ? -1 : 1;
    if (a.daysLeft !== b.daysLeft) return a.daysLeft - b.daysLeft;
    return order(a.obligation) - order(b.obligation) || a.period.localeCompare(b.period);
  });

  const urgentItems: TaxCalendarBriefUrgentFact[] = ranked.slice(0, 5).map((item) => ({
    obligation: item.obligation,
    period: item.period,
    daysLeft: item.daysLeft,
    overdue: item.overdue,
    readiness: item.readiness,
    blockerCount: item.blockerCount,
    attentionCount: item.attentionCount,
  }));

  return {
    language,
    horizon: hub.horizon,
    counts: {
      totalItems: hub.summary.totalItems,
      overdueCount: hub.summary.overdueCount,
      dueSoon7dCount: hub.summary.dueSoon7dCount,
      dueSoon30dCount: hub.summary.dueSoon30dCount,
      blockedCount: hub.summary.blockedCount,
      attentionCount: hub.summary.attentionCount,
      fctOpenCount: hub.summary.fctOpenCount,
    },
    urgentItems,
  };
}
