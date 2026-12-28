// SPDX-License-Identifier: AGPL-3.0-only
// Active Flows list with status pills, instant Pause/Resume kill switch, guardrail badges, and admin/read-only gating (#13542, Refs #13365).
import { Link } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { FlowRunView, FlowView } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Switch } from '@ludy/ui/components/switch';
import { Empty } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import {
  FLOW_DISPLAY_STATUS_VARIANT,
  FLOW_RUN_STATUS_VARIANT,
  computeFlowRiskSummary,
  deriveFlowDisplayStatus,
  flowI18nKey,
  type FlowDisplayStatus,
} from './flow-catalog.ts';

export interface FlowPendingSummary {
  readonly total: number;
  readonly batchEligible: number;
  readonly singleOnly: number;
}

type StatusFilter = 'all' | 'enabled' | 'paused' | 'error' | 'draft';

export function FlowList({
  slug,
  flows,
  runs,
  pendingByFlow,
  isAdmin,
  togglingFlowId,
  onToggleStatus,
  onEdit,
  onDryRun,
  onInspectRuns,
  onArchive,
  onCreateNew,
}: {
  slug: string;
  flows: readonly FlowView[];
  runs: readonly FlowRunView[];
  pendingByFlow: ReadonlyMap<string, FlowPendingSummary>;
  isAdmin: boolean;
  togglingFlowId: string | null;
  onToggleStatus: (flow: FlowView, enable: boolean) => void;
  onEdit: (flow: FlowView) => void;
  onDryRun: (flow: FlowView) => void;
  onInspectRuns: (flow: FlowView) => void;
  onArchive: (flow: FlowView) => void;
  onCreateNew: () => void;
}) {
  const t = useTranslations('aiFlowsPage');
  const f = useFormat();
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');

  const visibleFlows = useMemo(
    () => flows.filter((flow) => flow.status !== 'archived'),
    [flows],
  );

  const counts = useMemo(() => {
    const map: Record<StatusFilter, number> = { all: visibleFlows.length, enabled: 0, paused: 0, error: 0, draft: 0 };
    for (const flow of visibleFlows) {
      const display = deriveFlowDisplayStatus(flow);
      if (display === 'enabled' || display === 'paused' || display === 'error' || display === 'draft') {
        map[display] += 1;
      }
    }
    return map;
  }, [visibleFlows]);

  const filteredFlows = useMemo(() => {
    if (statusFilter === 'all') return visibleFlows;
    return visibleFlows.filter((flow) => deriveFlowDisplayStatus(flow) === statusFilter);
  }, [visibleFlows, statusFilter]);

  const runsByFlow = useMemo(() => {
    const map = new Map<string, { latest: FlowRunView; totalCount: number; tokensTotal: number }>();
    for (const run of runs) {
      const prev = map.get(run.flowId);
      const tokens = run.aiTokensIn + run.aiTokensOut;
      if (!prev) {
        map.set(run.flowId, { latest: run, totalCount: 1, tokensTotal: tokens });
      } else {
        map.set(run.flowId, {
          latest: prev.latest,
          totalCount: prev.totalCount + 1,
          tokensTotal: prev.tokensTotal + tokens,
        });
      }
    }
    return map;
  }, [runs]);

  if (visibleFlows.length === 0) {
    return (
      <Empty
        title={t('list.emptyTitle')}
        hint={isAdmin ? t('list.emptyHintAdmin') : t('list.emptyHintReadOnly')}
        action={
          isAdmin ? (
            <Button size="lg" className="min-h-11" onClick={onCreateNew} data-testid="flows-empty-create-btn">
              {t('createFlow')}
            </Button>
          ) : undefined
        }
      />
    );
  }

  const filterButtons: readonly { key: StatusFilter; label: string }[] = [
    { key: 'all', label: t('list.filterAll', { count: counts.all }) },
    { key: 'enabled', label: t('list.filterEnabled', { count: counts.enabled }) },
    { key: 'paused', label: t('list.filterPaused', { count: counts.paused }) },
    { key: 'error', label: t('list.filterError', { count: counts.error }) },
    { key: 'draft', label: t('list.filterDraft', { count: counts.draft }) },
  ];

  return (
    <div className="space-y-4" data-testid="flow-list-section">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('list.filterAria')}>
        {filterButtons.map((btn) => (
          <Button
            key={btn.key}
            type="button"
            variant={statusFilter === btn.key ? 'secondary' : 'outline'}
            size="sm"
            className="min-h-11 md:min-h-8"
            aria-pressed={statusFilter === btn.key}
            data-testid={`flow-filter-${btn.key}`}
            onClick={() => setStatusFilter(btn.key)}
          >
            {btn.label}
          </Button>
        ))}
      </div>

      {filteredFlows.length === 0 ? (
        <Empty compact title={t('list.filterEmptyTitle')} />
      ) : (
        <div className="space-y-3">
          {filteredFlows.map((flow) => {
            const displayStatus: FlowDisplayStatus = deriveFlowDisplayStatus(flow);
            const riskSummary = computeFlowRiskSummary(flow.steps);
            const runStats = isAdmin ? runsByFlow.get(flow.id) : undefined;
            const pendingSummary = pendingByFlow.get(flow.id);
            const isEnabled = flow.status === 'enabled';
            const busy = togglingFlowId === flow.id;

            return (
              <Card
                key={flow.id}
                padding="md"
                className="space-y-3"
                data-testid={`flow-card-${flow.id}`}
                data-flow-status={displayStatus}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-base font-medium text-foreground break-words">{flow.name}</h2>
                      <Badge
                        variant={FLOW_DISPLAY_STATUS_VARIANT[displayStatus]}
                        data-testid={`flow-status-pill-${flow.id}`}
                      >
                        {t(`status.${displayStatus}` as never)}
                      </Badge>
                      <Badge variant="outline" data-testid={`flow-trigger-badge-${flow.id}`}>
                        {flow.triggerType === 'schedule' ? t('triggerTypes.schedule') : t('triggerTypes.event')}:{' '}
                        {t(`triggers.${flowI18nKey(flow.triggerEvent)}` as never)}
                      </Badge>
                    </div>
                    {flow.description && (
                      <p className="text-sm text-muted-foreground break-words">{flow.description}</p>
                    )}
                    {flow.pausedReason && (
                      <p className="text-xs text-warning" role="status">
                        {flow.pausedReason === 'consecutive_failures'
                          ? t('pausedReasons.consecutiveFailures')
                          : flow.pausedReason === 'actor_permission_lost'
                            ? t('pausedReasons.actorPermissionLost')
                            : flow.pausedReason === 'edited_requires_reenable'
                              ? t('pausedReasons.editedRequiresReenable')
                              : t('pausedReasons.manual')}
                      </p>
                    )}
                  </div>

                  {isAdmin ? (
                    <div className="flex shrink-0 items-center gap-2">
                      <span className="text-xs text-muted-foreground">
                        {isEnabled ? t('list.toggleOn') : t('list.toggleOff')}
                      </span>
                      <Switch
                        checked={isEnabled}
                        disabled={busy}
                        aria-label={
                          isEnabled
                            ? t('list.pauseAria', { name: flow.name })
                            : t('list.enableAria', { name: flow.name })
                        }
                        data-testid={`flow-toggle-${flow.id}`}
                        onCheckedChange={(checked) => onToggleStatus(flow, checked === true)}
                      />
                    </div>
                  ) : (
                    <Badge variant="secondary" data-testid={`flow-readonly-badge-${flow.id}`}>
                      {t('readOnlyBadge')}
                    </Badge>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {riskSummary.autoCount > 0 && (
                    <Badge variant="success">
                      {t('guardrails.autoRunCount', { count: riskSummary.autoCount })}
                    </Badge>
                  )}
                  {riskSummary.proposalCount > 0 && (
                    <Badge variant="proposal">
                      {t('guardrails.proposalCount', { count: riskSummary.proposalCount })}
                    </Badge>
                  )}
                  {riskSummary.aiCount > 0 && (
                    <Badge variant="brand">
                      {t('guardrails.aiStepCount', { count: riskSummary.aiCount })}
                    </Badge>
                  )}
                  <span className="text-xs text-subtle-foreground">
                    {t('list.stepCount', { count: flow.steps.length })}
                  </span>
                </div>

                {isAdmin && (runStats || (pendingSummary && pendingSummary.total > 0)) && (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                    {runStats && (
                      <div className="flex flex-wrap items-center gap-2">
                        <span>{t('list.lastRun')}:</span>
                        <Badge variant={FLOW_RUN_STATUS_VARIANT[runStats.latest.status]}>
                          {t(`runStatus.${runStats.latest.status}` as never)}
                        </Badge>
                        <span>{f.dateTime(runStats.latest.startedAt)}</span>
                        <span>· {t('list.recentRunsCount', { count: runStats.totalCount })}</span>
                        {runStats.tokensTotal > 0 && (
                          <span>· {t('list.tokensUsed', { count: runStats.tokensTotal })}</span>
                        )}
                      </div>
                    )}
                    {pendingSummary && pendingSummary.total > 0 && (
                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          to="/$slug/inbox"
                          params={{ slug }}
                          search={{ flow: flow.id }}
                          className="inline-flex min-h-11 items-center gap-1 rounded-sm font-medium text-link hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:min-h-0"
                          data-testid={`flow-pending-inbox-link-${flow.id}`}
                        >
                          {t('list.pendingProposalsLink', { count: pendingSummary.total })}
                        </Link>
                        {pendingSummary.batchEligible > 0 && (
                          <Badge variant="outline">
                            {t('list.batchEligibleCount', { count: pendingSummary.batchEligible })}
                          </Badge>
                        )}
                        {pendingSummary.singleOnly > 0 && (
                          <Badge variant="outline">
                            {t('list.singleOnlyCount', { count: pendingSummary.singleOnly })}
                          </Badge>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {isAdmin && (
                  <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 md:min-h-8"
                      data-testid={`flow-dry-run-btn-${flow.id}`}
                      onClick={() => onDryRun(flow)}
                    >
                      {t('actionsUi.dryRun')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 md:min-h-8"
                      data-testid={`flow-runs-btn-${flow.id}`}
                      onClick={() => onInspectRuns(flow)}
                    >
                      {t('actionsUi.history')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 md:min-h-8"
                      data-testid={`flow-edit-btn-${flow.id}`}
                      onClick={() => onEdit(flow)}
                    >
                      {t('actionsUi.edit')}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-11 text-destructive hover:text-destructive md:ml-auto md:min-h-8"
                      data-testid={`flow-archive-btn-${flow.id}`}
                      onClick={() => onArchive(flow)}
                    >
                      {t('actionsUi.archive')}
                    </Button>
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
