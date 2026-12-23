// SPDX-License-Identifier: AGPL-3.0-only
// Mobile HRM Payslips data models, string-only BigInt decimal formatting and math,
// retro/reimbursement/MoM breakdown parsers, deterministic summary builders, and contract inputs (issue #9481).

import type { LudyClient } from '@ludy/client';
import type { MessageKey } from '../../i18n.ts';
import { isPositiveMoney, isZeroMoney, type Locale } from '../approvals/format.ts';
import { readErrorCodeAndStatus } from '../approvals/model.ts';
import {
  formatHrMoney,
  formatSignedHrMoneyDelta,
  isGlobalHrPack,
  resolveHrCurrency,
  resolveHrLocalizationPack,
  subtractNonNegativeDecimalStrings,
  type HrLocalizationPack,
} from './currency.ts';
import {
  addDecimalStrings,
  classifyHrActionError,
  hrFailureMessageKey,
  vietnamTodayDate,
  type HrActionFailureReason,
} from './model.ts';

export type HrSelfPayslipSummary = Awaited<
  ReturnType<LudyClient['hr']['self']['payslips']['list']>
>[number];
export type HrPayslipDetail = Awaited<ReturnType<LudyClient['hr']['self']['payslips']['get']>>;
export type HrSelfPayslipReceipt = Awaited<
  ReturnType<LudyClient['hr']['self']['payslips']['receipts']>
>[number];
export type HrCoworkerPayslipExplainResult = Awaited<
  ReturnType<LudyClient['hr']['self']['payslips']['explain']>
>;
export type HrSelfHubReadResult = Awaited<ReturnType<LudyClient['hr']['self']['hub']['read']>>;
export type HrSelfHubAiStatus = Awaited<ReturnType<LudyClient['hr']['self']['hub']['aiStatus']>>;
export type HrSelfPayslipVarianceExplainResult = Awaited<
  ReturnType<LudyClient['hr']['self']['hub']['explainVariance']>
>;
export type HrSelfPayslipVariance = NonNullable<HrSelfHubReadResult['payslipVariance']>;
type HrSelfVarianceDriver = HrSelfPayslipVariance['drivers'][number];

export const HR_PAYSLIP_DISPUTE_REASON_MAX = 1000;
const DECIMAL_RE = /^(-)?(\d+)(?:\.(\d+))?$/;

export type PayslipActionFailureReason =
  | HrActionFailureReason
  | 'biometric-locked'
  | 'receipt-invalid-state'
  | 'no-payslip'
  | 'rate-limited'
  | 'dispute-reason-required';

export function classifyPayslipActionError(error: unknown): {
  reason: PayslipActionFailureReason;
  code: string | null;
  status: number | null;
  message: string;
} {
  const { code, status, message } = readErrorCodeAndStatus(error);
  if (code === 'HR_PAYSLIP_RECEIPT_INVALID_STATE') {
    return { reason: 'receipt-invalid-state', code, status, message };
  }
  if (code === 'HR_NO_PAYSLIP') {
    return { reason: 'no-payslip', code, status, message };
  }
  if (code === 'HR_PAYSLIP_RECEIPT_NOT_FOUND' || code === 'HR_LINE_NOT_FOUND') {
    return { reason: 'not-found', code, status, message };
  }
  if (code === 'RATE_LIMITED' || status === 429) {
    return { reason: 'rate-limited', code, status, message };
  }
  return classifyHrActionError(error);
}

export function payslipFailureMessageKey(reason: PayslipActionFailureReason): MessageKey {
  switch (reason) {
    case 'biometric-locked':
      return 'hr.payslips.gate.lockedPlaceholder';
    case 'receipt-invalid-state':
      return 'hr.payslips.error.invalidReceiptState';
    case 'no-payslip':
      return 'hr.payslips.error.noPayslip';
    case 'rate-limited':
      return 'hr.payslips.error.rateLimited';
    case 'dispute-reason-required':
      return 'hr.payslips.error.disputeRequired';
    default:
      return hrFailureMessageKey(reason);
  }
}

