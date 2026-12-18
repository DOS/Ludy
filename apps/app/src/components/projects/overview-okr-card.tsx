// SPDX-License-Identifier: AGPL-3.0-only
// Wave 24 Slice 3 (#9478, Refs #9475): OKR & Weekly Check-in Nudge Card on Org Overview.
import { useQuery } from '@tanstack/react-query';
import { useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Decimal } from '@ludy/l10n-vn';
import type { HrOkrAlignedDeliverySummary, HrOkrAlignedProject, HrOkrObjectiveView, HrOkrTreeResult, ProjectGoalView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { orpc, queryClient } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../../lib/cache-epoch.ts';
import { isSameOrgContext, readLiveOrgSlug } from '../../lib/notes-cache-guard.ts';
import { installedModules, useModulesVersion } from '../../lib/org-modules.ts';
import {
  GoalHealthBadge,
  ProjectGoalCheckinDialog,
  clampProgressPct,
  formatGoalProgressMeta,
} from '../project-goals-panel.tsx';
import { OkrDeliveryRiskDialog } from './okr-delivery-risk-dialog.tsx';

const OVERVIEW_OKR_MAX_ITEMS = 4;
const OVERVIEW_COMPANY_OKR_MAX_ITEMS = 3;
const OVERVIEW_COMPANY_OKR_MAX_PROJECT_CHIPS = 3;

function resolveOverviewDeliverySummary(
  projects: readonly HrOkrAlignedProject[],
  summary: HrOkrAlignedDeliverySummary | undefined,
): HrOkrAlignedDeliverySummary {
  if (summary) return summary;
  let slippingProjectCount = 0;
  let completedTasks = 0;
  let totalTasks = 0;
  let overdueTasks = 0;
  let slippingMilestones = 0;
  for (const p of projects) {
    if (p.isSlipping) slippingProjectCount += 1;
    completedTasks += p.completedTasks;
    totalTasks += p.totalTasks;
    overdueTasks += p.overdueTasks;
    slippingMilestones += p.slippingMilestones;
  }
  let deliveryProgressPct = '0';
  if (totalTasks > 0 && completedTasks > 0) {
    const raw = new Decimal(completedTasks).div(totalTasks).mul(100);
    deliveryProgressPct = raw.gte(100)
      ? '100'
      : raw.toDecimalPlaces(2).toFixed().replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
  }
  return {
    visibleProjectCount: projects.length,
    slippingProjectCount,
    completedTasks,
    totalTasks,
    overdueTasks,
    slippingMilestones,
    deliveryProgressPct,
  };
}

function isExpectedHrOkrUnavailableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; status?: unknown; data?: { code?: unknown; status?: unknown } };
  const code =
    typeof candidate.code === 'string'
      ? candidate.code
      : typeof candidate.data?.code === 'string'
        ? candidate.data.code
        : '';
  const status =
    typeof candidate.status === 'number'
      ? candidate.status
      : typeof candidate.data?.status === 'number'
        ? candidate.data.status
        : 0;
  return (
    code === 'MODULE_OFF' ||
    code === 'FORBIDDEN' ||
    code === 'NOT_FOUND' ||
    status === 403 ||
    status === 404 ||
    status === 409
  );
}

export function selectOverviewCompanyOkrs(
  objectives: readonly HrOkrObjectiveView[],
  limit = OVERVIEW_COMPANY_OKR_MAX_ITEMS,
): HrOkrObjectiveView[] {
  return objectives
    .filter(
      (obj) =>
        obj.scope === 'company' &&
        obj.status === 'active' &&
        (obj.alignedProjects?.length ?? 0) > 0,
    )
    .toSorted((a, b) => {
      const aSlip = a.alignedDeliverySummary?.slippingProjectCount ?? 0;
      const bSlip = b.alignedDeliverySummary?.slippingProjectCount ?? 0;
      if (aSlip !== bSlip) return bSlip - aSlip;
      return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
    })
    .slice(0, limit);
}

function goalPriorityBucket(goal: ProjectGoalView): number {
  if (goal.status === 'achieved') return 7;
  if (goal.staleCheckin) {
    if (goal.health === 'off_track') return 0;
    if (goal.health === 'at_risk' || goal.status === 'at_risk') return 1;
    return 2;
  }
  if (goal.health === 'off_track') return 3;
  if (goal.health === 'at_risk' || goal.status === 'at_risk') return 4;
  if (goal.status === 'active') return 5;
  if (goal.status === 'draft') return 6;
  return 7;
}

