// SPDX-License-Identifier: AGPL-3.0-only
// Monthly Expense Budgets (Budget vs Actual) & Recurring Fixed-Expense Drafts workbench (/$slug/budgets, Wave 65c).
// All amounts come from posted ledger lines and saved caps as canonical decimal strings. Ly (coworker="finance")
// provides read-only commentary gated by useAiAvailability('finance') with full deterministic fallback when AI is off.
// Recurring draft generation creates unposted voucher proposals requiring human approval in Pending approval.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  BUDGET_LINE_CATEGORIES,
  BUDGET_ROLLUP_GRANULARITIES,
  EXPENSE_BUDGET_CATEGORIES,
  EXPENSE_BUDGET_WARNING_PCT_DEFAULT,
  RECURRING_EXPENSE_GENERATION_STATUSES,
  RECURRING_EXPENSE_VOUCHER_TYPES,
  isGlobalPack,
  type BudgetLineCategory,
  type BudgetRollupGranularity,
  type BudgetRollupLine,
  type ExpenseBudgetCategory,
  type ExpenseBudgetCategoryRow,
  type ExpenseBudgetKpis,
  type ExpenseBudgetStatus,
  type FinanceRecurringExpenseGenerateDraftsResult,
  type RecurringExpenseGenerationStatus,
  type RecurringExpenseTemplateView,
  type RecurringExpenseVoucherType,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ActiveFilterChips, FilterBar } from '@ludy/ui/components/filter-bar';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import {
  BudgetEditDialog,
  BudgetRollupSummaryPanel,
  LyBudgetAlertCard,
  RecurringExpensesPanel,
  RecurringTemplateSheet,
  type BudgetEditTarget,
} from '../components/finance-budgets-panels.tsx';
import {
  CardSkeleton,
  DataTable,
  Empty,
  LoadError,
  MoneyText,
  PageCanvas,
  PageHeader,
  TableSkeleton,
} from '../components/ui.tsx';
import { useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  buildRecurringScheduleCsv,
  computeBudgetPacingSummary,
  computeRecurringCommitmentSummary,
  normalizeBudgetCurrency,
  recurringScheduleCsvFilename,
  resolveBudgetCalendarToday,
  type BudgetPacingSummary,
  type RecurringCommitmentSummary,
} from '../lib/budget-pacing.ts';
import {
  BUDGETS_WORKBENCH_TABS,
  budgetRollupCsvFilename,
  budgetVsActualCsvFilename,
  buildBudgetRollupCsv,
  buildBudgetVsActualCsv,
  buildBudgetVyPrompt,
  canGenerateRecurringDrafts,
  clampProgressPercent,
  countBudgetRowsByFilter,
  downloadBudgetVsActualCsv,
  filterBudgetRows,
  isBudgetManagerRole,
  isNegativeDecimal,
  recentBudgetMonths,
  recentBudgetQuarters,
  recentBudgetYears,
  type BudgetStatusFilter,
  type BudgetsWorkbenchTab,
} from '../lib/finance-budgets.ts';
import { resolveTabFromUrl, syncTabToUrl } from '../lib/finance-nav-prefs.ts';
import { dispatchOpenVyDrawer } from '../lib/home-vy.ts';
import { toast } from '../lib/toast.ts';

function statusBadgeVariant(status: ExpenseBudgetStatus) {
  if (status === 'over') return 'destructive' as const;
  if (status === 'warning') return 'warning' as const;
  return 'success' as const;
}

function progressBarClass(status: ExpenseBudgetStatus): string {
  if (status === 'over') return 'bg-destructive';
  if (status === 'warning') return 'bg-warning';
  return 'bg-success';
}

export function BudgetKpiStrip({
  kpis,
  currency,
}: {
  kpis: ExpenseBudgetKpis;
  currency?: string | undefined;
}) {
  const t = useTranslations('financeBudgets');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const resolvedCurrency = normalizeBudgetCurrency(currency ?? orgCurrency);
  const varianceNegative = isNegativeDecimal(kpis.totalRemaining);
  return (
    <StatStrip columns={4} className="mb-6" data-testid="budgets-kpi-strip">
      <StatCard
        className="accounting-card-hover min-w-0"
        label={t('kpi.totalBudget')}
        value={<MoneyText>{f.money(kpis.totalBudget, resolvedCurrency)}</MoneyText>}
        hint={t('kpi.totalBudgetHint', {
          manual: String(kpis.manualCount),
          defaults: String(kpis.defaultCount),
        })}
        data-testid="budgets-kpi-total"
      />
      <StatCard
        className="accounting-card-hover min-w-0"
        label={t('kpi.actualSpend')}
        value={<MoneyText>{f.money(kpis.totalActual, resolvedCurrency)}</MoneyText>}
        delta={kpis.percentUsed === null ? undefined : t('kpi.percentUsed', { percent: kpis.percentUsed })}
        deltaTone={kpis.overCount > 0 ? 'negative' : 'neutral'}
        data-testid="budgets-kpi-actual"
      />
      <StatCard
        className="accounting-card-hover min-w-0"
        label={t('kpi.variance')}
        value={
          <MoneyText className={varianceNegative ? 'text-destructive' : undefined}>
            {f.money(kpis.totalRemaining, resolvedCurrency)}
          </MoneyText>
        }
        hint={varianceNegative ? t('kpi.varianceOver') : undefined}
        data-testid="budgets-kpi-variance"
      />
      <StatCard
        className="accounting-card-hover min-w-0"
        label={t('kpi.flagged')}
        value={<span className="font-mono tabular-nums">{String(kpis.flaggedCount)}</span>}
        hint={
          kpis.overCount > 0
            ? t('kpi.flaggedOverHint', { over: String(kpis.overCount) })
            : t('kpi.flaggedOkHint')
        }
        data-testid="budgets-kpi-flagged"
      />
    </StatStrip>
  );
}

