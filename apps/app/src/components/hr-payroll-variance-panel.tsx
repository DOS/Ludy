// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 20 (S20-1, #8137): Month-over-month payroll variance workbench panel.
// Displays run-level KPI deltas, department breakdown, quick filters, and employee-level variance rows.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  HR_PAYROLL_VARIANCE_REASONS,
  type HrPayrollVarianceComponentDeltas,
  type HrPayrollVarianceReason,
  type HrPayrollVarianceView,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Empty, ErrorText, MoneyText, Notice, TableSkeleton } from './ui.tsx';
import { HrPayrollVarianceAiPanel } from './hr-payroll-variance-ai-panel.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const HEADING_ID = 'hr-variance-heading';
const NUM = 'text-right font-sans tabular-nums whitespace-nowrap';
const PHONE_TARGET = 'min-h-11';
const PHONE_SELECT = '[&_select]:min-h-11';

const REASON_BADGE_VARIANT: Record<
  HrPayrollVarianceReason,
  'success' | 'destructive' | 'warning' | 'secondary' | 'brand'
> = {
  new_hire: 'success',
  leaver: 'destructive',
  probation_end: 'warning',
  base_wage_change: 'brand',
  overtime_change: 'secondary',
  bonus_or_retro: 'secondary',
  leave_or_bhxh: 'warning',
  deduction_or_advance: 'secondary',
  net_jump_over_20pct: 'destructive',
  refused_line: 'destructive',
};

const COMPONENT_KEYS: ReadonlyArray<keyof HrPayrollVarianceComponentDeltas> = [
  'baseWage',
  'allowances',
  'overtimeAndNight',
  'bonusAndRetro',
  'leaveAndBhxhReduction',
  'pitAndInsurance',
  'deductionsAndAdvance',
];

function formatSignedMoney(
  formatMoney: (value: string | null | undefined, currency?: string) => string,
  amount: string,
  currency?: string,
): string {
  const dec = money(amount);
  if (dec.isZero()) return formatMoney('0', currency);
  const absFormatted = formatMoney(dec.abs().toFixed(), currency);
  return dec.isNegative() ? `-${absFormatted}` : `+${absFormatted}`;
}

function formatSignedPercent(deltaPercent: string | null): string | null {
  if (deltaPercent === null) return null;
  const dec = money(deltaPercent);
  if (dec.isZero()) return '0.0%';
  return dec.isNegative() ? `${deltaPercent}%` : `+${deltaPercent}%`;
}

function deltaToneOf(amount: string): 'positive' | 'negative' | 'neutral' {
  const dec = money(amount);
  if (dec.isPositive() && !dec.isZero()) return 'positive';
  if (dec.isNegative()) return 'negative';
  return 'neutral';
}

function deltaColorClass(amount: string): string {
  const tone = deltaToneOf(amount);
  if (tone === 'positive') return 'text-success';
  if (tone === 'negative') return 'text-destructive';
  return 'text-muted-foreground';
}