function negateDecimalString(raw: string | null | undefined): string {
  if (!raw) return '0';
  const trimmed = raw.trim();
  const match = DECIMAL_RE.exec(trimmed);
  if (!match) return '0';
  if (isZeroMoney(trimmed)) return '0';
  return match[1] ? trimmed.slice(1) : `-${trimmed}`;
}

export function roundDecimalStringToInteger(raw: string | null | undefined): string {
  if (!raw) return '0';
  const trimmed = raw.trim();
  const match = DECIMAL_RE.exec(trimmed);
  if (!match) return '0';
  const neg = Boolean(match[1]);
  let whole = BigInt(match[2] ?? '0');
  const frac = match[3] ?? '';
  if (frac.length > 0 && frac[0] !== undefined && frac[0] >= '5') {
    whole += 1n;
  }
  if (whole === 0n) return '0';
  return neg ? `-${whole.toString()}` : whole.toString();
}

export function formatSignedVndDelta(
  raw: string | null | undefined,
  locale: Locale = 'vi',
  currency = 'VND',
): string {
  return formatSignedHrMoneyDelta(raw, currency, locale);
}

export function formatSignedPercent(
  pct: string | null | undefined,
  locale: Locale = 'vi',
): string | null {
  if (pct === null || pct === undefined) return null;
  const trimmed = pct.trim();
  if (!trimmed) return null;
  const match = DECIMAL_RE.exec(trimmed);
  if (!match) return trimmed;

  const neg = Boolean(match[1]);
  const intDigits = (match[2] ?? '0').replace(/^0+(?=\d)/, '');
  const rawFrac = match[3] ?? '';
  const scale1 = BigInt(intDigits) * 10n + BigInt((rawFrac[0] ?? '0'));
  const roundUp = rawFrac.length > 1 && rawFrac[1] !== undefined && rawFrac[1] >= '5';
  const rounded = roundUp ? scale1 + 1n : scale1;

  const decimalSep = locale === 'vi' ? ',' : '.';
  if (rounded === 0n) {
    return `0${decimalSep}0%`;
  }
  const whole = rounded / 10n;
  const tenth = rounded % 10n;
  return `${neg ? '-' : '+'}${whole.toString()}${decimalSep}${tenth.toString()}%`;
}

export function deltaTone(
  raw: string | null | undefined,
  invertGood = false,
): 'positive' | 'negative' | 'neutral' {
  if (!raw || isZeroMoney(raw)) return 'neutral';
  const positive = !raw.trim().startsWith('-');
  const favorable = invertGood ? !positive : positive;
  return favorable ? 'positive' : 'negative';
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asMoneyString(value: unknown): string {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (DECIMAL_RE.test(trimmed)) return trimmed;
  }
  return '0';
}

function asOptionalMoneyString(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (DECIMAL_RE.test(trimmed)) return trimmed;
  }
  return null;
}

interface PayslipAllowanceItem {
  label: string;
  paid: string;
}

interface PayslipOvertimeItem {
  dayKind: 'normal_day' | 'weekly_rest_day' | 'holiday';
  hours: string;
  pay: string;
}

interface PayslipInsuranceFundItem {
  fund: 'retirement_death' | 'sickness_maternity' | 'work_accident' | 'health' | 'unemployment';
  employee: string;
}

export type PayslipAppliedDeductionKind =
  | 'withholding_tax'
  | 'benefit_deduction'
  | 'other_deduction';

export interface PayslipAppliedDeductionItem {
  ruleId: string;
  code: string;
  label: string;
  kind: PayslipAppliedDeductionKind;
  calcMode: 'flat' | 'pct_of_gross';
  amount: string;
}

interface PayslipBreakdownView {
  baseWage: string;
  allowances: PayslipAllowanceItem[];
  otherRegularPay: string;
  unpaidReduction: string;
  sicknessBhxhReduction: string;
  maternityBhxhReduction: string;
  overtime: PayslipOvertimeItem[];
  nightWork: { hours: string; pay: string } | null;
  bonus: string;
  retroPay: string;
  kpiCommission: string;
  offboardingLeavePayout: string;
  offboardingSeverance: string;
  expenseReimbursement: string;
  insuranceFunds: PayslipInsuranceFundItem[];
  insuranceSuspended: 'sickness_leave' | 'maternity_leave' | null;
  taxMode: string | null;
  dependentsCounted: number | null;
  deductionAdvance: string;
  deductionDamage: string;
  deductionOther: string;
  deductionTotal: string;
  appliedDeductionRules: PayslipAppliedDeductionItem[];
}

