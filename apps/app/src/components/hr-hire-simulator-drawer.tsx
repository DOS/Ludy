// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 39D S39D-3 (#11137, docs/plan/payroll.md section 41):
// Instant "+1 Hire" cost & runway impact simulator drawer inside /hr/payroll (owner/admin only).
// Computes VN 23.5% capped employer statutory burden, 13th-month Tet accrual, monthly budget impact,
// and runway delta via `hr.budget.simulateHire`. Strictly non-blocking and read-only.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_REGIONS,
  type HrBudgetRegion,
  type HrBudgetSimulateHireResult,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { ErrorText, MoneyText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage } from '../lib/api.ts';
import {
  hrCurrencyMinorUnits,
  hrGrossSalaryPresets,
  useHrCurrency,
  useHrCurrencyDefault,
} from '../lib/hr-currency.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const PHONE_INPUT = 'max-md:min-h-11';
const PHONE_SELECT = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const NON_NEGATIVE_MONEY_RE = /^\d{1,16}(\.\d{1,2})?$/;

/** Normalizes localized money strings (Vietnamese or English grouping) to canonical dot-decimal format. */
export function normalizeBudgetMoneyInput(
  raw: string,
  locale: 'vi' | 'en' = 'vi',
  maxDecimals = 2,
): string {
  const compact = raw.trim().replace(/\s+/g, '');
  if (!compact || !/^[\d.,]+$/.test(compact)) return '';

  if (maxDecimals > 0) {
    const decimalRe = new RegExp(`^\\d+\\.\\d{1,${maxDecimals}}$`);
    if (decimalRe.test(compact) && !(locale === 'vi' && /^\d{1,3}\.\d{3}$/.test(compact))) {
      return compact;
    }
  }

  const groupSep = locale === 'vi' ? '.' : ',';
  const decSep = locale === 'vi' ? ',' : '.';
  const decParts = compact.split(decSep);
  if (decParts.length > 2) return '';

  const integerPart = decParts[0] ?? '';
  const decimalPart = decParts[1];
  if (!integerPart) return '';

  if (integerPart.includes(groupSep)) {
    const groups = integerPart.split(groupSep);
    const first = groups[0] ?? '';
    if (first.length === 0 || first.length > 3 || !/^\d+$/.test(first)) return '';
    for (let i = 1; i < groups.length; i += 1) {
      const grp = groups[i] ?? '';
      if (grp.length !== 3 || !/^\d{3}$/.test(grp)) return '';
    }
  }

  const cleanInteger = integerPart.replaceAll(groupSep, '');
  if (!/^\d+$/.test(cleanInteger)) return '';
  if (decimalPart !== undefined) {
    if (maxDecimals <= 0 || decimalPart.length === 0) return '';
    const fracRe = new RegExp(`^\\d{1,${maxDecimals}}$`);
    if (!fracRe.test(decimalPart)) return '';
    return `${cleanInteger}.${decimalPart}`;
  }
  return cleanInteger;
}

export function formatSignedVnd(
  formatMoney: (value: string, currency?: string) => string,
  value: string,
  currency?: string,
): string {
  const amount = money(value);
  if (amount.isZero()) return formatMoney('0', currency);
  const formatted = formatMoney(value, currency);
  return amount.greaterThan(0) ? `+${formatted}` : formatted;
}

export function formatSignedMonths(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '0';
  const d = money(trimmed);
  if (d.isZero()) return '0';
  return d.greaterThan(0) ? `+${trimmed}` : trimmed;
}

export interface HrHireSimulatorDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  legalEntityId?: string | undefined;
  month: string;
  departments: ReadonlyArray<{ id: string; name: string }>;
  workLocations: ReadonlyArray<{ id: string; name: string }>;
  defaultIncludeUnionFee?: boolean | undefined;
  defaultIncludeTetAccrual?: boolean | undefined;
  /** Optional pre-populated simulation result for SSR and unit tests. */
  resultOverride?: HrBudgetSimulateHireResult | undefined;
}

