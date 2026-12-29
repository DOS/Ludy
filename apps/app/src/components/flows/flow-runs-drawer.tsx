// SPDX-License-Identifier: AGPL-3.0-only
// Admin-only Run History & Step Trace drawer with confidential-redacted badges, safe deep links, and Approval Inbox bridge (#13542, Refs #13365).
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { FlowRunView, FlowStepRunView, FlowView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Empty, ListSkeleton, LoadError } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { orpc } from '../../lib/api.ts';
import {
  FLOW_RUN_STATUS_VARIANT,
  buildStepDeepLink,
  flowI18nKey,
  formatSummaryEntries,
  isConfidentialTrigger,
} from './flow-catalog.ts';
import { describeRunReason, describeStepReason, type FlowReasonTone } from './flow-run-reason.ts';

const REASON_CLASS: Readonly<Record<FlowReasonTone, string>> = {
  error: 'text-destructive',
  warning: 'text-warning',
  note: 'text-muted-foreground',
};

export interface FlowPendingProposalRef {
  readonly id: string;
  readonly title: string;
  readonly batchEligible: boolean;
}

function StepTraceItem({
  slug,
  run,
  step,
  confidential,
}: {
  slug: string;
  run: FlowRunView;
  step: FlowStepRunView;
  confidential: boolean;
}) {
  const t = useTranslations('aiFlowsPage');
  const reason = describeStepReason(step, run, useTranslations());
  const deepLink = buildStepDeepLink(slug, step);
  const outputEntries = formatSummaryEntries(step.outputSummary);
  const isRedacted = confidential;

  return (
    <li
      className="space-y-2 rounded-lg border border-border bg-card p-3 text-xs"
      data-testid={`trace-step-${step.id}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="outline">#{step.stepIndex + 1}</Badge>
          <span className="font-medium text-foreground">
            {t(`actions.${flowI18nKey(step.actionType)}` as never)}
          </span>
          <Badge variant={step.riskTier === 'R2' || step.riskTier === 'R3' ? 'proposal' : 'secondary'}>
            {step.riskTier}
          </Badge>
          <Badge variant={step.executionMode === 'proposal_enqueued' ? 'proposal' : 'brand'}>
            {t(`stepModes.${step.executionMode}` as never)}
          </Badge>
          {step.taintedOutput && (
            <Badge variant="warning" data-testid={`trace-step-tainted-${step.id}`}>
              {t('trace.taintedBadge')}
            </Badge>
          )}
        </div>
        <Badge
          variant={
            step.status === 'succeeded'
              ? 'success'
              : step.status === 'waiting_approval'
                ? 'proposal'
                : step.status === 'failed' || step.status === 'refused'
                  ? 'destructive'
                  : 'secondary'
          }
        >
          {t(`stepStatus.${step.status}` as never)}
        </Badge>
      </div>

      {isRedacted && (
        <p className="text-muted-foreground" data-testid={`trace-step-redacted-${step.id}`}>
          {t('trace.confidentialRedacted')}
        </p>
      )}

      {!confidential && outputEntries.length > 0 && (
        <dl className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
          {outputEntries.map((entry) => (
            <div key={entry.key} className="flex items-center gap-1">
              <dt className="font-medium text-foreground">{entry.key}:</dt>
              <dd className="break-all">{entry.value}</dd>
            </div>
          ))}
        </dl>
      )}

      {reason && (
        <p className={REASON_CLASS[reason.tone]} data-testid={`trace-step-reason-${step.id}`} data-tone={reason.tone}>
          {reason.text}
        </p>
      )}

      {deepLink && (
        <div>
          {deepLink.kind === 'proposal' && (
            <Link
              to={deepLink.to}
              params={deepLink.params}
              className="inline-flex min-h-11 items-center rounded-sm font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
              data-testid={`trace-step-link-${step.id}`}
            >
              {t('trace.openProposal')}
            </Link>
          )}
          {deepLink.kind === 'task' && (
            <Link
              to={deepLink.to}
              params={deepLink.params}
              className="inline-flex min-h-11 items-center rounded-sm font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
              data-testid={`trace-step-link-${step.id}`}
            >
              {t('trace.openTask')}
            </Link>
          )}
          {deepLink.kind === 'project' && (
            <Link
              to={deepLink.to}
              params={deepLink.params}
              className="inline-flex min-h-11 items-center rounded-sm font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
              data-testid={`trace-step-link-${step.id}`}
            >
              {t('trace.openProject')}
            </Link>
          )}
          {deepLink.kind === 'deal' && (
            <Link
              to={deepLink.to}
              params={deepLink.params}
              className="inline-flex min-h-11 items-center rounded-sm font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
              data-testid={`trace-step-link-${step.id}`}
            >
              {t('trace.openDeal')}
            </Link>
          )}
        </div>
      )}
    </li>
  );
}

export function FlowRunsDrawer({
  slug,
  flow,
  open,
  pendingProposals,
  onOpenChange,
}: {
  slug: string;
  flow: FlowView | null;
  open: boolean;
  pendingProposals: readonly FlowPendingProposalRef[];
  onOpenChange: (open: boolean) => void;
}) {
  const t = useTranslations('aiFlowsPage');
  const common = useTranslations('common');
  const tAll = useTranslations();
  const f = useFormat();
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);

  useEffect(() => {
    setExpandedRunId(null);
  }, [flow?.id, open]);

  const runsQuery = useQuery({
    ...orpc.flows.runsList.queryOptions({
      input: flow ? { flowId: flow.id, limit: 30 } : { limit: 30 },
    }),
    enabled: open && flow !== null,
    refetchInterval: 15_000,
  });

  const batchProposals = pendingProposals.filter((p) => p.batchEligible);
  const singleProposals = pendingProposals.filter((p) => !p.batchEligible);

  function durationLabel(run: FlowRunView): string | null {
    if (!run.finishedAt) return null;
    const ms = Date.parse(run.finishedAt) - Date.parse(run.startedAt);
    if (!Number.isFinite(ms) || ms < 0) return null;
    return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent closeLabel={common('close')} className="sm:max-w-2xl" data-testid="flow-runs-drawer">
        <SheetHeader>
          <SheetTitle>
            {flow ? t('trace.drawerTitle', { name: flow.name }) : t('trace.drawerFallbackTitle')}
          </SheetTitle>
          <SheetDescription>{t('trace.drawerSubtitle')}</SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4">
          {flow && pendingProposals.length > 0 && (
            <Card padding="sm" className="space-y-2.5" data-testid="trace-pending-proposals-bridge">
              <p className="text-xs font-medium text-foreground">
                {t('trace.pendingProposalsTitle', { count: pendingProposals.length })}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                {batchProposals.length > 0 && (
                  <Link
                    to="/$slug/inbox"
                    params={{ slug }}
                    search={{ flow: flow.id }}
                    className="inline-flex min-h-11 items-center rounded-lg border border-border bg-secondary px-3 py-1.5 text-xs font-medium text-secondary-foreground hover:bg-secondary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
                    data-testid="trace-batch-approve-link"
                  >
                    {t('trace.batchApproveLink', { count: batchProposals.length })}
                  </Link>
                )}
                {singleProposals.length > 0 && (
                  <Link
                    to="/$slug/inbox"
                    params={{ slug }}
                    search={{ flow: flow.id }}
                    className="inline-flex min-h-11 items-center rounded-lg border border-proposal/40 bg-proposal/10 px-3 py-1.5 text-xs font-medium text-proposal hover:bg-proposal/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-8"
                    data-testid="trace-single-approve-link"
                  >
                    {t('trace.singleApproveLink', { count: singleProposals.length })}
                  </Link>
                )}
              </div>
              {singleProposals.length > 0 && (
                <ul className="space-y-1 text-xs">
                  {singleProposals.slice(0, 5).map((p) => (
                    <li key={p.id}>
                      <Link
                        to="/$slug/inbox/$id"
                        params={{ slug, id: p.id }}
                        className="inline-flex min-h-11 items-center rounded-sm text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
                      >
                        {p.title}
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          )}

          {runsQuery.isPending ? (
            <ListSkeleton />
          ) : runsQuery.error ? (
            <LoadError
              error={runsQuery.error}
              refetch={runsQuery.refetch}
              isFetching={runsQuery.isFetching}
            />
          ) : (runsQuery.data?.length ?? 0) === 0 ? (
            <Empty compact title={t('trace.emptyTitle')} hint={t('trace.emptyHint')} />
          ) : (
            <div className="space-y-3">
              {(runsQuery.data ?? []).map((run, idx) => {
                const expanded = expandedRunId === run.id || (expandedRunId === null && idx === 0);
                const steps = run.steps ?? [];
                const confidential = isConfidentialTrigger(run.triggerEventType);
                const duration = durationLabel(run);
                const reason = describeRunReason(run, tAll);
                const totalTokens = run.aiTokensIn + run.aiTokensOut;

                return (
                  <Card key={run.id} padding="sm" className="space-y-2.5" data-testid={`trace-run-${run.id}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant={FLOW_RUN_STATUS_VARIANT[run.status]}>
                          {t(`runStatus.${run.status}` as never)}
                        </Badge>
                        <span className="text-xs font-medium text-foreground">
                          {f.dateTime(run.startedAt)}
                        </span>
                        {duration && <span className="text-xs text-muted-foreground">· {duration}</span>}
                        {totalTokens > 0 && (
                          <span className="text-xs text-muted-foreground">
                            · {t('list.tokensUsed', { count: totalTokens })}
                          </span>
                        )}
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 md:min-h-7"
                        aria-expanded={expanded}
                        data-testid={`trace-run-toggle-${run.id}`}
                        onClick={() => setExpandedRunId(expanded ? '__none__' : run.id)}
                      >
                        {expanded ? t('trace.hideSteps') : t('trace.showSteps', { count: steps.length })}
                      </Button>
                    </div>

                    {reason && (
                      <p
                        className={`text-xs ${REASON_CLASS[reason.tone]}`}
                        data-testid={`trace-run-reason-${run.id}`}
                        data-tone={reason.tone}
                      >
                        {reason.text}
                      </p>
                    )}

                    {confidential && (
                      <Badge variant="warning" data-testid={`trace-run-confidential-${run.id}`}>
                        {t('trace.confidentialRunBadge')}
                      </Badge>
                    )}

                    {expanded && (
                      <div className="space-y-2 border-t border-border/60 pt-2.5">
                        {steps.length === 0 ? (
                          <p className="text-xs text-muted-foreground">{t('trace.noStepsRecorded')}</p>
                        ) : (
                          <ol className="space-y-2">
                            {steps.map((step) => (
                              <StepTraceItem
                                key={step.id}
                                slug={slug}
                                run={run}
                                step={step}
                                confidential={confidential}
                              />
                            ))}
                          </ol>
                        )}
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