export function prioritizeOverviewGoals(
  goals: readonly ProjectGoalView[],
  limit = OVERVIEW_OKR_MAX_ITEMS,
): ProjectGoalView[] {
  return goals
    .filter((goal) => goal.status !== 'archived')
    .toSorted(
      (a, b) =>
        goalPriorityBucket(a) - goalPriorityBucket(b) ||
        b.updatedAt.localeCompare(a.updatedAt) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, limit);
}

export function OverviewOkrCard({
  slug,
  bootstrapSettled = true,
  canReadHr = true,
  canManageHr,
}: {
  slug: string;
  bootstrapSettled?: boolean;
  canReadHr?: boolean;
  canManageHr?: boolean;
}) {
  const t = useTranslations('projects');
  const f = useFormat();
  const headingId = useId();
  useModulesVersion();

  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const liveOrg = readLiveOrgSlug();
  const sameOrg = Boolean(slug) && (liveOrg === undefined || liveOrg === slug) && activeSlugRef.current === slug;
  const modules = installedModules();
  const projectsInstalled = modules.includes('projects');
  const hrInstalled = modules.includes('hr');
  const queryEnabled = sameOrg && bootstrapSettled && projectsInstalled;
  const companyOkrQueryEnabled = queryEnabled && hrInstalled && canReadHr;

  const [checkinState, setCheckinState] = useState<{ slug: string; goal: ProjectGoalView } | null>(null);
  const activeCheckinGoal = checkinState?.slug === slug ? checkinState.goal : null;
  const [riskDialogSlug, setRiskDialogSlug] = useState<string | null>(null);
  const riskDialogOpen = riskDialogSlug === slug;

  const goalsListOptions = orpc.projects.goal.list.queryOptions({
    input: { includeArchived: false, includeHrOptions: false },
  });
  const goalsListQueryFn = goalsListOptions.queryFn;
  const goalsQuery = useQuery({
    ...goalsListOptions,
    ...(typeof goalsListQueryFn === 'function'
      ? {
          queryFn: async (ctx: Parameters<typeof goalsListQueryFn>[0]) => {
            const originOrg = slug;
            const originEpoch = getCacheEpoch(queryClient);
            const result = await goalsListQueryFn(ctx);
            if (!isSameOrgContext(originOrg, activeSlugRef) || getCacheEpoch(queryClient) !== originEpoch) {
              throw new Error('Stale org context');
            }
            return result;
          },
        }
      : {}),
    enabled: queryEnabled,
    placeholderData: createOrgScopedKeepPreviousData(queryClient, slug, () => readLiveOrgSlug()),
  });

  const companyOkrOptions = orpc.hr.okr.tree.queryOptions({
    input: { scope: 'company', includeArchived: false },
  });
  const companyOkrQueryFn = companyOkrOptions.queryFn;
  const companyOkrQuery = useQuery<
    HrOkrTreeResult | null,
    Error,
    HrOkrTreeResult | null,
    typeof companyOkrOptions.queryKey
  >({
    queryKey: companyOkrOptions.queryKey,
    ...(typeof companyOkrQueryFn === 'function'
      ? {
          queryFn: async (ctx) => {
            const originOrg = slug;
            const originEpoch = getCacheEpoch(queryClient);
            try {
              const result = await companyOkrQueryFn(ctx);
              if (!isSameOrgContext(originOrg, activeSlugRef) || getCacheEpoch(queryClient) !== originEpoch) {
                throw new Error('Stale org context');
              }
              return result ?? null;
            } catch (err) {
              if (!isSameOrgContext(originOrg, activeSlugRef) || getCacheEpoch(queryClient) !== originEpoch) {
                throw new Error('Stale org context');
              }
              if (isExpectedHrOkrUnavailableError(err)) {
                return null;
              }
              throw err;
            }
          },
        }
      : {}),
    enabled: companyOkrQueryEnabled,
    retry: false,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    placeholderData: createOrgScopedKeepPreviousData(queryClient, slug, () => readLiveOrgSlug()),
  });

  const allGoals = goalsQuery.data?.goals ?? [];
  const activeGoals = useMemo(
    () => allGoals.filter((goal) => goal.status !== 'archived'),
    [allGoals],
  );
  const prioritizedGoals = useMemo(
    () => prioritizeOverviewGoals(activeGoals, OVERVIEW_OKR_MAX_ITEMS),
    [activeGoals],
  );
  const goalTitleById = useMemo(
    () => new Map(allGoals.map((goal) => [goal.id, goal.title] as const)),
    [allGoals],
  );

  const companyOkrs = useMemo(
    () => (companyOkrQueryEnabled ? selectOverviewCompanyOkrs(companyOkrQuery.data?.objectives ?? []) : []),
    [companyOkrQuery.data?.objectives, companyOkrQueryEnabled],
  );

  const hasProjectGoals = Boolean(goalsQuery.data?.goalsEnabled && prioritizedGoals.length > 0);
  const hasCompanyOkrs = companyOkrs.length > 0;

  if (!queryEnabled || (!hasProjectGoals && !hasCompanyOkrs)) {
    return null;
  }

  const staleCount = activeGoals.filter((goal) => goal.status !== 'achieved' && goal.staleCheckin).length;
  const attentionCount = activeGoals.filter(
    (goal) =>
      goal.status !== 'achieved' &&
      (goal.health === 'off_track' || goal.health === 'at_risk' || goal.status === 'at_risk'),
  ).length;
  const goalsHref = `/${encodeURIComponent(slug)}/projects?tab=goals`;
  const canOpenHrManager = canManageHr ?? companyOkrQuery.data?.canManageAny === true;
  const companyOkrsHref = canOpenHrManager
    ? `/${encodeURIComponent(slug)}/hr/employees`
    : `/${encodeURIComponent(slug)}/hr/my`;

  const companyOkrStrip = hasCompanyOkrs ? (
    <div
      className={cn(hasProjectGoals && 'mt-4 border-t border-border pt-3.5')}
      data-testid="overview-company-okr-strip"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          {hasProjectGoals ? (
            <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <ProjectIcon name="target" className="size-4 text-primary" />
              <span>{t('goals.overviewCard.companyOkrTitle')}</span>
            </h3>
          ) : (
            <h2 id={headingId} className="flex items-center gap-2 text-sm font-semibold text-foreground">
              <ProjectIcon name="target" className="size-4 text-primary" />
              <span>{t('goals.overviewCard.companyOkrTitle')}</span>
            </h2>
          )}
          <p className="text-xs text-muted-foreground">{t('goals.overviewCard.companyOkrSubtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {!hasProjectGoals && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0"
              onClick={() => setRiskDialogSlug(slug)}
              data-testid="overview-okr-vy-risk-btn"
            >
              <ProjectIcon name="sparkles" className="size-3.5 text-primary" />
              <span>{t('okrRisk.triggerBtn')}</span>
            </Button>
          )}
          <a
            href={companyOkrsHref}
            className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 shrink-0')}
            data-testid="overview-company-okr-open-all"
          >
            {t('goals.overviewCard.openCompanyOkrsLink')}
          </a>
        </div>
      </div>

      <ul
        className={cn('mt-3 grid gap-2.5', companyOkrs.length > 1 && 'md:grid-cols-2')}
        aria-label={t('goals.overviewCard.companyOkrTitle')}
        data-testid="overview-company-okr-list"
      >
        {companyOkrs.map((obj) => {
          const alignedProjects = obj.alignedProjects ?? [];
          const summary = resolveOverviewDeliverySummary(alignedProjects, obj.alignedDeliverySummary);
          const deliveryPct = summary.deliveryProgressPct;
          const pctNum = clampProgressPct(deliveryPct);
          const visibleCount = summary.visibleProjectCount;
          const slippingCount = summary.slippingProjectCount;
          const completedTasks = summary.completedTasks;
          const totalTasks = summary.totalTasks;
          const shownProjects = alignedProjects.slice(0, OVERVIEW_COMPANY_OKR_MAX_PROJECT_CHIPS);
          const hiddenProjects = alignedProjects.length - shownProjects.length;

          return (
            <li
              key={obj.id}
              className="flex min-w-0 flex-col justify-between gap-2.5 rounded-lg border border-border bg-muted/20 p-3"
              data-testid={`overview-company-okr-item-${obj.id}`}
            >
              <div className="min-w-0 space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline" className="tabular-nums">
                    {obj.quarter}
                  </Badge>
                  <Badge variant="secondary" className="tabular-nums">
                    {t('goals.overviewCard.companyOkrProgress', { pct: obj.progressPct })}
                  </Badge>
                  <Badge variant="outline" className="tabular-nums" data-testid={`overview-company-okr-count-${obj.id}`}>
                    {t('goals.overviewCard.companyOkrProjectCount', { count: visibleCount })}
                  </Badge>
                  {slippingCount > 0 && (
                    <Badge
                      variant="destructive"
                      className="tabular-nums"
                      data-testid={`overview-company-okr-slipping-${obj.id}`}
                    >
                      {t('goals.overviewCard.companyOkrSlippingCount', { count: slippingCount })}
                    </Badge>
                  )}
                </div>

                <a
                  href={companyOkrsHref}
                  className="block break-words rounded-sm text-sm font-medium text-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:flex max-md:min-h-11 max-md:items-center"
                  data-testid={`overview-company-okr-link-${obj.id}`}
                >
                  {obj.title}
                </a>
              </div>

              <div className="space-y-2">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
                    <span className="font-medium text-foreground" data-testid={`overview-company-okr-delivery-${obj.id}`}>
                      {t('goals.overviewCard.companyOkrDelivery', {
                        pct: deliveryPct,
                        done: String(completedTasks),
                        total: String(totalTasks),
                      })}
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-valuenow={pctNum}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-label={obj.title}
                    className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className={cn(
                        'h-full rounded-full transition-all',
                        slippingCount > 0 ? 'bg-destructive' : 'bg-primary',
                      )}
                      style={{ width: `${pctNum}%` }}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {shownProjects.map((proj) => (
                    <a
                      key={proj.projectId}
                      href={`/${encodeURIComponent(slug)}/projects/${encodeURIComponent(proj.projectId)}`}
                      className={cn(
                        'inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-xs text-foreground transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                        proj.isSlipping
                          ? 'border-destructive/40 bg-destructive/10 hover:bg-destructive/15'
                          : 'border-border bg-background hover:border-primary/40 hover:bg-muted/50',
                      )}
                      data-testid={`overview-company-okr-project-${obj.id}-${proj.projectId}`}
                    >
                      <span className="max-w-36 truncate font-medium">{proj.name}</span>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {`${proj.completionPct}% (${proj.completedTasks}/${proj.totalTasks})`}
                      </span>
                      {proj.isSlipping && (
                        <span className="shrink-0 font-medium text-destructive">
                          {t('goals.overviewCard.companyOkrSlippingTag')}
                        </span>
                      )}
                    </a>
                  ))}
                  {hiddenProjects > 0 && (
                    <Badge variant="outline" className="tabular-nums">
                      {t('goals.overviewCard.companyOkrMoreProjects', { count: String(hiddenProjects) })}
                    </Badge>
                  )}
                </div>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  ) : null;

  return (
    <section aria-labelledby={headingId} className="mt-4" data-testid="overview-okr-card">
      <Card padding="md" className="block border-border bg-card">
        {hasProjectGoals && (
          <>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 id={headingId} className="flex items-center gap-2 text-sm font-semibold text-foreground">
                    <ProjectIcon name="target" className="size-4 text-primary" />
                    <span>{t('goals.overviewCard.title')}</span>
                  </h2>
                  {staleCount > 0 && (
                    <Badge variant="warning" className="tabular-nums" data-testid="overview-okr-stale-count">
                      {t('goals.overviewCard.staleCountBadge', { count: staleCount })}
                    </Badge>
                  )}
                  {attentionCount > 0 && (
                    <Badge variant="outline" className="tabular-nums" data-testid="overview-okr-attention-count">
                      {t('goals.overviewCard.atRiskCountBadge', { count: attentionCount })}
                    </Badge>
                  )}
                </div>
                <p className="text-xs text-muted-foreground">{t('goals.overviewCard.subtitle')}</p>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 shrink-0"
                  onClick={() => setRiskDialogSlug(slug)}
                  data-testid="overview-okr-vy-risk-btn"
                >
                  <ProjectIcon name="sparkles" className="size-3.5 text-primary" />
                  <span>{t('okrRisk.triggerBtn')}</span>
                </Button>
                <a
                  href={goalsHref}
                  className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'min-h-11 shrink-0')}
                  data-testid="overview-okr-open-all"
                >
                  {t('goals.overviewCard.openGoalsLink')}
                </a>
              </div>
            </div>

            <ul
              className={cn('mt-3 grid gap-2.5', prioritizedGoals.length > 1 && 'md:grid-cols-2')}
              aria-label={t('goals.overviewCard.title')}
              data-testid="overview-okr-list"
            >
              {prioritizedGoals.map((goal) => {
                const pctValue = clampProgressPct(goal.computedProgressPct);
                const parentTitle = goal.parentGoalId ? goalTitleById.get(goal.parentGoalId) : undefined;
                const progressMeta = formatGoalProgressMeta(goal, t, f);
                return (
                  <li
                    key={goal.id}
                    className="flex min-w-0 flex-col justify-between gap-2.5 rounded-lg border border-border bg-muted/20 p-3"
                    data-testid={`overview-okr-item-${goal.id}`}
                  >
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {goal.parentGoalId !== null && (
                          <Badge variant="outline" className="text-xs">
                            {t('goals.overviewCard.krTag')}
                          </Badge>
                        )}
                        <GoalHealthBadge health={goal.health} testId={`overview-okr-health-${goal.id}`} />
                        {goal.staleCheckin && (
                          <Badge variant="warning" data-testid={`overview-okr-stale-${goal.id}`}>
                            {t('goals.overviewCard.stalePill')}
                          </Badge>
                        )}
                        {goal.quarter && (
                          <Badge variant="outline" className="tabular-nums">
                            {goal.quarter}
                          </Badge>
                        )}
                      </div>

                      <div className="min-w-0 space-y-0.5">
                        <a
                          href={goalsHref}
                          className="block break-words rounded-sm text-sm font-medium text-foreground hover:text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:flex max-md:min-h-11 max-md:items-center"
                          data-testid={`overview-okr-link-${goal.id}`}
                        >
                          {goal.title}
                        </a>
                        {parentTitle && (
                          <p className="truncate text-xs text-muted-foreground">
                            {t('goals.overviewCard.parentGoalPrefix', { title: parentTitle })}
                          </p>
                        )}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-end justify-between gap-2.5">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
                          <span className="font-medium text-foreground" data-testid={`overview-okr-pct-${goal.id}`}>
                            {t('goals.progressValue', { pct: goal.computedProgressPct })}
                          </span>
                          <span className="truncate text-muted-foreground" data-testid={`overview-okr-meta-${goal.id}`}>
                            {progressMeta}
                          </span>
                        </div>
                        <div
                          role="progressbar"
                          aria-valuenow={pctValue}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-label={goal.title}
                          className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                          data-testid={`overview-okr-progress-${goal.id}`}
                        >
                          <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pctValue}%` }} />
                        </div>
                      </div>

                      {goal.canEdit && goal.status !== 'archived' && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 shrink-0"
                          onClick={() => setCheckinState({ slug, goal })}
                          aria-label={t('goals.overviewCard.checkinAriaLabel', { title: goal.title })}
                          data-testid={`overview-okr-checkin-${goal.id}`}
                        >
                          {t('goals.overviewCard.checkinBtn')}
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>

            {activeGoals.length > prioritizedGoals.length && (
              <p className="mt-2.5 text-xs text-muted-foreground tabular-nums" data-testid="overview-okr-more-hint">
                {t('goals.overviewCard.moreCountHint', {
                  shown: String(prioritizedGoals.length),
                  total: String(activeGoals.length),
                })}
              </p>
            )}
          </>
        )}

        {companyOkrStrip}
      </Card>

      <ProjectGoalCheckinDialog
        goal={activeCheckinGoal}
        orgSlug={slug}
        closeOnSuccess
        onClose={() => setCheckinState(null)}
      />
      <OkrDeliveryRiskDialog
        slug={slug}
        open={riskDialogOpen}
        onOpenChange={(next) => setRiskDialogSlug(next ? slug : null)}
      />
    </section>
  );
}