export function BudgetPacingBanner({
  pacing,
}: {
  pacing: BudgetPacingSummary;
}) {
  const t = useTranslations('financeBudgets');
  const f = useFormat();

  if (!pacing.isActiveMonth || pacing.elapsedDays === null || pacing.totalDays === null || pacing.elapsedPct === null) {
    return null;
  }

  const varianceNegative = pacing.totalProjectedVariance !== null && isNegativeDecimal(pacing.totalProjectedVariance);

  return (
    <section
      aria-label={t('pacing.bannerLabel')}
      className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/25 px-4 py-3"
      data-testid="budgets-pacing-banner"
    >
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
        <span
          className="inline-flex items-center rounded-md bg-background px-2.5 py-1 font-mono text-xs font-medium text-foreground tabular-nums border border-border"
          data-testid="budgets-pacing-elapsed"
        >
          {t('pacing.elapsedDays', {
            elapsed: String(pacing.elapsedDays),
            total: String(pacing.totalDays),
            percent: f.decimal(pacing.elapsedPct, 1),
          })}
        </span>
        {pacing.totalProjectedEom !== null ? (
          <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-1.5">
            <div className="flex items-baseline gap-2">
              <dt className="text-xs text-muted-foreground">{t('pacing.projectedTotalLabel')}</dt>
              <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="budgets-pacing-projected-total">
                <MoneyText>{f.money(pacing.totalProjectedEom, pacing.currency)}</MoneyText>
              </dd>
            </div>
            {pacing.totalProjectedVariance !== null ? (
              <div className="flex items-baseline gap-2">
                <dt className="text-xs text-muted-foreground">{t('pacing.projectedVarianceLabel')}</dt>
                <dd
                  className={cn(
                    'text-sm font-semibold tabular-nums',
                    varianceNegative ? 'text-destructive' : 'text-foreground',
                  )}
                  data-testid="budgets-pacing-projected-variance"
                >
                  <MoneyText>{f.money(pacing.totalProjectedVariance, pacing.currency)}</MoneyText>
                </dd>
              </div>
            ) : null}
          </dl>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {pacing.atRiskCount > 0 ? (
          <Badge variant="warning" className="accounting-status-badge tabular-nums" data-testid="budgets-pacing-at-risk-count">
            {t('pacing.atRiskCount', { count: String(pacing.atRiskCount) })}
          </Badge>
        ) : pacing.projectedOverCount === 0 && pacing.totalProjectedPercentUsed !== null ? (
          <Badge variant="success" className="accounting-status-badge" data-testid="budgets-pacing-on-pace">
            {t('pacing.onPaceBadge')}
          </Badge>
        ) : null}
      </div>
    </section>
  );
}

export function RecurringCommitmentStrip({
  summary,
  month,
  canExport,
  onExportCsv,
}: {
  summary: RecurringCommitmentSummary;
  month: string;
  canExport: boolean;
  onExportCsv: () => void;
}) {
  const t = useTranslations('financeBudgets');
  const f = useFormat();
  const exportLabel = t('recurringCsv.exportButton');
  // WCAG 2.5.3: aria-label begins verbatim with visible button text in both EN and VI.
  const exportAriaLabel = `${exportLabel} (${summary.currency}, ${month})`;

  return (
    <section
      aria-label={t('recurringSummary.regionLabel')}
      className="mb-6 space-y-3"
      data-testid="recurring-commitment-section"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-0.5">
          <h2 className="text-sm font-semibold text-foreground">{t('recurringSummary.title')}</h2>
          <p className="text-xs text-muted-foreground">
            {t('recurringSummary.subtitle', { currency: summary.currency })}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 shrink-0"
          disabled={!canExport || summary.totalCount === 0}
          aria-label={exportAriaLabel}
          onClick={onExportCsv}
          data-testid="recurring-export-csv"
        >
          {exportLabel}
        </Button>
      </div>

      <StatStrip
        columns={3}
        className="grid-cols-1 sm:grid-cols-3"
        data-testid="recurring-commitment-strip"
      >
        <StatCard
          className="accounting-card-hover min-w-0"
          label={t('recurringSummary.activeMonthlyBurn')}
          value={<MoneyText>{f.money(summary.activeMonthlyTotal, summary.currency)}</MoneyText>}
          hint={t('recurringSummary.activeMonthlyHint', { active: String(summary.activeCount) })}
          data-testid="recurring-kpi-monthly"
        />
        <StatCard
          className="accounting-card-hover min-w-0"
          label={t('recurringSummary.annualizedRunRate')}
          value={<MoneyText>{f.money(summary.annualizedRunRate, summary.currency)}</MoneyText>}
          hint={t('recurringSummary.annualizedHint')}
          data-testid="recurring-kpi-annualized"
        />
        <StatCard
          className="accounting-card-hover min-w-0"
          label={t('recurringSummary.templatesStatus')}
          value={
            <span className="font-mono text-lg tabular-nums sm:text-xl">
              {t('recurringSummary.activePausedRatio', {
                active: String(summary.activeCount),
                paused: String(summary.pausedCount),
              })}
            </span>
          }
          hint={
            summary.totalCount === 0
              ? t('recurringSummary.emptyHint')
              : summary.pausedCount > 0
                ? t('recurringSummary.pausedAmountHint', {
                    amount: f.money(summary.pausedMonthlyTotal, summary.currency),
                  })
                : t('recurringSummary.allActiveHint', { total: String(summary.totalCount) })
          }
          data-testid="recurring-kpi-counts"
        />
      </StatStrip>
    </section>
  );
}

export function BudgetVarianceFilterPills({
  value,
  counts,
  onChange,
}: {
  value: BudgetStatusFilter;
  counts?: Readonly<Record<BudgetStatusFilter, number>> | undefined;
  onChange: (next: BudgetStatusFilter) => void;
}) {
  const t = useTranslations('financeBudgets');
  const choices: readonly BudgetStatusFilter[] = ['all', 'flagged', 'over'];
  return (
    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('filters.statusLabel')}>
      {choices.map((choice) => {
        const active = value === choice;
        return (
          <Button
            key={choice}
            type="button"
            size="sm"
            variant={active ? 'default' : 'outline'}
            aria-pressed={active}
            className="gap-1.5 max-md:min-h-11"
            onClick={() => onChange(choice)}
            data-testid={`budgets-filter-${choice}`}
          >
            <span>{t(`filters.${choice}`)}</span>
            {counts ? (
              <>
                {' '}
                <span
                  className={cn(
                    'inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 font-mono text-xs leading-none tabular-nums',
                    active ? 'bg-primary-foreground/20 text-primary-foreground' : 'bg-muted text-muted-foreground',
                  )}
                  data-testid={`budgets-filter-count-${choice}`}
                >
                  {String(counts[choice])}
                </span>
              </>
            ) : null}
          </Button>
        );
      })}
    </div>
  );
}

export function BudgetVsActualTable({
  rows,
  canManage,
  onEdit,
  onResetFilter,
  currency,
  pacing,
}: {
  rows: readonly ExpenseBudgetCategoryRow[];
  canManage: boolean;
  onEdit: (row: ExpenseBudgetCategoryRow) => void;
  onResetFilter?: (() => void) | undefined;
  currency?: string | undefined;
  pacing?: BudgetPacingSummary | undefined;
}) {
  const t = useTranslations('financeBudgets');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const resolvedCurrency = normalizeBudgetCurrency(currency ?? pacing?.currency ?? orgCurrency);
  const showPacing = Boolean(pacing?.isActiveMonth);

  if (rows.length === 0) {
    return (
      <Empty
        title={t('table.emptyFilteredTitle')}
        hint={t('table.emptyFilteredHint')}
        action={
          onResetFilter ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="max-md:min-h-11"
              onClick={onResetFilter}
              data-testid="budgets-empty-reset"
            >
              {t('filters.clearAll')}
            </Button>
          ) : undefined
        }
        compact
      />
    );
  }

  const head = [
    t('table.category'),
    t('table.budget'),
    t('table.actual'),
    t('table.remaining'),
    ...(showPacing ? [t('pacing.columnHeader')] : []),
    t('table.utilization'),
    t('table.status'),
    ...(canManage ? [t('table.actions')] : []),
  ];
  const numericCols = showPacing ? [1, 2, 3, 4] : [1, 2, 3];

  return (
    <div className="accounting-table-region">
    <DataTable head={head} numeric={numericCols} stickyFirstCol>
      {rows.map((row) => {
        const categoryName = t(`categories.${row.category}`);
        const pctWidth = clampProgressPercent(row.percentUsed);
        const remainingNegative = isNegativeDecimal(row.remaining);
        const rowPacing = showPacing ? pacing?.byCategory[row.category] : undefined;
        const projectedOver = Boolean(
          rowPacing?.projectedVariance && isNegativeDecimal(rowPacing.projectedVariance),
        );
        const absProjectedOver = projectedOver && rowPacing?.projectedVariance
          ? rowPacing.projectedVariance.replace(/^-/, '')
          : null;
        return (
          <TableRow key={row.category} data-testid={`budget-row-${row.category}`}>
            <TableCell>
              <span className="font-medium text-foreground">{categoryName}</span>
              {row.accountPrefixes.length > 0 ? (
                <span className="block font-mono text-xs text-muted-foreground">
                  {row.accountPrefixes.join(', ')}
                </span>
              ) : null}
            </TableCell>
            <TableCell className="text-right">
              <div className="flex flex-col items-end gap-0.5">
                <MoneyText>{f.money(row.budget, resolvedCurrency)}</MoneyText>
                <span className="text-xs text-muted-foreground">{t(`source.${row.source}`)}</span>
              </div>
            </TableCell>
            <TableCell className="text-right">
              <MoneyText>{f.money(row.actual, resolvedCurrency)}</MoneyText>
            </TableCell>
            <TableCell className="text-right">
              <MoneyText className={remainingNegative ? 'text-destructive' : undefined}>
                {f.money(row.remaining, resolvedCurrency)}
              </MoneyText>
            </TableCell>
            {showPacing ? (
              <TableCell className="min-w-32 text-right" data-testid={`budget-projected-${row.category}`}>
                {rowPacing?.projectedEomSpend !== null && rowPacing?.projectedEomSpend !== undefined ? (
                  <div className="flex flex-col items-end gap-0.5">
                    <MoneyText className={projectedOver ? 'text-destructive' : undefined}>
                      {f.money(rowPacing.projectedEomSpend, resolvedCurrency)}
                    </MoneyText>
                    {absProjectedOver !== null ? (
                      <span className="text-xs tabular-nums text-destructive">
                        {t('pacing.projectedOverDelta', { amount: f.money(absProjectedOver, resolvedCurrency) })}
                      </span>
                    ) : rowPacing.projectedPercentUsed !== null ? (
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {t('pacing.projectedPctOfCap', { percent: f.decimal(rowPacing.projectedPercentUsed, 1) })}
                      </span>
                    ) : null}
                  </div>
                ) : (
                  <span className="font-mono text-xs text-muted-foreground">-</span>
                )}
              </TableCell>
            ) : null}
            <TableCell className="min-w-36">
              <div className="flex items-center gap-2">
                <div
                  role="progressbar"
                  aria-label={t('table.progressLabel', { category: categoryName })}
                  aria-valuenow={pctWidth}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  className="h-2 flex-1 overflow-hidden rounded-full bg-muted"
                >
                  <div
                    className={cn(
                      'h-full w-full origin-left rounded-full motion-safe:transition-transform motion-safe:duration-200 motion-reduce:transition-none',
                      progressBarClass(row.status),
                    )}
                    style={{ transform: `scaleX(${String(pctWidth / 100)})` }}
                  />
                </div>
                <span className="w-12 text-right font-mono text-xs tabular-nums text-muted-foreground">
                  {row.percentUsed === null ? '-' : `${row.percentUsed}%`}
                </span>
              </div>
            </TableCell>
            <TableCell>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant={statusBadgeVariant(row.status)} className="accounting-status-badge" data-testid={`budget-status-${row.category}`}>
                  {t(`status.${row.status}`)}
                </Badge>
                {row.warningPct !== undefined && row.warningPct !== EXPENSE_BUDGET_WARNING_PCT_DEFAULT ? (
                  <Badge variant="outline" className="font-mono tabular-nums" data-testid={`budget-threshold-${row.category}`}>
                    {t('rollup.warningThresholdChip', { percent: String(row.warningPct) })}
                  </Badge>
                ) : null}
                {rowPacing?.atRiskOverspend ? (
                  <Badge variant="warning" className="accounting-status-badge" data-testid={`budget-pacing-badge-${row.category}`}>
                    {t('pacing.atRiskBadge')}
                  </Badge>
                ) : null}
              </div>
            </TableCell>
            {canManage ? (
              <TableCell>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="max-md:min-h-11"
                  onClick={() => onEdit(row)}
                  data-testid={`budget-edit-${row.category}`}
                >
                  {t('table.edit')}
                </Button>
              </TableCell>
            ) : null}
          </TableRow>
        );
      })}
    </DataTable>
    </div>
  );
}

