// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 8C UI panels (#5424):
// 1. `HrRecurringAllowancesPanel`: monthly contract allowances with live decimal.js PIT-exempt vs taxable split & cap preview.
// 2. `HrKpiCommissionsPanel`: monthly KPI bonuses & sales commissions entry, 4-eyes approval, and draft payroll sync.
// 3. `HrRaiseSimulatorPanel`: interactive % / VND salary raise simulator (`decimal.js`), metered Ly impact summary (`tainted: true` advisory), and per-row human-approved apply (`R2`).
// 4. `HrSelfCompensationCard`: read-only employee self-service compensation card on `/hr/my`.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_KPI_COMMISSION_KINDS,
  HR_RAISE_MODES,
  HR_RECURRING_ALLOWANCE_CALC_BASES,
  HR_RECURRING_ALLOWANCE_CODES,
  vietnamToday,
  type HrKpiCommissionKind,
  type HrKpiCommissionView,
  type HrRaiseImpactResult,
  type HrRaiseMode,
  type HrRaiseOverrideItem,
  type HrRaiseSimulateResult,
  type HrRecurringAllowanceCalcBasis,
  type HrRecurringAllowanceCode,
  type HrRecurringAllowanceView,
  type HrSelfCompensationResult,
} from '@ludy/kernel-contract';
import {
  calculatePerWorkedDayAllowance,
  Decimal,
  money,
  PAYROLL_RULES,
  resolveRecurringAllowanceCap,
  toMoney,
} from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { StepUpPrompt } from './two-factor.tsx';
import { DataTable, ErrorText, TableSkeleton } from './ui.tsx';
import { safeHrHref } from '../lib/vy-hr-watches.ts';
import { useFormat } from '../i18n/provider.tsx';
import type { Locale } from '../i18n/locale.ts';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import {
  hrCurrencyMinorUnits,
  normalizeHrCurrencyInput,
  sanitizeHrMoneyInput,
  useHrCurrency,
  useHrCurrencyDefault,
} from '../lib/hr-currency.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const NUM = 'text-right tabular-nums';
const PHONE_SELECT = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const amountOk = (v: string) => /^\d{1,14}(\.\d{1,2})?$/.test(v) && !/^0+(\.0+)?$/.test(v);
const nonNegAmountOk = (v: string) => /^\d{1,14}(\.\d{1,2})?$/.test(v);
const prorateCapDaysOk = (v: string) =>
  /^\d{1,2}(\.\d)?$/.test(v) && money(v).greaterThan(0) && money(v).lessThanOrEqualTo(31);
const percentOk = (v: string) =>
  /^(?:200(?:\.0{1,2})?|1\d{2}(?:\.\d{1,2})?|[1-9]\d(?:\.\d{1,2})?|\d(?:\.\d{1,2})?)$/.test(v);

const normalizeNumeric = (raw: string): string => raw.replaceAll(',', '.').replace(/[^\d.]/g, '');
const refreshHr = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

const KPI_STATUS_BADGE = {
  draft: 'warning',
  approved: 'success',
  rejected: 'destructive',
  cancelled: 'outline',
} as const;

export function computeLiveAllowancePreview(
  code: HrRecurringAllowanceCode,
  amountStr: string,
  exemptStr: string,
  refMonth: string,
  decimals = 0,
): { capLimit: string; exemptAmount: string; taxableAmount: string; capExceeded: boolean } {
  const capInfo = resolveRecurringAllowanceCap(code, refMonth, PAYROLL_RULES);
  const capDec = money(capInfo.cap);
  if (!amountOk(amountStr)) {
    return { capLimit: capInfo.cap, exemptAmount: '0', taxableAmount: '0', capExceeded: false };
  }
  const amtDec = money(amountStr).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
  let exDec: InstanceType<typeof Decimal>;
  if (exemptStr.trim() === '') {
    exDec = amtDec.lessThanOrEqualTo(capDec) ? amtDec : capDec;
  } else if (nonNegAmountOk(exemptStr)) {
    exDec = money(exemptStr).toDecimalPlaces(decimals, Decimal.ROUND_HALF_UP);
  } else {
    exDec = money(0);
  }
  const clamped = exDec.lessThanOrEqualTo(amtDec) ? exDec : amtDec;
  return {
    capLimit: capInfo.cap,
    exemptAmount: toMoney(clamped),
    taxableAmount: toMoney(amtDec.minus(clamped)),
    capExceeded: exDec.greaterThan(capDec) || exDec.greaterThan(amtDec),
  };
}

export interface PerWorkedDayAllowancePreview {
  valid: boolean;
  dailyRate: string;
  effectiveDays: string;
  cappedByDays: boolean;
  estimatedMonthlyTotal: string;
  capLimit: string;
  exemptAmount: string;
  taxableAmount: string;
  capExceeded: boolean;
}

