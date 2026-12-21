// SPDX-License-Identifier: AGPL-3.0-only
// Floating atomic bulk-action bar for multi-selected project tasks (#6486, ADR-0065).
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useTranslations } from 'use-intl';
import {
  PROJECT_BULK_UPDATE_MAX_TASKS,
  PROJECT_TASK_ISSUE_TYPES,
  PROJECT_TASK_PRIORITIES,
  validProjectTaskBulkUpdateInput,
  type ProjectBulkCustomFieldUpdateItem,
  type ProjectBulkTriageProposal,
  type ProjectColumn,
  type ProjectCustomField,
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
import { StickyActionBar } from '@ludy/ui/components/sticky-action-bar';
import {
  ProjectBulkTriageVyProposalCard,
  ProjectBulkTriageVyTrigger,
  useProjectBulkTriageVy,
} from './projects/project-bulk-triage-vy-panel.tsx';
import {
  ProjectCustomFieldTypedControl,
  draftToCustomFieldWriteValue,
  emptyCustomFieldInputDraft,
  validateCustomFieldDraft,
  type CustomFieldInputDraft,
} from './project-custom-fields-dialog.tsx';
import { refreshProjectQueries, seatOptionLabel } from './project-task-dialog.tsx';
import { ErrorText } from './ui.tsx';
import { clientForOrg, errorMessage } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import {
  applyOptimisticBulkTaskUpdate,
  captureCurrentOrg,
  commitOptimisticBulkPatchBaseline,
  finishOptimisticBulkPatch,
  invalidateClientProjectQueries,
  isSameProjectOrgEpoch,
  rollbackOptimisticBulkPatch,
  type OptimisticBulkPatchContext,
} from '../lib/project-optimistic.ts';
import { PROJECT_LABEL_SWATCH } from '../lib/projects.ts';
import { useScrollRoom } from '../lib/scroll-room.ts';
import { toast } from '../lib/toast.ts';
import { useSuppressVyDock } from '../lib/vy-floating-dock.ts';

const KEEP = '__keep__';
const UNASSIGN = '__unassign__';
const CLEAR = '__clear__';

export interface BulkCustomFieldDraftEntry {
  action: 'set' | 'clear';
  fieldType: ProjectCustomField['fieldType'];
  draft: CustomFieldInputDraft;
}

export interface BulkDraftState {
  columnId: string;
  priority: string;
  issueType: string;
  assigneeValue: string;
  milestoneValue: string;
  cycleValue: string;
  addLabelIds: string[];
  removeLabelIds: string[];
  customFieldUpdates: Record<string, BulkCustomFieldDraftEntry>;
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
  customFieldUpdates: {},
};

export function buildBulkCustomFieldUpdates(
  entries: Readonly<Record<string, BulkCustomFieldDraftEntry>>,
): ProjectBulkCustomFieldUpdateItem[] {
  const out: ProjectBulkCustomFieldUpdateItem[] = [];
  for (const [fieldId, entry] of Object.entries(entries)) {
    if (entry.action === 'clear') {
      out.push({ fieldId, value: null });
      continue;
    }
    if (validateCustomFieldDraft(entry.fieldType, entry.draft) !== null) {
      return [];
    }
    const writeVal = draftToCustomFieldWriteValue(entry.fieldType, entry.draft);
    if (writeVal === null) continue;
    out.push({ fieldId, value: writeVal });
  }
  return out;
}

export function buildBulkUpdatePayload(
  projectId: string,
  taskIds: readonly string[],
  draft: BulkDraftState,
): ProjectTaskBulkUpdateInput | null {
  const invalidCustomField = Object.values(draft.customFieldUpdates).some(
    (entry) => entry.action === 'set' && validateCustomFieldDraft(entry.fieldType, entry.draft) !== null,
  );
  if (invalidCustomField) return null;
  const customFieldUpdates = buildBulkCustomFieldUpdates(draft.customFieldUpdates);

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
    ...(customFieldUpdates.length > 0 ? { customFieldUpdates } : {}),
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
  customFields = [],
  cyclesEnabled,
  projectArchived = false,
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
  customFields?: readonly ProjectCustomField[] | undefined;
  cyclesEnabled: boolean;
  projectArchived?: boolean | undefined;
  onClearSelection: () => void;
}) {
  const t = useTranslations('projects');
  const activeQueryClient = useQueryClient();
  const activeContextRef = useRef({ slug, projectId });
  activeContextRef.current = { slug, projectId };
  const [draft, setDraft] = useState<BulkDraftState>(INITIAL_BULK_DRAFT);
  const [submitError, setSubmitError] = useState<unknown>(null);
  const activeCustomFields = customFields.filter((f) => f.archivedAt === null);
  const [pickedFieldId, setPickedFieldId] = useState<string>(activeCustomFields[0]?.id ?? '');
  const [pickedAction, setPickedAction] = useState<'set' | 'clear'>('set');
  const [pickedDraft, setPickedDraft] = useState<CustomFieldInputDraft>(emptyCustomFieldInputDraft());
  const pickedField = activeCustomFields.find((f) => f.id === pickedFieldId) ?? activeCustomFields[0];

  useSuppressVyDock(selectedTaskIds.length > 0);

  useEffect(() => {
    setDraft(INITIAL_BULK_DRAFT);
    setSubmitError(null);
  }, [projectId]);

  useEffect(() => {
    if ((pickedFieldId !== '' || activeCustomFields.length > 0) && !activeCustomFields.some((f) => f.id === pickedFieldId)) {
      setPickedFieldId(activeCustomFields[0]?.id ?? '');
      setPickedDraft(emptyCustomFieldInputDraft());
    }
  }, [pickedFieldId, activeCustomFields]);

  type BulkMutateVars = {
    payload: ProjectTaskBulkUpdateInput;
    originOrg: string | null;
    originEpoch: number;
    originSlug: string;
    originProjectId: string;
  };
  type BulkMutateContext = {
    bulkCtx: OptimisticBulkPatchContext;
    originOrg: string | null;
    originEpoch: number;
    originSlug: string;
    originProjectId: string;
  };

  const bulkUpdate = useMutation<{ updatedCount: number }, unknown, BulkMutateVars, BulkMutateContext>({
    mutationFn: (vars) =>
      clientForOrg(vars.originSlug).projects.task.bulkUpdate({
        ...vars.payload,
        idempotencyKey: crypto.randomUUID(),
      }),
    onMutate: (vars) => {
      setSubmitError(null);
      const bulkCtx = applyOptimisticBulkTaskUpdate(activeQueryClient, {
        projectId: vars.payload.projectId,
        taskIds: vars.payload.taskIds,
        columnId: vars.payload.columnId,
        columnsCatalog: columns,
        priority: vars.payload.priority,
        issueType: vars.payload.issueType,
        assigneePositionId: vars.payload.assigneePositionId,
        milestoneId: vars.payload.milestoneId,
        milestonesCatalog: milestones,
        cycleId: vars.payload.cycleId,
        addLabelIds: vars.payload.addLabelIds,
        removeLabelIds: vars.payload.removeLabelIds,
        labelsCatalog: labels,
        customFieldUpdates: vars.payload.customFieldUpdates,
        customFieldsCatalog: customFields,
        originOrg: vars.originOrg,
        originEpoch: vars.originEpoch,
      });
      return {
        bulkCtx,
        originOrg: vars.originOrg,
        originEpoch: vars.originEpoch,
        originSlug: vars.originSlug,
        originProjectId: vars.originProjectId,
      };
    },
    onSuccess: (result, _vars, ctx) => {
      if (
        !ctx ||
        !isSameProjectOrgEpoch(activeQueryClient, ctx) ||
        activeContextRef.current.slug !== ctx.originSlug
      ) {
        return;
      }
      commitOptimisticBulkPatchBaseline(activeQueryClient, ctx.bulkCtx);
      if (activeContextRef.current.projectId === ctx.originProjectId) {
        setSubmitError(null);
        setDraft(INITIAL_BULK_DRAFT);
        onClearSelection();
      }
      toast(t('softwareMeta.bulk.updatedToast', { count: String(result.updatedCount) }), 'success');
    },
    onError: (err, _vars, ctx) => {
      if (
        !ctx ||
        !isSameProjectOrgEpoch(activeQueryClient, ctx) ||
        activeContextRef.current.slug !== ctx.originSlug
      ) {
        return;
      }
      rollbackOptimisticBulkPatch(activeQueryClient, ctx.bulkCtx);
      if (activeContextRef.current.projectId === ctx.originProjectId) {
        setSubmitError(err);
      }
      toast(errorMessage(err), 'error');
    },
    onSettled: (_data, _err, _vars, ctx) => {
      finishOptimisticBulkPatch(activeQueryClient, ctx?.bulkCtx, () => {
        if (
          ctx &&
          isSameProjectOrgEpoch(activeQueryClient, ctx) &&
          activeContextRef.current.slug === ctx.originSlug
        ) {
          invalidateClientProjectQueries(
            activeQueryClient,
            refreshProjectQueries,
            ctx.originOrg,
            ctx.originEpoch,
          );
        }
      });
    },
  });

  if (selectedTaskIds.length === 0) return null;

  return (
    <ProjectBulkActionBarSticky
      slug={slug}
      projectId={projectId}
      selectedTaskIds={selectedTaskIds}
      columns={columns}
      seats={seats}
      milestones={milestones}
      cycles={cycles}
      labels={labels}
      activeCustomFields={activeCustomFields}
      pickedField={pickedField}
      pickedAction={pickedAction}
      pickedDraft={pickedDraft}
      setPickedFieldId={setPickedFieldId}
      setPickedAction={setPickedAction}
      setPickedDraft={setPickedDraft}
      cyclesEnabled={cyclesEnabled}
      projectArchived={projectArchived}
      draft={draft}
      setDraft={setDraft}
      submitError={submitError}
      setSubmitError={setSubmitError}
      isPending={bulkUpdate.isPending}
      onApply={(payload) =>
        bulkUpdate.mutate({
          payload,
          originOrg: captureCurrentOrg(),
          originEpoch: getCacheEpoch(activeQueryClient),
          originSlug: activeContextRef.current.slug,
          originProjectId: activeContextRef.current.projectId,
        })
      }
      onClearSelection={onClearSelection}
    />
  );
}

