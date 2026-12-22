// SPDX-License-Identifier: AGPL-3.0-only
// Stage 40 S40-1 (#11624, docs/plan/payroll.md section 42):
// Pure decimal.js multi-currency Gross-to-Net payroll calculator for Global Mode
// (`localization_pack = 'global'`). Honors ISO 4217 minor units with ROUND_HALF_UP,
// applies optional flat or percentage-of-gross voluntary deduction rules, and runs
// zero Vietnam statutory BHXH/BHYT/BHTN/KPCD/PIT formulas.
import { Decimal, money, type Money } from '../money.ts';
import {
  PAY_BASES,
  PayrollRefusedError,
  type OvertimeDayKind,
  type OvertimeLine,
  type PayBasis,
  type PayrollAllowance,
  type PayrollBreakdown,
  type PayrollCalculation,
  type PayrollDeduction,
} from './calculator.ts';

type DecimalValue = ReturnType<typeof money>;

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const PERCENT_SCALE = money('100');
const ZERO = money('0');
const DEFAULT_HOURS_PER_DAY = money('8');

/**
 * ISO 4217 minor units matching `CURRENCY_MINOR_UNITS` in `@ludy/kernel-contract`
 * and `ludy_kernel.currency` (#963, #11155, #11393).
 */
export const PAYROLL_CURRENCY_MINOR_UNITS: Readonly<Record<string, number>> = {
  VND: 0,
  JPY: 0,
  KRW: 0,
  USD: 2,
  EUR: 2,
  GBP: 2,
  CNY: 2,
  SGD: 2,
  THB: 2,
  AUD: 2,
  CAD: 2,
  HKD: 2,
  AED: 2,
  NZD: 2,
  INR: 2,
  KWD: 3,
  BHD: 3,
  CLF: 4,
};

export const GLOBAL_DEDUCTION_RULE_KINDS = [
  'withholding_tax',
  'benefit_deduction',
  'other_deduction',
] as const;
export type GlobalDeductionRuleKind = (typeof GLOBAL_DEDUCTION_RULE_KINDS)[number];

export const GLOBAL_DEDUCTION_CALC_MODES = ['flat', 'pct_of_gross'] as const;
export type GlobalDeductionCalcMode = (typeof GLOBAL_DEDUCTION_CALC_MODES)[number];

export interface GlobalDeductionRuleInput {
  id: string;
  code: string;
  label: string;
  kind: GlobalDeductionRuleKind;
  calcMode: GlobalDeductionCalcMode;
  flatAmount: Money | null;
  ratePct: string | null;
  currency: string;
  active?: boolean;
}

export interface AppliedGlobalDeduction {
  ruleId: string;
  code: string;
  label: string;
  kind: GlobalDeductionRuleKind;
  calcMode: GlobalDeductionCalcMode;
  amount: Money;
}

export interface GlobalPayrollAllowance {
  label: string;
  amount: Money;
  prorateWithBase?: boolean;
}

export interface GlobalPayrollEmployment {
  payBasis?: PayBasis;
  baseWage: Money;
  hourlyRate?: Money;
  pieceRate?: Money;
  allowances?: readonly (GlobalPayrollAllowance | PayrollAllowance)[];
  otherRegularPay?: Money;
}

export interface GlobalOvertimeEntry {
  dayKind: OvertimeDayKind;
  night?: boolean;
  hours: string;
  /** Optional explicit multiplier (defaults to 1.5 normal, 2.0 weekly rest day, 3.0 holiday). */
  multiple?: string;
}

export interface GlobalPayrollMonthInputs {
  month: string;
  currency: string;
  standardWorkingDays: string;
  unpaidLeaveDays?: string;
  daysNotEmployed?: string;
  workedHours?: string;
  pieceCount?: string;
  overtime?: readonly GlobalOvertimeEntry[];
  bonus?: Money;
  offboardingLeavePayout?: Money;
  offboardingSeverance?: Money;
  expenseReimbursement?: Money;
  deductions?: readonly PayrollDeduction[];
}

export interface GlobalPayrollCalculation extends PayrollCalculation {
  currency: string;
  minorUnits: number;
  appliedDeductionRules: AppliedGlobalDeduction[];
}

function invalid(what: string): PayrollRefusedError {
  return new PayrollRefusedError('invalid_input', `invalid global payroll input: ${what}`);
}

export function normalizePayrollCurrency(currency: string): string {
  const code = currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code) || PAYROLL_CURRENCY_MINOR_UNITS[code] === undefined) {
    throw invalid(`unsupported ISO 4217 currency ${currency}`);
  }
  return code;
}

