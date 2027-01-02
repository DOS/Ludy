// SPDX-License-Identifier: AGPL-3.0-only
// Wave 35D Slice 1 (#10802): Org-Wide Retainer Month-End Ops Console (/$slug/projects?view=retainers).
// Works 100% deterministically with AI off; enforces manager-only financial visibility, dry-run
// confirmation modals before batch actions, strictly human-approved pending billing proposals,
// org/cache-epoch guards, semantic @ludy/ui tokens, >= 44px mobile touch targets, and String(...) on
// numeric use-intl parameters.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_RETAINER_OPS_BATCH_MAX,
  isGlobalPack,
  vietnamToday,
  type ProjectMilestoneVatRate,
  type ProjectRetainerBatchRolloverTarget,
  type ProjectRetainerMonthEndHealthStatus,
  type ProjectRetainerMonthEndRow,
  type ProjectRetainerNextMonthSopStatus,
  type ProjectRetainerOpsFilter,
} from '@ludy/kernel-contract';
import { defaultSalesVatRate, reducedRateApplies } from '@ludy/l10n-vn';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../../lib/cache-epoch.ts';
import { setPendingProjectView } from '../../lib/project-nav-prefs.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { formatPercentDisplay, formatProfitabilityMoney } from '../../lib/project-profitability.ts';
import { MILESTONE_BILLING_STATUS_VARIANT, projectVatRateOptions } from '../../lib/projects.ts';
import { formatDecimalHours } from '../../lib/projects-time.ts';
import { Empty, ErrorText, ListSkeleton, LoadError } from '../ui.tsx';
import { ProjectCashInflowsPanel } from './project-cash-inflows-panel.tsx';
import { ProjectRetainerMonthEndBriefTrigger } from './project-retainer-month-end-brief-dialog.tsx';

interface ProjectRetainerOpsViewProps {
  slug: string;
}

type BatchDialogMode = 'rollover' | 'spawn' | 'billing';

interface BatchDialogState {
  mode: BatchDialogMode;
  billingMonth: string;
  nextBillingMonth: string;
  rows: ProjectRetainerMonthEndRow[];
  rolloverTarget: ProjectRetainerBatchRolloverTarget;
  spawnTasksOnRollover: boolean;
  vatRate: ProjectMilestoneVatRate;
  createPaymentIntent: boolean;
}

interface BatchFeedbackBanner {
  kind: BatchDialogMode;
  summary: string;
  proposedProjectIds: string[];
}

function shiftBillingMonth(billingMonth: string, deltaMonths: number): string {
  const parts = billingMonth.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  if (!Number.isInteger(year) || !Number.isInteger(month)) return billingMonth;
  const dt = new Date(Date.UTC(year, month - 1 + deltaMonths, 1));
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  return `${y}-${m}`;
}

function healthBadgeVariant(
  status: ProjectRetainerMonthEndHealthStatus,
): 'destructive' | 'warning' | 'brand' | 'success' | 'outline' {
  switch (status) {
    case 'over_serviced':
      return 'destructive';
    case 'near_cap':
      return 'warning';
    case 'under_utilized_churn_risk':
      return 'brand';
    case 'healthy':
      return 'success';
    case 'unmaterialized':
      return 'outline';
  }
}

function sopBadgeVariant(
  status: ProjectRetainerNextMonthSopStatus,
): 'success' | 'warning' | 'secondary' | 'outline' {
  switch (status) {
    case 'ready':
      return 'success';
    case 'partial':
      return 'warning';
    case 'pending':
      return 'secondary';
    case 'none':
      return 'outline';
  }
}

function matchesOpsFilter(row: ProjectRetainerMonthEndRow, filter: ProjectRetainerOpsFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'over_serviced':
      return row.healthStatus === 'over_serviced';
    case 'under_utilized':
      return row.healthStatus === 'under_utilized_churn_risk';
    case 'billing_pending':
      return row.billingPending;
    case 'sop_pending':
      return row.pendingPlaybookCount + row.pendingTemplateCount > 0;
  }
}

function clampBurnPercent(burnPct: string | null): number {
  if (burnPct === null) return 0;
  const parsed = Number.parseFloat(burnPct);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(100, Math.round(parsed));
}