export function BudgetRollupOpexTable({
  rows,
  currency,
}: {
  rows: readonly BudgetRollupLine[];
  currency: string;
}) {
  const t = useTranslations('financeBudgets');
  const f = useFormat();
  const head = [
    t('table.category'),
    t('rollup.budget'),
    t('rollup.actual'),
    t('rollup.variance'),
    t('table.utilization'),
    t('rollup.warningPctCol'),
    t('table.status'),
  ];
  return (
    <div className="accounting-table-region">
      <DataTable head={head} numeric={[1, 2, 3, 5]} stickyFirstCol>
        {rows.map((row) => {
          const categoryName = t(`categories.${row.category}`);
          const pctWidth = clampProgressPercent(row.percentUsed);
          const varianceNeg = isNegativeDecimal(row.variance);
          return (
            <TableRow key={row.category} data-testid={`rollup-opex-row-${row.category}`}>
              <TableCell className="min-w-0 [overflow-wrap:anywhere]">
                <span className="font-medium text-foreground">{categoryName}</span>
                {row.accountPrefixes.length > 0 ? (
                  <span className="block font-mono text-xs text-muted-foreground">
                    {row.accountPrefixes.join(', ')}
                  </span>
                ) : null}
              </TableCell>
              <TableCell className="text-right">
                <div className="flex flex-col items-end gap-0.5">
                  <MoneyText>{f.money(row.budget, currency)}</MoneyText>
                  <span className="text-xs text-muted-foreground">{t(`source.${row.source}`)}</span>
                </div>
              </TableCell>
              <TableCell className="text-right">
                <MoneyText>{f.money(row.actual, currency)}</MoneyText>
              </TableCell>
              <TableCell className="text-right">
                <MoneyText className={varianceNeg ? 'text-destructive' : undefined}>
                  {f.money(row.variance, currency)}
                </MoneyText>
              </TableCell>
              <TableCell className="min-w-36">
                <div className="flex items-center gap-2">
                  <div
                    role="progressbar"
                    aria-label={t('table.progressLabel', { category: categoryName })}
                    aria-valuenow={pctWidth}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    className="h-2 flex-1 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className={cn(
                        'h-full w-full origin-left rounded-full motion-safe:transition-transform motion-safe:duration-200 motion-reduce:transition-none',
                        progressBarClass(row.status),
                      )}
                      style={{ transform: `scaleX(${String(pctWidth / 100)})` }}
                    />
                  </div>
                  <span className="w-12 text-right font-mono text-xs tabular-nums text-muted-foreground">
                    {row.percentUsed === null ? '-' : `${row.percentUsed}%`}
                  </span>
                </div>
              </TableCell>
              <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
                {`>= ${String(row.warningPct)}%`}
              </TableCell>
              <TableCell>
                {(row.coveredMonths ?? row.monthsInPeriod) < row.monthsInPeriod ? (
                  <Badge variant="outline" className="accounting-status-badge">
                    {row.coveredMonths === 0 ? t('source.none') : t('rollup.partialTarget')}
                  </Badge>
                ) : (
                  <Badge variant={statusBadgeVariant(row.status)} className="accounting-status-badge">
                    {t(`status.${row.status}`)}
                  </Badge>
                )}
              </TableCell>
            </TableRow>
          );
        })}
      </DataTable>
    </div>
  );
}

