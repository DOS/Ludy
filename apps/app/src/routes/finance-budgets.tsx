// SPDX-License-Identifier: AGPL-3.0-only
// Monthly Expense Budgets (Budget vs Actual) & Recurring Fixed-Expense Drafts workbench (/$slug/budgets, Wave 65c).
// All amounts come from posted ledger lines and saved caps as canonical decimal strings. Ly (coworker="finance")
// provides read-only commentary gated by useAiAvailability('finance') with full deterministic fallback when AI is off.
// Recurring draft generation creates unposted voucher proposals requiring human approval in Pending approval.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  EXPENSE_BUDGET_CATEGORIES,
  vietnamToday,
  type ExpenseBudgetCategory,
  type ExpenseBudgetCategoryRow,
  type ExpenseBudgetKpis,
  type ExpenseBudgetStatus,
  type FinanceRecurringExpenseGenerateDraftsResult,
  type RecurringExpenseTemplateView,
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
  LyBudgetAlertCard,
  RecurringExpensesPanel,
  RecurringTemplateSheet,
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
  BUDGETS_WORKBENCH_TABS,
  budgetVsActualCsvFilename,
  buildBudgetVsActualCsv,
  canGenerateRecurringDrafts,
  clampProgressPercent,
  countBudgetRowsByFilter,
  downloadBudgetVsActualCsv,
  filterBudgetRows,
  isBudgetManagerRole,
  isNegativeDecimal,
  recentBudgetMonths,
  type BudgetStatusFilter,
  type BudgetsWorkbenchTab,
} from '../lib/finance-budgets.ts';
import { resolveTabFromUrl, syncTabToUrl } from '../lib/finance-nav-prefs.ts';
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