export function ProjectRetainerOpsView({ slug }: ProjectRetainerOpsViewProps) {
  const t = useTranslations('projectRetainerOps');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const baseId = useId();
  const todayVn = vietnamToday();

  const [billingMonth, setBillingMonth] = useState(() => todayVn.slice(0, 7));
  const [healthFilter, setHealthFilter] = useState<ProjectRetainerOpsFilter>('all');
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [dialogState, setDialogState] = useState<BatchDialogState | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<BatchFeedbackBanner | null>(null);

  const prevSlugRef = useRef(slug);
  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      setSelectedIds(new Set());
      setDialogState(null);
      setMutationError(null);
      setFeedback(null);
      setSearch('');
      setDebouncedSearch('');
    }
  }, [slug]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search.trim());
    }, 200);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    setSelectedIds(new Set());
  }, [billingMonth, healthFilter]);

  const keepPrevious = useMemo(
    () => createOrgScopedKeepPreviousData(queryClient, slug, captureCurrentOrg),
    [slug],
  );

  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    retry: false,
    staleTime: 60_000,
  });
  const orgLocalizationPack =
    orgQuery.data?.slug === slug ? orgQuery.data.localizationPack : undefined;
  const isGlobalOrg = isGlobalPack(orgLocalizationPack);

  const consoleQuery = useQuery({
    ...orpc.projects.retainer.monthEndConsole.queryOptions({
      input: {
        billingMonth,
        ...(debouncedSearch.length > 0 ? { search: debouncedSearch } : {}),
      },
    }),
    placeholderData: keepPrevious,
  });

  const data = consoleQuery.data;
  const isStaleMonthData =
    consoleQuery.isPlaceholderData || (data !== undefined && data.billingMonth !== billingMonth);

  const filteredRows = useMemo(() => {
    if (!data) return [];
    return data.rows.filter((row) => matchesOpsFilter(row, healthFilter));
  }, [data, healthFilter]);

  const manageableVisibleRows = useMemo(
    () => filteredRows.filter((row) => row.canManage),
    [filteredRows],
  );

  const selectedRows = useMemo(() => {
    if (!data || selectedIds.size === 0) return [];
    return data.rows.filter((row) => row.canManage && selectedIds.has(row.projectId));
  }, [data, selectedIds]);

  const allSelectableIds = useMemo(
    () => manageableVisibleRows.slice(0, PROJECT_RETAINER_OPS_BATCH_MAX).map((r) => r.projectId),
    [manageableVisibleRows],
  );

  const allVisibleSelected =
    allSelectableIds.length > 0 && allSelectableIds.every((id) => selectedIds.has(id));

  const toggleSelectAll = () => {
    setSelectedIds(() => {
      if (allVisibleSelected) return new Set();
      return new Set(allSelectableIds);
    });
  };

  const toggleRow = (projectId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) {
        next.delete(projectId);
      } else if (next.size < PROJECT_RETAINER_OPS_BATCH_MAX) {
        next.add(projectId);
      }
      return next;
    });
  };

  const invalidateAfterBatch = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.projects.retainer.monthEndConsole.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.projects.retainer.getStatus.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.projects.cashForecast.upcomingInflows.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.projects.list.key() }),
    ]);
  };

  const rolloverMutation = useMutation(
    orpc.projects.retainer.batchMonthEndRollover.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: async (result, _vars, context) => {
        if (!isSameOrgContext(context?.originOrg) || getCacheEpoch(queryClient) !== context?.originEpoch) {
          return;
        }
        await invalidateAfterBatch();
        if (!isSameOrgContext(context?.originOrg) || getCacheEpoch(queryClient) !== context?.originEpoch) {
          return;
        }
        setDialogState(null);
        setMutationError(null);
        setSelectedIds(new Set());
        setFeedback({
          kind: 'rollover',
          summary: t('feedback.rolloverSummary', {
            created: String(result.createdCount),
            already: String(result.alreadyMaterializedCount),
            skipped: String(result.skippedCount),
          }),
          proposedProjectIds: [],
        });
      },
      onError: (err, _vars, context) => {
        if (!isSameOrgContext(context?.originOrg) || getCacheEpoch(queryClient) !== context?.originEpoch) {
          return;
        }
        setMutationError(errorMessage(err));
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
        if (!isSameOrgContext(context?.originOrg) || getCacheEpoch(queryClient) !== context?.originEpoch) {
          return;
        }
        await invalidateAfterBatch();
        if (!isSameOrgContext(context?.originOrg) || getCacheEpoch(queryClient) !== context?.originEpoch) {
          return;
        }
        setDialogState(null);
        setMutationError(null);
        setSelectedIds(new Set());
        setFeedback({
          kind: 'spawn',
          summary: t('feedback.spawnSummary', {
            tasks: String(result.totalTasksCreated),
            projects: String(result.spawnedProjectCount),
            already: String(result.alreadySpawnedProjectCount),
          }),
          proposedProjectIds: [],
        });
      },
      onError: (err, _vars, context) => {
        if (!isSameOrgContext(context?.originOrg) || getCacheEpoch(queryClient) !== context?.originEpoch) {
          return;
        }
        setMutationError(errorMessage(err));
      },
    }),
  );

  const billingMutation = useMutation(
    orpc.projects.retainer.batchRequestBillingProposals.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: async (result, _vars, context) => {
        if (!isSameOrgContext(context?.originOrg) || getCacheEpoch(queryClient) !== context?.originEpoch) {
          return;
        }
        await invalidateAfterBatch();
        if (!isSameOrgContext(context?.originOrg) || getCacheEpoch(queryClient) !== context?.originEpoch) {
          return;
        }
        setDialogState(null);
        setMutationError(null);
        setSelectedIds(new Set());
        const proposedProjectIds = Array.from(
          new Set(
            result.items
              .filter((item) => item.status === 'created' || item.status === 'already_proposed')
              .map((item) => item.projectId),
          ),
        );
        setFeedback({
          kind: 'billing',
          summary: t('feedback.billingSummary', {
            created: String(result.createdCount),
            alreadyProposed: String(result.alreadyProposedCount),
            alreadyInvoiced: String(result.alreadyInvoicedCount),
            skipped: String(result.skippedCount),
          }),
          proposedProjectIds,
        });
      },
      onError: (err, _vars, context) => {
        if (!isSameOrgContext(context?.originOrg) || getCacheEpoch(queryClient) !== context?.originEpoch) {
          return;
        }
        setMutationError(errorMessage(err));
      },
    }),
  );

  const isAnyBatchPending =
    rolloverMutation.isPending || spawnMutation.isPending || billingMutation.isPending;

  const openBatchDialog = (
    mode: BatchDialogMode,
    targetRows: ProjectRetainerMonthEndRow[],
    preferredRolloverTarget?: ProjectRetainerBatchRolloverTarget,
  ) => {
    if (!data || isStaleMonthData) return;
    setMutationError(null);
    const eligible = targetRows.filter((r) => r.canManage).slice(0, PROJECT_RETAINER_OPS_BATCH_MAX);
    if (eligible.length === 0) return;
    const defaultTarget: ProjectRetainerBatchRolloverTarget =
      preferredRolloverTarget ??
      (eligible.every((r) => !r.milestoneMaterialized) ? 'current_month' : 'next_month');
    setDialogState({
      mode,
      billingMonth: data.billingMonth,
      nextBillingMonth: data.nextBillingMonth,
      rows: eligible,
      rolloverTarget: defaultTarget,
      spawnTasksOnRollover: true,
      vatRate: defaultSalesVatRate(todayVn),
      createPaymentIntent: false,
    });
  };

  const handleConfirmBatch = () => {
    if (!dialogState || isAnyBatchPending) return;
    if (dialogState.mode === 'rollover') {
      const projectIds = dialogState.rows.map((r) => r.projectId);
      if (projectIds.length === 0) return;
      rolloverMutation.mutate({
        billingMonth: dialogState.billingMonth,
        projectIds,
        target: dialogState.rolloverTarget,
        spawnTasks: dialogState.spawnTasksOnRollover,
        idempotencyKey: crypto.randomUUID(),
      });
      return;
    }
    if (dialogState.mode === 'spawn') {
      const projectIds = dialogState.rows.map((r) => r.projectId);
      if (projectIds.length === 0) return;
      spawnMutation.mutate({
        billingMonth: dialogState.billingMonth,
        projectIds,
        idempotencyKey: crypto.randomUUID(),
      });
      return;
    }
    const milestoneIds = dialogState.rows
      .filter((r) => r.billingReadyToPropose && r.milestoneId !== null)
      .map((r) => r.milestoneId!);
    if (milestoneIds.length === 0) return;
    billingMutation.mutate({
      milestoneIds,
      vatRate: dialogState.vatRate,
      createPaymentIntent: dialogState.createPaymentIntent,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const dialogDryRun = useMemo(() => {
    if (!dialogState) return null;
    if (dialogState.mode === 'rollover') {
      const willMaterialize = dialogState.rows.filter((r) => {
        if (!r.cadenceConfigured) return false;
        return dialogState.rolloverTarget === 'current_month'
          ? !r.milestoneMaterialized
          : !r.nextMilestoneMaterialized;
      }).length;
      const alreadyDone = dialogState.rows.filter((r) => {
        if (!r.cadenceConfigured) return false;
        return dialogState.rolloverTarget === 'current_month'
          ? r.milestoneMaterialized
          : r.nextMilestoneMaterialized;
      }).length;
      const missingCadence = dialogState.rows.filter((r) => !r.cadenceConfigured).length;
      return {
        mode: 'rollover' as const,
        actionableCount: dialogState.rows.length,
        willProcess: willMaterialize,
        alreadyDone,
        skipped: missingCadence,
      };
    }
    if (dialogState.mode === 'spawn') {
      const pendingPlaybooks = dialogState.rows.reduce((sum, r) => sum + r.pendingPlaybookCount, 0);
      const pendingTemplates = dialogState.rows.reduce((sum, r) => sum + r.pendingTemplateCount, 0);
      const readyProjects = dialogState.rows.filter(
        (r) => r.nextMonthSopStatus === 'ready',
      ).length;
      const noSourceProjects = dialogState.rows.filter(
        (r) => r.nextMonthSopStatus === 'none',
      ).length;
      return {
        mode: 'spawn' as const,
        actionableCount: dialogState.rows.length,
        pendingPlaybooks,
        pendingTemplates,
        readyProjects,
        noSourceProjects,
      };
    }
    const readyMilestones = dialogState.rows.filter(
      (r) => r.billingReadyToPropose && r.milestoneId !== null,
    );
    const hasVnd = readyMilestones.some((r) => r.feeCurrency === 'VND');
    return {
      mode: 'billing' as const,
      actionableCount: readyMilestones.length,
      excludedCount: dialogState.rows.length - readyMilestones.length,
      hasVnd,
    };
  }, [dialogState]);

  const billingVatRateOptions = projectVatRateOptions(
    todayVn,
    dialogState?.vatRate ?? null,
    orgLocalizationPack,
  );
  const billingVatExpired =
    !isGlobalOrg &&
    dialogDryRun?.mode === 'billing' &&
    dialogDryRun.hasVnd &&
    dialogState?.vatRate === '8%' &&
    !reducedRateApplies(todayVn);

  const filterPills: Array<{
    key: ProjectRetainerOpsFilter;
    label: string;
    count: number;
    hidden?: boolean;
  }> = [
    { key: 'all', label: t('filters.all'), count: data?.counts.totalProjects ?? 0 },
    {
      key: 'over_serviced',
      label: t('filters.overServiced'),
      count: data?.counts.overServicedCount ?? 0,
    },
    {
      key: 'under_utilized',
      label: t('filters.underUtilized'),
      count: data?.counts.underUtilizedCount ?? 0,
    },
    {
      key: 'billing_pending',
      label: t('filters.billingPending'),
      count: data?.counts.billingPendingCount ?? 0,
      hidden: data !== undefined && !data.canManageAny,
    },
    {
      key: 'sop_pending',
      label: t('filters.sopPending'),
      count: data?.counts.sopPendingCount ?? 0,
    },
  ];

  const selectedReadyToProposeCount = useMemo(
    () => selectedRows.filter((r) => r.billingReadyToPropose && r.milestoneId !== null).length,
    [selectedRows],
  );

  return (
    <div className="space-y-4" data-testid="retainer-month-end-console">
      {/* Header & Billing Month Picker */}
      <div className="flex flex-col gap-3 rounded-xl border border-border bg-card p-4 lg:flex-row lg:items-center lg:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ProjectIcon name="repeat" className="size-4 text-primary" />
            <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
            {data && (
              <Badge variant="outline">
                {t('windowBadge', {
                  startOn: data.startOn,
                  endOn: data.endOn,
                  elapsed: formatPercentDisplay(data.elapsedMonthPct, locale),
                })}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-background p-0.5 focus-within:ring-2 focus-within:ring-ring">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 min-w-11 px-2 md:min-h-8 md:min-w-8"
              aria-label={t('prevMonth')}
              onClick={() => setBillingMonth((m) => shiftBillingMonth(m, -1))}
              data-testid="retainer-ops-prev-month"
            >
              <ProjectIcon name="back" className="size-3.5" />
            </Button>
            <Label htmlFor={`${baseId}-month`} className="sr-only">
              {t('billingMonthLabel')}
            </Label>
            <Input
              id={`${baseId}-month`}
              type="month"
              value={billingMonth}
              onChange={(e) => {
                if (/^\d{4}-(0[1-9]|1[0-2])$/.test(e.target.value)) {
                  setBillingMonth(e.target.value);
                }
              }}
              className="h-11 w-40 border-0 bg-transparent text-xs shadow-none focus-visible:ring-0 md:h-8"
              data-testid="retainer-ops-month-input"
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 min-w-11 px-2 md:min-h-8 md:min-w-8"
              aria-label={t('nextMonth')}
              onClick={() => setBillingMonth((m) => shiftBillingMonth(m, 1))}
              data-testid="retainer-ops-next-month"
            >
              <ProjectIcon name="cornerDownRight" className="size-3.5" />
            </Button>
          </div>

          <Input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t('searchPlaceholder')}
            aria-label={t('searchPlaceholder')}
            className="h-11 w-full text-xs sm:w-56 md:h-9"
            data-testid="retainer-ops-search"
          />

          {data?.canManageAny && (
            <ProjectRetainerMonthEndBriefTrigger
              slug={slug}
              billingMonth={billingMonth}
              disabled={isStaleMonthData}
            />
          )}
        </div>
      </div>

      {feedback && (
        <Alert data-testid="retainer-ops-feedback">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <span>{feedback.summary}</span>
              {feedback.proposedProjectIds.length > 1 && (
                <span className="text-muted-foreground">{t('reviewProposalsHint')}</span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {feedback.proposedProjectIds.length === 1 && (
                <Link
                  to="/$slug/projects/$id"
                  params={{ slug, id: feedback.proposedProjectIds[0]! }}
                  onClick={() => setPendingProjectView(feedback.proposedProjectIds[0]!, 'automations')}
                  className="inline-flex min-h-11 items-center gap-1 font-medium text-primary underline-offset-4 hover:underline md:min-h-0"
                >
                  {t('openApprovalQueue')}
                  <ProjectIcon name="externalLink" className="size-3" />
                </Link>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11 px-2 text-xs md:min-h-7"
                onClick={() => setFeedback(null)}
              >
                {t('dismiss')}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      {consoleQuery.isPending && !data ? (
        <ListSkeleton />
      ) : consoleQuery.error && !data ? (
        <LoadError
          error={consoleQuery.error}
          refetch={() => {
            void consoleQuery.refetch();
          }}
          isFetching={consoleQuery.isFetching}
        />
      ) : data ? (
        <>
          {data.truncated && (
            <Alert>
              <AlertDescription className="text-xs">
                {t('truncatedNotice', { count: String(data.rows.length) })}
              </AlertDescription>
            </Alert>
          )}

          {!data.canManageAny && data.rows.length > 0 && (
            <Alert>
              <AlertDescription className="text-xs">{t('redactedNotice')}</AlertDescription>
            </Alert>
          )}

          {/* Operational Hours & Health KPI Cards */}
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            <Card className="p-4">
              <p className="text-xs text-muted-foreground">{t('kpi.activeRetainers')}</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
                {String(data.counts.totalProjects)}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('kpi.healthBreakdown', {
                  over: String(data.counts.overServicedCount),
                  under: String(data.counts.underUtilizedCount),
                })}
              </p>
            </Card>

            <Card className="p-4">
              <p className="text-xs text-muted-foreground">{t('kpi.hoursUtilization')}</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
                {formatDecimalHours(data.counts.totalLoggedHours, locale)}{' '}
                <span className="text-sm font-normal text-muted-foreground">
                  / {formatDecimalHours(data.counts.totalContractedHours, locale)}
                </span>
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('kpi.overageHours', {
                  hours: formatDecimalHours(data.counts.totalOverageHours, locale),
                })}
              </p>
            </Card>

            <Card className="p-4">
              <p className="text-xs text-muted-foreground">{t('kpi.projectedCarryOut')}</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
                {formatDecimalHours(data.counts.totalProjectedCarryOutHours, locale)}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('kpi.nextMonthUnrolled', {
                  count: String(data.counts.nextMonthUnrolledCount),
                  nextMonth: data.nextBillingMonth,
                })}
              </p>
            </Card>

            <Card className="p-4">
              <p className="text-xs text-muted-foreground">{t('kpi.opsReadiness')}</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums text-foreground">
                {String(data.counts.sopPendingCount)}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {data.canManageAny
                  ? t('kpi.opsReadinessManager', {
                      billing: String(data.counts.billingReadyToProposeCount),
                    })
                  : t('kpi.opsReadinessMember')}
              </p>
            </Card>
          </div>

          {/* Currency-Grouped Financial KPI Strip (Managers only, strictly separated per currency) */}
          {data.canManageAny && data.totalsByCurrency.length > 0 && (
            <div className="space-y-2" data-testid="retainer-ops-currency-kpis">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-medium text-muted-foreground">
                  {t('kpi.financialSectionTitle')}
                </h3>
                <span className="text-xs text-muted-foreground">{t('kpi.currencySeparatedNote')}</span>
              </div>
              <div className="grid gap-3 lg:grid-cols-2">
                {data.totalsByCurrency.map((kpi) => (
                  <Card key={kpi.currency} className="p-4">
                    <div className="flex items-center justify-between gap-2">
                      <Badge variant="brand">{kpi.currency}</Badge>
                      <span className="text-xs text-muted-foreground">
                        {t('kpi.projectCount', { count: String(kpi.projectCount) })}
                      </span>
                    </div>
                    <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
                      <div>
                        <p className="text-xs text-muted-foreground">{t('kpi.totalFee')}</p>
                        <p className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                          {formatProfitabilityMoney(kpi.totalFeeAmount, kpi.currency, locale)}
                        </p>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">{t('kpi.netMargin')}</p>
                        <p className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                          {formatProfitabilityMoney(kpi.totalNetMarginAmount, kpi.currency, locale, {
                            signed: true,
                          })}
                        </p>
                        {kpi.netMarginPct !== null && (
                          <p className="text-xs tabular-nums text-muted-foreground">
                            {formatPercentDisplay(kpi.netMarginPct, locale)}
                          </p>
                        )}
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">{t('kpi.unbilledFee')}</p>
                        <p className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                          {formatProfitabilityMoney(kpi.unbilledFeeAmount, kpi.currency, locale)}
                        </p>
                        <p className="text-xs tabular-nums text-muted-foreground">
                          {t('kpi.billedAmount', {
                            amount: formatProfitabilityMoney(kpi.billedAmount, kpi.currency, locale),
                          })}
                        </p>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">{t('kpi.effectiveRate')}</p>
                        <p className="mt-0.5 text-sm font-semibold tabular-nums text-foreground">
                          {kpi.effectiveHourlyRate !== null
                            ? `${formatProfitabilityMoney(kpi.effectiveHourlyRate, kpi.currency, locale)}/h`
                            : '-'}
                        </p>
                      </div>
                    </div>
                  </Card>
                ))}
              </div>
            </div>
          )}

          {/* Filter Pills & Bulk Action Bar */}
          <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
            <div
              className="flex flex-wrap items-center gap-1.5"
              role="group"
              aria-label={t('filters.label')}
              data-testid="retainer-ops-filters"
            >
              {filterPills
                .filter((p) => !p.hidden)
                .map((pill) => (
                  <Button
                    key={pill.key}
                    type="button"
                    size="sm"
                    variant={healthFilter === pill.key ? 'secondary' : 'outline'}
                    aria-pressed={healthFilter === pill.key}
                    className="min-h-11 gap-1.5 text-xs md:min-h-8"
                    onClick={() => setHealthFilter(pill.key)}
                    data-testid={`retainer-ops-filter-${pill.key}`}
                  >
                    <span>{pill.label}</span>
                    <Badge variant="outline" className="px-1.5 py-0 text-xs tabular-nums">
                      {String(pill.count)}
                    </Badge>
                  </Button>
                ))}
            </div>

            {data.canManageAny && (
              <div
                className="flex flex-wrap items-center gap-2"
                data-testid="retainer-ops-batch-actions"
              >
                <span className="text-xs text-muted-foreground">
                  {t('selection.selectedCount', {
                    count: String(selectedRows.length),
                    max: String(PROJECT_RETAINER_OPS_BATCH_MAX),
                  })}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 gap-1.5 text-xs md:min-h-8"
                  disabled={selectedRows.length === 0 || isAnyBatchPending || isStaleMonthData}
                  onClick={() => openBatchDialog('rollover', selectedRows)}
                  data-testid="retainer-ops-batch-rollover"
                >
                  <ProjectIcon name="repeat" className="size-3.5" />
                  {t('actions.batchRollover')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 gap-1.5 text-xs md:min-h-8"
                  disabled={selectedRows.length === 0 || isAnyBatchPending || isStaleMonthData}
                  onClick={() => openBatchDialog('spawn', selectedRows)}
                  data-testid="retainer-ops-batch-spawn"
                >
                  <ProjectIcon name="checklist" className="size-3.5" />
                  {t('actions.batchSpawnSop')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  className="min-h-11 gap-1.5 text-xs md:min-h-8"
                  disabled={selectedReadyToProposeCount === 0 || isAnyBatchPending || isStaleMonthData}
                  onClick={() => openBatchDialog('billing', selectedRows)}
                  data-testid="retainer-ops-batch-billing"
                >
                  <ProjectIcon name="file" className="size-3.5" />
                  {t('actions.batchBillingProposal', {
                    count: String(selectedReadyToProposeCount),
                  })}
                </Button>
              </div>
            )}
          </div>

          {filteredRows.length === 0 ? (
            <Empty
              title={data.rows.length === 0 ? t('emptyTitle') : t('emptyFilteredTitle')}
              hint={data.rows.length === 0 ? t('emptyHint') : t('emptyFilteredHint')}
            />
          ) : (
            <>
              {/* Desktop Table */}
              <Card className="hidden overflow-hidden md:block">
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        {data.canManageAny && (
                          <TableHead className="w-10">
                            <Checkbox
                              checked={allVisibleSelected}
                              onCheckedChange={toggleSelectAll}
                              aria-label={t('selection.selectAll')}
                              disabled={allSelectableIds.length === 0 || isStaleMonthData}
                            />
                          </TableHead>
                        )}
                        <TableHead>{t('table.project')}</TableHead>
                        <TableHead>{t('table.hoursAndBurn')}</TableHead>
                        <TableHead>{t('table.health')}</TableHead>
                        {data.canManageAny && <TableHead>{t('table.financials')}</TableHead>}
                        {data.canManageAny && <TableHead>{t('table.billing')}</TableHead>}
                        <TableHead>{t('table.nextMonthOps')}</TableHead>
                        {data.canManageAny && (
                          <TableHead className="text-right">{t('table.actions')}</TableHead>
                        )}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredRows.map((row) => {
                        const checked = selectedIds.has(row.projectId);
                        const barWidth = clampBurnPercent(row.burnPct);
                        const totalSopSources =
                          row.activePlaybookCount + row.configuredTemplateCount;
                        const spawnedSopSources =
                          row.spawnedPlaybookCount + row.spawnedTemplateCount;
                        return (
                          <TableRow key={row.projectId} data-testid={`retainer-ops-row-${row.projectId}`}>
                            {data.canManageAny && (
                              <TableCell>
                                <Checkbox
                                  checked={checked}
                                  disabled={
                                    !row.canManage ||
                                    isStaleMonthData ||
                                    (!checked && selectedIds.size >= PROJECT_RETAINER_OPS_BATCH_MAX)
                                  }
                                  onCheckedChange={() => toggleRow(row.projectId)}
                                  aria-label={t('selection.selectRow', { name: row.projectName })}
                                />
                              </TableCell>
                            )}
                            <TableCell className="min-w-48">
                              <div className="space-y-0.5">
                                <Link
                                  to="/$slug/projects/$id"
                                  params={{ slug, id: row.projectId }}
                                  className="font-medium text-foreground underline-offset-4 hover:text-primary hover:underline"
                                >
                                  {row.projectName}
                                </Link>
                                <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                                  {row.clientPartyName && <span>{row.clientPartyName}</span>}
                                  <Badge variant="outline" className="text-xs">
                                    {row.periodKey}
                                  </Badge>
                                  {row.ownerName && <span>{row.ownerName}</span>}
                                </div>
                              </div>
                            </TableCell>

                            <TableCell className="min-w-44">
                              <div className="space-y-1">
                                <div className="flex items-center justify-between text-xs tabular-nums">
                                  <span className="font-medium text-foreground">
                                    {formatDecimalHours(row.usedBillableHours, locale)} /{' '}
                                    {row.effectiveCapHours
                                      ? formatDecimalHours(row.effectiveCapHours, locale)
                                      : '-'}
                                  </span>
                                  {row.burnPct !== null && (
                                    <span className="text-muted-foreground">
                                      {formatPercentDisplay(row.burnPct, locale)}
                                    </span>
                                  )}
                                </div>
                                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                                  <div
                                    className={cn(
                                      'h-full rounded-full transition-all',
                                      row.healthStatus === 'over_serviced'
                                        ? 'bg-destructive'
                                        : row.healthStatus === 'near_cap'
                                          ? 'bg-warning'
                                          : 'bg-primary',
                                    )}
                                    style={{ width: `${barWidth}%` }}
                                  />
                                </div>
                                <div className="flex flex-wrap gap-2 text-xs tabular-nums text-muted-foreground">
                                  {row.carryInHours !== '0.00' && (
                                    <span>
                                      {t('row.carryIn', {
                                        hours: formatDecimalHours(row.carryInHours, locale),
                                      })}
                                    </span>
                                  )}
                                  {row.overageHours !== '0.00' ? (
                                    <span className="font-medium text-destructive">
                                      {t('row.overage', {
                                        hours: formatDecimalHours(row.overageHours, locale),
                                      })}
                                    </span>
                                  ) : (
                                    row.projectedCarryOutHours !== '0.00' && (
                                      <span>
                                        {t('row.carryOut', {
                                          hours: formatDecimalHours(row.projectedCarryOutHours, locale),
                                        })}
                                      </span>
                                    )
                                  )}
                                </div>
                              </div>
                            </TableCell>

                            <TableCell>
                              <Badge variant={healthBadgeVariant(row.healthStatus)}>
                                {t(`health.${row.healthStatus}`)}
                              </Badge>
                            </TableCell>

                            {data.canManageAny && (
                              <TableCell className="min-w-40 text-xs tabular-nums">
                                {row.canManage && row.feeCurrency ? (
                                  <div className="space-y-0.5">
                                    <p className="font-medium text-foreground">
                                      {row.feeAmount !== null
                                        ? formatProfitabilityMoney(row.feeAmount, row.feeCurrency, locale)
                                        : '-'}
                                    </p>
                                    {row.netMarginAmount !== null && (
                                      <p className="text-muted-foreground">
                                        {t('row.margin', {
                                          amount: formatProfitabilityMoney(
                                            row.netMarginAmount,
                                            row.feeCurrency,
                                            locale,
                                            { signed: true },
                                          ),
                                          pct:
                                            row.netMarginPct !== null
                                              ? formatPercentDisplay(row.netMarginPct, locale)
                                              : '-',
                                        })}
                                      </p>
                                    )}
                                    {row.effectiveHourlyRate !== null && (
                                      <p className="text-muted-foreground">
                                        {formatProfitabilityMoney(
                                          row.effectiveHourlyRate,
                                          row.feeCurrency,
                                          locale,
                                        )}
                                        /h
                                      </p>
                                    )}
                                  </div>
                                ) : (
                                  <span className="text-muted-foreground">-</span>
                                )}
                              </TableCell>
                            )}

                            {data.canManageAny && (
                              <TableCell className="min-w-36 text-xs">
                                {row.canManage ? (
                                  <div className="space-y-1">
                                    {row.billingStatus ? (
                                      <Badge
                                        variant={
                                          MILESTONE_BILLING_STATUS_VARIANT[row.billingStatus] ?? 'outline'
                                        }
                                      >
                                        {t(`billingStatus.${row.billingStatus}`)}
                                      </Badge>
                                    ) : (
                                      <Badge variant="outline">{t('billingStatus.unmaterialized')}</Badge>
                                    )}
                                    {row.billingProposalId && (
                                      <div>
                                        <Link
                                          to="/$slug/projects/$id"
                                          params={{ slug, id: row.projectId }}
                                          onClick={() => setPendingProjectView(row.projectId, 'automations')}
                                          className="inline-flex items-center gap-1 text-xs font-medium text-primary underline-offset-4 hover:underline"
                                        >
                                          {t('row.reviewProposal')}
                                          <ProjectIcon name="externalLink" className="size-3" />
                                        </Link>
                                      </div>
                                    )}
                                  </div>
                                ) : (
                                  <span className="text-muted-foreground">-</span>
                                )}
                              </TableCell>
                            )}

                            <TableCell className="min-w-36 text-xs">
                              <div className="space-y-1">
                                <Badge variant={row.nextMilestoneMaterialized ? 'success' : 'outline'}>
                                  {row.nextMilestoneMaterialized
                                    ? t('row.nextCycleReady', { period: row.nextPeriodKey })
                                    : t('row.nextCyclePending', { period: row.nextPeriodKey })}
                                </Badge>
                                <div className="flex items-center gap-1">
                                  <Badge variant={sopBadgeVariant(row.nextMonthSopStatus)}>
                                    {totalSopSources > 0
                                      ? t('row.sopProgress', {
                                          done: String(spawnedSopSources),
                                          total: String(totalSopSources),
                                        })
                                      : t('sopStatus.none')}
                                  </Badge>
                                </div>
                              </div>
                            </TableCell>

                            {data.canManageAny && (
                              <TableCell className="text-right">
                                {row.canManage && (
                                  <div className="inline-flex items-center justify-end gap-1">
                                    {!row.milestoneMaterialized && row.cadenceConfigured && (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        className="min-h-8 text-xs"
                                        disabled={isAnyBatchPending || isStaleMonthData}
                                        onClick={() => openBatchDialog('rollover', [row], 'current_month')}
                                      >
                                        {t('actions.materializeCurrent')}
                                      </Button>
                                    )}
                                    {row.milestoneMaterialized &&
                                      !row.nextMilestoneMaterialized &&
                                      row.cadenceConfigured && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="outline"
                                          className="min-h-8 text-xs"
                                          disabled={isAnyBatchPending || isStaleMonthData}
                                          onClick={() => openBatchDialog('rollover', [row], 'next_month')}
                                        >
                                          {t('actions.rolloverOne')}
                                        </Button>
                                      )}
                                    {row.pendingPlaybookCount + row.pendingTemplateCount > 0 && (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        className="min-h-8 text-xs"
                                        disabled={isAnyBatchPending || isStaleMonthData}
                                        onClick={() => openBatchDialog('spawn', [row])}
                                      >
                                        {t('actions.spawnOne')}
                                      </Button>
                                    )}
                                    {row.billingReadyToPropose && row.milestoneId && (
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="secondary"
                                        className="min-h-8 text-xs"
                                        disabled={isAnyBatchPending || isStaleMonthData}
                                        onClick={() => openBatchDialog('billing', [row])}
                                      >
                                        {t('actions.proposeBillingOne')}
                                      </Button>
                                    )}
                                  </div>
                                )}
                              </TableCell>
                            )}
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              </Card>

              {/* Mobile Card Stack (>= 44px touch targets) */}
              <div className="space-y-3 md:hidden">
                {filteredRows.map((row) => {
                  const checked = selectedIds.has(row.projectId);
                  const totalSopSources = row.activePlaybookCount + row.configuredTemplateCount;
                  const spawnedSopSources = row.spawnedPlaybookCount + row.spawnedTemplateCount;
                  return (
                    <Card key={row.projectId} className="space-y-3 p-4">
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-start gap-2.5">
                          {data.canManageAny && (
                            <label className="-ml-2 -mt-2 flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center">
                              <Checkbox
                                checked={checked}
                                disabled={
                                  !row.canManage ||
                                  isStaleMonthData ||
                                  (!checked && selectedIds.size >= PROJECT_RETAINER_OPS_BATCH_MAX)
                                }
                                onCheckedChange={() => toggleRow(row.projectId)}
                                aria-label={t('selection.selectRow', { name: row.projectName })}
                              />
                            </label>
                          )}
                          <div>
                            <Link
                              to="/$slug/projects/$id"
                              params={{ slug, id: row.projectId }}
                              className="text-sm font-semibold text-foreground underline-offset-4 hover:underline"
                            >
                              {row.projectName}
                            </Link>
                            <p className="text-xs text-muted-foreground">
                              {[row.clientPartyName, row.periodKey].filter(Boolean).join(' · ')}
                            </p>
                          </div>
                        </div>
                        <Badge variant={healthBadgeVariant(row.healthStatus)}>
                          {t(`health.${row.healthStatus}`)}
                        </Badge>
                      </div>

                      <div className="grid grid-cols-2 gap-2 text-xs tabular-nums">
                        <div>
                          <p className="text-muted-foreground">{t('table.hoursAndBurn')}</p>
                          <p className="font-medium text-foreground">
                            {formatDecimalHours(row.usedBillableHours, locale)} /{' '}
                            {row.effectiveCapHours
                              ? formatDecimalHours(row.effectiveCapHours, locale)
                              : '-'}
                          </p>
                        </div>
                        <div>
                          <p className="text-muted-foreground">{t('table.nextMonthOps')}</p>
                          <p className="font-medium text-foreground">
                            {totalSopSources > 0
                              ? t('row.sopProgress', {
                                  done: String(spawnedSopSources),
                                  total: String(totalSopSources),
                                })
                              : t('sopStatus.none')}
                          </p>
                        </div>
                        {row.canManage && row.feeCurrency && (
                          <>
                            <div>
                              <p className="text-muted-foreground">{t('kpi.totalFee')}</p>
                              <p className="font-medium text-foreground">
                                {row.feeAmount !== null
                                  ? formatProfitabilityMoney(row.feeAmount, row.feeCurrency, locale)
                                  : '-'}
                              </p>
                            </div>
                            <div>
                              <p className="text-muted-foreground">{t('table.billing')}</p>
                              <p className="font-medium text-foreground">
                                {row.billingStatus
                                  ? t(`billingStatus.${row.billingStatus}`)
                                  : t('billingStatus.unmaterialized')}
                              </p>
                            </div>
                          </>
                        )}
                      </div>

                      {row.canManage && (
                        <div className="flex flex-wrap gap-2 pt-1">
                          {row.billingProposalId && (
                            <Link
                              to="/$slug/projects/$id"
                              params={{ slug, id: row.projectId }}
                              onClick={() => setPendingProjectView(row.projectId, 'automations')}
                              className="inline-flex min-h-11 items-center gap-1 rounded-md border border-border px-3 text-xs font-medium text-primary"
                            >
                              {t('row.reviewProposal')}
                              <ProjectIcon name="externalLink" className="size-3.5" />
                            </Link>
                          )}
                          {!row.milestoneMaterialized && row.cadenceConfigured && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11 text-xs"
                              disabled={isAnyBatchPending || isStaleMonthData}
                              onClick={() => openBatchDialog('rollover', [row], 'current_month')}
                            >
                              {t('actions.materializeCurrent')}
                            </Button>
                          )}
                          {row.milestoneMaterialized &&
                            row.cadenceConfigured &&
                            !row.nextMilestoneMaterialized && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="min-h-11 text-xs"
                                disabled={isAnyBatchPending || isStaleMonthData}
                                onClick={() => openBatchDialog('rollover', [row], 'next_month')}
                              >
                                {t('actions.rolloverOne')}
                              </Button>
                            )}
                          {row.pendingPlaybookCount + row.pendingTemplateCount > 0 && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11 text-xs"
                              disabled={isAnyBatchPending || isStaleMonthData}
                              onClick={() => openBatchDialog('spawn', [row])}
                            >
                              {t('actions.spawnOne')}
                            </Button>
                          )}
                          {row.billingReadyToPropose && row.milestoneId && (
                            <Button
                              type="button"
                              size="sm"
                              variant="secondary"
                              className="min-h-11 text-xs"
                              disabled={isAnyBatchPending || isStaleMonthData}
                              onClick={() => openBatchDialog('billing', [row])}
                            >
                              {t('actions.proposeBillingOne')}
                            </Button>
                          )}
                        </div>
                      )}
                    </Card>
                  );
                })}
              </div>
            </>
          )}
        </>
      ) : null}

      <ProjectCashInflowsPanel slug={slug} />

      {/* Lazy-Mounted Dry-Run Confirmation Dialog */}
      {dialogState && dialogDryRun && (
        <Dialog
          open={true}
          onOpenChange={(open) => {
            if (!open && !isAnyBatchPending) {
              setDialogState(null);
              setMutationError(null);
            }
          }}
        >
          <DialogContent closeLabel={t('dialog.close')} data-testid="retainer-ops-confirm-dialog">
            <DialogHeader>
              <DialogTitle>{t(`dialog.${dialogState.mode}.title`)}</DialogTitle>
              <DialogDescription>{t(`dialog.${dialogState.mode}.description`)}</DialogDescription>
            </DialogHeader>

            <div className="space-y-3 text-xs">
              {dialogDryRun.mode === 'rollover' && (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor={`${baseId}-rollover-target`}>
                      {t('dialog.rollover.targetLabel')}
                    </Label>
                    <NativeSelect
                      id={`${baseId}-rollover-target`}
                      value={dialogState.rolloverTarget}
                      onChange={(e) =>
                        setDialogState((prev) =>
                          prev
                            ? {
                                ...prev,
                                rolloverTarget: e.target.value as ProjectRetainerBatchRolloverTarget,
                              }
                            : null,
                        )
                      }
                      className="min-h-11 md:min-h-9"
                    >
                      <NativeSelectOption value="next_month">
                        {t('dialog.rollover.targetNextMonth', {
                          nextMonth: dialogState.nextBillingMonth,
                        })}
                      </NativeSelectOption>
                      <NativeSelectOption value="current_month">
                        {t('dialog.rollover.targetCurrentMonth', { month: dialogState.billingMonth })}
                      </NativeSelectOption>
                    </NativeSelect>
                  </div>
                  <label className="flex min-h-11 cursor-pointer items-center gap-2 md:min-h-8">
                    <Checkbox
                      checked={dialogState.spawnTasksOnRollover}
                      onCheckedChange={(checked) =>
                        setDialogState((prev) =>
                          prev ? { ...prev, spawnTasksOnRollover: Boolean(checked) } : null,
                        )
                      }
                    />
                    <span>{t('dialog.rollover.spawnTemplatesLabel')}</span>
                  </label>
                  <div className="rounded-lg border border-border bg-muted/40 p-3 space-y-1">
                    <p>
                      {t('dialog.rollover.dryRun', {
                        willCreate: String(dialogDryRun.willProcess),
                        already: String(dialogDryRun.alreadyDone),
                        skipped: String(dialogDryRun.skipped),
                      })}
                    </p>
                  </div>
                </>
              )}

              {dialogDryRun.mode === 'spawn' && (
                <div className="rounded-lg border border-border bg-muted/40 p-3 space-y-1">
                  <p>
                    {t('dialog.spawn.dryRun', {
                      projects: String(dialogState.rows.length),
                      playbooks: String(dialogDryRun.pendingPlaybooks),
                      templates: String(dialogDryRun.pendingTemplates),
                    })}
                  </p>
                  <p className="text-muted-foreground">
                    {t('dialog.spawn.idempotentNote', {
                      ready: String(dialogDryRun.readyProjects),
                      empty: String(dialogDryRun.noSourceProjects),
                    })}
                  </p>
                </div>
              )}

              {dialogDryRun.mode === 'billing' && (
                <>
                  <div className="rounded-lg border border-border bg-muted/40 p-3 space-y-1">
                    <p className="font-medium text-foreground">
                      {t('dialog.billing.dryRun', {
                        ready: String(dialogDryRun.actionableCount),
                        excluded: String(dialogDryRun.excludedCount),
                      })}
                    </p>
                    <p className="text-muted-foreground">{t('dialog.billing.approvalReminder')}</p>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor={`${baseId}-vat`}>{t('dialog.billing.vatLabel')}</Label>
                    <NativeSelect
                      id={`${baseId}-vat`}
                      value={dialogState.vatRate}
                      aria-describedby={billingVatExpired ? `${baseId}-vat-warning` : undefined}
                      onChange={(e) =>
                        setDialogState((prev) =>
                          prev
                            ? { ...prev, vatRate: e.target.value as ProjectMilestoneVatRate }
                            : null,
                        )
                      }
                      className="min-h-11 md:min-h-9"
                    >
                      {billingVatRateOptions.map((rate) => (
                        <NativeSelectOption key={rate} value={rate}>
                          {rate}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    {billingVatExpired && (
                      <p id={`${baseId}-vat-warning`} className="text-xs text-destructive" data-testid="retainer-ops-vat-warning">
                        {t('dialog.billing.vatReducedExpiredWarning', { date: todayVn })}
                      </p>
                    )}
                  </div>

                  {dialogDryRun.hasVnd && (
                    <label className="flex min-h-11 cursor-pointer items-center gap-2 md:min-h-8">
                      <Checkbox
                        checked={dialogState.createPaymentIntent}
                        onCheckedChange={(checked) =>
                          setDialogState((prev) =>
                            prev ? { ...prev, createPaymentIntent: Boolean(checked) } : null,
                          )
                        }
                      />
                      <span>{t('dialog.billing.vietQrLabel')}</span>
                    </label>
                  )}
                </>
              )}

              {mutationError && <ErrorText>{mutationError}</ErrorText>}
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 md:min-h-9"
                disabled={isAnyBatchPending}
                onClick={() => {
                  setDialogState(null);
                  setMutationError(null);
                }}
              >
                {t('dialog.cancel')}
              </Button>
              <Button
                type="button"
                variant="default"
                className="min-h-11 md:min-h-9"
                disabled={isAnyBatchPending || dialogDryRun.actionableCount === 0}
                onClick={handleConfirmBatch}
                data-testid="retainer-ops-confirm-submit"
              >
                {isAnyBatchPending
                  ? t('dialog.submitting')
                  : t(`dialog.${dialogState.mode}.confirm`)}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
