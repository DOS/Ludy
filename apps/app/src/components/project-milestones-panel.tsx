// SPDX-License-Identifier: AGPL-3.0-only
// Milestone progress strip and management dialog for Projects Software Core Slice 1 (#6339, ADR-0064).
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_MILESTONES_ACTIVE_MAX,
  PROJECT_MILESTONE_DESCRIPTION_MAX,
  PROJECT_MILESTONE_NAME_MAX,
  PROJECT_MILESTONE_STATUSES,
  type ProjectMilestone,
  type ProjectMilestoneStatus,
} from '@ludy/kernel-contract';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { MILESTONE_STATUS_VARIANT } from '../lib/projects.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { MilestoneGoalAlignment } from './project-goals-panel.tsx';
import { ErrorText } from './ui.tsx';

function milestonePct(done: number, total: number): number {
  if (total <= 0) return 0;
  return Math.min(100, Math.round((done / total) * 100));
}

/** Slim strip shown on board/list only when at least 1 active milestone exists (zero clutter at default). */
export function ProjectMilestonesStrip({
  milestones,
  selectedMilestoneId,
  onSelectMilestoneId,
}: {
  milestones: readonly ProjectMilestone[];
  selectedMilestoneId: string;
  onSelectMilestoneId: (milestoneId: string) => void;
}) {
  const t = useTranslations('projects');
  const f = useFormat();

  if (milestones.length === 0) return null;

  return (
    <div
      className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card px-3 py-2"
      data-testid="project-milestones-strip"
    >
      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <ProjectIcon name="target" className="size-3.5" />
        <span>{t('softwareMeta.milestonesLabel')}:</span>
      </span>
      {milestones.map((ms) => {
        const active = selectedMilestoneId === ms.id;
        return (
          <button
            key={ms.id}
            type="button"
            aria-pressed={active}
            onClick={() => onSelectMilestoneId(active ? '' : ms.id)}
            data-testid={`milestone-strip-chip-${ms.id}`}
            className={`inline-flex min-h-11 items-center gap-2 rounded-lg border px-2.5 text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8 ${
              active
                ? 'border-primary bg-primary/10 font-medium text-primary'
                : 'border-border bg-muted/35 text-foreground hover:bg-muted/70'
            }`}
          >
            <span className="max-w-44 truncate">{ms.name}</span>
            <span className="tabular-nums text-muted-foreground">
              {t('softwareMeta.milestoneProgress', {
                done: String(ms.doneTaskCount),
                total: String(ms.taskCount),
              })}
            </span>
            {ms.targetOn && <span className="tabular-nums text-muted-foreground">{f.date(ms.targetOn)}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function ProjectMilestonesDialog({
  open,
  onOpenChange,
  projectId,
  activeMilestones,
  canManage,
  goalsEnabled = false,
  selectedMilestoneId,
  onFilterMilestone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  activeMilestones: readonly ProjectMilestone[];
  canManage: boolean;
  goalsEnabled?: boolean;
  selectedMilestoneId: string;
  onFilterMilestone: (milestoneId: string) => void;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const f = useFormat();
  const createNameId = useId();
  const createTargetId = useId();
  const createDescId = useId();

  const [includeArchived, setIncludeArchived] = useState(false);
  const [name, setName] = useState('');
  const [targetOn, setTargetOn] = useState('');
  const [description, setDescription] = useState('');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editDesc, setEditDesc] = useState('');
  const [editTargetOn, setEditTargetOn] = useState('');
  const [editStatus, setEditStatus] = useState<ProjectMilestoneStatus>('open');
  const [confirmDelete, setConfirmDelete] = useState<ProjectMilestone | null>(null);

  const listQuery = useQuery({
    ...orpc.projects.milestones.list.queryOptions({ input: { projectId, includeArchived: true } }),
    enabled: open && includeArchived,
  });

  const milestones = includeArchived && listQuery.data ? listQuery.data.milestones : activeMilestones;
  const activeCount = activeMilestones.filter((m) => m.status !== 'archived').length;
  const atCap = activeCount >= PROJECT_MILESTONES_ACTIVE_MAX;

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.projects.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.tasks.key() }),
    ]);
  };

  const createMs = useMutation(
    orpc.projects.milestones.create.mutationOptions({
      onSuccess: async () => {
        setName('');
        setTargetOn('');
        setDescription('');
        await invalidate();
      },
    }),
  );

  const updateMs = useMutation(
    orpc.projects.milestones.update.mutationOptions({
      onSuccess: async () => {
        setEditingId(null);
        await invalidate();
      },
    }),
  );

  const deleteMs = useMutation(
    orpc.projects.milestones.delete.mutationOptions({
      onSuccess: async (_res, vars) => {
        if (selectedMilestoneId === vars.milestoneId) {
          onFilterMilestone('');
        }
        setConfirmDelete(null);
        await invalidate();
      },
    }),
  );

  const mutationError = createMs.error ?? updateMs.error ?? deleteMs.error ?? listQuery.error;

  const handleCreate = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || atCap || createMs.isPending || hasInvalidDate(e.currentTarget)) return;
    createMs.mutate({
      projectId,
      name: trimmed,
      description: description.trim() || null,
      targetOn: targetOn.trim() || null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleSaveEdit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!editingId || updateMs.isPending || hasInvalidDate(e.currentTarget)) return;
    const trimmed = editName.trim();
    if (!trimmed) return;
    updateMs.mutate({
      projectId,
      milestoneId: editingId,
      name: trimmed,
      description: editDesc.trim() || null,
      targetOn: editTargetOn.trim() || null,
      status: editStatus,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent closeLabel={tc('close')} className="max-h-[90vh] overflow-y-auto sm:max-w-xl" data-testid="project-milestones-dialog">
          <DialogHeader>
            <DialogTitle>{t('softwareMeta.milestonesDialogTitle')}</DialogTitle>
            <DialogDescription>{t('softwareMeta.milestonesDialogDesc')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

            <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground md:min-h-8">
              <Checkbox
                checked={includeArchived}
                onCheckedChange={(checked) => setIncludeArchived(checked === true)}
              />
              <span>{t('softwareMeta.milestoneShowArchived')}</span>
            </label>

            {milestones.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                {t('softwareMeta.milestoneEmpty')}
              </p>
            ) : (
              <ul className="space-y-2.5" aria-label={t('softwareMeta.milestonesDialogTitle')}>
                {milestones.map((ms) => {
                  const isEditing = editingId === ms.id;
                  const pctValue = milestonePct(ms.doneTaskCount, ms.taskCount);
                  const isFiltering = selectedMilestoneId === ms.id;
                  return (
                    <li
                      key={ms.id}
                      data-testid={`project-milestone-row-${ms.id}`}
                      className="rounded-lg border border-border bg-card p-3"
                    >
                      {isEditing ? (
                        <form onSubmit={handleSaveEdit} className="space-y-2.5">
                          <div className="space-y-1">
                            <Label htmlFor={`edit-ms-name-${ms.id}`}>{t('softwareMeta.milestoneNameLabel')}</Label>
                            <Input
                              id={`edit-ms-name-${ms.id}`}
                              required
                              maxLength={PROJECT_MILESTONE_NAME_MAX}
                              value={editName}
                              onChange={(e) => setEditName(e.target.value)}
                              className="min-h-11 md:min-h-9"
                            />
                          </div>
                          <div className="grid gap-3 sm:grid-cols-2">
                            <div className="space-y-1">
                              <Label htmlFor={`edit-ms-target-${ms.id}`}>{t('softwareMeta.milestoneTargetOnLabel')}</Label>
                              <DateInput
                                id={`edit-ms-target-${ms.id}`}
                                value={editTargetOn}
                                onChange={setEditTargetOn}
                                aria-label={t('softwareMeta.milestoneTargetOnLabel')}
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`edit-ms-status-${ms.id}`}>{t('softwareMeta.milestoneStatusLabel')}</Label>
                              <NativeSelect
                                id={`edit-ms-status-${ms.id}`}
                                value={editStatus}
                                onChange={(e) => setEditStatus(e.target.value as ProjectMilestoneStatus)}
                                className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
                              >
                                {PROJECT_MILESTONE_STATUSES.map((st) => (
                                  <NativeSelectOption key={st} value={st}>
                                    {t(`softwareMeta.milestoneStatuses.${st}`)}
                                  </NativeSelectOption>
                                ))}
                              </NativeSelect>
                            </div>
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor={`edit-ms-desc-${ms.id}`}>{t('softwareMeta.milestoneDescLabel')}</Label>
                            <Textarea
                              id={`edit-ms-desc-${ms.id}`}
                              rows={2}
                              maxLength={PROJECT_MILESTONE_DESCRIPTION_MAX}
                              value={editDesc}
                              onChange={(e) => setEditDesc(e.target.value)}
                            />
                          </div>
                          <div className="flex flex-wrap justify-end gap-2">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setEditingId(null)}
                              className="min-h-11 md:min-h-8"
                            >
                              {t('softwareMeta.milestoneCancelBtn')}
                            </Button>
                            <Button
                              type="submit"
                              size="sm"
                              disabled={!editName.trim()}
                              loading={updateMs.isPending}
                              className="min-h-11 md:min-h-8"
                            >
                              {t('softwareMeta.milestoneSaveBtn')}
                            </Button>
                          </div>
                        </form>
                      ) : (
                        <div className="space-y-2">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 flex-1 space-y-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium text-foreground">{ms.name}</span>
                                <Badge variant={MILESTONE_STATUS_VARIANT[ms.status]}>
                                  {t(`softwareMeta.milestoneStatuses.${ms.status}`)}
                                </Badge>
                                {ms.targetOn && (
                                  <span className="text-xs tabular-nums text-muted-foreground">
                                    {t('softwareMeta.milestoneTargetPrefix', { date: f.date(ms.targetOn) })}
                                  </span>
                                )}
                              </div>
                              {ms.description && <p className="text-xs text-muted-foreground">{ms.description}</p>}
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-1">
                              <Button
                                type="button"
                                size="sm"
                                variant={isFiltering ? 'secondary' : 'outline'}
                                onClick={() => {
                                  onFilterMilestone(isFiltering ? '' : ms.id);
                                  onOpenChange(false);
                                }}
                                className="min-h-11 md:min-h-8"
                              >
                                <ProjectIcon name="filters" className="size-3.5" />
                                <span>{isFiltering ? t('softwareMeta.milestoneActiveFilter') : t('softwareMeta.milestoneFilterAction')}</span>
                              </Button>
                              {canManage && (
                                <>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    aria-label={`${t('softwareMeta.milestoneEditBtn')}: ${ms.name}`}
                                    onClick={() => {
                                      setEditingId(ms.id);
                                      setEditName(ms.name);
                                      setEditDesc(ms.description ?? '');
                                      setEditTargetOn(ms.targetOn ?? '');
                                      setEditStatus(ms.status);
                                    }}
                                    className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
                                  >
                                    <ProjectIcon name="edit" className="size-3.5" />
                                  </Button>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    aria-label={`${t('softwareMeta.milestoneDeleteBtn')}: ${ms.name}`}
                                    onClick={() => setConfirmDelete(ms)}
                                    className="min-h-11 min-w-11 text-destructive hover:bg-destructive/10 hover:text-destructive md:min-h-8 md:min-w-8"
                                  >
                                    <ProjectIcon name="remove" className="size-3.5" />
                                  </Button>
                                </>
                              )}
                            </div>
                          </div>
                          <div className="space-y-1">
                            <div className="flex items-center justify-between text-[11px] tabular-nums text-muted-foreground">
                              <span>
                                {t('softwareMeta.milestoneProgress', {
                                  done: String(ms.doneTaskCount),
                                  total: String(ms.taskCount),
                                })}
                              </span>
                              <span>{pctValue}%</span>
                            </div>
                            <div
                              role="progressbar"
                              aria-valuenow={pctValue}
                              aria-valuemin={0}
                              aria-valuemax={100}
                              aria-label={ms.name}
                              className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                            >
                              <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pctValue}%` }} />
                            </div>
                          </div>
                          <MilestoneGoalAlignment
                            projectId={projectId}
                            milestone={ms}
                            goalsEnabled={goalsEnabled}
                            canManage={canManage}
                          />
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {canManage && (
              atCap ? (
                <Alert>
                  <AlertDescription className="text-xs">{t('softwareMeta.milestoneCapHint')}</AlertDescription>
                </Alert>
              ) : (
                <form onSubmit={handleCreate} className="space-y-3 rounded-lg border border-border bg-muted/25 p-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor={createNameId}>{t('softwareMeta.milestoneNameLabel')}</Label>
                      <Input
                        id={createNameId}
                        required
                        maxLength={PROJECT_MILESTONE_NAME_MAX}
                        placeholder={t('softwareMeta.milestoneNamePlaceholder')}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        className="min-h-11 md:min-h-9"
                        data-testid="project-milestone-name-input"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor={createTargetId}>{t('softwareMeta.milestoneTargetOnLabel')}</Label>
                      <DateInput
                        id={createTargetId}
                        value={targetOn}
                        onChange={setTargetOn}
                        aria-label={t('softwareMeta.milestoneTargetOnLabel')}
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={createDescId}>{t('softwareMeta.milestoneDescLabel')}</Label>
                    <Textarea
                      id={createDescId}
                      rows={2}
                      maxLength={PROJECT_MILESTONE_DESCRIPTION_MAX}
                      placeholder={t('softwareMeta.milestoneDescPlaceholder')}
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  </div>
                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      disabled={!name.trim()}
                      loading={createMs.isPending}
                      data-testid="project-milestone-create-submit"
                      className="min-h-11 md:min-h-9"
                    >
                      <ProjectIcon name="plus" />
                      {t('softwareMeta.milestoneCreateBtn')}
                    </Button>
                  </div>
                </form>
              )
            )}
          </div>

          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" className="min-h-11 md:min-h-9" />}>
              {tc('close')}
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={confirmDelete !== null}
        onOpenChange={(next) => {
          if (!next) setConfirmDelete(null);
        }}
        destructive
        disabled={deleteMs.isPending}
        title={t('softwareMeta.milestoneDeleteConfirmTitle', { name: confirmDelete?.name ?? '' })}
        description={t('softwareMeta.milestoneDeleteConfirmDesc')}
        confirm={t('softwareMeta.milestoneDeleteBtn')}
        onConfirm={() => {
          if (!confirmDelete) return;
          deleteMs.mutate({
            projectId,
            milestoneId: confirmDelete.id,
            idempotencyKey: crypto.randomUUID(),
          });
        }}
      />
    </>
  );
}
