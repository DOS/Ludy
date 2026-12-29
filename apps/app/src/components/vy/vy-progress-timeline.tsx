// SPDX-License-Identifier: AGPL-3.0-only
// Vertical start-to-finish progress timeline for the Vy Workspace v2 Right-Side Lifecycle Drawer (#13279, #13543).
// Collapses earlier completed steps when > 3 completed steps precede active/recent steps, and renders
// multi-coworker delegation hops (Vy -> Ly / Dy / Uy) with status pills, record counts, token cost, and safe links.
import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type { CoworkerKey, VyRoutineDelegationStatus, VyTimelineStep } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { todayPath } from '../../lib/today.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { resolveCoworkerDisplayName } from '../../lib/vy-routines.ts';
import { safeTodayHref } from '../../lib/vy-today.ts';

export interface VyProgressTimelineProps {
  steps: readonly VyTimelineStep[];
  slug?: string | undefined;
  canManageCoworkers?: boolean | undefined;
  coworkerNames?: Partial<Record<CoworkerKey, string>> | undefined;
}

const VISIBLE_TAIL_COUNT = 2;

function delegationBadgeVariant(
  status: VyRoutineDelegationStatus,
): 'brand' | 'proposal' | 'success' | 'outline' | 'destructive' {
  switch (status) {
    case 'running':
      return 'brand';
    case 'waiting_approval':
      return 'proposal';
    case 'completed':
      return 'success';
    case 'skipped_unhired':
      return 'outline';
    case 'failed':
      return 'destructive';
  }
}

function StepGlyph({ status }: { status: VyTimelineStep['status'] }) {
  if (status === 'done') {
    return (
      <span
        aria-hidden="true"
        data-step-status="done"
        className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-success/40 bg-success/10 text-xs font-semibold text-success"
      >
        ✓
      </span>
    );
  }
  if (status === 'active') {
    return (
      <span
        aria-hidden="true"
        data-step-status="active"
        className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-primary/40 bg-primary/10"
      >
        <span className="size-2 rounded-full bg-primary motion-safe:animate-pulse" />
      </span>
    );
  }
  if (status === 'needs_attention') {
    return (
      <span
        aria-hidden="true"
        data-step-status="needs_attention"
        className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-warning/40 bg-warning/15"
      >
        <span className="size-2 rounded-full bg-warning" />
      </span>
    );
  }
  if (status === 'failed') {
    return (
      <span
        aria-hidden="true"
        data-step-status="failed"
        className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-destructive/40 bg-destructive/10 text-xs font-bold text-destructive"
      >
        !
      </span>
    );
  }
  return (
    <span
      aria-hidden="true"
      data-step-status="upcoming"
      className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-xs text-muted-foreground"
    >
      ○
    </span>
  );
}