export function splitBonusAndRetroPayStrings(
  breakdown: Record<string, unknown>,
  inputs: Record<string, unknown>,
): { bonus: string; retroPay: string; kpiCommission: string } {
  const pay = asRecord(breakdown.pay);
  const bonusStr = asMoneyString(pay.bonus);
  const kpiFromBreakdown = asOptionalMoneyString(pay.kpiCommission);
  const kpiFromInputs = asOptionalMoneyString(inputs.kpiCommission);
  const kpiCommission =
    kpiFromBreakdown !== null
      ? kpiFromBreakdown
      : kpiFromInputs !== null && isPositiveMoney(kpiFromInputs)
        ? roundDecimalStringToInteger(kpiFromInputs)
        : '0';

  const retroFromBreakdown = asOptionalMoneyString(pay.retroPay);
  if (retroFromBreakdown !== null) {
    return { bonus: bonusStr, retroPay: retroFromBreakdown, kpiCommission };
  }

  const inputRetro = asMoneyString(inputs.retroPay);
  if (!isPositiveMoney(inputRetro)) {
    return { bonus: bonusStr, retroPay: '0', kpiCommission };
  }

  const rawBonus =
    typeof inputs.bonus === 'string' && DECIMAL_RE.test(inputs.bonus.trim())
      ? roundDecimalStringToInteger(inputs.bonus)
      : '0';
  const retro = addDecimalStrings([
    bonusStr,
    negateDecimalString(rawBonus),
    negateDecimalString(kpiCommission),
  ]);
  if (isPositiveMoney(retro)) {
    return { bonus: rawBonus, retroPay: retro, kpiCommission };
  }
  return { bonus: bonusStr, retroPay: '0', kpiCommission };
}

export function extractExpenseReimbursement(
  breakdown: Record<string, unknown>,
  inputs: Record<string, unknown>,
): string {
  const pay = asRecord(breakdown.pay);
  const fromBreakdown = asOptionalMoneyString(pay.expenseReimbursement);
  if (fromBreakdown !== null) {
    return fromBreakdown;
  }
  const fromInputs = asMoneyString(inputs.expenseReimbursement);
  if (!isPositiveMoney(fromInputs)) {
    return '0';
  }
  return roundDecimalStringToInteger(fromInputs);
}