export function HrHireSimulatorDrawer({
  open,
  onOpenChange,
  legalEntityId,
  month,
  departments,
  workLocations,
  defaultIncludeUnionFee = true,
  defaultIncludeTetAccrual = true,
  resultOverride,
}: HrHireSimulatorDrawerProps) {
  const t = useTranslations('hrPayroll.budgetPlanner.simulator');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const uid = useId();

  const [grossInput, setGrossInput] = useHrCurrencyDefault(
    (c) => hrGrossSalaryPresets(c)[1] ?? '',
  );
  const [countInput, setCountInput] = useState('1');
  const [region, setRegion] = useState<HrBudgetRegion>('I');
  const [insured, setInsured] = useState(true);
  const [isForeign, setIsForeign] = useState(false);
  const [includeUnionFee, setIncludeUnionFee] = useState(defaultIncludeUnionFee);
  const [includeTetAccrual, setIncludeTetAccrual] = useState(defaultIncludeTetAccrual);
  const [departmentId, setDepartmentId] = useState('');
  const [workLocationId, setWorkLocationId] = useState('');
  const [otherBurnInput, setOtherBurnInput] = useState('');
  const [manualCashInput, setManualCashInput] = useState('');
  const [result, setResult] = useState<HrBudgetSimulateHireResult | null>(resultOverride ?? null);
  const simCurrency = result?.currency ?? orgCurrency;
  const grossPresets = hrGrossSalaryPresets(simCurrency);
  const simSeqRef = useRef(0);
  const prevScopeRef = useRef({ legalEntityId, month });
  const prevInputsRef = useRef<string | null>(null);

  useEffect(() => {
    setIncludeUnionFee(defaultIncludeUnionFee);
  }, [defaultIncludeUnionFee]);

  useEffect(() => {
    setIncludeTetAccrual(defaultIncludeTetAccrual);
  }, [defaultIncludeTetAccrual]);

  useEffect(() => {
    if (resultOverride !== undefined) {
      setResult(resultOverride);
    }
  }, [resultOverride]);

  // Reset entity/month-scoped selectors and stale simulation when scope changes.
  useEffect(() => {
    const prev = prevScopeRef.current;
    if (prev.legalEntityId === legalEntityId && prev.month === month) return;
    prevScopeRef.current = { legalEntityId, month };
    simSeqRef.current += 1;
    setDepartmentId('');
    setWorkLocationId('');
    setResult(null);
  }, [legalEntityId, month]);

  // Clear previous simulation output whenever any input changes so stale figures never sit under edited inputs.
  useEffect(() => {
    const sig = JSON.stringify([
      grossInput,
      countInput,
      region,
      insured,
      isForeign,
      includeUnionFee,
      includeTetAccrual,
      departmentId,
      workLocationId,
      otherBurnInput,
      manualCashInput,
    ]);
    if (prevInputsRef.current === null) {
      prevInputsRef.current = sig;
      return;
    }
    if (prevInputsRef.current === sig) return;
    prevInputsRef.current = sig;
    simSeqRef.current += 1;
    setResult(null);
  }, [
    grossInput,
    countInput,
    region,
    insured,
    isForeign,
    includeUnionFee,
    includeTetAccrual,
    departmentId,
    workLocationId,
    otherBurnInput,
    manualCashInput,
  ]);

  // Cap at both the active currency minor units and zHrBudgetNonNegativeMoney (max 2 decimal places).
  const maxMoneyDecimals = Math.min(hrCurrencyMinorUnits(simCurrency), 2);
  const normalizedGross = normalizeBudgetMoneyInput(grossInput, locale, maxMoneyDecimals);
  const grossValid = normalizedGross !== '' && NON_NEGATIVE_MONEY_RE.test(normalizedGross);
  const trimmedCount = countInput.trim();
  const parsedCount = /^\d+$/.test(trimmedCount) ? Number(trimmedCount) : Number.NaN;
  const countValid = Number.isSafeInteger(parsedCount) && parsedCount >= 1 && parsedCount <= 1000;

  const normalizedOtherBurn =
    otherBurnInput.trim() === '' ? '' : normalizeBudgetMoneyInput(otherBurnInput, locale, maxMoneyDecimals);
  const otherBurnValid =
    otherBurnInput.trim() === '' ||
    (normalizedOtherBurn !== '' && NON_NEGATIVE_MONEY_RE.test(normalizedOtherBurn));

  const normalizedManualCash =
    manualCashInput.trim() === '' ? '' : normalizeBudgetMoneyInput(manualCashInput, locale, maxMoneyDecimals);
  const manualCashValid =
    manualCashInput.trim() === '' ||
    (normalizedManualCash !== '' && NON_NEGATIVE_MONEY_RE.test(normalizedManualCash));

  const canSimulate = grossValid && countValid && otherBurnValid && manualCashValid;

  const simulateMut = useMutation({
    onMutate: () => {
      const reqId = (simSeqRef.current += 1);
      return { startedOrg: getCurrentOrg(), reqId };
    },
    mutationFn: () =>
      client.hr.budget.simulateHire({
        ...(legalEntityId ? { legalEntityId } : {}),
        month,
        monthlyGrossVnd: normalizedGross,
        count: parsedCount,
        region,
        insured,
        isForeign,
        includeUnionFee,
        includeTetAccrual,
        ...(departmentId ? { departmentId } : {}),
        ...(workLocationId ? { workLocationId } : {}),
        ...(normalizedOtherBurn ? { currentMonthlyOtherBurnVnd: normalizedOtherBurn } : {}),
        ...(normalizedManualCash ? { manualCashReserveVnd: normalizedManualCash } : {}),
      }),
    onSuccess: (res, _vars, ctx) => {
      if (ctx && (ctx.startedOrg !== getCurrentOrg() || ctx.reqId !== simSeqRef.current)) return;
      setResult(res);
    },
  });

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSimulate || simulateMut.isPending) return;
    simulateMut.mutate();
  };

  const sim = result?.simulation ?? null;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        closeLabel={tCommon('close')}
        className="sm:max-w-lg"
        data-testid="hr-hire-simulator-drawer"
      >
        <SheetHeader>
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription>{t('subtitle', { month })}</SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4 p-4">
          <form id={`${uid}-form`} onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label htmlFor={`${uid}-gross`}>{t('grossLabel', { currency: simCurrency })}</Label>
                <div className="flex flex-wrap gap-1">
                  {grossPresets.map((preset) => (
                    <Button
                      key={preset}
                      type="button"
                      size="xs"
                      variant={normalizedGross === preset ? 'default' : 'outline'}
                      className="min-h-8 max-md:min-h-11"
                      onClick={() => setGrossInput(preset)}
                      data-testid={`hr-hire-sim-preset-${preset}`}
                    >
                      {f.money(preset, simCurrency)}
                    </Button>
                  ))}
                </div>
              </div>
              <Input
                id={`${uid}-gross`}
                className={PHONE_INPUT}
                inputMode="decimal"
                value={grossInput}
                onChange={(e) => setGrossInput(e.target.value)}
                placeholder={t('grossPlaceholder')}
                aria-invalid={!grossValid}
                data-testid="hr-hire-sim-gross"
              />
              {!grossValid && <p className="text-xs text-destructive">{t('grossInvalid')}</p>}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${uid}-count`}>{t('countLabel')}</Label>
                <Input
                  id={`${uid}-count`}
                  type="number"
                  min={1}
                  max={1000}
                  step={1}
                  className={PHONE_INPUT}
                  value={countInput}
                  onChange={(e) => setCountInput(e.target.value)}
                  aria-invalid={!countValid}
                  data-testid="hr-hire-sim-count"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${uid}-region`}>{t('regionLabel')}</Label>
                <NativeSelect
                  id={`${uid}-region`}
                  className={PHONE_SELECT}
                  value={region}
                  onChange={(e) => setRegion(e.target.value as HrBudgetRegion)}
                  data-testid="hr-hire-sim-region"
                >
                  {HR_REGIONS.map((r) => (
                    <NativeSelectOption key={r} value={r}>
                      {t('regionOption', { region: r })}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            {(departments.length > 0 || workLocations.length > 0) && (
              <div className="grid gap-3 sm:grid-cols-2">
                {departments.length > 0 && (
                  <div className="space-y-1">
                    <Label htmlFor={`${uid}-dept`}>{t('departmentLabel')}</Label>
                    <NativeSelect
                      id={`${uid}-dept`}
                      className={PHONE_SELECT}
                      value={departmentId}
                      onChange={(e) => {
                        const next = e.target.value;
                        setDepartmentId(next);
                        if (next) setWorkLocationId('');
                      }}
                      data-testid="hr-hire-sim-dept"
                    >
                      <NativeSelectOption value="">{t('orgScopeOption')}</NativeSelectOption>
                      {departments.map((d) => (
                        <NativeSelectOption key={d.id} value={d.id}>
                          {d.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                )}
                {workLocations.length > 0 && (
                  <div className="space-y-1">
                    <Label htmlFor={`${uid}-branch`}>{t('branchLabel')}</Label>
                    <NativeSelect
                      id={`${uid}-branch`}
                      className={PHONE_SELECT}
                      value={workLocationId}
                      onChange={(e) => {
                        const next = e.target.value;
                        setWorkLocationId(next);
                        if (next) setDepartmentId('');
                      }}
                      data-testid="hr-hire-sim-branch"
                    >
                      <NativeSelectOption value="">{t('orgScopeOption')}</NativeSelectOption>
                      {workLocations.map((loc) => (
                        <NativeSelectOption key={loc.id} value={loc.id}>
                          {loc.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                )}
              </div>
            )}

            <div className="grid gap-2 sm:grid-cols-2">
              <label
                htmlFor={`${uid}-insured`}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-xs text-foreground"
              >
                <Checkbox
                  id={`${uid}-insured`}
                  checked={insured}
                  onCheckedChange={(checked) => setInsured(Boolean(checked))}
                  data-testid="hr-hire-sim-insured"
                />
                <span>{t('insuredLabel')}</span>
              </label>
              <label
                htmlFor={`${uid}-union`}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-xs text-foreground"
              >
                <Checkbox
                  id={`${uid}-union`}
                  checked={includeUnionFee}
                  onCheckedChange={(checked) => setIncludeUnionFee(Boolean(checked))}
                  data-testid="hr-hire-sim-union"
                />
                <span>{t('unionFeeLabel')}</span>
              </label>
              <label
                htmlFor={`${uid}-tet`}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-xs text-foreground"
              >
                <Checkbox
                  id={`${uid}-tet`}
                  checked={includeTetAccrual}
                  onCheckedChange={(checked) => setIncludeTetAccrual(Boolean(checked))}
                  data-testid="hr-hire-sim-tet"
                />
                <span>{t('tetAccrualLabel')}</span>
              </label>
              <label
                htmlFor={`${uid}-foreign`}
                className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-xs text-foreground"
              >
                <Checkbox
                  id={`${uid}-foreign`}
                  checked={isForeign}
                  onCheckedChange={(checked) => setIsForeign(Boolean(checked))}
                  data-testid="hr-hire-sim-foreign"
                />
                <span>{t('foreignLabel')}</span>
              </label>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${uid}-cash`}>{t('manualCashReserveLabel')}</Label>
                <Input
                  id={`${uid}-cash`}
                  className={PHONE_INPUT}
                  inputMode="decimal"
                  value={manualCashInput}
                  onChange={(e) => setManualCashInput(e.target.value)}
                  placeholder={t('manualCashReservePlaceholder')}
                  aria-invalid={!manualCashValid}
                  data-testid="hr-hire-sim-cash-reserve"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={`${uid}-burn`}>{t('otherBurnLabel')}</Label>
                <Input
                  id={`${uid}-burn`}
                  className={PHONE_INPUT}
                  inputMode="decimal"
                  value={otherBurnInput}
                  onChange={(e) => setOtherBurnInput(e.target.value)}
                  placeholder={t('otherBurnPlaceholder')}
                  aria-invalid={!otherBurnValid}
                  data-testid="hr-hire-sim-other-burn"
                />
              </div>
            </div>

            {simulateMut.error && <ErrorText>{errorMessage(simulateMut.error)}</ErrorText>}
          </form>

          {result && sim && (
            <div className="space-y-3 border-t border-border pt-4" data-testid="hr-hire-sim-result">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">{t('resultTitle')}</h3>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" data-testid="hr-hire-sim-burden-rate">
                    {t('effectiveBurdenBadge', { pct: sim.effectiveBurdenRatePct })}
                  </Badge>
                  <Badge
                    variant={
                      sim.monthlyBudgetCapVnd === null
                        ? 'secondary'
                        : sim.exceedsBudget
                          ? 'warning'
                          : 'success'
                    }
                    data-testid="hr-hire-sim-status"
                  >
                    {sim.monthlyBudgetCapVnd === null
                      ? t('noBudgetCapSet')
                      : sim.exceedsBudget
                        ? t('statusExceedsBudget')
                        : t('statusWithinBudget')}
                  </Badge>
                </div>
              </div>

              {sim.exceedsBudget && (
                <Alert
                  role="status"
                  className="border-warning/40 bg-warning/10"
                  data-testid="hr-hire-sim-overrun-banner"
                >
                  <AlertTitle>{t('overrunBannerTitle')}</AlertTitle>
                  <AlertDescription>{t('overrunBannerBody')}</AlertDescription>
                </Alert>
              )}

              <dl className="grid gap-2 rounded-lg border border-border bg-card p-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-xs text-muted-foreground">{t('perHireGross')}</dt>
                  <dd className="font-medium tabular-nums">
                    <MoneyText>{f.money(sim.perHireMonthlyGrossVnd, simCurrency)}</MoneyText>
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('perHireBurden')}</dt>
                  <dd className="font-medium tabular-nums" data-testid="hr-hire-sim-burden">
                    <MoneyText>{f.money(sim.perHireEmployerBurdenVnd, simCurrency)}</MoneyText>
                  </dd>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {t('burdenBreakdown', {
                      insurance: f.money(sim.employerInsuranceTotalVnd, simCurrency),
                      union: f.money(sim.unionFeeEmployerVnd, simCurrency),
                    })}
                  </p>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('perHireTetAccrual')}</dt>
                  <dd className="font-medium tabular-nums" data-testid="hr-hire-sim-tet-accrual">
                    <MoneyText>{f.money(sim.perHireTetAccrualVnd, simCurrency)}</MoneyText>
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('perHireMonthlyAccrued')}</dt>
                  <dd className="font-semibold tabular-nums text-foreground">
                    <MoneyText>{f.money(sim.perHireMonthlyAccruedCostVnd, simCurrency)}</MoneyText>
                  </dd>
                </div>
              </dl>

              <dl className="grid gap-2 rounded-lg border border-border bg-muted/25 p-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-xs text-muted-foreground">
                    {t('incrementalMonthlyCash', { count: String(sim.count) })}
                  </dt>
                  <dd className="font-semibold tabular-nums text-foreground" data-testid="hr-hire-sim-monthly-impact">
                    <MoneyText>{f.money(sim.incrementalMonthlyCashCostVnd, simCurrency)}</MoneyText>
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('incrementalAnnualCash')}</dt>
                  <dd className="font-semibold tabular-nums text-foreground" data-testid="hr-hire-sim-annual-impact">
                    <MoneyText>{f.money(sim.incrementalAnnualCashCostVnd, simCurrency)}</MoneyText>
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('projectedMonthlyTotal')}</dt>
                  <dd className="font-medium tabular-nums">
                    <MoneyText>{f.money(sim.projectedMonthlyPayrollCostVnd, simCurrency)}</MoneyText>
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">{t('budgetImpactAfter')}</dt>
                  <dd className="font-medium tabular-nums">
                    {sim.budgetVarianceAfterVnd !== null ? (
                      <MoneyText>{formatSignedVnd(f.money, sim.budgetVarianceAfterVnd, simCurrency)}</MoneyText>
                    ) : (
                      <span className="text-muted-foreground">{t('noBudgetCapSet')}</span>
                    )}
                  </dd>
                </div>
              </dl>

              <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="hr-hire-sim-runway">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-foreground">{t('runwayTitle')}</span>
                  <Badge variant="outline" data-testid="hr-hire-sim-cash-source">
                    {t(`cashSources.${result.cashReserveSource}`)}
                  </Badge>
                </div>
                {sim.runwayMonthsBefore !== null || sim.runwayMonthsAfter !== null ? (
                  <dl className="grid gap-2 text-sm sm:grid-cols-3">
                    <div>
                      <dt className="text-xs text-muted-foreground">{t('runwayBefore')}</dt>
                      <dd className="font-medium tabular-nums">
                        {sim.runwayMonthsBefore !== null
                          ? t('monthsValue', { months: sim.runwayMonthsBefore })
                          : '-'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">{t('runwayAfter')}</dt>
                      <dd className="font-medium tabular-nums" data-testid="hr-hire-sim-runway-after">
                        {sim.runwayMonthsAfter !== null
                          ? t('monthsValue', { months: sim.runwayMonthsAfter })
                          : '-'}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted-foreground">{t('runwayDelta')}</dt>
                      <dd className="font-semibold tabular-nums text-warning" data-testid="hr-hire-sim-runway-delta">
                        {sim.runwayDeltaMonths !== null
                          ? t('monthsValue', { months: formatSignedMonths(sim.runwayDeltaMonths) })
                          : '-'}
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="text-xs text-muted-foreground">{t('runwayUnavailableHint')}</p>
                )}
              </div>
            </div>
          )}
        </SheetBody>

        <SheetFooter className="flex flex-wrap items-center justify-end gap-2 border-t border-border p-4">
          <Button
            type="button"
            variant="ghost"
            className={PHONE_TARGET}
            onClick={() => onOpenChange(false)}
          >
            {tCommon('close')}
          </Button>
          <Button
            type="submit"
            form={`${uid}-form`}
            className={PHONE_TARGET}
            disabled={!canSimulate}
            loading={simulateMut.isPending}
            data-testid="hr-hire-sim-submit"
          >
            {t('simulateBtn')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
