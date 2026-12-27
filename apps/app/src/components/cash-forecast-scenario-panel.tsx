// SPDX-License-Identifier: AGPL-3.0-only
// Collapsible 90-day What-If Cash Flow Scenario Simulator panel (#12642), rendered inside CashForecastCard.
// Runs 100% deterministically in the browser via decimal.js with zero DB writes, zero API/AI calls, and
// full WCAG 2.5.3 Label-in-Name and 44px mobile touch-target accessibility in EN and VI.
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { CashForecast } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { MoneyText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import {
  SCENARIO_AR_SHIFT_MAX,
  SCENARIO_AR_SHIFT_MIN,
  SCENARIO_DAY_MAX,
  SCENARIO_DAY_MIN,
  SCENARIO_INFLOWS_STRESS_MAX,
  SCENARIO_INFLOWS_STRESS_MIN,
  SCENARIO_OVERDUE_RECOVERY_DAY,
  SCENARIO_OVERDUE_RECOVERY_MAX,
  SCENARIO_OVERDUE_RECOVERY_MIN,
  buildCashForecastScenarioCsv,
  clampScenarioInt,
  downloadScenarioCsv,
  getScenarioPresets,
  hasNonDefaultScenarioInputs,
  matchActivePresetId,
  parseScenarioAmountInput,
  scenarioCsvFilename,
  type ScenarioCsvLabels,
  type ScenarioInputs,
  type ScenarioProjection,
} from '../lib/cash-forecast-scenario.ts';

const WRAPPING_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left';

function formatSignedMoney(
  amount: string,
  currency: string,
  formatMoneyFn: (value: string, currency?: string) => string,
): string {
  const dec = money(amount);
  const formatted = formatMoneyFn(amount, currency);
  if (dec.greaterThan(0)) return `+${formatted}`;
  return formatted;
}

function deltaToneClass(amount: string): string {
  const dec = money(amount);
  if (dec.greaterThan(0)) return 'text-success';
  if (dec.lessThan(0)) return 'text-destructive';
  return 'text-muted-foreground';
}

type IntFieldKey =
  | 'arShiftDays'
  | 'overdueRecoveryPct'
  | 'inflowsStressPct'
  | 'newMonthlyExpenseStartDay'
  | 'oneOffExpenseDay';

const INT_RE = /^-?\d+$/;

export function CashForecastScenarioPanel({
  data,
  currency,
  orgSlug,
  inputs,
  projection,
  active,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  onChangeInputs,
  onReset,
}: {
  data: CashForecast;
  currency: string;
  orgSlug?: string | undefined;
  inputs: ScenarioInputs;
  projection: ScenarioProjection;
  active: boolean;
  open?: boolean | undefined;
  defaultOpen?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
  onChangeInputs: (next: ScenarioInputs) => void;
  onReset: () => void;
}) {
  const t = useTranslations('financeCashForecast.scenario');
  const f = useFormat();
  const [uncontrolledOpen, setUncontrolledOpen] = useState(defaultOpen);
  const isOpen = controlledOpen !== undefined ? controlledOpen : uncontrolledOpen;
  const handleOpenChange = (next: boolean): void => {
    if (controlledOpen === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };
  const [intDrafts, setIntDrafts] = useState<Partial<Record<IntFieldKey, string>>>({});
  const baseId = useId();

  const handleIntChange = (field: IntFieldKey, raw: string, min: number, max: number): void => {
    setIntDrafts((prev) => ({ ...prev, [field]: raw }));
    const trimmed = raw.trim();
    if (trimmed === '') {
      onChangeInputs({ ...inputs, [field]: 0 });
      return;
    }
    if (INT_RE.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (!Number.isNaN(parsed)) {
        onChangeInputs({ ...inputs, [field]: clampScenarioInt(parsed, min, max) });
      }
    }
  };

  const handleIntBlur = (field: IntFieldKey): void => {
    setIntDrafts((prev) => {
      if (!(field in prev)) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const handleSelectPreset = (presetInputs: ScenarioInputs): void => {
    setIntDrafts({});
    onChangeInputs({ ...presetInputs });
  };

  const handleReset = (): void => {
    setIntDrafts({});
    onReset();
  };

  const presets = useMemo(() => getScenarioPresets(currency), [currency]);
  const activePresetId = useMemo(() => matchActivePresetId(inputs, presets), [inputs, presets]);
  const isModified = hasNonDefaultScenarioInputs(inputs);

  const minorUnits = projection.minorUnits;
  const monthlyParsed = parseScenarioAmountInput(inputs.newMonthlyExpenseAmount, minorUnits);
  const oneOffParsed = parseScenarioAmountInput(inputs.oneOffExpenseAmount, minorUnits);

  const amountErrorText = (reason: 'invalid_format' | 'negative' | 'too_many_decimals' | 'too_large'): string => {
    if (reason === 'too_many_decimals') {
      return minorUnits === 0
        ? t('errors.wholeAmount', { currency })
        : t('errors.decimalAmount', { currency, decimals: String(minorUnits) });
    }
    if (reason === 'negative') return t('errors.negativeAmount');
    if (reason === 'too_large') return t('errors.tooLargeAmount');
    return t('errors.invalidAmount', { currency });
  };

  const handleExportCsv = (): void => {
    const csvLabels: ScenarioCsvLabels = {
      headers: {
        section: t('csv.headers.section'),
        day: t('csv.headers.day'),
        date: t('csv.headers.date'),
        metric: t('csv.headers.metric'),
        baseline: t('csv.headers.baseline'),
        scenario: t('csv.headers.scenario'),
        delta: t('csv.headers.delta'),
        currency: t('csv.headers.currency'),
        notes: t('csv.headers.notes'),
      },
      sections: {
        summary: t('csv.sections.summary'),
        assumptions: t('csv.sections.assumptions'),
        daily: t('csv.sections.daily'),
      },
      metrics: {
        checkpoint30: t('csv.metrics.checkpoint30'),
        checkpoint60: t('csv.metrics.checkpoint60'),
        checkpoint90: t('csv.metrics.checkpoint90'),
        lowestBalance: t('csv.metrics.lowestBalance'),
        cashDip30: t('csv.metrics.cashDip30'),
        dailyBalance: t('csv.metrics.dailyBalance'),
        arShiftDays: t('csv.metrics.arShiftDays'),
        overdueRecoveryPct: t('csv.metrics.overdueRecoveryPct'),
        newMonthlyExpense: t('csv.metrics.newMonthlyExpense'),
        oneOffExpense: t('csv.metrics.oneOffExpense'),
        inflowsStressPct: t('csv.metrics.inflowsStressPct'),
      },
      dipStatuses: {
        clear: t('dipStatus.clearBadge'),
        avoided: t('dipStatus.avoidedBadge'),
        triggered: t('dipStatus.triggeredBadge'),
        persists: t('dipStatus.persistsBadge'),
      },
      daysUnit: (days) => t('csv.daysUnit', { days: String(days) }),
      dayOffsetLabel: (day) => t('csv.dayOffset', { day: String(day) }),
      percentUnit: (pct) => t('csv.percentUnit', { pct: String(pct) }),
      lowestDateNote: (baselineDate, scenarioDate) =>
        t('csv.lowestDateNote', { baselineDate, scenarioDate }),
      overdueRecoveryNote: (day, recoveredAmount) =>
        t('csv.overdueRecoveryNote', { day: String(day), amount: recoveredAmount }),
      recurringStartNote: (startDay) => t('csv.recurringStartNote', { day: String(startDay) }),
      oneOffDayNote: (day) => t('csv.oneOffDayNote', { day: String(day) }),
      inflowTimingNote: t('inflowTimingNote'),
      truncatedWarning: t('csv.truncatedWarning'),
    };
    const csv = buildCashForecastScenarioCsv(data, inputs, projection, csvLabels);
    const filename = scenarioCsvFilename(data.asOf, orgSlug);
    downloadScenarioCsv(filename, csv);
  };

  const arShiftId = `${baseId}-ar-shift`;
  const arShiftHintId = `${baseId}-ar-shift-hint`;
  const overdueId = `${baseId}-overdue`;
  const overdueHintId = `${baseId}-overdue-hint`;
  const stressId = `${baseId}-stress`;
  const stressHintId = `${baseId}-stress-hint`;
  const monthlyAmtId = `${baseId}-monthly-amt`;
  const monthlyAmtErrId = `${baseId}-monthly-amt-err`;
  const monthlyAmtHintId = `${baseId}-monthly-amt-hint`;
  const monthlyDayId = `${baseId}-monthly-day`;
  const oneOffAmtId = `${baseId}-oneoff-amt`;
  const oneOffAmtErrId = `${baseId}-oneoff-amt-err`;
  const oneOffAmtHintId = `${baseId}-oneoff-amt-hint`;
  const oneOffDayId = `${baseId}-oneoff-day`;

  const dipStatus = projection.cashDip.status;
  const dipToneClass =
    dipStatus === 'avoided'
      ? 'border-success/40 bg-success/5 text-foreground'
      : dipStatus === 'triggered' || dipStatus === 'persists'
        ? 'border-destructive/40 bg-destructive/5 text-foreground'
        : 'border-border bg-muted/40 text-foreground';
  const dipBadgeVariant =
    dipStatus === 'avoided'
      ? 'success'
      : dipStatus === 'triggered' || dipStatus === 'persists'
        ? 'destructive'
        : 'secondary';

  return (
    <DisclosureCard
      title={t('title')}
      summary={t('summary')}
      badge={
        <Badge
          variant={active ? 'default' : 'secondary'}
          className={WRAPPING_BADGE_CLASS}
          data-testid="cash-forecast-scenario-badge"
        >
          {active ? t('activeBadge') : t('idleBadge')}
        </Badge>
      }
      open={isOpen}
      onOpenChange={handleOpenChange}
      className="mt-4"
      data-testid="cash-forecast-scenario-panel"
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!isModified}
              onClick={handleReset}
              aria-label={t('resetAria')}
              className="h-auto min-h-11 px-3 py-2"
              data-testid="cash-forecast-scenario-reset"
            >
              {t('reset')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!monthlyParsed.valid || !oneOffParsed.valid}
              onClick={handleExportCsv}
              aria-label={t('exportCsvAria')}
              className="h-auto min-h-11 px-3 py-2"
              data-testid="cash-forecast-scenario-export-csv"
            >
              <ProjectIcon name="download" className="size-4" />
              <span>{t('exportCsv')}</span>
            </Button>
          </div>
        </div>

        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-foreground">{t('presetsLegend')}</legend>
          <div className="flex flex-wrap gap-2" data-testid="cash-forecast-scenario-presets">
            {presets.map((preset) => {
              const selected = activePresetId === preset.id;
              return (
                <Button
                  key={preset.id}
                  type="button"
                  variant={selected ? 'default' : 'outline'}
                  size="sm"
                  aria-pressed={selected}
                  onClick={() => handleSelectPreset(preset.inputs)}
                  className="h-auto min-h-11 whitespace-normal px-3 py-2 text-left text-xs"
                  data-testid={`cash-forecast-scenario-preset-${preset.id}`}
                >
                  {t(`presets.${preset.id}`)}
                </Button>
              );
            })}
          </div>
        </fieldset>

        <fieldset className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
          <legend className="px-1 text-xs font-medium text-foreground">{t('leversLegend')}</legend>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor={arShiftId} className="text-xs font-medium">
                {t('fields.arShiftLabel')}
              </Label>
              <Input
                id={arShiftId}
                name="arShiftDays"
                type="text"
                inputMode="text"
                value={intDrafts.arShiftDays ?? String(inputs.arShiftDays)}
                aria-describedby={arShiftHintId}
                onChange={(e) =>
                  handleIntChange('arShiftDays', e.target.value, SCENARIO_AR_SHIFT_MIN, SCENARIO_AR_SHIFT_MAX)
                }
                onBlur={() => handleIntBlur('arShiftDays')}
                className="min-h-11 tabular-nums"
                data-testid="cash-forecast-scenario-input-ar-shift"
              />
              <p id={arShiftHintId} className="text-xs text-subtle-foreground">
                {t('fields.arShiftHint')}
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={overdueId} className="text-xs font-medium">
                {t('fields.overdueRecoveryLabel')}
              </Label>
              <Input
                id={overdueId}
                name="overdueRecoveryPct"
                type="text"
                inputMode="numeric"
                value={intDrafts.overdueRecoveryPct ?? String(inputs.overdueRecoveryPct)}
                aria-describedby={overdueHintId}
                onChange={(e) =>
                  handleIntChange(
                    'overdueRecoveryPct',
                    e.target.value,
                    SCENARIO_OVERDUE_RECOVERY_MIN,
                    SCENARIO_OVERDUE_RECOVERY_MAX,
                  )
                }
                onBlur={() => handleIntBlur('overdueRecoveryPct')}
                className="min-h-11 tabular-nums"
                data-testid="cash-forecast-scenario-input-overdue-pct"
              />
              <p id={overdueHintId} className="text-xs text-subtle-foreground">
                {t('fields.overdueRecoveryHint', {
                  pool: f.money(data.overdueReceiptsNotCounted, currency),
                  day: String(SCENARIO_OVERDUE_RECOVERY_DAY),
                })}
              </p>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={stressId} className="text-xs font-medium">
                {t('fields.inflowsStressLabel')}
              </Label>
              <Input
                id={stressId}
                name="inflowsStressPct"
                type="text"
                inputMode="text"
                value={intDrafts.inflowsStressPct ?? String(inputs.inflowsStressPct)}
                aria-describedby={stressHintId}
                onChange={(e) =>
                  handleIntChange(
                    'inflowsStressPct',
                    e.target.value,
                    SCENARIO_INFLOWS_STRESS_MIN,
                    SCENARIO_INFLOWS_STRESS_MAX,
                  )
                }
                onBlur={() => handleIntBlur('inflowsStressPct')}
                className="min-h-11 tabular-nums"
                data-testid="cash-forecast-scenario-input-inflows-stress"
              />
              <p id={stressHintId} className="text-xs text-subtle-foreground">
                {t('fields.inflowsStressHint')}
              </p>
            </div>

            <div className="space-y-1.5 sm:col-span-2 lg:col-span-1">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={monthlyAmtId} className="text-xs font-medium">
                    {t('fields.newMonthlyAmountLabel', { currency })}
                  </Label>
                  <Input
                    id={monthlyAmtId}
                    name="newMonthlyExpenseAmount"
                    type="text"
                    inputMode={minorUnits > 0 ? 'decimal' : 'numeric'}
                    autoComplete="off"
                    value={inputs.newMonthlyExpenseAmount}
                    aria-invalid={!monthlyParsed.valid || undefined}
                    aria-describedby={!monthlyParsed.valid ? `${monthlyAmtErrId} ${monthlyAmtHintId}` : monthlyAmtHintId}
                    onChange={(e) =>
                      onChangeInputs({
                        ...inputs,
                        newMonthlyExpenseAmount: e.target.value,
                      })
                    }
                    placeholder={minorUnits > 0 ? `0.${'0'.repeat(minorUnits)}` : '0'}
                    className="min-h-11 tabular-nums"
                    data-testid="cash-forecast-scenario-input-monthly-amount"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={monthlyDayId} className="text-xs font-medium">
                    {t('fields.startDayLabel')}
                  </Label>
                  <Input
                    id={monthlyDayId}
                    name="newMonthlyExpenseStartDay"
                    type="text"
                    inputMode="numeric"
                    aria-describedby={monthlyAmtHintId}
                    value={intDrafts.newMonthlyExpenseStartDay ?? String(inputs.newMonthlyExpenseStartDay)}
                    onChange={(e) =>
                      handleIntChange(
                        'newMonthlyExpenseStartDay',
                        e.target.value,
                        SCENARIO_DAY_MIN,
                        SCENARIO_DAY_MAX,
                      )
                    }
                    onBlur={() => handleIntBlur('newMonthlyExpenseStartDay')}
                    className="min-h-11 tabular-nums"
                    data-testid="cash-forecast-scenario-input-monthly-day"
                  />
                </div>
              </div>
              {!monthlyParsed.valid && (
                <p id={monthlyAmtErrId} role="alert" className="text-xs text-destructive">
                  {amountErrorText(monthlyParsed.reason)}
                </p>
              )}
              <p id={monthlyAmtHintId} className="text-xs text-subtle-foreground">
                {t('fields.newMonthlyHint')}
              </p>
            </div>

            <div className="space-y-1.5 sm:col-span-2 lg:col-span-2">
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div className="space-y-1.5 sm:col-span-2">
                  <Label htmlFor={oneOffAmtId} className="text-xs font-medium">
                    {t('fields.oneOffAmountLabel', { currency })}
                  </Label>
                  <Input
                    id={oneOffAmtId}
                    name="oneOffExpenseAmount"
                    type="text"
                    inputMode={minorUnits > 0 ? 'decimal' : 'numeric'}
                    autoComplete="off"
                    value={inputs.oneOffExpenseAmount}
                    aria-invalid={!oneOffParsed.valid || undefined}
                    aria-describedby={!oneOffParsed.valid ? `${oneOffAmtErrId} ${oneOffAmtHintId}` : oneOffAmtHintId}
                    onChange={(e) =>
                      onChangeInputs({
                        ...inputs,
                        oneOffExpenseAmount: e.target.value,
                      })
                    }
                    placeholder={minorUnits > 0 ? `0.${'0'.repeat(minorUnits)}` : '0'}
                    className="min-h-11 tabular-nums"
                    data-testid="cash-forecast-scenario-input-oneoff-amount"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={oneOffDayId} className="text-xs font-medium">
                    {t('fields.oneOffDayLabel')}
                  </Label>
                  <Input
                    id={oneOffDayId}
                    name="oneOffExpenseDay"
                    type="text"
                    inputMode="numeric"
                    aria-describedby={oneOffAmtHintId}
                    value={intDrafts.oneOffExpenseDay ?? String(inputs.oneOffExpenseDay)}
                    onChange={(e) =>
                      handleIntChange('oneOffExpenseDay', e.target.value, SCENARIO_DAY_MIN, SCENARIO_DAY_MAX)
                    }
                    onBlur={() => handleIntBlur('oneOffExpenseDay')}
                    className="min-h-11 tabular-nums"
                    data-testid="cash-forecast-scenario-input-oneoff-day"
                  />
                </div>
              </div>
              {!oneOffParsed.valid && (
                <p id={oneOffAmtErrId} role="alert" className="text-xs text-destructive">
                  {amountErrorText(oneOffParsed.reason)}
                </p>
              )}
              <p id={oneOffAmtHintId} className="text-xs text-subtle-foreground">
                {t('fields.oneOffHint')}
              </p>
            </div>
          </div>
        </fieldset>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="cash-forecast-scenario-kpis">
          <div className="rounded-md border border-border bg-muted/30 p-3" data-testid="cash-forecast-scenario-low-kpi">
            <p className="text-xs font-medium text-muted-foreground">{t('kpis.lowestTitle')}</p>
            <p className="mt-1 text-xs text-subtle-foreground">
              {t('kpis.baselineLow', {
                amount: f.money(projection.baselineLow.balance, currency),
                date: f.date(projection.baselineLow.date),
              })}
            </p>
            <p
              className={cn(
                'mt-0.5 text-sm font-semibold tabular-nums',
                money(projection.low.balance).lessThan(0) ? 'text-destructive' : 'text-foreground',
              )}
              data-testid="cash-forecast-scenario-low-value"
            >
              {t('kpis.scenarioLow', {
                amount: f.money(projection.low.balance, currency),
                date: f.date(projection.low.date),
              })}
            </p>
            <p className={cn('mt-1 text-xs font-medium tabular-nums', deltaToneClass(projection.lowDelta))} data-testid="cash-forecast-scenario-low-delta">
              {t('kpis.deltaLabel', { delta: formatSignedMoney(projection.lowDelta, currency, f.money) })}
            </p>
          </div>

          <div
            role="status"
            className={cn('rounded-md border p-3', dipToneClass)}
            data-testid="cash-forecast-scenario-dip-status"
          >
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs font-medium text-foreground">{t('dipStatus.title')}</p>
              <Badge variant={dipBadgeVariant} className={WRAPPING_BADGE_CLASS} data-testid="cash-forecast-scenario-dip-badge">
                {t(`dipStatus.${dipStatus}Badge`)}
              </Badge>
            </div>
            <p className="mt-1.5 text-xs text-foreground" data-testid="cash-forecast-scenario-dip-message">
              {dipStatus === 'avoided'
                ? t('dipStatus.avoidedMessage', {
                    baselineShortfall: f.money(projection.cashDip.baselineShortfall, currency),
                  })
                : dipStatus === 'triggered'
                  ? t('dipStatus.triggeredMessage', {
                      shortfall: f.money(projection.cashDip.scenarioShortfall, currency),
                      date: f.date(projection.cashDip.scenarioDipDate ?? data.asOf),
                    })
                  : dipStatus === 'persists'
                    ? t('dipStatus.persistsMessage', {
                        shortfall: f.money(projection.cashDip.scenarioShortfall, currency),
                        date: f.date(projection.cashDip.scenarioDipDate ?? data.asOf),
                        delta: formatSignedMoney(projection.cashDip.shortfallDelta, currency, f.money),
                      })
                    : t('dipStatus.clearMessage')}
            </p>
          </div>
        </div>

        <div data-testid="cash-forecast-scenario-table">
          <Table>
            <caption className="sr-only">{t('table.caption')}</caption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t('table.horizon')}</TableHead>
                <TableHead scope="col" className="text-right">
                  {t('table.baseline')}
                </TableHead>
                <TableHead scope="col" className="text-right">
                  {t('table.scenario')}
                </TableHead>
                <TableHead scope="col" className="text-right">
                  {t('table.delta')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {projection.checkpoints.map((cp) => (
                <TableRow key={cp.days} data-testid={`cash-forecast-scenario-row-${cp.days}`}>
                  <TableHead scope="row" className="font-normal">
                    {t('table.days', { days: cp.days })}
                    <span className="block text-xs text-subtle-foreground">{f.date(cp.date)}</span>
                  </TableHead>
                  <TableCell className="text-right tabular-nums">
                    <MoneyText>{f.money(cp.baselineBalance, currency)}</MoneyText>
                  </TableCell>
                  <TableCell
                    className={cn(
                      'text-right font-medium tabular-nums',
                      money(cp.scenarioBalance).lessThan(0) ? 'text-destructive' : 'text-foreground',
                    )}
                  >
                    <MoneyText>{f.money(cp.scenarioBalance, currency)}</MoneyText>
                  </TableCell>
                  <TableCell className={cn('text-right font-medium tabular-nums', deltaToneClass(cp.delta))}>
                    <MoneyText>{formatSignedMoney(cp.delta, currency, f.money)}</MoneyText>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        <div className="space-y-1 text-xs text-subtle-foreground">
          <p data-testid="cash-forecast-scenario-zero-mutation-note">{t('zeroMutationNote')}</p>
          <p data-testid="cash-forecast-scenario-timing-note">{t('inflowTimingNote')}</p>
          <p data-testid="cash-forecast-scenario-ai-baseline-note">{t('aiBaselineNote')}</p>
        </div>
      </div>
    </DisclosureCard>
  );
}