function ProjectBulkActionBarSticky({
  slug,
  projectId,
  selectedTaskIds,
  columns,
  seats,
  milestones,
  cycles,
  labels,
  activeCustomFields,
  pickedField,
  pickedAction,
  pickedDraft,
  setPickedFieldId,
  setPickedAction,
  setPickedDraft,
  cyclesEnabled,
  projectArchived,
  draft,
  setDraft,
  submitError,
  setSubmitError,
  isPending,
  onApply,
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
  activeCustomFields: readonly ProjectCustomField[];
  pickedField: ProjectCustomField | undefined;
  pickedAction: 'set' | 'clear';
  pickedDraft: CustomFieldInputDraft;
  setPickedFieldId: (id: string) => void;
  setPickedAction: (action: 'set' | 'clear') => void;
  setPickedDraft: (draft: CustomFieldInputDraft) => void;
  cyclesEnabled: boolean;
  projectArchived: boolean;
  draft: BulkDraftState;
  setDraft: Dispatch<SetStateAction<BulkDraftState>>;
  submitError: unknown;
  setSubmitError: (err: unknown) => void;
  isPending: boolean;
  onApply: (payload: ProjectTaskBulkUpdateInput) => void;
  onClearSelection: () => void;
}) {
  const t = useTranslations('projects');
  const barRef = useRef<HTMLDivElement | null>(null);
  useScrollRoom(barRef, 'bottom');

  const overCap = selectedTaskIds.length > PROJECT_BULK_UPDATE_MAX_TASKS;
  const payload = buildBulkUpdatePayload(projectId, selectedTaskIds, draft);
  const openCycles = cycles.filter((c) => c.status !== 'completed');
  const labelChangesCount = draft.addLabelIds.length + draft.removeLabelIds.length;

  const vyTriggerDisabled = overCap || isPending || projectArchived;
  const vyTriage = useProjectBulkTriageVy({
    slug,
    projectId,
    selectedTaskIds,
    disabled: vyTriggerDisabled,
  });

  const stageProposalIntoDraft = (proposal: ProjectBulkTriageProposal) => {
    setDraft((prev) => {
      const nextAddLabelIds =
        proposal.addLabelIds.length > 0
          ? Array.from(new Set([...prev.addLabelIds, ...proposal.addLabelIds]))
          : prev.addLabelIds;
      const nextAddSet = new Set(nextAddLabelIds);
      return {
        ...prev,
        ...(proposal.columnId !== null ? { columnId: proposal.columnId } : {}),
        ...(proposal.priority !== null ? { priority: proposal.priority } : {}),
        ...(proposal.issueType !== null ? { issueType: proposal.issueType } : {}),
        ...(proposal.assigneePositionId !== null
          ? { assigneeValue: proposal.assigneePositionId }
          : {}),
        ...(proposal.milestoneId !== null ? { milestoneValue: proposal.milestoneId } : {}),
        ...(cyclesEnabled && proposal.cycleId !== null
          ? { cycleValue: proposal.cycleId }
          : {}),
        addLabelIds: nextAddLabelIds,
        removeLabelIds: prev.removeLabelIds.filter((id) => !nextAddSet.has(id)),
      };
    });
  };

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
      ref={barRef}
      role="region"
      aria-label={t('softwareMeta.bulk.regionLabel')}
      data-testid="project-bulk-action-bar"
      className="sticky bottom-0 z-20 space-y-2"
    >
      <ProjectBulkTriageVyProposalCard
        projectId={projectId}
        selectedTaskIds={selectedTaskIds}
        result={vyTriage.result}
        actionError={vyTriage.actionError}
        columns={columns}
        seats={seats}
        milestones={milestones}
        cycles={cycles}
        labels={labels}
        cyclesEnabled={cyclesEnabled}
        projectArchived={projectArchived}
        isApplying={isPending}
        onStageProposal={stageProposalIntoDraft}
        onApplyProposal={onApply}
        onDismiss={vyTriage.dismiss}
      />
      <StickyActionBar
        placement="sticky"
        className="static rounded-xl border"
        status={
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2">
            <Badge variant="brand" className="tabular-nums" data-testid="project-bulk-selected-count">
              {t('softwareMeta.bulk.selectedCount', { count: String(selectedTaskIds.length) })}
            </Badge>
            <span className="text-xs text-muted-foreground tabular-nums">
              {selectedTaskIds.length}/{PROJECT_BULK_UPDATE_MAX_TASKS}
            </span>
          </div>
          {overCap && (
            <p className="text-xs text-warning" data-testid="bulk-cap-warning">
              {t('softwareMeta.bulk.capReached', { max: String(PROJECT_BULK_UPDATE_MAX_TASKS) })}
            </p>
          )}
          {submitError !== null && (
            <div data-testid="bulk-error-text">
              <ErrorText>{errorMessage(submitError)}</ErrorText>
            </div>
          )}
        </div>
      }
      actions={
        <>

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

        {activeCustomFields.length > 0 && pickedField && (
          <Popover>
            <PopoverTrigger
              data-testid="bulk-custom-field-trigger"
              render={<Button type="button" variant="outline" size="sm" className="min-h-11 md:min-h-8" />}
            >
              {Object.keys(draft.customFieldUpdates).length > 0
                ? t('softwareMeta.bulk.customFieldsSelectedButton', {
                    count: String(Object.keys(draft.customFieldUpdates).length),
                  })
                : t('softwareMeta.bulk.customFieldsButton')}
            </PopoverTrigger>
            <PopoverContent className="w-80 space-y-3" data-testid="bulk-custom-field-popover">
              <PopoverTitle className="text-xs">{t('customFields.heading')}</PopoverTitle>

              {Object.entries(draft.customFieldUpdates).length > 0 && (
                <ul className="space-y-1">
                  {Object.entries(draft.customFieldUpdates).map(([fieldId, entry]) => {
                    const cf = activeCustomFields.find((f) => f.id === fieldId);
                    return (
                      <li
                        key={fieldId}
                        className="flex items-center justify-between gap-2 rounded border border-border bg-muted/30 px-2 py-1 text-xs"
                      >
                        <span className="truncate">
                          {`${cf?.name ?? fieldId} · ${
                            entry.action === 'clear'
                              ? t('softwareMeta.bulk.customFieldActionClear')
                              : t('softwareMeta.bulk.customFieldActionSet')
                          }`}
                        </span>
                        <button
                          type="button"
                          aria-label={t('softwareMeta.bulk.customFieldRemoveRule')}
                          onClick={() =>
                            setDraft((prev) => {
                              const next = { ...prev.customFieldUpdates };
                              delete next[fieldId];
                              return { ...prev, customFieldUpdates: next };
                            })
                          }
                          className="grid min-h-11 min-w-11 shrink-0 place-items-center rounded text-muted-foreground hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6 md:min-w-6"
                        >
                          ×
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}

              <div className="space-y-2">
                <NativeSelect
                  aria-label={t('softwareMeta.bulk.customFieldPick')}
                  value={pickedField.id}
                  onChange={(e) => {
                    setPickedFieldId(e.target.value);
                    setPickedDraft(emptyCustomFieldInputDraft());
                  }}
                  data-testid="bulk-custom-field-select"
                  className="w-full max-md:[&>select]:min-h-11"
                >
                  {activeCustomFields.map((cf) => (
                    <NativeSelectOption key={cf.id} value={cf.id}>
                      {cf.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>

                <NativeSelect
                  aria-label={t('softwareMeta.bulk.customFieldActionSet')}
                  value={pickedAction}
                  onChange={(e) => setPickedAction(e.target.value as 'set' | 'clear')}
                  data-testid="bulk-custom-field-action-select"
                  className="w-full max-md:[&>select]:min-h-11"
                >
                  <NativeSelectOption value="set">{t('softwareMeta.bulk.customFieldActionSet')}</NativeSelectOption>
                  <NativeSelectOption value="clear">{t('softwareMeta.bulk.customFieldActionClear')}</NativeSelectOption>
                </NativeSelect>

                {pickedAction === 'set' && (
                  <ProjectCustomFieldTypedControl
                    idPrefix="bulk-cf"
                    field={pickedField}
                    draft={pickedDraft}
                    errorKind={validateCustomFieldDraft(pickedField.fieldType, pickedDraft)}
                    onChange={setPickedDraft}
                  />
                )}

                <Button
                  type="button"
                  size="sm"
                  disabled={
                    pickedAction === 'set' &&
                    (validateCustomFieldDraft(pickedField.fieldType, pickedDraft) !== null ||
                      draftToCustomFieldWriteValue(pickedField.fieldType, pickedDraft) === null)
                  }
                  onClick={() => {
                    setDraft((prev) => ({
                      ...prev,
                      customFieldUpdates: {
                        ...prev.customFieldUpdates,
                        [pickedField.id]: {
                          action: pickedAction,
                          fieldType: pickedField.fieldType,
                          draft: pickedDraft,
                        },
                      },
                    }));
                  }}
                  data-testid="bulk-custom-field-stage-btn"
                  className="min-h-11 md:min-h-8"
                >
                  {t('softwareMeta.bulk.customFieldAddRule')}
                </Button>
              </div>
            </PopoverContent>
          </Popover>
        )}

        <ProjectBulkTriageVyTrigger
          isPending={vyTriage.isPending}
          disabled={vyTriggerDisabled}
          onTrigger={vyTriage.trigger}
        />

        <Button
          type="button"
          size="sm"
          disabled={isPending || payload === null}
          data-testid="bulk-apply-button"
          className="min-h-11 md:min-h-8"
          onClick={() => {
            if (!payload) return;
            onApply(payload);
          }}
        >
          {isPending ? t('softwareMeta.bulk.applying') : t('softwareMeta.bulk.apply')}
        </Button>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={isPending}
          data-testid="bulk-clear-button"
          className="min-h-11 md:min-h-8"
          onClick={() => {
            vyTriage.dismiss();
            setDraft(INITIAL_BULK_DRAFT);
            setSubmitError(null);
            onClearSelection();
          }}
        >
          {t('softwareMeta.bulk.clear')}
        </Button>
        </>
      }
      />
    </div>
  );
}
