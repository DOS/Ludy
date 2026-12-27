// SPDX-License-Identifier: AGPL-3.0-only
// "Bảng lương", the monthly pay run of the HR app (#2531, payroll plan 6.2 and 6.3, ADR-0046): the months, the month's sheet with each person's breakdown and the employer's total cost,
// the month's inputs, the approval (R3: a fresh second factor; refused while a rule used is still `commentary`), a correction of an approved month as an adjustment line, and the payslip
// of Labor Code Art. 95(3), a view of the stored line that the person prints or saves as a PDF. Owners and admins only. Every read is a sensitive query that leaves an audit row, so the
// screen asks once and again only after its own change. The sheet, the payslips and the flags (deterministic checks) work with AI off; the finance coworker's part (#2534: prepare, flag, explain)
// is a button a person presses, read-only, and shows nothing but the sheet when the model is off, busy, out of budget or refused.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { startTransition, useCallback, useDeferredValue, useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { money, toMoney, type PayrollBreakdown } from '@ludy/l10n-vn';
import {
  HR_ALLOWANCE_TYPES,
  HR_DEDUCTION_KINDS,
  HR_INSURANCE_FUNDS,
  HR_OVERTIME_DAY_KINDS,
  PAYROLL_PAYMENT_KINDS,
  isGlobalPack,
  vietnamToday,
  type HrLineView,
  type HrPayrollAllowanceCode,
  type HrPayrollDiffExplained,
  type HrPayrollDiffReason,
  type HrPayrollInputs,
  type HrPayrollPreviewDiff,
  type HrPayslip,
  type HrRuleView,
  type HrRunSheet,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Stepper } from '@ludy/ui/components/stepper';
import { StickyActionBar } from '@ludy/ui/components/sticky-action-bar';
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { scrollAndHighlightTarget } from '../components/hr/hr-scroll-arrival.ts';
import { HrBankExportPanel } from '../components/hr-bank-export-panel.tsx';
import { HrContractorsWorkspace } from '../components/hr-contractors-workspace.tsx';
import { HrExecutiveDashboard } from '../components/hr-executive-dashboard.tsx';
import { HrDepartmentCostPanel } from '../components/hr-department-cost-panel.tsx';
import { HrAttendancePayPanel } from '../components/hr-attendance-pay-panel.tsx';
import { HrBranchPayrollCostPanel } from '../components/hr-branch-payroll-cost-panel.tsx';
import {
  HrPayrollBudgetPlannerPanel,
  HrPayrollRunBudgetAdvisoryBanner,
} from '../components/hr-payroll-budget-planner-panel.tsx';
import { HrPayrollVariancePanel } from '../components/hr-payroll-variance-panel.tsx';
import { HrGlobalDeductionRulesDrawer } from '../components/hr-global-deduction-rules-drawer.tsx';
import { HrGlobalPayrollClosePanel } from '../components/hr-global-payroll-close-panel.tsx';
import { HrPayrollCloseHubPanel } from '../components/hr/HrPayrollCloseHubPanel.tsx';
import {
  HrGuidedPayrollWizard,
  resolveDefaultPayrollMode,
  resolvePayrollGuidedScopeSearch,
  resolvePayrollGuidedSearch,
  type HrGuidedPayrollMode,
  type HrGuidedPayrollStep,
} from '../components/hr/HrGuidedPayrollWizard.tsx';
import { HrPayrollVietQrPanel } from '../components/hr-payroll-vietqr-panel.tsx';
import { ThirteenthMonthPanel } from '../components/hr-thirteenth-month-panel.tsx';
import { HrPayrollAdjustmentsPanel } from '../components/hr-stage6b-cards.tsx';
import { HrPayslipPublishPanel, HrPolicyPublishPanel } from '../components/hr-stage7e-payroll-panels.tsx';
import { HrPayslipEmailPanel } from '../components/hr-stage10a-payslip-email-panel.tsx';
import {
  HrKpiCommissionsPanel,
  HrRaiseSimulatorPanel,
  HrRecurringAllowancesPanel,
} from '../components/hr-stage8c-panels.tsx';
import { TimekeepingImportPanel } from '../components/hr-timekeeping-panel.tsx';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { CodeText, DataTable, Empty, ErrorText, LoadError, MoneyText, Notice, PageCanvas, PageHeader, TableSkeleton, TOTAL_RULE } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import {
  downloadBase64File,
  formatHrCanonicalForLocale,
  hrCurrencyMinorUnits,
  normalizeHrCurrency,
  normalizeHrCurrencyInput,
  normalizeHrSignedCurrencyInput,
  sanitizeHrMoneyInput,
  sanitizeHrSignedMoneyInput,
  useHrCurrency,
} from '../lib/hr-currency.ts';
import type { Locale } from '../i18n/locale.ts';
import { expenseReimbursementOf, splitBonusAndRetroPay } from '../lib/hr-payslip.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { toast } from '../lib/toast.ts';
import { cashAccountChoices } from '../lib/vouchers.ts';

const refresh = async () => {
  await queryClient.invalidateQueries({ queryKey: orpc.hr.key() });
};
// A sensitive read leaves an audit row each time: the screen reads once and again only after its own change.
const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const NUM = 'text-right font-sans tabular-nums whitespace-nowrap';
const amountOk = (v: string) => /^\d{1,16}(\.\d{1,4})?$/.test(v);
const signedOk = (v: string) => /^-?\d{1,16}(\.\d{1,4})?$/.test(v);

type Money = (value: string | null | undefined, currency?: string) => string;

// The inputs of a line as the form edits them: every field a string, so a half-typed number is not lost.
interface InputsState {
  unpaidLeaveDays: string;
  sicknessBhxhDays: string;
  maternityBhxhDays: string;
  daysNotEmployed: string;
  workedHours: string;
  pieceCount: string;
  bonus: string;
  retroPay: string;
  expenseReimbursement: string;
  advance: string;
  offsetDeduction: string;
  nightHours: string;
  contractTermMonths: string;
  overtime: { dayKind: (typeof HR_OVERTIME_DAY_KINDS)[number]; night: boolean; hours: string }[];
  allowances: {
    label: string;
    amount: string;
    type: (typeof HR_ALLOWANCE_TYPES)[number];
    namedInContract: boolean;
    code?: HrPayrollAllowanceCode | undefined;
    exemptAmount?: string | undefined;
    calcBasis?: 'flat_monthly' | 'per_worked_day' | undefined;
    prorateWithBase?: boolean | undefined;
  }[];
  deductions: { label: string; kind: (typeof HR_DEDUCTION_KINDS)[number]; amount: string }[];
  // What the form does not edit is kept as stored.
  rest: Record<string, unknown>;
}

const str = (v: unknown, fallback = '0') => (typeof v === 'string' ? v : fallback);
export function stateOf(inputs: Record<string, unknown>, locale: Locale = 'en'): InputsState {
  const list = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);
  const moneyStr = (v: unknown, fallback = '0') => formatHrCanonicalForLocale(str(v, fallback), locale);
  return {
    unpaidLeaveDays: str(inputs.unpaidLeaveDays),
    sicknessBhxhDays: str(inputs.sicknessBhxhDays),
    maternityBhxhDays: str(inputs.maternityBhxhDays),
    daysNotEmployed: str(inputs.daysNotEmployed),
    workedHours: str(inputs.workedHours, ''),
    pieceCount: str(inputs.pieceCount, ''),
    bonus: moneyStr(inputs.bonus),
    retroPay: moneyStr(inputs.retroPay),
    expenseReimbursement: moneyStr(inputs.expenseReimbursement),
    advance: moneyStr(inputs.advance),
    offsetDeduction: moneyStr(inputs.offsetDeduction),
    nightHours: str(inputs.nightHours),
    contractTermMonths: typeof inputs.contractTermMonths === 'number' ? String(inputs.contractTermMonths) : '',
    overtime: list<InputsState['overtime'][number]>(inputs.overtime),
    allowances: list<InputsState['allowances'][number]>(inputs.allowances).map((a) => ({
      ...a,
      amount: formatHrCanonicalForLocale(a.amount, locale),
    })),
    deductions: list<InputsState['deductions'][number]>(inputs.deductions).map((d) => ({
      ...d,
      amount: formatHrCanonicalForLocale(d.amount, locale),
    })),
    rest: {
      otherRegularPay: inputs.otherRegularPay,
      voluntaryPension: inputs.voluntaryPension,
      commitment: inputs.commitment,
      insured: inputs.insured,
      withholdingRequested: inputs.withholdingRequested,
      ...(inputs.allowancesFromCatalog !== undefined ? { allowancesFromCatalog: inputs.allowancesFromCatalog } : {}),
      ...(inputs.kpiCommission !== undefined ? { kpiCommission: inputs.kpiCommission } : {}),
      ...(inputs.kpiCommissionFromEntries !== undefined
        ? { kpiCommissionFromEntries: inputs.kpiCommissionFromEntries }
        : {}),
      ...(inputs.attendanceBonus !== undefined ? { attendanceBonus: inputs.attendanceBonus } : {}),
      ...(inputs.attendanceBonusFromPolicy !== undefined
        ? { attendanceBonusFromPolicy: inputs.attendanceBonusFromPolicy }
        : {}),
      ...(inputs.attendanceWorkedDays !== undefined
        ? { attendanceWorkedDays: inputs.attendanceWorkedDays }
        : {}),
    },
  };
}
const parseLineMoney = (
  raw: string,
  currency?: string,
  locale?: Locale,
  unchangedRaw?: string,
): string => {
  if (currency && locale) {
    const parsed = normalizeHrCurrencyInput(raw, currency, locale);
    if (parsed !== '') return parsed;
    if (unchangedRaw !== undefined && raw === unchangedRaw) {
      const canonical = locale === 'vi' ? raw.replace(',', '.') : raw;
      if (amountOk(canonical)) return canonical;
    }
    return '';
  }
  return raw;
};
const lineMoneyOk = (
  raw: string,
  currency?: string,
  locale?: Locale,
  unchangedRaw?: string,
): boolean => {
  if (currency && locale) {
    if (normalizeHrCurrencyInput(raw, currency, locale) !== '') return true;
    if (unchangedRaw !== undefined && raw === unchangedRaw) {
      const canonical = locale === 'vi' ? raw.replace(',', '.') : raw;
      return amountOk(canonical);
    }
    return false;
  }
  return amountOk(raw);
};

export const inputsOf = (
  s: InputsState,
  currency?: string,
  locale?: Locale,
  initial?: InputsState,
): HrPayrollInputs =>
  ({
    ...s.rest,
    unpaidLeaveDays: s.unpaidLeaveDays,
    sicknessBhxhDays: s.sicknessBhxhDays,
    maternityBhxhDays: s.maternityBhxhDays,
    daysNotEmployed: s.daysNotEmployed,
    workedHours: s.workedHours === '' ? null : s.workedHours,
    pieceCount: s.pieceCount === '' ? null : s.pieceCount,
    bonus: parseLineMoney(s.bonus, currency, locale, initial?.bonus),
    retroPay: parseLineMoney(s.retroPay, currency, locale, initial?.retroPay),
    expenseReimbursement: parseLineMoney(
      s.expenseReimbursement,
      currency,
      locale,
      initial?.expenseReimbursement,
    ),
    advance: parseLineMoney(s.advance, currency, locale, initial?.advance),
    offsetDeduction: parseLineMoney(s.offsetDeduction, currency, locale, initial?.offsetDeduction),
    nightHours: s.nightHours,
    contractTermMonths: s.contractTermMonths === '' ? null : Number(s.contractTermMonths),
    overtime: s.overtime,
    allowances: s.allowances.map((a) => ({
      ...a,
      amount: parseLineMoney(
        a.amount,
        currency,
        locale,
        initial?.allowances.find((orig) => orig.amount === a.amount)?.amount,
      ),
    })),
    deductions: s.deductions.map((d) => ({
      ...d,
      amount: parseLineMoney(
        d.amount,
        currency,
        locale,
        initial?.deductions.find((orig) => orig.amount === d.amount)?.amount,
      ),
    })),
  }) as HrPayrollInputs;
const dayOk = (v: string) => /^\d{1,2}(\.\d)?$/.test(v);
const bhxhDayOk = (v: string) => /^\d{1,2}(\.\d{1,2})?$/.test(v);
const hoursOk = (v: string) => /^\d{1,3}(\.\d{1,2})?$/.test(v);
const workUnitsOk = (v: string) => /^\d{1,7}(\.\d{1,2})?$/.test(v);
export const formOk = (
  s: InputsState,
  currency?: string,
  locale?: Locale,
  initial?: InputsState,
) =>
  dayOk(s.unpaidLeaveDays) &&
  bhxhDayOk(s.sicknessBhxhDays) &&
  bhxhDayOk(s.maternityBhxhDays) &&
  dayOk(s.daysNotEmployed) &&
  (s.workedHours === '' || hoursOk(s.workedHours)) &&
  (s.pieceCount === '' || workUnitsOk(s.pieceCount)) &&
  lineMoneyOk(s.bonus, currency, locale, initial?.bonus) &&
  lineMoneyOk(s.retroPay, currency, locale, initial?.retroPay) &&
  lineMoneyOk(s.expenseReimbursement, currency, locale, initial?.expenseReimbursement) &&
  lineMoneyOk(s.advance, currency, locale, initial?.advance) &&
  lineMoneyOk(s.offsetDeduction, currency, locale, initial?.offsetDeduction) &&
  hoursOk(s.nightHours) &&
  (s.contractTermMonths === '' || /^\d{1,2}$/.test(s.contractTermMonths)) &&
  s.overtime.every((o) => hoursOk(o.hours)) &&
  s.allowances.every(
    (a) =>
      a.label.trim() !== '' &&
      lineMoneyOk(
        a.amount,
        currency,
        locale,
        initial?.allowances.find((orig) => orig.amount === a.amount)?.amount,
      ),
  ) &&
  s.deductions.every(
    (d) =>
      d.label.trim() !== '' &&
      lineMoneyOk(
        d.amount,
        currency,
        locale,
        initial?.deductions.find((orig) => orig.amount === d.amount)?.amount,
      ),
  );

export { expenseReimbursementOf, splitBonusAndRetroPay };

const isPositiveMoney = (value: string): boolean => money(value).greaterThan(0);

