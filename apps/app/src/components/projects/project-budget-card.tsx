// SPDX-License-Identifier: AGPL-3.0-only
// Optional Project Budget vs Actual Burn Card, header pill, and collapsible budget form (Wave 17B Slice 1, Refs #8346, Refs #8338).
import { useMutation } from '@tanstack/react-query';
import {
  PROJECT_BILLING_MODES,
  PROJECT_BUDGET_CURRENCIES,
  type ProjectBillingMode,
  type ProjectBudgetCurrency,
  type ProjectBudgetStatus,
  type ProjectBudgetSummary,
  type ProjectCostAlertTier,
  type ProjectMarginStatus,
  type ProjectMarginSummary,
  type ProjectMilestoneBillingSummary,
} from '@ludy/kernel-contract';
import { Decimal, effectiveProjectBudgetBurnFloorInt, money } from '@ludy/l10n-vn';
import { Suspense, lazy, useId, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { ErrorText, ListSkeleton } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import {
  formatDecimalHours,
  formatDecimalMoney,
  formatSignedDecimalMoney,
  isValidCostRateInput,
} from '../../lib/projects-time.ts';
import type { ProjectAcceptanceCompletedTask } from '../project-acceptance-sign-handoff.tsx';
import type { MilestoneBillingDrawerProject } from './milestone-billing-drawer.tsx';
const LazyProjectBudgetHealthBriefDialog = lazy(() =>
  import('./project-budget-health-brief-dialog.tsx').then((m) => ({
    default: m.ProjectBudgetHealthBriefDialog,
  })),
);
const LazyProjectRetainerPanel = lazy(() =>
  import('./project-retainer-panel.tsx').then((m) => ({
    default: m.ProjectRetainerPanel,
  })),
);
const LazyProjectRetainerRolloverCard = lazy(() =>
  import('./project-retainer-rollover-card.tsx').then((m) => ({
    default: m.ProjectRetainerRolloverCard,
  })),
);

const BUDGET_AMOUNT_PATTERN = /^\d{1,16}(\.\d{1,2})?$/;
const BUDGET_HOURS_PATTERN = /^\d{1,8}(\.\d{1,2})?$/;
const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);

export interface ProjectBudgetDraft {
  billingMode: '' | ProjectBillingMode;
  budgetCurrency: ProjectBudgetCurrency;
  budgetAmount: string;
  budgetHours: string;
  defaultHourlyCostRate?: string | undefined;
}

export function isValidBudgetAmountInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  return BUDGET_AMOUNT_PATTERN.test(trimmed);
}

export function isValidBudgetHoursInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  return BUDGET_HOURS_PATTERN.test(trimmed);
}

export function isValidBudgetCostRateInput(raw: string): boolean {
  return isValidCostRateInput(raw);
}

/** Clamps a decimal burn percentage string into 0..100 for progress bar rendering without float drift. */
export function budgetBurnBarWidthPct(pct: string | null): string {
  if (pct === null) return '0';
  try {
    const d = money(pct);
    if (d.lessThanOrEqualTo(ZERO)) return '0';
    if (d.greaterThanOrEqualTo(HUNDRED)) return '100';
    return d.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
  } catch {
    return '0';
  }
}

export function budgetBurnBarTone(pct: string | null, status: ProjectBudgetStatus): string {
  if (pct !== null) {
    try {
      const d = money(pct);
      if (d.greaterThanOrEqualTo(HUNDRED)) return 'bg-destructive';
      if (d.greaterThanOrEqualTo(new Decimal(80))) return 'bg-warning';
      return 'bg-primary';
    } catch {
      return 'bg-primary';
    }
  }
  if (status === 'over_100') return 'bg-destructive';
  if (status === 'warning_80') return 'bg-warning';
  return 'bg-primary';
}

function formatSignedRemaining(
  raw: string,
  locale: 'vi' | 'en',
): { isOver: boolean; formatted: string } {
  const dec = money(raw);
  const isOver = dec.isNegative();
  const absStr = dec.abs().toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
  return { isOver, formatted: formatDecimalMoney(absStr, locale) };
}

function formatPctLocale(pct: string, locale: 'vi' | 'en'): string {
  return formatDecimalMoney(pct, locale, false);
}

function statusBadgeVariant(status: ProjectBudgetStatus): 'destructive' | 'warning' | 'success' | 'outline' {
  if (status === 'over_100') return 'destructive';
  if (status === 'warning_80') return 'warning';
  if (status === 'healthy') return 'success';
  return 'outline';
}

