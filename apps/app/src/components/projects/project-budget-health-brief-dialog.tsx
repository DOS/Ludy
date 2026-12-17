// SPDX-License-Identifier: AGPL-3.0-only
// @Vy Budget & Scope-Creep Risk Brief modal (Wave 17B Slice 3, Refs #8348, Refs #8338).
// Shows deterministic burn/scope-creep metrics, 3-sentence Vietnamese/English brief (with Vy AI vs deterministic badge),
// editable change-order / invoice line suggestion with 1-click Copy (role="status") and optional draft invoice link.
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  DEFAULT_TIME_ZONE,
  PROJECT_RETAINER_ROLLOVER_MONTHS_DEFAULT,
  type ProjectBudgetHealthAiState,
  type ProjectBudgetHealthRiskStatus,
  type ProjectBudgetScopeCreepReason,
  type ProjectMarginStatus,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { useEffect, useId, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, RowsSkeleton } from '../ui.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';
import { buildSalesInvoiceTimeHandoffSearch } from '../../lib/project-acceptance-pdf.ts';
import { formatDecimalMoney, formatSignedDecimalMoney } from '../../lib/projects-time.ts';
import { cn } from '@ludy/ui/lib/utils';

const ZERO = new Decimal(0);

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

function riskBadgeVariant(status: ProjectBudgetHealthRiskStatus): 'success' | 'warning' | 'destructive' {
  if (status === 'over_budget') return 'destructive';
  if (status === 'watch') return 'warning';
  return 'success';
}

function riskLabelKey(status: ProjectBudgetHealthRiskStatus): 'vyRiskHealthy' | 'vyRiskWatch' | 'vyRiskOverBudget' {
  if (status === 'over_budget') return 'vyRiskOverBudget';
  if (status === 'watch') return 'vyRiskWatch';
  return 'vyRiskHealthy';
}

function reasonLabelKey(
  reason: ProjectBudgetScopeCreepReason,
): 'vyReasonNonBillable' | 'vyReasonBurn' | 'vyReasonOverdue' | 'vyReasonRetainerOverage' {
  if (reason === 'non_billable_ratio_high') return 'vyReasonNonBillable';
  if (reason === 'budget_burn_high') return 'vyReasonBurn';
  if (reason === 'retainer_overage') return 'vyReasonRetainerOverage';
  return 'vyReasonOverdue';
}

function aiStateHintKey(
  state: ProjectBudgetHealthAiState,
):
  | 'vyStatePaused'
  | 'vyStateBudget'
  | 'vyStateOff'
  | 'vyStateBusy'
  | 'vyStateForbidden'
  | 'vyStateRefused'
  | 'vyStateFailed'
  | null {
  if (state === 'used') return null;
  if (state === 'paused') return 'vyStatePaused';
  if (state === 'budget') return 'vyStateBudget';
  if (state === 'off') return 'vyStateOff';
  if (state === 'busy') return 'vyStateBusy';
  if (state === 'forbidden') return 'vyStateForbidden';
  if (state === 'refused') return 'vyStateRefused';
  return 'vyStateFailed';
}

export interface ProjectBudgetHealthBriefDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug?: string | undefined;
  projectId: string;
  timeZone?: string | undefined;
}