export function extractPayslipBreakdownView(payslip: HrPayslipDetail): PayslipBreakdownView {
  const b = asRecord(payslip.breakdown);
  const pay = asRecord(b.pay);
  const insurance = asRecord(b.insurance);
  const tax = asRecord(b.tax);
  const deductions = asRecord(b.deductions);
  const inputs = asRecord(payslip.inputs);

  const allowances: PayslipAllowanceItem[] = Array.isArray(pay.allowances)
    ? pay.allowances
        .map((item) => {
          const rec = asRecord(item);
          const label = typeof rec.label === 'string' ? rec.label.trim() : '';
          return label ? { label, paid: asMoneyString(rec.paid) } : null;
        })
        .filter((item): item is PayslipAllowanceItem => item !== null)
    : [];

  const overtime: PayslipOvertimeItem[] = Array.isArray(pay.overtime)
    ? pay.overtime
        .map((item) => {
          const rec = asRecord(item);
          const dayKind =
            rec.dayKind === 'weekly_rest_day' || rec.dayKind === 'holiday'
              ? rec.dayKind
              : rec.dayKind === 'normal_day'
                ? 'normal_day'
                : null;
          if (!dayKind) return null;
          return {
            dayKind,
            hours: typeof rec.hours === 'string' ? rec.hours : '0',
            pay: asMoneyString(rec.pay),
          };
        })
        .filter((item): item is PayslipOvertimeItem => item !== null)
    : [];

  const nightRaw = asRecord(pay.nightWork);
  const nightWork =
    pay.nightWork && typeof nightRaw.hours === 'string'
      ? { hours: nightRaw.hours, pay: asMoneyString(nightRaw.pay) }
      : null;

  const insuranceFunds: PayslipInsuranceFundItem[] = Array.isArray(insurance.funds)
    ? insurance.funds
        .map((item) => {
          const rec = asRecord(item);
          if (
            rec.fund === 'retirement_death' ||
            rec.fund === 'sickness_maternity' ||
            rec.fund === 'work_accident' ||
            rec.fund === 'health' ||
            rec.fund === 'unemployment'
          ) {
            return { fund: rec.fund, employee: asMoneyString(rec.employee) };
          }
          return null;
        })
        .filter((item): item is PayslipInsuranceFundItem => item !== null)
    : [];

  const { bonus, retroPay, kpiCommission } = splitBonusAndRetroPayStrings(b, inputs);
  const expenseReimbursement = extractExpenseReimbursement(b, inputs);

  const suspended =
    insurance.suspended === 'sickness_leave' || insurance.suspended === 'maternity_leave'
      ? insurance.suspended
      : null;
  const taxMode = typeof tax.mode === 'string' ? tax.mode : null;
  const dependentsCounted =
    typeof tax.dependentsCounted === 'number' && Number.isInteger(tax.dependentsCounted)
      ? tax.dependentsCounted
      : null;

  const appliedDeductionRules: PayslipAppliedDeductionItem[] = Array.isArray(b.appliedDeductionRules)
    ? b.appliedDeductionRules
        .map((item) => {
          const rec = asRecord(item);
          const label = typeof rec.label === 'string' ? rec.label.trim() : '';
          const code = typeof rec.code === 'string' ? rec.code.trim() : '';
          const ruleId = typeof rec.ruleId === 'string' ? rec.ruleId.trim() : code || label;
          const kind: PayslipAppliedDeductionKind =
            rec.kind === 'withholding_tax' ||
            rec.kind === 'benefit_deduction' ||
            rec.kind === 'other_deduction'
              ? rec.kind
              : 'other_deduction';
          const calcMode: 'flat' | 'pct_of_gross' =
            rec.calcMode === 'pct_of_gross' ? 'pct_of_gross' : 'flat';
          if (!label) return null;
          return {
            ruleId,
            code,
            label,
            kind,
            calcMode,
            amount: asMoneyString(rec.amount),
          };
        })
        .filter((item): item is PayslipAppliedDeductionItem => item !== null)
    : [];

  return {
    baseWage: asMoneyString(pay.baseWage),
    allowances,
    otherRegularPay: asMoneyString(pay.otherRegularPay),
    unpaidReduction: asMoneyString(pay.unpaidReduction),
    sicknessBhxhReduction: asMoneyString(pay.sicknessBhxhReduction),
    maternityBhxhReduction: asMoneyString(pay.maternityBhxhReduction),
    overtime,
    nightWork,
    bonus,
    retroPay,
    kpiCommission,
    offboardingLeavePayout: asMoneyString(pay.offboardingLeavePayout),
    offboardingSeverance: asMoneyString(pay.offboardingSeverance),
    expenseReimbursement,
    insuranceFunds,
    insuranceSuspended: suspended,
    taxMode,
    dependentsCounted,
    deductionAdvance: asMoneyString(deductions.advance),
    deductionDamage: asMoneyString(deductions.damage),
    deductionOther: asMoneyString(deductions.other),
    deductionTotal: asMoneyString(deductions.total),
    appliedDeductionRules,
  };
}

export interface GlobalPayslipDeductionSummary {
  appliedRules: PayslipAppliedDeductionItem[];
  residualWithholding: string;
  residualOtherDeduction: string;
}

/**
 * Resolves voluntary deduction lines for Global Mode payslips without double-counting
 * `appliedDeductionRules` against `figures.pit` (withholding_tax) or `breakdown.deductions.other`
 * (benefit_deduction / other_deduction), using exact BigInt decimal subtraction.
 */
