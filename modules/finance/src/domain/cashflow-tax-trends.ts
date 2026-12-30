// SPDX-License-Identifier: AGPL-3.0-only
// Multi-period (3-6 month) cashflow and tax trend alert engine (Wave 39-3, Refs #13831).
// Adapted from An Nhan's cashflow-tax-trends engine (1cd9842c + 660d3840) to Ludy's decimal.js conventions:
// - Zero JS floating-point arithmetic for monetary amounts or percentages (Decimal precision 36).
// - Respects #13707 empty-org `no_data` semantics (returns zero false-positive streak/spike alerts).
// - Advisory only: never posts entries or mutates state.
import { Decimal, money, type DecimalValue } from '@ludy/l10n-vn';
import { canonical } from './money.ts';

const TrendDecimal = Decimal.clone({ precision: 36, rounding: Decimal.ROUND_HALF_UP });

export const CASHFLOW_TAX_LOOKBACK_OPTIONS = [3, 4, 5, 6] as const;
export type CashflowTaxLookbackMonths = (typeof CASHFLOW_TAX_LOOKBACK_OPTIONS)[number];

export const CASHFLOW_TAX_ALERT_CODES = [
  'NEGATIVE_CASHFLOW_STREAK',
  'NEGATIVE_ENDING_CASH',
  'VAT_PAYABLE_SPIKE',
  'INVOICE_VAT_DIFF_SPIKE',
  'INPUT_TO_OUTPUT_VAT_HIGH',
  'INPUT_TO_OUTPUT_VAT_LOW',
  'EFFECTIVE_VAT_RATE_SHIFT',
  'DSO_SPIKE',
  'DPO_SPIKE',
  'MISSING_PERIOD_DATA',
] as const;
export type CashflowTaxAlertCode = (typeof CASHFLOW_TAX_ALERT_CODES)[number];

export const CASHFLOW_TAX_ALERT_SEVERITIES = ['high', 'medium', 'low'] as const;
export type CashflowTaxAlertSeverity = (typeof CASHFLOW_TAX_ALERT_SEVERITIES)[number];

export const CASHFLOW_TAX_ALERT_CATEGORIES = [
  'cashflow',
  'vat',
  'working_capital',
  'data_completeness',
] as const;
export type CashflowTaxAlertCategory = (typeof CASHFLOW_TAX_ALERT_CATEGORIES)[number];

export interface CashflowTaxPeriodPointInput {
  readonly period: string;
  readonly hasJournalEntries: boolean;
  readonly hasBankFlows: boolean;
  readonly hasVatActivity: boolean;
  readonly bankInflow: string | null;
  readonly bankOutflow: string | null;
  readonly endingCash: string | null;
  readonly revenue: string | null;
  readonly cogsOrExpense: string | null;
  readonly outputVat: string | null;
  readonly inputVat: string | null;
  readonly vatPayable: string | null;
  readonly receivablesClosing: string | null;
  readonly payablesClosing: string | null;
}

export interface CashflowTaxTrendOptions {
  readonly negativeStreakMediumMonths?: number;
  readonly negativeStreakHighMonths?: number;
  readonly vatSpikePct?: string;
  readonly vatSpikeMinAmount?: string;
  readonly vatHighSpikePct?: string;
  readonly vatHighSpikeMinAmount?: string;
  readonly inputToOutputHighPct?: string;
  readonly inputToOutputLowPct?: string;
  readonly effectiveVatRateShiftPts?: string;
  readonly dsoAlertDays?: string;
  readonly dsoSpikeDays?: string;
  readonly dpoAlertDays?: string;
  readonly dpoSpikeDays?: string;
}

export interface CashflowTaxPeriodPoint {
  readonly period: string;
  readonly hasData: boolean;
  readonly bankInflow: string | null;
  readonly bankOutflow: string | null;
  readonly netCashflow: string | null;
  readonly endingCash: string | null;
  readonly revenue: string | null;
  readonly outputVat: string | null;
  readonly inputVat: string | null;
  readonly invoiceVatDiff: string | null;
  readonly vatPayable: string | null;
  readonly inputToOutputVatPct: string | null;
  readonly effectiveVatRatePct: string | null;
  readonly dsoDays: string | null;
  readonly dpoDays: string | null;
}

export interface CashflowTaxTrendAlert {
  readonly id: string;
  readonly code: CashflowTaxAlertCode;
  readonly category: CashflowTaxAlertCategory;
  readonly severity: CashflowTaxAlertSeverity;
  readonly period: string;
  readonly titleVi: string;
  readonly titleEn: string;
  readonly detailVi: string;
  readonly detailEn: string;
  readonly metricValue: string | null;
  readonly baselineValue: string | null;
}

