// SPDX-License-Identifier: AGPL-3.0-only
// Wave 32D Slice 3 (#10296): Metered @Vy Bulk Triage Helper on Multi-Select Bar.
// Strictly proposal-only: never auto-mutates tasks; offers explicit human actions to
// Stage into the bulk bar, Apply now (via the bar's optimistic bulkUpdate mutation), or Dismiss.
// Guards against stale responses across selection changes, project changes, org switches, and cache-epoch bumps.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_BULK_UPDATE_MAX_TASKS,
  validProjectTaskBulkUpdateInput,
  type ProjectBulkTriageAiState,
  type ProjectBulkTriageProposal,
  type ProjectBulkTriageSuggestResult,
  type ProjectColumn,
  type ProjectCycle,
  type ProjectLabel,
  type ProjectMilestone,
  type ProjectSeat,
  type ProjectTaskBulkUpdateInput,
} from '@ludy/kernel-contract';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { clientForOrg, errorMessage } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameProjectOrgEpoch } from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';
import { seatOptionLabel } from '../project-task-dialog.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

type BulkTriageFallbackKey =
  | 'fallbackAiOff'
  | 'fallbackPaused'
  | 'fallbackForbidden'
  | 'fallbackBudget'
  | 'fallbackBusy'
  | 'fallbackRefused'
  | 'fallbackUnavailable';

function resolveFallbackNoticeKey(aiState: ProjectBulkTriageAiState): BulkTriageFallbackKey | null {
  switch (aiState) {
    case 'off':
      return 'fallbackAiOff';
    case 'paused':
      return 'fallbackPaused';
    case 'forbidden':
      return 'fallbackForbidden';
    case 'budget':
      return 'fallbackBudget';
    case 'busy':
      return 'fallbackBusy';
    case 'refused':
      return 'fallbackRefused';
    case 'failed':
      return 'fallbackUnavailable';
    case 'used':
      return null;
  }
}

export function buildSelectionKey(taskIds: readonly string[]): string {
  return [...taskIds].sort().join(',');
}

export function hasBulkTriageProposedFields(
  proposal: ProjectBulkTriageProposal,
  cyclesEnabled: boolean,
): boolean {
  return (
    proposal.columnId !== null ||
    proposal.priority !== null ||
    proposal.issueType !== null ||
    proposal.assigneePositionId !== null ||
    proposal.milestoneId !== null ||
    (cyclesEnabled && proposal.cycleId !== null) ||
    proposal.addLabelIds.length > 0
  );
}

export function buildProposalBulkUpdatePayload(
  projectId: string,
  taskIds: readonly string[],
  proposal: ProjectBulkTriageProposal,
  cyclesEnabled: boolean,
): ProjectTaskBulkUpdateInput | null {
  const payload: ProjectTaskBulkUpdateInput = {
    projectId,
    taskIds: [...taskIds],
    ...(proposal.columnId !== null ? { columnId: proposal.columnId } : {}),
    ...(proposal.priority !== null ? { priority: proposal.priority } : {}),
    ...(proposal.issueType !== null ? { issueType: proposal.issueType } : {}),
    ...(proposal.assigneePositionId !== null
      ? { assigneePositionId: proposal.assigneePositionId }
      : {}),
    ...(proposal.milestoneId !== null ? { milestoneId: proposal.milestoneId } : {}),
    ...(cyclesEnabled && proposal.cycleId !== null ? { cycleId: proposal.cycleId } : {}),
    ...(proposal.addLabelIds.length > 0 ? { addLabelIds: [...proposal.addLabelIds] } : {}),
  };

  if (
    payload.taskIds.length === 0 ||
    payload.taskIds.length > PROJECT_BULK_UPDATE_MAX_TASKS ||
    !validProjectTaskBulkUpdateInput(payload)
  ) {
    return null;
  }
  return payload;
}

export interface UseProjectBulkTriageVyParams {
  slug: string;
  projectId: string;
  selectedTaskIds: readonly string[];
  disabled?: boolean | undefined;
}

export interface ProjectBulkTriageVyController {
  result: ProjectBulkTriageSuggestResult | null;
  actionError: string | null;
  isPending: boolean;
  trigger: () => void;
  dismiss: () => void;
}

interface SuggestVars {
  originSlug: string;
  originOrg: string | null;
  originEpoch: number;
  originProjectId: string;
  originSelectionKey: string;
  taskIds: string[];
  locale: 'vi' | 'en';
  seq: number;
}