function statusTranslationKey(status: ProjectBudgetStatus): 'statusOver' | 'statusWarning' | 'statusHealthy' {
  if (status === 'over_100') return 'statusOver';
  if (status === 'warning_80') return 'statusWarning';
  return 'statusHealthy';
}

export function ProjectBudgetPill({
  summary,
  onClick,
}: {
  summary: ProjectBudgetSummary | undefined;
  onClick?: (() => void) | undefined;
}) {
  const t = useTranslations('projects.budget');
  if (!summary?.hasBudget) return null;

  const flooredPct = effectiveProjectBudgetBurnFloorInt(summary);
  const label = flooredPct !== null ? t('pillLabel', { pct: String(flooredPct) }) : t('pillConfigured');
  const toneClass =
    summary.status === 'over_100'
      ? 'border-destructive/40 bg-destructive/10 text-destructive'
      : summary.status === 'warning_80'
        ? 'border-warning/40 bg-warning/10 text-warning'
        : 'border-border bg-muted/40 text-foreground';

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        data-testid="project-budget-pill"
        className={cn(
          'inline-flex min-h-11 items-center gap-1 rounded-full border px-2 text-xs font-medium tabular-nums transition-colors hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-5',
          toneClass,
        )}
      >
        <span>{label}</span>
      </button>
    );
  }

  return (
    <Badge variant={statusBadgeVariant(summary.status)} className="h-5 px-2 text-xs tabular-nums" data-testid="project-budget-pill">
      {label}
    </Badge>
  );
}

function marginBadgeVariant(status: ProjectMarginStatus): 'success' | 'warning' | 'destructive' | 'outline' {
  if (status === 'negative') return 'destructive';
  if (status === 'thin') return 'warning';
  if (status === 'healthy') return 'success';
  return 'outline';
}

function marginLabelKey(
  status: ProjectMarginStatus,
): 'marginStatusHealthy' | 'marginStatusThin' | 'marginStatusNegative' {
  if (status === 'negative') return 'marginStatusNegative';
  if (status === 'thin') return 'marginStatusThin';
  return 'marginStatusHealthy';
}

function costAlertBadgeVariant(tier: ProjectCostAlertTier): 'destructive' | 'warning' | null {
  if (tier === 'over_100') return 'destructive';
  if (tier === 'warning_80') return 'warning';
  return null;
}