export function VyProgressTimeline({
  steps,
  slug,
  canManageCoworkers = false,
  coworkerNames,
}: VyProgressTimelineProps) {
  const t = useTranslations('vyWorkspace.drawer');
  const f = useFormat();
  const [expandedEarlier, setExpandedEarlier] = useState(false);

  if (steps.length === 0) {
    return (
      <p data-testid="vy-timeline-empty" className="text-xs text-muted-foreground">
        {t('noSteps')}
      </p>
    );
  }

  // Collapse leading completed steps when there are more than 3 steps total and leading steps are all done.
  const firstNonDoneIndex = steps.findIndex((step) => step.status !== 'done');
  const collapseCutoff =
    firstNonDoneIndex === -1
      ? Math.max(0, steps.length - VISIBLE_TAIL_COUNT)
      : Math.max(0, firstNonDoneIndex - 1);
  const canCollapse = collapseCutoff >= 2;
  const hiddenCount = canCollapse && !expandedEarlier ? collapseCutoff : 0;
  const visibleSteps = hiddenCount > 0 ? steps.slice(hiddenCount) : steps;

  return (
    <div data-testid="vy-progress-timeline" className="space-y-2">
      {canCollapse ? (
        <button
          type="button"
          aria-expanded={expandedEarlier}
          data-testid="vy-timeline-toggle-earlier"
          onClick={() => setExpandedEarlier((prev) => !prev)}
          className={cn(
            'inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
            PHONE_TARGET,
          )}
        >
          <NavIcon
            name="chevronRight"
            className={cn(
              'size-3.5 transition-transform motion-reduce:transition-none',
              expandedEarlier && 'rotate-90',
            )}
          />
          <span>
            {expandedEarlier ? t('hideEarlierSteps') : t('earlierSteps', { count: String(collapseCutoff) })}
          </span>
        </button>
      ) : null}

      <ol className="space-y-2.5">
        {visibleSteps.map((step, index) => {
          const isLast = index === visibleSteps.length - 1;
          const actorLabel =
            step.coworkerName ??
            (step.actorType === 'user' && step.isCurrentUser === false
              ? t('stepActors.member')
              : t(`stepActors.${step.actorType}`));
          const hasDelegationHop = Boolean(step.delegatedFromCoworker || step.delegatedToCoworker);
          const fromLabel = step.delegatedFromCoworker
            ? resolveCoworkerDisplayName(step.delegatedFromCoworker, coworkerNames)
            : resolveCoworkerDisplayName('gm', coworkerNames);
          const toLabel = step.delegatedToCoworker
            ? resolveCoworkerDisplayName(step.delegatedToCoworker, coworkerNames)
            : null;
          const safeDeepLink = step.deepLink && slug ? safeTodayHref(step.deepLink) : null;
          const resolvedDeepLink = safeDeepLink && slug ? todayPath(slug, safeDeepLink) : null;
          const hasCounts =
            (step.recordsReadCount !== null && step.recordsReadCount !== undefined) ||
            (step.tokenCost !== null && step.tokenCost !== undefined);
          return (
            <li
              key={step.id}
              data-testid="vy-timeline-step"
              className="relative flex items-start gap-2.5"
            >
              {!isLast ? (
                <span
                  aria-hidden="true"
                  className="absolute top-6 bottom-[-0.75rem] left-[0.6rem] w-px bg-border"
                />
              ) : null}
              <StepGlyph status={step.status} />
              <div className="min-w-0 flex-1 space-y-1 pb-0.5">
                {hasDelegationHop || step.delegationStatus ? (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {hasDelegationHop && toLabel ? (
                      <Badge
                        variant="secondary"
                        data-testid="vy-timeline-delegation-hop"
                        className="font-medium"
                      >
                        {`${fromLabel} -> ${toLabel}`}
                      </Badge>
                    ) : null}
                    {step.delegationStatus ? (
                      <Badge
                        variant={delegationBadgeVariant(step.delegationStatus)}
                        data-testid="vy-timeline-delegation-status"
                      >
                        {t(`delegationStatuses.${step.delegationStatus}`)}
                      </Badge>
                    ) : null}
                  </div>
                ) : null}

                <p className="text-sm leading-snug text-foreground break-words">{step.summary}</p>

                {hasCounts ? (
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                    {step.recordsReadCount !== null && step.recordsReadCount !== undefined ? (
                      <span data-testid="vy-timeline-records-read">
                        {t('recordsRead', { count: f.number(step.recordsReadCount) })}
                      </span>
                    ) : null}
                    {step.tokenCost !== null && step.tokenCost !== undefined ? (
                      <span data-testid="vy-timeline-token-cost">
                        {t('tokenCost', { count: f.number(step.tokenCost) })}
                      </span>
                    ) : null}
                  </div>
                ) : null}

                {resolvedDeepLink ? (
                  <div>
                    <Link
                      to={resolvedDeepLink as never}
                      data-testid="vy-timeline-step-link"
                      className={cn(
                        'inline-flex items-center gap-1 text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        PHONE_TARGET,
                      )}
                    >
                      <span>{t('openStepLink')}</span>
                      <NavIcon name="chevronRight" className="size-3" />
                    </Link>
                  </div>
                ) : null}

                {step.delegationStatus === 'skipped_unhired' &&
                step.delegatedToCoworker &&
                step.delegatedToCoworker !== 'gm' &&
                canManageCoworkers &&
                slug ? (
                  <div>
                    <Link
                      to="/$slug/agents"
                      params={{ slug }}
                      data-testid="vy-timeline-enable-coworker-link"
                      className={cn(
                        'inline-flex items-center gap-1 text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        PHONE_TARGET,
                      )}
                    >
                      <span>{t('enableCoworkerLink')}</span>
                      <NavIcon name="chevronRight" className="size-3" />
                    </Link>
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                  {/* The glyph is decoration; a delegation badge above already says the state in words. */}
                  {step.delegationStatus ? null : (
                    <>
                      <span data-testid="vy-timeline-step-status" className="font-medium">
                        {t(`stepStatuses.${step.status}`)}
                      </span>
                      <span aria-hidden="true">·</span>
                    </>
                  )}
                  <span>{actorLabel}</span>
                  <span aria-hidden="true">·</span>
                  <time dateTime={step.occurredAt} className="tabular-nums">
                    {f.dateTime(step.occurredAt)}
                  </time>
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
