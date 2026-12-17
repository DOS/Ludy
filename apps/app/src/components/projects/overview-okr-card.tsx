// SPDX-License-Identifier: AGPL-3.0-only
// Wave 24 Slice 3 (#9478, Refs #9475): OKR & Weekly Check-in Nudge Card on Org Overview.
import { useQuery } from '@tanstack/react-query';
import { useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { ProjectGoalView } from '@ludy/kernel-contract';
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
}: {
  slug: string;
  bootstrapSettled?: boolean;
}) {
  const t = useTranslations('projects');
  const f = useFormat();
  const headingId = useId();
  useModulesVersion();

  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const liveOrg = readLiveOrgSlug();
  const sameOrg = Boolean(slug) && (liveOrg === undefined || liveOrg === slug) && activeSlugRef.current === slug;
  const projectsInstalled = installedModules().includes('projects');
  const queryEnabled = sameOrg && bootstrapSettled && projectsInstalled;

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

  if (!queryEnabled || !goalsQuery.data || !goalsQuery.data.goalsEnabled || prioritizedGoals.length === 0) {
    return null;
  }

  const staleCount = activeGoals.filter((goal) => goal.status !== 'achieved' && goal.staleCheckin).length;
  const attentionCount = activeGoals.filter(
    (goal) =>
      goal.status !== 'achieved' &&
      (goal.health === 'off_track' || goal.health === 'at_risk' || goal.status === 'at_risk'),
  ).length;
  const goalsHref = `/${encodeURIComponent(slug)}/projects?tab=goals`;

  return (
    <section aria-labelledby={headingId} className="mt-4" data-testid="overview-okr-card">
      <Card padding="md" className="block border-border bg-card">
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