export interface CashflowTaxTrendSummary {
  readonly periodsInWindow: number;
  readonly periodsWithData: number;
  readonly periodsWithBank: number;
  readonly periodsWithVat: number;
  readonly totalBankInflow: string | null;
  readonly totalBankOutflow: string | null;
  readonly totalNetCashflow: string | null;
  readonly maxNegativeNetStreak: number;
  readonly currentNegativeNetStreak: number;
  readonly latestEndingCash: string | null;
  readonly totalOutputVat: string | null;
  readonly totalInputVat: string | null;
  readonly totalInvoiceVatDiff: string | null;
  readonly totalVatPayable: string | null;
  readonly latestEffectiveVatRatePct: string | null;
  readonly latestInputToOutputVatPct: string | null;
  readonly latestDsoDays: string | null;
  readonly latestDpoDays: string | null;
}

export interface CashflowTaxTrendResult {
  readonly legalEntityId: string;
  readonly currency: string;
  readonly status: 'ok' | 'no_data';
  readonly hasData: boolean;
  readonly lookbackMonths: CashflowTaxLookbackMonths;
  readonly windowStartPeriod: string;
  readonly windowEndPeriod: string;
  readonly series: readonly CashflowTaxPeriodPoint[];
  readonly summary: CashflowTaxTrendSummary;
  readonly alerts: readonly CashflowTaxTrendAlert[];
  readonly counts: {
    readonly high: number;
    readonly medium: number;
    readonly low: number;
    readonly total: number;
  };
  readonly advisoryOnly: true;
  readonly autoPosted: false;
  readonly humanReviewRequired: true;
  readonly summaryVi: string;
  readonly summaryEn: string;
}

function toDec(raw: string): DecimalValue {
  return new TrendDecimal(money(raw.trim()).toFixed());
}

function normOrNull(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return canonical(toDec(trimmed));
}