export function payrollCurrencyMinorUnits(currency: string): number {
  const code = normalizePayrollCurrency(currency);
  return PAYROLL_CURRENCY_MINOR_UNITS[code]!;
}

export function roundPayrollAmount(value: DecimalValue, minorUnits: number): DecimalValue {
  return value.toDecimalPlaces(minorUnits, Decimal.ROUND_HALF_UP);
}

export function formatPayrollAmount(value: DecimalValue, minorUnits: number): Money {
  const rounded = roundPayrollAmount(value, minorUnits);
  if (rounded.isZero()) return '0';
  return rounded.toFixed(minorUnits);
}

function parseNonNegative(name: string, value: string | undefined, required = false): DecimalValue {
  if (required && (value === undefined || value.trim() === '')) {
    throw invalid(`${name} is required`);
  }
  if (value === undefined || value.trim() === '') return ZERO;
  let parsed: DecimalValue;
  try {
    parsed = money(value);
  } catch {
    throw invalid(`${name} is not a decimal amount`);
  }
  if (parsed.isNegative()) throw invalid(`${name} is negative`);
  return parsed;
}

function defaultOvertimeMultiple(dayKind: OvertimeDayKind): DecimalValue {
  if (dayKind === 'holiday') return money('3');
  if (dayKind === 'weekly_rest_day') return money('2');
  return money('1.5');
}

/**
 * Pure decimal.js multi-currency Gross-to-Net calculator for Global Mode (`localization_pack = 'global'`).
 *
 * Guarantees:
 * - Precision strictly follows ISO 4217 minor units (`PAYROLL_CURRENCY_MINOR_UNITS`) with `ROUND_HALF_UP`.
 * - Zero Vietnam statutory calculations: `employeeInsurance = '0'`, `employerInsurance = '0'`,
 *   `unionFee = '0'`, `breakdown.insurance.funds = []`, `rulesUsed = []`, `employerCost = gross`.
 * - Voluntary active `global_deduction_rule` entries map `withholding_tax` to `pit` and
 *   `benefit_deduction` / `other_deduction` to `breakdown.deductions.other`.
 * - Preserves exact identity `gross - pit - advance - damage - other = net` (plus any non-taxable
 *   `expenseReimbursement` when present).
 */