export function resolveGlobalPayslipDeductions(
  payslip: HrPayslipDetail,
  view: PayslipBreakdownView,
): GlobalPayslipDeductionSummary {
  const withholdingRuleAmounts = view.appliedDeductionRules
    .filter((r) => r.kind === 'withholding_tax')
    .map((r) => r.amount);
  const nonWithholdingRuleAmounts = view.appliedDeductionRules
    .filter((r) => r.kind !== 'withholding_tax')
    .map((r) => r.amount);

  return {
    appliedRules: view.appliedDeductionRules,
    residualWithholding: subtractNonNegativeDecimalStrings(
      payslip.figures.pit,
      withholdingRuleAmounts,
    ),
    residualOtherDeduction: subtractNonNegativeDecimalStrings(
      view.deductionOther,
      nonWithholdingRuleAmounts,
    ),
  };
}

export interface PayslipsSectionPacks {
  screenPack: HrLocalizationPack;
  detailPack: HrLocalizationPack;
  variancePack: HrLocalizationPack;
  ytdPack: HrLocalizationPack;
}

/**
 * Resolves localization packs independently for each section of HrPayslipsView so
 * viewing an archived historical VN payslip in a migrated Global org keeps VN statutory
 * breakdown strictly on that detail card without reverting the screen header, current
 * latest-period variance card (`variance.current.localizationPack`), or YTD summary
 * back to Vietnam statutory labels.
 */
export function resolvePayslipsSectionPacks(params: {
  orgLocalizationPack?: HrLocalizationPack | null;
  detailLocalizationPack?: HrLocalizationPack | null;
  varianceCurrentLocalizationPack?: HrLocalizationPack | null;
}): PayslipsSectionPacks {
  const orgPack = resolveHrLocalizationPack(params.orgLocalizationPack);
  const detailPack = resolveHrLocalizationPack(params.detailLocalizationPack, orgPack);
  const variancePack = resolveHrLocalizationPack(
    params.varianceCurrentLocalizationPack,
    orgPack,
  );
  const screenPack = isGlobalHrPack(orgPack) ? 'global' : variancePack;
  const ytdPack = isGlobalHrPack(orgPack) ? 'global' : variancePack;
  return {
    screenPack,
    detailPack,
    variancePack,
    ytdPack,
  };
}

export function getVisibleVarianceComponentRows(
  pack: HrLocalizationPack,
): ReadonlyArray<{
  key: VarianceComponentKey;
  invertGood?: boolean;
  emphasize?: boolean;
}> {
  if (isGlobalHrPack(pack)) {
    return VARIANCE_COMPONENT_ROWS.filter((row) => row.key !== 'employeeInsurance');
  }
  return VARIANCE_COMPONENT_ROWS;
}

type PayslipTranslate = (key: MessageKey, values?: Record<string, string>) => string;