function daysInCalendarMonth(period: string): number {
  const [yStr, mStr] = period.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) return 30;
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function shiftMonth(period: string, deltaMonths: number): string {
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  if (!match) throw new Error(`invalid period YYYY-MM: ${period}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new Error(`invalid period month: ${period}`);
  const total = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12 + 1;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

export interface MonthlyVatRollInput {
  readonly period: string;
  readonly inputVat: string;
  readonly outputVat: string;
  readonly notDeductibleVat?: string;
}

export interface MonthlyVatRollStep {
  readonly vatPayable: string;
  readonly closingCredit: string;
}

// Roll one month of VAT using the exact same credit-carryover rule for pre-window seeding
// and in-window points: non-deductible input VAT never reduces vatPayable or inflates credit.
export function rollVatMonth(
  openingCredit: string,
  inputVat: string,
  outputVat: string,
  notDeductibleVat = '0',
): MonthlyVatRollStep {
  const credit = money(openingCredit);
  const clampedCredit = credit.greaterThan(0) ? credit : money('0');
  const deductibleRaw = money(inputVat).minus(money(notDeductibleVat));
  const deductibleVatIn = deductibleRaw.greaterThan(0) ? deductibleRaw : money('0');
  const net = money(outputVat).minus(deductibleVatIn).minus(clampedCredit);
  if (net.greaterThan(0)) {
    return { vatPayable: canonical(net), closingCredit: '0' };
  }
  return { vatPayable: '0', closingCredit: canonical(net.abs()) };
}

// Fold pre-window monthly VAT rows chronologically so opening carryover matches a longer lookback.
export function rollOpeningVatCredit(
  rows: readonly MonthlyVatRollInput[],
  notDeductibleByPeriod: ReadonlyMap<string, string> = new Map(),
): string {
  const sorted = [...rows].sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0));
  let runningCredit = '0';
  for (const row of sorted) {
    if (money(row.inputVat).isZero() && money(row.outputVat).isZero()) continue;
    const notDeductible = row.notDeductibleVat ?? notDeductibleByPeriod.get(row.period) ?? '0';
    runningCredit = rollVatMonth(runningCredit, row.inputVat, row.outputVat, notDeductible).closingCredit;
  }
  return runningCredit;
}

export function buildPeriodWindow(endPeriod: string, lookbackMonths: CashflowTaxLookbackMonths): string[] {
  const out: string[] = [];
  for (let i = lookbackMonths - 1; i >= 0; i -= 1) {
    out.push(shiftMonth(endPeriod, -i));
  }
  return out;
}

function sumNullable(values: readonly (string | null)[]): string | null {
  let found = false;
  let total = new TrendDecimal(0);
  for (const v of values) {
    if (v === null) continue;
    found = true;
    total = total.plus(toDec(v));
  }
  return found ? canonical(total) : null;
}

function avgDec(values: readonly DecimalValue[]): DecimalValue | null {
  if (values.length === 0) return null;
  let sum = new TrendDecimal(0);
  for (const v of values) sum = sum.plus(v);
  return sum.div(values.length);
}

function severityOrder(s: CashflowTaxAlertSeverity): number {
  if (s === 'high') return 0;
  if (s === 'medium') return 1;
  return 2;
}

function pctString(numerator: DecimalValue, denominator: DecimalValue): string | null {
  if (denominator.lessThanOrEqualTo(0)) return null;
  return canonical(numerator.div(denominator).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
}

function computeTurnoverDays(
  balance: string | null,
  flow: string | null,
  period: string,
): string | null {
  if (balance === null || flow === null) return null;
  const balDec = toDec(balance);
  const flowDec = toDec(flow);
  if (flowDec.lessThanOrEqualTo(0) || balDec.isNegative()) return null;
  const days = new TrendDecimal(daysInCalendarMonth(period));
  return canonical(balDec.div(flowDec).times(days).toDecimalPlaces(1, Decimal.ROUND_HALF_UP));
}

export function analyzeCashflowTaxTrends(input: {
  readonly legalEntityId: string;
  readonly currency?: string;
  readonly endPeriod: string;
  readonly lookbackMonths: CashflowTaxLookbackMonths;
  readonly points: readonly CashflowTaxPeriodPointInput[];
  readonly options?: CashflowTaxTrendOptions;
}): CashflowTaxTrendResult {
  const currency = (input.currency ?? 'VND').trim().toUpperCase() || 'VND';
  const expectedPeriods = buildPeriodWindow(input.endPeriod, input.lookbackMonths);
  const byPeriod = new Map<string, CashflowTaxPeriodPointInput>();
  for (const p of input.points) {
    byPeriod.set(p.period, p);
  }

  const isVnd = currency === 'VND';
  const opts = {
    negStreakMedium: input.options?.negativeStreakMediumMonths ?? 2,
    negStreakHigh: input.options?.negativeStreakHighMonths ?? 3,
    vatSpikePct: toDec(input.options?.vatSpikePct ?? '30'),
    vatSpikeMin: toDec(input.options?.vatSpikeMinAmount ?? (isVnd ? '2000000' : '0')),
    vatHighSpikePct: toDec(input.options?.vatHighSpikePct ?? '60'),
    vatHighSpikeMin: toDec(input.options?.vatHighSpikeMinAmount ?? (isVnd ? '10000000' : '0')),
    ioHighPct: toDec(input.options?.inputToOutputHighPct ?? '120'),
    ioLowPct: toDec(input.options?.inputToOutputLowPct ?? '20'),
    effRateShiftPts: toDec(input.options?.effectiveVatRateShiftPts ?? '2'),
    dsoAlertDays: toDec(input.options?.dsoAlertDays ?? '60'),
    dsoSpikeDays: toDec(input.options?.dsoSpikeDays ?? '15'),
    dpoAlertDays: toDec(input.options?.dpoAlertDays ?? '60'),
    dpoSpikeDays: toDec(input.options?.dpoSpikeDays ?? '15'),
  };

  const series: CashflowTaxPeriodPoint[] = expectedPeriods.map((period) => {
    const raw = byPeriod.get(period);
    if (!raw || (!raw.hasJournalEntries && !raw.hasBankFlows && !raw.hasVatActivity)) {
      return {
        period,
        hasData: false,
        bankInflow: null,
        bankOutflow: null,
        netCashflow: null,
        endingCash: null,
        revenue: null,
        outputVat: null,
        inputVat: null,
        invoiceVatDiff: null,
        vatPayable: null,
        inputToOutputVatPct: null,
        effectiveVatRatePct: null,
        dsoDays: null,
        dpoDays: null,
      };
    }

    const bankInflow = raw.hasBankFlows ? normOrNull(raw.bankInflow) : null;
    const bankOutflow = raw.hasBankFlows ? normOrNull(raw.bankOutflow) : null;
    const netCashflow =
      bankInflow !== null && bankOutflow !== null
        ? canonical(toDec(bankInflow).minus(toDec(bankOutflow)))
        : null;
    const endingCash = normOrNull(raw.endingCash);
    const revenue = normOrNull(raw.revenue);
    const cogsOrExpense = normOrNull(raw.cogsOrExpense);
    const outputVat = raw.hasVatActivity ? normOrNull(raw.outputVat) : null;
    const inputVat = raw.hasVatActivity ? normOrNull(raw.inputVat) : null;
    const invoiceVatDiff =
      outputVat !== null && inputVat !== null
        ? canonical(toDec(outputVat).minus(toDec(inputVat)))
        : null;
    const vatPayable = raw.hasVatActivity ? normOrNull(raw.vatPayable) : null;
    const inputToOutputVatPct =
      inputVat !== null && outputVat !== null
        ? pctString(toDec(inputVat), toDec(outputVat))
        : null;
    const effectiveVatRatePct =
      outputVat !== null && revenue !== null
        ? pctString(toDec(outputVat), toDec(revenue))
        : null;
    const dsoDays = computeTurnoverDays(raw.receivablesClosing, revenue, period);
    const dpoDays = computeTurnoverDays(raw.payablesClosing, cogsOrExpense, period);

    return {
      period,
      hasData: true,
      bankInflow,
      bankOutflow,
      netCashflow,
      endingCash,
      revenue,
      outputVat,
      inputVat,
      invoiceVatDiff,
      vatPayable,
      inputToOutputVatPct,
      effectiveVatRatePct,
      dsoDays,
      dpoDays,
    };
  });

  const periodsWithData = series.filter((s) => s.hasData).length;
  const windowStartPeriod = expectedPeriods[0]!;
  const windowEndPeriod = expectedPeriods[expectedPeriods.length - 1]!;

  if (periodsWithData === 0) {
    return {
      legalEntityId: input.legalEntityId,
      currency,
      status: 'no_data',
      hasData: false,
      lookbackMonths: input.lookbackMonths,
      windowStartPeriod,
      windowEndPeriod,
      series,
      summary: {
        periodsInWindow: input.lookbackMonths,
        periodsWithData: 0,
        periodsWithBank: 0,
        periodsWithVat: 0,
        totalBankInflow: null,
        totalBankOutflow: null,
        totalNetCashflow: null,
        maxNegativeNetStreak: 0,
        currentNegativeNetStreak: 0,
        latestEndingCash: null,
        totalOutputVat: null,
        totalInputVat: null,
        totalInvoiceVatDiff: null,
        totalVatPayable: null,
        latestEffectiveVatRatePct: null,
        latestInputToOutputVatPct: null,
        latestDsoDays: null,
        latestDpoDays: null,
      },
      alerts: [],
      counts: { high: 0, medium: 0, low: 0, total: 0 },
      advisoryOnly: true,
      autoPosted: false,
      humanReviewRequired: true,
      summaryVi: `Chưa có dữ liệu kế toán trong cửa sổ ${input.lookbackMonths} tháng (${windowStartPeriod} đến ${windowEndPeriod}) để phân tích xu hướng dòng tiền và thuế.`,
      summaryEn: `No accounting data exists in the ${input.lookbackMonths}-month window (${windowStartPeriod} to ${windowEndPeriod}) to analyze cashflow and tax trends.`,
    };
  }

  const alerts: CashflowTaxTrendAlert[] = [];

  // 1. Missing period coverage notice (only when some periods exist and others are absent).
  const missingPeriods = series.filter((s) => !s.hasData).map((s) => s.period);
  if (missingPeriods.length > 0) {
    alerts.push({
      id: `missing_${windowEndPeriod}`,
      code: 'MISSING_PERIOD_DATA',
      category: 'data_completeness',
      severity: 'low',
      period: windowEndPeriod,
      titleVi: `Thiếu dữ liệu ${missingPeriods.length}/${input.lookbackMonths} kỳ trong cửa sổ phân tích`,
      titleEn: `Missing data in ${missingPeriods.length}/${input.lookbackMonths} periods`,
      detailVi: `Các kỳ chưa có dữ liệu: ${missingPeriods.join(', ')}. Xu hướng chỉ phản ánh các kỳ đã có số liệu.`,
      detailEn: `Periods without data: ${missingPeriods.join(', ')}. Trends reflect populated periods only.`,
      metricValue: String(missingPeriods.length),
      baselineValue: String(input.lookbackMonths),
    });
  }

  // 2. Negative cashflow streaks & negative ending cash.
  let runNeg = 0;
  let maxNegStreak = 0;
  let maxNegStreakEndIdx = -1;
  let maxNegStreakEndPeriod = windowEndPeriod;
  for (let i = 0; i < series.length; i += 1) {
    const s = series[i]!;
    if (s.netCashflow !== null && toDec(s.netCashflow).isNegative() && !toDec(s.netCashflow).isZero()) {
      runNeg += 1;
      if (runNeg >= maxNegStreak) {
        maxNegStreak = runNeg;
        maxNegStreakEndIdx = i;
        maxNegStreakEndPeriod = s.period;
      }
    } else {
      runNeg = 0;
    }
  }
  // Trailing streak ending at the LAST period with non-null netCashflow (even if later months lack cash data).
  let lastPopulatedIdx = -1;
  for (let i = series.length - 1; i >= 0; i -= 1) {
    if (series[i]!.netCashflow !== null) {
      lastPopulatedIdx = i;
      break;
    }
  }
  let currentNegStreak = 0;
  for (let i = series.length - 1; i >= 0; i -= 1) {
    const nc = series[i]!.netCashflow;
    if (nc === null) break;
    if (toDec(nc).isNegative() && !toDec(nc).isZero()) {
      currentNegStreak += 1;
    } else {
      break;
    }
  }
  let trailingNegStreak = 0;
  const trailingNegEndPeriod = lastPopulatedIdx >= 0 ? series[lastPopulatedIdx]!.period : windowEndPeriod;
  for (let i = lastPopulatedIdx; i >= 0; i -= 1) {
    const nc = series[i]!.netCashflow;
    if (nc === null) break;
    if (toDec(nc).isNegative() && !toDec(nc).isZero()) {
      trailingNegStreak += 1;
    } else {
      break;
    }
  }
  // Evaluate the trailing streak ending at the last populated month BEFORE any earlier historical max.
  if (trailingNegStreak >= opts.negStreakMedium) {
    const sev: CashflowTaxAlertSeverity = trailingNegStreak >= opts.negStreakHigh ? 'high' : 'medium';
    const isLatestMonth = lastPopulatedIdx === series.length - 1;
    alerts.push({
      id: `neg_cf_streak_${trailingNegEndPeriod}`,
      code: 'NEGATIVE_CASHFLOW_STREAK',
      category: 'cashflow',
      severity: sev,
      period: trailingNegEndPeriod,
      titleVi: isLatestMonth
        ? `Dòng tiền thuần âm ${trailingNegStreak} tháng liên tiếp`
        : `Dòng tiền thuần âm ${trailingNegStreak} tháng liên tiếp (đến kỳ ${trailingNegEndPeriod})`,
      titleEn: isLatestMonth
        ? `Negative net cashflow streak (${trailingNegStreak} consecutive months)`
        : `Negative net cashflow streak (${trailingNegStreak} months through ${trailingNegEndPeriod})`,
      detailVi: isLatestMonth
        ? `Đang có ${trailingNegStreak} tháng liên tiếp dòng tiền thuần âm tính đến kỳ ${trailingNegEndPeriod}. Nên rà soát thu hồi công nợ và lịch chi.`
        : `Chuỗi âm kéo dài ${trailingNegStreak} tháng tính đến kỳ có dữ liệu gần nhất (${trailingNegEndPeriod}); các kỳ sau chưa có dữ liệu dòng tiền nên chưa xác nhận hồi phục.`,
      detailEn: isLatestMonth
        ? `Current negative net cashflow streak spans ${trailingNegStreak} consecutive months ending ${trailingNegEndPeriod}. Review collections and payment timing.`
        : `Negative cashflow ran for ${trailingNegStreak} consecutive months through the latest populated period (${trailingNegEndPeriod}); subsequent periods lack cash data so recovery is unconfirmed.`,
      metricValue: String(trailingNegStreak),
      baselineValue: String(opts.negStreakMedium),
    });
  } else if (maxNegStreak >= opts.negStreakMedium && maxNegStreakEndIdx >= 0) {
    // Only claim recovery when a LATER period has a confirmed non-null, non-negative netCashflow.
    const confirmedRecovered = series
      .slice(maxNegStreakEndIdx + 1)
      .some((s) => s.netCashflow !== null && !toDec(s.netCashflow).isNegative());
    if (confirmedRecovered) {
      alerts.push({
        id: `neg_cf_streak_past_${maxNegStreakEndPeriod}`,
        code: 'NEGATIVE_CASHFLOW_STREAK',
        category: 'cashflow',
        severity: 'low',
        period: maxNegStreakEndPeriod,
        titleVi: `Chuỗi dòng tiền thuần âm trước đó (${maxNegStreak} tháng, đã hồi phục)`,
        titleEn: `Prior negative net cashflow streak (${maxNegStreak} months, recovered)`,
        detailVi: `Ghi nhận chuỗi âm ${maxNegStreak} tháng kết thúc tại kỳ ${maxNegStreakEndPeriod}; dòng tiền kỳ sau đã cải thiện.`,
        detailEn: `A prior negative net cashflow streak of ${maxNegStreak} months ended in ${maxNegStreakEndPeriod}; subsequent cashflow turned non-negative.`,
        metricValue: String(maxNegStreak),
        baselineValue: String(opts.negStreakMedium),
      });
    } else {
      const sev: CashflowTaxAlertSeverity = maxNegStreak >= opts.negStreakHigh ? 'high' : 'medium';
      alerts.push({
        id: `neg_cf_streak_unconfirmed_${maxNegStreakEndPeriod}`,
        code: 'NEGATIVE_CASHFLOW_STREAK',
        category: 'cashflow',
        severity: sev,
        period: maxNegStreakEndPeriod,
        titleVi: `Dòng tiền thuần âm ${maxNegStreak} tháng liên tiếp (đến kỳ ${maxNegStreakEndPeriod})`,
        titleEn: `Negative net cashflow streak (${maxNegStreak} months through ${maxNegStreakEndPeriod})`,
        detailVi: `Ghi nhận chuỗi âm ${maxNegStreak} tháng kết thúc tại kỳ ${maxNegStreakEndPeriod}; chưa có kỳ nào xác nhận dòng tiền không âm sau đó.`,
        detailEn: `Negative cashflow ran for ${maxNegStreak} consecutive months ending ${maxNegStreakEndPeriod}; no subsequent non-negative period confirms recovery.`,
        metricValue: String(maxNegStreak),
        baselineValue: String(opts.negStreakMedium),
      });
    }
  }

  const latestCashPoint = [...series].reverse().find((s) => s.endingCash !== null);
  if (latestCashPoint && latestCashPoint.endingCash !== null && toDec(latestCashPoint.endingCash).isNegative() && !toDec(latestCashPoint.endingCash).isZero()) {
    alerts.push({
      id: `neg_ending_cash_${latestCashPoint.period}`,
      code: 'NEGATIVE_ENDING_CASH',
      category: 'cashflow',
      severity: 'high',
      period: latestCashPoint.period,
      titleVi: `Số dư tiền cuối kỳ ${latestCashPoint.period} âm`,
      titleEn: `Negative ending cash balance in ${latestCashPoint.period}`,
      detailVi: `Số dư tiền mặt và ngân hàng cuối kỳ ${latestCashPoint.period} đang âm (${latestCashPoint.endingCash} ${currency}). Cần kiểm tra chứng từ thu/chi và đối chiếu sao kê.`,
      detailEn: `Ending cash and bank balance in ${latestCashPoint.period} is negative (${latestCashPoint.endingCash} ${currency}). Verify receipt/payment dates and bank statements.`,
      metricValue: latestCashPoint.endingCash,
      baselineValue: '0',
    });
  }

  // 3. VAT payable spike & invoice VAT diff spike vs trailing average.
  const checkSpike = (
    code: 'VAT_PAYABLE_SPIKE' | 'INVOICE_VAT_DIFF_SPIKE',
    labelVi: string,
    labelEn: string,
    getter: (p: CashflowTaxPeriodPoint) => string | null,
  ) => {
    const valid = series.filter((p) => getter(p) !== null);
    if (valid.length < 2) return;
    const latest = valid[valid.length - 1]!;
    const latestVal = toDec(getter(latest)!);
    const priorVals = valid.slice(0, -1).map((p) => toDec(getter(p)!));
    const baseAvg = avgDec(priorVals);
    if (!baseAvg || baseAvg.lessThanOrEqualTo(0)) return;
    const diff = latestVal.minus(baseAvg);
    if (diff.lessThanOrEqualTo(0)) return;
    const pct = diff.div(baseAvg).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    if (diff.greaterThanOrEqualTo(opts.vatHighSpikeMin) && pct.greaterThanOrEqualTo(opts.vatHighSpikePct)) {
      alerts.push({
        id: `${code.toLowerCase()}_${latest.period}`,
        code,
        category: 'vat',
        severity: 'high',
        period: latest.period,
        titleVi: `${labelVi} tăng đột biến +${canonical(pct)}%`,
        titleEn: `${labelEn} spiked +${canonical(pct)}%`,
        detailVi: `Kỳ ${latest.period} đạt ${canonical(latestVal)} ${currency} so với trung bình ${priorVals.length} kỳ trước (${canonical(baseAvg.toDecimalPlaces(0, Decimal.ROUND_HALF_UP))} ${currency}).`,
        detailEn: `${latest.period} reached ${canonical(latestVal)} ${currency} vs prior ${priorVals.length}-period average (${canonical(baseAvg.toDecimalPlaces(0, Decimal.ROUND_HALF_UP))} ${currency}).`,
        metricValue: canonical(latestVal),
        baselineValue: canonical(baseAvg.toDecimalPlaces(0, Decimal.ROUND_HALF_UP)),
      });
    } else if (diff.greaterThanOrEqualTo(opts.vatSpikeMin) && pct.greaterThanOrEqualTo(opts.vatSpikePct)) {
      alerts.push({
        id: `${code.toLowerCase()}_${latest.period}`,
        code,
        category: 'vat',
        severity: 'medium',
        period: latest.period,
        titleVi: `${labelVi} tăng mạnh +${canonical(pct)}%`,
        titleEn: `${labelEn} increased +${canonical(pct)}%`,
        detailVi: `Kỳ ${latest.period} đạt ${canonical(latestVal)} ${currency} so với trung bình ${priorVals.length} kỳ trước (${canonical(baseAvg.toDecimalPlaces(0, Decimal.ROUND_HALF_UP))} ${currency}).`,
        detailEn: `${latest.period} reached ${canonical(latestVal)} ${currency} vs prior ${priorVals.length}-period average (${canonical(baseAvg.toDecimalPlaces(0, Decimal.ROUND_HALF_UP))} ${currency}).`,
        metricValue: canonical(latestVal),
        baselineValue: canonical(baseAvg.toDecimalPlaces(0, Decimal.ROUND_HALF_UP)),
      });
    }
  };

  checkSpike('VAT_PAYABLE_SPIKE', 'Thuế GTGT phải nộp', 'VAT payable', (p) => p.vatPayable);
  checkSpike('INVOICE_VAT_DIFF_SPIKE', 'Chênh lệch GTGT đầu ra - đầu vào', 'Output minus input VAT diff', (p) => p.invoiceVatDiff);

  // 4. Input-to-output VAT ratio extremes on latest valid period.
  const latestIoPoint = [...series].reverse().find((s) => s.inputToOutputVatPct !== null);
  if (latestIoPoint && latestIoPoint.inputToOutputVatPct !== null) {
    const ratio = toDec(latestIoPoint.inputToOutputVatPct);
    if (ratio.greaterThanOrEqualTo(opts.ioHighPct)) {
      alerts.push({
        id: `vat_io_high_${latestIoPoint.period}`,
        code: 'INPUT_TO_OUTPUT_VAT_HIGH',
        category: 'vat',
        severity: 'medium',
        period: latestIoPoint.period,
        titleVi: `Tỷ lệ GTGT đầu vào/đầu ra cao (${canonical(ratio)}%)`,
        titleEn: `High input-to-output VAT ratio (${canonical(ratio)}%)`,
        detailVi: `Kỳ ${latestIoPoint.period} có thuế GTGT đầu vào bằng ${canonical(ratio)}% đầu ra (ngưỡng cảnh báo ${canonical(opts.ioHighPct)}%). Kiểm tra hóa đơn mua vào lớn hoặc tồn kho tăng.`,
        detailEn: `${latestIoPoint.period} input VAT is ${canonical(ratio)}% of output VAT (threshold ${canonical(opts.ioHighPct)}%). Verify large purchases or inventory buildup.`,
        metricValue: canonical(ratio),
        baselineValue: canonical(opts.ioHighPct),
      });
    } else if (ratio.lessThanOrEqualTo(opts.ioLowPct)) {
      alerts.push({
        id: `vat_io_low_${latestIoPoint.period}`,
        code: 'INPUT_TO_OUTPUT_VAT_LOW',
        category: 'vat',
        severity: 'low',
        period: latestIoPoint.period,
        titleVi: `Tỷ lệ GTGT đầu vào/đầu ra thấp (${canonical(ratio)}%)`,
        titleEn: `Low input-to-output VAT ratio (${canonical(ratio)}%)`,
        detailVi: `Kỳ ${latestIoPoint.period} có thuế GTGT đầu vào bằng ${canonical(ratio)}% đầu ra (ngưỡng thấp ${canonical(opts.ioLowPct)}%). Kiểm tra xem có hóa đơn mua vào chưa kê khai hay không.`,
        detailEn: `${latestIoPoint.period} input VAT is ${canonical(ratio)}% of output VAT (low threshold ${canonical(opts.ioLowPct)}%). Confirm no purchase invoices are missing.`,
        metricValue: canonical(ratio),
        baselineValue: canonical(opts.ioLowPct),
      });
    }
  }

  // 5. Effective VAT rate shift vs prior periods.
  const effRatePoints = series.filter((s) => s.effectiveVatRatePct !== null);
  if (effRatePoints.length >= 2) {
    const latest = effRatePoints[effRatePoints.length - 1]!;
    const latestRate = toDec(latest.effectiveVatRatePct!);
    const priorAvg = avgDec(effRatePoints.slice(0, -1).map((p) => toDec(p.effectiveVatRatePct!)));
    if (priorAvg) {
      const shift = latestRate.minus(priorAvg).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      if (shift.abs().greaterThanOrEqualTo(opts.effRateShiftPts)) {
        alerts.push({
          id: `eff_vat_shift_${latest.period}`,
          code: 'EFFECTIVE_VAT_RATE_SHIFT',
          category: 'vat',
          severity: 'medium',
          period: latest.period,
          titleVi: `Tỷ lệ GTGT hiệu dụng dịch chuyển ${shift.isPositive() ? '+' : ''}${canonical(shift)} điểm %`,
          titleEn: `Effective VAT rate shifted ${shift.isPositive() ? '+' : ''}${canonical(shift)} pp`,
          detailVi: `Kỳ ${latest.period} đạt ${canonical(latestRate)}% so với trung bình ${effRatePoints.length - 1} kỳ trước (${canonical(priorAvg.toDecimalPlaces(2, Decimal.ROUND_HALF_UP))}%). Rà soát cơ cấu thuế suất 0%/5%/8%/10%.`,
          detailEn: `${latest.period} effective VAT rate is ${canonical(latestRate)}% vs prior average ${canonical(priorAvg.toDecimalPlaces(2, Decimal.ROUND_HALF_UP))}%. Review 0%/5%/8%/10% rate mix.`,
          metricValue: canonical(latestRate),
          baselineValue: canonical(priorAvg.toDecimalPlaces(2, Decimal.ROUND_HALF_UP)),
        });
      }
    }
  }

  // 6. DSO / DPO spikes vs trailing average or alert threshold.
  const checkTurnover = (
    code: 'DSO_SPIKE' | 'DPO_SPIKE',
    labelVi: string,
    labelEn: string,
    alertDays: DecimalValue,
    spikeDays: DecimalValue,
    getter: (p: CashflowTaxPeriodPoint) => string | null,
  ) => {
    const valid = series.filter((p) => getter(p) !== null);
    if (valid.length === 0) return;
    const latest = valid[valid.length - 1]!;
    const latestVal = toDec(getter(latest)!);
    const priorAvg = valid.length >= 2 ? avgDec(valid.slice(0, -1).map((p) => toDec(getter(p)!))) : null;
    const delta = priorAvg ? latestVal.minus(priorAvg) : null;
    const isSpike = delta !== null && delta.greaterThanOrEqualTo(spikeDays);
    const isOverCap = latestVal.greaterThanOrEqualTo(alertDays);
    if (!isSpike && !isOverCap) return;
    alerts.push({
      id: `${code.toLowerCase()}_${latest.period}`,
      code,
      category: 'working_capital',
      severity: isSpike && isOverCap ? 'high' : 'medium',
      period: latest.period,
      titleVi: `${labelVi} tăng cao (${canonical(latestVal)} ngày)`,
      titleEn: `${labelEn} elevated (${canonical(latestVal)} days)`,
      detailVi: priorAvg
        ? `Kỳ ${latest.period} đạt ${canonical(latestVal)} ngày so với trung bình ${valid.length - 1} kỳ trước (${canonical(priorAvg.toDecimalPlaces(1, Decimal.ROUND_HALF_UP))} ngày).`
        : `Kỳ ${latest.period} đạt ${canonical(latestVal)} ngày (ngưỡng theo dõi ${canonical(alertDays)} ngày).`,
      detailEn: priorAvg
        ? `${latest.period} reached ${canonical(latestVal)} days vs prior average ${canonical(priorAvg.toDecimalPlaces(1, Decimal.ROUND_HALF_UP))} days.`
        : `${latest.period} reached ${canonical(latestVal)} days (watch threshold ${canonical(alertDays)} days).`,
      metricValue: canonical(latestVal),
      baselineValue: priorAvg ? canonical(priorAvg.toDecimalPlaces(1, Decimal.ROUND_HALF_UP)) : canonical(alertDays),
    });
  };

  checkTurnover('DSO_SPIKE', 'Số ngày thu tiền bình quân (DSO)', 'Days sales outstanding (DSO)', opts.dsoAlertDays, opts.dsoSpikeDays, (p) => p.dsoDays);
  checkTurnover('DPO_SPIKE', 'Số ngày trả tiền bình quân (DPO)', 'Days payable outstanding (DPO)', opts.dpoAlertDays, opts.dpoSpikeDays, (p) => p.dpoDays);

  alerts.sort((a, b) => severityOrder(a.severity) - severityOrder(b.severity));

  const periodsWithBank = series.filter((s) => s.netCashflow !== null).length;
  const periodsWithVat = series.filter((s) => s.outputVat !== null || s.inputVat !== null || s.vatPayable !== null).length;
  const totalBankInflow = sumNullable(series.map((s) => s.bankInflow));
  const totalBankOutflow = sumNullable(series.map((s) => s.bankOutflow));
  const totalNetCashflow = sumNullable(series.map((s) => s.netCashflow));
  const totalOutputVat = sumNullable(series.map((s) => s.outputVat));
  const totalInputVat = sumNullable(series.map((s) => s.inputVat));
  const totalInvoiceVatDiff = sumNullable(series.map((s) => s.invoiceVatDiff));
  const totalVatPayable = sumNullable(series.map((s) => s.vatPayable));

  const latestEff = [...series].reverse().find((s) => s.effectiveVatRatePct !== null)?.effectiveVatRatePct ?? null;
  const latestIo = latestIoPoint?.inputToOutputVatPct ?? null;
  const latestDso = [...series].reverse().find((s) => s.dsoDays !== null)?.dsoDays ?? null;
  const latestDpo = [...series].reverse().find((s) => s.dpoDays !== null)?.dpoDays ?? null;

  const high = alerts.filter((a) => a.severity === 'high').length;
  const medium = alerts.filter((a) => a.severity === 'medium').length;
  const low = alerts.filter((a) => a.severity === 'low').length;

  const summaryVi = `Phân tích ${input.lookbackMonths} tháng (${windowStartPeriod} đến ${windowEndPeriod}): ${periodsWithData}/${input.lookbackMonths} kỳ có dữ liệu, phát hiện ${alerts.length} cảnh báo xu hướng (${high} cao, ${medium} trung bình, ${low} thấp). Các cảnh báo chỉ mang tính tham khảo và cần người kiểm tra trước khi xử lý.`;
  const summaryEn = `Analyzed ${input.lookbackMonths} months (${windowStartPeriod} to ${windowEndPeriod}): ${periodsWithData}/${input.lookbackMonths} periods populated, ${alerts.length} trend alerts (${high} high, ${medium} medium, ${low} low). Alerts are advisory only and require human review.`;

  return {
    legalEntityId: input.legalEntityId,
    currency,
    status: 'ok',
    hasData: true,
    lookbackMonths: input.lookbackMonths,
    windowStartPeriod,
    windowEndPeriod,
    series,
    summary: {
      periodsInWindow: input.lookbackMonths,
      periodsWithData,
      periodsWithBank,
      periodsWithVat,
      totalBankInflow,
      totalBankOutflow,
      totalNetCashflow,
      maxNegativeNetStreak: maxNegStreak,
      currentNegativeNetStreak: currentNegStreak,
      latestEndingCash: latestCashPoint?.endingCash ?? null,
      totalOutputVat,
      totalInputVat,
      totalInvoiceVatDiff,
      totalVatPayable,
      latestEffectiveVatRatePct: latestEff,
      latestInputToOutputVatPct: latestIo,
      latestDsoDays: latestDso,
      latestDpoDays: latestDpo,
    },
    alerts,
    counts: {
      high,
      medium,
      low,
      total: alerts.length,
    },
    advisoryOnly: true,
    autoPosted: false,
    humanReviewRequired: true,
    summaryVi,
    summaryEn,
  };
}