export function calculateGlobalPayroll(
  employment: GlobalPayrollEmployment,
  inputs: GlobalPayrollMonthInputs,
  deductionRules: readonly GlobalDeductionRuleInput[] = [],
): GlobalPayrollCalculation {
  if (!MONTH_RE.test(inputs.month)) throw invalid(`month must be YYYY-MM: ${inputs.month}`);
  const currency = normalizePayrollCurrency(inputs.currency);
  const minorUnits = PAYROLL_CURRENCY_MINOR_UNITS[currency]!;
  const round = (v: DecimalValue): DecimalValue => roundPayrollAmount(v, minorUnits);
  const fmt = (v: DecimalValue): Money => formatPayrollAmount(v, minorUnits);

  const payBasis: PayBasis = employment.payBasis ?? 'monthly';
  if (!PAY_BASES.includes(payBasis)) throw invalid(`unknown payBasis ${String(payBasis)}`);

  const standardDays = parseNonNegative('standardWorkingDays', inputs.standardWorkingDays, true);
  if (standardDays.lte(0)) throw invalid('standardWorkingDays must be positive');

  const unpaidDays = parseNonNegative('unpaidLeaveDays', inputs.unpaidLeaveDays);
  const notEmployedDays = parseNonNegative('daysNotEmployed', inputs.daysNotEmployed);
  const totalAbsent = unpaidDays.plus(notEmployedDays);
  if (totalAbsent.greaterThan(standardDays)) {
    throw invalid('unpaidLeaveDays + daysNotEmployed exceeds standardWorkingDays');
  }
  const paidDays = standardDays.minus(totalAbsent);

  const baseWageInput = parseNonNegative('baseWage', employment.baseWage, payBasis === 'monthly');
  const otherRegularInput = parseNonNegative('otherRegularPay', employment.otherRegularPay);
  const allowances = employment.allowances ?? [];

  let basePaid = ZERO;
  let unpaidReduction = ZERO;
  let hourlyRate: DecimalValue | null = null;

  if (payBasis === 'hourly') {
    const rate = parseNonNegative('hourlyRate', employment.hourlyRate ?? employment.baseWage, true);
    const workedHours = parseNonNegative('workedHours', inputs.workedHours);
    hourlyRate = round(rate);
    basePaid = round(rate.times(workedHours));
  } else if (payBasis === 'piece_rate') {
    const rate = parseNonNegative('pieceRate', employment.pieceRate ?? employment.baseWage, true);
    const pieceCount = parseNonNegative('pieceCount', inputs.pieceCount);
    basePaid = round(rate.times(pieceCount));
    const workedHours = parseNonNegative('workedHours', inputs.workedHours);
    if (workedHours.greaterThan(0)) {
      hourlyRate = round(basePaid.div(workedHours));
    }
  } else {
    const fullBase = round(baseWageInput);
    if (paidDays.equals(standardDays)) {
      basePaid = fullBase;
    } else {
      basePaid = round(fullBase.times(paidDays).div(standardDays));
      unpaidReduction = fullBase.minus(basePaid);
    }
    hourlyRate = round(fullBase.div(standardDays.times(DEFAULT_HOURS_PER_DAY)));
  }

  const allowancesPaid: { label: string; paid: DecimalValue }[] = [];
  let allowancesTotal = ZERO;
  for (const allowance of allowances) {
    const fullAmt = round(parseNonNegative(`allowance ${allowance.label}`, allowance.amount, true));
    let paidAmt = fullAmt;
    if (payBasis === 'monthly' && allowance.prorateWithBase !== false && !paidDays.equals(standardDays)) {
      paidAmt = round(fullAmt.times(paidDays).div(standardDays));
      unpaidReduction = unpaidReduction.plus(fullAmt.minus(paidAmt));
    }
    allowancesPaid.push({ label: allowance.label, paid: paidAmt });
    allowancesTotal = allowancesTotal.plus(paidAmt);
  }

  const fullOtherRegular = round(otherRegularInput);
  let otherRegularPaid = fullOtherRegular;
  if (payBasis === 'monthly' && !paidDays.equals(standardDays) && fullOtherRegular.greaterThan(0)) {
    otherRegularPaid = round(fullOtherRegular.times(paidDays).div(standardDays));
    unpaidReduction = unpaidReduction.plus(fullOtherRegular.minus(otherRegularPaid));
  }

  const overtimeLines: OvertimeLine[] = [];
  let overtimeTotal = ZERO;
  for (const entry of inputs.overtime ?? []) {
    const hours = parseNonNegative('overtime.hours', entry.hours, true);
    if (hours.isZero()) continue;
    if (hourlyRate === null) {
      throw invalid('hourlyRate is required to compute overtime pay');
    }
    const mult = entry.multiple !== undefined
      ? parseNonNegative('overtime.multiple', entry.multiple, true)
      : defaultOvertimeMultiple(entry.dayKind);
    if (mult.lte(0)) throw invalid('overtime.multiple must be positive');
    const pay = round(hourlyRate.times(hours).times(mult));
    overtimeTotal = overtimeTotal.plus(pay);
    overtimeLines.push({
      dayKind: entry.dayKind,
      night: entry.night ?? false,
      hours: hours.toFixed(),
      multiple: mult.toFixed(),
      pay: fmt(pay),
      exempt: '0',
    });
  }

  const bonus = round(parseNonNegative('bonus', inputs.bonus));
  const offboardingLeavePayout = round(parseNonNegative('offboardingLeavePayout', inputs.offboardingLeavePayout));
  const offboardingSeverance = round(parseNonNegative('offboardingSeverance', inputs.offboardingSeverance));
  const expenseReimbursement = round(parseNonNegative('expenseReimbursement', inputs.expenseReimbursement));

  const gross = basePaid
    .plus(allowancesTotal)
    .plus(otherRegularPaid)
    .plus(overtimeTotal)
    .plus(bonus)
    .plus(offboardingLeavePayout)
    .plus(offboardingSeverance);

  // Voluntary Global Mode deduction rules (zero VN statutory formulas).
  let pit = ZERO;
  const deductionTotals = { advance: ZERO, damage: ZERO, other: ZERO };
  const appliedDeductionRules: AppliedGlobalDeduction[] = [];

  for (const rule of deductionRules) {
    if (rule.active === false) continue;
    const ruleCurrency = normalizePayrollCurrency(rule.currency);
    if (ruleCurrency !== currency) {
      throw invalid(`deduction rule ${rule.code} currency ${ruleCurrency} does not match run currency ${currency}`);
    }
    if (!GLOBAL_DEDUCTION_RULE_KINDS.includes(rule.kind)) {
      throw invalid(`unknown global deduction rule kind ${String(rule.kind)}`);
    }
    if (!GLOBAL_DEDUCTION_CALC_MODES.includes(rule.calcMode)) {
      throw invalid(`unknown global deduction rule calcMode ${String(rule.calcMode)}`);
    }
    let amount: DecimalValue;
    if (rule.calcMode === 'flat') {
      if (rule.flatAmount === null || rule.flatAmount === undefined) {
        throw invalid(`flat rule ${rule.code} requires flatAmount`);
      }
      amount = round(parseNonNegative(`rule ${rule.code} flatAmount`, rule.flatAmount, true));
    } else {
      if (rule.ratePct === null || rule.ratePct === undefined) {
        throw invalid(`pct_of_gross rule ${rule.code} requires ratePct`);
      }
      const ratePct = parseNonNegative(`rule ${rule.code} ratePct`, rule.ratePct, true);
      if (ratePct.greaterThan(PERCENT_SCALE)) {
        throw invalid(`rule ${rule.code} ratePct must not exceed 100`);
      }
      amount = round(gross.times(ratePct).div(PERCENT_SCALE));
    }

    if (rule.kind === 'withholding_tax') {
      pit = pit.plus(amount);
    } else {
      deductionTotals.other = deductionTotals.other.plus(amount);
    }

    appliedDeductionRules.push({
      ruleId: rule.id,
      code: rule.code,
      label: rule.label,
      kind: rule.kind,
      calcMode: rule.calcMode,
      amount: fmt(amount),
    });
  }

  for (const d of inputs.deductions ?? []) {
    if (!Object.hasOwn(deductionTotals, d.kind)) {
      throw invalid(`unknown deduction kind ${d.kind}`);
    }
    deductionTotals[d.kind] = deductionTotals[d.kind].plus(
      round(parseNonNegative(`deduction ${d.label}`, d.amount, true)),
    );
  }

  const deductionsTotal = deductionTotals.advance.plus(deductionTotals.damage).plus(deductionTotals.other);
  const net = gross.minus(pit).minus(deductionsTotal).plus(expenseReimbursement);
  if (net.lessThan(ZERO)) {
    throw invalid('net pay cannot be negative after deductions');
  }

  const breakdown: PayrollBreakdown = {
    pay: {
      baseWage: fmt(basePaid),
      allowances: allowancesPaid.map((a) => ({ label: a.label, paid: fmt(a.paid) })),
      otherRegularPay: fmt(otherRegularPaid),
      unpaidReduction: fmt(unpaidReduction),
      sicknessBhxhReduction: '0',
      maternityBhxhReduction: '0',
      hourlyRate: hourlyRate === null ? null : fmt(hourlyRate),
      overtime: overtimeLines,
      nightWork: null,
      bonus: fmt(bonus),
      ...(offboardingLeavePayout.greaterThan(0) ? { offboardingLeavePayout: fmt(offboardingLeavePayout) } : {}),
      ...(offboardingSeverance.greaterThan(0) ? { offboardingSeverance: fmt(offboardingSeverance) } : {}),
      ...(expenseReimbursement.greaterThan(0) ? { expenseReimbursement: fmt(expenseReimbursement) } : {}),
    },
    insurance: {
      insurablePay: '0',
      suspended: 'not_insured',
      bounds: [],
      funds: [],
      unionFee: '0',
    },
    tax: {
      mode: 'flat',
      exemptMealCash: '0',
      exemptOvertime: '0',
      exemptNightWork: '0',
      taxableIncome: fmt(gross),
      incomeAfterInsurance: fmt(gross),
      personalDeduction: '0',
      dependentsCounted: 0,
      dependentDeduction: '0',
      pensionDeduction: '0',
      assessableIncome: fmt(gross),
      slices: [],
      flatPercent: null,
    },
    deductions: {
      advance: fmt(deductionTotals.advance),
      damage: fmt(deductionTotals.damage),
      other: fmt(deductionTotals.other),
      total: fmt(deductionsTotal),
    },
  };

  return {
    month: inputs.month,
    currency,
    minorUnits,
    gross: fmt(gross),
    employeeInsurance: '0',
    employerInsurance: '0',
    unionFee: '0',
    taxableIncome: fmt(gross),
    pit: fmt(pit),
    expenseReimbursement: fmt(expenseReimbursement),
    net: fmt(net),
    employerCost: fmt(gross),
    breakdown,
    checks: [],
    rulesUsed: [],
    appliedDeductionRules,
  };
}
