// SPDX-License-Identifier: AGPL-3.0-only
// Floating atomic bulk-action bar for multi-selected project tasks (#6486, ADR-0065).
import { useMutation } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  PROJECT_BULK_UPDATE_MAX_TASKS,
  PROJECT_TASK_ISSUE_TYPES,
  PROJECT_TASK_PRIORITIES,
  validProjectTaskBulkUpdateInput,
  type ProjectColumn,
  type ProjectCycle,
  type ProjectLabel,
  type ProjectMilestone,
  type ProjectSeat,
  type ProjectTaskBulkUpdateInput,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { refreshProjectQueries, seatOptionLabel } from './project-task-dialog.tsx';
import { ErrorText } from './ui.tsx';
import { clientForOrg, errorMessage } from '../lib/api.ts';
import { PROJECT_LABEL_SWATCH } from '../lib/projects.ts';
import { toast } from '../lib/toast.ts';

const KEEP = '__keep__';
const UNASSIGN = '__unassign__';
const CLEAR = '__clear__';

export interface BulkDraftState {
  columnId: string;
  priority: string;
  issueType: string;
  assigneeValue: string;
  milestoneValue: string;
  cycleValue: string;
  addLabelIds: string[];
  removeLabelIds: string[];
}

export const INITIAL_BULK_DRAFT: BulkDraftState = {
  columnId: KEEP,
  priority: KEEP,
  issueType: KEEP,
  assigneeValue: KEEP,
  milestoneValue: KEEP,
  cycleValue: KEEP,
  addLabelIds: [],
  removeLabelIds: [],
};