export function computePerWorkedDayAllowancePreview(args: {
  code: HrRecurringAllowanceCode;
  dailyRateStr: string;
  dailyExemptStr: string;
  standardWorkingDaysStr: string;
  prorateCapDaysStr: string;
  refMonth: string;
  minorUnits?: number | undefined;
}): PerWorkedDayAllowancePreview {
  const capInfo = resolveRecurringAllowanceCap(args.code, args.refMonth, PAYROLL_RULES);
  const workedDays = prorateCapDaysOk(args.standardWorkingDaysStr) ? args.standardWorkingDaysStr : '26';
  const capTrimmed = args.prorateCapDaysStr.trim();
  const capValid = capTrimmed === '' || prorateCapDaysOk(capTrimmed);

  if (!amountOk(args.dailyRateStr) || !capValid) {
    return {
      valid: false,
      dailyRate: '0',
      effectiveDays: workedDays,
      cappedByDays: false,
      estimatedMonthlyTotal: '0',
      capLimit: capInfo.cap,
      exemptAmount: '0',
      taxableAmount: '0',
      capExceeded: false,
    };
  }

  const dailyRateDec = money(args.dailyRateStr);
  const capDec = money(capInfo.cap);
  const exemptTrimmed = args.dailyExemptStr.trim();
  let dailyExemptRate: string;
  if (exemptTrimmed !== '') {
    if (!nonNegAmountOk(exemptTrimmed) || money(exemptTrimmed).greaterThan(dailyRateDec)) {
      return {
        valid: false,
        dailyRate: toMoney(dailyRateDec),
        effectiveDays: workedDays,
        cappedByDays: false,
        estimatedMonthlyTotal: '0',
        capLimit: capInfo.cap,
        exemptAmount: '0',
        taxableAmount: '0',
        capExceeded: true,
      };
    }
    dailyExemptRate = exemptTrimmed;
  } else if (capDec.greaterThan(0)) {
    // Match backend resolveValidatedAllowanceSplit: omitted taxExemptAmount defaults to min(amount, cap)
    // for every allowance code with a statutory cap (lunch, phone, transport, uniform).
    dailyExemptRate = dailyRateDec.lessThanOrEqualTo(capDec) ? args.dailyRateStr : capInfo.cap;
  } else {
    dailyExemptRate = '0';
  }

  const calc = calculatePerWorkedDayAllowance({
    code: args.code,
    dailyRate: args.dailyRateStr,
    dailyTaxExemptRate: dailyExemptRate,
    workedDays,
    prorateCapDays: capTrimmed === '' ? null : capTrimmed,
    month: args.refMonth,
    rules: PAYROLL_RULES,
    minorUnits: args.minorUnits ?? 0,
  });

  return {
    valid: true,
    dailyRate: calc.dailyRate,
    effectiveDays: calc.effectiveDays,
    cappedByDays: calc.capped,
    estimatedMonthlyTotal: calc.amount,
    capLimit: calc.capLimit,
    exemptAmount: calc.taxExemptAmount,
    taxableAmount: calc.taxableAmount,
    capExceeded: calc.capExceeded,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// 1. Recurring PIT-Split Monthly Allowances Panel
// ---------------------------------------------------------------------------------------------------------------------

export function HrRecurringAllowancesPanel({
  legalEntityId,
  standardWorkingDays = '26',
  employeesOverride,
  allowancesOverride,
  initialCalcBasis = 'flat_monthly',
}: {
  legalEntityId?: string;
  standardWorkingDays?: string;
  employeesOverride?: ReadonlyArray<{ id: string; name: string }>;
  allowancesOverride?: ReadonlyArray<HrRecurringAllowanceView>;
  initialCalcBasis?: HrRecurringAllowanceCalcBasis;
}) {
  const t = useTranslations('hrPayroll.stage8c');
  const tPayroll = useTranslations('hrPayroll');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const isVndOrg = orgCurrency === 'VND';
  const locale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const refMonth = vietnamToday().slice(0, 7);

  const [showInactive, setShowInactive] = useState(false);
  const [employeeId, setEmployeeId] = useState(employeesOverride?.[0]?.id ?? '');
  const [code, setCode] = useState<HrRecurringAllowanceCode>('lunch');
  const [calcBasis, setCalcBasis] = useState<HrRecurringAllowanceCalcBasis>(initialCalcBasis);
  const [prorateCapDays, setProrateCapDays] = useState('');
  const [label, setLabel] = useState('');
  const [amount, setAmount, resetAmount] = useHrCurrencyDefault((c) =>
    c !== 'VND' ? '' : initialCalcBasis === 'per_worked_day' ? '50000' : '730000',
  );
  const [taxExemptAmount, setTaxExemptAmount] = useState('');
  const [namedInContract, setNamedInContract] = useState(true);
  const [effectiveFrom, setEffectiveFrom] = useState('');
  const [effectiveTo, setEffectiveTo] = useState('');
  const [note, setNote] = useState('');

  const employeesQ = useQuery({
    ...orpc.hr.payroll.employees.list.queryOptions({
      input: { status: 'active', limit: 200, ...(legalEntityId ? { legalEntityId } : {}) },
    }),
    enabled: employeesOverride === undefined,
    ...ONCE,
  });

  const allowancesQ = useQuery({
    ...orpc.hr.payroll.recurringAllowances.list.queryOptions({
      input: {
        activeOnly: !showInactive,
        limit: 200,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: allowancesOverride === undefined,
    ...ONCE,
  });

  const employees = useMemo(
    () =>
      employeesOverride ??
      (employeesQ.data ?? []).map((e) => ({
        id: e.id,
        name: e.displayName,
      })),
    [employeesOverride, employeesQ.data],
  );

  const selectedEmpId = employeeId || employees[0]?.id || '';
  const defaultLabel = label.trim() || t(`allowanceCodes.${code}`);
  const maxAllowanceDecimals = Math.min(hrCurrencyMinorUnits(orgCurrency), 2);
  const normalizedAmount = normalizeHrCurrencyInput(amount, orgCurrency, locale, maxAllowanceDecimals);
  const allowanceAmountInvalid = amount.trim() !== '' && !amountOk(normalizedAmount);
  const normalizedExempt =
    isVndOrg && taxExemptAmount.trim() !== ''
      ? normalizeHrCurrencyInput(taxExemptAmount, orgCurrency, locale, maxAllowanceDecimals)
      : '';
  const exemptValid =
    !isVndOrg || taxExemptAmount.trim() === '' || (normalizedExempt !== '' && nonNegAmountOk(normalizedExempt));
  const preview = computeLiveAllowancePreview(
    code,
    normalizedAmount,
    normalizedExempt,
    refMonth,
    hrCurrencyMinorUnits(orgCurrency),
  );
  const perDayPreview = computePerWorkedDayAllowancePreview({
    code,
    dailyRateStr: normalizedAmount,
    dailyExemptStr: normalizedExempt,
    standardWorkingDaysStr: standardWorkingDays,
    prorateCapDaysStr: prorateCapDays,
    refMonth,
    minorUnits: hrCurrencyMinorUnits(orgCurrency),
  });
  const capDaysInvalid =
    calcBasis === 'per_worked_day' && prorateCapDays.trim() !== '' && !prorateCapDaysOk(prorateCapDays.trim());

  const createMut = useMutation({
    mutationFn: () =>
      client.hr.payroll.recurringAllowances.create({
        employeeId: selectedEmpId,
        code,
        label: defaultLabel,
        amount: normalizedAmount,
        calcBasis,
        ...(calcBasis === 'per_worked_day' && prorateCapDays.trim() !== ''
          ? { prorateCapDays: prorateCapDays.trim() }
          : {}),
        ...(isVndOrg && normalizedExempt !== '' ? { taxExemptAmount: normalizedExempt } : {}),
        namedInContract,
        ...(effectiveFrom ? { effectiveFrom } : {}),
        ...(effectiveTo ? { effectiveTo } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      }),
    onSuccess: async () => {
      setLabel('');
      setTaxExemptAmount('');
      setProrateCapDays('');
      setNote('');
      await refreshHr();
    },
  });

  const deactivateMut = useMutation({
    mutationFn: (allowanceId: string) => client.hr.payroll.recurringAllowances.deactivate({ allowanceId }),
    onSuccess: refreshHr,
  });

  const rows = allowancesOverride ?? allowancesQ.data ?? [];
  const canSubmit =
    selectedEmpId !== '' &&
    amountOk(normalizedAmount) &&
    !capDaysInvalid &&
    exemptValid &&
    (!isVndOrg || (calcBasis === 'per_worked_day' ? perDayPreview.valid : !preview.capExceeded)) &&
    (!effectiveFrom || !effectiveTo || effectiveTo >= effectiveFrom);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || createMut.isPending) return;
    createMut.mutate();
  };

  return (
    <Card className="mb-6 block p-4" data-testid="hr-stage8c-allowances-panel">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-base font-semibold text-foreground">{t('allowancesTitle')}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('allowancesSubtitle')}</p>
        </div>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <Checkbox
            checked={showInactive}
            onCheckedChange={(checked) => setShowInactive(Boolean(checked))}
            data-testid="hr-allowance-show-inactive"
          />
          {t('allowanceShowInactive')}
        </label>
      </div>

      {employees.length > 0 && (
        <form onSubmit={handleSubmit} className="mb-4 space-y-3 rounded-md border bg-muted/20 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-1">
              <Label>{t('allowanceCalcBasis')}</Label>
              <SegmentedControl
                size="sm"
                value={calcBasis}
                onValueChange={(next) => {
                  const basis = next === 'per_worked_day' ? 'per_worked_day' : 'flat_monthly';
                  setCalcBasis(basis);
                  if (basis === 'flat_monthly') {
                    setProrateCapDays('');
                    if (isVndOrg && amount === '50000') resetAmount('730000');
                  } else if (isVndOrg && amount === '730000') {
                    resetAmount('50000');
                  }
                }}
                aria-label={t('allowanceCalcBasis')}
                data-testid="hr-allowance-calc-basis"
              >
                {HR_RECURRING_ALLOWANCE_CALC_BASES.map((basis) => (
                  <SegmentedControlItem
                    key={basis}
                    value={basis}
                    className={PHONE_TARGET}
                    data-testid={`hr-allowance-calc-basis-${basis}`}
                  >
                    {t(`allowanceCalcBases.${basis}`)}
                  </SegmentedControlItem>
                ))}
              </SegmentedControl>
            </div>
            {calcBasis === 'per_worked_day' && (
              <div className="w-44 space-y-1">
                <Label htmlFor="hr-allow-cap-days">{t('allowanceProrateCapDays')}</Label>
                <Input
                  id="hr-allow-cap-days"
                  className={PHONE_TARGET}
                  inputMode="decimal"
                  value={prorateCapDays}
                  placeholder={t('allowanceProrateCapDaysPlaceholder')}
                  onChange={(e) => setProrateCapDays(normalizeNumeric(e.target.value))}
                  data-testid="hr-allowance-prorate-cap-days"
                />
              </div>
            )}
          </div>
          {capDaysInvalid && <ErrorText>{t('allowanceProrateCapDaysInvalid')}</ErrorText>}

          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1">
              <Label htmlFor="hr-allow-emp">{t('allowanceEmployee')}</Label>
              <NativeSelect
                id="hr-allow-emp"
                className={PHONE_SELECT}
                value={selectedEmpId}
                onChange={(e) => setEmployeeId(e.target.value)}
                data-testid="hr-allowance-employee"
              >
                {employees.map((emp) => (
                  <NativeSelectOption key={emp.id} value={emp.id}>
                    {emp.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-allow-code">{t('allowanceCode')}</Label>
              <NativeSelect
                id="hr-allow-code"
                className={PHONE_SELECT}
                value={code}
                onChange={(e) => setCode(e.target.value as HrRecurringAllowanceCode)}
                data-testid="hr-allowance-code"
              >
                {HR_RECURRING_ALLOWANCE_CODES.map((c) => (
                  <NativeSelectOption key={c} value={c}>
                    {t(`allowanceCodes.${c}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-allow-label">{t('allowanceLabel')}</Label>
              <Input
                id="hr-allow-label"
                className={PHONE_TARGET}
                value={label}
                maxLength={120}
                placeholder={t('allowanceLabelPlaceholder')}
                onChange={(e) => setLabel(e.target.value)}
                data-testid="hr-allowance-label"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-allow-amount">
                {calcBasis === 'per_worked_day'
                  ? t('allowanceDailyAmount', { currency: orgCurrency })
                  : t('allowanceAmount', { currency: orgCurrency })}
              </Label>
              <Input
                id="hr-allow-amount"
                className={PHONE_TARGET}
                inputMode="decimal"
                value={amount}
                aria-invalid={allowanceAmountInvalid || undefined}
                aria-describedby={allowanceAmountInvalid ? 'hr-allow-amount-err' : undefined}
                onChange={(e) => setAmount(sanitizeHrMoneyInput(e.target.value))}
                data-testid="hr-allowance-amount"
              />
              {allowanceAmountInvalid && (
                <p
                  id="hr-allow-amount-err"
                  role="alert"
                  className="text-xs text-destructive"
                  data-testid="hr-allowance-amount-error"
                >
                  {tPayroll('globalDeductionRules.validation.flatAmount', {
                    currency: orgCurrency,
                    decimals: String(maxAllowanceDecimals),
                  })}
                </p>
              )}
            </div>

            {isVndOrg && (
              <div className="space-y-1">
                <Label htmlFor="hr-allow-exempt">
                  {calcBasis === 'per_worked_day' ? t('allowanceDailyExempt') : t('allowanceExempt')}
                </Label>
                <Input
                  id="hr-allow-exempt"
                  className={PHONE_TARGET}
                  inputMode="decimal"
                  value={taxExemptAmount}
                  placeholder={
                    money(preview.capLimit).greaterThan(0)
                      ? t('allowanceExemptAutoHint', { cap: f.money(preview.capLimit) })
                      : '0'
                  }
                  onChange={(e) => setTaxExemptAmount(sanitizeHrMoneyInput(e.target.value))}
                  data-testid="hr-allowance-exempt"
                />
              </div>
            )}

            <div className="space-y-1">
              <Label htmlFor="hr-allow-from">{t('allowanceEffectiveFrom')}</Label>
              <Input
                id="hr-allow-from"
                type="date"
                className={PHONE_TARGET}
                value={effectiveFrom}
                onChange={(e) => setEffectiveFrom(e.target.value)}
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-allow-to">{t('allowanceEffectiveTo')}</Label>
              <Input
                id="hr-allow-to"
                type="date"
                className={PHONE_TARGET}
                value={effectiveTo}
                onChange={(e) => setEffectiveTo(e.target.value)}
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-allow-note">{t('allowanceNote')}</Label>
              <Input
                id="hr-allow-note"
                className={PHONE_TARGET}
                value={note}
                maxLength={1000}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>
          </div>

          {calcBasis === 'per_worked_day' && perDayPreview.valid && (
            <div
              className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-background/80 px-3 py-2 text-xs"
              data-testid="hr-allowance-per-day-preview"
            >
              <span className="font-medium text-foreground tabular-nums">
                {t('allowancePerDayRatePreview', {
                  rate: f.money(perDayPreview.dailyRate),
                  days: perDayPreview.effectiveDays,
                  total: f.money(perDayPreview.estimatedMonthlyTotal),
                })}
              </span>
              {isVndOrg &&
                (money(perDayPreview.capLimit).greaterThan(0) ? (
                  <Badge
                    variant={perDayPreview.capExceeded ? 'warning' : 'secondary'}
                    data-testid="hr-allowance-per-day-pit-split"
                  >
                    {t('allowancePerDayPitSplitBadge', {
                      exempt: f.money(perDayPreview.exemptAmount),
                      taxable: f.money(perDayPreview.taxableAmount),
                      cap: f.money(perDayPreview.capLimit),
                    })}
                  </Badge>
                ) : (
                  <Badge variant="outline" data-testid="hr-allowance-per-day-pit-split">
                    {t('allowanceFullyTaxableBadge')}
                  </Badge>
                ))}
              {perDayPreview.cappedByDays && (
                <Badge variant="outline">
                  {t('allowancePerDayCapApplied', { days: perDayPreview.effectiveDays })}
                </Badge>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              {isVndOrg && (
                <>
                  <Badge variant={money(preview.capLimit).greaterThan(0) ? 'secondary' : 'outline'}>
                    {money(preview.capLimit).greaterThan(0)
                      ? t('allowanceCapBadge', { cap: f.money(preview.capLimit) })
                      : t('allowanceFullyTaxableBadge')}
                  </Badge>
                  <span className="text-muted-foreground" data-testid="hr-allowance-taxable-preview">
                    {t('allowanceTaxablePreview', {
                      amount: f.money(
                        calcBasis === 'per_worked_day' && perDayPreview.valid
                          ? perDayPreview.taxableAmount
                          : preview.taxableAmount,
                      ),
                    })}
                  </span>
                </>
              )}
              <label className="ml-2 flex min-h-11 cursor-pointer items-center gap-1.5 text-foreground">
                <Checkbox
                  checked={namedInContract}
                  onCheckedChange={(checked) => setNamedInContract(Boolean(checked))}
                />
                {t('allowanceNamedInContract')}
              </label>
            </div>
            <Button
              type="submit"
              size="sm"
              className={PHONE_TARGET}
              loading={createMut.isPending}
              disabled={!canSubmit}
              data-testid="hr-allowance-submit"
            >
              {t('allowanceAddBtn')}
            </Button>
          </div>
          {createMut.error && <ErrorText>{errorMessage(createMut.error)}</ErrorText>}
        </form>
      )}

      {allowancesOverride === undefined && allowancesQ.isPending ? (
        <TableSkeleton columns={6} rows={3} />
      ) : allowancesQ.error ? (
        <ErrorText>{errorMessage(allowancesQ.error)}</ErrorText>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="hr-allowance-empty">
          {t('allowanceEmpty')}
        </p>
      ) : (
        <DataTable
          head={[
            t('allowanceColEmployee'),
            t('allowanceColItem'),
            t('allowanceColTotal'),
            t('allowanceColExempt'),
            t('allowanceColTaxable'),
            t('allowanceColStatus'),
            '',
          ]}
          numeric={[2, 3, 4]}
        >
          {rows.map((row) => (
            <TableRow key={row.id} data-testid="hr-allowance-row">
              <TableCell className="font-medium">{row.employeeName}</TableCell>
              <TableCell>
                <div>{row.label}</div>
                <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                  <span>{t(`allowanceCodes.${row.code}`)}</span>
                  <Badge
                    variant={row.calcBasis === 'per_worked_day' ? 'secondary' : 'outline'}
                    data-testid="hr-allowance-row-basis"
                  >
                    {t(`allowanceCalcBases.${row.calcBasis}`)}
                  </Badge>
                  {row.calcBasis === 'per_worked_day' && row.prorateCapDays !== null && (
                    <span className="tabular-nums">
                      ({t('allowanceRowCapDays', { days: row.prorateCapDays })})
                    </span>
                  )}
                </div>
              </TableCell>
              <TableCell className={NUM}>
                {f.money(row.amount)}
                {row.calcBasis === 'per_worked_day' && (
                  <span className="ml-1 text-xs text-muted-foreground">{t('allowancePerDayUnit')}</span>
                )}
              </TableCell>
              <TableCell className={NUM}>{f.money(row.taxExemptAmount)}</TableCell>
              <TableCell className={NUM}>{f.money(row.taxableAmount)}</TableCell>
              <TableCell>
                <Badge variant={row.active ? 'success' : 'outline'}>
                  {row.active ? t('allowanceActive') : t('allowanceInactive')}
                </Badge>
              </TableCell>
              <TableCell className="text-right">
                {row.active && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={PHONE_TARGET}
                    aria-label={`${t('allowanceDeactivateBtn')}: ${row.employeeName} - ${row.label}`}
                    loading={deactivateMut.isPending && deactivateMut.variables === row.id}
                    disabled={deactivateMut.isPending}
                    onClick={() => deactivateMut.mutate(row.id)}
                    data-testid="hr-allowance-deactivate"
                  >
                    {t('allowanceDeactivateBtn')}
                  </Button>
                )}
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}
      {deactivateMut.error && <ErrorText>{errorMessage(deactivateMut.error)}</ErrorText>}
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// 2. KPI Bonuses & Sales Commissions Panel (mounted in Pay Run Sheet)
// ---------------------------------------------------------------------------------------------------------------------

export function HrKpiCommissionsPanel({
  legalEntityId,
  month,
  draft,
  employees,
  entriesOverride,
  onChanged,
}: {
  legalEntityId: string;
  month: string;
  draft: boolean;
  employees: ReadonlyArray<{ id: string; name: string }>;
  entriesOverride?: ReadonlyArray<HrKpiCommissionView>;
  onChanged?: () => void;
}) {
  const t = useTranslations('hrPayroll.stage8c');
  const f = useFormat();
  const kpiOrgCurrency = useHrCurrency();
  const kpiLocale: Locale = useLocale() === 'vi' ? 'vi' : 'en';

  const [employeeId, setEmployeeId] = useState(employees[0]?.id ?? '');
  const [kind, setKind] = useState<HrKpiCommissionKind>('kpi_bonus');
  const [amount, setAmount] = useState('');
  const [title, setTitle] = useState('');
  const [note, setNote] = useState('');
  const normalizedKpiAmount = normalizeHrCurrencyInput(amount, kpiOrgCurrency, kpiLocale, 2);
  const kpiAmountValid = amountOk(normalizedKpiAmount);
  const kpiAmountInvalid = amount.trim() !== '' && !kpiAmountValid;

  const listQ = useQuery({
    ...orpc.hr.payroll.kpiCommissions.list.queryOptions({
      input: { legalEntityId, periodMonth: month, limit: 200 },
    }),
    enabled: entriesOverride === undefined,
    ...ONCE,
  });

  const selectedEmpId = employeeId || employees[0]?.id || '';
  const afterChange = async () => {
    await refreshHr();
    onChanged?.();
  };

  const createMut = useMutation({
    mutationFn: () =>
      client.hr.payroll.kpiCommissions.create({
        employeeId: selectedEmpId,
        periodMonth: month,
        kind,
        amount: normalizedKpiAmount,
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      }),
    onSuccess: async () => {
      setAmount('');
      setTitle('');
      setNote('');
      await afterChange();
    },
  });

  const approveMut = useMutation({
    mutationFn: (entryId: string) => client.hr.payroll.kpiCommissions.approve({ entryId }),
    onSuccess: afterChange,
  });

  const rejectMut = useMutation({
    mutationFn: (entryId: string) => client.hr.payroll.kpiCommissions.reject({ entryId }),
    onSuccess: afterChange,
  });

  const cancelMut = useMutation({
    mutationFn: (entryId: string) => client.hr.payroll.kpiCommissions.cancel({ entryId }),
    onSuccess: afterChange,
  });

  const rows = entriesOverride ?? listQ.data ?? [];
  const busy = approveMut.isPending || rejectMut.isPending || cancelMut.isPending;

  const handleCreate = (event: FormEvent) => {
    event.preventDefault();
    if (!draft || !selectedEmpId || !kpiAmountValid || createMut.isPending) return;
    createMut.mutate();
  };

  return (
    <Card className="mb-4 block p-4" data-testid="hr-stage8c-kpi-panel">
      <div className="mb-3">
        <h3 className="text-base font-semibold text-foreground">{t('kpiTitle', { month })}</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">{t('kpiSubtitle')}</p>
      </div>

      {!draft ? (
        <p className="mb-3 text-xs font-medium text-muted-foreground" data-testid="hr-kpi-locked-notice">
          {t('kpiLockedNotice', { month })}
        </p>
      ) : (
        employees.length > 0 && (
          <form onSubmit={handleCreate} className="mb-4 space-y-3 rounded-md border bg-muted/20 p-3">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1">
                <Label htmlFor={`hr-kpi-emp-${month}`}>{t('kpiEmployee')}</Label>
                <NativeSelect
                  id={`hr-kpi-emp-${month}`}
                  className={PHONE_SELECT}
                  value={selectedEmpId}
                  onChange={(e) => setEmployeeId(e.target.value)}
                  data-testid="hr-kpi-employee"
                >
                  {employees.map((emp) => (
                    <NativeSelectOption key={emp.id} value={emp.id}>
                      {emp.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor={`hr-kpi-kind-${month}`}>{t('kpiKind')}</Label>
                <NativeSelect
                  id={`hr-kpi-kind-${month}`}
                  className={PHONE_SELECT}
                  value={kind}
                  onChange={(e) => setKind(e.target.value as HrKpiCommissionKind)}
                  data-testid="hr-kpi-kind"
                >
                  {HR_KPI_COMMISSION_KINDS.map((k) => (
                    <NativeSelectOption key={k} value={k}>
                      {t(`kpiKinds.${k}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor={`hr-kpi-amount-${month}`}>{t('kpiAmount', { currency: kpiOrgCurrency })}</Label>
                <Input
                  id={`hr-kpi-amount-${month}`}
                  className={PHONE_TARGET}
                  inputMode="decimal"
                  value={amount}
                  aria-invalid={kpiAmountInvalid || undefined}
                  onChange={(e) => setAmount(sanitizeHrMoneyInput(e.target.value))}
                  data-testid="hr-kpi-amount"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`hr-kpi-title-${month}`}>{t('kpiItemTitle')}</Label>
                <Input
                  id={`hr-kpi-title-${month}`}
                  className={PHONE_TARGET}
                  value={title}
                  maxLength={200}
                  placeholder={t('kpiItemTitlePlaceholder')}
                  onChange={(e) => setTitle(e.target.value)}
                  data-testid="hr-kpi-title"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-end justify-between gap-3">
              <div className="min-w-56 flex-1 space-y-1">
                <Label htmlFor={`hr-kpi-note-${month}`}>{t('kpiNote')}</Label>
                <Input
                  id={`hr-kpi-note-${month}`}
                  className={PHONE_TARGET}
                  value={note}
                  maxLength={1000}
                  onChange={(e) => setNote(e.target.value)}
                />
              </div>
              <Button
                type="submit"
                size="sm"
                className={PHONE_TARGET}
                loading={createMut.isPending}
                disabled={!selectedEmpId || !kpiAmountValid}
                data-testid="hr-kpi-submit"
              >
                {t('kpiAddBtn')}
              </Button>
            </div>
            {createMut.error && <ErrorText>{errorMessage(createMut.error)}</ErrorText>}
          </form>
        )
      )}

      {entriesOverride === undefined && listQ.isPending ? (
        <TableSkeleton columns={5} rows={2} />
      ) : listQ.error ? (
        <ErrorText>{errorMessage(listQ.error)}</ErrorText>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="hr-kpi-empty">
          {t('kpiEmpty', { month })}
        </p>
      ) : (
        <DataTable
          head={[t('kpiColEmployee'), t('kpiColKind'), t('kpiColTitle'), t('kpiColAmount'), t('kpiColStatus'), '']}
          numeric={[3]}
        >
          {rows.map((row) => (
            <TableRow key={row.id} data-testid="hr-kpi-row">
              <TableCell className="font-medium">{row.employeeName}</TableCell>
              <TableCell>{t(`kpiKinds.${row.kind}`)}</TableCell>
              <TableCell className="text-xs text-muted-foreground">{row.title ?? '-'}</TableCell>
              <TableCell className={NUM}>{f.money(row.amount)}</TableCell>
              <TableCell>
                <Badge variant={KPI_STATUS_BADGE[row.status]}>{t(`kpiStatuses.${row.status}`)}</Badge>
              </TableCell>
              <TableCell className="text-right">
                {draft && row.status === 'draft' && (
                  <div className="flex flex-wrap justify-end gap-1.5">
                    {row.canApprove && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        aria-label={`${t('kpiApproveBtn')}: ${row.employeeName}`}
                        loading={approveMut.isPending && approveMut.variables === row.id}
                        disabled={busy}
                        onClick={() => approveMut.mutate(row.id)}
                        data-testid="hr-kpi-approve"
                      >
                        {t('kpiApproveBtn')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      aria-label={`${t('kpiRejectBtn')}: ${row.employeeName}`}
                      loading={rejectMut.isPending && rejectMut.variables === row.id}
                      disabled={busy}
                      onClick={() => rejectMut.mutate(row.id)}
                      data-testid="hr-kpi-reject"
                    >
                      {t('kpiRejectBtn')}
                    </Button>
                    {row.canCancel && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        aria-label={`${t('kpiCancelBtn')}: ${row.employeeName}`}
                        loading={cancelMut.isPending && cancelMut.variables === row.id}
                        disabled={busy}
                        onClick={() => cancelMut.mutate(row.id)}
                        data-testid="hr-kpi-cancel"
                      >
                        {t('kpiCancelBtn')}
                      </Button>
                    )}
                  </div>
                )}
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}

      {approveMut.error &&
        (isStepUpRequired(approveMut.error) ? (
          <div className="mt-3">
            <StepUpPrompt
              action={t('kpiApproveBtn')}
              onVerified={() => {
                if (approveMut.variables) approveMut.mutate(approveMut.variables);
              }}
              onCancel={() => approveMut.reset()}
            />
          </div>
        ) : (
          <ErrorText>{errorMessage(approveMut.error)}</ErrorText>
        ))}
      {rejectMut.error && <ErrorText>{errorMessage(rejectMut.error)}</ErrorText>}
      {cancelMut.error && <ErrorText>{errorMessage(cancelMut.error)}</ErrorText>}
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// 3. Interactive `decimal.js` Salary Raise Simulator + Ly Impact Summary Panel
// ---------------------------------------------------------------------------------------------------------------------

export function HrRaiseSimulatorPanel({
  legalEntityId,
  orgSlug,
  defaultOpen = false,
  simulationOverride,
  impactOverride,
}: {
  legalEntityId?: string;
  orgSlug?: string | undefined;
  defaultOpen?: boolean;
  simulationOverride?: HrRaiseSimulateResult;
  impactOverride?: HrRaiseImpactResult;
}) {
  const t = useTranslations('hrPayroll.stage8c');
  const f = useFormat();
  const raiseOrgCurrency = useHrCurrency();
  const raiseHasDecimals = hrCurrencyMinorUnits(raiseOrgCurrency) > 0;
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const [open, setOpen] = useState(defaultOpen || simulationOverride !== undefined);
  const [month, setMonth] = useState(() => simulationOverride?.month ?? vietnamToday().slice(0, 7));
  const [defaultMode, setDefaultMode] = useState<HrRaiseMode>('percent');
  const [defaultValue, setDefaultValue] = useState('10');
  const [effectiveFrom, setEffectiveFrom] = useState(() => vietnamToday());
  const [overridesByEmp, setOverridesByEmp] = useState<Record<string, { mode: HrRaiseMode; value: string }>>({});
  const [appliedIds, setAppliedIds] = useState<Record<string, boolean>>({});
  const [impact, setImpact] = useState<HrRaiseImpactResult | null>(impactOverride ?? null);

  const normalizedDefaultValue =
    defaultMode === 'percent'
      ? defaultValue
      : normalizeHrCurrencyInput(defaultValue, raiseOrgCurrency, locale, 2);
  const validDefault =
    defaultMode === 'percent' ? percentOk(defaultValue) : nonNegAmountOk(normalizedDefaultValue);
  const defaultValueInvalid = defaultValue.trim() !== '' && !validDefault;
  const overridesList: HrRaiseOverrideItem[] = useMemo(
    () =>
      Object.entries(overridesByEmp).flatMap<HrRaiseOverrideItem>(([empId, ov]) => {
        if (ov.mode === 'percent') {
          return percentOk(ov.value) ? [{ employeeId: empId, mode: ov.mode, value: ov.value }] : [];
        }
        const parsed = normalizeHrCurrencyInput(ov.value, raiseOrgCurrency, locale, 2);
        return nonNegAmountOk(parsed) ? [{ employeeId: empId, mode: ov.mode, value: parsed }] : [];
      }),
    [overridesByEmp, raiseOrgCurrency, locale],
  );

  const simQ = useQuery({
    ...orpc.hr.payroll.raiseSimulator.simulate.queryOptions({
      input: {
        month,
        defaultMode,
        defaultValue: validDefault ? normalizedDefaultValue : '0',
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(overridesList.length > 0 ? { overrides: overridesList } : {}),
      },
    }),
    enabled: open && simulationOverride === undefined && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) && validDefault,
    ...ONCE,
  });

  const askLyMut = useMutation({
    mutationFn: () =>
      client.hr.payroll.raiseSimulator.impactSummary({
        month,
        defaultMode,
        defaultValue: validDefault ? normalizedDefaultValue : '0',
        lang: locale,
        ...(legalEntityId ? { legalEntityId } : {}),
        ...(overridesList.length > 0 ? { overrides: overridesList } : {}),
      }),
    onSuccess: (res) => setImpact(res),
  });

  const applyMut = useMutation({
    mutationFn: (vars: { employeeId: string; newBaseWage: string; effectiveFrom: string }) =>
      client.hr.payroll.raiseSimulator.applyRaise(vars),
    onSuccess: async (_res, vars) => {
      setAppliedIds((prev) => ({ ...prev, [vars.employeeId]: true }));
      await refreshHr();
    },
  });

  const sim = simulationOverride ?? simQ.data;
  const targetAppraisals = safeHrHref('/hr/employees?tab=records&section=appraisals') ?? '/hr';
  const trimmedSlug = orgSlug?.trim() ?? '';
  const stage47Href = trimmedSlug && !/[\\/\s?#]/.test(trimmedSlug)
    ? `/${encodeURIComponent(trimmedSlug)}${targetAppraisals}`
    : targetAppraisals;

  return (
    <Card className="mb-6 block p-4" data-testid="hr-stage8c-raise-simulator">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-semibold text-foreground">{t('simTitle')}</h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{t('simSubtitle')}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={PHONE_TARGET}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          data-testid="hr-raise-sim-toggle"
        >
          {open ? t('simToggleClose') : t('simToggleOpen')}
        </Button>
      </div>

      <Alert className="mt-3" data-testid="hr-raise-sim-stage47-banner">
        <AlertTitle>{t('simStage47BannerTitle')}</AlertTitle>
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
          <span>{t('simStage47BannerBody')}</span>
          <a
            href={stage47Href}
            className="inline-flex min-h-11 items-center font-medium text-link underline"
            data-testid="hr-raise-sim-stage47-link"
          >
            {t('simStage47BannerCta')}
          </a>
        </AlertDescription>
      </Alert>

      {open && (
        <div className="mt-4 space-y-4">
          <div className="grid gap-3 rounded-md border bg-muted/20 p-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1">
              <Label htmlFor="hr-sim-month">{t('simMonth')}</Label>
              <Input
                id="hr-sim-month"
                type="month"
                className={PHONE_TARGET}
                value={month}
                onChange={(e) => {
                  setMonth(e.target.value);
                  setImpact(null);
                }}
                data-testid="hr-sim-month"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-sim-mode">{t('simMode')}</Label>
              <NativeSelect
                id="hr-sim-mode"
                className={PHONE_SELECT}
                value={defaultMode}
                onChange={(e) => {
                  const next = e.target.value as HrRaiseMode;
                  setDefaultMode(next);
                  setDefaultValue(next === 'percent' ? '10' : raiseOrgCurrency === 'VND' ? '1500000' : '');
                  setImpact(null);
                }}
                data-testid="hr-sim-mode"
              >
                {HR_RAISE_MODES.map((m) => (
                  <NativeSelectOption key={m} value={m}>
                    {m === 'percent' ? t('simModePercent') : t('simModeAmount', { currency: raiseOrgCurrency })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-sim-value">
                {defaultMode === 'percent' ? t('simValuePercent') : t('simValueAmount', { currency: raiseOrgCurrency })}
              </Label>
              <Input
                id="hr-sim-value"
                className={PHONE_TARGET}
                inputMode="decimal"
                value={defaultValue}
                aria-invalid={defaultValueInvalid || undefined}
                onChange={(e) => {
                  setDefaultValue(
                    defaultMode === 'percent'
                      ? normalizeNumeric(e.target.value)
                      : sanitizeHrMoneyInput(e.target.value),
                  );
                  setImpact(null);
                }}
                data-testid="hr-sim-value"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor="hr-sim-effective">{t('simEffectiveFrom')}</Label>
              <Input
                id="hr-sim-effective"
                type="date"
                className={PHONE_TARGET}
                value={effectiveFrom}
                onChange={(e) => setEffectiveFrom(e.target.value)}
                data-testid="hr-sim-effective-from"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {simulationOverride === undefined && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                loading={simQ.isFetching}
                disabled={!validDefault}
                onClick={() => void simQ.refetch()}
                data-testid="hr-sim-recalc"
              >
                {t('simRunBtn')}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              loading={askLyMut.isPending}
              disabled={!validDefault || (sim?.rows.length ?? 0) === 0}
              onClick={() => askLyMut.mutate()}
              data-testid="hr-sim-ask-ly"
            >
              {askLyMut.isPending ? t('simAskingLy') : t('simAskLyBtn')}
            </Button>
            {Object.keys(overridesByEmp).length > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => {
                  setOverridesByEmp({});
                  setImpact(null);
                }}
              >
                {t('simResetOverrides')}
              </Button>
            )}
          </div>

          {askLyMut.error && <ErrorText>{errorMessage(askLyMut.error)}</ErrorText>}

          {impact && (
            <div
              className="space-y-2 rounded-md border bg-muted/30 p-3 text-sm"
              data-testid="hr-sim-ly-impact"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="proposal">{t('simLyBadge')}</Badge>
                <span className="font-medium text-foreground">{t('simLyTitle')}</span>
              </div>
              <p className="text-foreground">{impact.summary}</p>
              {impact.highlights.length > 0 && (
                <ul className="list-disc space-y-1 pl-5 text-xs text-foreground">
                  {impact.highlights.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              )}
              {!impact.ai.ok && (
                <p className="text-xs text-muted-foreground" data-testid="hr-sim-ly-off-notice">
                  {t('simLyOffNotice')}
                </p>
              )}
              <p className="text-xs text-subtle-foreground">{t('simLySafetyNote')}</p>
            </div>
          )}

          {simulationOverride === undefined && simQ.isPending ? (
            <TableSkeleton columns={7} rows={3} />
          ) : simQ.error ? (
            <ErrorText>{errorMessage(simQ.error)}</ErrorText>
          ) : !sim || sim.rows.length === 0 ? (
            <p className="text-sm text-muted-foreground" data-testid="hr-sim-empty">
              {t('simEmpty')}
            </p>
          ) : (
            <>
              <div
                className="grid gap-3 rounded-md border bg-background p-3 text-sm sm:grid-cols-3"
                data-testid="hr-sim-totals"
              >
                <div className="font-medium">
                  {t('simSummaryKpiHeadcount', {
                    raised: String(sim.totals.raisedCount),
                    total: String(sim.totals.employeeCount),
                  })}
                </div>
                <div className="font-medium tabular-nums">
                  {t('simSummaryKpiMonthly', { amount: f.money(sim.totals.deltaEmployerCost) })}
                </div>
                <div className="font-medium tabular-nums" data-testid="hr-sim-annual-delta">
                  {t('simSummaryKpiAnnual', { amount: f.money(sim.totals.annualizedDeltaEmployerCost) })}
                </div>
              </div>

              <DataTable
                head={[
                  t('simColEmployee'),
                  t('simColCurrentBase'),
                  t('simColProposedBase'),
                  t('simColAllowances'),
                  t('simColDeltaInsPit'),
                  t('simColProposedNet'),
                  t('simColDeltaCost'),
                  '',
                ]}
                numeric={[1, 2, 3, 4, 5, 6]}
              >
                {sim.rows.map((row) => {
                  const custom = overridesByEmp[row.employeeId];
                  const customInvalid =
                    custom !== undefined &&
                    custom.value.trim() !== '' &&
                    (custom.mode === 'percent'
                      ? !percentOk(custom.value)
                      : !nonNegAmountOk(normalizeHrCurrencyInput(custom.value, raiseOrgCurrency, locale, 2)));
                  const isRaised = money(row.deltaBaseWage).greaterThan(0);
                  const dateValid = /^\d{4}-\d{2}-\d{2}$/.test(effectiveFrom) && effectiveFrom > row.latestEffectiveFrom;
                  const alreadyApplied = appliedIds[row.employeeId] === true;
                  return (
                    <TableRow key={row.employeeId} data-testid="hr-sim-row">
                      <TableCell>
                        <div className="font-medium">{row.employeeName}</div>
                        {row.departmentName && (
                          <div className="text-xs text-muted-foreground">{row.departmentName}</div>
                        )}
                        <div className="mt-1 flex items-center gap-1">
                          <Input
                            aria-label={t('simOverrideLabel', { name: row.employeeName })}
                            aria-invalid={customInvalid || undefined}
                            className={`w-28 text-xs ${customInvalid ? 'border-destructive ' : ''}${PHONE_TARGET}`}
                            inputMode="decimal"
                            placeholder={
                              defaultMode === 'percent'
                                ? `${defaultValue}%`
                                : f.money(validDefault ? normalizedDefaultValue : '0')
                            }
                            value={custom?.value ?? ''}
                            onChange={(e) => {
                              const val =
                                defaultMode === 'percent'
                                  ? normalizeNumeric(e.target.value)
                                  : sanitizeHrMoneyInput(e.target.value);
                              setOverridesByEmp((prev) => {
                                if (!val) {
                                  const copy = { ...prev };
                                  delete copy[row.employeeId];
                                  return copy;
                                }
                                return { ...prev, [row.employeeId]: { mode: defaultMode, value: val } };
                              });
                              setImpact(null);
                            }}
                            data-testid={`hr-sim-override-${row.employeeId}`}
                          />
                        </div>
                      </TableCell>
                      <TableCell className={NUM}>{f.money(row.currentBaseWage)}</TableCell>
                      <TableCell className={NUM}>
                        <div className="font-medium">{f.money(row.proposedBaseWage)}</div>
                        <div className="text-xs text-muted-foreground">+{row.deltaBasePercent}%</div>
                      </TableCell>
                      <TableCell className={NUM}>
                        <div>{f.money(row.recurringAllowanceExempt)}</div>
                        <div className="text-xs text-muted-foreground">
                          {f.money(row.recurringAllowanceTaxable)}
                        </div>
                      </TableCell>
                      <TableCell className={NUM}>
                        <div>{f.money(row.deltaEmployerInsurance)}</div>
                        <div className="text-xs text-muted-foreground">{f.money(row.deltaPit)}</div>
                      </TableCell>
                      <TableCell className={NUM}>{f.money(row.proposedNet)}</TableCell>
                      <TableCell className={NUM}>
                        <div className="font-medium">{f.money(row.deltaEmployerCost)}</div>
                        <div className="text-xs text-muted-foreground">
                          {f.money(row.annualizedDeltaEmployerCost)}
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        {alreadyApplied ? (
                          <Badge variant="success" data-testid="hr-sim-applied-badge">
                            {t('simAppliedBadge')}
                          </Badge>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className={PHONE_TARGET}
                            aria-label={`${t('simApplyBtn')}: ${row.employeeName}`}
                            loading={applyMut.isPending && applyMut.variables?.employeeId === row.employeeId}
                            disabled={raiseHasDecimals || customInvalid || !isRaised || !dateValid || applyMut.isPending}
                            title={raiseHasDecimals ? t('simApplyDecimalUnsupported', { currency: raiseOrgCurrency }) : undefined}
                            onClick={() =>
                              applyMut.mutate({
                                employeeId: row.employeeId,
                                newBaseWage: row.proposedBaseWage,
                                effectiveFrom,
                              })
                            }
                            data-testid="hr-sim-apply"
                          >
                            {t('simApplyBtn')}
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </DataTable>
              {raiseHasDecimals && (
                <p className="text-xs text-muted-foreground" data-testid="hr-sim-apply-decimal-note">
                  {t('simApplyDecimalUnsupported', { currency: raiseOrgCurrency })}
                </p>
              )}
            </>
          )}

          {applyMut.error &&
            (isStepUpRequired(applyMut.error) ? (
              <div className="mt-3">
                <StepUpPrompt
                  action={t('simApplyBtn')}
                  onVerified={() => {
                    if (applyMut.variables) applyMut.mutate(applyMut.variables);
                  }}
                  onCancel={() => applyMut.reset()}
                />
              </div>
            ) : (
              <ErrorText>{errorMessage(applyMut.error)}</ErrorText>
            ))}
        </div>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// 4. Employee Self-Service Read-Only Compensation Card (`/hr/my`)
// ---------------------------------------------------------------------------------------------------------------------

export function HrSelfCompensationCard({
  dataOverride,
}: {
  dataOverride?: HrSelfCompensationResult;
}) {
  const t = useTranslations('hrMy.compensation');
  const tStage8c = useTranslations('hrPayroll.stage8c');
  const f = useFormat();

  const q = useQuery({
    ...orpc.hr.self.compensation.list.queryOptions({ input: {} }),
    enabled: dataOverride === undefined,
    ...ONCE,
  });

  const data = dataOverride ?? q.data;
  if (dataOverride === undefined && q.isPending) return <TableSkeleton columns={4} rows={2} />;
  if (q.error) return <ErrorText>{errorMessage(q.error)}</ErrorText>;
  if (!data || !data.linked) return null;

  return (
    <Card className="mt-6 block p-4" data-testid="hr-my-compensation-card">
      <h3 className="text-base font-semibold text-foreground">{t('title')}</h3>
      <p className="mt-0.5 mb-4 text-xs text-muted-foreground">{t('subtitle')}</p>

      <div className="space-y-4">
        <div>
          <h4 className="mb-2 text-sm font-medium text-foreground">{t('allowancesHeading')}</h4>
          {data.allowances.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('allowancesEmpty')}</p>
          ) : (
            <DataTable
              head={[t('colAllowance'), t('colTotal'), t('colExempt'), t('colTaxable')]}
              numeric={[1, 2, 3]}
            >
              {data.allowances.map((a) => (
                <TableRow key={a.id} data-testid="hr-my-allowance-row">
                  <TableCell className="font-medium">{a.label}</TableCell>
                  <TableCell className={NUM}>
                    {f.money(a.amount)}
                    {a.calcBasis === 'per_worked_day' && (
                      <span className="ml-1 text-xs text-muted-foreground">
                        {tStage8c('allowancePerDayUnit')}
                      </span>
                    )}
                  </TableCell>
                  <TableCell className={NUM}>{f.money(a.taxExemptAmount)}</TableCell>
                  <TableCell className={NUM}>{f.money(a.taxableAmount)}</TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}
        </div>

        <div>
          <h4 className="mb-2 text-sm font-medium text-foreground">{t('commissionsHeading')}</h4>
          {data.approvedCommissions.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('commissionsEmpty')}</p>
          ) : (
            <DataTable
              head={[t('colPeriod'), t('colKind'), t('colTitle'), t('colAmount')]}
              numeric={[3]}
            >
              {data.approvedCommissions.map((c) => (
                <TableRow key={c.id} data-testid="hr-my-commission-row">
                  <TableCell>{c.periodMonth}</TableCell>
                  <TableCell>{t(`kinds.${c.kind}`)}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{c.title ?? '-'}</TableCell>
                  <TableCell className={NUM}>{f.money(c.amount)}</TableCell>
                </TableRow>
              ))}
            </DataTable>
          )}
        </div>
      </div>
    </Card>
  );
}
