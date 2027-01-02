// SPDX-License-Identifier: AGPL-3.0-only
// Vy Routines Slice 3 Panel inside Vy Workspace v2 (/$slug/vy, #13543, Refs #13366):
// - Active / paused / halted routines list with status pills, org-timezone next run, 1-click Pause/Resume,
//   Edit/Archive, and 1-click "Chạy thử ngay" (kernel.vy.routine.run_now).
// - Curated Starter Routines Gallery (1-click activation < 30s) with COWORKER_ROSTER badges and
//   unhired fallback note (/$slug/agents activation link gated strictly to owner/admin).
// - Recent routine runs list & expandable run detail with proposal deep links and jump to VyActivityDrawer.
// Hard DESIGN.md 1.1 rule: zero "Hỏi Ly" / "Hỏi Dy" / "Hỏi Uy" buttons or separate coworker chat drawers.
import { useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import {
  NAMED_COWORKER_KEYS,
  VY_ROUTINE_STARTERS,
  type CoworkerKey,
  type CoworkerReadinessItem,
  type VyRoutineRunStatus,
  type VyRoutineStarterDefinition,
  type VyRoutineStatus,
  type VyRoutineView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { ClockIcon } from '@ludy/ui/components/clock-icon';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { RepeatIcon } from '@ludy/ui/components/repeat-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat, useLocaleSetting } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { getConfig } from '../../lib/auth.ts';
import { listCoworkers, type CoworkerEntitlementView } from '../../lib/coworker-chat.ts';
import { pollEvery, SAFETY_POLL_MS, useStreamLive } from '../../lib/stream-hook.ts';
import { toast } from '../../lib/toast.ts';
import { todayPath } from '../../lib/today.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import {
  coworkerReadinessBadgeVariant,
  DEFAULT_ROUTINE_TIMEZONE,
  extractRoutineCoworkers,
  findUnavailableAddOnCoworkers,
  formatMicroUsdToUsdString,
  formatRoutineDateTimeInTimezone,
  isPrivateHrPulseStarter,
  isRoutineStarterActive,
  resolveCoworkerDisplayName,
  resolveLiveCoworkerReadinessState,
  resolveStarterPersistedKind,
} from '../../lib/vy-routines.ts';
import { safeTodayHref } from '../../lib/vy-today.ts';
import { Empty, ErrorText, PageHeader } from '../ui.tsx';
import { VyRoutineBatchCard } from './vy-routine-batch-card.tsx';
import { VyRoutineDraftCard } from './vy-routine-draft-card.tsx';
import { VyRoutineEditorDialog } from './vy-routine-editor-dialog.tsx';
import { VyHrOpsDispatchPanel } from './vy-hr-ops-dispatch-panel.tsx';
import { VySignOpsDispatchPanel } from './vy-sign-ops-dispatch-panel.tsx';

export interface VyRoutinesPanelProps {
  orgId: string;
  slug: string;
  currentUserId?: string | null | undefined;
  canUseVy: boolean;
  permissionsLoaded?: boolean | undefined;
  /** True when the caller has whole-org scope ('*'); false for branch/entity-scoped writers. */
  wholeOrgScope?: boolean | undefined;
  /** True for non-viewer roles with vy.use (owner, admin, member). */
  canMutateRoutines: boolean;
  /** True strictly for owner / admin; gates /$slug/agents coworker activation links and ownership takeover. */
  canManageCoworkers: boolean;
  coworkerNames: Partial<Record<CoworkerKey, string>>;
  highlightedRoutineId?: string | null | undefined;
  onBackToChat: () => void;
  onInspectRoutineRun: (runId: string, requestOrgId?: string) => void;
}

type RoutineStatusFilter = 'all' | 'active' | 'paused' | 'halted';

const STATUS_FILTERS: readonly RoutineStatusFilter[] = ['all', 'active', 'paused', 'halted'];

function routineStatusBadgeVariant(
  status: VyRoutineStatus,
): 'success' | 'secondary' | 'warning' | 'outline' {
  switch (status) {
    case 'active':
      return 'success';
    case 'paused':
      return 'secondary';
    case 'halted_permission':
    case 'halted_kill_switch':
      return 'warning';
    default:
      return 'outline';
  }
}

function runStatusBadgeVariant(
  status: VyRoutineRunStatus,
): 'brand' | 'proposal' | 'success' | 'warning' | 'destructive' | 'secondary' {
  switch (status) {
    case 'queued':
    case 'running':
      return 'brand';
    case 'waiting_approval':
      return 'proposal';
    case 'completed':
      return 'success';
    case 'partial':
    case 'halted':
      return 'warning';
    case 'failed':
      return 'destructive';
    default:
      return 'secondary';
  }
}

function isHaltedStatus(status: VyRoutineStatus): boolean {
  return status === 'halted_permission' || status === 'halted_kill_switch';
}

function needsOwnerTakeover(routine: VyRoutineView): boolean {
  return (
    routine.status === 'halted_permission' &&
    (routine.haltReason === 'owner_removed' ||
      routine.haltReason === 'owner_lost_vy_use' ||
      routine.haltReason === 'owner_role_downgraded' ||
      routine.haltReason === 'owner_entity_scope_changed')
  );
}

function resolveStarterCopy(
  t: ReturnType<typeof useTranslations<'vyWorkspace.routines'>>,
  starterKind: VyRoutineStarterDefinition['starterKind'],
): { name: string; description: string; instruction: string; scheduleLabel: string } {
  switch (starterKind) {
    case 'morning_executive_brief':
      return {
        name: t('starters.morning_executive_brief.name'),
        description: t('starters.morning_executive_brief.description'),
        instruction: t('starters.morning_executive_brief.instruction'),
        scheduleLabel: t('starters.morning_executive_brief.scheduleLabel'),
      };
    case 'weekly_pipeline_stale_deals':
      return {
        name: t('starters.weekly_pipeline_stale_deals.name'),
        description: t('starters.weekly_pipeline_stale_deals.description'),
        instruction: t('starters.weekly_pipeline_stale_deals.instruction'),
        scheduleLabel: t('starters.weekly_pipeline_stale_deals.scheduleLabel'),
      };
    case 'weekly_receivables_cash_risk':
      return {
        name: t('starters.weekly_receivables_cash_risk.name'),
        description: t('starters.weekly_receivables_cash_risk.description'),
        instruction: t('starters.weekly_receivables_cash_risk.instruction'),
        scheduleLabel: t('starters.weekly_receivables_cash_risk.scheduleLabel'),
      };
    case 'weekly_content_campaign_pace':
      return {
        name: t('starters.weekly_content_campaign_pace.name'),
        description: t('starters.weekly_content_campaign_pace.description'),
        instruction: t('starters.weekly_content_campaign_pace.instruction'),
        scheduleLabel: t('starters.weekly_content_campaign_pace.scheduleLabel'),
      };
    case 'weekly_teamwork_blockers':
      return {
        name: t('starters.weekly_teamwork_blockers.name'),
        description: t('starters.weekly_teamwork_blockers.description'),
        instruction: t('starters.weekly_teamwork_blockers.instruction'),
        scheduleLabel: t('starters.weekly_teamwork_blockers.scheduleLabel'),
      };
    case 'weekly_hr_operations_pulse':
      return {
        name: t('starters.weekly_hr_operations_pulse.name'),
        description: t('starters.weekly_hr_operations_pulse.description'),
        instruction: t('starters.weekly_hr_operations_pulse.instruction'),
        scheduleLabel: t('starters.weekly_hr_operations_pulse.scheduleLabel'),
      };
    case 'weekly_sign_ops_pulse':
      return {
        name: t('starters.weekly_sign_ops_pulse.name'),
        description: t('starters.weekly_sign_ops_pulse.description'),
        instruction: t('starters.weekly_sign_ops_pulse.instruction'),
        scheduleLabel: t('starters.weekly_sign_ops_pulse.scheduleLabel'),
      };
    case 'weekly_tax_calendar_readiness':
      return {
        name: t('starters.weekly_tax_calendar_readiness.name'),
        description: t('starters.weekly_tax_calendar_readiness.description'),
        instruction: t('starters.weekly_tax_calendar_readiness.instruction'),
        scheduleLabel: t('starters.weekly_tax_calendar_readiness.scheduleLabel'),
      };
    case 'monthly_finance_close_check':
      return {
        name: t('starters.monthly_finance_close_check.name'),
        description: t('starters.monthly_finance_close_check.description'),
        instruction: t('starters.monthly_finance_close_check.instruction'),
        scheduleLabel: t('starters.monthly_finance_close_check.scheduleLabel'),
      };
    case 'weekly_cash_risk_check':
      return {
        name: t('starters.weekly_cash_risk_check.name'),
        description: t('starters.weekly_cash_risk_check.description'),
        instruction: t('starters.weekly_cash_risk_check.instruction'),
        scheduleLabel: t('starters.weekly_cash_risk_check.scheduleLabel'),
      };
    case 'morning_ops_executive_digest':
      return {
        name: t('starters.morning_ops_executive_digest.name'),
        description: t('starters.morning_ops_executive_digest.description'),
        instruction: t('starters.morning_ops_executive_digest.instruction'),
        scheduleLabel: t('starters.morning_ops_executive_digest.scheduleLabel'),
      };
    case 'monthly_ops_close_pulse':
      return {
        name: t('starters.monthly_ops_close_pulse.name'),
        description: t('starters.monthly_ops_close_pulse.description'),
        instruction: t('starters.monthly_ops_close_pulse.instruction'),
        scheduleLabel: t('starters.monthly_ops_close_pulse.scheduleLabel'),
      };
    case 'weekly_compliance_and_contracts_check':
      return {
        name: t('starters.weekly_compliance_and_contracts_check.name'),
        description: t('starters.weekly_compliance_and_contracts_check.description'),
        instruction: t('starters.weekly_compliance_and_contracts_check.instruction'),
        scheduleLabel: t('starters.weekly_compliance_and_contracts_check.scheduleLabel'),
      };
  }
}

function readConfigProvisioning(): boolean {
  try {
    return getConfig().externalAgentProvisioning === true;
  } catch {
    return false;
  }
}

function RoutineRunInlineDetail({
  runId,
  orgId,
  slug,
  canRejectProposals,
  showBatchCardInline,
  coworkerNames,
  onSettled,
  onInspectRoutineRun,
}: {
  runId: string;
  orgId: string;
  slug: string;
  canRejectProposals: boolean;
  showBatchCardInline: boolean;
  coworkerNames: Partial<Record<CoworkerKey, string>>;
  onSettled: () => void;
  onInspectRoutineRun: (runId: string, requestOrgId?: string) => void;
}) {
  const t = useTranslations('vyWorkspace.routines');
  const f = useFormat();

  const detailQuery = useQuery({
    ...orpc.vy.routines.runDetail.queryOptions({ input: { runId } }),
    staleTime: 10_000,
    refetchInterval: (query) => {
      const status = query.state.data?.run?.status;
      return status === 'queued' || status === 'running' ? 10_000 : false;
    },
    retry: false,
  });

  // Reactive cache subscription to VyRoutineBatchCard's query without firing a duplicate network request.
  const cachedBatchQuery = useQuery({
    ...orpc.vy.routines.runProposals.queryOptions({ input: { runId } }),
    enabled: false,
  });

  if (detailQuery.isPending) {
    return (
      <div aria-busy="true" data-testid={`vy-routine-run-detail-loading-${runId}`} className="space-y-2 border-t border-border/60 pt-3">
        <Skeleton className="h-4 w-4/5" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    );
  }

  if (detailQuery.isError || !detailQuery.data) {
    return (
      <div className="border-t border-border/60 pt-3">
        <ErrorText>{detailQuery.error ? errorMessage(detailQuery.error) : t('runs.detailLoadError')}</ErrorText>
      </div>
    );
  }

  const { run, proposals } = detailQuery.data;
  const linkedTaskHref = run.linkedTaskId ? safeTodayHref(`/tasks/${encodeURIComponent(run.linkedTaskId)}`) : null;
  const usdCost = formatMicroUsdToUsdString(run.aiCostMicrousd);
  const batchQueryLoaded = cachedBatchQuery.status === 'success';
  const renderBatchCardHere = !showBatchCardInline && proposals.length > 0;
  const showFallbackProposalLinks = proposals.length > 0 && !batchQueryLoaded && !renderBatchCardHere;

  return (
    <div data-testid={`vy-routine-run-detail-${run.id}`} className="space-y-3 border-t border-border/60 pt-3 text-xs">
      {run.summary ? (
        <p className="leading-relaxed text-foreground whitespace-pre-wrap">{run.summary}</p>
      ) : (
        <p className="text-muted-foreground">{t('runs.noSummaryYet')}</p>
      )}

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground tabular-nums">
        <span>{t('runs.tokensMeta', { count: f.number(run.aiTokensUsed) })}</span>
        {usdCost !== '0' ? (
          <span>{t('runs.costMeta', { amount: f.aiAmount(usdCost) })}</span>
        ) : null}
        {run.errorCode ? (
          <span className="text-destructive">{t('runs.errorMeta', { code: run.errorCode })}</span>
        ) : null}
      </div>

      {linkedTaskHref ? (
        <div>
          <Link
            to={todayPath(slug, linkedTaskHref) as never}
            data-testid={`vy-routine-run-task-link-${run.id}`}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-background px-2.5 py-1.5 text-xs font-medium text-foreground transition-colors motion-reduce:transition-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
              PHONE_TARGET,
            )}
          >
            <NavIcon name="tasks" className="size-3.5 text-muted-foreground" />
            <span>{t('runs.openLinkedTask')}</span>
          </Link>
        </div>
      ) : null}

      {renderBatchCardHere ? (
        <VyRoutineBatchCard
          runId={run.id}
          slug={slug}
          canReject={canRejectProposals}
          coworkerNames={coworkerNames}
          onSettled={onSettled}
        />
      ) : null}

      {showFallbackProposalLinks ? (
        <div data-testid={`vy-routine-run-proposals-${run.id}`} className="space-y-1.5">
          <p className="font-medium text-foreground">
            {t('runs.proposalsHeading', { count: String(proposals.length) })}
          </p>
          <ul className="space-y-1">
            {proposals.map((link) => {
              const safeHref = safeTodayHref(`/inbox/${encodeURIComponent(link.proposalId)}`);
              const actorName = resolveCoworkerDisplayName(link.coworkerKey, coworkerNames);
              return (
                <li key={link.id}>
                  {safeHref ? (
                    <Link
                      to={todayPath(slug, safeHref) as never}
                      data-testid={`vy-routine-run-proposal-link-${link.proposalId}`}
                      className={cn(
                        'flex items-center justify-between gap-2 rounded-lg border border-border/70 bg-background px-2.5 py-1.5 text-xs text-foreground transition-colors motion-reduce:transition-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        PHONE_TARGET,
                      )}
                    >
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {t('runs.proposalItemLabel', { coworker: actorName })}
                      </span>
                      <NavIcon name="chevronRight" className="size-3.5 shrink-0 text-muted-foreground" />
                    </Link>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => onInspectRoutineRun(run.id, orgId)}
          data-testid={`vy-routine-run-open-timeline-${run.id}`}
          className={cn('h-8 text-xs', PHONE_TARGET)}
        >
          {t('runs.openDelegationTimeline')}
        </Button>
      </div>
    </div>
  );
}

export function VyRoutinesPanel({
  orgId,
  slug,
  currentUserId = null,
  canUseVy,
  permissionsLoaded = true,
  wholeOrgScope = true,
  canMutateRoutines,
  canManageCoworkers,
  coworkerNames,
  highlightedRoutineId = null,
  onBackToChat,
  onInspectRoutineRun,
}: VyRoutinesPanelProps) {
  const t = useTranslations('vyWorkspace.routines');
  const tc = useTranslations('common');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const qc = useQueryClient();
  const live = useStreamLive();
  const pollInterval = pollEvery(live, 30_000, SAFETY_POLL_MS);

  const [statusFilter, setStatusFilter] = useState<RoutineStatusFilter>('all');
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingRoutine, setEditingRoutine] = useState<VyRoutineView | null>(null);
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);
  const [activatingStarterKind, setActivatingStarterKind] = useState<string | null>(null);
  const [busyRoutineId, setBusyRoutineId] = useState<string | null>(null);
  const [runningRoutineId, setRunningRoutineId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const routinesQuery = useQuery({
    ...orpc.vy.routines.list.queryOptions({ input: { includeArchived: false, limit: 50 } }),
    enabled: Boolean(orgId),
    staleTime: 15_000,
    refetchInterval: pollInterval,
    retry: false,
  });

  const runsQuery = useQuery({
    ...orpc.vy.routines.runsList.queryOptions({ input: { limit: 15 } }),
    enabled: Boolean(orgId),
    staleTime: 15_000,
    refetchInterval: (query) => {
      const rows = Array.isArray(query.state.data) ? query.state.data : [];
      if (rows.some((r) => r.status === 'queued' || r.status === 'running')) return 10_000;
      return pollInterval;
    },
    retry: false,
  });

  // Live coworker readiness across Vy, Ly, Dy, Uy (kernel.coworker.readiness.list, #13563).
  const readinessQuery = useQuery({
    ...orpc.vy.routines.coworkerReadiness.queryOptions({ input: {} }),
    enabled: Boolean(orgId),
    staleTime: 30_000,
    refetchInterval: pollInterval,
    retry: false,
  });

  // Fallback to org entitlements only if live readiness query fails.
  const coworkersQuery = useQuery({
    queryKey: ['coworker-chat', 'coworkers', orgId],
    queryFn: ({ signal }) => listCoworkers({ orgId, orgSlug: slug, signal }),
    enabled: Boolean(orgId) && readinessQuery.isError,
    staleTime: 60_000,
    retry: false,
  });

  const routines: readonly VyRoutineView[] = Array.isArray(routinesQuery.data) ? routinesQuery.data : [];
  const recentRuns = Array.isArray(runsQuery.data) ? runsQuery.data : [];
  const liveReadiness: readonly CoworkerReadinessItem[] | undefined = readinessQuery.isSuccess
    ? readinessQuery.data.coworkers
    : undefined;
  const entitlements: readonly CoworkerEntitlementView[] = coworkersQuery.data?.coworkers ?? [];
  const provisioningEnabled = coworkersQuery.data?.provisioningEnabled ?? readConfigProvisioning();
  const readinessLoaded = readinessQuery.isSuccess || coworkersQuery.isSuccess;

  const invalidateRoutines = () => {
    void qc.invalidateQueries({ queryKey: orpc.vy.routines.list.key() });
    void qc.invalidateQueries({ queryKey: orpc.vy.routines.runsList.key() });
    void qc.invalidateQueries({ queryKey: orpc.vy.routines.runDetail.key() });
    void qc.invalidateQueries({ queryKey: orpc.vy.routines.runProposals.key() });
    void qc.invalidateQueries({ queryKey: orpc.vy.activity.list.key() });
  };

  const pauseMutation = useMutation(
    orpc.vy.routines.pause.mutationOptions({
      onSuccess: () => {
        invalidateRoutines();
        toast(t('toasts.paused'), 'success');
      },
      onError: (err) => {
        setActionError(errorMessage(err));
      },
      onSettled: () => setBusyRoutineId(null),
    }),
  );

  const enableMutation = useMutation(
    orpc.vy.routines.enable.mutationOptions({
      onSuccess: () => {
        invalidateRoutines();
        toast(t('toasts.enabled'), 'success');
      },
      onError: (err) => {
        setActionError(errorMessage(err));
      },
      onSettled: () => setBusyRoutineId(null),
    }),
  );

  const archiveMutation = useMutation(
    orpc.vy.routines.archive.mutationOptions({
      onSuccess: () => {
        invalidateRoutines();
        setConfirmArchiveId(null);
        toast(t('toasts.archived'), 'success');
      },
      onError: (err) => {
        setActionError(errorMessage(err));
      },
      onSettled: () => setBusyRoutineId(null),
    }),
  );

  const runNowMutation = useMutation(
    orpc.vy.routines.runNow.mutationOptions({
      onSuccess: (createdRun) => {
        invalidateRoutines();
        setExpandedRunId(createdRun.id);
        toast(t('toasts.testRunStarted'), 'success');
        onInspectRoutineRun(createdRun.id, orgId);
      },
      onError: (err) => {
        setActionError(errorMessage(err));
      },
      onSettled: () => setRunningRoutineId(null),
    }),
  );

  const createStarterMutation = useMutation(
    orpc.vy.routines.create.mutationOptions({
      onSuccess: () => {
        invalidateRoutines();
        toast(t('toasts.starterActivated'), 'success');
      },
      onError: (err) => {
        setActionError(errorMessage(err));
      },
      onSettled: () => setActivatingStarterKind(null),
    }),
  );

  const filteredRoutines = useMemo(() => {
    if (statusFilter === 'all') return routines;
    if (statusFilter === 'halted') return routines.filter((r) => isHaltedStatus(r.status));
    return routines.filter((r) => r.status === statusFilter);
  }, [routines, statusFilter]);

  const canCreateOrgWideRoutines = canMutateRoutines && wholeOrgScope;

  const handleActivateStarter = (starter: VyRoutineStarterDefinition) => {
    if (!canCreateOrgWideRoutines || activatingStarterKind !== null) return;
    if (isPrivateHrPulseStarter(starter) && !canManageCoworkers) return;
    setActionError(null);
    setActivatingStarterKind(starter.starterKind);
    const copy = resolveStarterCopy(t, starter.starterKind);
    createStarterMutation.mutate({
      name: copy.name,
      description: copy.description,
      instruction: copy.instruction,
      starterKind: resolveStarterPersistedKind(starter),
      scheduleKind: starter.scheduleKind,
      scheduleCron: starter.scheduleCron,
      timezone: DEFAULT_ROUTINE_TIMEZONE,
      coworkerPlan: [...starter.coworkerPlan],
      unhiredPolicy: 'deterministic_fallback',
      maxProposalsPerRun: 15,
    });
  };

  const handleTogglePauseResume = (routine: VyRoutineView) => {
    if (!canMutateRoutines || busyRoutineId !== null) return;
    setActionError(null);
    setBusyRoutineId(routine.id);
    if (routine.status === 'active') {
      pauseMutation.mutate({ routineId: routine.id });
    } else if (canManageCoworkers && currentUserId && needsOwnerTakeover(routine)) {
      enableMutation.mutate({ routineId: routine.id, ownerUserId: currentUserId });
    } else {
      enableMutation.mutate({ routineId: routine.id });
    }
  };

  const handleRunNow = (routine: VyRoutineView) => {
    if (!canMutateRoutines || runningRoutineId !== null) return;
    setActionError(null);
    setRunningRoutineId(routine.id);
    runNowMutation.mutate({ routineId: routine.id, dryRun: true });
  };

  const handleArchiveConfirm = (routineId: string) => {
    if (!canMutateRoutines || busyRoutineId !== null) return;
    setActionError(null);
    setBusyRoutineId(routineId);
    archiveMutation.mutate({ routineId });
  };

  return (
    <div
      data-testid="vy-routines-panel"
      className="app-shell-scroll relative min-h-0 flex-1 overflow-y-auto overflow-x-hidden bg-background px-4 py-4 md:px-6"
    >
      <div className="mx-auto w-full max-w-5xl min-w-0 space-y-6 pb-8">
        <PageHeader
          title={t('title')}
          info={t('pageInfo')}
          actions={
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onBackToChat}
                data-testid="vy-routines-back-to-chat"
                className={cn('gap-1.5', PHONE_TARGET)}
              >
                <NavIcon name="chevronRight" className="size-3.5 rotate-180" />
                <span>{t('backToChat')}</span>
              </Button>
              {canCreateOrgWideRoutines ? (
                <Button
                  type="button"
                  size="sm"
                  onClick={() => {
                    setEditingRoutine(null);
                    setEditorOpen(true);
                  }}
                  data-testid="vy-routines-create-button"
                  className={cn('gap-1.5', PHONE_TARGET)}
                >
                  <NavIcon name="add" className="size-4" />
                  <span>{t('createButton')}</span>
                </Button>
              ) : null}
            </div>
          }
        />

        {permissionsLoaded && !canUseVy ? (
          <div data-testid="vy-routines-no-permission">
            <ErrorText>{t('noVyPermission')}</ErrorText>
          </div>
        ) : null}

        {permissionsLoaded && canMutateRoutines && !wholeOrgScope ? (
          <p
            data-testid="vy-routines-entity-scope-notice"
            className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
          >
            {t('entityScopeCreateNotice')}
          </p>
        ) : null}

        {actionError ? (
          <div data-testid="vy-routines-action-error">
            <ErrorText>{actionError}</ErrorText>
          </div>
        ) : null}

        {/* Natural-language routine draft composer & preview confirmation card (#13556) */}
        <VyRoutineDraftCard
          slug={slug}
          canUseVy={canUseVy}
          canMutateRoutines={canMutateRoutines}
          wholeOrgScope={wholeOrgScope}
          canManageCoworkers={canManageCoworkers}
          coworkerNames={coworkerNames}
          entitlements={entitlements}
          entitlementsLoaded={coworkersQuery.isSuccess}
          provisioningEnabled={provisioningEnabled}
        />

        {/* Section 1: Active / Paused / Halted Routines */}
        <section aria-labelledby="vy-routines-list-heading" data-testid="vy-routines-list-section" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="vy-routines-list-heading" className="text-sm font-semibold text-foreground">
              {t('listHeading', { count: String(routines.length) })}
            </h2>
            <div
              role="group"
              aria-label={t('filterLabel')}
              className="flex flex-wrap items-center gap-1"
            >
              {STATUS_FILTERS.map((fKey) => {
                const selected = statusFilter === fKey;
                return (
                  <button
                    key={fKey}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setStatusFilter(fKey)}
                    data-testid={`vy-routines-filter-${fKey}`}
                    className={cn(
                      'inline-flex items-center rounded-lg px-2.5 py-1 text-xs font-medium transition-colors motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                      PHONE_TARGET,
                      selected
                        ? 'bg-primary/10 text-primary'
                        : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                    )}
                  >
                    {t(`filters.${fKey}`)}
                  </button>
                );
              })}
            </div>
          </div>

          {routinesQuery.isPending ? (
            <div aria-busy="true" data-testid="vy-routines-loading" className="space-y-3">
              <span className="sr-only">{tc('loading')}</span>
              <Skeleton className="h-24 w-full rounded-xl" />
              <Skeleton className="h-24 w-full rounded-xl" />
            </div>
          ) : routinesQuery.isError ? (
            <div data-testid="vy-routines-load-error" className="space-y-2">
              <ErrorText>{errorMessage(routinesQuery.error)}</ErrorText>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void routinesQuery.refetch()}
                className={PHONE_TARGET}
              >
                {tc('retry')}
              </Button>
            </div>
          ) : filteredRoutines.length === 0 ? (
            <Empty
              compact
              title={routines.length === 0 ? t('emptyTitle') : t('emptyFilterTitle')}
              hint={routines.length === 0 ? t('emptyHint') : undefined}
              icon={<RepeatIcon className="size-5 text-muted-foreground" />}
            />
          ) : (
            <ul className="space-y-3" data-testid="vy-routines-list">
              {filteredRoutines.map((routine) => {
                const coworkers = extractRoutineCoworkers(routine.coworkerPlan);
                const halted = isHaltedStatus(routine.status);
                const nextRunLabel = routine.nextRunAt
                  ? formatRoutineDateTimeInTimezone(routine.nextRunAt, routine.timezone, locale)
                  : null;
                const lastRunLabel = routine.lastRunAt
                  ? formatRoutineDateTimeInTimezone(routine.lastRunAt, routine.timezone, locale)
                  : null;
                const isRunning = runningRoutineId === routine.id;
                const anyBusy = busyRoutineId !== null;
                const anyRunning = runningRoutineId !== null;
                const isHighlighted = highlightedRoutineId === routine.id;
                return (
                  <li key={routine.id}>
                    <Card
                      data-testid={`vy-routine-card-${routine.id}`}
                      data-routine-status={routine.status}
                      className={cn(
                        'space-y-3 p-4 transition-colors motion-reduce:transition-none',
                        isHighlighted && 'ring-2 ring-primary/50',
                      )}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <h3 className="text-sm font-semibold text-foreground break-words">
                              {routine.name}
                            </h3>
                            <Badge
                              variant={routineStatusBadgeVariant(routine.status)}
                              data-testid={`vy-routine-status-${routine.id}`}
                            >
                              {t(`statuses.${routine.status}`)}
                            </Badge>
                          </div>
                          {routine.description ? (
                            <p className="text-xs leading-relaxed text-muted-foreground break-words">
                              {routine.description}
                            </p>
                          ) : null}
                        </div>

                        {/* Read-only participating coworker live readiness badges (never "Hỏi <name>" buttons) */}
                        <div className="flex flex-wrap items-center gap-1" data-testid={`vy-routine-coworkers-${routine.id}`}>
                          {coworkers.map((key) => {
                            const displayName = resolveCoworkerDisplayName(key, coworkerNames);
                            const state = readinessLoaded
                              ? resolveLiveCoworkerReadinessState(key, liveReadiness, entitlements, provisioningEnabled)
                              : null;
                            return (
                              <Badge
                                key={key}
                                variant={state ? coworkerReadinessBadgeVariant(state) : 'outline'}
                                data-testid={`vy-routine-coworker-${routine.id}-${key}`}
                                data-readiness-state={state ?? undefined}
                                className="text-xs"
                              >
                                {state
                                  ? `${displayName} · ${t(`coworkerReadiness.states.${state}`)}`
                                  : displayName}
                              </Badge>
                            );
                          })}
                        </div>
                      </div>

                      {readinessLoaded && (() => {
                        const unavailable = findUnavailableAddOnCoworkers(
                          coworkers,
                          liveReadiness,
                          entitlements,
                          provisioningEnabled,
                        );
                        if (unavailable.length === 0) return null;
                        const names = unavailable
                          .map((k) => resolveCoworkerDisplayName(k, coworkerNames))
                          .join(', ');
                        return (
                          <div
                            data-testid={`vy-routine-coworker-note-${routine.id}`}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground"
                          >
                            <span>{t('coworkerReadiness.routineUnavailableNote', { names })}</span>
                            {canManageCoworkers ? (
                              <Link
                                to="/$slug/agents"
                                params={{ slug }}
                                data-testid={`vy-routine-activate-agents-${routine.id}`}
                                className={cn(
                                  'inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                                  PHONE_TARGET,
                                )}
                              >
                                <span>{t('activateCoworkersLink')}</span>
                                <NavIcon name="chevronRight" className="size-3" />
                              </Link>
                            ) : null}
                          </div>
                        );
                      })()}

                      {halted && routine.haltReason ? (
                        <p
                          data-testid={`vy-routine-halt-reason-${routine.id}`}
                          className="rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-warning"
                        >
                          {t(`haltReasons.${routine.haltReason}`)}
                        </p>
                      ) : null}

                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1">
                          <ClockIcon className="size-3.5 shrink-0" />
                          <span>{t(`scheduleKinds.${routine.scheduleKind}`)}</span>
                          {routine.scheduleCron ? (
                            <span className="font-mono text-subtle-foreground">({routine.scheduleCron})</span>
                          ) : null}
                        </span>
                        <span data-testid={`vy-routine-next-run-${routine.id}`} className="tabular-nums">
                          {nextRunLabel
                            ? t('nextRunLabel', { time: nextRunLabel, timezone: routine.timezone })
                            : t('noNextRun')}
                        </span>
                        {lastRunLabel ? (
                          <span className="tabular-nums">
                            {t('lastRunLabel', { time: lastRunLabel })}
                          </span>
                        ) : null}
                      </div>

                      {canMutateRoutines ? (
                        <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3">
                          <Button
                            type="button"
                            size="sm"
                            variant="default"
                            disabled={halted || anyRunning || anyBusy}
                            onClick={() => handleRunNow(routine)}
                            data-testid={`vy-routine-run-now-${routine.id}`}
                            className={cn('h-8 text-xs', PHONE_TARGET)}
                          >
                            {isRunning ? t('actions.runningTest') : t('actions.runNow')}
                          </Button>

                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={anyBusy}
                            onClick={() => handleTogglePauseResume(routine)}
                            data-testid={`vy-routine-toggle-status-${routine.id}`}
                            className={cn('h-8 text-xs', PHONE_TARGET)}
                          >
                            {routine.status === 'active'
                              ? t('actions.pause')
                              : canManageCoworkers && currentUserId && needsOwnerTakeover(routine)
                                ? t('actions.takeOverAndResume')
                                : t('actions.resume')}
                          </Button>

                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={anyBusy}
                            onClick={() => {
                              setEditingRoutine(routine);
                              setEditorOpen(true);
                            }}
                            data-testid={`vy-routine-edit-${routine.id}`}
                            className={cn('h-8 text-xs', PHONE_TARGET)}
                          >
                            {t('actions.edit')}
                          </Button>

                          {confirmArchiveId === routine.id ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                variant="destructive"
                                disabled={anyBusy}
                                onClick={() => handleArchiveConfirm(routine.id)}
                                data-testid={`vy-routine-archive-confirm-${routine.id}`}
                                className={cn('h-8 text-xs', PHONE_TARGET)}
                              >
                                {t('actions.confirmDelete')}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={anyBusy}
                                onClick={() => setConfirmArchiveId(null)}
                                className={cn('h-8 text-xs', PHONE_TARGET)}
                              >
                                {tc('cancel')}
                              </Button>
                            </div>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              disabled={anyBusy}
                              onClick={() => setConfirmArchiveId(routine.id)}
                              data-testid={`vy-routine-archive-${routine.id}`}
                              className={cn('h-8 text-xs text-muted-foreground hover:text-destructive', PHONE_TARGET)}
                            >
                              {t('actions.delete')}
                            </Button>
                          )}
                        </div>
                      ) : null}
                    </Card>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* Section 2: Curated Starter Routines Gallery (Zero Setup < 30s) */}
        <section aria-labelledby="vy-routines-starters-heading" data-testid="vy-routines-starter-gallery" className="space-y-3">
          <div className="space-y-0.5">
            <h2 id="vy-routines-starters-heading" className="text-sm font-semibold text-foreground">
              {t('startersHeading', { count: String(VY_ROUTINE_STARTERS.length) })}
            </h2>
            <p className="text-xs text-muted-foreground">{t('startersHint')}</p>
          </div>

          {/* Live coworker readiness summary strip across Vy, Ly, Dy, Uy (read-only status pills) */}
          {readinessLoaded ? (
            <div
              data-testid="vy-routines-coworker-readiness-strip"
              className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-muted/30 px-3 py-2 text-xs"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-muted-foreground">
                  {t('coworkerReadiness.stripLabel')}
                </span>
                {NAMED_COWORKER_KEYS.map((key) => {
                  const state = resolveLiveCoworkerReadinessState(
                    key,
                    liveReadiness,
                    entitlements,
                    provisioningEnabled,
                  );
                  if (!state) return null;
                  const displayName = resolveCoworkerDisplayName(key, coworkerNames);
                  return (
                    <Badge
                      key={key}
                      variant={coworkerReadinessBadgeVariant(state)}
                      data-testid={`vy-coworker-readiness-pill-${key}`}
                      data-readiness-state={state}
                    >
                      {`${displayName} · ${t(`coworkerReadiness.states.${state}`)}`}
                    </Badge>
                  );
                })}
              </div>
              {canManageCoworkers ? (
                <Link
                  to="/$slug/agents"
                  params={{ slug }}
                  data-testid="vy-coworker-readiness-manage-link"
                  className={cn(
                    'inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                    PHONE_TARGET,
                  )}
                >
                  <span>{t('coworkerReadiness.manageLink')}</span>
                  <NavIcon name="chevronRight" className="size-3" />
                </Link>
              ) : null}
            </div>
          ) : null}

          <ul className="grid gap-3 md:grid-cols-2">
            {VY_ROUTINE_STARTERS.map((starter) => {
              const coworkers = extractRoutineCoworkers(starter.coworkerPlan);
              const unavailable = findUnavailableAddOnCoworkers(
                coworkers,
                liveReadiness,
                entitlements,
                provisioningEnabled,
              );
              const alreadyActive = isRoutineStarterActive(starter, routines, currentUserId);
              const isHrPulse = isPrivateHrPulseStarter(starter);
              const blockedForNonAdmin = isHrPulse && !canManageCoworkers;
              const isActivating = activatingStarterKind === starter.starterKind;
              const copy = resolveStarterCopy(t, starter.starterKind);
              const unavailableNames = unavailable
                .map((k) => resolveCoworkerDisplayName(k, coworkerNames))
                .join(', ');

              return (
                <li key={starter.starterKind} className="min-w-0">
                  <Card
                    data-testid={`vy-starter-card-${starter.starterKind}`}
                    className="flex h-full flex-col justify-between gap-3 p-4"
                  >
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <h3 className="text-sm font-semibold text-foreground break-words">
                          {copy.name}
                        </h3>
                        {alreadyActive ? (
                          <Badge variant="success" data-testid={`vy-starter-active-badge-${starter.starterKind}`}>
                            {t('starterActivatedBadge')}
                          </Badge>
                        ) : null}
                      </div>

                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {copy.description}
                      </p>

                      {/* Schedule chip + participating coworker live readiness badges */}
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <Badge variant="secondary" className="gap-1">
                          <ClockIcon className="size-3" />
                          <span>{copy.scheduleLabel}</span>
                        </Badge>
                        {coworkers.map((key) => {
                          const state = readinessLoaded
                            ? resolveLiveCoworkerReadinessState(
                                key,
                                liveReadiness,
                                entitlements,
                                provisioningEnabled,
                              )
                            : null;
                          const displayName = resolveCoworkerDisplayName(key, coworkerNames);
                          return (
                            <Badge
                              key={key}
                              variant={state ? coworkerReadinessBadgeVariant(state) : 'outline'}
                              data-testid={`vy-starter-coworker-${starter.starterKind}-${key}`}
                              data-readiness-state={state ?? undefined}
                            >
                              {state
                                ? `${displayName} · ${t(`coworkerReadiness.states.${state}`)}`
                                : displayName}
                            </Badge>
                          );
                        })}
                      </div>

                      {/* Unavailable coworker fallback explanation; /$slug/agents activation link gated strictly to owner/admin */}
                      {readinessLoaded && unavailable.length > 0 ? (
                        <div
                          data-testid={`vy-starter-unhired-note-${starter.starterKind}`}
                          className="rounded-lg border border-border/70 bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground"
                        >
                          <p>{t('unhiredFallbackNote', { names: unavailableNames })}</p>
                          {canManageCoworkers ? (
                            <Link
                              to="/$slug/agents"
                              params={{ slug }}
                              data-testid={`vy-starter-activate-agents-${starter.starterKind}`}
                              className={cn(
                                'mt-1 inline-flex items-center gap-1 font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                                PHONE_TARGET,
                              )}
                            >
                              <span>{t('activateCoworkersLink')}</span>
                              <NavIcon name="chevronRight" className="size-3" />
                            </Link>
                          ) : null}
                        </div>
                      ) : null}
                      {blockedForNonAdmin ? (
                        <p
                          id={`vy-starter-admin-only-${starter.starterKind}`}
                          data-testid={`vy-starter-admin-only-${starter.starterKind}`}
                          className="rounded-lg border border-border/70 bg-muted/40 px-2.5 py-2 text-xs text-muted-foreground"
                        >
                          {t('starters.weekly_hr_operations_pulse.adminOnlyNote')}
                        </p>
                      ) : null}
                    </div>

                    <div className="flex items-center justify-end border-t border-border/60 pt-3">
                      <Button
                        type="button"
                        size="sm"
                        variant={alreadyActive ? 'outline' : 'default'}
                        disabled={!canCreateOrgWideRoutines || blockedForNonAdmin || activatingStarterKind !== null}
                        aria-describedby={blockedForNonAdmin ? `vy-starter-admin-only-${starter.starterKind}` : undefined}
                        onClick={() => handleActivateStarter(starter)}
                        data-testid={`vy-starter-activate-${starter.starterKind}`}
                        className={cn('h-8 text-xs', PHONE_TARGET)}
                      >
                        {isActivating
                          ? t('activatingStarter')
                          : alreadyActive
                            ? t('activateAnotherCopy')
                            : t('activateStarter')}
                      </Button>
                    </div>
                  </Card>
                </li>
              );
            })}
          </ul>
        </section>

        {/* Section 3: Recent Routine Runs & Detail Inspector */}
        <section aria-labelledby="vy-routines-runs-heading" data-testid="vy-routines-runs-section" className="space-y-3">
          <h2 id="vy-routines-runs-heading" className="text-sm font-semibold text-foreground">
            {t('runs.heading')}
          </h2>

          {runsQuery.isPending ? (
            <div aria-busy="true" className="space-y-2">
              <Skeleton className="h-16 w-full rounded-xl" />
              <Skeleton className="h-16 w-full rounded-xl" />
            </div>
          ) : runsQuery.isError ? (
            <ErrorText>{errorMessage(runsQuery.error)}</ErrorText>
          ) : recentRuns.length === 0 ? (
            <Empty compact title={t('runs.emptyTitle')} hint={t('runs.emptyHint')} />
          ) : (
            <ul className="space-y-2" data-testid="vy-routines-runs-list">
              {recentRuns.map((run) => {
                const expanded = expandedRunId === run.id;
                return (
                  <li key={run.id}>
                    <Card data-testid={`vy-routine-run-row-${run.id}`} className="space-y-2 p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="truncate text-sm font-medium text-foreground">
                              {run.routineName || t('runs.unnamedRoutine')}
                            </span>
                            <Badge variant={runStatusBadgeVariant(run.status)}>
                              {t(`runStatuses.${run.status}`)}
                            </Badge>
                            <Badge variant="outline">
                              {t(`triggerKinds.${run.triggerKind}`)}
                            </Badge>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground tabular-nums">
                            <span>{f.dateTime(run.createdAt)}</span>
                            <span>{t('runs.tokensMeta', { count: f.number(run.aiTokensUsed) })}</span>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-1.5">
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            aria-expanded={expanded}
                            onClick={() => setExpandedRunId((prev) => (prev === run.id ? null : run.id))}
                            data-testid={`vy-routine-run-toggle-${run.id}`}
                            className={cn('h-8 text-xs', PHONE_TARGET)}
                          >
                            {expanded ? t('runs.hideDetail') : t('runs.showDetail')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => onInspectRoutineRun(run.id, orgId)}
                            data-testid={`vy-routine-run-inspect-${run.id}`}
                            className={cn('h-8 text-xs', PHONE_TARGET)}
                          >
                            {t('runs.inspectTrace')}
                          </Button>
                        </div>
                      </div>

                      {run.status === 'waiting_approval' ? (
                        <VyRoutineBatchCard
                          runId={run.id}
                          slug={slug}
                          canReject={canMutateRoutines}
                          coworkerNames={coworkerNames}
                          onSettled={invalidateRoutines}
                        />
                      ) : null}

                      {expanded ? (
                        <RoutineRunInlineDetail
                          runId={run.id}
                          orgId={orgId}
                          slug={slug}
                          canRejectProposals={canMutateRoutines}
                          showBatchCardInline={run.status === 'waiting_approval'}
                          coworkerNames={coworkerNames}
                          onSettled={invalidateRoutines}
                          onInspectRoutineRun={onInspectRoutineRun}
                        />
                      ) : null}
                    </Card>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {canManageCoworkers ? (
          <VyHrOpsDispatchPanel
            orgId={orgId}
            slug={slug}
            canManage={canManageCoworkers}
          />
        ) : null}

        {canManageCoworkers ? (
          <VySignOpsDispatchPanel
            orgId={orgId}
            slug={slug}
            canManage={canManageCoworkers}
          />
        ) : null}
      </div>

      <VyRoutineEditorDialog
        open={editorOpen}
        onOpenChange={setEditorOpen}
        routine={editingRoutine}
        coworkerNames={coworkerNames}
      />
    </div>
  );
}