export function buildBulkUpdatePayload(
  projectId: string,
  taskIds: readonly string[],
  draft: BulkDraftState,
): ProjectTaskBulkUpdateInput | null {
  const payload: ProjectTaskBulkUpdateInput = {
    projectId,
    taskIds: [...taskIds],
    ...(draft.columnId !== KEEP ? { columnId: draft.columnId } : {}),
    ...(draft.priority !== KEEP ? { priority: draft.priority as ProjectTaskPriority } : {}),
    ...(draft.issueType !== KEEP ? { issueType: draft.issueType as ProjectTaskIssueType } : {}),
    ...(draft.assigneeValue === UNASSIGN
      ? { assigneePositionId: null }
      : draft.assigneeValue !== KEEP
        ? { assigneePositionId: draft.assigneeValue }
        : {}),
    ...(draft.milestoneValue === CLEAR
      ? { milestoneId: null }
      : draft.milestoneValue !== KEEP
        ? { milestoneId: draft.milestoneValue }
        : {}),
    ...(draft.cycleValue === CLEAR
      ? { cycleId: null }
      : draft.cycleValue !== KEEP
        ? { cycleId: draft.cycleValue }
        : {}),
    ...(draft.addLabelIds.length > 0 ? { addLabelIds: draft.addLabelIds } : {}),
    ...(draft.removeLabelIds.length > 0 ? { removeLabelIds: draft.removeLabelIds } : {}),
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

export function ProjectBulkActionBar({
  slug,
  projectId,
  selectedTaskIds,
  columns,
  seats,
  milestones,
  cycles,
  labels,
  cyclesEnabled,
  onClearSelection,
}: {
  slug: string;
  projectId: string;
  selectedTaskIds: readonly string[];
  columns: readonly ProjectColumn[];
  seats: readonly ProjectSeat[];
  milestones: readonly ProjectMilestone[];
  cycles: readonly ProjectCycle[];
  labels: readonly ProjectLabel[];
  cyclesEnabled: boolean;
  onClearSelection: () => void;
}) {
  const t = useTranslations('projects');
  const [draft, setDraft] = useState<BulkDraftState>(INITIAL_BULK_DRAFT);
  const [submitError, setSubmitError] = useState<unknown>(null);

  useEffect(() => {
    setDraft(INITIAL_BULK_DRAFT);
    setSubmitError(null);
  }, [projectId]);

  const bulkUpdate = useMutation({
    mutationFn: (payload: ProjectTaskBulkUpdateInput) =>
      clientForOrg(slug).projects.task.bulkUpdate({
        ...payload,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: (result) => {
      setSubmitError(null);
      setDraft(INITIAL_BULK_DRAFT);
      onClearSelection();
      toast(t('softwareMeta.bulk.updatedToast', { count: String(result.updatedCount) }), 'success');
      void refreshProjectQueries();
    },
    onError: (err) => {
      setSubmitError(err);
      toast(errorMessage(err), 'error');
    },
  });

  if (selectedTaskIds.length === 0) return null;

  const overCap = selectedTaskIds.length > PROJECT_BULK_UPDATE_MAX_TASKS;
  const payload = buildBulkUpdatePayload(projectId, selectedTaskIds, draft);
  const openCycles = cycles.filter((c) => c.status !== 'completed');
  const labelChangesCount = draft.addLabelIds.length + draft.removeLabelIds.length;

  const toggleAddLabel = (labelId: string) => {
    setDraft((prev) => {
      const exists = prev.addLabelIds.includes(labelId);
      return {
        ...prev,
        addLabelIds: exists ? prev.addLabelIds.filter((id) => id !== labelId) : [...prev.addLabelIds, labelId],
        removeLabelIds: prev.removeLabelIds.filter((id) => id !== labelId),
      };
    });
  };

  const toggleRemoveLabel = (labelId: string) => {
    setDraft((prev) => {
      const exists = prev.removeLabelIds.includes(labelId);
      return {
        ...prev,
        removeLabelIds: exists
          ? prev.removeLabelIds.filter((id) => id !== labelId)
          : [...prev.removeLabelIds, labelId],
        addLabelIds: prev.addLabelIds.filter((id) => id !== labelId),
      };
    });
  };

  return (
    <div
      role="region"
      aria-label={t('softwareMeta.bulk.regionLabel')}
      data-testid="project-bulk-action-bar"
      className="sticky bottom-3 z-20 rounded-xl border border-border bg-card p-3 shadow-sm"
    >
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-2">
          <Badge variant="brand" className="tabular-nums" data-testid="project-bulk-selected-count">
            {t('softwareMeta.bulk.selectedCount', { count: String(selectedTaskIds.length) })}
          </Badge>
          <span className="text-xs text-muted-foreground tabular-nums">
            {selectedTaskIds.length}/{PROJECT_BULK_UPDATE_MAX_TASKS}
          </span>
        </div>

        {columns.length > 0 && (
          <NativeSelect
            aria-label={t('softwareMeta.bulk.columnPlaceholder')}
            data-testid="bulk-column-select"
            value={draft.columnId}
            onChange={(e) => setDraft((prev) => ({ ...prev, columnId: e.target.value }))}
            className="text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
          >
            <NativeSelectOption value={KEEP}>{t('softwareMeta.bulk.columnPlaceholder')}</NativeSelectOption>
            {columns.map((col) => (
              <NativeSelectOption key={col.id} value={col.id}>
                {col.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}

        <NativeSelect
          aria-label={t('softwareMeta.bulk.priorityPlaceholder')}
          data-testid="bulk-priority-select"
          value={draft.priority}
          onChange={(e) => setDraft((prev) => ({ ...prev, priority: e.target.value }))}
          className="text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
        >
          <NativeSelectOption value={KEEP}>{t('softwareMeta.bulk.priorityPlaceholder')}</NativeSelectOption>
          {PROJECT_TASK_PRIORITIES.map((priority) => (
            <NativeSelectOption key={priority} value={priority}>
              {t(`softwareMeta.priorities.${priority}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>

        <NativeSelect
          aria-label={t('softwareMeta.bulk.issueTypePlaceholder')}
          data-testid="bulk-issue-type-select"
          value={draft.issueType}
          onChange={(e) => setDraft((prev) => ({ ...prev, issueType: e.target.value }))}
          className="text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
        >
          <NativeSelectOption value={KEEP}>{t('softwareMeta.bulk.issueTypePlaceholder')}</NativeSelectOption>
          {PROJECT_TASK_ISSUE_TYPES.map((issueType) => (
            <NativeSelectOption key={issueType} value={issueType}>
              {t(`softwareMeta.issueTypes.${issueType}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>

        <NativeSelect
          aria-label={t('softwareMeta.bulk.assigneePlaceholder')}
          data-testid="bulk-assignee-select"
          value={draft.assigneeValue}
          onChange={(e) => setDraft((prev) => ({ ...prev, assigneeValue: e.target.value }))}
          className="text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
        >
          <NativeSelectOption value={KEEP}>{t('softwareMeta.bulk.assigneePlaceholder')}</NativeSelectOption>
          <NativeSelectOption value={UNASSIGN}>{t('softwareMeta.bulk.assigneeUnassigned')}</NativeSelectOption>
          {seats
            .filter((s) => s.status !== 'archived')
            .map((seat) => (
              <NativeSelectOption key={seat.id} value={seat.id}>
                {seatOptionLabel(seat, t('modals.aiSeatSuffix'), t('modals.openSeatSuffix'))}
              </NativeSelectOption>
            ))}
        </NativeSelect>

        {milestones.length > 0 && (
          <NativeSelect
            aria-label={t('softwareMeta.bulk.milestonePlaceholder')}
            data-testid="bulk-milestone-select"
            value={draft.milestoneValue}
            onChange={(e) => setDraft((prev) => ({ ...prev, milestoneValue: e.target.value }))}
            className="text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
          >
            <NativeSelectOption value={KEEP}>{t('softwareMeta.bulk.milestonePlaceholder')}</NativeSelectOption>
            <NativeSelectOption value={CLEAR}>{t('softwareMeta.bulk.milestoneClear')}</NativeSelectOption>
            {milestones.map((ms) => (
              <NativeSelectOption key={ms.id} value={ms.id}>
                {ms.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}

        {cyclesEnabled && (
          <NativeSelect
            aria-label={t('softwareMeta.bulk.cyclePlaceholder')}
            data-testid="bulk-cycle-select"
            value={draft.cycleValue}
            onChange={(e) => setDraft((prev) => ({ ...prev, cycleValue: e.target.value }))}
            className="text-xs [&>select]:min-h-11 md:[&>select]:min-h-8"
          >
            <NativeSelectOption value={KEEP}>{t('softwareMeta.bulk.cyclePlaceholder')}</NativeSelectOption>
            <NativeSelectOption value={CLEAR}>{t('softwareMeta.bulk.cycleBacklog')}</NativeSelectOption>
            {openCycles.map((cycle) => (
              <NativeSelectOption key={cycle.id} value={cycle.id}>
                #{cycle.number} {cycle.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        )}

        {labels.length > 0 && (
          <Popover>
            <PopoverTrigger
              data-testid="bulk-labels-trigger"
              render={<Button type="button" variant="outline" size="sm" className="min-h-11 md:min-h-8" />}
            >
              {labelChangesCount > 0
                ? t('softwareMeta.bulk.labelsSelectedButton', { count: String(labelChangesCount) })
                : t('softwareMeta.bulk.labelsButton')}
            </PopoverTrigger>
            <PopoverContent className="max-h-72 w-64 overflow-y-auto" data-testid="bulk-labels-popover">
              <div className="space-y-3">
                <div>
                  <PopoverTitle className="text-xs">{t('softwareMeta.bulk.addLabelsHeading')}</PopoverTitle>
                  <div className="mt-1.5 space-y-1">
                    {labels.map((label) => (
                      <label key={`add-${label.id}`} className="flex min-h-11 cursor-pointer items-center gap-2 text-xs md:min-h-7">
                        <Checkbox
                          checked={draft.addLabelIds.includes(label.id)}
                          onCheckedChange={() => toggleAddLabel(label.id)}
                        />
                        <span className={`size-2 shrink-0 rounded-full ${PROJECT_LABEL_SWATCH[label.colorToken]}`} />
                        <span className="truncate">{label.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <div className="border-t border-border pt-2">
                  <PopoverTitle className="text-xs">{t('softwareMeta.bulk.removeLabelsHeading')}</PopoverTitle>
                  <div className="mt-1.5 space-y-1">
                    {labels.map((label) => (
                      <label key={`remove-${label.id}`} className="flex min-h-11 cursor-pointer items-center gap-2 text-xs md:min-h-7">
                        <Checkbox
                          checked={draft.removeLabelIds.includes(label.id)}
                          onCheckedChange={() => toggleRemoveLabel(label.id)}
                        />
                        <span className={`size-2 shrink-0 rounded-full ${PROJECT_LABEL_SWATCH[label.colorToken]}`} />
                        <span className="truncate">{label.name}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </div>
            </PopoverContent>
          </Popover>
        )}

        <Button
          type="button"
          size="sm"
          disabled={bulkUpdate.isPending || payload === null}
          data-testid="bulk-apply-button"
          className="min-h-11 md:min-h-8"
          onClick={() => {
            if (!payload) return;
            bulkUpdate.mutate(payload);
          }}
        >
          {bulkUpdate.isPending ? t('softwareMeta.bulk.applying') : t('softwareMeta.bulk.apply')}
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={bulkUpdate.isPending}
          data-testid="bulk-clear-button"
          className="min-h-11 md:min-h-8"
          onClick={() => {
            setDraft(INITIAL_BULK_DRAFT);
            setSubmitError(null);
            onClearSelection();
          }}
        >
          {t('softwareMeta.bulk.clear')}
        </Button>
      </div>

      {overCap && (
        <p className="mt-2 text-xs text-warning" data-testid="bulk-cap-warning">
          {t('softwareMeta.bulk.capReached', { max: String(PROJECT_BULK_UPDATE_MAX_TASKS) })}
        </p>
      )}
      {submitError !== null && (
        <div className="mt-2" data-testid="bulk-error-text">
          <ErrorText>{errorMessage(submitError)}</ErrorText>
        </div>
      )}
    </div>
  );
}