export function HrPayrollVariancePanel({
  runId,
  currency,
  dataOverride,
  errorOverride,
}: {
  runId: string;
  currency?: string | undefined;
  dataOverride?: HrPayrollVarianceView | undefined;
  errorOverride?: unknown;
}) {
  const t = useTranslations('hrPayroll.variance');
  const tStatus = useTranslations('hrPayroll.status');
  const tCommon = useTranslations('common');
  const f = useFormat();

  const [trackedRunId, setTrackedRunId] = useState(runId);
  const [baselineRunId, setBaselineRunId] = useState('');
  const [departmentId, setDepartmentId] = useState('');
  const [reason, setReason] = useState<HrPayrollVarianceReason | ''>('');
  const [onlyOver20Pct, setOnlyOver20Pct] = useState(false);
  const [lastLoadedData, setLastLoadedData] = useState<HrPayrollVarianceView | undefined>(undefined);

  if (trackedRunId !== runId) {
    setTrackedRunId(runId);
    setBaselineRunId('');
    setDepartmentId('');
    setReason('');
    setOnlyOver20Pct(false);
    setLastLoadedData(undefined);
  }

  const queryInput = {
    runId,
    ...(baselineRunId !== '' ? { baselineRunId } : {}),
    ...(departmentId !== '' ? { departmentId } : {}),
    ...(reason !== '' ? { reason } : {}),
    ...(onlyOver20Pct ? { minNetDeltaPercent: '20.1' } : {}),
  };

  const varianceQuery = useQuery({
    ...orpc.hr.payroll.runs.variance.queryOptions({ input: queryInput }),
    enabled: dataOverride === undefined && errorOverride === undefined,
    ...ONCE,
  });

  if (dataOverride === undefined && errorOverride === undefined && varianceQuery.data && varianceQuery.data !== lastLoadedData) {
    setLastLoadedData(varianceQuery.data);
  }

  const data = dataOverride ?? varianceQuery.data ?? (errorOverride === undefined ? lastLoadedData : undefined);
  const queryError = errorOverride ?? varianceQuery.error;
  const isPending = dataOverride === undefined && errorOverride === undefined && varianceQuery.isPending;

  if (!isPending && !queryError && !data) return null;

  const hasActiveFilters = departmentId !== '' || reason !== '' || onlyOver20Pct;
  const selectedBaselineId = baselineRunId !== '' ? baselineRunId : (data?.baselineRun?.id ?? '');
  const departmentOptions = data ? data.departments.filter((d) => d.departmentId !== null) : [];

  const formatMoney = (value: string | null | undefined, cur?: string) => f.money(value, cur ?? currency);
  const formatMetricDelta = (deltaAmount: string, deltaPercent: string | null): string => {
    if (!data || data.baselineRun === null) return t('noBaselineShort');
    const signedAmt = formatSignedMoney(formatMoney, deltaAmount);
    const signedPct = formatSignedPercent(deltaPercent);
    return signedPct !== null ? `${signedAmt} (${signedPct})` : signedAmt;
  };

  return (
    <Card
      padding="md"
      role="region"
      aria-labelledby={HEADING_ID}
      className="mb-6 block min-w-0 space-y-4"
      data-testid="hr-variance-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id={HEADING_ID} className="text-base font-semibold text-foreground">{t('title')}</h3>
            {data && <Badge variant="outline">{data.run.month}</Badge>}
            {data?.baselineRun && (
              <Badge variant="secondary" data-testid="hr-variance-baseline-badge">
                {data.baselineRun.month} ({tStatus(data.baselineRun.status)})
              </Badge>
            )}
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
      </div>

      {data && (
        <div className="flex flex-wrap items-end gap-3" data-testid="hr-variance-filters">
        <div className="space-y-1">
          <Label htmlFor="hr-variance-baseline-select" className="text-xs text-muted-foreground">
            {t('baselineLabel')}
          </Label>
          <NativeSelect
            id="hr-variance-baseline-select"
            className={PHONE_SELECT}
            value={selectedBaselineId}
            disabled={data.availableBaselines.length === 0}
            onChange={(e) => setBaselineRunId(e.target.value)}
            data-testid="hr-variance-baseline-select"
          >
            {data.availableBaselines.length === 0 ? (
              <NativeSelectOption value="">{t('noBaselineOption')}</NativeSelectOption>
            ) : (
              data.availableBaselines.map((b) => (
                <NativeSelectOption key={b.id} value={b.id}>
                  {b.month} ({tStatus(b.status)})
                </NativeSelectOption>
              ))
            )}
          </NativeSelect>
        </div>

        <div className="space-y-1">
          <Label htmlFor="hr-variance-department-select" className="text-xs text-muted-foreground">
            {t('departmentLabel')}
          </Label>
          <NativeSelect
            id="hr-variance-department-select"
            className={PHONE_SELECT}
            value={departmentId}
            onChange={(e) => setDepartmentId(e.target.value)}
            data-testid="hr-variance-department-select"
          >
            <NativeSelectOption value="">{t('allDepartments')}</NativeSelectOption>
            {departmentOptions.map((d) => (
              <NativeSelectOption key={d.departmentId} value={d.departmentId ?? ''}>
                {d.departmentName ?? t('unassignedDept')}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="space-y-1">
          <Label htmlFor="hr-variance-reason-select" className="text-xs text-muted-foreground">
            {t('reasonLabel')}
          </Label>
          <NativeSelect
            id="hr-variance-reason-select"
            className={PHONE_SELECT}
            value={reason}
            onChange={(e) => setReason(e.target.value as HrPayrollVarianceReason | '')}
            data-testid="hr-variance-reason-select"
          >
            <NativeSelectOption value="">{t('allReasons')}</NativeSelectOption>
            {HR_PAYROLL_VARIANCE_REASONS.map((r) => (
              <NativeSelectOption key={r} value={r}>
                {t(`reasons.${r}`)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <Button
          type="button"
          variant={onlyOver20Pct ? 'default' : 'outline'}
          size="sm"
          className={PHONE_TARGET}
          aria-pressed={onlyOver20Pct}
          onClick={() => setOnlyOver20Pct((prev) => !prev)}
          data-testid="hr-variance-over20-toggle"
        >
          {t('over20Toggle')}
        </Button>

        {hasActiveFilters && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => {
              setDepartmentId('');
              setReason('');
              setOnlyOver20Pct(false);
            }}
            data-testid="hr-variance-clear-filters"
          >
            {t('clearFilters')}
          </Button>
        )}
        </div>
      )}

      {queryError ? (
        <div className="space-y-2" role="alert" data-testid="hr-variance-error">
          <ErrorText>{errorMessage(queryError)}</ErrorText>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={() => void varianceQuery.refetch()}
            data-testid="hr-variance-retry"
          >
            {tCommon('retry')}
          </Button>
        </div>
      ) : isPending || !data ? (
        <TableSkeleton columns={6} rows={4} />
      ) : (
        <>
          <StatStrip columns={4} data-testid="hr-variance-kpi-strip">
        <StatCard
          density="compact"
          label={t('kpi.net')}
          value={<MoneyText>{f.money(data.totals.net.current, currency)}</MoneyText>}
          delta={formatMetricDelta(data.totals.net.deltaAmount, data.totals.net.deltaPercent)}
          deltaTone={data.baselineRun ? deltaToneOf(data.totals.net.deltaAmount) : 'neutral'}
          data-testid="hr-variance-kpi-net"
        />
        <StatCard
          density="compact"
          label={t('kpi.gross')}
          value={<MoneyText>{f.money(data.totals.gross.current, currency)}</MoneyText>}
          delta={formatMetricDelta(data.totals.gross.deltaAmount, data.totals.gross.deltaPercent)}
          deltaTone={data.baselineRun ? deltaToneOf(data.totals.gross.deltaAmount) : 'neutral'}
          data-testid="hr-variance-kpi-gross"
        />
        <StatCard
          density="compact"
          label={t('kpi.employerCost')}
          value={<MoneyText>{f.money(data.totals.employerCost.current, currency)}</MoneyText>}
          delta={formatMetricDelta(data.totals.employerCost.deltaAmount, data.totals.employerCost.deltaPercent)}
          deltaTone={data.baselineRun ? deltaToneOf(data.totals.employerCost.deltaAmount) : 'neutral'}
          data-testid="hr-variance-kpi-employer-cost"
        />
        <StatCard
          density="compact"
          label={t('kpi.headcount')}
          value={f.number(data.headcount.current)}
          delta={t('kpi.headcountMeta', {
            joiners: f.number(data.headcount.joiners),
            leavers: f.number(data.headcount.leavers),
            flagged: f.number(data.headcount.flaggedCount),
          })}
          deltaTone={data.headcount.flaggedCount > 0 ? 'neutral' : 'positive'}
          data-testid="hr-variance-kpi-headcount"
        />
      </StatStrip>

      <HrPayrollVarianceAiPanel
        runId={runId}
        baselineRunId={data.baselineRun?.id}
        hasBaseline={data.baselineRun !== null}
      />

      {data.baselineRun === null ? (
        <div data-testid="hr-variance-no-baseline">
          <Empty title={t('noBaselineTitle')} hint={t('noBaselineHint')} compact />
        </div>
      ) : (
        <>
          {data.departments.length > 0 && (
            <div className="space-y-1.5" data-testid="hr-variance-departments">
              <p className="text-xs font-medium text-muted-foreground">{t('departmentsTitle')}</p>
              <div className="flex flex-wrap gap-2">
                {data.departments.map((dept) => {
                  const label = dept.departmentName ?? t('unassignedDept');
                  const pct = formatSignedPercent(dept.deltaPercent);
                  const deltaText = pct ? `${formatSignedMoney(f.money, dept.deltaNet)} (${pct})` : formatSignedMoney(f.money, dept.deltaNet);
                  const isActive = dept.departmentId !== null && departmentId === dept.departmentId;
                  if (dept.departmentId !== null) {
                    const targetDeptId = dept.departmentId;
                    return (
                      <Button
                        key={targetDeptId}
                        type="button"
                        variant={isActive ? 'default' : 'outline'}
                        size="sm"
                        className={`${PHONE_TARGET} gap-1.5 text-xs`}
                        aria-pressed={isActive}
                        onClick={() => setDepartmentId((cur) => (cur === targetDeptId ? '' : targetDeptId))}
                        data-testid={`hr-variance-dept-chip-${targetDeptId}`}
                      >
                        <span>{label}</span>
                        <span className={`tabular-nums ${isActive ? '' : deltaColorClass(dept.deltaNet)}`}>
                          {deltaText}
                        </span>
                      </Button>
                    );
                  }
                  return (
                    <Badge key="unassigned" variant="outline" className="min-h-11 gap-1.5 px-3 text-xs">
                      <span>{label}</span>
                      <span className={`tabular-nums ${deltaColorClass(dept.deltaNet)}`}>{deltaText}</span>
                    </Badge>
                  );
                })}
              </div>
            </div>
          )}

          {data.truncated && (
            <div data-testid="hr-variance-truncated">
              <Notice>
                {t('truncatedNotice', {
                  shown: f.number(data.rows.length),
                  total: f.number(data.totalRowCount),
                })}
              </Notice>
            </div>
          )}

          {data.rows.length === 0 ? (
            <div data-testid="hr-variance-empty-filtered">
              <Empty title={t('emptyFilteredTitle')} hint={t('emptyFilteredHint')} compact />
            </div>
          ) : (
            <Table
              stickyFirstCol
              container={{ tabIndex: 0, 'aria-label': t('title') }}
              className="[&_td]:whitespace-normal"
              data-testid="hr-variance-table"
            >
              <TableHeader className="bg-muted [&_th]:bg-muted [&_th]:shadow-[inset_0_-1px_0_var(--color-border)] [&_tr]:border-b-0">
                <TableRow>
                  <TableHead scope="col">{t('colEmployee')}</TableHead>
                  <TableHead scope="col" className="text-right">{t('colBaselineNet')}</TableHead>
                  <TableHead scope="col" className="text-right">{t('colCurrentNet')}</TableHead>
                  <TableHead scope="col" className="text-right">{t('colDeltaNet')}</TableHead>
                  <TableHead scope="col" className="text-right">{t('colDeltaGross')}</TableHead>
                  <TableHead scope="col" className="text-right">{t('colDeltaEmployer')}</TableHead>
                  <TableHead scope="col">{t('colComponents')}</TableHead>
                  <TableHead scope="col">{t('colReasons')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.rows.map((row) => {
                  const pct = formatSignedPercent(row.deltaPercent);
                  const nonZeroComponents = COMPONENT_KEYS.filter(
                    (key) => !money(row.componentDeltas[key]).isZero(),
                  );
                  return (
                    <TableRow key={row.employeeId} data-testid="hr-variance-row">
                      <TableCell className="font-medium">
                        <div className="space-y-0.5">
                          <div>{row.employeeName}</div>
                          <div className="text-xs text-muted-foreground">
                            {[row.employeeCode, row.departmentName ?? t('unassignedDept')]
                              .filter((part): part is string => Boolean(part))
                              .join(' - ')}
                          </div>
                        </div>
                      </TableCell>
                      <TableCell className={NUM}>
                        <MoneyText>{f.money(row.baselineNet, currency)}</MoneyText>
                      </TableCell>
                      <TableCell className={NUM}>
                        <MoneyText>{f.money(row.currentNet, currency)}</MoneyText>
                      </TableCell>
                      <TableCell className={`${NUM} font-medium ${deltaColorClass(row.deltaNet)}`}>
                        <div>
                          <MoneyText>{formatSignedMoney(formatMoney, row.deltaNet)}</MoneyText>
                        </div>
                        {pct !== null && <div className="text-xs">{pct}</div>}
                      </TableCell>
                      <TableCell className={NUM}>
                        <MoneyText>{formatSignedMoney(formatMoney, row.deltaGross)}</MoneyText>
                      </TableCell>
                      <TableCell className={NUM}>
                        <MoneyText>{formatSignedMoney(formatMoney, row.deltaEmployerCost)}</MoneyText>
                      </TableCell>
                      <TableCell>
                        {nonZeroComponents.length === 0 ? (
                          <span className="text-xs text-muted-foreground">-</span>
                        ) : (
                          <div className="flex flex-wrap gap-1 text-xs">
                            {nonZeroComponents.map((key) => (
                              <Badge key={key} variant="outline" className="tabular-nums">
                                {t(`components.${key}`)}: {formatSignedMoney(formatMoney, row.componentDeltas[key])}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </TableCell>
                      <TableCell>
                        <div className="flex flex-wrap gap-1">
                          {row.reasons.map((r) => (
                            <Badge key={r} variant={REASON_BADGE_VARIANT[r]}>
                              {t(`reasons.${r}`)}
                            </Badge>
                          ))}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </>
      )}
        </>
      )}
    </Card>
  );
}