export function FinanceBudgetsPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('financeBudgets');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const orgCurrency = useOrgCurrency();
  const entity = useChosenEntity();
  const org = useQuery(orpc.org.get.queryOptions());

  // Fail-closed tenant isolation: prior org role, currency, and queries never leak across slug switches.
  const orgMatchesSlug = Boolean(slug && org.data?.slug === slug);
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const canManage = orgMatchesSlug && isBudgetManagerRole(org.data?.role);
  const canGenerate = orgMatchesSlug && canGenerateRecurringDrafts(org.data?.role);
  const bookCurrency = normalizeBudgetCurrency(
    orgMatchesSlug ? (org.data?.baseCurrency ?? orgCurrency) : 'VND',
  );

  const todayIso = useMemo(() => resolveBudgetCalendarToday(isGlobalOrg), [isGlobalOrg]);
  const monthChoices = useMemo(() => recentBudgetMonths(todayIso, 12), [todayIso]);
  const quarterChoices = useMemo(() => recentBudgetQuarters(todayIso, 8), [todayIso]);
  const yearChoices = useMemo(() => recentBudgetYears(todayIso, 4), [todayIso]);
  const defaultMonth = monthChoices[0] ?? todayIso.slice(0, 7);
  const defaultQuarter = quarterChoices[0] ?? `${todayIso.slice(0, 4)}-Q1`;
  const defaultYear = yearChoices[0] ?? todayIso.slice(0, 4);

  const [granularity, setGranularity] = useState<BudgetRollupGranularity>('month');
  const [userSelectedMonth, setUserSelectedMonth] = useState<string | null>(null);
  const [userSelectedQuarter, setUserSelectedQuarter] = useState<string | null>(null);
  const [userSelectedYear, setUserSelectedYear] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<BudgetStatusFilter>('all');
  const [tab, setTab] = useState<BudgetsWorkbenchTab>(() =>
    resolveTabFromUrl(BUDGETS_WORKBENCH_TABS, 'budgets'),
  );
  const [editingRow, setEditingRow] = useState<BudgetEditTarget | null>(null);
  const [templateSheetOpen, setTemplateSheetOpen] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<RecurringExpenseTemplateView | null>(null);
  const [lastGenerateResult, setLastGenerateResult] = useState<FinanceRecurringExpenseGenerateDraftsResult | null>(null);
  const [seenScope, setSeenScope] = useState(() => ({
    slug,
    legalEntityId: entity.legalEntityId ?? null,
  }));

  const currentLegalEntityId = entity.legalEntityId ?? null;
  const scopeRef = useRef({ slug, legalEntityId: currentLegalEntityId });
  scopeRef.current = { slug, legalEntityId: currentLegalEntityId };

  // Synchronous render-time reset on [slug, legalEntityId] change so stale editing/filter state never flashes.
  if (seenScope.slug !== slug || seenScope.legalEntityId !== currentLegalEntityId) {
    setSeenScope({ slug, legalEntityId: currentLegalEntityId });
    setEditingRow(null);
    setEditingTemplate(null);
    setTemplateSheetOpen(false);
    setLastGenerateResult(null);
    setStatusFilter('all');
    setUserSelectedMonth(null);
    setUserSelectedQuarter(null);
    setUserSelectedYear(null);
    setGranularity('month');
  }

  const month = userSelectedMonth && monthChoices.includes(userSelectedMonth)
    ? userSelectedMonth
    : defaultMonth;
  const quarter = userSelectedQuarter && quarterChoices.includes(userSelectedQuarter)
    ? userSelectedQuarter
    : defaultQuarter;
  const year = userSelectedYear && yearChoices.includes(userSelectedYear)
    ? userSelectedYear
    : defaultYear;
  const activePeriod = granularity === 'quarter' ? quarter : granularity === 'year' ? year : month;
  const periodChoices = granularity === 'quarter' ? quarterChoices : granularity === 'year' ? yearChoices : monthChoices;

  const handleTabChange = (next: string) => {
    if (next !== 'budgets' && next !== 'recurring') return;
    setTab(next);
    syncTabToUrl(next, 'budgets', BUDGETS_WORKBENCH_TABS);
  };

  const budgetsQuery = useQuery({
    ...orpc.financeExpenseBudgets.get.queryOptions({
      input: {
        month,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      },
    }),
    enabled: entity.ready && orgMatchesSlug && granularity === 'month',
  });

  const rollupQuery = useQuery({
    ...orpc.financeExpenseBudgets.rollup.queryOptions({
      input: {
        period: activePeriod,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      },
    }),
    enabled: entity.ready && orgMatchesSlug,
  });

  const templatesQuery = useQuery({
    ...orpc.financeExpenseBudgets.templatesList.queryOptions({
      input: {
        month,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      },
    }),
    enabled: entity.ready && orgMatchesSlug && granularity === 'month' && tab === 'recurring',
  });

  const resetAllMutation = useMutation({
    mutationFn: () => {
      if (!orgMatchesSlug) {
        return Promise.reject(new Error('Organization context is still syncing.'));
      }
      return orpc.financeExpenseBudgets.resetDefaults.call({
        month,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.financeExpenseBudgets.key() });
      toast(t('actions.resetDone', { month }), 'success');
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const toggleActiveMutation = useMutation({
    mutationFn: (template: RecurringExpenseTemplateView) => {
      if (!orgMatchesSlug) {
        return Promise.reject(new Error('Organization context is still syncing.'));
      }
      return orpc.financeExpenseBudgets.templateSet.call({
        id: template.id,
        legalEntityId: template.legalEntityId,
        label: template.label,
        category: template.category,
        voucherType: template.voucherType,
        amount: template.amount,
        partyId: template.partyId,
        expenseAccount: template.expenseAccount,
        cashAccount: template.cashAccount,
        dayOfMonth: template.dayOfMonth,
        active: !template.active,
        costObject: template.costObject
          ? { kind: template.costObject.kind, code: template.costObject.code }
          : null,
      });
    },
    onSuccess: async (_data, template) => {
      await queryClient.invalidateQueries({ queryKey: orpc.financeExpenseBudgets.key() });
      toast(template.active ? t('recurring.paused') : t('recurring.resumed'), 'success');
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const removeTemplateMutation = useMutation({
    mutationFn: (template: RecurringExpenseTemplateView) => {
      if (!orgMatchesSlug) {
        return Promise.reject(new Error('Organization context is still syncing.'));
      }
      return orpc.financeExpenseBudgets.templateRemove.call({
        id: template.id,
        legalEntityId: template.legalEntityId,
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.financeExpenseBudgets.key() });
      toast(t('recurring.removed'), 'success');
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const generateDraftsMutation = useMutation({
    mutationFn: async (templateIds?: readonly string[]) => {
      if (!orgMatchesSlug) {
        throw new Error('Organization context is still syncing.');
      }
      const capturedScope = { slug, legalEntityId: currentLegalEntityId };
      const result = await orpc.financeExpenseBudgets.generateDrafts.call({
        month,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
        ...(templateIds && templateIds.length > 0 ? { templateIds: [...templateIds] } : {}),
      });
      return { result, capturedScope };
    },
    onSuccess: async ({ result, capturedScope }) => {
      await queryClient.invalidateQueries({ queryKey: orpc.financeExpenseBudgets.key() });
      if (
        scopeRef.current.slug !== capturedScope.slug ||
        scopeRef.current.legalEntityId !== capturedScope.legalEntityId
      ) {
        return;
      }
      setLastGenerateResult(result);
      if (result.created.length > 0) {
        toast(
          t('recurring.result.created', {
            created: String(result.created.length),
            month: result.month,
          }),
          'success',
        );
      }
    },
  });

  const resetGenerateDrafts = generateDraftsMutation.reset;
  useEffect(() => {
    resetGenerateDrafts();
  }, [slug, currentLegalEntityId, resetGenerateDrafts]);

  const data = orgMatchesSlug ? budgetsQuery.data : undefined;
  const rollupData = orgMatchesSlug ? rollupQuery.data : undefined;
  const scopedTemplates = orgMatchesSlug ? (templatesQuery.data?.templates ?? []) : [];

  const filterCounts = useMemo(
    () => (data ? countBudgetRowsByFilter(data.categories) : undefined),
    [data],
  );
  const filteredCategories = useMemo(
    () => (data ? filterBudgetRows(data.categories, statusFilter) : []),
    [data, statusFilter],
  );
  const pacingSummary = useMemo(
    () =>
      computeBudgetPacingSummary({
        periodMonth: data?.month ?? month,
        todayIso,
        rows: data?.categories ?? [],
        currency: bookCurrency,
      }),
    [data, month, todayIso, bookCurrency],
  );
  const recurringSummary = useMemo(
    () => computeRecurringCommitmentSummary(scopedTemplates, bookCurrency),
    [scopedTemplates, bookCurrency],
  );

  const handleExportCsv = () => {
    if (!orgMatchesSlug) return;
    if (granularity !== 'month' && rollupData) {
      const categoryNames: Partial<Record<BudgetLineCategory, string>> = {};
      for (const cat of BUDGET_LINE_CATEGORIES) {
        categoryNames[cat] = t(`categories.${cat}`);
      }
      try {
        const csv = buildBudgetRollupCsv({
          rollup: rollupData,
          headers: {
            period: t('rollup.csvHeaders.period'),
            lineType: t('rollup.csvHeaders.lineType'),
            categoryCode: t('rollup.csvHeaders.categoryCode'),
            accountCodes: t('rollup.csvHeaders.accountCodes'),
            lineName: t('rollup.csvHeaders.lineName'),
            currency: t('rollup.csvHeaders.currency'),
            budget: t('rollup.csvHeaders.budget'),
            actual: t('rollup.csvHeaders.actual'),
            variance: t('rollup.csvHeaders.variance'),
            utilizationPct: t('rollup.csvHeaders.utilizationPct'),
            warningPct: t('rollup.csvHeaders.warningPct'),
            status: t('rollup.csvHeaders.status'),
          },
          categoryNames,
          summaryNames: {
            grossProfit: t('rollup.grossProfit'),
            opexTotal: t('rollup.opexTotal'),
            netProfit: t('rollup.netProfit'),
          },
          kindNames: {
            revenue: t('rollup.kind.revenue'),
            cogs: t('rollup.kind.cogs'),
            opex: t('rollup.kind.opex'),
            summary: t('rollup.kind.summary'),
          },
        });
        if (downloadBudgetVsActualCsv(budgetRollupCsvFilename(rollupData.period, slug), csv)) {
          toast(t('rollup.exportCsvDone', { period: rollupData.period }), 'success');
        }
      } catch (err) {
        toast(errorMessage(err), 'error');
      }
      return;
    }
    if (!data || filteredCategories.length === 0) return;
    const categoryNames: Partial<Record<ExpenseBudgetCategory, string>> = {};
    for (const cat of EXPENSE_BUDGET_CATEGORIES) {
      categoryNames[cat] = t(`categories.${cat}`);
    }
    try {
      const csv = buildBudgetVsActualCsv({
        period: data.month,
        currency: bookCurrency,
        rows: filteredCategories,
        headers: {
          period: t('csv.headers.period'),
          categoryCode: t('csv.headers.categoryCode'),
          accountCodes: t('csv.headers.accountCodes'),
          categoryName: t('csv.headers.categoryName'),
          currency: t('csv.headers.currency'),
          budget: t('csv.headers.budget'),
          actual: t('csv.headers.actual'),
          variance: t('csv.headers.variance'),
          utilizationPct: t('csv.headers.utilizationPct'),
          status: t('csv.headers.status'),
        },
        categoryNames,
        pacing: pacingSummary,
        pacingHeaders: {
          elapsedPct: t('pacing.csvHeaders.elapsedPct'),
          projectedEom: t('pacing.csvHeaders.projectedEom'),
          projectedVariance: t('pacing.csvHeaders.projectedVariance'),
          pacingStatus: t('pacing.csvHeaders.pacingStatus'),
        },
      });
      if (downloadBudgetVsActualCsv(budgetVsActualCsvFilename(data.month, statusFilter, slug), csv)) {
        toast(t('actions.exportCsvDone', { count: String(filteredCategories.length), month: data.month }), 'success');
      }
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const handleAnalyzeWithVy = () => {
    if (!orgMatchesSlug) return;
    const alertsCount = rollupData?.alerts.length ?? 0;
    const criticalCount = rollupData?.alerts.filter((a) => a.severity === 'critical').length ?? 0;
    const summaryFacts = rollupData
      ? `${rollupData.currency}: rev ${rollupData.summary.revenue.actual}/${rollupData.summary.revenue.budget}, cogs ${rollupData.summary.cogs.actual}/${rollupData.summary.cogs.budget}, opex ${rollupData.summary.opexTotal.actual}/${rollupData.summary.opexTotal.budget}, op_profit ${rollupData.summary.netProfit.actual}${rollupData.alerts.length > 0 ? `; alerts: ${rollupData.alerts.slice(0, 5).map((a) => `${a.category}:${a.kind}`).join(', ')}` : ''}`
      : undefined;
    dispatchOpenVyDrawer({
      prompt: buildBudgetVyPrompt({
        period: activePeriod,
        granularity,
        lang,
        alertsCount,
        criticalCount,
        summaryFacts,
      }),
    });
  };

  const handleExportRecurringCsv = () => {
    if (!orgMatchesSlug || scopedTemplates.length === 0) return;
    const exportMonth = templatesQuery.data?.month ?? month;
    const categoryNames: Partial<Record<ExpenseBudgetCategory, string>> = {};
    for (const cat of EXPENSE_BUDGET_CATEGORIES) {
      categoryNames[cat] = t(`categories.${cat}`);
    }
    const voucherTypeNames: Partial<Record<RecurringExpenseVoucherType, string>> = {};
    for (const vt of RECURRING_EXPENSE_VOUCHER_TYPES) {
      voucherTypeNames[vt] = t(`recurring.voucherTypes.${vt}`);
    }
    const generationStatusNames: Partial<Record<RecurringExpenseGenerationStatus, string>> = {};
    for (const gs of RECURRING_EXPENSE_GENERATION_STATUSES) {
      generationStatusNames[gs] = t(`recurring.genStatus.${gs}`);
    }
    try {
      const csv = buildRecurringScheduleCsv({
        period: exportMonth,
        currency: bookCurrency,
        templates: scopedTemplates,
        headers: {
          period: t('recurringCsv.headers.period'),
          label: t('recurringCsv.headers.label'),
          categoryCode: t('recurringCsv.headers.categoryCode'),
          categoryName: t('recurringCsv.headers.categoryName'),
          voucherType: t('recurringCsv.headers.voucherType'),
          partyName: t('recurringCsv.headers.partyName'),
          expenseAccount: t('recurringCsv.headers.expenseAccount'),
          cashAccount: t('recurringCsv.headers.cashAccount'),
          dayOfMonth: t('recurringCsv.headers.dayOfMonth'),
          currency: t('recurringCsv.headers.currency'),
          monthlyAmount: t('recurringCsv.headers.monthlyAmount'),
          annualizedAmount: t('recurringCsv.headers.annualizedAmount'),
          activeStatus: t('recurringCsv.headers.activeStatus'),
          generationStatus: t('recurringCsv.headers.generationStatus'),
          voucherDate: t('recurringCsv.headers.voucherDate'),
        },
        categoryNames,
        voucherTypeNames,
        generationStatusNames,
        activeStatusLabel: t('recurringCsv.statusActive'),
        pausedStatusLabel: t('recurringCsv.statusPaused'),
      });
      if (downloadBudgetVsActualCsv(recurringScheduleCsvFilename(exportMonth, slug), csv)) {
        toast(t('recurringCsv.exportDone', { count: String(scopedTemplates.length), month: exportMonth }), 'success');
      }
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const filterChips = useMemo(() => {
    if (statusFilter === 'all') return [];
    return [
      {
        id: 'status',
        label: t('filters.statusLabel'),
        value: statusFilter === 'over' ? t('filters.over') : t('filters.flagged'),
        onRemove: () => setStatusFilter('all'),
        removeLabel: t('filters.removeStatus'),
      },
    ];
  }, [statusFilter, t]);

  const activeLegalEntityId = data?.legalEntityId ?? rollupData?.legalEntityId ?? entity.legalEntityId ?? '';
  const activeRegime = data?.regime ?? rollupData?.regime ?? 'tt133';
  const budgetExportLabel = t('actions.exportCsv');
  // WCAG 2.5.3: aria-label begins verbatim with visible button text in both EN and VI.
  const budgetExportAriaLabel = `${budgetExportLabel} (${bookCurrency}, ${activePeriod})`;
  const canExportCurrent = granularity === 'month'
    ? Boolean(orgMatchesSlug && data && !budgetsQuery.isError && filteredCategories.length > 0)
    : Boolean(orgMatchesSlug && rollupData && !rollupQuery.isError);

  return (
    <PageCanvas variant="wide">
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={<p>{t('headerInfo')}</p>}
        infoLabel={t('headerInfoLabel')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 md:min-h-9"
              disabled={!orgMatchesSlug}
              onClick={handleAnalyzeWithVy}
              data-testid="budgets-ask-vy"
            >
              {t('rollup.analyzeWithVy')}
            </Button>
            {granularity !== 'month' || tab === 'budgets' ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 md:min-h-9"
                  disabled={!canExportCurrent}
                  aria-label={budgetExportAriaLabel}
                  onClick={handleExportCsv}
                  data-testid="budgets-export-csv"
                >
                  {budgetExportLabel}
                </Button>
                {granularity === 'month' && canManage && (data?.kpis.manualCount ?? 0) > 0 ? (
                  <ConfirmDialog
                    title={t('actions.resetConfirmTitle')}
                    description={t('actions.resetConfirmDesc', { month })}
                    confirm={t('actions.resetConfirmButton')}
                    onConfirm={() => resetAllMutation.mutate()}
                    render={
                      <Button
                        type="button"
                        variant="outline"
                        className="max-md:min-h-11"
                        disabled={!orgMatchesSlug || resetAllMutation.isPending}
                        data-testid="budgets-reset-all"
                      />
                    }
                  >
                    {t('actions.resetDefaults')}
                  </ConfirmDialog>
                ) : null}
              </>
            ) : tab === 'recurring' && canManage ? (
              <Button
                type="button"
                className="max-md:min-h-11"
                onClick={() => {
                  setEditingTemplate(null);
                  setTemplateSheetOpen(true);
                }}
                data-testid="budgets-header-add-template"
              >
                {t('actions.addTemplate')}
              </Button>
            ) : null}
          </div>
        }
      />

      <FilterBar
        className="mb-6"
        filters={
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex flex-wrap items-center gap-1" role="group" aria-label={t('rollup.granularityLabel')}>
              {BUDGET_ROLLUP_GRANULARITIES.map((mode) => {
                const active = granularity === mode;
                return (
                  <Button
                    key={mode}
                    type="button"
                    size="sm"
                    variant={active ? 'default' : 'outline'}
                    aria-pressed={active}
                    className="max-md:min-h-11"
                    onClick={() => setGranularity(mode)}
                    data-testid={`budgets-granularity-${mode}`}
                  >
                    {t(`rollup.granularity.${mode}`)}
                  </Button>
                );
              })}
            </div>

            <label htmlFor="budgets-month-select" className="text-xs font-medium text-muted-foreground">
              {granularity === 'month' ? t('monthLabel') : t('rollup.periodLabel')}
            </label>
            <NativeSelect
              id="budgets-month-select"
              value={activePeriod}
              onChange={(e) => {
                const next = e.target.value;
                if (granularity === 'quarter') setUserSelectedQuarter(next);
                else if (granularity === 'year') setUserSelectedYear(next);
                else setUserSelectedMonth(next);
                setLastGenerateResult(null);
              }}
              className="w-36 font-mono tabular-nums [&_select]:max-md:min-h-11"
              data-testid="budgets-month-select"
            >
              {periodChoices.map((choice) => (
                <NativeSelectOption key={choice} value={choice}>
                  {choice}
                </NativeSelectOption>
              ))}
            </NativeSelect>

            {granularity === 'month' && tab === 'budgets' ? (
              <BudgetVarianceFilterPills
                value={statusFilter}
                counts={filterCounts}
                onChange={setStatusFilter}
              />
            ) : null}
          </div>
        }
        activeChips={
          granularity === 'month' && tab === 'budgets' && filterChips.length > 0 ? (
            <ActiveFilterChips
              chips={filterChips}
              onClearAll={() => setStatusFilter('all')}
              clearAllLabel={t('filters.clearAll')}
            />
          ) : undefined
        }
      />

      {granularity !== 'month' ? (
        orgMatchesSlug && rollupQuery.isError ? (
          <LoadError
            error={rollupQuery.error}
            refetch={() => void rollupQuery.refetch()}
            isFetching={rollupQuery.isFetching}
          />
        ) : !orgMatchesSlug || rollupQuery.isPending || !rollupData ? (
          <div className="space-y-6">
            <TableSkeleton columns={7} rows={5} rowClassName="min-h-11 py-2" />
            <TableSkeleton columns={7} rows={7} rowClassName="min-h-11 py-2" />
          </div>
        ) : (
          <>
            <BudgetRollupSummaryPanel
              rollup={rollupData}
              canEditTargets={false}
              onEditLine={() => undefined}
            />
            <BudgetRollupOpexTable rows={rollupData.opexCategories} currency={bookCurrency} />
          </>
        )
      ) : orgMatchesSlug && budgetsQuery.isError ? (
        <LoadError
          error={budgetsQuery.error}
          refetch={() => void budgetsQuery.refetch()}
          isFetching={budgetsQuery.isFetching}
        />
      ) : !orgMatchesSlug || budgetsQuery.isPending || !data ? (
        <div className="space-y-6">
          <StatStrip columns={4}>
            {[0, 1, 2, 3].map((i) => (
              <CardSkeleton key={i} className="min-h-[112px]" />
            ))}
          </StatStrip>
          <TableSkeleton columns={canManage ? 7 : 6} rows={7} rowClassName="min-h-11 py-2" />
        </div>
      ) : (
        <>
          <p className="sr-only" role="status" aria-live="polite" data-testid="budgets-live-status">
            {`${month} · ${t(`filters.${statusFilter}`)}: ${String(filteredCategories.length)}`}
          </p>
          <BudgetKpiStrip kpis={data.kpis} currency={bookCurrency} />

          {rollupQuery.isError ? (
            <div className="mb-6">
              <LoadError
                error={rollupQuery.error}
                refetch={() => void rollupQuery.refetch()}
                isFetching={rollupQuery.isFetching}
              />
            </div>
          ) : rollupData ? (
            <BudgetRollupSummaryPanel
              rollup={rollupData}
              canEditTargets={canManage}
              onEditLine={(line) => {
                const matchedOpex = data.categories.find((c) => c.category === line.category);
                setEditingRow({
                  category: line.category,
                  budget: line.budget,
                  defaultBudget: matchedOpex?.defaultBudget ?? '0',
                  source: line.source,
                  warningPct: line.warningPct,
                });
              }}
            />
          ) : null}

          {data.categories.some((row) => row.status === 'warning' || row.status === 'over') ? (
            <div className="accounting-panel-reveal">
              <LyBudgetAlertCard
                legalEntityId={data.legalEntityId}
                month={data.month}
                categories={data.categories}
                version={budgetsQuery.dataUpdatedAt}
              />
            </div>
          ) : null}

          <Tabs value={tab} onValueChange={handleTabChange}>
            <TabsList className="mb-4">
              <TabsTrigger value="budgets" className="max-md:min-h-11" data-testid="budgets-tab-budgets">
                {t('tabs.budgets')}
              </TabsTrigger>
              <TabsTrigger value="recurring" className="max-md:min-h-11" data-testid="budgets-tab-recurring">
                {t('tabs.recurring')}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="budgets" className="accounting-entry-reveal">
              <BudgetPacingBanner pacing={pacingSummary} />
              <BudgetVsActualTable
                rows={filteredCategories}
                canManage={canManage}
                currency={bookCurrency}
                pacing={pacingSummary}
                onEdit={(row) => setEditingRow(row)}
                onResetFilter={statusFilter !== 'all' ? () => setStatusFilter('all') : undefined}
              />
            </TabsContent>

            <TabsContent value="recurring" className="accounting-entry-reveal">
              {templatesQuery.isError ? (
                <LoadError
                  error={templatesQuery.error}
                  refetch={() => void templatesQuery.refetch()}
                  isFetching={templatesQuery.isFetching}
                />
              ) : templatesQuery.isPending ? (
                <TableSkeleton columns={7 + (canGenerate ? 1 : 0) + (canManage ? 1 : 0)} rows={4} rowClassName="min-h-11 py-2" />
              ) : (
                <>
                  <RecurringCommitmentStrip
                    summary={recurringSummary}
                    month={month}
                    canExport={orgMatchesSlug}
                    onExportCsv={handleExportRecurringCsv}
                  />
                  <RecurringExpensesPanel
                    slug={slug}
                    month={month}
                    templates={scopedTemplates}
                    categories={data.categories}
                    bookCurrency={bookCurrency}
                    canManage={canManage}
                    canGenerate={canGenerate}
                    isGenerating={generateDraftsMutation.isPending}
                    lastResult={
                      lastGenerateResult && lastGenerateResult.legalEntityId === activeLegalEntityId
                        ? lastGenerateResult
                        : null
                    }
                    generateError={orgMatchesSlug ? generateDraftsMutation.error : null}
                    onAddTemplate={() => {
                      setEditingTemplate(null);
                      setTemplateSheetOpen(true);
                    }}
                    onEditTemplate={(template) => {
                      setEditingTemplate(template);
                      setTemplateSheetOpen(true);
                    }}
                    onToggleActive={(template) => toggleActiveMutation.mutate(template)}
                    onRemoveTemplate={(template) => removeTemplateMutation.mutate(template)}
                    onGenerateDrafts={(ids) => generateDraftsMutation.mutate(ids)}
                  />
                </>
              )}
            </TabsContent>
          </Tabs>

          <BudgetEditDialog
            open={orgMatchesSlug && canManage && editingRow !== null}
            onOpenChange={(next) => {
              if (!next) setEditingRow(null);
            }}
            legalEntityId={activeLegalEntityId}
            month={month}
            row={orgMatchesSlug && canManage ? editingRow : null}
            currency={bookCurrency}
          />

          <RecurringTemplateSheet
            open={orgMatchesSlug && canManage && templateSheetOpen}
            onOpenChange={(next) => {
              setTemplateSheetOpen(next);
              if (!next) setEditingTemplate(null);
            }}
            legalEntityId={activeLegalEntityId}
            regime={activeRegime}
            template={orgMatchesSlug && canManage ? editingTemplate : null}
          />
        </>
      )}
    </PageCanvas>
  );
}