export function useProjectBulkTriageVy({
  slug,
  projectId,
  selectedTaskIds,
  disabled = false,
}: UseProjectBulkTriageVyParams): ProjectBulkTriageVyController {
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const queryClient = useQueryClient();
  const selectionKey = useMemo(() => buildSelectionKey(selectedTaskIds), [selectedTaskIds]);

  const [result, setResult] = useState<ProjectBulkTriageSuggestResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingSeq, setPendingSeq] = useState<number | null>(null);

  const requestSeqRef = useRef(0);
  const activeContextRef = useRef({ slug, projectId, selectionKey });
  activeContextRef.current = { slug, projectId, selectionKey };

  useEffect(() => {
    requestSeqRef.current += 1;
    setPendingSeq(null);
    setResult(null);
    setActionError(null);
  }, [slug, projectId, selectionKey]);

  const isContextCurrent = (vars: SuggestVars): boolean =>
    requestSeqRef.current === vars.seq &&
    activeContextRef.current.slug === vars.originSlug &&
    activeContextRef.current.projectId === vars.originProjectId &&
    activeContextRef.current.selectionKey === vars.originSelectionKey &&
    isSameProjectOrgEpoch(queryClient, {
      originOrg: vars.originOrg,
      originEpoch: vars.originEpoch,
    });

  const suggestMutation = useMutation<ProjectBulkTriageSuggestResult, unknown, SuggestVars>({
    mutationFn: (vars) =>
      clientForOrg(vars.originSlug).projects.task.vyBulkTriageSuggest({
        projectId: vars.originProjectId,
        taskIds: vars.taskIds,
        locale: vars.locale,
      }),
    onSuccess: (res, vars) => {
      if (!isContextCurrent(vars)) return;
      setResult(res);
      setActionError(null);
    },
    onError: (err, vars) => {
      if (!isContextCurrent(vars)) return;
      setResult(null);
      setActionError(errorMessage(err));
    },
    onSettled: (_data, _err, vars) => {
      if (requestSeqRef.current === vars.seq) {
        setPendingSeq(null);
      }
    },
  });

  const trigger = () => {
    if (disabled || selectedTaskIds.length === 0 || selectedTaskIds.length > PROJECT_BULK_UPDATE_MAX_TASKS) {
      return;
    }
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setPendingSeq(seq);
    setActionError(null);
    suggestMutation.mutate({
      originSlug: activeContextRef.current.slug,
      originOrg: captureCurrentOrg(),
      originEpoch: getCacheEpoch(queryClient),
      originProjectId: activeContextRef.current.projectId,
      originSelectionKey: activeContextRef.current.selectionKey,
      taskIds: [...selectedTaskIds],
      locale,
      seq,
    });
  };

  const dismiss = () => {
    requestSeqRef.current += 1;
    setPendingSeq(null);
    setResult(null);
    setActionError(null);
  };

  return {
    result,
    actionError,
    isPending: pendingSeq !== null && pendingSeq === requestSeqRef.current,
    trigger,
    dismiss,
  };
}

export function ProjectBulkTriageVyTrigger({
  isPending,
  disabled,
  onTrigger,
}: {
  isPending: boolean;
  disabled: boolean;
  onTrigger: () => void;
}) {
  const t = useTranslations('projects.bulkTriageVy');
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      loading={isPending}
      disabled={disabled || isPending}
      onClick={onTrigger}
      data-testid="bulk-vy-suggest-btn"
      className="min-h-11 gap-1.5 text-xs md:min-h-8"
    >
      <ProjectIcon name="sparkles" className="size-3.5 shrink-0 text-primary" />
      <span>{isPending ? t('loadingBtn') : t('triggerBtn')}</span>
    </Button>
  );
}

export interface ProjectBulkTriageVyProposalCardProps {
  projectId: string;
  selectedTaskIds: readonly string[];
  result: ProjectBulkTriageSuggestResult | null;
  actionError: string | null;
  columns: readonly ProjectColumn[];
  seats: readonly ProjectSeat[];
  milestones: readonly ProjectMilestone[];
  cycles: readonly ProjectCycle[];
  labels: readonly ProjectLabel[];
  cyclesEnabled: boolean;
  projectArchived?: boolean | undefined;
  isApplying?: boolean | undefined;
  onStageProposal: (proposal: ProjectBulkTriageProposal) => void;
  onApplyProposal: (payload: ProjectTaskBulkUpdateInput) => void;
  onDismiss: () => void;
}