export function buildDeterministicPayslipSummary(
  payslip: HrPayslipDetail,
  locale: Locale,
  translate: PayslipTranslate,
  orgBaseCurrency?: string | null,
  orgLocalizationPack?: HrLocalizationPack | null,
): string {
  const currency = resolveHrCurrency(payslip.currency, orgBaseCurrency);
  const pack = resolveHrLocalizationPack(payslip.localizationPack, orgLocalizationPack);
  const view = extractPayslipBreakdownView(payslip);
  const extrasTotal = addDecimalStrings([
    view.otherRegularPay,
    view.bonus,
    view.retroPay,
    view.kpiCommission,
    view.offboardingLeavePayout,
    view.offboardingSeverance,
    ...view.allowances.map((a) => a.paid),
    ...view.overtime.map((o) => o.pay),
    view.nightWork?.pay ?? '0',
  ]);
  const deductionsTotal = addDecimalStrings([
    view.deductionAdvance,
    view.deductionDamage,
    view.deductionOther,
  ]);

  const extrasNote = !isZeroMoney(extrasTotal)
    ? translate('hr.payslips.explain.extras', {
        amount: formatHrMoney(extrasTotal, currency, locale),
      })
    : '';
  const deductionsNote = !isZeroMoney(deductionsTotal)
    ? translate('hr.payslips.explain.deductions', {
        amount: formatHrMoney(deductionsTotal, currency, locale),
      })
    : '';
  const reimbursementNote = isPositiveMoney(view.expenseReimbursement)
    ? translate('hr.payslips.explain.reimbursement', {
        amount: formatHrMoney(view.expenseReimbursement, currency, locale),
      })
    : '';

  if (isGlobalHrPack(pack)) {
    return translate('hr.payslips.global.explain.summary', {
      month: payslip.month,
      gross: formatHrMoney(payslip.figures.gross, currency, locale),
      baseWage: formatHrMoney(view.baseWage, currency, locale),
      extrasNote,
      withholding: formatHrMoney(payslip.figures.pit, currency, locale),
      deductionsNote,
      reimbursementNote,
      net: formatHrMoney(payslip.figures.net, currency, locale),
    });
  }

  return translate('hr.payslips.explain.summary', {
    month: payslip.month,
    gross: formatHrMoney(payslip.figures.gross, currency, locale),
    baseWage: formatHrMoney(view.baseWage, currency, locale),
    extrasNote,
    insurance: formatHrMoney(payslip.figures.employeeInsurance, currency, locale),
    pit: formatHrMoney(payslip.figures.pit, currency, locale),
    deductionsNote,
    reimbursementNote,
    net: formatHrMoney(payslip.figures.net, currency, locale),
  });
}

export function buildDeterministicVarianceFallback(
  variance: HrSelfPayslipVariance | null,
  taxYear: number,
  locale: Locale,
  translate: PayslipTranslate,
  orgBaseCurrency?: string | null,
): string {
  if (!variance || !variance.current) {
    return translate('hr.payslips.variance.fallbackEmpty', { year: String(taxYear) });
  }
  const currency = resolveHrCurrency(variance.current.currency, orgBaseCurrency);
  if (!variance.hasComparison || !variance.previous) {
    return translate('hr.payslips.variance.fallbackFirstMonth', {
      month: variance.current.month,
      net: formatHrMoney(variance.current.net, currency, locale),
    });
  }
  const directionLabel =
    variance.direction === 'up'
      ? translate('hr.payslips.variance.dirUp')
      : variance.direction === 'down'
        ? translate('hr.payslips.variance.dirDown')
        : translate('hr.payslips.variance.dirFlat');
  const pct = formatSignedPercent(variance.netChangePct, locale);
  const pctNote = pct ? ` (${pct})` : '';
  return translate('hr.payslips.variance.fallbackCompared', {
    current: variance.current.month,
    previous: variance.previous.month,
    direction: directionLabel,
    pctNote,
    driverCount: String(variance.drivers.length),
  });
}

type VarianceComponentKey =
  | 'baseWage'
  | 'allowances'
  | 'overtimeAndNight'
  | 'bonusAndRetro'
  | 'employeeInsurance'
  | 'pit'
  | 'deductions'
  | 'expenseReimbursement'
  | 'net';

export const VARIANCE_COMPONENT_ROWS: ReadonlyArray<{
  key: VarianceComponentKey;
  invertGood?: boolean;
  emphasize?: boolean;
}> = [
  { key: 'baseWage' },
  { key: 'allowances' },
  { key: 'overtimeAndNight' },
  { key: 'bonusAndRetro' },
  { key: 'employeeInsurance', invertGood: true },
  { key: 'pit', invertGood: true },
  { key: 'deductions', invertGood: true },
  { key: 'expenseReimbursement' },
  { key: 'net', emphasize: true },
];