function ProjectMarginTelemetryBlock({
  marginSummary,
  locale,
  withBorder,
}: {
  marginSummary: ProjectMarginSummary;
  locale: 'vi' | 'en';
  withBorder: boolean;
}) {
  const t = useTranslations('projects.budget');
  const marginToneClass =
    marginSummary.marginStatus === 'negative'
      ? 'text-destructive'
      : marginSummary.marginStatus === 'thin'
        ? 'text-warning'
        : 'text-foreground';
  const alertVariant = costAlertBadgeVariant(marginSummary.costAlertTier);
  const openAdvanceAmount = marginSummary.openAdvanceAmount ?? '0.0000';
  const hasOpenAdvance =
    (marginSummary.openAdvanceCount ?? 0) > 0 && money(openAdvanceAmount).greaterThan(ZERO);
  const materialCostAmount = marginSummary.materialCostAmount ?? '0.0000';
  const materialIssueCount = marginSummary.materialIssueCount ?? 0;
  const hasProvisionalMaterials = marginSummary.hasProvisionalMaterialCost === true;

  return (
    <div
      className={cn('space-y-2', withBorder && 'border-t border-border/60 pt-3')}
      data-testid="project-margin-telemetry"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {withBorder && <h4 className="text-xs font-semibold text-foreground">{t('marginSectionTitle')}</h4>}
          {marginSummary.marginStatus !== 'none' && (
            <Badge variant={marginBadgeVariant(marginSummary.marginStatus)} className="text-xs" data-testid="project-margin-status-badge">
              {t(marginLabelKey(marginSummary.marginStatus))}
            </Badge>
          )}
          {alertVariant && (
            <Badge variant={alertVariant} className="text-xs" data-testid="project-cost-alert-badge">
              {marginSummary.costAlertTier === 'over_100' ? t('costAlertOverBadge') : t('costAlertWarningBadge')}
            </Badge>
          )}
          {hasOpenAdvance && (
            <Badge variant="warning" className="text-xs tabular-nums" data-testid="project-open-advance-pill">
              {t('openAdvancePill', {
                amount: formatDecimalMoney(openAdvanceAmount, locale),
                currency: marginSummary.currency,
              })}
            </Badge>
          )}
          {hasProvisionalMaterials && (
            <Badge variant="warning" className="text-xs" data-testid="project-material-provisional-pill">
              {t('materialProvisionalPill')}
            </Badge>
          )}
        </div>
        {marginSummary.defaultHourlyCostRate !== null && (
          <span className="text-xs text-muted-foreground tabular-nums" data-testid="project-default-cost-rate-label">
            {t('defaultCostRateBadge', {
              rate: formatDecimalMoney(marginSummary.defaultHourlyCostRate, locale),
              currency: marginSummary.currency,
            })}
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
          <p className="text-xs text-muted-foreground">{t('actualCostLabel')}</p>
          <p className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="project-actual-cost">
            {formatDecimalMoney(marginSummary.totalActualCostAmount, locale)} {marginSummary.currency}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            {t('laborCostLabel', { hours: formatDecimalHours(marginSummary.laborHoursTotal, locale) })}:{' '}
            {formatDecimalMoney(marginSummary.laborCostAmount, locale)} ·{' '}
            <span data-testid="project-material-cost-breakdown">
              {t('materialsTotalLabel', { count: materialIssueCount })}:{' '}
              {formatDecimalMoney(materialCostAmount, locale)}
            </span>{' '}
            · {t('expensesTotalLabel', { count: marginSummary.expenseCount })}:{' '}
            {formatDecimalMoney(marginSummary.expenseTotalAmount, locale)}
          </p>
        </div>

        <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
          <p className="text-xs text-muted-foreground">
            {marginSummary.marginStatus === 'negative' ? t('negativeMarginLabel') : t('grossMarginLabel')}
          </p>
          <p className={cn('mt-0.5 text-sm font-semibold tabular-nums', marginToneClass)} data-testid="project-gross-margin">
            {marginSummary.grossMarginAmount !== null
              ? `${formatSignedDecimalMoney(marginSummary.grossMarginAmount, locale)} ${marginSummary.currency}`
              : '-'}
          </p>
          {marginSummary.grossMarginPct !== null && (
            <p className={cn('mt-0.5 text-xs tabular-nums', marginToneClass)} data-testid="project-gross-margin-pct">
              {formatSignedDecimalMoney(marginSummary.grossMarginPct, locale, false)}%
            </p>
          )}
        </div>

        <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
          <p className="text-xs text-muted-foreground">{t('weeklyBurnLabel')}</p>
          <p className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="project-weekly-burn">
            {formatDecimalMoney(marginSummary.weeklyBurnRateAmount, locale)} {marginSummary.currency}
          </p>
        </div>

        <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
          <p className="text-xs text-muted-foreground">{t('runwayLabel')}</p>
          <p className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="project-estimated-runway">
            {marginSummary.estimatedRunwayWeeks !== null
              ? t('runwayWeeksValue', {
                  weeks: formatDecimalMoney(marginSummary.estimatedRunwayWeeks, locale, false),
                })
              : t('runwayNotAvailable')}
          </p>
        </div>
      </div>
    </div>
  );
}

function ProjectMilestoneCashLoopBlock({
  billingSummary,
  locale,
  withBorder,
}: {
  billingSummary: ProjectMilestoneBillingSummary;
  locale: 'vi' | 'en';
  withBorder: boolean;
}) {
  const t = useTranslations('projects.budget');
  if (!billingSummary.hasBillableMilestones || billingSummary.currencies.length === 0) return null;

  return (
    <div
      className={cn('space-y-3', withBorder && 'border-t border-border/60 pt-3')}
      data-testid="project-milestone-cash-loop"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {withBorder && <h4 className="text-xs font-semibold text-foreground">{t('milestoneCashLoopTitle')}</h4>}
          <span className="text-xs text-muted-foreground tabular-nums">
            {t('milestoneCashLoopCount', { count: String(billingSummary.totalBillableMilestones) })}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {billingSummary.readyForAcceptanceCount > 0 && (
            <Badge variant="brand" className="text-xs tabular-nums" data-testid="project-cash-loop-ready-badge">
              {t('milestoneCashLoopReadyBadge', { count: String(billingSummary.readyForAcceptanceCount) })}
            </Badge>
          )}
          {billingSummary.overdueCount > 0 && (
            <Badge variant="destructive" className="text-xs tabular-nums" data-testid="project-cash-loop-overdue-badge">
              {t('milestoneCashLoopOverdueBadge', { count: String(billingSummary.overdueCount) })}
            </Badge>
          )}
        </div>
      </div>

      <div className="space-y-2.5">
        {billingSummary.currencies.map((bucket) => {
          const hasGap = money(bucket.cashGapAmount).greaterThan(ZERO);
          const hasAcceptedUnbilled = money(bucket.acceptedUnbilledAmount).greaterThan(ZERO);
          return (
            <div
              key={bucket.currency}
              className="space-y-2"
              data-testid={`project-milestone-cash-loop-currency-${bucket.currency}`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="text-xs font-medium">
                    {bucket.currency}
                  </Badge>
                  {bucket.collectionPct !== null && (
                    <span className="text-muted-foreground tabular-nums" data-testid={`project-cash-loop-pct-${bucket.currency}`}>
                      {t('milestoneCashLoopCollectionPct', { pct: formatPctLocale(bucket.collectionPct, locale) })}
                    </span>
                  )}
                </div>
                {hasAcceptedUnbilled && (
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t('milestoneCashLoopAcceptedUnbilled', {
                      amount: formatDecimalMoney(bucket.acceptedUnbilledAmount, locale),
                      currency: bucket.currency,
                    })}
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                  <p className="text-xs text-muted-foreground">{t('milestoneCashLoopPlanned')}</p>
                  <p
                    className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
                    data-testid={`project-cash-loop-planned-${bucket.currency}`}
                  >
                    {formatDecimalMoney(bucket.plannedBillableAmount, locale)} {bucket.currency}
                  </p>
                </div>

                <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                  <p className="text-xs text-muted-foreground">{t('milestoneCashLoopPendingAcceptance')}</p>
                  <p
                    className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
                    data-testid={`project-cash-loop-pending-${bucket.currency}`}
                  >
                    {formatDecimalMoney(bucket.pendingAcceptanceAmount, locale)} {bucket.currency}
                  </p>
                </div>

                <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                  <p className="text-xs text-muted-foreground">{t('milestoneCashLoopBilled')}</p>
                  <p
                    className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
                    data-testid={`project-cash-loop-billed-${bucket.currency}`}
                  >
                    {formatDecimalMoney(bucket.billedAmount, locale)} {bucket.currency}
                  </p>
                </div>

                <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                  <p className="text-xs text-muted-foreground">{t('milestoneCashLoopCollected')}</p>
                  <p
                    className="mt-0.5 text-sm font-semibold text-foreground tabular-nums"
                    data-testid={`project-cash-loop-collected-${bucket.currency}`}
                  >
                    {formatDecimalMoney(bucket.collectedAmount, locale)} {bucket.currency}
                  </p>
                </div>

                <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                  <p className="text-xs text-muted-foreground">{t('milestoneCashLoopCashGap')}</p>
                  <p
                    className={cn(
                      'mt-0.5 text-sm font-semibold tabular-nums',
                      hasGap ? 'text-warning' : 'text-foreground',
                    )}
                    data-testid={`project-cash-loop-gap-${bucket.currency}`}
                  >
                    {formatDecimalMoney(bucket.cashGapAmount, locale)} {bucket.currency}
                  </p>
                </div>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function ProjectBudgetCard({
  summary,
  marginSummary,
  milestoneBillingSummary,
  canManage = false,
  canViewFinancials = canManage,
  onEdit,
  onOpenVyBrief,
}: {
  summary: ProjectBudgetSummary;
  marginSummary?: ProjectMarginSummary | undefined;
  milestoneBillingSummary?: ProjectMilestoneBillingSummary | undefined;
  canManage?: boolean;
  canViewFinancials?: boolean;
  onEdit?: (() => void) | undefined;
  onOpenVyBrief?: (() => void) | undefined;
}) {
  const t = useTranslations('projects.budget');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const showCashLoop = canViewFinancials && Boolean(milestoneBillingSummary?.hasBillableMilestones);
  const hasOpenAdvance =
    marginSummary !== undefined &&
    (marginSummary.openAdvanceCount ?? 0) > 0 &&
    money(marginSummary.openAdvanceAmount ?? '0').greaterThan(ZERO);
  const showMarginBlock = Boolean(marginSummary && (marginSummary.hasCostData || hasOpenAdvance));
  const showMarginOnly = !summary.hasBudget && (showMarginBlock || showCashLoop);

  if (!summary.hasBudget && !showMarginOnly) return null;

  if (showMarginOnly) {
    return (
      <Card padding="sm" className="space-y-3" data-testid="project-budget-card">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">
            {showMarginBlock ? t('costAndMarginSectionTitle') : t('milestoneCashLoopTitle')}
          </h3>
          <div className="flex flex-wrap items-center gap-2">
            {canManage && onEdit && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onEdit}
                className="min-h-11 text-xs md:min-h-8"
                data-testid="project-budget-edit-btn"
              >
                {t('editBtn')}
              </Button>
            )}
          </div>
        </div>
        {showMarginBlock && marginSummary && (
          <ProjectMarginTelemetryBlock marginSummary={marginSummary} locale={locale} withBorder={false} />
        )}
        {showCashLoop && milestoneBillingSummary && (
          <ProjectMilestoneCashLoopBlock
            billingSummary={milestoneBillingSummary}
            locale={locale}
            withBorder={showMarginBlock}
          />
        )}
      </Card>
    );
  }

  const amountRemaining = summary.remainingAmount !== null ? formatSignedRemaining(summary.remainingAmount, locale) : null;
  const hoursRemaining = summary.remainingHours !== null ? formatSignedRemaining(summary.remainingHours, locale) : null;
  const amountBarWidth = budgetBurnBarWidthPct(summary.burnPct);
  const hoursBarWidth = budgetBurnBarWidthPct(summary.hoursBurnPct);
  const amountBarNum = Number(amountBarWidth);
  const hoursBarNum = Number(hoursBarWidth);

  return (
    <Card padding="sm" className="space-y-3" data-testid="project-budget-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold text-foreground">{t('sectionTitle')}</h3>
          {summary.billingMode !== null && (
            <Badge variant="brand" className="text-xs" data-testid="project-budget-billing-mode">
              {t(`billingModes.${summary.billingMode}`)}
            </Badge>
          )}
          {summary.status !== 'none' && (
            <Badge variant={statusBadgeVariant(summary.status)} className="text-xs" data-testid="project-budget-status-badge">
              {t(statusTranslationKey(summary.status))}
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onOpenVyBrief && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onOpenVyBrief}
              className="min-h-11 text-xs md:min-h-8"
              data-testid="project-budget-vy-brief-btn"
            >
              {t('vyBriefBtn')}
            </Button>
          )}
          {canManage && onEdit && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={onEdit}
              className="min-h-11 text-xs md:min-h-8"
              data-testid="project-budget-edit-btn"
            >
              {t('editBtn')}
            </Button>
          )}
        </div>
      </div>

      {summary.budgetAmount !== null && (
        <div className="space-y-1.5" data-testid="project-budget-amount-section">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
              <p className="text-xs text-muted-foreground">{t('spentLabel')}</p>
              <p className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="project-budget-spent">
                {formatDecimalMoney(summary.spentAmount, locale)} {summary.currency}
              </p>
            </div>
            <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
              <p className="text-xs text-muted-foreground">{t('budgetCapLabel')}</p>
              <p className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="project-budget-cap">
                {formatDecimalMoney(summary.budgetAmount, locale)} {summary.currency}
              </p>
            </div>
            {amountRemaining && (
              <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                <p className="text-xs text-muted-foreground">
                  {amountRemaining.isOver ? t('overBudgetLabel') : t('remainingLabel')}
                </p>
                <p
                  className={cn(
                    'mt-0.5 text-sm font-semibold tabular-nums',
                    amountRemaining.isOver ? 'text-destructive' : 'text-foreground',
                  )}
                  data-testid="project-budget-remaining"
                >
                  {amountRemaining.formatted} {summary.currency}
                </p>
              </div>
            )}
          </div>

          {summary.burnPct !== null && (
            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{t('budgetCapLabel')}</span>
                <span className="font-medium text-foreground tabular-nums" data-testid="project-budget-burn-pct">
                  {t('burnPctLabel', { pct: formatPctLocale(summary.burnPct, locale) })}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={t('progressAriaAmount')}
                aria-valuenow={Math.round(amountBarNum)}
                aria-valuemin={0}
                aria-valuemax={100}
                className="h-2 w-full overflow-hidden rounded-full bg-muted"
                data-testid="project-budget-amount-bar"
              >
                <div
                  className={cn('h-full rounded-full transition-all', budgetBurnBarTone(summary.burnPct, summary.status))}
                  style={{ width: `${amountBarWidth}%` }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {summary.budgetHours !== null && (
        <div className="space-y-1.5" data-testid="project-budget-hours-section">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="text-muted-foreground">{t('hoursProgressLabel')}</span>
            <span className="font-medium text-foreground tabular-nums" data-testid="project-budget-hours-value">
              {t('hoursValue', {
                used: formatDecimalHours(summary.hoursUsed, locale),
                budget: formatDecimalHours(summary.budgetHours, locale),
              })}
              {summary.hoursBurnPct !== null && (
                <>
                  {' · '}
                  {t('burnPctLabel', { pct: formatPctLocale(summary.hoursBurnPct, locale) })}
                </>
              )}
              {hoursRemaining && hoursRemaining.isOver && (
                <>
                  {' · '}
                  <span className="text-destructive">
                    {t('overBudgetLabel')} {hoursRemaining.formatted} h
                  </span>
                </>
              )}
            </span>
          </div>
          {summary.hoursBurnPct !== null && (
            <div
              role="progressbar"
              aria-label={t('progressAriaHours')}
              aria-valuenow={Math.round(hoursBarNum)}
              aria-valuemin={0}
              aria-valuemax={100}
              className="h-2 w-full overflow-hidden rounded-full bg-muted"
              data-testid="project-budget-hours-bar"
            >
              <div
                className={cn('h-full rounded-full transition-all', budgetBurnBarTone(summary.hoursBurnPct, summary.status))}
                style={{ width: `${hoursBarWidth}%` }}
              />
            </div>
          )}
        </div>
      )}

      {summary.budgetAmount === null && summary.budgetHours === null && (
        <p className="text-xs text-muted-foreground tabular-nums">
          {t('hoursUsedOnly', { used: formatDecimalHours(summary.hoursUsed, locale) })}
        </p>
      )}

      {money(summary.unbilledAmount).greaterThan(ZERO) && (
        <p className="text-xs text-muted-foreground tabular-nums">
          {t('unbilledNote', {
            amount: formatDecimalMoney(summary.unbilledAmount, locale),
            currency: summary.currency,
          })}
        </p>
      )}

      {showMarginBlock && marginSummary && (
        <ProjectMarginTelemetryBlock marginSummary={marginSummary} locale={locale} withBorder />
      )}

      {showCashLoop && milestoneBillingSummary && (
        <ProjectMilestoneCashLoopBlock billingSummary={milestoneBillingSummary} locale={locale} withBorder />
      )}
    </Card>
  );
}

export function ProjectBudgetFields({
  idPrefix,
  draft,
  disabled,
  amountError,
  hoursError,
  costRateError = false,
  onChange,
}: {
  idPrefix: string;
  draft: ProjectBudgetDraft;
  disabled: boolean;
  amountError: boolean;
  hoursError: boolean;
  costRateError?: boolean | undefined;
  onChange: (next: ProjectBudgetDraft) => void;
}) {
  const t = useTranslations('projects.budget');

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-billing-mode`} className="text-xs">
          {t('billingModeLabel')}
        </Label>
        <NativeSelect
          id={`${idPrefix}-billing-mode`}
          className="w-full text-xs [&>select]:min-h-11"
          disabled={disabled}
          value={draft.billingMode}
          onChange={(e) => onChange({ ...draft, billingMode: e.target.value as '' | ProjectBillingMode })}
          data-testid="project-budget-billing-mode-select"
        >
          <NativeSelectOption value="">{t('billingModeUnset')}</NativeSelectOption>
          {PROJECT_BILLING_MODES.map((mode) => (
            <NativeSelectOption key={mode} value={mode}>
              {t(`billingModes.${mode}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-currency`} className="text-xs">
          {t('currencyLabel')}
        </Label>
        <NativeSelect
          id={`${idPrefix}-currency`}
          className="w-full text-xs [&>select]:min-h-11"
          disabled={disabled}
          value={draft.budgetCurrency}
          onChange={(e) => onChange({ ...draft, budgetCurrency: e.target.value as ProjectBudgetCurrency })}
          data-testid="project-budget-currency-select"
        >
          {PROJECT_BUDGET_CURRENCIES.map((code) => (
            <NativeSelectOption key={code} value={code}>
              {code}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-amount`} className="text-xs">
          {t('budgetAmountLabel')}
        </Label>
        <Input
          id={`${idPrefix}-amount`}
          type="text"
          inputMode="decimal"
          disabled={disabled}
          placeholder={t('budgetAmountPlaceholder')}
          value={draft.budgetAmount}
          aria-invalid={amountError}
          className="min-h-11 tabular-nums"
          onChange={(e) => onChange({ ...draft, budgetAmount: e.target.value })}
          data-testid="project-budget-amount-input"
        />
        {amountError && <p className="text-xs text-destructive">{t('invalidAmountError')}</p>}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={`${idPrefix}-hours`} className="text-xs">
          {t('budgetHoursLabel')}
        </Label>
        <Input
          id={`${idPrefix}-hours`}
          type="text"
          inputMode="decimal"
          disabled={disabled}
          placeholder={t('budgetHoursPlaceholder')}
          value={draft.budgetHours}
          aria-invalid={hoursError}
          className="min-h-11 tabular-nums"
          onChange={(e) => onChange({ ...draft, budgetHours: e.target.value })}
          data-testid="project-budget-hours-input"
        />
        {hoursError && <p className="text-xs text-destructive">{t('invalidHoursError')}</p>}
      </div>

      <div className="space-y-1.5 sm:col-span-2">
        <Label htmlFor={`${idPrefix}-default-cost-rate`} className="text-xs">
          {t('defaultCostRateLabel')} ({draft.budgetCurrency})
        </Label>
        <Input
          id={`${idPrefix}-default-cost-rate`}
          type="text"
          inputMode="decimal"
          disabled={disabled}
          placeholder={t('defaultCostRatePlaceholder')}
          value={draft.defaultHourlyCostRate ?? ''}
          aria-invalid={costRateError}
          aria-describedby={costRateError ? `${idPrefix}-cost-rate-error` : undefined}
          className="min-h-11 tabular-nums"
          onChange={(e) => onChange({ ...draft, defaultHourlyCostRate: e.target.value })}
          data-testid="project-budget-cost-rate-input"
        />
        <p className="text-xs text-muted-foreground">{t('defaultCostRateHint')}</p>
        {costRateError && (
          <p id={`${idPrefix}-cost-rate-error`} className="text-xs text-destructive">
            {t('invalidCostRateError')}
          </p>
        )}
      </div>
    </div>
  );
}

function draftFromSummary(
  summary: ProjectBudgetSummary | undefined,
  defaultHourlyCostRate?: string | null,
): ProjectBudgetDraft {
  return {
    billingMode: summary?.billingMode ?? '',
    budgetCurrency: summary?.currency ?? 'VND',
    budgetAmount: summary?.budgetAmount ?? '',
    budgetHours: summary?.budgetHours ?? '',
    defaultHourlyCostRate: defaultHourlyCostRate ?? '',
  };
}

/**
 * Time-tab budget section: shows ProjectBudgetCard when configured, or a minimal collapsible
 * "Set budget" trigger for managers when unset (zero extra chrome for projects without budgets).
 */
export function ProjectBudgetSection({
  projectId,
  slug,
  project,
  completedTasks,
  timeZone,
  summary,
  marginSummary,
  milestoneBillingSummary,
  defaultHourlyCostRate,
  canManage,
  canViewFinancials = canManage,
}: {
  projectId: string;
  slug?: string | undefined;
  project?: MilestoneBillingDrawerProject | undefined;
  completedTasks?: readonly ProjectAcceptanceCompletedTask[] | undefined;
  timeZone?: string | undefined;
  summary: ProjectBudgetSummary | undefined;
  marginSummary?: ProjectMarginSummary | undefined;
  milestoneBillingSummary?: ProjectMilestoneBillingSummary | undefined;
  defaultHourlyCostRate?: string | null | undefined;
  canManage: boolean;
  canViewFinancials?: boolean;
}) {
  const t = useTranslations('projects.budget');
  const idPrefix = useId();
  const resolvedDefaultCostRate = defaultHourlyCostRate ?? marginSummary?.defaultHourlyCostRate ?? null;
  const [editing, setEditing] = useState(false);
  const [briefOpen, setBriefOpen] = useState(false);
  const [draft, setDraft] = useState<ProjectBudgetDraft>(() => draftFromSummary(summary, resolvedDefaultCostRate));
  const [amountError, setAmountError] = useState(false);
  const [hoursError, setHoursError] = useState(false);
  const [costRateError, setCostRateError] = useState(false);

  const updateBudget = useMutation(
    orpc.projects.update.mutationOptions({
      onSuccess: () => {
        setEditing(false);
        void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      },
    }),
  );

  const openEditor = () => {
    setDraft(draftFromSummary(summary, resolvedDefaultCostRate));
    setAmountError(false);
    setHoursError(false);
    setCostRateError(false);
    updateBudget.reset();
    setEditing(true);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canManage || updateBudget.isPending) return;
    const validAmount = isValidBudgetAmountInput(draft.budgetAmount);
    const validHours = isValidBudgetHoursInput(draft.budgetHours);
    const validCostRate = isValidBudgetCostRateInput(draft.defaultHourlyCostRate ?? '');
    setAmountError(!validAmount);
    setHoursError(!validHours);
    setCostRateError(!validCostRate);
    if (!validAmount || !validHours || !validCostRate) return;

    const costTrimmed = (draft.defaultHourlyCostRate ?? '').trim();
    updateBudget.mutate({
      projectId,
      billingMode: draft.billingMode === '' ? null : draft.billingMode,
      budgetCurrency: draft.budgetCurrency,
      budgetAmount: draft.budgetAmount.trim() === '' ? null : draft.budgetAmount.trim(),
      budgetHours: draft.budgetHours.trim() === '' ? null : draft.budgetHours.trim(),
      defaultHourlyCostRate: costTrimmed === '' ? null : costTrimmed,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleClear = () => {
    if (!canManage || updateBudget.isPending) return;
    updateBudget.mutate({
      projectId,
      billingMode: null,
      budgetAmount: null,
      budgetHours: null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  if (editing && canManage) {
    return (
      <Card padding="sm" className="space-y-3" data-testid="project-budget-editor">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold text-foreground">{t('sectionTitle')}</h3>
          <p className="text-xs text-muted-foreground">{t('optionalHint')}</p>
        </div>
        {updateBudget.error && <ErrorText>{errorMessage(updateBudget.error)}</ErrorText>}
        <form onSubmit={handleSubmit} noValidate className="space-y-3">
          <ProjectBudgetFields
            idPrefix={idPrefix}
            draft={draft}
            disabled={updateBudget.isPending}
            amountError={amountError}
            hoursError={hoursError}
            costRateError={costRateError}
            onChange={(next) => {
              setDraft(next);
              if (amountError && isValidBudgetAmountInput(next.budgetAmount)) setAmountError(false);
              if (hoursError && isValidBudgetHoursInput(next.budgetHours)) setHoursError(false);
              if (costRateError && isValidBudgetCostRateInput(next.defaultHourlyCostRate ?? '')) {
                setCostRateError(false);
              }
            }}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" loading={updateBudget.isPending} className="min-h-11" data-testid="project-budget-save-btn">
                {t('saveBtn')}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={updateBudget.isPending}
                onClick={() => setEditing(false)}
                className="min-h-11"
              >
                {t('cancelBtn')}
              </Button>
            </div>
            {summary?.hasBudget && (
              <Button
                type="button"
                variant="ghost"
                disabled={updateBudget.isPending}
                onClick={handleClear}
                className="min-h-11 text-xs text-destructive"
                data-testid="project-budget-clear-btn"
              >
                {t('clearBtn')}
              </Button>
            )}
          </div>
        </form>
      </Card>
    );
  }

  if (summary && (summary.hasBudget || marginSummary?.hasCostData || (canViewFinancials && milestoneBillingSummary?.hasBillableMilestones))) {
    return (
      <div className="space-y-3">
        <ProjectBudgetCard
          summary={summary}
          marginSummary={marginSummary}
          milestoneBillingSummary={milestoneBillingSummary}
          canManage={canManage}
          canViewFinancials={canViewFinancials}
          onEdit={canManage ? openEditor : undefined}
          onOpenVyBrief={summary.hasBudget ? () => setBriefOpen(true) : undefined}
        />
        {summary.hasBudget && summary.billingMode === 'retainer' && (
          <Suspense fallback={<ListSkeleton rows={2} />}>
            <LazyProjectRetainerPanel
              projectId={projectId}
              slug={slug}
              project={project}
              completedTasks={completedTasks}
              canManage={canManage}
            />
            <LazyProjectRetainerRolloverCard projectId={projectId} timeZone={timeZone} />
          </Suspense>
        )}
        {briefOpen && (
          <Suspense fallback={null}>
            <LazyProjectBudgetHealthBriefDialog
              open={briefOpen}
              onOpenChange={setBriefOpen}
              slug={slug}
              projectId={projectId}
              timeZone={timeZone}
            />
          </Suspense>
        )}
      </div>
    );
  }

  if (!canManage) return null;

  return (
    <div className="flex justify-end">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        onClick={openEditor}
        className="min-h-11 text-xs text-muted-foreground hover:text-foreground md:min-h-8"
        data-testid="project-budget-configure-btn"
      >
        {t('configureBtn')}
      </Button>
    </div>
  );
}
