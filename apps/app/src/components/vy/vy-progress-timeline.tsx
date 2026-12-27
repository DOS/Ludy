// SPDX-License-Identifier: AGPL-3.0-only
// Vertical start-to-finish progress timeline for the Vy Workspace v2 Right-Side Lifecycle Drawer (#13279).
// Collapses earlier completed steps when > 3 completed steps precede active/recent steps.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { VyTimelineStep } from '@ludy/kernel-contract';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { PHONE_TARGET } from '../../lib/touch-target.ts';

export interface VyProgressTimelineProps {
  steps: readonly VyTimelineStep[];
}

const VISIBLE_TAIL_COUNT = 2;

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

export function VyProgressTimeline({ steps }: VyProgressTimelineProps) {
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
              <div className="min-w-0 flex-1 space-y-0.5 pb-0.5">
                <p className="text-sm leading-snug text-foreground">{step.summary}</p>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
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
