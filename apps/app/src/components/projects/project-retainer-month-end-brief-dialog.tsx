// SPDX-License-Identifier: AGPL-3.0-only
// Wave 35D Slice 3 (#10898): Actionable @Vy Month-End Retainer Health & Collection Risk Brief dialog.
// Strictly Vy (gm) persona only, lazy-mounted, cross-org & cache-epoch guarded, per-currency separated
// figures using MoneyText, 100% deterministic AI-off fallback, >= 44px mobile touch targets, focusable
// scroll region, and explicit human confirmation before executing any S1 batch command (never auto-posting).
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  isGlobalPack,
  vietnamToday,
  type ProjectMilestoneVatRate,
  type ProjectRetainerBatchRolloverTarget,
  type ProjectRetainerBriefRecommendedAction,
  type ProjectRetainerMonthEndBriefAiState,
  type ProjectRetainerMonthEndBriefBottleneckKind,
  type ProjectRetainerMonthEndBriefResult,
  type ProjectRetainerMonthEndBriefRiskCategoryKind,
} from '@ludy/kernel-contract';
import { defaultSalesVatRate, reducedRateApplies } from '@ludy/l10n-vn';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { setPendingProjectView } from '../../lib/project-nav-prefs.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { formatPercentDisplay, formatProfitabilityMoney } from '../../lib/project-profitability.ts';
import { projectVatRateOptions } from '../../lib/projects.ts';
import { formatDecimalHours } from '../../lib/projects-time.ts';
import { ErrorText, ListSkeleton, MoneyText } from '../ui.tsx';

export interface ProjectRetainerMonthEndBriefDialogProps {
  slug: string;
  billingMonth: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialBrief?: ProjectRetainerMonthEndBriefResult | null | undefined;
}

export interface ProjectRetainerMonthEndBriefTriggerProps {
  slug: string;
  billingMonth: string;
  disabled?: boolean | undefined;
}

type BriefStateNoticeKey =
  | 'stateOff'
  | 'statePaused'
  | 'stateForbidden'
  | 'stateBudgetExhausted'
  | 'stateBusy'
  | 'stateFailed'
  | 'stateEmpty';

function briefStateNoticeKey(state: ProjectRetainerMonthEndBriefAiState): BriefStateNoticeKey | null {
  switch (state) {
    case 'off':
      return 'stateOff';
    case 'paused':
      return 'statePaused';
    case 'forbidden':
      return 'stateForbidden';
    case 'budget_exhausted':
      return 'stateBudgetExhausted';
    case 'busy':
      return 'stateBusy';
    case 'failed':
      return 'stateFailed';
    case 'empty':
      return 'stateEmpty';
    default:
      return null;
  }
}

function riskCategoryVariant(
  category: ProjectRetainerMonthEndBriefRiskCategoryKind,
): 'destructive' | 'warning' | 'brand' {
  switch (category) {
    case 'over_serviced':
      return 'destructive';
    case 'under_utilized_churn':
      return 'warning';
    case 'collection_bottleneck':
      return 'brand';
  }
}

function bottleneckKindVariant(
  kind: ProjectRetainerMonthEndBriefBottleneckKind,
): 'destructive' | 'warning' | 'secondary' | 'outline' {
  switch (kind) {
    case 'billing_overdue':
      return 'destructive';
    case 'accepted_unbilled':
      return 'warning';
    case 'unmaterialized_cycle':
      return 'secondary';
    case 'high_30d_unbilled':
      return 'outline';
  }
}

function isWriteActionKind(
  kind: ProjectRetainerBriefRecommendedAction['kind'],
): kind is 'propose_billing' | 'rollover_cycle' | 'spawn_sop' {
  return kind === 'propose_billing' || kind === 'rollover_cycle' || kind === 'spawn_sop';
}

function resolveDefaultVatRate(
  action: ProjectRetainerBriefRecommendedAction,
  brief: ProjectRetainerMonthEndBriefResult | null,
  fallbackDate: string,
): ProjectMilestoneVatRate {
  if (action.defaultVatRate) return action.defaultVatRate;
  if (brief) {
    if (action.milestoneId) {
      const byMilestone = brief.collectionBottlenecks.find(
        (b) => b.milestoneId === action.milestoneId && b.defaultVatRate,
      );
      if (byMilestone?.defaultVatRate) return byMilestone.defaultVatRate;
    }
    const byProject = brief.collectionBottlenecks.find(
      (b) => b.projectId === action.projectId && b.defaultVatRate,
    );
    if (byProject?.defaultVatRate) return byProject.defaultVatRate;
  }
  return defaultSalesVatRate(fallbackDate);
}

