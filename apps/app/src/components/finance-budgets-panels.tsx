// SPDX-License-Identifier: AGPL-3.0-only
// Sub-panels for the Monthly Expense Budgets & Recurring Fixed-Expense Drafts workbench (Wave 65c):
// - LyBudgetAlertCard (gated by useAiAvailability('finance'), coworker="finance", deterministic fallback when AI is off)
// - BudgetEditDialog (MANAGERS edit monthly category cap with Decimal string input)
// - RecurringTemplateSheet (PeekSheet for create/edit recurring fixed-expense template)
// - RecurringExpensesPanel (DataTable + 1-click generate drafts + StickyActionBar + human-approval link to Inbox)
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  EXPENSE_BUDGET_CATEGORIES,
  EXPENSE_BUDGET_WARNING_PCT_DEFAULT,
  EXPENSE_BUDGET_WARNING_PCT_MAX,
  EXPENSE_BUDGET_WARNING_PCT_MIN,
  RECURRING_EXPENSE_VOUCHER_TYPES,
  type BudgetAlertExplanation,
  type BudgetLineCategory,
  type BudgetRollupLine,
  type ExpenseBudgetCategory,
  type ExpenseBudgetCategoryRow,
  type ExpenseBudgetRegime,
  type ExpenseBudgetSource,
  type ExpenseBudgetStatus,
  type FinanceExpenseBudgetsRollup,
  type FinanceRecurringExpenseGenerateDraftsResult,
  type RecurringExpenseTemplateView,
  type RecurringExpenseVoucherType,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StickyActionBar } from '@ludy/ui/components/sticky-action-bar';
