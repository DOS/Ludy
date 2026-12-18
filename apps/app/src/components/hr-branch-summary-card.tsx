// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38A S38A-3 (#9863): Branch Operations & Attendance Summary card (`hr.workLocations.summary`).
// Security boundary: VND estimated labor cost columns are rendered ONLY when `isOwnerOrAdmin` is true AND backend
// includes `includesLaborCost: true` with `laborCost` present. Branch managers NEVER see VND or labor-cost UI.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { vietnamMonth, type HrBranchSummaryResult } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { DataTable, Empty, ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function addDaysIso(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
}

export interface HrBranchSummaryCardProps {
  legalEntityId?: string | undefined;
  weekStart: string;
  selectedWorkLocationId?: string | undefined;
  isOwnerOrAdmin: boolean;
  initialSummaryOverride?: HrBranchSummaryResult | null | undefined;
}

export function HrBranchSummaryCard({
  legalEntityId,
  weekStart,
  selectedWorkLocationId,
  isOwnerOrAdmin,
  initialSummaryOverride,
}: HrBranchSummaryCardProps) {
  const t = useTranslations('hrAttendance.shifts.branchSummary');
  const f = useFormat();

  const [periodMode, setPeriodMode] = useState<'week' | 'month'>('week');
  const [month, setMonth] = useState(() => weekStart.slice(0, 7) || vietnamMonth(new Date()));

  const dateFrom = weekStart;
  const dateTo = addDaysIso(weekStart, 6);

  const summaryQ = useQuery({
    ...orpc.hr.workLocations.summary.queryOptions({
      input:
        periodMode === 'week'
          ? {
              ...(legalEntityId ? { legalEntityId } : {}),
              ...(selectedWorkLocationId ? { workLocationId: selectedWorkLocationId } : {}),
              dateFrom,
              dateTo,
            }
          : {
              ...(legalEntityId ? { legalEntityId } : {}),
              ...(selectedWorkLocationId ? { workLocationId: selectedWorkLocationId } : {}),
              month,
            },
    }),
    enabled: initialSummaryOverride === undefined && (periodMode === 'week' || /^\d{4}-\d{2}$/.test(month)),
    staleTime: 15_000,
  });

  const summary = initialSummaryOverride ?? summaryQ.data;
  const branches = summary?.branches ?? [];
  const totals = summary?.totals;

  // Hard UI security gate: branch managers NEVER see VND estimated labor cost columns or notes.
  const showLaborCost =
    isOwnerOrAdmin === true &&
    summary?.includesLaborCost === true &&
    (Boolean(totals?.laborCost) || branches.some((b) => Boolean(b.laborCost)));

  const head: string[] = [
    t('colBranch'),
    t('colCoverage'),
    t('colGaps'),
    t('colWorkedHours'),
    t('colAnomalies'),
    t('colOtHours'),
    t('colFloaterHours'),
    ...(showLaborCost ? [t('colEstimatedLaborCost')] : []),
  ];

  return (
    <Card className="block space-y-4 p-4" data-testid="hr-branch-summary-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-base font-medium text-foreground">{t('title')}</h3>
          <p className="text-sm text-muted-foreground">
            {summary
              ? t('periodRange', { start: summary.dateFrom, end: summary.dateTo })
              : t('subtitle')}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            size="sm"
            value={periodMode}
            onValueChange={(next) => setPeriodMode(next === 'month' ? 'month' : 'week')}
            aria-label={t('periodModeAria')}
            data-testid="hr-branch-summary-period"
          >
            <SegmentedControlItem
              value="week"
              className={PHONE_TARGET}
              data-testid="hr-branch-summary-mode-week"
            >
              {t('weeklyBtn')}
            </SegmentedControlItem>
            <SegmentedControlItem
              value="month"
              className={PHONE_TARGET}
              data-testid="hr-branch-summary-mode-month"
            >
              {t('monthlyBtn')}
            </SegmentedControlItem>
          </SegmentedControl>
          {periodMode === 'month' && (
            <Input
              type="month"
              value={month}
              onChange={(e) => setMonth(e.target.value)}
              aria-label={t('monthInputAria')}
              className={`w-40 ${PHONE_TARGET}`}
              data-testid="hr-branch-summary-month-input"
            />
          )}
        </div>
      </div>

      {summaryQ.error && <ErrorText>{errorMessage(summaryQ.error)}</ErrorText>}

      {summaryQ.isLoading && !summary ? (
        <div className="space-y-2" aria-busy="true" data-testid="hr-branch-summary-skeleton">
          <Skeleton className="h-9 w-full rounded-md" />
          <Skeleton className="h-9 w-full rounded-md" />
        </div>
      ) : branches.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
      ) : (
        <>
          <div data-testid="hr-branch-summary-table">
            <DataTable stacked head={head} numeric={showLaborCost ? [7] : []}>
            {branches.map((branch) => {
              const coverageBadgeVariant =
                branch.criticalUnderstaffedCount > 0
                  ? 'destructive'
                  : branch.understaffedCount > 0
                    ? 'warning'
                    : 'success';
              return (
                <TableRow
                  key={branch.workLocationId}
                  data-testid={`hr-branch-summary-row-${branch.workLocationId}`}
                >
                  <TableCell data-label={t('colBranch')} className="font-medium">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline">{branch.workLocationCode}</Badge>
                      <span>{branch.workLocationName}</span>
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colCoverage')} className="tabular-nums">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant={coverageBadgeVariant}>{Math.round(branch.coveragePercent)}%</Badge>
                      <span className="text-xs text-muted-foreground">
                        ({branch.scheduledShifts}/{branch.targetHeadcountTotal})
                      </span>
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colGaps')} className="tabular-nums">
                    <div className="flex flex-wrap items-center gap-1">
                      {branch.criticalUnderstaffedCount > 0 && (
                        <Badge variant="destructive">
                          {t('criticalGapCount', { count: String(branch.criticalUnderstaffedCount) })}
                        </Badge>
                      )}
                      {branch.understaffedCount > branch.criticalUnderstaffedCount && (
                        <Badge variant="warning">
                          {t('warnGapCount', {
                            count: String(branch.understaffedCount - branch.criticalUnderstaffedCount),
                          })}
                        </Badge>
                      )}
                      {branch.understaffedCount === 0 && (
                        <span className="text-xs text-muted-foreground">{t('zeroGaps')}</span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colWorkedHours')} className="tabular-nums">
                    {t('hoursUnit', { hours: branch.workedHours })}
                  </TableCell>
                  <TableCell data-label={t('colAnomalies')} className="tabular-nums">
                    <div className="flex flex-wrap gap-1 text-xs">
                      <span>{t('lateCount', { count: String(branch.lateCount) })}</span>
                      <span>·</span>
                      <span>{t('missingCheckoutCount', { count: String(branch.missingCheckoutCount) })}</span>
                      {branch.outOfZoneCount > 0 && (
                        <>
                          <span>·</span>
                          <span className="text-warning">
                            {t('outOfZoneCount', { count: String(branch.outOfZoneCount) })}
                          </span>
                        </>
                      )}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colOtHours')} className="tabular-nums">
                    <div className="flex flex-wrap items-center gap-1">
                      <span>{t('hoursUnit', { hours: branch.overtimeHours })}</span>
                      {branch.otCapAlertCount > 0 && (
                        <Badge variant="warning">
                          {t('otAlertCount', { count: String(branch.otCapAlertCount) })}
                        </Badge>
                      )}
                    </div>
                  </TableCell>
                  <TableCell data-label={t('colFloaterHours')} className="tabular-nums text-xs">
                    {t('floaterSummary', {
                      borrowed: branch.floaterHoursBorrowed,
                      lent: branch.floaterHoursLent,
                    })}
                  </TableCell>
                  {showLaborCost && (
                    <TableCell
                      data-label={t('colEstimatedLaborCost')}
                      className="tabular-nums whitespace-nowrap"
                      data-testid={`hr-branch-summary-cost-${branch.workLocationId}`}
                    >
                      {branch.laborCost ? (
                        <div className="space-y-0.5">
                          <div className="font-medium text-foreground">
                            {f.money(branch.laborCost.estimatedTotalLaborCostVnd, 'VND')}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            {t('costBreakdown', {
                              normal: f.money(branch.laborCost.estimatedNormalCostVnd, 'VND'),
                              ot: f.money(branch.laborCost.estimatedOvertimeCostVnd, 'VND'),
                            })}
                          </div>
                        </div>
                      ) : (
                        <span className="text-xs text-muted-foreground">-</span>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              );
            })}
            {totals && branches.length > 1 && (
              <TableRow className="bg-muted/30 font-medium" data-testid="hr-branch-summary-totals-row">
                <TableCell data-label={t('colBranch')}>{t('totalsLabel')}</TableCell>
                <TableCell data-label={t('colCoverage')} className="tabular-nums">
                  {Math.round(totals.coveragePercent)}% ({totals.scheduledShifts}/{totals.targetHeadcountTotal})
                </TableCell>
                <TableCell data-label={t('colGaps')} className="tabular-nums">
                  {totals.understaffedCount}
                </TableCell>
                <TableCell data-label={t('colWorkedHours')} className="tabular-nums">
                  {t('hoursUnit', { hours: totals.workedHours })}
                </TableCell>
                <TableCell data-label={t('colAnomalies')} className="tabular-nums text-xs">
                  {t('lateCount', { count: String(totals.lateCount) })} ·{' '}
                  {t('missingCheckoutCount', { count: String(totals.missingCheckoutCount) })}
                </TableCell>
                <TableCell data-label={t('colOtHours')} className="tabular-nums">
                  {t('hoursUnit', { hours: totals.overtimeHours })}
                </TableCell>
                <TableCell data-label={t('colFloaterHours')} className="tabular-nums text-xs">
                  {t('floaterSummary', {
                    borrowed: totals.floaterHoursBorrowed,
                    lent: totals.floaterHoursLent,
                  })}
                </TableCell>
                {showLaborCost && (
                  <TableCell
                    data-label={t('colEstimatedLaborCost')}
                    className="tabular-nums whitespace-nowrap"
                    data-testid="hr-branch-summary-totals-cost"
                  >
                    {totals.laborCost ? f.money(totals.laborCost.estimatedTotalLaborCostVnd, 'VND') : '-'}
                  </TableCell>
                )}
              </TableRow>
            )}
            </DataTable>
          </div>

          {showLaborCost && (
            <p className="text-xs text-muted-foreground" data-testid="hr-branch-summary-cost-note">
              {t('laborCostNote')}
            </p>
          )}
        </>
      )}
    </Card>
  );
}