function resolveRolloverTarget(
  action: ProjectRetainerBriefRecommendedAction,
  brief: ProjectRetainerMonthEndBriefResult,
): ProjectRetainerBatchRolloverTarget {
  if (action.rolloverTarget) return action.rolloverTarget;
  const snapshotTarget = brief.rolloverTargetByProject?.[action.projectId];
  if (snapshotTarget) return snapshotTarget;
  const hasUnmaterializedCurrent = brief.collectionBottlenecks.some(
    (b) => b.projectId === action.projectId && !b.milestoneMaterialized,
  );
  return hasUnmaterializedCurrent ? 'current_month' : 'next_month';
}

function ProjectRetainerMonthEndBriefDialogContent({
  slug,
  billingMonth,
  open,
  onOpenChange,
  initialBrief = null,
}: ProjectRetainerMonthEndBriefDialogProps) {
  const t = useTranslations('projectRetainerOps.brief');
  const tc = useTranslations('common');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';

  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const activeMonthRef = useRef(billingMonth);
  activeMonthRef.current = billingMonth;
  const prevKeyRef = useRef(`${slug}:${billingMonth}`);
  const requestSeqRef = useRef(0);
  const hasFetchedOnOpenRef = useRef(false);

  const vatSelectId = useId();
  const todayVn = vietnamToday();
  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    retry: false,
    staleTime: 60_000,
  });
  const orgLocalizationPack =
    orgQuery.data?.slug === slug ? orgQuery.data.localizationPack : undefined;
  const isGlobalOrg = isGlobalPack(orgLocalizationPack);

  const [brief, setBrief] = useState<ProjectRetainerMonthEndBriefResult | null>(initialBrief);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pendingAction, setPendingAction] =
    useState<ProjectRetainerBriefRecommendedAction | null>(null);
  const [selectedVatRate, setSelectedVatRate] = useState<ProjectMilestoneVatRate>(() =>
    defaultSalesVatRate(todayVn),
  );
  const selectedVatRateOptions = projectVatRateOptions(todayVn, selectedVatRate, orgLocalizationPack);
  const selectedVatExpired =
    !isGlobalOrg && selectedVatRate === '8%' && !reducedRateApplies(todayVn);
  const [actionFeedback, setActionFeedback] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const fetchMutation = useMutation(
    orpc.projects.retainer.monthEndBrief.mutationOptions({
      onMutate: () => {
        const seq = requestSeqRef.current + 1;
        requestSeqRef.current = seq;
        return {
          seq,
          originOrg: captureCurrentOrg(),
          originEpoch: getCacheEpoch(queryClient),
          originSlug: activeSlugRef.current,
          originMonth: activeMonthRef.current,
        };
      },
      onSuccess: (result, _vars, context) => {
        if (
          !context ||
          context.seq !== requestSeqRef.current ||
          context.originSlug !== activeSlugRef.current ||
          context.originMonth !== activeMonthRef.current ||
          !isSameOrgContext(context.originOrg) ||
          getCacheEpoch(queryClient) !== context.originEpoch
        ) {
          return;
        }
        setLoadError(null);
        setBrief(result);
      },
      onError: (err, _vars, context) => {
        if (
          !context ||
          context.seq !== requestSeqRef.current ||
          context.originSlug !== activeSlugRef.current ||
          context.originMonth !== activeMonthRef.current ||
          !isSameOrgContext(context.originOrg) ||
          getCacheEpoch(queryClient) !== context.originEpoch
        ) {
          return;
        }
        setLoadError(errorMessage(err));
      },
    }),
  );

  const invalidateAfterWrite = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.projects.retainer.monthEndConsole.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.projects.retainer.getStatus.key() }),
      queryClient.invalidateQueries({
        queryKey: orpc.projects.cashForecast.upcomingInflows.key(),
      }),
      queryClient.invalidateQueries({ queryKey: orpc.projects.list.key() }),
    ]);
  };

  const billingMutation = useMutation(
    orpc.projects.retainer.batchRequestBillingProposals.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: async (result, _vars, context) => {
        if (
          !isSameOrgContext(context?.originOrg) ||
          getCacheEpoch(queryClient) !== context?.originEpoch
        ) {
          return;
        }
        await invalidateAfterWrite();
        if (
          !isSameOrgContext(context?.originOrg) ||
          getCacheEpoch(queryClient) !== context?.originEpoch
        ) {
          return;
        }
        setPendingAction(null);
        setSelectedVatRate(defaultSalesVatRate(vietnamToday()));
        setActionError(null);
        setActionFeedback(
          t('actionSuccessBilling', {
            created: String(result.createdCount),
            already: String(result.alreadyProposedCount + result.alreadyInvoicedCount),
          }),
        );
      },
      onError: (err, _vars, context) => {
        if (
          !isSameOrgContext(context?.originOrg) ||
          getCacheEpoch(queryClient) !== context?.originEpoch
        ) {
          return;
        }
        setActionError(errorMessage(err));
      },
    }),
  );

  const rolloverMutation = useMutation(
    orpc.projects.retainer.batchMonthEndRollover.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: async (result, _vars, context) => {
        if (
          !isSameOrgContext(context?.originOrg) ||
          getCacheEpoch(queryClient) !== context?.originEpoch
        ) {
          return;
        }
        await invalidateAfterWrite();
        if (
          !isSameOrgContext(context?.originOrg) ||
          getCacheEpoch(queryClient) !== context?.originEpoch
        ) {
          return;
        }
        setPendingAction(null);
        setActionError(null);
        setActionFeedback(
          t('actionSuccessRollover', {
            created: String(result.createdCount),
            already: String(result.alreadyMaterializedCount),
          }),
        );
      },
      onError: (err, _vars, context) => {
        if (
          !isSameOrgContext(context?.originOrg) ||
          getCacheEpoch(queryClient) !== context?.originEpoch
        ) {
          return;
        }
        setActionError(errorMessage(err));
      },
    }),
  );

  const spawnMutation = useMutation(
    orpc.projects.retainer.batchSpawnNextMonthTasks.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: async (result, _vars, context) => {
        if (
          !isSameOrgContext(context?.originOrg) ||
          getCacheEpoch(queryClient) !== context?.originEpoch
        ) {
          return;
        }
        await invalidateAfterWrite();
        if (
          !isSameOrgContext(context?.originOrg) ||
          getCacheEpoch(queryClient) !== context?.originEpoch
        ) {
          return;
        }
        setPendingAction(null);
        setActionError(null);
        setActionFeedback(
          t('actionSuccessSpawn', {
            tasks: String(result.totalTasksCreated),
            projects: String(result.spawnedProjectCount),
          }),
        );
      },
      onError: (err, _vars, context) => {
        if (
          !isSameOrgContext(context?.originOrg) ||
          getCacheEpoch(queryClient) !== context?.originEpoch
        ) {
          return;
        }
        setActionError(errorMessage(err));
      },
    }),
  );

  const isAnyActionPending =
    billingMutation.isPending || rolloverMutation.isPending || spawnMutation.isPending;

  useEffect(() => {
    const key = `${slug}:${billingMonth}`;
    if (prevKeyRef.current !== key) {
      prevKeyRef.current = key;
      requestSeqRef.current += 1;
      hasFetchedOnOpenRef.current = false;
      setBrief(null);
      setLoadError(null);
      setPendingAction(null);
      setSelectedVatRate(defaultSalesVatRate(vietnamToday()));
      setActionFeedback(null);
      setActionError(null);
    }
  }, [slug, billingMonth]);

  useEffect(() => {
    if (!open) {
      hasFetchedOnOpenRef.current = false;
      return;
    }
    if (brief !== null || initialBrief !== null || hasFetchedOnOpenRef.current) return;
    hasFetchedOnOpenRef.current = true;
    fetchMutation.mutate({ billingMonth, language: locale });
  }, [open, billingMonth, locale, brief, initialBrief, fetchMutation]);

  const handleRefresh = () => {
    setLoadError(null);
    setActionError(null);
    setPendingAction(null);
    setSelectedVatRate(defaultSalesVatRate(vietnamToday()));
    fetchMutation.mutate({ billingMonth, language: locale, refresh: true });
  };

  const handleConfirmPendingAction = () => {
    if (!pendingAction || !brief || isAnyActionPending) return;
    setActionError(null);
    if (pendingAction.kind === 'propose_billing') {
      if (!pendingAction.milestoneId) return;
      billingMutation.mutate({
        milestoneIds: [pendingAction.milestoneId],
        vatRate: selectedVatRate,
        createPaymentIntent: false,
        idempotencyKey: crypto.randomUUID(),
      });
      return;
    }
    if (pendingAction.kind === 'rollover_cycle') {
      const target = resolveRolloverTarget(pendingAction, brief);
      rolloverMutation.mutate({
        billingMonth: brief.billingMonth,
        projectIds: [pendingAction.projectId],
        target,
        spawnTasks: true,
        idempotencyKey: crypto.randomUUID(),
      });
      return;
    }
    if (pendingAction.kind === 'spawn_sop') {
      spawnMutation.mutate({
        billingMonth: brief.billingMonth,
        projectIds: [pendingAction.projectId],
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  const noticeKey = brief ? briefStateNoticeKey(brief.aiState) : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="flex max-h-[88vh] max-w-3xl flex-col gap-0 p-0"
        data-testid="retainer-month-end-brief-dialog"
      >
        <DialogHeader className="border-b border-border px-5 py-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <div className="flex flex-wrap items-center gap-2">
              <ProjectIcon name="sparkles" className="size-4 text-primary" />
              <DialogTitle className="text-base font-semibold text-foreground">
                {t('title', { month: billingMonth })}
              </DialogTitle>
              {brief && (
                <Badge
                  variant={brief.source === 'ai' ? 'brand' : 'secondary'}
                  data-testid="retainer-brief-source-badge"
                >
                  {brief.source === 'ai' ? t('vyBadge') : t('deterministicBadge')}
                </Badge>
              )}
              {brief?.cached && (
                <Badge variant="outline" data-testid="retainer-brief-cached-badge">
                  {t('cachedBadge')}
                </Badge>
              )}
            </div>
          </div>
          <DialogDescription className="text-xs text-muted-foreground">
            {t('subtitle')}
          </DialogDescription>
        </DialogHeader>

        <div
          role="region"
          tabIndex={0}
          aria-label={t('scrollRegionLabel')}
          data-testid="retainer-brief-scroll-region"
          className="flex-1 space-y-4 overflow-y-auto px-5 py-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {fetchMutation.isPending && !brief && <ListSkeleton rows={4} />}
          {loadError && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <ErrorText>{loadError}</ErrorText>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 md:min-h-9"
                disabled={fetchMutation.isPending}
                onClick={handleRefresh}
                data-testid="retainer-brief-retry-btn"
              >
                {t('refreshBtn')}
              </Button>
            </div>
          )}
          {actionError && <ErrorText>{actionError}</ErrorText>}

          {actionFeedback && (
            <Alert data-testid="retainer-brief-action-feedback">
              <AlertDescription className="text-xs">{actionFeedback}</AlertDescription>
            </Alert>
          )}

          {brief && (
            <>
              {noticeKey && (
                <Alert data-testid={`retainer-brief-state-${brief.aiState}`}>
                  <AlertDescription className="text-xs">{t(noticeKey)}</AlertDescription>
                </Alert>
              )}

              {/* Executive Summary */}
              <Card className="space-y-2 p-4" data-testid="retainer-brief-summary-card">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-semibold text-foreground">{t('summaryHeading')}</p>
                  <span className="text-xs text-muted-foreground">
                    {t('asOfLabel', { date: brief.asOfDate })}
                  </span>
                </div>
                <p className="text-sm leading-relaxed text-foreground">{brief.summary}</p>
                {brief.truncated && (
                  <p className="text-xs text-muted-foreground">{t('truncatedNote')}</p>
                )}
              </Card>

              {/* Per-Currency KPI Strip */}
              {brief.currencyTotals.length > 0 && (
                <div className="space-y-2" data-testid="retainer-brief-currency-totals">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-foreground">
                      {t('currencyHeading')}
                    </h3>
                    <span className="text-xs text-muted-foreground">
                      {t('currencySeparatedNote')}
                    </span>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {brief.currencyTotals.map((cur) => (
                      <Card key={cur.currency} className="space-y-1.5 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <Badge variant="outline">{cur.currency}</Badge>
                          <span className="text-xs text-muted-foreground">
                            {t('projectCount', { count: String(cur.projectCount) })}
                          </span>
                        </div>
                        <div className="grid grid-cols-2 gap-2 text-xs">
                          <div>
                            <p className="text-muted-foreground">{t('unbilledFeeLabel')}</p>
                            <MoneyText className="font-semibold text-foreground">
                              {formatProfitabilityMoney(cur.unbilledFeeAmount, cur.currency, locale)}
                            </MoneyText>
                          </div>
                          <div>
                            <p className="text-muted-foreground">{t('inflow30dLabel')}</p>
                            <MoneyText className="font-semibold text-foreground">
                              {formatProfitabilityMoney(cur.inflow30dTotal, cur.currency, locale)}
                            </MoneyText>
                          </div>
                          <div>
                            <p className="text-muted-foreground">{t('totalFeeLabel')}</p>
                            <MoneyText className="text-foreground">
                              {formatProfitabilityMoney(cur.totalFeeAmount, cur.currency, locale)}
                            </MoneyText>
                          </div>
                          <div>
                            <p className="text-muted-foreground">{t('netMarginLabel')}</p>
                            <MoneyText className="text-foreground">
                              {formatProfitabilityMoney(
                                cur.totalNetMarginAmount,
                                cur.currency,
                                locale,
                                { signed: true },
                              )}
                            </MoneyText>
                          </div>
                        </div>
                      </Card>
                    ))}
                  </div>
                </div>
              )}

              {/* Top 3 Risk Categories */}
              {brief.riskCategories.length > 0 && (
                <div className="space-y-2" data-testid="retainer-brief-risk-categories">
                  <h3 className="text-xs font-semibold text-foreground">
                    {t('riskCategoriesHeading')}
                  </h3>
                  <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
                    {brief.riskCategories.map((cat) => (
                      <Card key={cat.category} className="space-y-1.5 p-3">
                        <div className="flex items-center justify-between gap-2">
                          <Badge variant={riskCategoryVariant(cat.category)}>
                            {t(`category.${cat.category}`)}
                          </Badge>
                          <span className="text-xs font-medium text-muted-foreground">
                            {String(cat.affectedCount)}
                          </span>
                        </div>
                        <p className="text-xs font-semibold text-foreground">{cat.headline}</p>
                        <p className="text-xs leading-relaxed text-muted-foreground">
                          {cat.detail}
                        </p>
                      </Card>
                    ))}
                  </div>
                </div>
              )}

              {/* Human-Approved Recommended Actions */}
              {brief.recommendedActions.length > 0 && (
                <div className="space-y-2" data-testid="retainer-brief-actions">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold text-foreground">
                      {t('actionsHeading')}
                    </h3>
                    <span className="text-xs text-muted-foreground">
                      {t('humanApprovalNote')}
                    </span>
                  </div>

                  {pendingAction && isWriteActionKind(pendingAction.kind) && (
                    <Card
                      role="region"
                      aria-live="polite"
                      className="space-y-2 border-primary/40 bg-muted/40 p-3"
                      data-testid="retainer-brief-action-confirm"
                    >
                      <p className="text-xs font-semibold text-foreground">
                        {t('confirmTitle', {
                          action: pendingAction.label,
                          project: pendingAction.projectLabel,
                        })}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {pendingAction.kind === 'propose_billing'
                          ? t('confirmHintBilling')
                          : pendingAction.kind === 'rollover_cycle'
                            ? resolveRolloverTarget(pendingAction, brief) === 'current_month'
                              ? t('confirmHintRolloverCurrent', { month: brief.billingMonth })
                              : t('confirmHintRolloverNext', { month: brief.billingMonth })
                            : t('confirmHintSpawn')}
                      </p>
                      {pendingAction.kind === 'propose_billing' && (
                        <div className="space-y-1">
                          <Label htmlFor={vatSelectId} className="text-xs">
                            {t('vatRateLabel')}
                          </Label>
                          <NativeSelect
                            id={vatSelectId}
                            value={selectedVatRate}
                            disabled={isAnyActionPending}
                            aria-describedby={selectedVatExpired ? `${vatSelectId}-warning` : undefined}
                            onChange={(e) =>
                              setSelectedVatRate(e.target.value as ProjectMilestoneVatRate)
                            }
                            className="min-h-11 md:min-h-9"
                            data-testid="retainer-brief-vat-select"
                          >
                            {selectedVatRateOptions.map((rate) => (
                              <NativeSelectOption key={rate} value={rate}>
                                {rate}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                          {selectedVatExpired && (
                            <p id={`${vatSelectId}-warning`} className="text-xs text-destructive" data-testid="retainer-brief-vat-warning">
                              {t('vatReducedExpiredWarning', { date: todayVn })}
                            </p>
                          )}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          className="min-h-11 md:min-h-9"
                          disabled={isAnyActionPending}
                          onClick={handleConfirmPendingAction}
                          data-testid="retainer-brief-action-confirm-btn"
                        >
                          {isAnyActionPending ? t('executingAction') : t('confirmActionBtn')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 md:min-h-9"
                          disabled={isAnyActionPending}
                          onClick={() => {
                            setPendingAction(null);
                            setSelectedVatRate(defaultSalesVatRate(vietnamToday()));
                          }}
                          data-testid="retainer-brief-action-cancel-btn"
                        >
                          {tc('cancel')}
                        </Button>
                      </div>
                    </Card>
                  )}

                  <div className="space-y-2">
                    {brief.recommendedActions.map((act) => {
                      const actionKey = `${act.kind}:${act.projectId}:${act.milestoneId ?? 'none'}`;
                      const writeKind = isWriteActionKind(act.kind);
                      return (
                        <Card
                          key={actionKey}
                          className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between"
                          data-testid={`retainer-brief-action-${act.kind}`}
                        >
                          <div className="min-w-0 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-xs font-semibold text-foreground">
                                {act.projectLabel}
                              </span>
                              <Badge variant="outline">{t(`actionKind.${act.kind}`)}</Badge>
                            </div>
                            <p className="text-xs text-muted-foreground">{act.reason}</p>
                          </div>
                          {writeKind ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              className="min-h-11 shrink-0 md:min-h-9"
                              disabled={
                                !act.canExecute ||
                                isAnyActionPending ||
                                (act.kind === 'propose_billing' && act.milestoneId === null)
                              }
                              onClick={() => {
                                setActionError(null);
                                setActionFeedback(null);
                                if (act.kind === 'propose_billing') {
                                  setSelectedVatRate(resolveDefaultVatRate(act, brief, todayVn));
                                }
                                setPendingAction(act);
                              }}
                              data-testid={`retainer-brief-trigger-${act.kind}-${act.projectId}`}
                            >
                              {act.label}
                            </Button>
                          ) : (
                            <Link
                              to="/$slug/projects/$id"
                              params={{ slug, id: act.projectId }}
                              onClick={() => {
                                if (act.kind === 'review_approval_queue') {
                                  setPendingProjectView(act.projectId, 'automations');
                                }
                                onOpenChange(false);
                              }}
                              className={cn(
                                buttonVariants({ variant: 'outline', size: 'sm' }),
                                'min-h-11 shrink-0 md:min-h-9',
                              )}
                              data-testid={`retainer-brief-link-${act.kind}-${act.projectId}`}
                            >
                              {act.label}
                            </Link>
                          )}
                        </Card>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Deterministic Over-serviced Retainers List */}
              {brief.overServicedRetainers.length > 0 && (
                <div className="space-y-2" data-testid="retainer-brief-over-serviced">
                  <h3 className="text-xs font-semibold text-foreground">
                    {t('overServicedHeading', {
                      count: String(brief.overServicedRetainers.length),
                    })}
                  </h3>
                  <div className="space-y-1.5">
                    {brief.overServicedRetainers.map((item) => (
                      <Card
                        key={item.projectId}
                        className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <Link
                            to="/$slug/projects/$id"
                            params={{ slug, id: item.projectId }}
                            onClick={() => onOpenChange(false)}
                            className="font-semibold text-foreground underline-offset-2 hover:underline"
                          >
                            {item.label}
                          </Link>
                          <p className="text-muted-foreground">
                            {t('overServicedMeta', {
                              logged: formatDecimalHours(item.loggedHours, locale),
                              cap: formatDecimalHours(item.contractedHours, locale),
                              overage: formatDecimalHours(item.overageHours, locale),
                            })}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="destructive">
                            {formatPercentDisplay(item.burnPct, locale)}
                          </Badge>
                          {item.marginPct !== null && (
                            <Badge variant="outline">
                              {t('marginBadge', {
                                pct: formatPercentDisplay(item.marginPct, locale),
                              })}
                            </Badge>
                          )}
                          {item.effectiveRate !== null && item.currency !== null && (
                            <MoneyText className="text-muted-foreground">
                              {formatProfitabilityMoney(item.effectiveRate, item.currency, locale)}
                            </MoneyText>
                          )}
                        </div>
                      </Card>
                    ))}
                  </div>
                </div>
              )}

              {/* Deterministic Under-utilized Churn-risk List */}
              {brief.underUtilizedChurnRisks.length > 0 && (
                <div className="space-y-2" data-testid="retainer-brief-churn-risks">
                  <h3 className="text-xs font-semibold text-foreground">
                    {t('churnRiskHeading', {
                      count: String(brief.underUtilizedChurnRisks.length),
                    })}
                  </h3>
                  <div className="space-y-1.5">
                    {brief.underUtilizedChurnRisks.map((item) => (
                      <Card
                        key={item.projectId}
                        className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <Link
                            to="/$slug/projects/$id"
                            params={{ slug, id: item.projectId }}
                            onClick={() => onOpenChange(false)}
                            className="font-semibold text-foreground underline-offset-2 hover:underline"
                          >
                            {item.label}
                          </Link>
                          <p className="text-muted-foreground">
                            {t('churnMeta', {
                              unused: formatDecimalHours(item.unusedHours, locale),
                              cap: formatDecimalHours(item.contractedHours, locale),
                            })}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="warning">
                            {formatPercentDisplay(item.burnPct, locale)}
                          </Badge>
                          {item.renewalDaysLeft !== null && (
                            <Badge variant="outline">
                              {t('renewalDaysBadge', { days: String(item.renewalDaysLeft) })}
                            </Badge>
                          )}
                        </div>
                      </Card>
                    ))}
                  </div>
                </div>
              )}

              {/* Deterministic Collection Bottlenecks List */}
              {brief.collectionBottlenecks.length > 0 && (
                <div className="space-y-2" data-testid="retainer-brief-bottlenecks">
                  <h3 className="text-xs font-semibold text-foreground">
                    {t('bottlenecksHeading', {
                      count: String(brief.collectionBottlenecks.length),
                    })}
                  </h3>
                  <div className="space-y-1.5">
                    {brief.collectionBottlenecks.map((item) => (
                      <Card
                        key={`${item.projectId}:${item.milestoneId ?? 'none'}`}
                        className="flex flex-wrap items-center justify-between gap-2 p-3 text-xs"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <Link
                            to="/$slug/projects/$id"
                            params={{ slug, id: item.projectId }}
                            onClick={() => {
                              setPendingProjectView(item.projectId, 'automations');
                              onOpenChange(false);
                            }}
                            className="font-semibold text-foreground underline-offset-2 hover:underline"
                          >
                            {item.label}
                          </Link>
                          <p className="text-muted-foreground">
                            {item.milestoneLabel ?? t('unmaterializedMilestoneLabel')}
                            {item.dueOn ? ` (${item.dueOn})` : ''}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant={bottleneckKindVariant(item.kind)}>
                            {t(`bottleneckKind.${item.kind}`)}
                          </Badge>
                          <MoneyText className="font-semibold text-foreground">
                            {formatProfitabilityMoney(item.amount, item.currency, locale)}
                          </MoneyText>
                        </div>
                      </Card>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        <DialogFooter className="border-t border-border px-5 py-3">
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 md:min-h-9"
              disabled={fetchMutation.isPending}
              onClick={handleRefresh}
              data-testid="retainer-brief-refresh-btn"
            >
              {fetchMutation.isPending ? t('refreshing') : t('refreshBtn')}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="min-h-11 md:min-h-9"
              onClick={() => onOpenChange(false)}
              data-testid="retainer-brief-close-btn"
            >
              {tc('close')}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function ProjectRetainerMonthEndBriefDialog(
  props: ProjectRetainerMonthEndBriefDialogProps,
) {
  if (!props.open) return null;
  return <ProjectRetainerMonthEndBriefDialogContent {...props} />;
}

export function ProjectRetainerMonthEndBriefTrigger({
  slug,
  billingMonth,
  disabled = false,
}: ProjectRetainerMonthEndBriefTriggerProps) {
  const t = useTranslations('projectRetainerOps.brief');
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        className="min-h-11 gap-1.5 md:min-h-9"
        disabled={disabled}
        onClick={() => setOpen(true)}
        data-testid="retainer-ops-vy-brief-trigger"
      >
        <ProjectIcon name="sparkles" className="size-3.5" />
        <span>{t('triggerLabel')}</span>
      </Button>
      <ProjectRetainerMonthEndBriefDialog
        slug={slug}
        billingMonth={billingMonth}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
}