export function ProjectBudgetHealthBriefDialog({
  open,
  onOpenChange,
  slug,
  projectId,
  timeZone = DEFAULT_TIME_ZONE,
}: ProjectBudgetHealthBriefDialogProps) {
  const t = useTranslations('projects.budget');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const navigate = useNavigate();
  const suggestionId = useId();
  useModulesVersion();
  const financeInstalled = installedModules().includes('finance');

  const [suggestionDraft, setSuggestionDraft] = useState<string | null>(null);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');

  const briefQuery = useQuery({
    ...orpc.projects.budgetHealthBrief.queryOptions({
      input: {
        projectId,
        months: PROJECT_RETAINER_ROLLOVER_MONTHS_DEFAULT,
        timeZone,
        language: locale,
      },
    }),
    enabled: open,
  });

  useEffect(() => {
    if (!open) return;
    setSuggestionDraft(null);
    setCopyStatus('idle');
  }, [open, projectId, slug]);

  const brief = briefQuery.data;
  const suggestionText = suggestionDraft ?? brief?.draftSuggestion ?? '';
  const stateHintKey = brief ? aiStateHintKey(brief.aiState) : null;

  const primaryBurnText = brief
    ? brief.metrics.burnPct !== null
      ? `${formatDecimalMoney(brief.metrics.burnPct, locale, false)}%`
      : brief.metrics.hoursBurnPct !== null
        ? `${formatDecimalMoney(brief.metrics.hoursBurnPct, locale, false)}%`
        : t('vyMetricUnset')
    : t('vyMetricUnset');

  const handleCopy = async () => {
    const text = suggestionText.trim();
    if (!text) return;
    if (!navigator.clipboard?.writeText) {
      setCopyStatus('failed');
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('failed');
    }
  };

  const handleOpenDraftInvoice = () => {
    if (!brief || !financeInstalled || !slug) return;
    const unbilledDec = money(brief.metrics.unbilledAmount);
    const hasUnbilled = unbilledDec.greaterThan(ZERO);
    const search = buildSalesInvoiceTimeHandoffSearch({
      description: suggestionText.trim() || brief.projectName,
      reference: brief.suggestedInvoiceRef ?? `PROJ-${brief.projectId.replace(/-/g, '').slice(0, 8).toUpperCase()}`,
      ...(hasUnbilled
        ? {
            quantity: '1',
            unit: locale === 'en' ? 'batch' : 'gói',
            unitPrice: unbilledDec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
          }
        : {}),
      partyId: brief.clientPartyId,
    });
    onOpenChange(false);
    void navigate({
      to: '/$slug/sales-invoices',
      params: { slug },
      search,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-xl"
        data-testid="project-budget-health-brief-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('vyBriefTitle')}</DialogTitle>
          <DialogDescription>{t('vyBriefDesc')}</DialogDescription>
        </DialogHeader>

        {briefQuery.isPending && !brief ? (
          <RowsSkeleton rows={4} />
        ) : briefQuery.error ? (
          <ErrorText>{errorMessage(briefQuery.error)}</ErrorText>
        ) : brief ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <Badge variant={riskBadgeVariant(brief.riskStatus)} className="text-xs" data-testid="vy-budget-risk-badge">
                {t(riskLabelKey(brief.riskStatus))}
              </Badge>
              <Badge
                variant={brief.usedAi ? 'brand' : 'outline'}
                className="text-xs"
                data-testid="vy-budget-source-badge"
              >
                {brief.usedAi ? t('vyBadgeAi') : t('vyBadgeDeterministic')}
              </Badge>
            </div>

            {stateHintKey && (
              <p className="text-xs text-muted-foreground" data-testid="vy-budget-state-hint">
                {t(stateHintKey)}
              </p>
            )}

            <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-4" data-testid="vy-budget-metrics-grid">
              <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                <dt className="text-xs text-muted-foreground">{t('vyMetricBurn')}</dt>
                <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">{primaryBurnText}</dd>
              </div>
              <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                <dt className="text-xs text-muted-foreground">{t('vyMetricNonBillable')}</dt>
                <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                  {formatDecimalMoney(brief.metrics.nonBillableRatioPct, locale, false)}%
                </dd>
              </div>
              <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                <dt className="text-xs text-muted-foreground">{t('vyMetricUnbilled')}</dt>
                <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                  {formatDecimalMoney(brief.metrics.unbilledAmount, locale)} {brief.metrics.currency}
                </dd>
              </div>
              <div className="rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                <dt className="text-xs text-muted-foreground">{t('vyMetricOverdue')}</dt>
                <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums">
                  {t('vyMetricOverdueValue', { count: String(brief.metrics.overdueTaskCount) })}
                </dd>
              </div>
            </dl>

            {brief.metrics.totalActualCostAmount !== undefined && (
              <div className="space-y-2 rounded-lg border border-border/60 bg-muted/10 p-3" data-testid="vy-budget-margin-section">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-foreground">{t('marginSectionTitle')}</h3>
                  {brief.metrics.marginStatus && brief.metrics.marginStatus !== 'none' && (
                    <Badge
                      variant={marginBadgeVariant(brief.metrics.marginStatus)}
                      className="text-xs"
                      data-testid="vy-budget-margin-status-badge"
                    >
                      {t(marginLabelKey(brief.metrics.marginStatus))}
                    </Badge>
                  )}
                </div>
                <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-4" data-testid="vy-budget-margin-grid">
                  <div className="rounded-lg border border-border/60 bg-card px-3 py-2">
                    <dt className="text-xs text-muted-foreground">{t('vyMetricLaborCost')}</dt>
                    <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="vy-brief-labor-cost">
                      {formatDecimalMoney(brief.metrics.laborCostAmount ?? '0', locale)} {brief.metrics.currency}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-border/60 bg-card px-3 py-2">
                    <dt className="text-xs text-muted-foreground">{t('vyMetricExpenses')}</dt>
                    <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="vy-brief-expenses">
                      {formatDecimalMoney(brief.metrics.expenseTotalAmount ?? '0', locale)} {brief.metrics.currency}
                    </dd>
                  </div>
                  <div className="rounded-lg border border-border/60 bg-card px-3 py-2">
                    <dt className="text-xs text-muted-foreground">{t('vyMetricGrossMargin')}</dt>
                    <dd
                      className={cn(
                        'mt-0.5 text-sm font-semibold tabular-nums',
                        brief.metrics.marginStatus === 'negative'
                          ? 'text-destructive'
                          : brief.metrics.marginStatus === 'thin'
                            ? 'text-warning'
                            : 'text-foreground',
                      )}
                      data-testid="vy-brief-gross-margin"
                    >
                      {brief.metrics.grossMarginAmount !== null && brief.metrics.grossMarginAmount !== undefined
                        ? `${formatSignedDecimalMoney(brief.metrics.grossMarginAmount, locale)} ${brief.metrics.currency}`
                        : t('vyMetricUnset')}
                    </dd>
                    {brief.metrics.grossMarginPct !== null && brief.metrics.grossMarginPct !== undefined && (
                      <dd
                        className={cn(
                          'mt-0.5 text-xs tabular-nums',
                          brief.metrics.marginStatus === 'negative'
                            ? 'text-destructive'
                            : brief.metrics.marginStatus === 'thin'
                              ? 'text-warning'
                              : 'text-muted-foreground',
                        )}
                        data-testid="vy-brief-gross-margin-pct"
                      >
                        {formatSignedDecimalMoney(brief.metrics.grossMarginPct, locale, false)}%
                      </dd>
                    )}
                  </div>
                  <div className="rounded-lg border border-border/60 bg-card px-3 py-2">
                    <dt className="text-xs text-muted-foreground">{t('vyMetricRunway')}</dt>
                    <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums" data-testid="vy-brief-runway">
                      {brief.metrics.estimatedRunwayWeeks !== null && brief.metrics.estimatedRunwayWeeks !== undefined
                        ? t('runwayWeeksValue', {
                            weeks: formatDecimalMoney(brief.metrics.estimatedRunwayWeeks, locale, false),
                          })
                        : t('runwayNotAvailable')}
                    </dd>
                    {brief.metrics.weeklyBurnRateAmount !== undefined && (
                      <dd className="mt-0.5 text-xs text-muted-foreground tabular-nums" data-testid="vy-brief-weekly-burn">
                        {t('vyWeeklyBurnValue', {
                          amount: formatDecimalMoney(brief.metrics.weeklyBurnRateAmount, locale),
                          currency: brief.metrics.currency,
                        })}
                      </dd>
                    )}
                  </div>
                </dl>
              </div>
            )}

            {brief.metrics.scopeCreepSignal && brief.metrics.scopeCreepReasons.length > 0 && (
              <Alert className="border-warning/40 bg-warning/10" data-testid="vy-budget-scope-creep-alert">
                <AlertDescription className="space-y-1 text-xs text-foreground">
                  <p className="font-medium">{t('vyScopeCreepTitle')}</p>
                  <ul className="list-disc space-y-0.5 pl-4">
                    {brief.metrics.scopeCreepReasons.map((reason) => (
                      <li key={reason}>{t(reasonLabelKey(reason))}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

            <div className="space-y-2 rounded-lg border border-border/60 bg-card p-3">
              <h3 className="text-xs font-semibold text-foreground">{t('vySummaryHeading')}</h3>
              <ul className="list-disc space-y-1.5 pl-4 text-xs leading-relaxed text-foreground" data-testid="vy-budget-summary-bullets">
                {brief.summaryBullets.map((bullet, idx) => (
                  <li key={idx}>{bullet}</li>
                ))}
              </ul>
            </div>

            {brief.draftSuggestion !== null && (
              <div className="space-y-2" data-testid="vy-budget-suggestion-section">
                <div className="space-y-0.5">
                  <Label htmlFor={suggestionId} className="text-xs font-semibold">
                    {t('vySuggestionHeading')}
                  </Label>
                  <p className="text-xs text-muted-foreground">{t('vySuggestionHint')}</p>
                </div>
                <Textarea
                  id={suggestionId}
                  rows={3}
                  value={suggestionText}
                  onChange={(e) => {
                    setSuggestionDraft(e.target.value);
                    if (copyStatus !== 'idle') setCopyStatus('idle');
                  }}
                  className="text-xs"
                  data-testid="vy-budget-suggestion-textarea"
                />
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 text-xs"
                    disabled={suggestionText.trim() === ''}
                    onClick={() => void handleCopy()}
                    data-testid="vy-budget-copy-btn"
                  >
                    {t('vyCopyBtn')}
                  </Button>
                  {financeInstalled && slug && (
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11 text-xs"
                      onClick={handleOpenDraftInvoice}
                      data-testid="vy-budget-open-draft-invoice-btn"
                    >
                      {t('vyOpenDraftInvoiceBtn')}
                    </Button>
                  )}
                  <span role="status" className="text-xs text-muted-foreground" data-testid="vy-budget-copy-status">
                    {copyStatus === 'copied'
                      ? t('vyCopiedStatus')
                      : copyStatus === 'failed'
                        ? t('vyCopyFailedStatus')
                        : ''}
                  </span>
                </div>
              </div>
            )}

            <p className="text-xs text-muted-foreground">{t('vyHumanApprovalNote')}</p>
          </div>
        ) : null}

        <DialogFooter className="gap-2 sm:gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11 text-xs"
            loading={briefQuery.isFetching}
            onClick={() => void briefQuery.refetch()}
            data-testid="vy-budget-refresh-btn"
          >
            {t('vyRefreshBtn')}
          </Button>
          <Button type="button" className="min-h-11 text-xs" onClick={() => onOpenChange(false)}>
            {common('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