export function ProjectBulkTriageVyProposalCard({
  projectId,
  selectedTaskIds,
  result,
  actionError,
  columns,
  seats,
  milestones,
  cycles,
  labels,
  cyclesEnabled,
  projectArchived = false,
  isApplying = false,
  onStageProposal,
  onApplyProposal,
  onDismiss,
}: ProjectBulkTriageVyProposalCardProps) {
  const t = useTranslations('projects.bulkTriageVy');
  const tProjects = useTranslations('projects');

  const fallbackNotice = useMemo(() => {
    if (!result || result.aiState === 'used') return null;
    const key = resolveFallbackNoticeKey(result.aiState);
    return key ? t(key) : null;
  }, [result, t]);

  if (!actionError && !result) {
    return null;
  }

  if (actionError && !result) {
    return (
      <div
        className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-4 py-2.5 shadow-sm"
        data-testid="bulk-vy-error"
      >
        <ErrorText>{actionError}</ErrorText>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onDismiss}
          data-testid="bulk-vy-dismiss-btn"
          className="min-h-11 shrink-0 px-2.5 text-xs md:min-h-8"
        >
          {t('dismissBtn')}
        </Button>
      </div>
    );
  }

  if (!result) return null;

  const { proposal } = result;
  const overCap = selectedTaskIds.length > PROJECT_BULK_UPDATE_MAX_TASKS;

  // Keep chips, Stage, and Apply strictly WYSIWYG against currently loaded client catalogs.
  const matchedColumn = proposal.columnId ? columns.find((c) => c.id === proposal.columnId) : undefined;
  const matchedSeat = proposal.assigneePositionId
    ? seats.find((s) => s.id === proposal.assigneePositionId)
    : undefined;
  const matchedMilestone = proposal.milestoneId
    ? milestones.find((m) => m.id === proposal.milestoneId)
    : undefined;
  const matchedCycle =
    cyclesEnabled && proposal.cycleId ? cycles.find((c) => c.id === proposal.cycleId) : undefined;
  const matchedLabels = proposal.addLabelIds
    .map((id) => labels.find((l) => l.id === id))
    .filter((label): label is ProjectLabel => Boolean(label));

  const visibleProposal: ProjectBulkTriageProposal = {
    ...proposal,
    columnId: matchedColumn?.id ?? null,
    assigneePositionId: matchedSeat?.id ?? null,
    milestoneId: matchedMilestone?.id ?? null,
    cycleId: matchedCycle?.id ?? null,
    addLabelIds: matchedLabels.map((l) => l.id),
  };

  const hasFields = hasBulkTriageProposedFields(visibleProposal, cyclesEnabled);
  const applyPayload = buildProposalBulkUpdatePayload(
    projectId,
    selectedTaskIds,
    visibleProposal,
    cyclesEnabled,
  );

  const chips: Array<{ key: string; text: string }> = [];
  if (matchedColumn) {
    chips.push({ key: 'column', text: t('fieldColumn', { value: matchedColumn.name }) });
  }
  if (visibleProposal.priority) {
    chips.push({
      key: 'priority',
      text: t('fieldPriority', {
        value: tProjects(`softwareMeta.priorities.${visibleProposal.priority}`),
      }),
    });
  }
  if (visibleProposal.issueType) {
    chips.push({
      key: 'issueType',
      text: t('fieldIssueType', {
        value: tProjects(`softwareMeta.issueTypes.${visibleProposal.issueType}`),
      }),
    });
  }
  if (matchedSeat) {
    chips.push({
      key: 'assignee',
      text: t('fieldAssignee', {
        value: seatOptionLabel(
          matchedSeat,
          tProjects('modals.aiSeatSuffix'),
          tProjects('modals.openSeatSuffix'),
        ),
      }),
    });
  }
  if (matchedMilestone) {
    chips.push({ key: 'milestone', text: t('fieldMilestone', { value: matchedMilestone.name }) });
  }
  if (matchedCycle) {
    chips.push({
      key: 'cycle',
      text: t('fieldCycle', { value: `#${matchedCycle.number} ${matchedCycle.name}` }),
    });
  }
  if (matchedLabels.length > 0) {
    chips.push({
      key: 'labels',
      text: t('fieldAddLabels', { value: matchedLabels.map((l) => l.name).join(', ') }),
    });
  }

  return (
    <div className="rounded-xl bg-card shadow-sm">
      <ProposalSurface
        as="div"
        proposed={result.source === 'ai'}
        data-testid="bulk-vy-proposal-surface"
        className="space-y-3"
      >
      <CoworkerAttribution
        coworker="gm"
        title={t('proposalTitle')}
        titleAs="h3"
        badgeLabel={result.source === 'ai' ? t('badgeAi') : t('badgeDeterministic')}
        badgeVariant={result.source === 'ai' ? 'proposal' : 'secondary'}
        badgeTestId="bulk-vy-badge"
        source={fallbackNotice}
        sourceTestId="bulk-vy-fallback-notice"
        aside={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={onDismiss}
            data-testid="bulk-vy-dismiss-btn"
            className="min-h-11 px-2.5 text-xs md:min-h-8"
          >
            {t('dismissBtn')}
          </Button>
        }
      />

      {chips.length > 0 ? (
        <div className="flex flex-wrap gap-1.5" data-testid="bulk-vy-proposed-chips">
          {chips.map((chip) => (
            <Badge key={chip.key} variant="secondary" className="text-xs font-normal">
              {chip.text}
            </Badge>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground" data-testid="bulk-vy-no-fields-hint">
          {t('noFieldsHint')}
        </p>
      )}

      <p className="text-xs text-foreground" data-testid="bulk-vy-reason">
        {proposal.reason}
      </p>

      {proposal.mixedTaskWarning && (
        <p
          className="rounded-md border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-xs text-warning"
          data-testid="bulk-vy-mixed-warning"
        >
          {proposal.mixedTaskWarning}
        </p>
      )}

      {result.checkedOutCount > 0 && (
        <p
          className="rounded-md border border-warning/30 bg-warning/10 px-2.5 py-1.5 text-xs text-warning"
          data-testid="bulk-vy-checked-out-warning"
        >
          {t('checkedOutWarning', { count: String(result.checkedOutCount) })}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <p className="text-xs text-muted-foreground">{t('reviewHint')}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!hasFields || overCap || projectArchived || isApplying}
            onClick={() => {
              onStageProposal(visibleProposal);
              toast(t('stagedToast'), 'success');
              onDismiss();
            }}
            data-testid="bulk-vy-stage-btn"
            className="min-h-11 text-xs md:min-h-8"
          >
            {t('stageBtn')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={applyPayload === null || overCap || projectArchived || isApplying}
            onClick={() => {
              if (!applyPayload) return;
              onApplyProposal(applyPayload);
            }}
            data-testid="bulk-vy-apply-btn"
            className="min-h-11 text-xs md:min-h-8"
          >
            {t('applyNowBtn')}
          </Button>
        </div>
      </div>
      </ProposalSurface>
    </div>
  );
}

export interface ProjectBulkTriageVyPanelProps {
  slug: string;
  projectId: string;
  selectedTaskIds: readonly string[];
  columns: readonly ProjectColumn[];
  seats: readonly ProjectSeat[];
  milestones: readonly ProjectMilestone[];
  cycles: readonly ProjectCycle[];
  labels: readonly ProjectLabel[];
  cyclesEnabled: boolean;
  projectArchived?: boolean | undefined;
  isApplying?: boolean | undefined;
  onStageProposal: (proposal: ProjectBulkTriageProposal) => void;
  onApplyProposal: (payload: ProjectTaskBulkUpdateInput) => void;
}

export function ProjectBulkTriageVyPanel(props: ProjectBulkTriageVyPanelProps) {
  const overCap = props.selectedTaskIds.length > PROJECT_BULK_UPDATE_MAX_TASKS;
  const triggerDisabled = overCap || Boolean(props.isApplying) || Boolean(props.projectArchived);
  const controller = useProjectBulkTriageVy({
    slug: props.slug,
    projectId: props.projectId,
    selectedTaskIds: props.selectedTaskIds,
    disabled: triggerDisabled,
  });

  return (
    <div className="space-y-2" data-testid="bulk-vy-panel">
      <ProjectBulkTriageVyTrigger
        isPending={controller.isPending}
        disabled={triggerDisabled}
        onTrigger={controller.trigger}
      />
      <ProjectBulkTriageVyProposalCard
        projectId={props.projectId}
        selectedTaskIds={props.selectedTaskIds}
        result={controller.result}
        actionError={controller.actionError}
        columns={props.columns}
        seats={props.seats}
        milestones={props.milestones}
        cycles={props.cycles}
        labels={props.labels}
        cyclesEnabled={props.cyclesEnabled}
        projectArchived={props.projectArchived}
        isApplying={props.isApplying}
        onStageProposal={props.onStageProposal}
        onApplyProposal={props.onApplyProposal}
        onDismiss={controller.dismiss}
      />
    </div>
  );
}