import { Switch } from '@ludy/ui/components/switch';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { CostObjectTagBadge, CostObjectTagInput, useOptionalActiveProjects } from './finance/cost-object-tag-input.tsx';
import { PartyCombobox } from './party-combobox.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { CodeText, DataTable, Empty, ErrorText, Field, MoneyText, PeekSheet, focusFirstInvalid } from './ui.tsx';
import { normalizeOrgCurrency, useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { useAiAvailability, type AiAvailabilityStatus } from '../lib/ai-availability.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { validateCostObjectDraft } from '../lib/costing-project-pnl.ts';
import {
  DEFAULT_EXPENSE_ACCOUNT_BY_CATEGORY,
  blankRecurringTemplateDraft,
  defaultCashAccountForVoucherType,
  draftFromRecurringTemplate,
  eligibleTemplatesForDraftGeneration,
  isNegativeDecimal,
  isValidBudgetAmount,
  isValidWarningPct,
  normalizeBudgetAmount,
  parseWarningPctOrDefault,
  sumDecimalStrings,
  validateRecurringTemplateDraft,
  type RecurringTemplateDraft,
} from '../lib/finance-budgets.ts';
import {
  classifyRecurringCostDrift,
  summarizeRecurringCategoryDrifts,
  summarizeRecurringDriftPortfolio,
  type RecurringCostDriftResult,
} from '../lib/spend-anomaly-intelligence.ts';
import { toast } from '../lib/toast.ts';

// ---------------------------------------------------------------------------
// 1. Ly Budget Alert Card (DESIGN.md 1.1, 5.6, 6.2)
// ---------------------------------------------------------------------------

export function LyBudgetAlertView({
  month,
  flagged,
  aiStatus,
  explanation,
}: {
  month: string;
  flagged: readonly ExpenseBudgetCategoryRow[];
  aiStatus: AiAvailabilityStatus;
  explanation: BudgetAlertExplanation | undefined;
}) {
  const t = useTranslations('financeBudgets');
  if (flagged.length === 0) return null;

  const aiText =
    aiStatus !== 'off' && aiStatus !== 'budgetStop' && explanation?.ai === 'used' && explanation.text
      ? explanation.text
      : null;
  const usingAi = aiText !== null;
  const itemsText = flagged
    .map((row) => {
      const category = t(`categories.${row.category}`);
      if (row.percentUsed === null) return t('lyAlert.fallbackItemNoCap', { category });
      return t('lyAlert.fallbackItem', { category, percent: row.percentUsed });
    })
    .join(', ');
  const clientFallback = t('lyAlert.fallbackPrefix', {
    count: String(flagged.length),
    month,
    items: itemsText,
  });
  const bodyText = aiText ?? explanation?.fallbackText ?? clientFallback;

  return (
    <ProposalSurface as="section" proposed={false} className="mb-6" data-testid="budget-ly-alert">
      <CoworkerAttribution
        coworker="finance"
        badgeLabel={usingAi ? t('lyAlert.badgeAi') : t('lyAlert.badgeFallback')}
        badgeVariant={usingAi ? 'proposal' : 'secondary'}
        badgeTestId="budget-ly-alert-badge"
      />
      <p className="mt-2 text-sm text-foreground" data-testid="budget-ly-alert-text">
        {bodyText}
      </p>
      <p className="mt-1.5 text-xs text-muted-foreground" data-testid="budget-ly-alert-note">
        {usingAi ? t('lyAlert.aiNote') : t('lyAlert.aiOffNote')}
      </p>
    </ProposalSurface>
  );
}

export function LyBudgetAlertCard({
  legalEntityId,
  month,
  categories,
  version,
}: {
  legalEntityId: string;
  month: string;
  categories: readonly ExpenseBudgetCategoryRow[];
  version: number;
}) {
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const flagged = useMemo(
    () => categories.filter((row) => row.status === 'warning' || row.status === 'over'),
    [categories],
  );
  const hasFlagged = flagged.length > 0;
  const aiAvailability = useAiAvailability('finance', { enabled: hasFlagged });
  const shouldFetchAi = hasFlagged && (aiAvailability.status === 'ready' || aiAvailability.status === 'unknown');
  const base = orpc.financeExpenseBudgets.explain.queryOptions({
    input: { legalEntityId, month, lang },
  });
  const explain = useQuery({
    ...base,
    queryKey: [...base.queryKey, version],
    enabled: shouldFetchAi,
    staleTime: Infinity,
    retry: false,
  });

  return (
    <LyBudgetAlertView
      month={month}
      flagged={flagged}
      aiStatus={aiAvailability.status}
      explanation={explain.data}
    />
  );
}

// ---------------------------------------------------------------------------
// 2. Category Budget Cap Edit Dialog (MANAGERS only)
// ---------------------------------------------------------------------------

export interface BudgetEditTarget {
  category: BudgetLineCategory;
  budget: string;
  defaultBudget: string;
  source: ExpenseBudgetSource;
  warningPct?: number | undefined;
}

export function BudgetEditDialog({
  open,
  onOpenChange,
  legalEntityId,
  month,
  row,
  currency,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  legalEntityId: string;
  month: string;
  row: BudgetEditTarget | null;
  currency?: string | undefined;
}) {
  const t = useTranslations('financeBudgets');
  const common = useTranslations('common');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const resolvedCurrency = normalizeOrgCurrency(currency ?? orgCurrency);
  const fieldId = useId();
  const thresholdId = useId();
  const [amount, setAmount] = useState('');
  const [warningPctText, setWarningPctText] = useState(String(EXPENSE_BUDGET_WARNING_PCT_DEFAULT));
  const [tried, setTried] = useState(false);

  useEffect(() => {
    if (open && row) {
      setAmount(row.budget);
      setWarningPctText(String(row.warningPct ?? EXPENSE_BUDGET_WARNING_PCT_DEFAULT));
      setTried(false);
    }
  }, [open, row]);

  const save = useMutation({
    mutationFn: async (payload: { budgetAmount: string; warningPct: number }) => {
      if (!row) return;
      await orpc.financeExpenseBudgets.set.call({
        legalEntityId,
        month,
        category: row.category,
        budgetAmount: payload.budgetAmount,
        warningPct: payload.warningPct,
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.financeExpenseBudgets.key() });
      if (row) toast(t('editDialog.saved', { category: t(`categories.${row.category}`) }), 'success');
      onOpenChange(false);
    },
  });

  const resetOne = useMutation({
    mutationFn: async () => {
      if (!row) return;
      await orpc.financeExpenseBudgets.resetDefaults.call({
        legalEntityId,
        month,
        category: row.category,
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.financeExpenseBudgets.key() });
      toast(t('actions.resetDone', { month }), 'success');
      onOpenChange(false);
    },
  });

  if (!row) return null;
  const categoryName = t(`categories.${row.category}`);
  const isTargetLine = row.category === 'revenue_target' || row.category === 'cogs_target';
  const invalid = tried && !isValidBudgetAmount(amount);
  const invalidThreshold = tried && !isValidWarningPct(warningPctText);

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setTried(true);
    if (!isValidBudgetAmount(amount) || !isValidWarningPct(warningPctText)) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    save.mutate({
      budgetAmount: normalizeBudgetAmount(amount),
      warningPct: parseWarningPctOrDefault(warningPctText),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={common('close')} data-testid="budget-edit-dialog">
        <DialogHeader>
          <DialogTitle>{t('editDialog.title', { month })}</DialogTitle>
          <DialogDescription>{t('editDialog.description', { category: categoryName })}</DialogDescription>
        </DialogHeader>
        <form onSubmit={onSubmit} noValidate className="space-y-4">
          <Field
            id={fieldId}
            label={t('editDialog.amountLabel', { currency: resolvedCurrency })}
            hint={!isTargetLine ? t('editDialog.defaultHint', { amount: f.money(row.defaultBudget, resolvedCurrency) }) : undefined}
            error={invalid ? t('editDialog.amountInvalid') : null}
          >
            {(control) => (
              <Input
                {...control}
                inputMode="decimal"
                className="font-mono tabular-nums max-md:min-h-11"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                data-testid="budget-edit-amount"
              />
            )}
          </Field>
          <Field
            id={thresholdId}
            label={t('editDialog.warningPctLabel')}
            hint={t('editDialog.warningPctHint')}
            error={invalidThreshold ? t('editDialog.warningPctInvalid') : null}
          >
            {(control) => (
              <Input
                {...control}
                type="number"
                min={EXPENSE_BUDGET_WARNING_PCT_MIN}
                max={EXPENSE_BUDGET_WARNING_PCT_MAX}
                step={1}
                inputMode="numeric"
                className="font-mono tabular-nums max-md:min-h-11"
                value={warningPctText}
                onChange={(e) => setWarningPctText(e.target.value)}
                data-testid="budget-edit-warning-pct"
              />
            )}
          </Field>
          {save.error ? <ErrorText>{errorMessage(save.error)}</ErrorText> : null}
          {resetOne.error ? <ErrorText>{errorMessage(resetOne.error)}</ErrorText> : null}
          <DialogFooter className="flex flex-wrap items-center justify-between gap-2">
            {row.source === 'manual' ? (
              isTargetLine ? (
                <ConfirmDialog
                  destructive
                  title={t('editDialog.removeTargetTitle')}
                  description={t('editDialog.removeTargetDesc', { category: categoryName, month })}
                  confirm={t('editDialog.removeTarget')}
                  onConfirm={() => resetOne.mutate()}
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      className="text-destructive hover:text-destructive max-md:min-h-11"
                      disabled={resetOne.isPending || save.isPending}
                      data-testid="budget-edit-remove-target"
                    />
                  }
                >
                  {t('editDialog.removeTarget')}
                </ConfirmDialog>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  className="max-md:min-h-11"
                  disabled={resetOne.isPending || save.isPending}
                  onClick={() => resetOne.mutate()}
                  data-testid="budget-edit-reset-one"
                >
                  {t('editDialog.resetCategory')}
                </Button>
              )
            ) : <span />}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                className="max-md:min-h-11"
                onClick={() => onOpenChange(false)}
              >
                {common('cancel')}
              </Button>
              <Button
                type="submit"
                className="max-md:min-h-11"
                disabled={save.isPending || resetOne.isPending}
                data-testid="budget-edit-save"
              >
                {t('editDialog.save')}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 2b. Monthly / Quarterly / YTD Budget vs Actual Summary Panel (Wave 29-4)
// ---------------------------------------------------------------------------

function rollupStatusVariant(status: ExpenseBudgetStatus): 'success' | 'warning' | 'destructive' {
  if (status === 'over') return 'destructive';
  if (status === 'warning') return 'warning';
  return 'success';
}

export function BudgetRollupSummaryPanel({
  rollup,
  canEditTargets,
  onEditLine,
}: {
  rollup: FinanceExpenseBudgetsRollup;
  canEditTargets: boolean;
  onEditLine: (line: BudgetRollupLine) => void;
}) {
  const t = useTranslations('financeBudgets');
  const f = useFormat();
  const currency = normalizeOrgCurrency(rollup.currency);

  const head = [
    t('rollup.line'),
    t('rollup.budget'),
    t('rollup.actual'),
    t('rollup.variance'),
    t('rollup.marginOrPct'),
    t('rollup.warningPctCol'),
    t('rollup.statusCol'),
    ...(canEditTargets ? [t('table.actions')] : []),
  ];

  const renderTargetRow = (line: BudgetRollupLine) => {
    const isRev = line.kind === 'revenue';
    const varianceNeg = isNegativeDecimal(line.variance);
    return (
      <TableRow key={line.category} data-testid={`rollup-row-${line.category}`}>
        <TableCell className="min-w-0 [overflow-wrap:anywhere]">
          <span className="font-medium text-foreground">{t(`categories.${line.category}`)}</span>
          {line.accountPrefixes.length > 0 ? (
            <span className="block font-mono text-xs text-muted-foreground">
              {line.accountPrefixes.join(', ')}
            </span>
          ) : null}
        </TableCell>
        <TableCell className="text-right">
          <div className="flex flex-col items-end gap-0.5">
            <MoneyText>{f.money(line.budget, currency)}</MoneyText>
            {rollup.granularity !== 'month' && line.monthsInPeriod > 1 ? (
              <span className="text-xs text-muted-foreground">
                {t('rollup.manualMonthsHint', {
                  manual: String(line.monthsWithManual),
                  total: String(line.monthsInPeriod),
                })}
              </span>
            ) : null}
          </div>
        </TableCell>
        <TableCell className="text-right">
          <MoneyText>{f.money(line.actual, currency)}</MoneyText>
        </TableCell>
        <TableCell className="text-right">
          <MoneyText className={varianceNeg ? 'text-destructive' : undefined}>
            {f.money(line.variance, currency)}
          </MoneyText>
        </TableCell>
        <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
          {line.percentUsed === null ? '-' : `${line.percentUsed}%`}
        </TableCell>
        <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
          {isRev ? `< ${String(line.warningPct)}%` : `>= ${String(line.warningPct)}%`}
        </TableCell>
        <TableCell>
          {(line.kind === 'revenue' || line.kind === 'cogs') && line.monthsWithManual < line.monthsInPeriod ? (
            <Badge variant="outline" data-testid={`rollup-status-${line.category}`}>
              {line.monthsWithManual === 0 ? t('source.none') : t('rollup.partialTarget')}
            </Badge>
          ) : (
            <Badge variant={rollupStatusVariant(line.status)} data-testid={`rollup-status-${line.category}`}>
              {isRev ? t(`rollup.statusRevenue.${line.status}`) : t(`status.${line.status}`)}
            </Badge>
          )}
        </TableCell>
        {canEditTargets ? (
          <TableCell>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="max-md:min-h-11"
              onClick={() => onEditLine(line)}
              data-testid={`rollup-edit-${line.category}`}
            >
              {t('rollup.editTarget')}
            </Button>
          </TableCell>
        ) : null}
      </TableRow>
    );
  };

  const grossVarNeg = rollup.summary.grossProfit.variance !== null && isNegativeDecimal(rollup.summary.grossProfit.variance);
  const netVarNeg = rollup.summary.netProfit.variance !== null && isNegativeDecimal(rollup.summary.netProfit.variance);
  const opexVarNeg = isNegativeDecimal(rollup.summary.opexTotal.variance);

  return (
    <section
      aria-label={t('rollup.title', { period: rollup.period })}
      className="mb-6 space-y-3 rounded-lg border border-border bg-card p-4"
      data-testid="budgets-rollup-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5 [overflow-wrap:anywhere]">
          <h2 className="text-sm font-semibold text-foreground">
            {t('rollup.title', { period: rollup.period })}
          </h2>
          <p className="text-xs text-muted-foreground">
            {t('rollup.subtitle', { currency })}
          </p>
        </div>
        {rollup.alerts.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5" data-testid="budgets-rollup-alerts">
            <Badge variant="destructive" className="tabular-nums">
              {t('rollup.alertsTitle', { count: String(rollup.alerts.length) })}
            </Badge>
            {rollup.alerts.slice(0, 4).map((alert) => (
              <Badge
                key={`${alert.kind}-${alert.category}`}
                variant={alert.severity === 'critical' ? 'destructive' : 'warning'}
                data-testid={`rollup-alert-${alert.category}`}
              >
                {`${t(`categories.${alert.category}`)}: ${t(`rollup.alertKind.${alert.kind}`)}`}
              </Badge>
            ))}
            {rollup.alerts.length > 4 ? (
              <Badge variant="outline" className="tabular-nums" data-testid="budgets-rollup-alerts-more">
                {`+${String(rollup.alerts.length - 4)}`}
              </Badge>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="accounting-table-region">
        <DataTable head={head} numeric={[1, 2, 3, 4, 5]} stickyFirstCol>
          {renderTargetRow(rollup.summary.revenue)}
          {renderTargetRow(rollup.summary.cogs)}
          <TableRow className="bg-muted/25 font-medium" data-testid="rollup-row-gross-profit">
            <TableCell className="min-w-0 font-semibold text-foreground [overflow-wrap:anywhere]">
              {t('rollup.grossProfit')}
            </TableCell>
            <TableCell className="text-right">
              {rollup.summary.grossProfit.budget === null ? (
                <span className="font-mono text-xs text-muted-foreground">-</span>
              ) : (
                <MoneyText>{f.money(rollup.summary.grossProfit.budget, currency)}</MoneyText>
              )}
            </TableCell>
            <TableCell className="text-right">
              <MoneyText>{f.money(rollup.summary.grossProfit.actual, currency)}</MoneyText>
            </TableCell>
            <TableCell className="text-right">
              {rollup.summary.grossProfit.variance === null ? (
                <span className="font-mono text-xs text-muted-foreground">-</span>
              ) : (
                <MoneyText className={grossVarNeg ? 'text-destructive' : undefined}>
                  {f.money(rollup.summary.grossProfit.variance, currency)}
                </MoneyText>
              )}
            </TableCell>
            <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
              {rollup.summary.grossProfit.marginPct === null
                ? '-'
                : t('rollup.marginLabel', { percent: rollup.summary.grossProfit.marginPct })}
            </TableCell>
            <TableCell className="text-right text-xs text-muted-foreground">-</TableCell>
            <TableCell className="text-xs text-muted-foreground">-</TableCell>
            {canEditTargets ? <TableCell /> : null}
          </TableRow>
          <TableRow data-testid="rollup-row-opex-total">
            <TableCell className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere]">
              {t('rollup.opexTotal')}
            </TableCell>
            <TableCell className="text-right">
              <MoneyText>{f.money(rollup.summary.opexTotal.budget, currency)}</MoneyText>
            </TableCell>
            <TableCell className="text-right">
              <MoneyText>{f.money(rollup.summary.opexTotal.actual, currency)}</MoneyText>
            </TableCell>
            <TableCell className="text-right">
              <MoneyText className={opexVarNeg ? 'text-destructive' : undefined}>
                {f.money(rollup.summary.opexTotal.variance, currency)}
              </MoneyText>
            </TableCell>
            <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
              {rollup.summary.opexTotal.percentUsed === null ? '-' : `${rollup.summary.opexTotal.percentUsed}%`}
            </TableCell>
            <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
              {`>= ${String(EXPENSE_BUDGET_WARNING_PCT_DEFAULT)}%`}
            </TableCell>
            <TableCell>
              {rollup.opexCategories.some((row) => (row.coveredMonths ?? row.monthsInPeriod) < row.monthsInPeriod) ? (
                <Badge variant="outline" data-testid="rollup-status-opex-total">
                  {t('rollup.partialTarget')}
                </Badge>
              ) : (
                <Badge variant={rollupStatusVariant(rollup.summary.opexTotal.status)} data-testid="rollup-status-opex-total">
                  {t(`status.${rollup.summary.opexTotal.status}`)}
                </Badge>
              )}
            </TableCell>
            {canEditTargets ? <TableCell /> : null}
          </TableRow>
          <TableRow className="bg-muted/40 font-semibold" data-testid="rollup-row-net-profit">
            <TableCell className="min-w-0 font-semibold text-foreground [overflow-wrap:anywhere]">
              {t('rollup.netProfit')}
            </TableCell>
            <TableCell className="text-right">
              {rollup.summary.netProfit.budget === null ? (
                <span className="font-mono text-xs text-muted-foreground">-</span>
              ) : (
                <MoneyText>{f.money(rollup.summary.netProfit.budget, currency)}</MoneyText>
              )}
            </TableCell>
            <TableCell className="text-right">
              <MoneyText>{f.money(rollup.summary.netProfit.actual, currency)}</MoneyText>
            </TableCell>
            <TableCell className="text-right">
              {rollup.summary.netProfit.variance === null ? (
                <span className="font-mono text-xs text-muted-foreground">-</span>
              ) : (
                <MoneyText className={netVarNeg ? 'text-destructive' : undefined}>
                  {f.money(rollup.summary.netProfit.variance, currency)}
                </MoneyText>
              )}
            </TableCell>
            <TableCell className="text-right font-mono text-xs tabular-nums text-muted-foreground">
              {rollup.summary.netProfit.marginPct === null
                ? '-'
                : t('rollup.marginLabel', { percent: rollup.summary.netProfit.marginPct })}
            </TableCell>
            <TableCell className="text-right text-xs text-muted-foreground">-</TableCell>
            <TableCell className="text-xs text-muted-foreground">-</TableCell>
            {canEditTargets ? <TableCell /> : null}
          </TableRow>
        </DataTable>
      </div>
      {rollup.summary.wipExcluded && rollup.summary.wipExcluded !== '0' ? (
        <p className="text-xs text-muted-foreground" data-testid="budgets-rollup-wip-note">
          {t('rollup.wipExcludedNote', { amount: f.money(rollup.summary.wipExcluded, currency) })}
        </p>
      ) : null}
    </section>
  );
}

// ---------------------------------------------------------------------------
// 3. Recurring Fixed-Expense Template Sheet (PeekSheet, MANAGERS only)
// ---------------------------------------------------------------------------

export function RecurringTemplateSheet({
  open,
  onOpenChange,
  legalEntityId,
  regime,
  template,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  legalEntityId: string;
  regime: ExpenseBudgetRegime;
  template: RecurringExpenseTemplateView | null;
}) {
  const t = useTranslations('financeBudgets');
  const common = useTranslations('common');
  const baseId = useId();
  const [draft, setDraft] = useState<RecurringTemplateDraft>(() =>
    template ? draftFromRecurringTemplate(template) : blankRecurringTemplateDraft(regime),
  );
  const [tried, setTried] = useState(false);

  useEffect(() => {
    if (open) {
      setDraft(template ? draftFromRecurringTemplate(template) : blankRecurringTemplateDraft(regime));
      setTried(false);
    }
  }, [open, template, regime]);

  const errors = tried ? validateRecurringTemplateDraft(draft, regime) : {};
  const costObjectValidation = validateCostObjectDraft(draft.costObjectDraft);
  const costObjectError = tried && !costObjectValidation.ok ? costObjectValidation.error : null;
  const activeProjects = useOptionalActiveProjects(open);

  const save = useMutation({
    mutationFn: () => {
      const checkedCostObject = validateCostObjectDraft(draft.costObjectDraft);
      const costObject =
        checkedCostObject.ok && checkedCostObject.value
          ? { kind: checkedCostObject.value.kind, code: checkedCostObject.value.code }
          : null;
      return orpc.financeExpenseBudgets.templateSet.call({
        ...(template ? { id: template.id } : {}),
        legalEntityId,
        label: draft.label.trim(),
        category: draft.category,
        voucherType: draft.voucherType,
        amount: normalizeBudgetAmount(draft.amount),
        partyId: draft.partyId.trim() === '' ? null : draft.partyId.trim(),
        expenseAccount: draft.expenseAccount.trim(),
        cashAccount: draft.cashAccount.trim(),
        dayOfMonth: Number.parseInt(draft.dayOfMonth.trim(), 10),
        active: draft.active,
        costObject,
      });
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.financeExpenseBudgets.key() });
      toast(t('recurring.sheet.saved'), 'success');
      onOpenChange(false);
    },
  });

  const patch = (next: Partial<RecurringTemplateDraft>) => setDraft((prev) => ({ ...prev, ...next }));

  const onCategoryChange = (category: ExpenseBudgetCategory) => {
    const suggestedExpense = DEFAULT_EXPENSE_ACCOUNT_BY_CATEGORY[regime][category];
    patch({
      category,
      ...(!template ? { expenseAccount: suggestedExpense } : {}),
    });
  };

  const onVoucherTypeChange = (voucherType: RecurringExpenseVoucherType) => {
    const nextCash = defaultCashAccountForVoucherType(voucherType, regime);
    patch({ voucherType, cashAccount: nextCash });
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setTried(true);
    const bad = validateRecurringTemplateDraft(draft, regime);
    if (Object.keys(bad).length > 0) {
      focusFirstInvalid(event.currentTarget);
      return;
    }
    save.mutate();
  };

  const formId = `${baseId}-form`;

  return (
    <PeekSheet
      open={open}
      onClose={() => onOpenChange(false)}
      peekId={template ? `recurring-${template.id}` : 'recurring-new'}
      title={template ? t('recurring.sheet.editTitle') : t('recurring.sheet.createTitle')}
      description={t('recurring.sheet.description')}
      data-testid="recurring-template-sheet"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" className="max-md:min-h-11" onClick={() => onOpenChange(false)}>
            {common('cancel')}
          </Button>
          <Button type="submit" form={formId} className="max-md:min-h-11" disabled={save.isPending} data-testid="recurring-template-save">
            {t('recurring.sheet.save')}
          </Button>
        </div>
      }
    >
      <form id={formId} onSubmit={onSubmit} noValidate className="space-y-4">
        <Field
          id={`${baseId}-label`}
          label={t('recurring.sheet.label')}
          error={errors.label ? t('recurring.sheet.labelInvalid') : null}
        >
          {(control) => (
            <Input
              {...control}
              value={draft.label}
              placeholder={t('recurring.sheet.labelPlaceholder')}
              onChange={(e) => patch({ label: e.target.value })}
              data-testid="recurring-input-label"
            />
          )}
        </Field>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field id={`${baseId}-category`} label={t('recurring.sheet.category')}>
            {(control) => (
              <NativeSelect
                {...control}
                value={draft.category}
                onChange={(e) => onCategoryChange(e.target.value as ExpenseBudgetCategory)}
                data-testid="recurring-input-category"
              >
                {EXPENSE_BUDGET_CATEGORIES.map((cat) => (
                  <NativeSelectOption key={cat} value={cat}>
                    {t(`categories.${cat}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>

          <Field id={`${baseId}-voucher-type`} label={t('recurring.sheet.voucherType')}>
            {(control) => (
              <NativeSelect
                {...control}
                value={draft.voucherType}
                onChange={(e) => onVoucherTypeChange(e.target.value as RecurringExpenseVoucherType)}
                data-testid="recurring-input-voucher-type"
              >
                {RECURRING_EXPENSE_VOUCHER_TYPES.map((vt) => (
                  <NativeSelectOption key={vt} value={vt}>
                    {t(`recurring.voucherTypes.${vt}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            )}
          </Field>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            id={`${baseId}-amount`}
            label={t('recurring.sheet.amount')}
            error={errors.amount ? t('recurring.sheet.amountInvalid') : null}
          >
            {(control) => (
              <Input
                {...control}
                inputMode="decimal"
                className="font-mono tabular-nums"
                value={draft.amount}
                onChange={(e) => patch({ amount: e.target.value })}
                data-testid="recurring-input-amount"
              />
            )}
          </Field>

          <Field
            id={`${baseId}-day`}
            label={t('recurring.sheet.dayOfMonth')}
            error={errors.dayOfMonth ? t('recurring.sheet.dayInvalid') : null}
          >
            {(control) => (
              <Input
                {...control}
                type="number"
                min={1}
                max={31}
                className="font-mono tabular-nums"
                value={draft.dayOfMonth}
                onChange={(e) => patch({ dayOfMonth: e.target.value })}
                data-testid="recurring-input-day"
              />
            )}
          </Field>
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            id={`${baseId}-expense-acc`}
            label={t('recurring.sheet.expenseAccount')}
            error={errors.expenseAccount ? t('recurring.sheet.expenseAccountInvalid') : null}
          >
            {(control) => (
              <Input
                {...control}
                className="font-mono"
                value={draft.expenseAccount}
                onChange={(e) => patch({ expenseAccount: e.target.value })}
                data-testid="recurring-input-expense-account"
              />
            )}
          </Field>

          <Field
            id={`${baseId}-cash-acc`}
            label={t('recurring.sheet.cashAccount')}
            error={errors.cashAccount ? t('recurring.sheet.cashAccountInvalid') : null}
          >
            {(control) => (
              <Input
                {...control}
                className="font-mono"
                value={draft.cashAccount}
                onChange={(e) => patch({ cashAccount: e.target.value })}
                data-testid="recurring-input-cash-account"
              />
            )}
          </Field>
        </div>

        <Field
          id={`${baseId}-party`}
          label={t('recurring.sheet.party')}
          error={errors.partyId ? t('recurring.sheet.partyRequired') : null}
        >
          {(control) =>
            open ? (
              <PartyCombobox
                value={draft.partyId}
                onChange={(partyId) => patch({ partyId })}
                noneLabel={t('recurring.sheet.partyNone')}
                inputProps={control}
                testId="recurring-input-party"
              />
            ) : null
          }
        </Field>

        <CostObjectTagInput
          idPrefix={`${baseId}-cost-object`}
          testIdPrefix="recurring-cost-object"
          label={t('recurring.sheet.costObjectLabel')}
          value={draft.costObjectDraft}
          projects={activeProjects}
          error={costObjectError}
          onChange={(next) => patch({ costObjectDraft: next })}
        />

        {template ? (
          <div className="flex items-center justify-between rounded-lg border border-border px-3 py-2.5">
            <label htmlFor={`${baseId}-active`} className="text-sm font-medium text-foreground">
              {t('recurring.sheet.active')}
            </label>
            <Switch
              id={`${baseId}-active`}
              checked={draft.active}
              onCheckedChange={(checked) => patch({ active: checked })}
              data-testid="recurring-input-active"
            />
          </div>
        ) : null}

        {save.error ? <ErrorText>{errorMessage(save.error)}</ErrorText> : null}
      </form>
    </PeekSheet>
  );
}

// ---------------------------------------------------------------------------
// 4. Recurring Fixed-Expense Templates & 1-Click Monthly Draft Generator Tab
// ---------------------------------------------------------------------------

function generationStatusBadgeVariant(status: RecurringExpenseTemplateView['generationStatus']) {
  if (status === 'approved') return 'success' as const;
  if (status === 'pending_approval') return 'proposal' as const;
  if (status === 'rejected') return 'destructive' as const;
  return 'outline' as const;
}

export function RecurringGenerateResultBanner({
  slug,
  result,
}: {
  slug: string;
  result: FinanceRecurringExpenseGenerateDraftsResult;
}) {
  const t = useTranslations('financeBudgets');
  const hasFailures = result.failed.length > 0;
  return (
    <Alert variant={hasFailures ? 'destructive' : 'default'} className="mb-4" data-testid="recurring-generate-result">
      <AlertDescription className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-1">
            {result.created.length > 0 ? (
              <p className="font-medium text-foreground">
                {t('recurring.result.created', {
                  created: String(result.created.length),
                  month: result.month,
                })}
              </p>
            ) : null}
            {result.skipped.length > 0 ? (
              <p className="text-sm text-muted-foreground">
                {t('recurring.result.skipped', { skipped: String(result.skipped.length) })}
              </p>
            ) : null}
            {result.failed.length > 0 ? (
              <p className="text-sm text-destructive">
                {t('recurring.result.failed', { failed: String(result.failed.length) })}
              </p>
            ) : null}
            <p className="text-xs text-muted-foreground">{t('recurring.result.approvalNote')}</p>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="max-md:min-h-11"
            render={<Link to="/$slug/inbox" params={{ slug }} />}
            data-testid="recurring-open-inbox"
          >
            {t('actions.openInbox')}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  );
}

function recurringDriftBadgeVariant(
  kind: RecurringCostDriftResult['kind'],
): 'destructive' | 'warning' | 'success' | 'outline' {
  if (kind === 'over_budget' || kind === 'drift_up') return 'destructive';
  if (kind === 'new_recurring') return 'warning';
  if (kind === 'drift_down') return 'success';
  return 'outline';
}

function RecurringDriftIndicator({
  templateId,
  drift,
  currency,
}: {
  templateId: string;
  drift: RecurringCostDriftResult;
  currency: string;
}) {
  const t = useTranslations('financeBudgets');
  const f = useFormat();
  const badgeText =
    drift.kind === 'over_budget'
      ? drift.percent !== null
        ? t('recurring.drift.overCapBadge', { percent: f.decimal(drift.percent, 1) })
        : t('recurring.drift.overCapNoPctBadge')
      : drift.kind === 'drift_up'
        ? t('recurring.drift.driftUpBadge', { percent: f.decimal(drift.percent ?? '0', 1) })
        : drift.kind === 'drift_down'
          ? t('recurring.drift.driftDownBadge', { percent: f.decimal(drift.percent ?? '0', 1) })
          : drift.kind === 'new_recurring'
            ? t('recurring.drift.newBadge')
            : t('recurring.drift.steadyBadge');

  const signedDelta =
    drift.kind === 'drift_down'
      ? `-${f.money(drift.absDelta, currency)}`
      : `+${f.money(drift.absDelta, currency)}`;

  const detailText =
    drift.kind === 'over_budget'
      ? t('recurring.drift.deltaOverCap', { delta: f.money(drift.absDelta, currency) })
      : (drift.kind === 'drift_up' || drift.kind === 'drift_down') && drift.baselineSource === 'prior'
        ? t('recurring.drift.deltaVsPrior', { delta: signedDelta })
        : (drift.kind === 'drift_up' || drift.kind === 'drift_down') && drift.baselineSource === 'avg_3m'
          ? t('recurring.drift.deltaVsAvg', { delta: signedDelta })
          : drift.shareOfCapPercent !== null
            ? t('recurring.drift.shareOfCap', { percent: f.decimal(drift.shareOfCapPercent, 1) })
            : null;

  return (
    <div className="mt-1 flex flex-col items-end gap-0.5" data-testid={`recurring-drift-${templateId}`}>
      <Badge variant={recurringDriftBadgeVariant(drift.kind)} className="tabular-nums">
        {badgeText}
      </Badge>
      {detailText ? (
        <span className="text-xs tabular-nums text-muted-foreground">{detailText}</span>
      ) : null}
    </div>
  );
}

export function RecurringExpensesPanel({
  slug,
  month,
  templates,
  categories,
  priorAmounts,
  bookCurrency,
  canManage,
  canGenerate,
  isGenerating,
  lastResult,
  generateError,
  onAddTemplate,
  onEditTemplate,
  onToggleActive,
  onRemoveTemplate,
  onGenerateDrafts,
}: {
  slug: string;
  month: string;
  templates: readonly RecurringExpenseTemplateView[];
  categories?: readonly ExpenseBudgetCategoryRow[] | undefined;
  priorAmounts?: Readonly<Record<string, string>> | undefined;
  bookCurrency?: string | undefined;
  canManage: boolean;
  canGenerate: boolean;
  isGenerating: boolean;
  lastResult: FinanceRecurringExpenseGenerateDraftsResult | null;
  generateError: unknown;
  onAddTemplate: () => void;
  onEditTemplate: (template: RecurringExpenseTemplateView) => void;
  onToggleActive: (template: RecurringExpenseTemplateView) => void;
  onRemoveTemplate: (template: RecurringExpenseTemplateView) => void;
  onGenerateDrafts: (templateIds?: readonly string[]) => void;
}) {
  const t = useTranslations('financeBudgets');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([]);

  // Zero-extra-DB-query read of already-cached org & budget baseline data for Global currency parity and drift classification.
  // Fail-closed on org slug mismatch or missing entity ID so prior-tenant budget caches can never leak across org switches.
  const cachedOrg = useQuery({ ...orpc.org.get.queryOptions(), enabled: false });
  const orgSlugMismatched = Boolean(cachedOrg.data && cachedOrg.data.slug !== slug);
  const resolvedCurrency = normalizeOrgCurrency(
    bookCurrency ?? (orgSlugMismatched ? 'VND' : (cachedOrg.data?.baseCurrency ?? orgCurrency)),
  );
  const firstEntityId = templates[0]?.legalEntityId;
  const cachedBudgetsByEntity = useQuery({
    ...orpc.financeExpenseBudgets.get.queryOptions({
      input: { month, ...(firstEntityId ? { legalEntityId: firstEntityId } : {}) },
    }),
    enabled: false,
  });
  const cachedBudgetsDefault = useQuery({
    ...orpc.financeExpenseBudgets.get.queryOptions({ input: { month } }),
    enabled: false,
  });
  const resolvedCategories = useMemo(() => {
    if (categories) return categories;
    if (orgSlugMismatched || !firstEntityId) return [] as readonly ExpenseBudgetCategoryRow[];
    const byEntity = cachedBudgetsByEntity.data;
    if (byEntity && byEntity.month === month && byEntity.legalEntityId === firstEntityId) {
      return byEntity.categories;
    }
    const fallback = cachedBudgetsDefault.data;
    if (fallback && fallback.month === month && fallback.legalEntityId === firstEntityId) {
      return fallback.categories;
    }
    return [] as readonly ExpenseBudgetCategoryRow[];
  }, [categories, orgSlugMismatched, cachedBudgetsByEntity.data, cachedBudgetsDefault.data, month, firstEntityId]);

  const categoryByKey = useMemo(() => {
    const map = new Map<ExpenseBudgetCategory, ExpenseBudgetCategoryRow>();
    for (const row of resolvedCategories) {
      map.set(row.category, row);
    }
    return map;
  }, [resolvedCategories]);

  const driftsById = useMemo(() => {
    const map = new Map<string, RecurringCostDriftResult>();
    for (const item of templates) {
      const drift = classifyRecurringCostDrift(item, {
        categoryRow: categoryByKey.get(item.category),
        priorAmount: priorAmounts?.[item.id],
      });
      if (drift) map.set(item.id, drift);
    }
    return map;
  }, [templates, categoryByKey, priorAmounts]);

  const categoryAlerts = useMemo(
    () => summarizeRecurringCategoryDrifts(templates, resolvedCategories),
    [templates, resolvedCategories],
  );

  const driftSummary = useMemo(
    () => summarizeRecurringDriftPortfolio(templates, driftsById, categoryAlerts),
    [templates, driftsById, categoryAlerts],
  );

  const eligible = useMemo(() => eligibleTemplatesForDraftGeneration(templates), [templates]);
  const eligibleSet = useMemo(() => new Set(eligible.map((item) => item.id)), [eligible]);

  const activeSelection = useMemo(
    () => selectedIds.filter((id) => eligibleSet.has(id)),
    [selectedIds, eligibleSet],
  );
  const selectedSet = useMemo(() => new Set(activeSelection), [activeSelection]);
  const allEligibleSelected = eligible.length > 0 && activeSelection.length === eligible.length;

  const selectedTotal = useMemo(() => {
    const amounts = eligible.filter((item) => selectedSet.has(item.id)).map((item) => item.amount);
    return sumDecimalStrings(amounts);
  }, [eligible, selectedSet]);

  const toggleOne = (id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev.filter((item) => eligibleSet.has(item)));
      if (checked) next.add(id);
      else next.delete(id);
      return [...next];
    });
  };

  const toggleAllEligible = (checked: boolean) => {
    setSelectedIds(checked ? eligible.map((item) => item.id) : []);
  };

  if (templates.length === 0) {
    return (
      <div className="space-y-4" data-testid="recurring-empty-panel">
        {lastResult ? <RecurringGenerateResultBanner slug={slug} result={lastResult} /> : null}
        <Empty
          title={t('recurring.emptyTitle')}
          hint={t('recurring.emptyHint')}
          action={
            canManage ? (
              <Button type="button" className="max-md:min-h-11" onClick={onAddTemplate} data-testid="recurring-add-empty">
                {t('actions.addTemplate')}
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  const head = [
    ...(canGenerate ? [t('recurring.table.select')] : []),
    t('recurring.table.label'),
    t('recurring.table.category'),
    t('recurring.table.party'),
    t('recurring.table.accounts'),
    t('recurring.table.day'),
    t('recurring.table.amount'),
    t('recurring.table.status', { month }),
    ...(canManage ? [t('recurring.table.actions')] : []),
  ];
  const amountColIndex = canGenerate ? 6 : 5;

  return (
    <div className="space-y-4" data-testid="recurring-panel">
      {lastResult ? <RecurringGenerateResultBanner slug={slug} result={lastResult} /> : null}
      {generateError ? <ErrorText>{errorMessage(generateError)}</ErrorText> : null}

      {driftsById.size > 0 || categoryAlerts.length > 0 ? (
        <section
          aria-label={t('recurring.drift.summaryLabel')}
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/25 px-4 py-3"
          data-testid="recurring-drift-summary"
        >
          <dl className="flex flex-wrap items-baseline gap-x-6 gap-y-2">
            <div className="flex items-baseline gap-2">
              <dt className="text-xs text-muted-foreground">{t('recurring.drift.monthlyTotal')}</dt>
              <dd className="text-sm font-semibold text-foreground tabular-nums" data-testid="recurring-drift-total">
                <MoneyText>{f.money(driftSummary.activeMonthlyTotal, resolvedCurrency)}</MoneyText>
              </dd>
            </div>
          </dl>
          {categoryAlerts.length > 0 || driftSummary.driftingTemplateCount > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5" data-testid="recurring-drift-alerts">
              {categoryAlerts.length > 0 ? (
                <Badge variant="destructive" className="tabular-nums" data-testid="recurring-drift-count">
                  {t('recurring.drift.driftingCategoriesCount', { count: String(categoryAlerts.length) })}
                </Badge>
              ) : (
                <Badge variant="destructive" className="tabular-nums" data-testid="recurring-drift-count">
                  {t('recurring.drift.driftingCount', { count: String(driftSummary.driftingTemplateCount) })}
                </Badge>
              )}
              {categoryAlerts.map((alert) => (
                <Badge
                  key={alert.category}
                  variant="outline"
                  className="tabular-nums"
                  data-testid={`recurring-category-drift-${alert.category}`}
                >
                  {alert.kind === 'over_budget'
                    ? t('recurring.drift.categoryOverCap', {
                        category: t(`categories.${alert.category}`),
                        delta: f.money(alert.delta, resolvedCurrency),
                      })
                    : t('recurring.drift.categoryDriftUp', {
                        category: t(`categories.${alert.category}`),
                        percent: f.decimal(alert.percent ?? '0', 1),
                      })}
                </Badge>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        {canGenerate && eligible.length > 0 ? (
          <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground md:min-h-9">
            <Checkbox
              checked={allEligibleSelected}
              onCheckedChange={(checked) => toggleAllEligible(Boolean(checked))}
              data-testid="recurring-select-all"
            />
            <span>{t('actions.selectAllDue')}</span>
          </label>
        ) : <span />}

        <div className="flex flex-wrap items-center gap-2">
          {canGenerate && eligible.length > 0 ? (
            <Button
              type="button"
              variant="default"
              className="max-md:min-h-11"
              disabled={isGenerating}
              onClick={() => onGenerateDrafts(activeSelection.length > 0 ? activeSelection : undefined)}
              data-testid="recurring-generate-all"
            >
              {t('actions.generateDrafts')}
            </Button>
          ) : null}
          {canManage ? (
            <Button
              type="button"
              variant="outline"
              className="max-md:min-h-11"
              onClick={onAddTemplate}
              data-testid="recurring-add-button"
            >
              {t('actions.addTemplate')}
            </Button>
          ) : null}
        </div>
      </div>

      <DataTable head={head} numeric={[amountColIndex]} stickyFirstCol>
        {templates.map((item) => {
          const isEligible = eligibleSet.has(item.id);
          const isChecked = selectedSet.has(item.id);
          return (
            <TableRow key={item.id} data-testid={`recurring-row-${item.id}`}>
              {canGenerate ? (
                <TableCell className="w-10">
                  <span className="inline-flex items-center justify-center max-md:min-h-11 max-md:min-w-11">
                    <Checkbox
                      checked={isChecked}
                      disabled={!isEligible}
                      aria-label={t('recurring.table.selectRowLabel', { label: item.label })}
                      onCheckedChange={(checked) => toggleOne(item.id, Boolean(checked))}
                      data-testid={`recurring-select-${item.id}`}
                    />
                  </span>
                </TableCell>
              ) : null}
              <TableCell className="font-medium text-foreground">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span>{item.label}</span>
                  {!item.active ? (
                    <Badge variant="secondary">{t('recurring.table.inactiveBadge')}</Badge>
                  ) : null}
                </div>
                <span className="block text-xs text-muted-foreground">
                  {t(`recurring.voucherTypes.${item.voucherType}`)}
                </span>
                {item.costObject ? (
                  <div className="mt-1">
                    <CostObjectTagBadge
                      tag={item.costObject}
                      testId={`recurring-cost-object-badge-${item.id}`}
                    />
                  </div>
                ) : null}
              </TableCell>
              <TableCell>
                <Badge variant="outline">{t(`categories.${item.category}`)}</Badge>
              </TableCell>
              <TableCell className="text-muted-foreground">
                {item.partyName ?? t('recurring.table.noParty')}
              </TableCell>
              <TableCell>
                <CodeText>
                  {item.expenseAccount} / {item.cashAccount}
                </CodeText>
              </TableCell>
              <TableCell className="tabular-nums text-muted-foreground">
                {t('recurring.table.dayValue', { day: String(item.dayOfMonth) })}
              </TableCell>
              <TableCell className="text-right">
                <MoneyText>{f.money(item.amount, resolvedCurrency)}</MoneyText>
                {driftsById.has(item.id) ? (
                  <RecurringDriftIndicator
                    templateId={item.id}
                    drift={driftsById.get(item.id)!}
                    currency={resolvedCurrency}
                  />
                ) : null}
              </TableCell>
              <TableCell>
                {item.generationStatus === 'pending_approval' ? (
                  <Link
                    to="/$slug/inbox"
                    params={{ slug }}
                    className="inline-flex items-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    data-testid={`recurring-status-link-${item.id}`}
                  >
                    <Badge variant={generationStatusBadgeVariant(item.generationStatus)}>
                      {t(`recurring.genStatus.${item.generationStatus}`)}
                    </Badge>
                  </Link>
                ) : (
                  <Badge variant={generationStatusBadgeVariant(item.generationStatus)}>
                    {t(`recurring.genStatus.${item.generationStatus}`)}
                  </Badge>
                )}
              </TableCell>
              {canManage ? (
                <TableCell>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="max-md:min-h-11"
                      onClick={() => onEditTemplate(item)}
                      data-testid={`recurring-edit-${item.id}`}
                    >
                      {t('recurring.table.edit')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="max-md:min-h-11"
                      onClick={() => onToggleActive(item)}
                      data-testid={`recurring-toggle-${item.id}`}
                    >
                      {item.active ? t('recurring.table.pause') : t('recurring.table.resume')}
                    </Button>
                    <ConfirmDialog
                      destructive
                      title={t('recurring.removeConfirmTitle')}
                      description={t('recurring.removeConfirmDesc', { label: item.label })}
                      confirm={t('recurring.removeConfirmButton')}
                      onConfirm={() => onRemoveTemplate(item)}
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="text-destructive hover:text-destructive max-md:min-h-11"
                          data-testid={`recurring-remove-${item.id}`}
                        />
                      }
                    >
                      {t('recurring.table.remove')}
                    </ConfirmDialog>
                  </div>
                </TableCell>
              ) : null}
            </TableRow>
          );
        })}
      </DataTable>

      {canGenerate && activeSelection.length > 0 ? (
        <StickyActionBar
          data-testid="recurring-sticky-bar"
          status={t('recurring.selectedSummary', {
            count: String(activeSelection.length),
            total: f.money(selectedTotal, resolvedCurrency),
          })}
          actions={
            <Button
              type="button"
              disabled={isGenerating}
              onClick={() => onGenerateDrafts(activeSelection)}
              data-testid="recurring-generate-selected"
            >
              {t('actions.generateSelected', {
                count: String(activeSelection.length),
                month,
              })}
            </Button>
          }
        />
      ) : null}
    </div>
  );
}