export function Breakdown({
  line,
  money: formatMoney,
  currency,
  isGlobal = false,
}: {
  line: HrLineView;
  money: Money;
  currency?: string | undefined;
  isGlobal?: boolean | undefined;
}) {
  const t = useTranslations('hrPayroll');
  const b = line.breakdown as unknown as PayrollBreakdown | null;
  if (!b) return <p className="text-sm text-muted-foreground">{line.refusal ?? t('noBreakdown')}</p>;
  const { bonus: bonusAmount, retroPay: retroPayAmount, kpiCommission: kpiCommissionAmount = '0' } = splitBonusAndRetroPay(b, line.inputs);
  const reimbursementAmount = expenseReimbursementOf(b, line.inputs);
  const row = (label: string, value: string, key: string, testId?: string) => (
    <div key={key} className="flex justify-between gap-4 py-0.5" data-testid={testId}>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="tabular-nums">{formatMoney(value, currency)}</dd>
    </div>
  );
  const f = line.figures;
  return (
    <dl className="grid gap-x-8 text-sm sm:grid-cols-2" data-testid="hr-breakdown">
      <div>
        <h4 className="mb-1 font-medium text-foreground">{t('bd.pay')}</h4>
        {row(t('bd.baseWage'), b.pay.baseWage, 'base')}
        {b.pay.allowances.map((a, i) => row(a.label, a.paid, `a${i}`))}
        {b.pay.overtime.map((o, i) => row(t('bd.overtime', { kind: t(`dayKind.${o.dayKind}`), hours: o.hours }), o.pay, `o${i}`))}
        {b.pay.nightWork && row(t('bd.night', { hours: b.pay.nightWork.hours }), b.pay.nightWork.pay, 'night')}
        {row(t('bd.bonus'), bonusAmount, 'bonus')}
        {isPositiveMoney(retroPayAmount) && row(t('bd.retroPay'), retroPayAmount, 'retroPay', 'hr-breakdown-retro-pay')}
        {isPositiveMoney(kpiCommissionAmount) && row(t('bd.kpiCommission'), kpiCommissionAmount, 'kpiCommission', 'hr-breakdown-kpi-commission')}
        {isPositiveMoney(reimbursementAmount) && row(t('bd.expenseReimbursement'), reimbursementAmount, 'expenseReimbursement', 'hr-breakdown-expense-reimbursement')}
        {row(t('bd.unpaidReduction'), b.pay.unpaidReduction, 'unpaid')}
        {!isGlobal && b.pay.sicknessBhxhReduction && b.pay.sicknessBhxhReduction !== '0' && row(t('bd.sicknessBhxhReduction'), b.pay.sicknessBhxhReduction, 'sicknessBhxh')}
        {!isGlobal && b.pay.maternityBhxhReduction && b.pay.maternityBhxhReduction !== '0' && row(t('bd.maternityBhxhReduction'), b.pay.maternityBhxhReduction, 'maternityBhxh')}
      </div>
      <div>
        <h4 className="mb-1 font-medium text-foreground">{t('bd.deductions')}</h4>
        {!isGlobal && b.insurance.funds.map((fund) => row(t(`fund.${fund.fund}`), fund.employee, fund.fund))}
        {!isGlobal && b.insurance.suspended === 'sickness_leave' && <p className="py-0.5 text-xs text-muted-foreground">{t('bd.insuranceSuspendedSickness')}</p>}
        {!isGlobal && b.insurance.suspended === 'maternity_leave' && <p className="py-0.5 text-xs text-muted-foreground">{t('bd.insuranceSuspendedMaternity')}</p>}
        {row(isGlobal ? t('bd.withholdingTax') : t('bd.pit'), f?.pit ?? '0', 'pit')}
        {!isGlobal && b.tax.mode === 'non_resident_flat' && <p className="py-0.5 text-xs text-muted-foreground">{t('bd.taxModeNonResident')}</p>}
        {row(t('bd.advance'), b.deductions.advance, 'advance')}
        {row(t('bd.damage'), b.deductions.damage, 'damage')}
        {row(t('bd.other'), b.deductions.other, 'other')}
        {!isGlobal && (
          <>
            <h4 className="mb-1 mt-3 font-medium text-foreground">{t('bd.employer')}</h4>
            {row(t('employerInsurance'), f?.employerInsurance ?? '0', 'ei')}
            {row(t('unionFee'), f?.unionFee ?? '0', 'union')}
          </>
        )}
      </div>
    </dl>
  );
}

export function normalizePayrollNumericInput(raw: string): string {
  return raw.replaceAll(',', '.').replace(/[^\d.]/g, '');
}

export function overtimeEntriesEqual(
  a: readonly InputsState['overtime'][number][],
  b: readonly InputsState['overtime'][number][],
): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (entry, idx) =>
      b[idx] !== undefined &&
      entry.dayKind === b[idx].dayKind &&
      entry.night === b[idx].night &&
      entry.hours.trim() === b[idx].hours.trim(),
  );
}

export function buildLineInputsUpdatePayload(
  s: InputsState,
  initialOvertime: readonly InputsState['overtime'][number][],
  currency?: string,
  locale?: Locale,
  initial?: InputsState,
): Omit<HrPayrollInputs, 'overtime'> & { overtime?: HrPayrollInputs['overtime'] } {
  const full = inputsOf(s, currency, locale, initial);
  if (overtimeEntriesEqual(s.overtime, initialOvertime)) {
    const { overtime: _overtime, ...rest } = full;
    return rest;
  }
  return full;
}

const LINE_MONEY_KEYS = new Set([
  'bonus',
  'retroPay',
  'expenseReimbursement',
  'advance',
  'offsetDeduction',
]);