export function varianceDriverMessageKey(driver: HrSelfVarianceDriver): MessageKey {
  switch (driver) {
    case 'base_wage_changed':
      return 'hr.payslips.variance.drivers.base_wage_changed';
    case 'overtime_changed':
      return 'hr.payslips.variance.drivers.overtime_changed';
    case 'bonus_retro_changed':
      return 'hr.payslips.variance.drivers.bonus_retro_changed';
    case 'allowance_changed':
      return 'hr.payslips.variance.drivers.allowance_changed';
    case 'insurance_changed':
      return 'hr.payslips.variance.drivers.insurance_changed';
    case 'pit_changed':
      return 'hr.payslips.variance.drivers.pit_changed';
    case 'deduction_changed':
      return 'hr.payslips.variance.drivers.deduction_changed';
    case 'reimbursement_changed':
      return 'hr.payslips.variance.drivers.reimbursement_changed';
    case 'net_unchanged':
      return 'hr.payslips.variance.drivers.net_unchanged';
  }
}

export function buildTaxYearChoices(now: Date = new Date()): number[] {
  const year = Number(vietnamTodayDate(now).slice(0, 4));
  const safe = Number.isInteger(year) ? Math.min(2100, Math.max(2020, year)) : 2026;
  const out: number[] = [];
  for (let offset = 0; offset < 3; offset += 1) {
    const candidate = safe - offset;
    if (candidate >= 2020) out.push(candidate);
  }
  return out;
}

export function buildPayslipsListInput(
  limit?: number,
): Parameters<LudyClient['hr']['self']['payslips']['list']>[0] {
  if (typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 120) {
    return { limit };
  }
  return { limit: 24 };
}

export function buildPayslipGetInput(
  lineId: string,
): Parameters<LudyClient['hr']['self']['payslips']['get']>[0] {
  return { lineId: lineId.trim() };
}

export function buildPayslipReceiptsListInput(
  limit?: number,
): Parameters<LudyClient['hr']['self']['payslips']['receipts']>[0] {
  if (typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 200) {
    return { limit };
  }
  return { limit: 120 };
}

export function buildPayslipReceiptRefInput(
  receiptId: string,
): Parameters<LudyClient['hr']['self']['payslips']['confirm']>[0] {
  return { receiptId: receiptId.trim() };
}

export function buildPayslipDisputeInput(params: {
  receiptId: string;
  reason: string;
}):
  | { ok: true; payload: Parameters<LudyClient['hr']['self']['payslips']['dispute']>[0] }
  | { ok: false; reason: 'dispute-reason-required' } {
  const cleanReason = params.reason.replaceAll('\u0000', '').trim();
  if (!cleanReason) {
    return { ok: false, reason: 'dispute-reason-required' };
  }
  const bounded =
    cleanReason.length <= HR_PAYSLIP_DISPUTE_REASON_MAX
      ? cleanReason
      : cleanReason.slice(0, HR_PAYSLIP_DISPUTE_REASON_MAX).trim();
  if (!bounded) {
    return { ok: false, reason: 'dispute-reason-required' };
  }
  return {
    ok: true,
    payload: {
      receiptId: params.receiptId.trim(),
      reason: bounded,
    },
  };
}

export function buildPayslipExplainInput(params: {
  lineId: string;
  lang: Locale;
}): Parameters<LudyClient['hr']['self']['payslips']['explain']>[0] {
  return {
    lineId: params.lineId.trim(),
    lang: params.lang,
  };
}

export function buildSelfHubReadInput(
  taxYear?: number | null,
): Parameters<LudyClient['hr']['self']['hub']['read']>[0] {
  if (
    typeof taxYear === 'number' &&
    Number.isInteger(taxYear) &&
    taxYear >= 2020 &&
    taxYear <= 2100
  ) {
    return { taxYear };
  }
  return {};
}

export function buildVarianceExplainInput(params: {
  taxYear?: number | null;
  lang: Locale;
  withAi?: boolean;
}): Parameters<LudyClient['hr']['self']['hub']['explainVariance']>[0] {
  const payload: Parameters<LudyClient['hr']['self']['hub']['explainVariance']>[0] = {
    lang: params.lang,
    withAi: params.withAi ?? true,
  };
  if (
    typeof params.taxYear === 'number' &&
    Number.isInteger(params.taxYear) &&
    params.taxYear >= 2020 &&
    params.taxYear <= 2100
  ) {
    payload.taxYear = params.taxYear;
  }
  return payload;
}