export function BudgetKpiStrip({ kpis }: { kpis: ExpenseBudgetKpis }) {
  const t = useTranslations('financeBudgets');
  const f = useFormat();
  const varianceNegative = isNegativeDecimal(kpis.totalRemaining);
  return (
    <StatStrip columns={4} className="mb-6" data-testid="budgets-kpi-strip">
      <StatCard
        className="accounting-card-hover"
        label={t('kpi.totalBudget')}
        value={<MoneyText>{f.money(kpis.totalBudget)}</MoneyText>}
        hint={t('kpi.totalBudgetHint', {
          manual: String(kpis.manualCount),
          defaults: String(kpis.defaultCount),
        })}
        data-testid="budgets-kpi-total"
      />
      <StatCard
        className="accounting-card-hover"
        label={t('kpi.actualSpend')}
        value={<MoneyText>{f.money(kpis.totalActual)}</MoneyText>}
        delta={kpis.percentUsed === null ? undefined : t('kpi.percentUsed', { percent: kpis.percentUsed })}
        deltaTone={kpis.overCount > 0 ? 'negative' : 'neutral'}
        data-testid="budgets-kpi-actual"
      />
      <StatCard
        className="accounting-card-hover"
        label={t('kpi.variance')}
        value={
          <MoneyText className={varianceNegative ? 'text-destructive' : undefined}>
            {f.money(kpis.totalRemaining)}
          </MoneyText>
        }
        hint={varianceNegative ? t('kpi.varianceOver') : undefined}
        data-testid="budgets-kpi-variance"
      />
      <StatCard
        className="accounting-card-hover"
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
}: {
  rows: readonly ExpenseBudgetCategoryRow[];
  canManage: boolean;
  onEdit: (row: ExpenseBudgetCategoryRow) => void;
  onResetFilter?: (() => void) | undefined;
}) {
  const t = useTranslations('financeBudgets');
  const f = useFormat();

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
    t('table.utilization'),
    t('table.status'),
    ...(canManage ? [t('table.actions')] : []),
  ];

  return (
    <div className="accounting-table-region">
    <DataTable head={head} numeric={[1, 2, 3]} stickyFirstCol>
      {rows.map((row) => {
        const categoryName = t(`categories.${row.category}`);
        const pctWidth = clampProgressPercent(row.percentUsed);
        const remainingNegative = isNegativeDecimal(row.remaining);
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
                <MoneyText>{f.money(row.budget)}</MoneyText>
                <span className="text-xs text-muted-foreground">{t(`source.${row.source}`)}</span>
              </div>
            </TableCell>
            <TableCell className="text-right">
              <MoneyText>{f.money(row.actual)}</MoneyText>
            </TableCell>
            <TableCell className="text-right">
              <MoneyText className={remainingNegative ? 'text-destructive' : undefined}>
                {f.money(row.remaining)}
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
            <TableCell>
              <Badge variant={statusBadgeVariant(row.status)} className="accounting-status-badge" data-testid={`budget-status-${row.category}`}>
                {t(`status.${row.status}`)}
              </Badge>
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

export function FinanceBudgetsPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('financeBudgets');
  const bookCurrency = useOrgCurrency();
  const entity = useChosenEntity();
  const org = useQuery(orpc.org.get.queryOptions());
  const canManage = isBudgetManagerRole(org.data?.role);
  const canGenerate = canGenerateRecurringDrafts(org.data?.role);

  const monthChoices = useMemo(() => recentBudgetMonths(vietnamToday(), 12), []);
  const [month, setMonth] = useState<string>(() => monthChoices[0] ?? vietnamToday().slice(0, 7));
  const [statusFilter, setStatusFilter] = useState<BudgetStatusFilter>('all');
  const [tab, setTab] = useState<BudgetsWorkbenchTab>(() =>
    resolveTabFromUrl(BUDGETS_WORKBENCH_TABS, 'budgets'),
  );
  const [editingRow, setEditingRow] = useState<ExpenseBudgetCategoryRow | null>(null);
  const [templateSheetOpen, setTemplateSheetOpen] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<RecurringExpenseTemplateView | null>(null);
  const [lastGenerateResult, setLastGenerateResult] = useState<FinanceRecurringExpenseGenerateDraftsResult | null>(null);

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
    enabled: entity.ready,
  });

  const templatesQuery = useQuery({
    ...orpc.financeExpenseBudgets.templatesList.queryOptions({
      input: {
        month,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      },
    }),
    enabled: entity.ready && tab === 'recurring',
  });

  const resetAllMutation = useMutation({
    mutationFn: () =>
      orpc.financeExpenseBudgets.resetDefaults.call({
        month,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.financeExpenseBudgets.key() });
      toast(t('actions.resetDone', { month }), 'success');
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const toggleActiveMutation = useMutation({
    mutationFn: (template: RecurringExpenseTemplateView) =>
      orpc.financeExpenseBudgets.templateSet.call({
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
      }),
    onSuccess: async (_data, template) => {
      await queryClient.invalidateQueries({ queryKey: orpc.financeExpenseBudgets.key() });
      toast(template.active ? t('recurring.paused') : t('recurring.resumed'), 'success');
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const removeTemplateMutation = useMutation({
    mutationFn: (template: RecurringExpenseTemplateView) =>
      orpc.financeExpenseBudgets.templateRemove.call({
        id: template.id,
        legalEntityId: template.legalEntityId,
      }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.financeExpenseBudgets.key() });
      toast(t('recurring.removed'), 'success');
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const generateDraftsMutation = useMutation({
    mutationFn: (templateIds?: readonly string[]) =>
      orpc.financeExpenseBudgets.generateDrafts.call({
        month,
        ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
        ...(templateIds && templateIds.length > 0 ? { templateIds: [...templateIds] } : {}),
      }),
    onSuccess: async (result) => {
      setLastGenerateResult(result);
      await queryClient.invalidateQueries({ queryKey: orpc.financeExpenseBudgets.key() });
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

  const data = budgetsQuery.data;
  const filterCounts = useMemo(
    () => (data ? countBudgetRowsByFilter(data.categories) : undefined),
    [data],
  );
  const filteredCategories = useMemo(
    () => (data ? filterBudgetRows(data.categories, statusFilter) : []),
    [data, statusFilter],
  );

  const handleExportCsv = () => {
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
      });
      if (downloadBudgetVsActualCsv(budgetVsActualCsvFilename(data.month, statusFilter, slug), csv)) {
        toast(t('actions.exportCsvDone', { count: String(filteredCategories.length), month: data.month }), 'success');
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

  const activeLegalEntityId = data?.legalEntityId ?? entity.legalEntityId ?? '';
  const activeRegime = data?.regime ?? 'tt133';

  return (
    <PageCanvas variant="wide">
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        info={<p>{t('headerInfo')}</p>}
        infoLabel={t('headerInfoLabel')}
        actions={
          tab === 'budgets' ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                className="max-md:min-h-11"
                disabled={!data || budgetsQuery.isError || filteredCategories.length === 0}
                onClick={handleExportCsv}
                data-testid="budgets-export-csv"
              >
                {t('actions.exportCsv')}
              </Button>
              {canManage && (data?.kpis.manualCount ?? 0) > 0 ? (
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
                      disabled={resetAllMutation.isPending}
                      data-testid="budgets-reset-all"
                    />
                  }
                >
                  {t('actions.resetDefaults')}
                </ConfirmDialog>
              ) : null}
            </div>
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
          ) : undefined
        }
      />

      <FilterBar
        className="mb-6"
        filters={
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor="budgets-month-select" className="text-xs font-medium text-muted-foreground">
              {t('monthLabel')}
            </label>
            <NativeSelect
              id="budgets-month-select"
              value={month}
              onChange={(e) => {
                setMonth(e.target.value);
                setLastGenerateResult(null);
              }}
              className="w-36 font-mono tabular-nums [&_select]:max-md:min-h-11"
              data-testid="budgets-month-select"
            >
              {monthChoices.map((ym) => (
                <NativeSelectOption key={ym} value={ym}>
                  {ym}
                </NativeSelectOption>
              ))}
            </NativeSelect>

            {tab === 'budgets' ? (
              <BudgetVarianceFilterPills
                value={statusFilter}
                counts={filterCounts}
                onChange={setStatusFilter}
              />
            ) : null}
          </div>
        }
        activeChips={
          tab === 'budgets' && filterChips.length > 0 ? (
            <ActiveFilterChips
              chips={filterChips}
              onClearAll={() => setStatusFilter('all')}
              clearAllLabel={t('filters.clearAll')}
            />
          ) : undefined
        }
      />

      {budgetsQuery.isError ? (
        <LoadError
          error={budgetsQuery.error}
          refetch={() => void budgetsQuery.refetch()}
          isFetching={budgetsQuery.isFetching}
        />
      ) : budgetsQuery.isPending || !data ? (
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
          <BudgetKpiStrip kpis={data.kpis} />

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
              <BudgetVsActualTable
                rows={filteredCategories}
                canManage={canManage}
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
                <RecurringExpensesPanel
                  slug={slug}
                  month={month}
                  templates={templatesQuery.data?.templates ?? []}
                  canManage={canManage}
                  canGenerate={canGenerate}
                  isGenerating={generateDraftsMutation.isPending}
                  lastResult={lastGenerateResult}
                  generateError={generateDraftsMutation.error}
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
              )}
            </TabsContent>
          </Tabs>

          <BudgetEditDialog
            open={editingRow !== null}
            onOpenChange={(next) => {
              if (!next) setEditingRow(null);
            }}
            legalEntityId={activeLegalEntityId}
            month={month}
            row={editingRow}
          />

          <RecurringTemplateSheet
            open={templateSheetOpen}
            onOpenChange={(next) => {
              setTemplateSheetOpen(next);
              if (!next) setEditingTemplate(null);
            }}
            legalEntityId={activeLegalEntityId}
            regime={activeRegime}
            template={editingTemplate}
          />
        </>
      )}
    </PageCanvas>
  );
}