export function InputsForm({
  line,
  onDone,
  currency: currencyProp,
}: {
  line: HrLineView;
  onDone: () => void;
  currency?: string | undefined;
}) {
  const t = useTranslations('hrPayroll');
  const liveLocale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const [locale] = useState<Locale>(liveLocale);
  const activeCurrency = useHrCurrency(currencyProp);
  const [initialState] = useState(() => stateOf(line.inputs, locale));
  const [s, setS] = useState(() => initialState);
  const save = useMutation({
    mutationFn: () =>
      client.hr.payroll.lines.setInputs({
        lineId: line.id,
        inputs: buildLineInputsUpdatePayload(s, initialState.overtime, activeCurrency, locale, initialState),
      }),
    onSuccess: async () => {
      await refresh();
      onDone();
    },
  });
  const text = (
    key:
      | 'unpaidLeaveDays'
      | 'sicknessBhxhDays'
      | 'maternityBhxhDays'
      | 'daysNotEmployed'
      | 'workedHours'
      | 'pieceCount'
      | 'bonus'
      | 'retroPay'
      | 'expenseReimbursement'
      | 'advance'
      | 'offsetDeduction'
      | 'nightHours'
      | 'contractTermMonths',
    label: string,
  ) => {
    const isMoneyKey = LINE_MONEY_KEYS.has(key);
    const moneyInvalid =
      isMoneyKey && !lineMoneyOk(s[key], activeCurrency, locale, initialState[key]);
    return (
      <div className="space-y-1">
        <Label htmlFor={`in-${line.id}-${key}`}>{label}</Label>
        <Input
          id={`in-${line.id}-${key}`}
          value={s[key]}
          inputMode="decimal"
          aria-invalid={moneyInvalid || undefined}
          aria-describedby={moneyInvalid ? `in-${line.id}-${key}-err` : undefined}
          onChange={(e) =>
            setS({
              ...s,
              [key]: isMoneyKey
                ? sanitizeHrMoneyInput(e.target.value)
                : normalizePayrollNumericInput(e.target.value),
            })
          }
          data-testid={`hr-input-${key}`}
        />
        {moneyInvalid && (
          <p id={`in-${line.id}-${key}-err`} role="alert" className="text-xs text-destructive">
            {t('globalDeductionRules.validation.flatAmount', {
              currency: activeCurrency,
              decimals: String(hrCurrencyMinorUnits(activeCurrency)),
            })}
          </p>
        )}
      </div>
    );
  };
  return (
    <div className="mt-3 space-y-3 border-t pt-3" data-testid="hr-inputs-form">
      <div className="grid gap-3 sm:grid-cols-3">
        {text('workedHours', t('in.workedHours'))}
        {text('pieceCount', t('in.pieceCount'))}
        {text('unpaidLeaveDays', t('in.unpaidLeaveDays'))}
        {text('sicknessBhxhDays', t('in.sicknessBhxhDays'))}
        {text('maternityBhxhDays', t('in.maternityBhxhDays'))}
        {text('daysNotEmployed', t('in.daysNotEmployed'))}
        {text('bonus', t('in.bonus'))}
        {text('retroPay', t('in.retroPay'))}
        {text('expenseReimbursement', t('in.expenseReimbursement'))}
        {text('advance', t('in.advance'))}
        {text('offsetDeduction', t('in.offsetDeduction'))}
        {text('nightHours', t('in.nightHours'))}
        {text('contractTermMonths', t('in.contractTermMonths'))}
      </div>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">{t('in.overtime')}</legend>
        {s.overtime.map((o, i) => (
          <div key={i} className="flex flex-wrap items-center gap-2">
            <NativeSelect aria-label={t('in.dayKind')} value={o.dayKind} onChange={(e) => setS({ ...s, overtime: s.overtime.map((x, j) => (j === i ? { ...x, dayKind: e.target.value as typeof o.dayKind } : x)) })}>
              {HR_OVERTIME_DAY_KINDS.map((k) => (
                <NativeSelectOption key={k} value={k}>
                  {t(`dayKind.${k}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <label className="flex min-h-11 cursor-pointer items-center gap-1.5 text-xs">
              <Checkbox checked={o.night} onCheckedChange={(checked) => setS({ ...s, overtime: s.overtime.map((x, j) => (j === i ? { ...x, night: Boolean(checked) } : x)) })} />
              {t('in.night')}
            </label>
            <Input aria-label={t('in.hours')} className="w-24" value={o.hours} inputMode="decimal" onChange={(e) => setS({ ...s, overtime: s.overtime.map((x, j) => (j === i ? { ...x, hours: normalizePayrollNumericInput(e.target.value) } : x)) })} />
            <Button variant="ghost" size="sm" onClick={() => setS({ ...s, overtime: s.overtime.filter((_, j) => j !== i) })}>
              {t('remove')}
            </Button>
          </div>
        ))}
        <Button variant="outline" size="sm" onClick={() => setS({ ...s, overtime: [...s.overtime, { dayKind: 'normal_day', night: false, hours: '0' }] })}>
          {t('in.addOvertime')}
        </Button>
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">{t('in.allowances')}</legend>
        {s.allowances.map((a, i) => {
          const invalidAmt = !lineMoneyOk(
            a.amount,
            activeCurrency,
            locale,
            initialState.allowances.find((orig) => orig.amount === a.amount)?.amount,
          );
          return (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <Input aria-label={t('in.label')} className="w-40" value={a.label} maxLength={120} onChange={(e) => setS({ ...s, allowances: s.allowances.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} />
              <Input aria-label={t('in.amount')} aria-invalid={invalidAmt || undefined} className="w-32" value={a.amount} inputMode="decimal" onChange={(e) => setS({ ...s, allowances: s.allowances.map((x, j) => (j === i ? { ...x, amount: sanitizeHrMoneyInput(e.target.value) } : x)) })} />
              <NativeSelect aria-label={t('in.allowanceType')} value={a.type} onChange={(e) => setS({ ...s, allowances: s.allowances.map((x, j) => (j === i ? { ...x, type: e.target.value as typeof a.type } : x)) })}>
                {HR_ALLOWANCE_TYPES.map((k) => (
                  <NativeSelectOption key={k} value={k}>
                    {t(`allowanceType.${k}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <label className="flex min-h-11 cursor-pointer items-center gap-1.5 text-xs">
                <Checkbox checked={a.namedInContract} onCheckedChange={(checked) => setS({ ...s, allowances: s.allowances.map((x, j) => (j === i ? { ...x, namedInContract: Boolean(checked) } : x)) })} />
                {t('in.named')}
              </label>
              <Button variant="ghost" size="sm" onClick={() => setS({ ...s, allowances: s.allowances.filter((_, j) => j !== i) })}>
                {t('remove')}
              </Button>
            </div>
          );
        })}
        <Button variant="outline" size="sm" onClick={() => setS({ ...s, allowances: [...s.allowances, { label: '', amount: '0', type: 'other', namedInContract: false }] })}>
          {t('in.addAllowance')}
        </Button>
      </fieldset>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">{t('in.deductions')}</legend>
        {s.deductions.map((d, i) => {
          const invalidAmt = !lineMoneyOk(
            d.amount,
            activeCurrency,
            locale,
            initialState.deductions.find((orig) => orig.amount === d.amount)?.amount,
          );
          return (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <Input aria-label={t('in.label')} className="w-40" value={d.label} maxLength={100} onChange={(e) => setS({ ...s, deductions: s.deductions.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} />
              <Input aria-label={t('in.amount')} aria-invalid={invalidAmt || undefined} className="w-32" value={d.amount} inputMode="decimal" onChange={(e) => setS({ ...s, deductions: s.deductions.map((x, j) => (j === i ? { ...x, amount: sanitizeHrMoneyInput(e.target.value) } : x)) })} />
              <NativeSelect aria-label={t('in.deductionKind')} value={d.kind} onChange={(e) => setS({ ...s, deductions: s.deductions.map((x, j) => (j === i ? { ...x, kind: e.target.value as typeof d.kind } : x)) })}>
                {HR_DEDUCTION_KINDS.map((k) => (
                  <NativeSelectOption key={k} value={k}>
                    {t(`deductionKind.${k}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <Button variant="ghost" size="sm" onClick={() => setS({ ...s, deductions: s.deductions.filter((_, j) => j !== i) })}>
                {t('remove')}
              </Button>
            </div>
          );
        })}
        <Button variant="outline" size="sm" onClick={() => setS({ ...s, deductions: [...s.deductions, { label: '', kind: 'other', amount: '0' }] })}>
          {t('in.addDeduction')}
        </Button>
      </fieldset>
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      <div className="flex gap-2">
        <Button loading={save.isPending} disabled={!formOk(s, activeCurrency, locale, initialState)} onClick={() => save.mutate()} data-testid="hr-inputs-save">
          {t('saveInputs')}
        </Button>
        <Button variant="ghost" onClick={onDone}>
          {t('cancel')}
        </Button>
      </div>
    </div>
  );
}

// The coworker's states with no text: a notice, never an error and never a gap in the sheet.
function CoworkerNotice({ state }: { state: 'used' | 'off' | 'busy' | 'budget' | 'failed' | 'quiet' }) {
  const t = useTranslations('hrPayroll');
  if (state === 'used') return null;
  return (
    <p className="text-xs text-subtle-foreground" data-testid="hr-coworker-state">
      {t(`coworker.state.${state}`)}
    </p>
  );
}

function HrPayrollRunsSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <Card className="block space-y-3 p-4" aria-busy="true" data-testid="hr-payroll-runs-skeleton">
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Skeleton className="h-9 w-52 max-w-full rounded-md" />
        <Skeleton className="h-9 w-36 rounded-md" />
      </div>
      <div className="space-y-2 border-t border-border pt-3">
        {[0, 1, 2, 3].map((idx) => (
          <Skeleton key={idx} className="h-9 w-full rounded-md" />
        ))}
      </div>
    </Card>
  );
}

// "Explain" for one payslip: asked on a press (a model call costs), from the stored components only; its text is shown beside the payslip and never printed.
function ExplainPayslip({ lineId }: { lineId: string }) {
  const t = useTranslations('hrPayroll');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const explain = useMutation({ mutationFn: () => client.hr.payroll.coworker.explain({ lineId, lang }) });
  return (
    <div className="mt-4 print:hidden">
      <Button
        variant="outline"
        size="sm"
        loading={explain.isPending}
        onClick={() => explain.mutate()}
        data-testid="hr-explain"
      >
        {explain.isPending ? t('coworker.asking') : t('coworker.explain')}
      </Button>
      {explain.error && <ErrorText>{errorMessage(explain.error)}</ErrorText>}
      {explain.data && <CoworkerNotice state={explain.data.ai} />}
      {explain.data?.ai === 'used' && explain.data.text && (
        <div className="mt-2 rounded-md bg-muted/30 p-3" data-testid="hr-explanation">
          <p className="text-xs font-medium text-muted-foreground">{t('coworker.explainTitle')}</p>
          <p className="mt-1 text-sm">{explain.data.text}</p>
          <p className="mt-2 text-xs text-muted-foreground">{t('coworker.note')}</p>
        </div>
      )}
    </div>
  );
}

// The coworker's look at a draft month: what probably changes, and each anomaly code found in a sentence. Proposals only: a person edits the inputs by hand.
function MonthCoworker({ runId }: { runId: string }) {
  const t = useTranslations('hrPayroll');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const ask = useMutation({
    mutationFn: async () => {
      const [prepared, flagged] = await Promise.all([client.hr.payroll.coworker.prepare({ runId, lang }), client.hr.payroll.coworker.flag({ runId, lang })]);
      return { prepared, flagged };
    },
  });
  const prepared = ask.data?.prepared;
  const flagged = ask.data?.flagged;
  return (
    <Card padding="md" className="mb-4 block" data-testid="hr-coworker">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium">{t('coworker.title')}</p>
        <Button
          variant="outline"
          size="sm"
          loading={ask.isPending}
          onClick={() => ask.mutate()}
          data-testid="hr-coworker-ask"
        >
          {ask.isPending ? t('coworker.asking') : t('coworker.ask')}
        </Button>
      </div>
      {ask.error && <ErrorText>{errorMessage(ask.error)}</ErrorText>}
      {/* What code found is listed in every state: with AI off, busy, out of budget or refused it is the facts alone; the coworker's sentence is added only when it passed the checks. */}
      {prepared && prepared.ai !== 'used' && <CoworkerNotice state={prepared.ai} />}
      {prepared && prepared.items.length > 0 && (
        <div className="mt-3" data-testid="hr-coworker-prepare">
          <p className="text-xs font-medium text-muted-foreground">{t('coworker.prepareTitle')}</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
            {prepared.items.map((i) => (
              <li key={i.id} data-testid="hr-coworker-finding">
                {i.facts}
                {i.text && (
                  <span className="block text-muted-foreground" data-testid="hr-coworker-sentence">
                    {i.text} {i.field && <span className="text-xs text-subtle-foreground">({t(`coworker.field.${i.field}`)})</span>}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {flagged && flagged.items.length > 0 && (
        <div className="mt-3" data-testid="hr-coworker-flag">
          <p className="text-xs font-medium text-muted-foreground">{t('coworker.flagTitle')}</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
            {flagged.items.map((i) => (
              <li key={i.id} data-testid="hr-coworker-finding">
                {i.facts}
                {i.text && (
                  <span className="block text-muted-foreground" data-testid="hr-coworker-sentence">
                    {i.text}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {(prepared?.ai === 'used' || flagged?.ai === 'used') && <p className="mt-2 text-xs text-subtle-foreground">{t('coworker.note')}</p>}
    </Card>
  );
}

// The payslip of Labor Code Art. 95(3): only stored facts. "Print" opens the browser's print dialog, where the person saves it as a PDF; nothing is emailed.
export function Payslip({
  lineId,
  onClose,
  currency: currencyProp,
  isGlobal = false,
}: {
  lineId: string;
  onClose: () => void;
  currency?: string | undefined;
  isGlobal?: boolean | undefined;
}) {
  const t = useTranslations('hrPayroll');
  const f = useFormat();
  const orgCurrency = useHrCurrency(currencyProp);
  const [printNotice, setPrintNotice] = useState(false);
  const [pdfDownloadedName, setPdfDownloadedName] = useState<string | null>(null);
  const q = useQuery({ ...orpc.hr.payroll.lines.payslip.queryOptions({ input: { lineId } }), ...ONCE });
  const downloadPdf = useMutation({
    mutationFn: () => client.hr.payroll.lines.payslipPdf({ lineId }),
    onMutate: () => {
      setPdfDownloadedName(null);
      return { startedOrg: getCurrentOrg() };
    },
    onSuccess: (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      downloadBase64File(res.filename, res.contentType, res.pdfBase64);
      setPdfDownloadedName(res.filename);
      toast(t('payslipPdfDownloaded', { filename: res.filename }), 'success');
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });
  if (q.isPending) return <TableSkeleton columns={2} rows={4} />;
  if (q.error) return <LoadError error={q.error} refetch={q.refetch} isFetching={q.isFetching} />;
  const p: HrPayslip = q.data;
  const currency = normalizeHrCurrency(p.currency ?? orgCurrency);
  const isGlobalPayslip =
    p.localizationPack !== undefined ? p.localizationPack === 'global' : isGlobal;
  const b = p.breakdown as unknown as PayrollBreakdown;
  const { bonus: bonusAmount, retroPay: retroPayAmount, kpiCommission: kpiCommissionAmount = '0' } = splitBonusAndRetroPay(b, p.inputs);
  const reimbursementAmount = expenseReimbursementOf(b, p.inputs);
  const line = (label: string, value: string, key: string, testId?: string) => (
    <TableRow key={key} data-testid={testId}>
      <TableCell>{label}</TableCell>
      <TableCell className={NUM}>{f.money(value, currency)}</TableCell>
    </TableRow>
  );
  return (
    <Card className="mb-6 block p-6 print:border-0 print:shadow-none" aria-label={t('payslip')} data-testid="hr-payslip">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3 print:hidden">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-base font-medium">{t('payslip')}</h2>
          {isGlobalPayslip && (
            <Badge variant="outline" data-testid="hr-payslip-currency-badge">
              {currency}
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className={PHONE_TARGET}
            loading={downloadPdf.isPending}
            onClick={() => downloadPdf.mutate()}
            data-testid="hr-payslip-pdf-download"
          >
            {t('downloadPayslipPdf')}
          </Button>
          <Button
            type="button"
            className={PHONE_TARGET}
            onClick={() => {
              setPrintNotice(true);
              window.print();
            }}
            data-testid="hr-payslip-print"
          >
            {t('printPayslip')}
          </Button>
          <Button type="button" variant="ghost" className={PHONE_TARGET} onClick={onClose}>
            {t('close')}
          </Button>
        </div>
      </div>
      {downloadPdf.error && (
        <div className="mb-3 print:hidden">
          <ErrorText>{errorMessage(downloadPdf.error)}</ErrorText>
        </div>
      )}
      {pdfDownloadedName && (
        <div className="mb-3 print:hidden" data-testid="hr-payslip-pdf-notice">
          <Notice>{t('payslipPdfDownloaded', { filename: pdfDownloadedName })}</Notice>
        </div>
      )}
      {printNotice && (
        <div className="mb-3 print:hidden" data-testid="hr-payslip-print-notice">
          <Notice>{t('printPayslipNotice')}</Notice>
        </div>
      )}
      <p className="text-lg font-semibold">{p.employerName}</p>
      <p className="text-sm text-muted-foreground">{t('payslipPeriod', { month: p.month })}</p>
      <p className="mt-2 text-sm">{t('payslipFor', { name: p.employeeName })}</p>
      {p.status === 'draft' && <p className="mt-2 text-xs text-subtle-foreground print:hidden">{t('payslipDraft')}</p>}
      <div className="mt-4">
        <Table>
          <TableBody>
            {line(t('bd.baseWage'), b.pay.baseWage, 'base')}
            {b.pay.allowances.map((a, i) => line(a.label, a.paid, `a${i}`))}
            {b.pay.overtime.map((o, i) => line(t('bd.overtime', { kind: t(`dayKind.${o.dayKind}`), hours: o.hours }), o.pay, `o${i}`))}
            {b.pay.nightWork && line(t('bd.night', { hours: b.pay.nightWork.hours }), b.pay.nightWork.pay, 'night')}
            {line(t('bd.bonus'), bonusAmount, 'bonus')}
            {money(retroPayAmount).greaterThan(0) && line(t('bd.retroPay'), retroPayAmount, 'retroPay', 'hr-payslip-retro-pay')}
            {money(kpiCommissionAmount).greaterThan(0) && line(t('bd.kpiCommission'), kpiCommissionAmount, 'kpiCommission', 'hr-payslip-kpi-commission')}
            {!isGlobalPayslip && b.pay.sicknessBhxhReduction && b.pay.sicknessBhxhReduction !== '0' && line(t('bd.sicknessBhxhReduction'), b.pay.sicknessBhxhReduction, 'sicknessBhxh')}
            {!isGlobalPayslip && b.pay.maternityBhxhReduction && b.pay.maternityBhxhReduction !== '0' && line(t('bd.maternityBhxhReduction'), b.pay.maternityBhxhReduction, 'maternityBhxh')}
            {line(t('gross'), p.figures.gross, 'gross')}
            {!isGlobalPayslip && b.insurance.funds.map((fund) => line(t(`fund.${fund.fund}`), fund.employee, fund.fund))}
            {line(isGlobalPayslip ? t('bd.withholdingTax') : t('bd.pit'), p.figures.pit, 'pit')}
            {line(t('bd.advance'), b.deductions.advance, 'advance')}
            {line(t('bd.damage'), b.deductions.damage, 'damage')}
            {line(t('bd.other'), b.deductions.other, 'other')}
            {money(reimbursementAmount).greaterThan(0) && line(t('bd.expenseReimbursement'), reimbursementAmount, 'expenseReimbursement', 'hr-payslip-expense-reimbursement')}
            <TableRow className="border-t font-semibold">
              <TableCell>{t('net')}</TableCell>
              <TableCell className={NUM}>{f.money(p.figures.net, currency)}</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>
      {!isGlobalPayslip && b.tax.mode === 'non_resident_flat' && <p className="mt-2 text-xs text-muted-foreground">{t('bd.taxModeNonResident')}</p>}
      {!isGlobalPayslip && b.insurance.suspended === 'sickness_leave' && <p className="mt-1 text-xs text-muted-foreground">{t('bd.insuranceSuspendedSickness')}</p>}
      {!isGlobalPayslip && b.insurance.suspended === 'maternity_leave' && <p className="mt-1 text-xs text-muted-foreground">{t('bd.insuranceSuspendedMaternity')}</p>}
      {!isGlobalPayslip && <ExplainPayslip lineId={lineId} />}
    </Card>
  );
}

function BlockingRules({ rules }: { rules: readonly HrRuleView[] }) {
  const t = useTranslations('hrPayroll');
  return (
    <Card padding="md" className="mb-4 block border-destructive/30 bg-destructive/10" role="alert" data-testid="hr-blocking">
      <h2 className="text-sm font-medium text-foreground">{t('blockingTitle', { count: String(rules.length) })}</h2>
      <p className="mt-1 text-xs text-muted-foreground">{t('blockingHint')}</p>
      <ul className="mt-2 space-y-1 text-xs">
        {rules.map((r) => (
          <li key={r.id}>
            <CodeText>{r.id}</CodeText> <Badge variant="secondary">{t(`confidence.${r.confidence}`)}</Badge> <span className="text-muted-foreground">{r.cite}</span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export type AdjustFundSplit = Record<
  (typeof HR_INSURANCE_FUNDS)[number],
  { employee: string; employer: string }
>;

export function buildAdjustLinePayload(args: {
  gross: string;
  pit: string;
  split: AdjustFundSplit;
  isGlobal: boolean;
  currency: string;
  locale: Locale;
}):
  | {
      valid: true;
      gross: string;
      pit: string;
      employeeInsurance: string;
      employerInsurance: string;
      funds: { fund: (typeof HR_INSURANCE_FUNDS)[number]; employee: string; employer: string }[];
    }
  | { valid: false } {
  const parsedGross = normalizeHrSignedCurrencyInput(args.gross, args.currency, args.locale);
  const parsedPit = normalizeHrSignedCurrencyInput(args.pit, args.currency, args.locale);
  if (!parsedGross || !parsedPit || !signedOk(parsedGross) || !signedOk(parsedPit)) {
    return { valid: false };
  }
  if (args.isGlobal) {
    return {
      valid: true,
      gross: parsedGross,
      pit: parsedPit,
      employeeInsurance: '0',
      employerInsurance: '0',
      funds: [],
    };
  }
  const parsedSplit: {
    fund: (typeof HR_INSURANCE_FUNDS)[number];
    employee: string;
    employer: string;
  }[] = [];
  let empTotal = money(0);
  let erTotal = money(0);
  for (const fund of HR_INSURANCE_FUNDS) {
    const emp = normalizeHrSignedCurrencyInput(args.split[fund].employee, args.currency, args.locale);
    const er = normalizeHrSignedCurrencyInput(args.split[fund].employer, args.currency, args.locale);
    if (!emp || !er || !signedOk(emp) || !signedOk(er)) {
      return { valid: false };
    }
    const empDec = money(emp);
    const erDec = money(er);
    empTotal = empTotal.plus(empDec);
    erTotal = erTotal.plus(erDec);
    if (!empDec.isZero() || !erDec.isZero()) {
      parsedSplit.push({ fund, employee: toMoney(empDec), employer: toMoney(erDec) });
    }
  }
  return {
    valid: true,
    gross: parsedGross,
    pit: parsedPit,
    employeeInsurance: toMoney(empTotal),
    employerInsurance: toMoney(erTotal),
    funds: parsedSplit,
  };
}

function AdjustForm({
  sheet,
  approvedRuns,
  onClose,
  isGlobal = false,
  currency,
}: {
  sheet: HrRunSheet;
  approvedRuns: readonly { id: string; month: string }[];
  onClose: () => void;
  isGlobal?: boolean | undefined;
  currency?: string | undefined;
}) {
  const t = useTranslations('hrPayroll');
  const locale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const activeCurrency = useHrCurrency(currency ?? sheet.run.currency);
  const [runId, setRunId] = useState(approvedRuns[0]?.id ?? '');
  const [employeeId, setEmployeeId] = useState(sheet.lines.find((l) => l.kind === 'pay')?.employeeId ?? '');
  const [note, setNote] = useState('');
  const [gross, setGross] = useState('');
  const [pit, setPit] = useState('0');
  // The insurance of the difference, split across the funds as typed (the employee's part and the employer's part of each): the totals the server checks are the sums of what is typed here.
  const [split, setSplit] = useState<AdjustFundSplit>(() =>
    Object.fromEntries(HR_INSURANCE_FUNDS.map((fund) => [fund, { employee: '0', employer: '0' }])) as AdjustFundSplit,
  );
  const parsed = buildAdjustLinePayload({
    gross,
    pit,
    split,
    isGlobal,
    currency: activeCurrency,
    locale,
  });
  const people = sheet.lines.filter((l) => l.kind === 'pay');
  const save = useMutation({
    mutationFn: () => {
      const payload = buildAdjustLinePayload({
        gross,
        pit,
        split,
        isGlobal,
        currency: activeCurrency,
        locale,
      });
      if (!payload.valid) {
        return Promise.reject(new Error('Invalid adjustment amount'));
      }
      return client.hr.payroll.lines.adjust({
        runId: sheet.run.id,
        adjustsRunId: runId,
        employeeId,
        note: note.trim(),
        gross: payload.gross,
        pit: payload.pit,
        employeeInsurance: payload.employeeInsurance,
        employerInsurance: payload.employerInsurance,
        // A fund left at zero is not sent: the server holds the split of what is typed, each fund once.
        funds: payload.funds,
      });
    },
    onSuccess: async () => {
      await refresh();
      onClose();
    },
  });
  return (
    <Card padding="md" className="mb-4 block" aria-label={t('adjustTitle')} data-testid="hr-adjust-form">
      <h2 className="text-base font-medium">{t('adjustTitle')}</h2>
      <p className="mt-1 text-xs text-subtle-foreground">{t('adjustHint')}</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor="adj-run">{t('adjustRun')}</Label>
          <NativeSelect id="adj-run" value={runId} onChange={(e) => setRunId(e.target.value)}>
            {approvedRuns.map((r) => (
              <NativeSelectOption key={r.id} value={r.id}>
                {r.month}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="adj-employee">{t('employee')}</Label>
          <NativeSelect id="adj-employee" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
            {people.map((l) => (
              <NativeSelectOption key={l.employeeId} value={l.employeeId}>
                {l.employeeName}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="adj-gross">{t('adjustGross')}</Label>
          <Input id="adj-gross" value={gross} inputMode="decimal" onChange={(e) => setGross(sanitizeHrSignedMoneyInput(e.target.value))} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="adj-pit">{t('adjustPit')}</Label>
          <Input id="adj-pit" value={pit} inputMode="decimal" onChange={(e) => setPit(sanitizeHrSignedMoneyInput(e.target.value))} />
        </div>
        {!isGlobal && (
          <fieldset className="space-y-2 sm:col-span-3" data-testid="hr-adjust-funds">
            <legend className="text-sm font-medium">{t('adjustFunds')}</legend>
            <p className="text-xs text-subtle-foreground">{t('adjustFundsHint')}</p>
            {HR_INSURANCE_FUNDS.map((fund) => (
              <div key={fund} className="grid items-end gap-2 sm:grid-cols-[1fr_10rem_10rem]">
                <span className="text-sm">{t(`fund.${fund}`)}</span>
                <div className="space-y-1">
                  <Label htmlFor={`adj-${fund}-employee`} className="text-xs">
                    {t('adjustFundEmployee')}
                  </Label>
                  <Input id={`adj-${fund}-employee`} value={split[fund].employee} inputMode="decimal" onChange={(e) => setSplit({ ...split, [fund]: { ...split[fund], employee: sanitizeHrSignedMoneyInput(e.target.value) } })} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`adj-${fund}-employer`} className="text-xs">
                    {t('adjustFundEmployer')}
                  </Label>
                  <Input id={`adj-${fund}-employer`} value={split[fund].employer} inputMode="decimal" onChange={(e) => setSplit({ ...split, [fund]: { ...split[fund], employer: sanitizeHrSignedMoneyInput(e.target.value) } })} />
                </div>
              </div>
            ))}
            <p className="text-xs text-muted-foreground" data-testid="hr-adjust-funds-total">
              {t('adjustFundsTotal', {
                employee: parsed.valid ? parsed.employeeInsurance : '0',
                employer: parsed.valid ? parsed.employerInsurance : '0',
              })}
            </p>
          </fieldset>
        )}
        <div className="space-y-1 sm:col-span-3">
          <Label htmlFor="adj-note">{t('adjustNote')}</Label>
          <Input id="adj-note" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
        </div>
      </div>
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      <div className="mt-3 flex gap-2">
        <Button loading={save.isPending} disabled={runId === '' || employeeId === '' || note.trim() === '' || !parsed.valid} onClick={() => save.mutate()} data-testid="hr-adjust-save">
          {t('adjustSave')}
        </Button>
        <Button variant="ghost" onClick={onClose}>
          {t('cancel')}
        </Button>
      </div>
    </Card>
  );
}

// The posting and the payments of an approved month (#2532), asked for from the month itself: the posting first (one entry for the whole month, built by the server from the frozen run), then
// the net pay and each remittance once it is posted. Each is a proposal that an owner or an admin approves in the Inbox with a fresh second factor; nothing here posts, and Ludy never makes a
// transfer: a payment voucher records one that was made. The card reads where each step stands (finance, from the books and the open proposals: no name, no amount) and offers only the next step.
function SettlementPayment({ runId, kind, step, canAsk }: { runId: string; kind: (typeof PAYROLL_PAYMENT_KINDS)[number]; step: { status: 'none' | 'pending' | 'recorded'; proposalId: string | null }; canAsk: boolean }) {
  const t = useTranslations('hrPayroll');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const accounts = useQuery(orpc.accounts.list.queryOptions());
  const [open, setOpen] = useState(false);
  const [type, setType] = useState<'cash_payment' | 'bank_debit'>('bank_debit');
  const [date, setDate] = useState(() => vietnamToday());
  const [account, setAccount] = useState('');
  // One key per request, renewed once it succeeds: a retry returns the same proposal, but a new request after the approver rejected the first one must not replay it.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const choices = cashAccountChoices(accounts.data ?? [], type);
  const cash = choices.some((a) => a.code === account) ? account : (choices[0]?.code ?? '');
  const ask = useMutation({
    mutationFn: () => client.inbox.request({ command: 'finance.payroll_payment.record', idempotencyKey, input: { runId, kind, type, date, cashAccount: cash } }),
    onSuccess: () => {
      setOpen(false);
      setIdempotencyKey(crypto.randomUUID());
    },
    onSettled: () => void queryClient.invalidateQueries(),
  });
  return (
    <li className="py-3" data-testid={`hr-settle-pay-${kind}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm font-medium">{t(`payKind.${kind}`)}</span>
        {step.status === 'recorded' && <Badge variant="outline" data-testid={`hr-settle-pay-${kind}-state`}>{t('payRecorded')}</Badge>}
        {step.status === 'pending' && step.proposalId && (
          <Link to="/$slug/inbox/$id" params={{ slug, id: step.proposalId }} className="text-sm text-link underline max-md:inline-flex max-md:min-h-11 max-md:items-center" data-testid={`hr-settle-pay-${kind}-state`}>
            {t('payPending')}
          </Link>
        )}
        {step.status === 'none' && canAsk && !open && (
          <Button variant="outline" size="sm" onClick={() => setOpen(true)} data-testid={`hr-settle-pay-${kind}-open`}>
            {t('payAsk')}
          </Button>
        )}
      </div>
      {step.status === 'none' && canAsk && accounts.error && (
        <div className="mt-2">
          <LoadError error={accounts.error} refetch={accounts.refetch} isFetching={accounts.isFetching} />
        </div>
      )}
      {step.status === 'none' && canAsk && open && (
        <form
          className="mt-3 flex flex-wrap items-end gap-3"
          data-testid={`hr-settle-pay-${kind}-form`}
          onSubmit={(e) => {
            e.preventDefault();
            if (cash !== '' && date !== '' && !ask.isPending) ask.mutate();
          }}
        >
          <div className="space-y-1">
            <Label htmlFor={`pay-type-${kind}`}>{t('payType')}</Label>
            <NativeSelect id={`pay-type-${kind}`} value={type} onChange={(e) => setType(e.target.value as 'cash_payment' | 'bank_debit')}>
              <NativeSelectOption value="bank_debit">{t('payTypeBank')}</NativeSelectOption>
              <NativeSelectOption value="cash_payment">{t('payTypeCash')}</NativeSelectOption>
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`pay-account-${kind}`}>{t('payAccount')}</Label>
            <NativeSelect id={`pay-account-${kind}`} value={cash} onChange={(e) => setAccount(e.target.value)}>
              {choices.map((a) => (
                <NativeSelectOption key={a.code} value={a.code}>
                  {a.code} {a.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`pay-date-${kind}`}>{t('payDate')}</Label>
            <Input id={`pay-date-${kind}`} type="date" className="w-44" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          <Button type="submit" size="sm" loading={ask.isPending} disabled={cash === '' || date === ''} data-testid={`hr-settle-pay-${kind}-submit`}>
            {t('paySubmit')}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
            {t('payCancel')}
          </Button>
        </form>
      )}
      {ask.error && <ErrorText>{errorMessage(ask.error)}</ErrorText>}
    </li>
  );
}

export function Settlement({ runId, isGlobal = false }: { runId: string; isGlobal?: boolean | undefined }) {
  const t = useTranslations('hrPayroll');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const state = useQuery(orpc.hr.payroll.settlement.queryOptions({ input: { runId } }));
  // One key per request, renewed once it succeeds (see SettlementPayment).
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const post = useMutation({
    mutationFn: () => client.inbox.request({ command: 'finance.payroll_posting.record', idempotencyKey, input: { runId } }),
    onSuccess: () => setIdempotencyKey(crypto.randomUUID()),
    onSettled: () => void queryClient.invalidateQueries(),
  });
  const s = state.data;
  const visiblePaymentKinds = isGlobal
    ? PAYROLL_PAYMENT_KINDS.filter((kind) => kind === 'net_pay' || kind === 'tax')
    : PAYROLL_PAYMENT_KINDS;
  return (
    <Card id="hr-payroll-settlement" tabIndex={-1} padding="md" className="mt-6 block outline-none print:hidden" aria-label={t('settleTitle')} data-testid="hr-settlement">
      <h3 className="mb-1 text-sm font-semibold">{t('settleTitle')}</h3>
      <p className="mb-3 text-sm text-muted-foreground">{t('settleHint')}</p>
      {state.error && <ErrorText>{errorMessage(state.error)}</ErrorText>}
      {s && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2" data-testid="hr-settle-posting">
            <span className="text-sm font-medium">{t('settlePosting')}</span>
            {s.posting.status === 'posted' && <Badge variant="outline" data-testid="hr-settle-posting-state">{t('settlePosted')}</Badge>}
            {s.posting.status === 'reversed' && <Badge variant="outline" data-testid="hr-settle-posting-state">{t('settleReversed')}</Badge>}
            {s.posting.status === 'pending' && s.posting.proposalId && (
              <Link to="/$slug/inbox/$id" params={{ slug, id: s.posting.proposalId }} className="text-sm text-link underline max-md:inline-flex max-md:min-h-11 max-md:items-center" data-testid="hr-settle-posting-state">
                {t('settlePending')}
              </Link>
            )}
            {(s.posting.status === 'none' || s.posting.status === 'reversed') && (
              <Button variant="outline" size="sm" loading={post.isPending} onClick={() => post.mutate()} data-testid="hr-settle-post">
                {t('settlePost')}
              </Button>
            )}
          </div>
          {post.error && <ErrorText>{errorMessage(post.error)}</ErrorText>}
          {s.posting.status === 'reversed' && <p className="mt-2 text-sm text-muted-foreground">{t('settleReversedNote')}</p>}
          {s.posting.status === 'posted' || visiblePaymentKinds.some((k) => s.payments[k].status !== 'none') ? (
            <ul className="mt-3 divide-y border-t" data-testid="hr-settle-payments">
              {visiblePaymentKinds.map((kind) => (
                <SettlementPayment key={kind} runId={runId} kind={kind} step={s.payments[kind]} canAsk={s.posting.status === 'posted'} />
              ))}
            </ul>
          ) : (
            s.posting.status !== 'reversed' && <p className="mt-2 text-sm text-muted-foreground">{t('settlePayAfterPosting')}</p>
          )}
        </>
      )}
    </Card>
  );
}

const REASON_BADGE_VARIANT: Record<HrPayrollDiffReason, 'success' | 'destructive' | 'brand' | 'warning' | 'secondary' | 'outline'> = {
  new_hire: 'success',
  terminated: 'destructive',
  salary_change: 'brand',
  leave_change: 'warning',
  allowance_change: 'secondary',
  deduction_change: 'outline',
  retro_pay: 'brand',
  offset_deduction: 'warning',
  expense_reimbursement: 'secondary',
};

export function formatSignedMoney(f: { money: Money }, value: string, currency?: string): string {
  const d = money(value);
  if (d.isZero()) return f.money('0', currency);
  const formatted = f.money(value, currency);
  return d.greaterThan(0) ? `+${formatted}` : formatted;
}

function formatHeadcountDelta(delta: number): string {
  return delta > 0 ? `+${delta}` : String(delta);
}

export function localDiffSummary(
  diff: HrPayrollPreviewDiff,
  f: { money: Money },
  locale: string,
  currency?: string,
): string {
  if (diff.prior === null) {
    const baseReimb = !money(diff.totals.expenseReimbursement).isZero()
      ? locale === 'en'
        ? `, non-taxable trip reimbursement ${f.money(diff.totals.expenseReimbursement, currency)}`
        : `, hoàn chi công tác không chịu thuế ${f.money(diff.totals.expenseReimbursement, currency)}`
      : '';
    return locale === 'en'
      ? `Baseline period (${diff.current.headcount} people): employer cost ${f.money(diff.totals.employerCost, currency)}, net pay ${f.money(diff.totals.net, currency)}${baseReimb}.`
      : `Kỳ đầu tiên (${diff.current.headcount} người): tổng chi phí công ty ${f.money(diff.totals.employerCost, currency)}, thực nhận ${f.money(diff.totals.net, currency)}${baseReimb}.`;
  }
  const changed = diff.rows.filter((r) => r.changed);
  if (
    changed.length === 0 &&
    diff.deltas.headcountDelta === 0 &&
    money(diff.deltas.employerCostDelta).isZero() &&
    money(diff.deltas.expenseReimbursementDelta).isZero() &&
    money(diff.deltas.netDelta).isZero()
  ) {
    return locale === 'en'
      ? 'No payroll fluctuations compared with the prior finalized run.'
      : 'Không có biến động so với kỳ lương đã duyệt gần nhất.';
  }
  const reimbDeltaNote = !money(diff.deltas.expenseReimbursementDelta).isZero()
    ? locale === 'en'
      ? `, non-taxable trip reimbursement ${formatSignedMoney(f, diff.deltas.expenseReimbursementDelta, currency)}`
      : `, hoàn chi công tác không chịu thuế ${formatSignedMoney(f, diff.deltas.expenseReimbursementDelta, currency)}`
    : '';
  const movers = changed
    .slice(0, 2)
    .map((r) => r.employeeName)
    .join(', ');
  return locale === 'en'
    ? `Employer cost ${formatSignedMoney(f, diff.deltas.employerCostDelta, currency)}, net pay ${formatSignedMoney(f, diff.deltas.netDelta, currency)}${reimbDeltaNote}${movers ? `; top movers: ${movers}` : ''}.`
    : `Tổng chi phí công ty ${formatSignedMoney(f, diff.deltas.employerCostDelta, currency)}, thực nhận ${formatSignedMoney(f, diff.deltas.netDelta, currency)}${reimbDeltaNote}${movers ? `; biến động chính: ${movers}` : ''}.`;
}

export function PayrollDiffNarration({
  answer,
  fallback,
}: {
  answer: HrPayrollDiffExplained;
  fallback: string;
}) {
  const t = useTranslations('hrPayroll');
  if (answer.ai === 'used' && answer.text !== null) {
    return (
      <div className="mt-2 rounded-md border border-border bg-muted/30 p-3 text-sm" data-testid="hr-diff-narration">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="proposal" data-testid="hr-diff-ai-state">
            {t('diff.aiBadge')}
          </Badge>
          <span>{answer.text}</span>
        </div>
      </div>
    );
  }
  const fallbackState = answer.ai === 'used' ? 'failed' : answer.ai;
  return (
    <div className="mt-2 rounded-md border border-border bg-muted/30 p-3 text-sm" data-testid="hr-diff-narration">
      <div className="space-y-1">
        <p className="text-xs text-muted-foreground" data-testid="hr-diff-ai-state">
          {t(`diff.aiStates.${fallbackState}`)}
        </p>
        <p>{answer.deterministicText !== '' ? answer.deterministicText : fallback}</p>
      </div>
    </div>
  );
}

function PayrollDiffExplainArea({
  diff,
  askInput,
  currency,
}: {
  diff: HrPayrollPreviewDiff;
  askInput: { runId?: string; month?: string; legalEntityId?: string };
  currency?: string | undefined;
}) {
  const t = useTranslations('hrPayroll');
  const f = useFormat();
  const locale = useLocale();
  const explain = useMutation({
    mutationFn: () =>
      client.hr.payroll.coworker.explainDiff({
        ...askInput,
        lang: locale === 'en' ? 'en' : 'vi',
      }),
  });
  const answer = explain.data;
  const fallback = localDiffSummary(diff, f, locale, currency);
  return (
    <div className="mb-4">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="outline"
          size="sm"
          className="max-md:min-h-11"
          loading={explain.isPending}
          onClick={() => explain.mutate()}
          data-testid="hr-diff-explain-btn"
        >
          {t('diff.askAi')}
        </Button>
      </div>
      {explain.error && <ErrorText>{errorMessage(explain.error)}</ErrorText>}
      {answer && <PayrollDiffNarration answer={answer} fallback={fallback} />}
    </div>
  );
}

// Continuous payroll fluctuation preview and What-Changed diff before lock (#4445, Stage 5E):
// compares the draft run, finalized run, or projected snapshot from active employments and approved leave
// against the immediately preceding finalized run of the same legal entity. Read-only, works 100% with AI off.
export function PayrollDiffPanel({
  runId,
  month,
  legalEntityId,
  currency,
  headingLevel = 'h2',
}: {
  runId?: string;
  month?: string;
  legalEntityId?: string;
  currency?: string | undefined;
  headingLevel?: 'h2' | 'h3';
}) {
  const t = useTranslations('hrPayroll');
  const f = useFormat();
  const [showUnchanged, setShowUnchanged] = useState(false);

  const queryInput =
    runId !== undefined
      ? { runId, includeUnchanged: true }
      : {
          ...(month !== undefined ? { month } : {}),
          ...(legalEntityId !== undefined ? { legalEntityId } : {}),
          includeUnchanged: true,
        };
  const q = useQuery({ ...orpc.hr.payroll.previewDiff.queryOptions({ input: queryInput }), ...ONCE });

  if (q.isPending) {
    return (
      <div className="mb-6" data-testid="hr-diff-panel">
        <TableSkeleton columns={5} />
      </div>
    );
  }
  if (q.error) {
    return (
      <Card padding="md" className="mb-6 block" aria-label={t('diff.title')} data-testid="hr-diff-panel">
        <ErrorText>{errorMessage(q.error)}</ErrorText>
      </Card>
    );
  }

  const diff = q.data;
  const visibleRows = showUnchanged ? diff.rows : diff.rows.filter((r) => r.changed);
  const explainInput =
    runId !== undefined
      ? { runId }
      : {
          ...(month !== undefined ? { month } : {}),
          ...(legalEntityId !== undefined ? { legalEntityId } : {}),
        };
  const explainKey = `${diff.mode}:${diff.legalEntityId}:${diff.month}:${diff.totals.gross}:${diff.totals.expenseReimbursement}:${diff.totals.employerCost}:${diff.totals.net}:${diff.current.headcount}:${diff.rows.filter((r) => r.changed).length}`;
  const hasReimbursement =
    !money(diff.totals.expenseReimbursement).isZero() ||
    !money(diff.deltas.expenseReimbursementDelta).isZero();

  const kpis = [
    {
      key: 'headcount',
      label: t('diff.kpi.headcount'),
      value: String(diff.totals.headcount),
      delta: t('diff.deltaCount', { count: formatHeadcountDelta(diff.deltas.headcountDelta) }),
    },
    {
      key: 'gross',
      label: t('diff.kpi.gross'),
      value: f.money(diff.totals.gross, currency),
      delta: formatSignedMoney(f, diff.deltas.grossDelta, currency),
    },
    {
      key: 'deductions',
      label: t('diff.kpi.deductions'),
      value: f.money(diff.totals.employeeDeductions, currency),
      delta: formatSignedMoney(f, diff.deltas.employeeDeductionDelta, currency),
    },
    ...(hasReimbursement
      ? [
          {
            key: 'expenseReimbursement',
            label: t('diff.kpi.expenseReimbursement'),
            value: f.money(diff.totals.expenseReimbursement, currency),
            delta: formatSignedMoney(f, diff.deltas.expenseReimbursementDelta, currency),
          },
        ]
      : []),
    {
      key: 'net',
      label: t('diff.kpi.net'),
      value: f.money(diff.totals.net, currency),
      delta: formatSignedMoney(f, diff.deltas.netDelta, currency),
    },
    {
      key: 'employerCost',
      label: t('diff.kpi.employerCost'),
      value: f.money(diff.totals.employerCost, currency),
      delta: formatSignedMoney(f, diff.deltas.employerCostDelta, currency),
    },
  ];

  const Heading = headingLevel;
  return (
    <Card padding="md" className="mb-6 block" aria-label={t('diff.title')} data-testid="hr-diff-panel">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <Heading className="text-base font-semibold">{t('diff.title')}</Heading>
            <Badge variant={diff.mode === 'finalized_run' ? 'brand' : 'secondary'} data-testid="hr-diff-mode">
              {t(`diff.modes.${diff.mode}`, { month: diff.month })}
            </Badge>
          </div>
          <p className="mt-1 text-xs text-muted-foreground" data-testid="hr-diff-baseline">
            {diff.prior
              ? t('diff.compareWith', { month: diff.prior.month, status: t(`status.${diff.prior.status ?? 'approved'}`) })
              : t('diff.noPrior')}
          </p>
        </div>
        {diff.unchangedCount > 0 && (
          <Button
            variant="ghost"
            size="sm"
            className="max-md:min-h-11"
            onClick={() => setShowUnchanged((v) => !v)}
            data-testid="hr-diff-toggle-unchanged"
          >
            {showUnchanged ? t('diff.hideUnchanged', { count: diff.unchangedCount }) : t('diff.showUnchanged', { count: diff.unchangedCount })}
          </Button>
        )}
      </div>

      <PayrollDiffExplainArea key={explainKey} diff={diff} askInput={explainInput} currency={currency} />

      <div
        className={`mb-4 grid gap-3 sm:grid-cols-2 ${hasReimbursement ? 'lg:grid-cols-6' : 'lg:grid-cols-5'}`}
        data-testid="hr-diff-kpi"
      >
        {kpis.map((item) => (
          <div key={item.key} className="rounded-md bg-muted/30 p-3" data-testid={`hr-diff-kpi-${item.key}`}>
            <p className="text-xs text-muted-foreground">{item.label}</p>
            <p className="mt-1 text-base font-semibold"><MoneyText>{item.value}</MoneyText></p>
            <p className="mt-0.5 text-xs text-muted-foreground"><MoneyText>{item.delta}</MoneyText></p>
          </div>
        ))}
      </div>

      {visibleRows.length === 0 ? (
        <Empty title={t('diff.emptyChanged')} hint={t('diff.emptyHint')} />
      ) : (
        <Table
          stickyFirstCol
          container={{ tabIndex: 0, role: 'group', 'aria-label': t('diff.title') }}
          className="[&_td]:whitespace-normal"
          data-testid="hr-diff-table"
        >
          <TableHeader className="bg-muted [&_th]:bg-muted [&_th]:shadow-[inset_0_-1px_0_var(--color-border)] [&_tr]:border-b-0">
            <TableRow>
              <TableHead scope="col">{t('diff.colEmployee')}</TableHead>
              <TableHead scope="col">{t('diff.colReasons')}</TableHead>
              <TableHead scope="col" className="text-right">{t('diff.colPriorNet')}</TableHead>
              <TableHead scope="col" className="text-right">{t('diff.colCurrentNet')}</TableHead>
              <TableHead scope="col" className="text-right">{t('diff.colNetDelta')}</TableHead>
              <TableHead scope="col" className="text-right">{t('diff.colGrossDelta')}</TableHead>
              <TableHead scope="col" className="text-right">{t('diff.colDeductionDelta')}</TableHead>
              <TableHead scope="col" className="text-right">{t('diff.colEmployerCostDelta')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {visibleRows.map((row) => (
              <TableRow key={row.employeeId} data-testid="hr-diff-row">
                <TableCell className="font-medium">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span>{row.employeeName}</span>
                    {row.hasRefused && <Badge variant="destructive">{t('diff.refusedTag')}</Badge>}
                    {!row.hasRefused && row.hasFlags && <Badge variant="warning">{t('diff.flaggedTag')}</Badge>}
                  </div>
                </TableCell>
                <TableCell>
                  <div className="flex flex-wrap gap-1">
                    {row.reasons.map((reason) => (
                      <Badge key={reason} variant={REASON_BADGE_VARIANT[reason]}>
                        {t(`diff.reasons.${reason}`)}
                      </Badge>
                    ))}
                  </div>
                </TableCell>
                <TableCell className={`${NUM} whitespace-nowrap`}>{row.prior ? f.money(row.prior.net, currency) : '-'}</TableCell>
                <TableCell className={`${NUM} whitespace-nowrap`}>{row.current ? f.money(row.current.net, currency) : '-'}</TableCell>
                <TableCell className={`${NUM} whitespace-nowrap font-medium`}>{formatSignedMoney(f, row.netDelta, currency)}</TableCell>
                <TableCell className={`${NUM} whitespace-nowrap`}>{formatSignedMoney(f, row.grossDelta, currency)}</TableCell>
                <TableCell className={`${NUM} whitespace-nowrap`}>{formatSignedMoney(f, row.employeeDeductionDelta, currency)}</TableCell>
                <TableCell className={`${NUM} whitespace-nowrap`}>{formatSignedMoney(f, row.employerCostDelta, currency)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
          <TableFooter className={`${TOTAL_RULE} [&_tr]:hover:bg-transparent`}>
            <TableRow>
              <TableCell colSpan={2}>{t('diff.totalRow', { count: diff.totals.headcount })}</TableCell>
              <TableCell className={`${NUM} whitespace-nowrap`}>{diff.priorTotals ? f.money(diff.priorTotals.net, currency) : f.money('0', currency)}</TableCell>
              <TableCell className={`${NUM} whitespace-nowrap`}>{f.money(diff.totals.net, currency)}</TableCell>
              <TableCell className={`${NUM} whitespace-nowrap font-semibold`}>{formatSignedMoney(f, diff.deltas.netDelta, currency)}</TableCell>
              <TableCell className={`${NUM} whitespace-nowrap`}>{formatSignedMoney(f, diff.deltas.grossDelta, currency)}</TableCell>
              <TableCell className={`${NUM} whitespace-nowrap`}>{formatSignedMoney(f, diff.deltas.employeeDeductionDelta, currency)}</TableCell>
              <TableCell className={`${NUM} whitespace-nowrap`}>{formatSignedMoney(f, diff.deltas.employerCostDelta, currency)}</TableCell>
            </TableRow>
          </TableFooter>
        </Table>
      )}
    </Card>
  );
}

export function Sheet({
  runId,
  approvedRuns,
  onBack,
  orgSlug: orgSlugProp,
  pendingAnchor,
  onAnchorHandled,
  isOwnerOrAdmin = false,
  isGlobalOrg = false,
  orgCurrency: orgCurrencyProp,
  onOpenDeductionRules,
}: {
  runId: string;
  approvedRuns: readonly { id: string; month: string }[];
  onBack: () => void;
  orgSlug?: string | undefined;
  pendingAnchor?: string | null | undefined;
  onAnchorHandled?: (() => void) | undefined;
  isOwnerOrAdmin?: boolean | undefined;
  isGlobalOrg?: boolean | undefined;
  orgCurrency?: string | undefined;
  onOpenDeductionRules?: (() => void) | undefined;
}) {
  const t = useTranslations('hrPayroll');
  const f = useFormat();
  const contextCurrency = useHrCurrency(orgCurrencyProp);
  const orgSlug = orgSlugProp ?? '';
  const q = useQuery({ ...orpc.hr.payroll.runs.sheet.queryOptions({ input: { runId } }), ...ONCE });
  const [editing, setEditing] = useState<string | null>(null);
  const [shown, setShown] = useState<string | null>(null);
  const [payslip, setPayslip] = useState<string | null>(null);
  const [adjusting, setAdjusting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [thirteenthOpen, setThirteenthOpen] = useState(false);
  const [accept, setAccept] = useState(false);
  const [days, setDays] = useState('');
  const [lineSearch, setLineSearch] = useState('');
  const deferredLineSearch = useDeferredValue(lineSearch);
  const [lineFlagFilter, setLineFlagFilter] = useState<'all' | 'flagged'>('all');
  const [stage6bSkippedCount, setStage6bSkippedCount] = useState(0);
  const recalc = useMutation({
    mutationFn: () => client.hr.payroll.runs.recalculate({ runId, ...(days !== '' ? { workingDays: days } : {}) }),
    onSuccess: async (res) => {
      setStage6bSkippedCount(res?.skippedManualOverrideLines ?? 0);
      await refresh();
    },
  });
  const approve = useMutation({
    mutationFn: (fingerprint: string) => client.hr.payroll.runs.approve({ runId, fingerprint, acceptFlags: accept }),
    onSuccess: refresh,
  });
  const syncLeave = useMutation({
    mutationFn: () => client.hr.payroll.runs.syncLeave({ runId }),
    onMutate: () => setEditing(null),
    onSuccess: async () => {
      setAccept(false);
      setEditing(null);
      await refresh();
    },
  });
  const syncOvertime = useMutation({
    mutationFn: () => client.hr.payroll.runs.syncOvertime({ runId }),
    onMutate: () => setEditing(null),
    onSuccess: async () => {
      setAccept(false);
      setEditing(null);
      await refresh();
    },
  });
  const syncStage6b = useMutation({
    mutationFn: (resetManualOverridesForLineId?: string) =>
      client.hr.payroll.runs.syncStage6b({
        runId,
        ...(resetManualOverridesForLineId ? { resetManualOverridesForLineId } : {}),
      }),
    onMutate: () => setEditing(null),
    onSuccess: async (res) => {
      setStage6bSkippedCount(res?.skippedManualOverrideLines ?? 0);
      setAccept(false);
      setEditing(null);
      await refresh();
    },
  });
  const syncStage8c = useMutation({
    mutationFn: () => client.hr.payroll.runs.syncStage8c({ runId }),
    onMutate: () => setEditing(null),
    onSuccess: async () => {
      setAccept(false);
      setEditing(null);
      await refresh();
    },
  });
  const anchorRafRef = useRef<number | null>(null);
  const anchorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (anchorRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(anchorRafRef.current);
      }
      if (anchorTimerRef.current !== null) {
        clearTimeout(anchorTimerRef.current);
      }
    };
  }, []);
  useEffect(() => {
    if (!pendingAnchor || q.isPending || q.error || !q.data || typeof document === 'undefined') return;
    const anchorId = pendingAnchor;
    if (anchorRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(anchorRafRef.current);
      anchorRafRef.current = null;
    }
    if (anchorTimerRef.current !== null) {
      clearTimeout(anchorTimerRef.current);
      anchorTimerRef.current = null;
    }
    const run = () => {
      anchorRafRef.current = null;
      anchorTimerRef.current = null;
      const target = document.getElementById(anchorId) ?? document.getElementById('hr-payroll-sheet');
      scrollAndHighlightTarget(target, { focus: true });
      onAnchorHandled?.();
    };
    if (typeof requestAnimationFrame === 'function') {
      anchorRafRef.current = requestAnimationFrame(run);
    } else {
      anchorTimerRef.current = setTimeout(run, 0);
    }
  }, [onAnchorHandled, pendingAnchor, q.data, q.error, q.isPending]);
  if (q.isPending) {
    return (
      <div id="hr-payroll-sheet" tabIndex={-1} className="outline-none">
        <TableSkeleton columns={7} />
      </div>
    );
  }
  if (q.error) {
    return (
      <div id="hr-payroll-sheet" tabIndex={-1} className="outline-none">
        <LoadError error={q.error} refetch={q.refetch} isFetching={q.isFetching} />
      </div>
    );
  }
  const s = q.data;
  const draft = s.run.status === 'draft';
  const isGlobalRun =
    s.run.localizationPack !== undefined ? s.run.localizationPack === 'global' : isGlobalOrg;
  const runCurrency = normalizeHrCurrency(s.run.currency ?? contextCurrency);
  const hasPayLines = s.lines.some((l) => l.kind === 'pay');
  const flagged = s.lines.some((l) => l.flags.some((x) => x === 'check_minimum_wage' || x === 'check_deduction_cap' || x === 'check_overtime_cap'));
  const payrollStep = !draft
    ? s.run.status === 'approved'
      ? 3
      : 4
    : s.lines.length === 0 || s.blocking.length > 0
      ? 0
      : !s.approvable
        ? 1
        : 2;
  const payrollSteps = [
    { id: 'prepare', label: t('stepper.prepare') },
    { id: 'review', label: t('stepper.review') },
    { id: 'approve', label: t('stepper.approve') },
    { id: 'settle', label: t('stepper.settle') },
  ] as const;
  const normalizedLineSearch = deferredLineSearch.trim().toLowerCase();
  const filteredLines = s.lines.filter((l) => {
    // Keep any actively edited line mounted so filtering never discards unsaved draft edits.
    if (l.id === editing) return true;
    if (lineFlagFilter === 'flagged' && l.flags.length === 0) return false;
    if (normalizedLineSearch !== '' && !l.employeeName.toLowerCase().includes(normalizedLineSearch)) return false;
    return true;
  });
  const hasLineFilters = lineSearch.trim() !== '' || lineFlagFilter !== 'all';
  return (
    <div id="hr-payroll-sheet" tabIndex={-1} className="outline-none">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold" data-testid="hr-sheet-title">
            {t('sheetTitle', { month: s.run.month })}{' '}
            <Badge variant={draft ? 'secondary' : 'brand'}>{t(`status.${s.run.status}`)}</Badge>
            {(isGlobalRun || runCurrency !== 'VND') && (
              <Badge variant="outline" className="ml-2" data-testid="hr-run-currency-badge">
                {runCurrency}
              </Badge>
            )}
          </h2>
          <p className="text-sm text-muted-foreground">{t('sheetMeta', { employer: s.run.employerName, days: s.run.workingDays })}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isGlobalRun && isOwnerOrAdmin && onOpenDeductionRules && (
            <Button
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              onClick={onOpenDeductionRules}
              data-testid="hr-sheet-global-deduction-rules"
            >
              {t('globalDeductionRulesBtn')}
            </Button>
          )}
          {draft && hasPayLines && (
            <>
              <Button
                variant="outline"
                size="sm"
                loading={syncLeave.isPending}
                disabled={editing !== null}
                onClick={() => syncLeave.mutate()}
                data-testid="hr-sync-leave"
              >
                {t('syncLeave')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                loading={syncOvertime.isPending}
                disabled={editing !== null || approve.isPending}
                onClick={() => syncOvertime.mutate()}
                data-testid="hr-sync-overtime"
              >
                {t('syncOvertime')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="max-md:min-h-11"
                loading={syncStage6b.isPending && syncStage6b.variables === undefined}
                disabled={editing !== null || approve.isPending || syncStage6b.isPending}
                onClick={() => syncStage6b.mutate(undefined)}
                data-testid="hr-sync-stage6b"
              >
                {t('syncStage6b')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="max-md:min-h-11"
                loading={syncStage8c.isPending}
                disabled={editing !== null || approve.isPending || syncStage8c.isPending}
                onClick={() => syncStage8c.mutate()}
                data-testid="hr-sync-stage8c"
              >
                {t('syncStage8c')}
              </Button>
              {!isGlobalRun && (
                <Button variant="outline" size="sm" onClick={() => setThirteenthOpen((v) => !v)} data-testid="hr-13th-month-toggle">
                  {t('thirteenthMonth.toggle')}
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => setImporting((v) => !v)} data-testid="hr-timekeeping-toggle">
                {t('timekeeping.toggle')}
              </Button>
            </>
          )}
          <Button variant="ghost" onClick={onBack}>
            {t('back')}
          </Button>
        </div>
      </div>
      <Card className="mb-4 block min-w-0 max-w-full overflow-hidden px-4 py-2.5 print:hidden">
        <Stepper
          steps={payrollSteps}
          currentStep={payrollStep}
          ariaLabel={t('stepper.ariaLabel')}
          className="max-w-full [&_ol]:max-md:min-w-0 [&_ol]:max-md:flex-wrap"
          data-testid="hr-payroll-stepper"
        />
      </Card>
      {s.blocking.length > 0 && <BlockingRules rules={s.blocking} />}
      {isGlobalRun && (
        <HrGlobalPayrollClosePanel
          id="hr-global-payroll-close"
          runId={runId}
          month={s.run.month}
          runStatus={s.run.status}
          currency={runCurrency}
          orgSlug={orgSlug}
          isOwnerOrAdmin={isOwnerOrAdmin}
          lines={s.lines.map((l) => ({
            id: l.id,
            employeeName: l.employeeName,
            kind: l.kind,
            status: l.status,
            net: l.figures?.net ?? null,
          }))}
          onOpenDeductionRules={onOpenDeductionRules}
        />
      )}
      {draft && !isGlobalRun && s.lines.length > 0 && <MonthCoworker runId={runId} />}
      <PayrollDiffPanel runId={runId} currency={runCurrency} headingLevel="h3" />
      <HrPayrollVariancePanel runId={runId} currency={runCurrency} />
      <HrPayrollAdjustmentsPanel
        legalEntityId={s.run.legalEntityId}
        month={s.run.month}
        draft={draft}
        employees={s.lines.filter((l) => l.kind === 'pay').map((l) => ({ id: l.employeeId, name: l.employeeName }))}
        onChanged={refresh}
      />
      <HrKpiCommissionsPanel
        legalEntityId={s.run.legalEntityId}
        month={s.run.month}
        draft={draft}
        employees={s.lines.filter((l) => l.kind === 'pay').map((l) => ({ id: l.employeeId, name: l.employeeName }))}
        onChanged={refresh}
      />
      <HrAttendancePayPanel
        runId={runId}
        legalEntityId={s.run.legalEntityId}
        month={s.run.month}
        draft={draft}
        currency={runCurrency}
        onSynced={async () => {
          setAccept(false);
          setEditing(null);
          await refresh();
        }}
      />
      <HrBranchPayrollCostPanel
        isOwnerOrAdmin={isOwnerOrAdmin}
        runId={runId}
        initialMonth={s.run.month}
        legalEntityId={s.run.legalEntityId}
        currency={runCurrency}
      />
      {draft && !isGlobalRun && hasPayLines && thirteenthOpen && (
        <ThirteenthMonthPanel
          runId={runId}
          month={s.run.month}
          onApplied={async () => {
            setAccept(false);
            setEditing(null);
            await refresh();
          }}
          onClose={() => setThirteenthOpen(false)}
        />
      )}
      {draft && hasPayLines && importing && (
        <TimekeepingImportPanel
          runId={runId}
          month={s.run.month}
          lines={s.lines}
          onImported={async () => {
            setAccept(false);
            setEditing(null);
            await refresh();
          }}
          onClose={() => setImporting(false)}
        />
      )}
      {syncLeave.error && <ErrorText>{errorMessage(syncLeave.error)}</ErrorText>}
      {syncOvertime.error && <ErrorText>{errorMessage(syncOvertime.error)}</ErrorText>}
      {syncStage6b.error && <ErrorText>{errorMessage(syncStage6b.error)}</ErrorText>}
      {syncStage8c.error && <ErrorText>{errorMessage(syncStage8c.error)}</ErrorText>}
      {draft && stage6bSkippedCount > 0 && (
        <p
          role="status"
          className="mb-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs font-medium text-warning"
          data-testid="hr-sync-stage6b-override-notice"
        >
          {t('stage6b.syncSkippedManualOverride', { count: String(stage6bSkippedCount) })}
        </p>
      )}
      {draft && s.obstacles.includes('refused_lines') && <ErrorText>{t('refusedLines')}</ErrorText>}
      {payslip && <Payslip key={payslip} lineId={payslip} currency={runCurrency} isGlobal={isGlobalRun} onClose={() => setPayslip(null)} />}
      {adjusting && <AdjustForm sheet={s} approvedRuns={approvedRuns} isGlobal={isGlobalRun} currency={runCurrency} onClose={() => setAdjusting(false)} />}
      <Card className="block gap-0 py-0 [&>div:last-child]:rounded-none [&>div:last-child]:border-0" data-testid="hr-payroll-lines-card">
        <FilterBar
          variant="embedded"
          data-testid="hr-payroll-lines-filter"
          className="print:hidden"
          search={
            <Input
              type="search"
              value={lineSearch}
              onChange={(e) => setLineSearch(e.target.value)}
              placeholder={t('filter.searchEmployee')}
              aria-label={t('filter.searchEmployee')}
              className="w-56 max-w-full max-md:min-h-11"
              data-testid="hr-payroll-lines-search"
            />
          }
          filters={
            <NativeSelect
              value={lineFlagFilter}
              onChange={(e) => {
                const next = e.target.value as 'all' | 'flagged';
                startTransition(() => setLineFlagFilter(next));
              }}
              aria-label={t('filter.flagsAll')}
              className="max-md:[&_select]:min-h-11"
              data-testid="hr-payroll-lines-flag-filter"
            >
              <NativeSelectOption value="all">{t('filter.flagsAll')}</NativeSelectOption>
              <NativeSelectOption value="flagged">{t('filter.flagsOnly')}</NativeSelectOption>
            </NativeSelect>
          }
          hasActiveFilters={hasLineFilters}
          onClearAll={() => {
            setLineSearch('');
            startTransition(() => setLineFlagFilter('all'));
          }}
          clearLabel={t('filter.clearFilters')}
        />
        {filteredLines.length === 0 && s.lines.length > 0 ? (
          <div className="p-4">
            <Empty title={t('empty')} compact />
          </div>
        ) : (
        <DataTable
          stickyFirstCol
          stacked
          head={[
            t('employee'),
            t('gross'),
            t('employeeInsurance'),
            isGlobalRun ? t('bd.withholdingTax') : t('pit'),
            t('net'),
            t('employerCost'),
            '',
          ]}
          numeric={[1, 2, 3, 4, 5]}
          foot={
            <TableRow>
              <TableCell className="font-medium">{t('totals')}</TableCell>
              <TableCell data-label={t('gross')} className={NUM}><MoneyText>{f.money(s.totals.gross, runCurrency)}</MoneyText></TableCell>
              <TableCell data-label={t('employeeInsurance')} className={NUM}><MoneyText>{f.money(s.totals.employeeInsurance, runCurrency)}</MoneyText></TableCell>
              <TableCell data-label={isGlobalRun ? t('bd.withholdingTax') : t('pit')} className={NUM}><MoneyText>{f.money(s.totals.pit, runCurrency)}</MoneyText></TableCell>
              <TableCell data-label={t('net')} className={NUM}><MoneyText>{f.money(s.totals.net, runCurrency)}</MoneyText></TableCell>
              <TableCell data-label={t('employerCost')} className={`${NUM} font-medium`} data-testid="hr-employer-total">
                <MoneyText>{f.money(s.totals.employerCost, runCurrency)}</MoneyText>
              </TableCell>
              <TableCell />
            </TableRow>
          }
        >
          {filteredLines.flatMap((l) => {
            const open = shown === l.id;
            const rows = [
              <TableRow key={l.id} data-testid="hr-line-row">
                <TableCell>
                  {l.employeeName}
                  {l.kind === 'adjustment' && (
                    <Badge className="ml-2" variant="secondary">
                      {t('adjustmentOf', { month: l.adjustsMonth ?? '' })}
                    </Badge>
                  )}
                  {l.flags.map((x) => {
                    const variant = x === 'work_permit_expiring' || x === 'stage6b_manual_override' ? 'warning' : x === 'bhxh_suspended_regime' || x === 'non_resident_flat_pit' ? 'secondary' : 'destructive';
                    return (
                      <Badge key={x} className="ml-2" variant={variant} data-testid="hr-flag">
                        {t(`flag.${x}`)}
                      </Badge>
                    );
                  })}
                </TableCell>
                <TableCell data-label={t('gross')} className={NUM}>{l.figures ? <MoneyText>{f.money(l.figures.gross, runCurrency)}</MoneyText> : '-'}</TableCell>
                <TableCell data-label={t('employeeInsurance')} className={NUM}>{l.figures ? <MoneyText>{f.money(l.figures.employeeInsurance, runCurrency)}</MoneyText> : '-'}</TableCell>
                <TableCell data-label={isGlobalRun ? t('bd.withholdingTax') : t('pit')} className={NUM}>{l.figures ? <MoneyText>{f.money(l.figures.pit, runCurrency)}</MoneyText> : '-'}</TableCell>
                <TableCell data-label={t('net')} className={NUM}>{l.figures ? <MoneyText>{f.money(l.figures.net, runCurrency)}</MoneyText> : '-'}</TableCell>
                <TableCell data-label={t('employerCost')} className={NUM}>{l.figures ? <MoneyText>{f.money(l.figures.employerCost, runCurrency)}</MoneyText> : '-'}</TableCell>
                <TableCell className="text-right">
                  <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setShown(open ? null : l.id)} data-testid="hr-line-open">
                    {open ? t('close') : t('detail')}
                  </Button>
                </TableCell>
              </TableRow>,
            ];
            if (open) {
              rows.push(
                <TableRow key={`${l.id}-detail`}>
                  <TableCell colSpan={7} className="py-3">
                    {l.kind === 'adjustment' ? <p className="text-sm">{l.note}</p> : <Breakdown line={l} money={f.money} currency={runCurrency} isGlobal={isGlobalRun} />}
                    {l.checks.filter((c) => !c.ok).map((c) => (
                      <p key={c.id} className="mt-2 text-xs text-destructive">
                        {t(`check.${c.id}`, c.id === 'overtime_cap' ? { actual: c.actual, limit: c.limit } : { actual: f.money(c.actual, runCurrency), limit: f.money(c.limit, runCurrency) })}
                      </p>
                    ))}
                    {l.refusal && <p className="mt-2 text-xs text-destructive">{l.refusal}</p>}
                    {l.exceededAnnualDays && (
                      <p className="mt-2 text-xs text-muted-foreground" data-testid="hr-annual-leave-exceeded">
                        {t('annualLeaveExceededDetail', { days: l.exceededAnnualDays })}
                      </p>
                    )}
                    {draft && l.stage6bManualOverrides && l.stage6bManualOverrides.length > 0 && (
                      <div
                        role="status"
                        className="mt-3 space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs"
                        data-testid="hr-line-stage6b-override-warning"
                      >
                        <p className="font-medium text-warning">{t('stage6b.lineManualOverrideTitle')}</p>
                        <ul className="list-disc space-y-0.5 pl-4 text-foreground">
                          {l.stage6bManualOverrides.map((ov) => (
                            <li key={ov.field} data-testid={`hr-line-stage6b-override-${ov.field}`}>
                              {t('stage6b.lineManualOverrideItem', {
                                field: t(`in.${ov.field}`),
                                lineAmount: f.money(ov.lineAmount, runCurrency),
                                approvedAmount: f.money(ov.approvedAmount, runCurrency),
                              })}
                            </li>
                          ))}
                        </ul>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="max-md:min-h-11"
                          loading={syncStage6b.isPending && syncStage6b.variables === l.id}
                          disabled={syncStage6b.isPending || approve.isPending}
                          onClick={() => syncStage6b.mutate(l.id)}
                          data-testid="hr-line-stage6b-restore-sync"
                        >
                          {t('stage6b.restoreLineSyncBtn')}
                        </Button>
                      </div>
                    )}
                    <div className="mt-3 flex flex-wrap gap-2">
                      {l.kind === 'pay' && l.status === 'calculated' && (
                        <Button variant="outline" size="sm" onClick={() => setPayslip(l.id)} data-testid="hr-payslip-open">
                          {t('payslip')}
                        </Button>
                      )}
                      {draft && l.kind === 'pay' && editing !== l.id && (
                        <Button variant="outline" size="sm" disabled={syncLeave.isPending || syncOvertime.isPending || syncStage6b.isPending} onClick={() => setEditing(l.id)} data-testid="hr-inputs-open">
                          {t('editInputs')}
                        </Button>
                      )}
                    </div>
                    {draft && editing === l.id && <InputsForm line={l} currency={runCurrency} onDone={() => setEditing(null)} />}
                  </TableCell>
                </TableRow>,
              );
            }
            return rows;
          })}
        </DataTable>
        )}
      </Card>
      {draft && isOwnerOrAdmin && (
        <div className="mt-6">
          <HrPayrollRunBudgetAdvisoryBanner
            isOwnerOrAdmin={isOwnerOrAdmin}
            runId={runId}
            month={s.run.month}
            legalEntityId={s.run.legalEntityId}
          />
        </div>
      )}
      {draft && (
        <Card padding="md" className="mt-6 block" aria-label={t('approveTitle')}>
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="hr-days">{t('workingDays')}</Label>
              <Input id="hr-days" className="w-24" value={days} placeholder={s.run.workingDays} inputMode="decimal" onChange={(e) => setDays(e.target.value.replace(/[^\d.]/g, ''))} />
            </div>
            <p className="text-sm text-muted-foreground">{t('approveHint')}</p>
          </div>
          {recalc.error && <ErrorText>{errorMessage(recalc.error)}</ErrorText>}
          {flagged && (
            <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <Checkbox checked={accept} onCheckedChange={(checked) => setAccept(Boolean(checked))} data-testid="hr-accept-flags" />
              {t('acceptFlags')}
            </label>
          )}
          {approve.error &&
            (isStepUpRequired(approve.error) ? (
              syncOvertime.isPending || syncStage6b.isPending ? null : (
                // Approving freezes the month, so it asks for a fresh second factor; once verified, the same request is repeated.
                <div className="mt-3">
                  <StepUpPrompt
                    action={t('approve')}
                    onVerified={() => {
                      if (!syncOvertime.isPending && !syncStage6b.isPending) approve.mutate(s.fingerprint);
                    }}
                    onCancel={() => approve.reset()}
                  />
                </div>
              )
            ) : (
              <div className="mt-3">
                <ErrorText>{errorMessage(approve.error)}</ErrorText>
              </div>
            ))}
        </Card>
      )}
      {!draft && <p className="mt-4 text-sm text-muted-foreground">{t('frozenNote')}</p>}
      {s.run.status === 'approved' && <Settlement runId={runId} isGlobal={isGlobalRun} />}
      {!draft && !isGlobalRun && orgSlug && (
        <Card
          id="hr-payroll-gl-reconcile"
          tabIndex={-1}
          padding="md"
          className="mt-4 flex flex-wrap items-center justify-between gap-3 outline-none print:hidden"
          data-testid="hr-payroll-gl-reconcile-card"
        >
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-foreground">{t('glReconcileCard.title')}</h3>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t('glReconcileCard.subtitle', { month: s.run.month })}
            </p>
          </div>
          <a
            href={`/${encodeURIComponent(orgSlug)}/hr/declarations?tab=gl&month=${encodeURIComponent(s.run.month)}`}
            className={buttonVariants({
              variant: 'outline',
              size: 'sm',
              className: `${PHONE_TARGET} max-w-full max-sm:h-auto max-sm:whitespace-normal`,
            })}
            data-testid="hr-payroll-gl-reconcile-link"
          >
            {t('glReconcileCard.cta')}
          </a>
        </Card>
      )}
      {s.run.status === 'approved' && !isGlobalRun && (
        <div id="hr-payroll-disbursement" tabIndex={-1} className="rounded-xl outline-none">
          <div id="hr-payroll-bank-export" tabIndex={-1} className="rounded-xl outline-none">
            <HrBankExportPanel runId={runId} month={s.run.month} legalEntityId={s.run.legalEntityId} />
          </div>
          <div id="hr-payroll-vietqr" tabIndex={-1} className="rounded-xl outline-none">
            <HrPayrollVietQrPanel runId={runId} month={s.run.month} />
          </div>
        </div>
      )}
      {!draft && (
        <div id="hr-payroll-payslips" tabIndex={-1} className="rounded-xl outline-none">
          <HrPayslipPublishPanel runId={runId} runStatus={s.run.status} canManage={true} />
          <HrPayslipEmailPanel runId={runId} />
        </div>
      )}
      {s.rules.length > 0 && (
        <DisclosureCard
          className="mt-6"
          title={t('rulesUsed', { count: String(s.rules.length) })}
        >
          <ul className="space-y-1 text-xs text-muted-foreground">
            {s.rules.map((r) => (
              <li key={r.id}>
                <CodeText>{r.id}</CodeText> {t(`ruleStatus.${r.status}`)} - {r.cite}
              </li>
            ))}
          </ul>
        </DisclosureCard>
      )}
      {draft && (
        <StickyActionBar
          placement="sticky"
          className="mt-6 rounded-xl border print:hidden"
          data-testid="hr-payroll-sticky-bar"
          status={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>{t('sticky.draftSummary', { count: String(s.lines.length) })}</span>
              <MoneyText className="font-semibold text-foreground">{f.money(s.totals.net, runCurrency)}</MoneyText>
              {flagged && !accept && <span className="text-xs text-warning">{t('sticky.draftFlaggedHint')}</span>}
            </span>
          }
          actions={
            <>
              <Button variant="outline" size="sm" loading={recalc.isPending} disabled={days !== '' && !/^\d{1,2}(\.\d)?$/.test(days)} onClick={() => recalc.mutate()} data-testid="hr-recalculate">
                {t('recalculate')}
              </Button>
              {approvedRuns.length > 0 && (
                <Button variant="outline" size="sm" onClick={() => setAdjusting(true)} data-testid="hr-adjust-new">
                  {t('adjust')}
                </Button>
              )}
              <Button size="sm" loading={approve.isPending} disabled={!s.approvable || (flagged && !accept) || syncOvertime.isPending || syncStage6b.isPending} onClick={() => approve.mutate(s.fingerprint)} data-testid="hr-approve">
                {t('approve')}
              </Button>
            </>
          }
        />
      )}
      {!draft && s.run.status === 'approved' && (
        <StickyActionBar
          placement="sticky"
          className="mt-6 rounded-xl border print:hidden"
          data-testid="hr-payroll-sticky-bar"
          status={
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>{t('sticky.approvedReady')}</span>
              <MoneyText className="font-semibold text-foreground">{f.money(s.totals.net, runCurrency)}</MoneyText>
            </span>
          }
          actions={
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  scrollAndHighlightTarget(document.getElementById('hr-payroll-settlement'), {
                    focus: true,
                  })
                }
              >
                {t('settleTitle')}
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() =>
                  scrollAndHighlightTarget(
                    document.getElementById(isGlobalRun ? 'hr-global-payroll-close' : 'hr-payroll-bank-file'),
                    {
                      focus: true,
                    },
                  )
                }
              >
                {isGlobalRun ? t('globalClose.exportCsvBtn') : t('bankFileTitle')}
              </Button>
            </>
          }
        />
      )}
    </div>
  );
}

export type HrPayrollTab = 'payroll' | 'budget' | 'attendance_pay' | 'branch_cost' | 'contractors';

export function resolvePayrollTabParam(search: string): HrPayrollTab {
  const params = new URLSearchParams(search);
  const raw = params.get('tab') ?? params.get('view');
  if (
    raw === 'payroll' ||
    raw === 'budget' ||
    raw === 'attendance_pay' ||
    raw === 'branch_cost' ||
    raw === 'contractors'
  ) {
    return raw;
  }
  return 'payroll';
}

export function HrPayrollContent({ orgSlug: orgSlugProp }: { orgSlug?: string | undefined } = {}) {
  const t = useTranslations('hrPayroll');
  const f = useFormat();
  const contextCurrency = useHrCurrency();
  const [activeTab, setActiveTab] = useState<HrPayrollTab>(() =>
    typeof window !== 'undefined' ? resolvePayrollTabParam(window.location?.search ?? '') : 'payroll',
  );
  const [initialGuided] = useState(() =>
    typeof window !== 'undefined'
      ? resolvePayrollGuidedSearch(window.location?.search ?? '')
      : { mode: null, step: null, runId: null },
  );
  const [initialGuidedScope] = useState(() =>
    typeof window !== 'undefined'
      ? resolvePayrollGuidedScopeSearch(window.location?.search ?? '')
      : { month: null, legalEntityId: null },
  );
  const [explicitMode, setExplicitMode] = useState<HrGuidedPayrollMode | null>(initialGuided.mode);
  const [pinnedDefaultMode, setPinnedDefaultMode] = useState<HrGuidedPayrollMode | null>(null);
  const [guidedStep, setGuidedStep] = useState<HrGuidedPayrollStep | null>(initialGuided.step);
  const [guidedRunId, setGuidedRunId] = useState<string | null>(initialGuided.runId);
  const [guidedMutationPending, setGuidedMutationPending] = useState(false);
  const [deductionRulesOpen, setDeductionRulesOpen] = useState(false);
  const [deductionRulesScope, setDeductionRulesScope] = useState<{
    legalEntityId?: string;
    currency?: string;
  } | null>(null);
  const meQ = useQuery({ ...orpc.me.get.queryOptions(), ...ONCE });
  const orgDetailQ = useQuery({ ...orpc.org.get.queryOptions(), ...ONCE });
  const orgRole = orgSlugProp ? meQ.data?.orgs.find((o) => o.slug === orgSlugProp)?.role : undefined;
  const isOwnerOrAdmin = orgRole === 'owner' || orgRole === 'admin';
  const orgMatchesSlug =
    orgDetailQ.data !== undefined && (!orgSlugProp || orgDetailQ.data.slug === orgSlugProp);
  const orgCurrency = normalizeHrCurrency(
    (orgMatchesSlug ? orgDetailQ.data?.baseCurrency : undefined) ?? contextCurrency,
  );
  const workLocationsQ = useQuery({
    ...orpc.hr.workLocations.list.queryOptions({ input: { includeArchived: false } }),
    enabled: isOwnerOrAdmin,
    ...ONCE,
  });
  const hasBranches = (workLocationsQ.data?.locations ?? []).some((loc) => loc.archivedAt === null);
  const canViewBranchCost = isOwnerOrAdmin && hasBranches;
  const effectiveTab: HrPayrollTab =
    (activeTab === 'branch_cost' && !canViewBranchCost) || (activeTab === 'budget' && !isOwnerOrAdmin)
      ? 'payroll'
      : activeTab;

  const list = useQuery({ ...orpc.hr.payroll.runs.list.queryOptions({ input: { limit: 24 } }), ...ONCE });
  const entitiesQ = useQuery({ ...orpc.legalEntities.list.queryOptions(), ...ONCE });
  const employeesQ = useQuery({
    ...orpc.hr.payroll.employees.list.queryOptions({ input: { status: 'active' } }),
    enabled: deductionRulesOpen && isOwnerOrAdmin,
    ...ONCE,
  });
  const [open, setOpen] = useState<string | null>(null);
  const [attendancePayRunId, setAttendancePayRunId] = useState<string>('');
  const [pendingAnchor, setPendingAnchor] = useState<string | null>(null);
  const [month, setMonth] = useState(() => vietnamToday().slice(0, 7));
  const [runMonthSearch, setRunMonthSearch] = useState('');
  const deferredRunMonthSearch = useDeferredValue(runMonthSearch);
  const [runStatusFilter, setRunStatusFilter] = useState<'all' | 'draft' | 'approved'>('all');
  const create = useMutation({
    mutationFn: () => client.hr.payroll.runs.open({ month }),
    onSuccess: async (r) => {
      await refresh();
      setOpen(r.runId);
    },
  });
  const rows = list.data ?? [];
  const entities = Array.isArray(entitiesQ.data) ? entitiesQ.data : [];
  const hubScopeRef = useRef<{ month: string; legalEntityId: string; runId: string | null }>({
    month,
    legalEntityId: '',
    runId: null,
  });
  const jumpRafRef = useRef<number | null>(null);
  const jumpTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (jumpRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(jumpRafRef.current);
      }
      if (jumpTimerRef.current !== null) {
        clearTimeout(jumpTimerRef.current);
      }
    };
  }, []);

  const scrollIntoViewDeferred = useCallback((anchorId: string) => {
    if (typeof document === 'undefined' || !anchorId) return;
    if (jumpRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(jumpRafRef.current);
      jumpRafRef.current = null;
    }
    if (jumpTimerRef.current !== null) {
      clearTimeout(jumpTimerRef.current);
      jumpTimerRef.current = null;
    }
    const run = () => {
      jumpRafRef.current = null;
      jumpTimerRef.current = null;
      const target =
        document.getElementById(anchorId) ??
        (anchorId !== 'hr-payroll-sheet' ? document.getElementById('hr-payroll-sheet') : null);
      scrollAndHighlightTarget(target, { focus: true });
    };
    if (typeof requestAnimationFrame === 'function') {
      jumpRafRef.current = requestAnimationFrame(run);
    } else {
      jumpTimerRef.current = setTimeout(run, 0);
    }
  }, []);

  const handleCloseHubScopeChange = useCallback(
    (scope: { month: string; legalEntityId: string; runId: string | null }) => {
      hubScopeRef.current = scope;
    },
    [],
  );

  const handleSelectRun = useCallback((runId: string) => {
    setOpen(runId);
  }, []);

  const handleClearPendingAnchor = useCallback(() => {
    setPendingAnchor(null);
  }, []);

  const handleJumpToLocalAnchor = useCallback(
    (anchor: string) => {
      const id = anchor.replace(/^#/, '');
      if (!id) return;
      if (id === 'hr-payroll-runs') {
        setOpen(null);
        setPendingAnchor(null);
        scrollIntoViewDeferred(id);
        return;
      }
      const scope = hubScopeRef.current;
      const targetRunId =
        scope.runId ??
        rows.find(
          (r) =>
            r.month === scope.month &&
            (scope.legalEntityId === '' || r.legalEntityId === scope.legalEntityId),
        )?.id ??
        rows.find((r) => r.month === month)?.id ??
        rows[0]?.id;
      if (targetRunId && open !== targetRunId) {
        setOpen(targetRunId);
        setPendingAnchor(id);
        return;
      }
      if (!open) {
        setPendingAnchor(id);
        return;
      }
      scrollIntoViewDeferred(id);
    },
    [month, open, rows, scrollIntoViewDeferred],
  );

  const syncPayrollGuidedUrl = useCallback(
    (nextMode: HrGuidedPayrollMode, nextStep: HrGuidedPayrollStep | null, nextRunId: string | null) => {
      if (typeof window === 'undefined' || typeof window.history?.replaceState !== 'function') return;
      try {
        const url = new URL(window.location.href);
        url.searchParams.set('mode', nextMode);
        if (nextMode === 'guided') {
          if (nextStep !== null) url.searchParams.set('step', String(nextStep));
          else url.searchParams.delete('step');
          if (nextRunId) url.searchParams.set('runId', nextRunId);
          else url.searchParams.delete('runId');
        } else {
          url.searchParams.delete('step');
          url.searchParams.delete('runId');
        }
        window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
      } catch {
        // Ignore history restrictions in non-browser test environments.
      }
    },
    [],
  );

  const handleGuidedStepChange = useCallback(
    (step: HrGuidedPayrollStep, runId: string | null) => {
      setGuidedStep(step);
      setGuidedRunId(runId);
      if (explicitMode === 'guided') {
        syncPayrollGuidedUrl('guided', step, runId);
      }
    },
    [explicitMode, syncPayrollGuidedUrl],
  );

  const handleGuidedScopeChange = useCallback(
    (runId: string | null) => {
      setGuidedRunId(runId);
      if (runId === null) {
        setGuidedStep(null);
        if (explicitMode === 'guided') {
          syncPayrollGuidedUrl('guided', null, null);
        }
      } else if (explicitMode === 'guided') {
        syncPayrollGuidedUrl('guided', guidedStep, runId);
      }
    },
    [explicitMode, guidedStep, syncPayrollGuidedUrl],
  );

  const handleSwitchToAdvanced = useCallback(
    (opts?: { runId?: string | null; anchor?: string | null }) => {
      setExplicitMode('advanced');
      if (opts?.runId) {
        setGuidedRunId(opts.runId);
      }
      syncPayrollGuidedUrl('advanced', null, null);
      const targetAnchor = opts?.anchor?.replace(/^#/, '') ?? null;
      const targetRunId = opts?.runId ?? null;
      if (targetAnchor === 'hr-global-payroll-close' && !targetRunId) {
        setOpen(null);
        setPendingAnchor(null);
        scrollIntoViewDeferred(targetAnchor);
        return;
      }
      if (targetRunId) {
        if (open !== targetRunId) {
          setOpen(targetRunId);
          if (targetAnchor) setPendingAnchor(targetAnchor);
        } else if (targetAnchor) {
          scrollIntoViewDeferred(targetAnchor);
        }
        return;
      }
      if (targetAnchor) {
        handleJumpToLocalAnchor(targetAnchor);
      }
    },
    [handleJumpToLocalAnchor, open, scrollIntoViewDeferred, syncPayrollGuidedUrl],
  );

  // Resolve and latch the default mode and fallback prior-month draft runId once after runs load so:
  // 1) orgs whose default is Advanced never flash the Guided wizard or fire an unneeded guided.state read
  // 2) a prior-month draft opens that draft run instead of an empty current-month screen
  // 3) approving the last draft run inside Guided mode never unmounts the wizard mid-publish/retry.
  const currentPayrollMonth = vietnamToday().slice(0, 7);
  const computedDefaultMode = resolveDefaultPayrollMode(rows, currentPayrollMonth);
  const priorMonthDraftRunId = !rows.some((r) => r.status === 'draft' && r.month === currentPayrollMonth)
    ? ([...rows]
        .filter((r) => r.status === 'draft')
        .sort((a, b) => b.month.localeCompare(a.month))[0]?.id ?? null)
    : null;
  if (pinnedDefaultMode === null && (list.isSuccess || list.isError)) {
    setPinnedDefaultMode(computedDefaultMode);
    if (explicitMode === null && guidedRunId === null && priorMonthDraftRunId !== null) {
      setGuidedRunId(priorMonthDraftRunId);
    }
  }
  const defaultModeResolved = explicitMode !== null || pinnedDefaultMode !== null || !list.isPending;
  const activeMode: HrGuidedPayrollMode = explicitMode ?? pinnedDefaultMode ?? computedDefaultMode;

  const normalizedRunSearch = deferredRunMonthSearch.trim().toLowerCase();
  const filteredRuns = rows.filter((r) => {
    if (runStatusFilter === 'draft' && r.status !== 'draft') return false;
    if (runStatusFilter === 'approved' && r.status === 'draft') return false;
    if (normalizedRunSearch !== '' && !r.month.toLowerCase().includes(normalizedRunSearch)) return false;
    return true;
  });
  const hasRunFilters = runMonthSearch.trim() !== '' || runStatusFilter !== 'all';
  const openRunSummary = open ? rows.find((r) => r.id === open) : undefined;
  const isGlobalOrg = orgMatchesSlug
    ? isGlobalPack(orgDetailQ.data)
    : openRunSummary?.localizationPack === 'global' || rows[0]?.localizationPack === 'global';
  const sheetMonth = openRunSummary?.month;
  const approvedRuns = rows.filter((r) => r.status !== 'draft' && (sheetMonth === undefined || r.month < sheetMonth)).map((r) => ({ id: r.id, month: r.month }));
  const matchingMonthRuns = rows.filter((r) => r.month === month);
  const selectedMonthRunId = matchingMonthRuns.length === 1 ? matchingMonthRuns[0]?.id : undefined;
  const latestRun = rows[0];
  const latestGlobalRun = rows.find((r) => r.localizationPack === 'global');
  const defaultAttendancePayRun =
    (attendancePayRunId ? rows.find((r) => r.id === attendancePayRunId) : undefined) ??
    openRunSummary ??
    rows.find((r) => r.status === 'draft') ??
    latestRun;

  const scrolledGlobalCloseRef = useRef(false);
  useEffect(() => {
    if (typeof window === 'undefined' || !isGlobalOrg || !isOwnerOrAdmin || scrolledGlobalCloseRef.current) return;
    const params = new URLSearchParams(window.location?.search ?? '');
    if (params.get('tab') === 'global_close') {
      scrolledGlobalCloseRef.current = true;
      scrollIntoViewDeferred('hr-global-payroll-close');
    }
  }, [isGlobalOrg, isOwnerOrAdmin, scrollIntoViewDeferred]);

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={isGlobalOrg ? t('subtitleGlobal') : t('subtitle')}
        info={t('subtitleInfo')}
      />
      <Tabs
        value={effectiveTab}
        onValueChange={(next) => {
          if (
            next === 'payroll' ||
            next === 'attendance_pay' ||
            next === 'contractors' ||
            (next === 'budget' && isOwnerOrAdmin) ||
            (next === 'branch_cost' && canViewBranchCost)
          ) {
            setActiveTab(next);
          }
        }}
        className="space-y-6"
        data-testid="hr-payroll-tabs"
      >
        <TabsList
          variant="line"
          className="w-full justify-start overflow-x-auto border-b border-border pb-1.5 print:hidden"
          aria-label={t('tabs.label')}
        >
          <TabsTrigger
            id="hr-payroll-tab-payroll"
            value="payroll"
            className="flex-none px-3"
            data-testid="hr-payroll-tab-payroll"
          >
            {t('tabs.payroll')}
          </TabsTrigger>
          {isOwnerOrAdmin && (
            <TabsTrigger
              id="hr-payroll-tab-budget"
              value="budget"
              className="flex-none px-3"
              data-testid="hr-payroll-tab-budget"
            >
              {t('tabs.budget')}
            </TabsTrigger>
          )}
          <TabsTrigger
            id="hr-payroll-tab-attendance-pay"
            value="attendance_pay"
            className="flex-none px-3"
            data-testid="hr-payroll-tab-attendance-pay"
          >
            {t('tabs.attendancePay')}
          </TabsTrigger>
          {canViewBranchCost && (
            <TabsTrigger
              id="hr-payroll-tab-branch-cost"
              value="branch_cost"
              className="flex-none px-3"
              data-testid="hr-payroll-tab-branch-cost"
            >
              {t('tabs.branchCost')}
            </TabsTrigger>
          )}
          <TabsTrigger
            id="hr-payroll-tab-contractors"
            value="contractors"
            className="flex-none px-3"
            data-testid="hr-payroll-tab-contractors"
          >
            {t('tabs.contractors')}
          </TabsTrigger>
        </TabsList>

        {isOwnerOrAdmin && (
          <TabsContent value="budget" className="min-w-0">
            <HrPayrollBudgetPlannerPanel
              isOwnerOrAdmin={isOwnerOrAdmin}
              initialMonth={vietnamToday().slice(0, 7)}
            />
          </TabsContent>
        )}

        <TabsContent value="attendance_pay" className="min-w-0 space-y-4">
          {rows.length > 0 && (
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1">
                <Label htmlFor="hr-attendance-pay-run-select" className="text-xs text-muted-foreground">
                  {t('attendancePay.runSelectLabel')}
                </Label>
                <NativeSelect
                  id="hr-attendance-pay-run-select"
                  className="max-md:[&_select]:min-h-11"
                  value={defaultAttendancePayRun?.id ?? ''}
                  onChange={(e) => setAttendancePayRunId(e.target.value)}
                  data-testid="hr-attendance-pay-run-select"
                >
                  {rows.map((r) => (
                    <NativeSelectOption key={r.id} value={r.id}>
                      {r.month} ({t(`status.${r.status}`)})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>
          )}
          <HrAttendancePayPanel
            key={defaultAttendancePayRun?.id ?? 'none'}
            runId={defaultAttendancePayRun?.id}
            legalEntityId={defaultAttendancePayRun?.legalEntityId}
            month={defaultAttendancePayRun?.month ?? month}
            draft={defaultAttendancePayRun?.status === 'draft'}
            currency={defaultAttendancePayRun?.currency ?? orgCurrency}
            onSynced={refresh}
          />
        </TabsContent>

        {canViewBranchCost && (
          <TabsContent value="branch_cost" className="min-w-0">
            <HrBranchPayrollCostPanel
              isOwnerOrAdmin={isOwnerOrAdmin}
              initialMonth={latestRun?.month ?? month}
            />
          </TabsContent>
        )}

        <TabsContent value="contractors" className="min-w-0">
          <HrContractorsWorkspace />
        </TabsContent>

        <TabsContent value="payroll" className="min-w-0">
          <div
            className="mb-4 flex flex-wrap items-center justify-between gap-2 print:hidden"
            role="group"
            aria-label={t('guided.modeSwitcherLabel')}
            data-testid="hr-payroll-mode-switcher"
          >
            <div className="inline-flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant={defaultModeResolved && activeMode === 'guided' && open === null ? 'default' : 'outline'}
                aria-pressed={defaultModeResolved && activeMode === 'guided' && open === null}
                className={PHONE_TARGET}
                onClick={() => {
                  setExplicitMode('guided');
                  setOpen(null);
                  setPendingAnchor(null);
                  syncPayrollGuidedUrl('guided', guidedStep, guidedRunId);
                }}
                data-testid="hr-payroll-mode-guided"
              >
                {t('guided.modeGuided')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={(defaultModeResolved && activeMode === 'advanced') || open !== null ? 'default' : 'outline'}
                aria-pressed={(defaultModeResolved && activeMode === 'advanced') || open !== null}
                disabled={guidedMutationPending}
                className={PHONE_TARGET}
                onClick={() => {
                  setExplicitMode('advanced');
                  syncPayrollGuidedUrl('advanced', null, null);
                }}
                data-testid="hr-payroll-mode-advanced"
              >
                {t('guided.modeAdvanced')}
              </Button>
            </div>
          </div>

          {defaultModeResolved && activeMode === 'guided' && open === null && (
            <HrGuidedPayrollWizard
              orgSlug={orgSlugProp}
              legalEntities={entities}
              initialStep={guidedStep}
              initialRunId={guidedRunId}
              initialMonth={initialGuidedScope.month}
              initialLegalEntityId={initialGuidedScope.legalEntityId}
              isGlobalOrg={isGlobalOrg}
              orgCurrency={orgCurrency}
              isOwnerOrAdmin={isOwnerOrAdmin}
              onOpenDeductionRules={
                isGlobalOrg && isOwnerOrAdmin
                  ? (scope) => {
                      setDeductionRulesScope(scope ?? null);
                      setDeductionRulesOpen(true);
                    }
                  : undefined
              }
              onSwitchToAdvanced={handleSwitchToAdvanced}
              onStepChange={handleGuidedStepChange}
              onScopeChange={handleGuidedScopeChange}
              onPendingChange={setGuidedMutationPending}
              onDataChanged={refresh}
            />
          )}

          {(explicitMode !== 'guided' || open !== null) && (
            <>
              {!isGlobalOrg && (
                <HrPayrollCloseHubPanel
                  orgSlug={orgSlugProp}
                  legalEntities={entities}
                  selectedLegalEntityId={openRunSummary?.legalEntityId}
                  activeRunMonth={openRunSummary?.month}
                  onSelectRun={handleSelectRun}
                  onJumpToLocalAnchor={handleJumpToLocalAnchor}
                  onScopeChange={handleCloseHubScopeChange}
                />
              )}
          {open ? (
            <Sheet
              key={open}
              runId={open}
              approvedRuns={approvedRuns}
              onBack={() => {
                setPendingAnchor(null);
                setOpen(null);
              }}
              orgSlug={orgSlugProp ?? ''}
              pendingAnchor={pendingAnchor}
              onAnchorHandled={handleClearPendingAnchor}
              isOwnerOrAdmin={isOwnerOrAdmin}
              isGlobalOrg={isGlobalOrg}
              orgCurrency={orgCurrency}
              onOpenDeductionRules={isGlobalOrg && isOwnerOrAdmin ? () => setDeductionRulesOpen(true) : undefined}
            />
          ) : (
            <div className="space-y-6">
              {isGlobalOrg && (
                <HrGlobalPayrollClosePanel
                  key={latestGlobalRun?.id ?? 'none'}
                  id="hr-global-payroll-close"
                  runId={latestGlobalRun?.id ?? null}
                  month={latestGlobalRun?.month}
                  runStatus={latestGlobalRun?.status}
                  currency={latestGlobalRun?.currency ?? orgCurrency}
                  orgSlug={orgSlugProp}
                  isOwnerOrAdmin={isOwnerOrAdmin}
                  onOpenDeductionRules={isOwnerOrAdmin ? () => setDeductionRulesOpen(true) : undefined}
                />
              )}
              {latestRun && (
                <StatStrip columns={4} data-testid="hr-payroll-stat-strip">
                  <StatCard
                    density="compact"
                    label={t('month')}
                    value={latestRun.month}
                    onClick={() => setOpen(latestRun.id)}
                  />
                  <StatCard
                    density="compact"
                    label={t('people')}
                    value={f.number(latestRun.lines)}
                  />
                  <StatCard
                    density="compact"
                    label={t('net')}
                    value={<MoneyText>{f.money(latestRun.totals.net, latestRun.currency ?? orgCurrency)}</MoneyText>}
                  />
                  <StatCard
                    density="compact"
                    label={t('statusLabel')}
                    value={t(`status.${latestRun.status}`)}
                    active={runStatusFilter === (latestRun.status === 'draft' ? 'draft' : 'approved')}
                    onClick={() => {
                      const targetFilter = latestRun.status === 'draft' ? 'draft' : 'approved';
                      startTransition(() =>
                        setRunStatusFilter((cur) => (cur === targetFilter ? 'all' : targetFilter)),
                      );
                    }}
                  />
                </StatStrip>
              )}
              <Card id="hr-payroll-runs" tabIndex={-1} padding="md" className="block outline-none" aria-label={t('openTitle')}>
                <div className="flex flex-wrap items-end gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="hr-month">{t('month')}</Label>
                    <Input id="hr-month" type="month" value={month} onChange={(e) => setMonth(e.target.value)} />
                  </div>
                  <Button loading={create.isPending} disabled={!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)} onClick={() => create.mutate()} data-testid="hr-run-open">
                    {t('openMonth')}
                  </Button>
                </div>
                <p className="mt-2 text-xs text-subtle-foreground">{t('openHint')}</p>
                {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
              </Card>
              {list.isSuccess && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && (
                <PayrollDiffPanel
                  {...(selectedMonthRunId !== undefined ? { runId: selectedMonthRunId } : { month })}
                  currency={matchingMonthRuns.length === 1 ? (matchingMonthRuns[0]?.currency ?? orgCurrency) : orgCurrency}
                />
              )}
              {list.isPending ? (
                <HrPayrollRunsSkeleton />
              ) : list.error ? (
                <ErrorText>{errorMessage(list.error)}</ErrorText>
              ) : rows.length === 0 ? (
                <Empty title={t('empty')} hint={t('emptyHint')} />
              ) : (
                <Card className="block gap-0 py-0 [&>div:last-child]:rounded-none [&>div:last-child]:border-0" data-testid="hr-payroll-runs-card">
                  <FilterBar
                    variant="embedded"
                    data-testid="hr-payroll-runs-filter"
                    search={
                      <Input
                        type="search"
                        value={runMonthSearch}
                        onChange={(e) => setRunMonthSearch(e.target.value)}
                        placeholder={t('filter.searchMonth')}
                        aria-label={t('filter.searchMonth')}
                        className="w-52 max-w-full max-md:min-h-11"
                        data-testid="hr-payroll-runs-search"
                      />
                    }
                    filters={
                      <NativeSelect
                        value={runStatusFilter}
                        onChange={(e) => {
                          const next = e.target.value as 'all' | 'draft' | 'approved';
                          startTransition(() => setRunStatusFilter(next));
                        }}
                        aria-label={t('statusLabel')}
                        className="max-md:[&_select]:min-h-11"
                        data-testid="hr-payroll-runs-status-filter"
                      >
                        <NativeSelectOption value="all">{t('filter.statusAll')}</NativeSelectOption>
                        <NativeSelectOption value="draft">{t('status.draft')}</NativeSelectOption>
                        <NativeSelectOption value="approved">{t('status.approved')}</NativeSelectOption>
                      </NativeSelect>
                    }
                    hasActiveFilters={hasRunFilters}
                    onClearAll={() => {
                      setRunMonthSearch('');
                      startTransition(() => setRunStatusFilter('all'));
                    }}
                    clearLabel={t('filter.clearFilters')}
                  />
                  {filteredRuns.length === 0 ? (
                    <div className="p-4">
                      <Empty title={t('empty')} hint={t('emptyHint')} compact />
                    </div>
                  ) : (
                    <DataTable head={[t('month'), t('statusLabel'), t('people'), t('net'), '']} numeric={[2, 3]} stacked>
                      {filteredRuns.map((r) => (
                        <TableRow key={r.id} data-testid="hr-run-row">
                          <TableCell>{r.month}</TableCell>
                          <TableCell>
                            <Badge variant={r.status === 'draft' ? 'secondary' : 'brand'}>{t(`status.${r.status}`)}</Badge>
                          </TableCell>
                          <TableCell data-label={t('people')} className={NUM}>{r.lines}</TableCell>
                          <TableCell data-label={t('net')} className={NUM}>
                            <MoneyText>{f.money(r.totals.net, r.currency ?? orgCurrency)}</MoneyText>
                          </TableCell>
                          <TableCell className="text-right">
                            <Button variant="ghost" size="sm" onClick={() => setOpen(r.id)} data-testid="hr-run-view">
                              {t('open')}
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </DataTable>
                  )}
                </Card>
              )}
              <DisclosureCard
                className="[content-visibility:auto] [contain-intrinsic-size:auto_180px]"
                title={t('sections.analyticsTitle')}
                summary={t('sections.analyticsSummary')}
                data-testid="hr-payroll-analytics-disclosure"
              >
                <div className="space-y-6">
                  <HrExecutiveDashboard />
                  <HrBranchPayrollCostPanel
                    isOwnerOrAdmin={isOwnerOrAdmin}
                    initialMonth={latestRun?.month ?? month}
                    sectionId="hr-payroll-analytics-branch-cost"
                  />
                  <HrDepartmentCostPanel />
                </div>
              </DisclosureCard>
              <DisclosureCard
                className="[content-visibility:auto] [contain-intrinsic-size:auto_180px]"
                title={t('sections.planningTitle')}
                summary={t('sections.planningSummary')}
                data-testid="hr-payroll-planning-disclosure"
              >
                <div className="space-y-6">
                  <HrRaiseSimulatorPanel orgSlug={orgSlugProp} />
                  <HrRecurringAllowancesPanel />
                  <HrPolicyPublishPanel />
                </div>
              </DisclosureCard>
            </div>
          )}
            </>
          )}
        </TabsContent>
      </Tabs>
      {isGlobalOrg && isOwnerOrAdmin && (
        <HrGlobalDeductionRulesDrawer
          open={deductionRulesOpen}
          onOpenChange={(next) => {
            setDeductionRulesOpen(next);
            if (!next) setDeductionRulesScope(null);
          }}
          isOwnerOrAdmin={isOwnerOrAdmin}
          legalEntityId={
            deductionRulesScope?.legalEntityId ??
            openRunSummary?.legalEntityId ??
            latestGlobalRun?.legalEntityId ??
            latestRun?.legalEntityId ??
            entities[0]?.id
          }
          currency={
            deductionRulesScope?.currency ??
            openRunSummary?.currency ??
            latestGlobalRun?.currency ??
            orgCurrency
          }
          employees={(employeesQ.data ?? []).map((emp) => ({ id: emp.id, name: emp.displayName }))}
          onChanged={refresh}
        />
      )}
    </PageCanvas>
  );
}

export function HrPayrollPage() {
  const { slug = '' } = (useParams({ strict: false }) as { slug?: string } | undefined) ?? {};
  return <HrPayrollContent key={slug} orgSlug={slug} />;
}
