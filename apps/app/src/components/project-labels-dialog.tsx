// SPDX-License-Identifier: AGPL-3.0-only
// Dialog and reusable multi-select picker for scoped per-project labels (#6339, ADR-0064).
import { useMutation } from '@tanstack/react-query';
import {
  PROJECT_LABELS_MAX,
  PROJECT_LABEL_COLOR_TOKENS,
  PROJECT_LABEL_DESCRIPTION_MAX,
  PROJECT_LABEL_NAME_MAX,
  PROJECT_TASK_LABELS_MAX,
  type ProjectLabel,
  type ProjectLabelColorToken,
} from '@ludy/kernel-contract';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PROJECT_LABEL_SWATCH, PROJECT_LABEL_TONE } from '../lib/projects.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { ErrorText } from './ui.tsx';

function LabelColorSwatchPicker({
  value,
  onChange,
  disabled = false,
}: {
  value: ProjectLabelColorToken;
  onChange: (next: ProjectLabelColorToken) => void;
  disabled?: boolean | undefined;
}) {
  const t = useTranslations('projects');
  return (
    <div role="radiogroup" aria-label={t('softwareMeta.labelColorLabel')} className="flex flex-wrap gap-1.5">
      {PROJECT_LABEL_COLOR_TOKENS.map((token) => {
        const selected = value === token;
        return (
          <button
            key={token}
            type="button"
            role="radio"
            aria-checked={selected}
            aria-label={t(`softwareMeta.labelColorNames.${token}`)}
            title={t(`softwareMeta.labelColorNames.${token}`)}
            disabled={disabled}
            onClick={() => onChange(token)}
            className={`inline-flex size-11 items-center justify-center rounded-md border transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:size-8 ${
              selected ? 'border-foreground bg-muted ring-1 ring-foreground/40' : 'border-border bg-card hover:bg-muted/60'
            }`}
          >
            <span className={`size-4 rounded-full ${PROJECT_LABEL_SWATCH[token]}`} aria-hidden="true" />
          </button>
        );
      })}
    </div>
  );
}

/** Multi-select toggle chip list for assigning up to PROJECT_TASK_LABELS_MAX labels on a task. */
export function ProjectTaskLabelsSelector({
  labels,
  selectedIds,
  onChange,
  disabled = false,
  compact = false,
}: {
  labels: readonly ProjectLabel[];
  selectedIds: readonly string[];
  onChange: (next: string[]) => void;
  disabled?: boolean | undefined;
  compact?: boolean | undefined;
}) {
  const t = useTranslations('projects');
  const selectedSet = new Set(selectedIds);
  const atLimit = selectedSet.size >= PROJECT_TASK_LABELS_MAX;

  if (labels.length === 0) {
    return compact ? null : (
      <p className="text-xs text-muted-foreground">{t('softwareMeta.taskMeta.noLabelsHint')}</p>
    );
  }

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('softwareMeta.taskMeta.labels')}>
        {labels.map((label) => {
          const checked = selectedSet.has(label.id);
          const blocked = !checked && atLimit;
          return (
            <button
              key={label.id}
              type="button"
              disabled={disabled || blocked}
              aria-pressed={checked}
              onClick={() => {
                if (checked) {
                  onChange(selectedIds.filter((id) => id !== label.id));
                } else if (!atLimit) {
                  onChange([...selectedIds, label.id]);
                }
              }}
              data-testid={`task-label-option-${label.id}`}
              className={`inline-flex min-h-11 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-opacity focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7 ${
                checked
                  ? `${PROJECT_LABEL_TONE[label.colorToken]} ring-1 ring-foreground/30`
                  : 'border-border bg-card text-muted-foreground hover:bg-muted/50'
              } ${blocked ? 'opacity-45' : ''}`}
            >
              <span className={`size-2 rounded-full ${PROJECT_LABEL_SWATCH[label.colorToken]}`} aria-hidden="true" />
              <span className="max-w-36 truncate">{label.name}</span>
              {checked && <ProjectIcon name="check" className="size-3" />}
            </button>
          );
        })}
      </div>
      {atLimit && (
        <p className="text-xs text-muted-foreground" role="status">
          {t('softwareMeta.labelLimitReached')}
        </p>
      )}
    </div>
  );
}

export function ProjectLabelsDialog({
  open,
  onOpenChange,
  projectId,
  labels,
  canWrite,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  labels: readonly ProjectLabel[];
  canWrite: boolean;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const createNameId = useId();
  const createDescId = useId();

  const [name, setName] = useState('');
  const [colorToken, setColorToken] = useState<ProjectLabelColorToken>('neutral');
  const [description, setDescription] = useState('');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editColor, setEditColor] = useState<ProjectLabelColorToken>('neutral');
  const [editDesc, setEditDesc] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<ProjectLabel | null>(null);

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.projects.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.tasks.key() }),
    ]);
  };

  const createLabel = useMutation(
    orpc.projects.labels.create.mutationOptions({
      onSuccess: async () => {
        setName('');
        setColorToken('neutral');
        setDescription('');
        await invalidate();
      },
    }),
  );

  const updateLabel = useMutation(
    orpc.projects.labels.update.mutationOptions({
      onSuccess: async () => {
        setEditingId(null);
        await invalidate();
      },
    }),
  );

  const deleteLabel = useMutation(
    orpc.projects.labels.delete.mutationOptions({
      onSuccess: async () => {
        setConfirmDelete(null);
        await invalidate();
      },
    }),
  );

  const atCap = labels.length >= PROJECT_LABELS_MAX;
  const mutationError = createLabel.error ?? updateLabel.error ?? deleteLabel.error;

  const handleCreate = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed || atCap || createLabel.isPending) return;
    createLabel.mutate({
      projectId,
      name: trimmed,
      colorToken,
      description: description.trim() || null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleSaveEdit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!editingId || updateLabel.isPending) return;
    const trimmed = editName.trim();
    if (!trimmed) return;
    updateLabel.mutate({
      projectId,
      labelId: editingId,
      name: trimmed,
      colorToken: editColor,
      description: editDesc.trim() || null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent closeLabel={tc('close')} className="max-h-[90vh] overflow-y-auto sm:max-w-lg" data-testid="project-labels-dialog">
          <DialogHeader>
            <DialogTitle>{t('softwareMeta.labelsDialogTitle')}</DialogTitle>
            <DialogDescription>{t('softwareMeta.labelsDialogDesc')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

            {labels.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                {t('softwareMeta.labelEmpty')}
              </p>
            ) : (
              <ul className="space-y-2" aria-label={t('softwareMeta.labelsDialogTitle')}>
                {labels.map((label) => {
                  const isEditing = editingId === label.id;
                  return (
                    <li
                      key={label.id}
                      data-testid={`project-label-row-${label.id}`}
                      className="rounded-lg border border-border bg-card p-3"
                    >
                      {isEditing ? (
                        <form onSubmit={handleSaveEdit} className="space-y-2.5">
                          <div className="space-y-1">
                            <Label htmlFor={`edit-label-name-${label.id}`}>{t('softwareMeta.labelNameLabel')}</Label>
                            <Input
                              id={`edit-label-name-${label.id}`}
                              required
                              maxLength={PROJECT_LABEL_NAME_MAX}
                              value={editName}
                              onChange={(e) => setEditName(e.target.value)}
                              className="min-h-11 md:min-h-9"
                            />
                          </div>
                          <div className="space-y-1">
                            <span className="text-xs font-medium text-foreground">{t('softwareMeta.labelColorLabel')}</span>
                            <LabelColorSwatchPicker value={editColor} onChange={setEditColor} />
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor={`edit-label-desc-${label.id}`}>{t('softwareMeta.labelDescLabel')}</Label>
                            <Input
                              id={`edit-label-desc-${label.id}`}
                              maxLength={PROJECT_LABEL_DESCRIPTION_MAX}
                              placeholder={t('softwareMeta.labelDescPlaceholder')}
                              value={editDesc}
                              onChange={(e) => setEditDesc(e.target.value)}
                              className="min-h-11 md:min-h-9"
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
                              {t('softwareMeta.labelCancelBtn')}
                            </Button>
                            <Button
                              type="submit"
                              size="sm"
                              disabled={!editName.trim()}
                              loading={updateLabel.isPending}
                              className="min-h-11 md:min-h-8"
                            >
                              {t('softwareMeta.labelSaveBtn')}
                            </Button>
                          </div>
                        </form>
                      ) : (
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${PROJECT_LABEL_TONE[label.colorToken]}`}
                              >
                                <span
                                  className={`size-2 rounded-full ${PROJECT_LABEL_SWATCH[label.colorToken]}`}
                                  aria-hidden="true"
                                />
                                <span>{label.name}</span>
                              </span>
                              <Badge variant="outline" className="h-5 px-1.5 text-[11px] tabular-nums">
                                {t('softwareMeta.labelTasksCount', { count: String(label.taskCount ?? 0) })}
                              </Badge>
                            </div>
                            {label.description && (
                              <p className="text-xs text-muted-foreground">{label.description}</p>
                            )}
                          </div>
                          {canWrite && (
                            <div className="flex shrink-0 items-center gap-1">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                aria-label={`${t('softwareMeta.labelEditBtn')}: ${label.name}`}
                                onClick={() => {
                                  setEditingId(label.id);
                                  setEditName(label.name);
                                  setEditColor(label.colorToken);
                                  setEditDesc(label.description ?? '');
                                }}
                                className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
                              >
                                <ProjectIcon name="edit" className="size-3.5" />
                              </Button>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                aria-label={`${t('softwareMeta.labelDeleteBtn')}: ${label.name}`}
                                onClick={() => setConfirmDelete(label)}
                                className="min-h-11 min-w-11 text-destructive hover:bg-destructive/10 hover:text-destructive md:min-h-8 md:min-w-8"
                              >
                                <ProjectIcon name="remove" className="size-3.5" />
                              </Button>
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {canWrite && (
              atCap ? (
                <Alert>
                  <AlertDescription className="text-xs">{t('softwareMeta.labelCapHint')}</AlertDescription>
                </Alert>
              ) : (
                <form onSubmit={handleCreate} className="space-y-3 rounded-lg border border-border bg-muted/25 p-3">
                  <div className="space-y-1.5">
                    <Label htmlFor={createNameId}>{t('softwareMeta.labelNameLabel')}</Label>
                    <Input
                      id={createNameId}
                      required
                      maxLength={PROJECT_LABEL_NAME_MAX}
                      placeholder={t('softwareMeta.labelNamePlaceholder')}
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      className="min-h-11 md:min-h-9"
                      data-testid="project-label-name-input"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <span className="text-xs font-medium text-foreground">{t('softwareMeta.labelColorLabel')}</span>
                    <LabelColorSwatchPicker value={colorToken} onChange={setColorToken} />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor={createDescId}>{t('softwareMeta.labelDescLabel')}</Label>
                    <Input
                      id={createDescId}
                      maxLength={PROJECT_LABEL_DESCRIPTION_MAX}
                      placeholder={t('softwareMeta.labelDescPlaceholder')}
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      className="min-h-11 md:min-h-9"
                    />
                  </div>
                  <div className="flex justify-end">
                    <Button
                      type="submit"
                      disabled={!name.trim()}
                      loading={createLabel.isPending}
                      data-testid="project-label-create-submit"
                      className="min-h-11 md:min-h-9"
                    >
                      <ProjectIcon name="plus" />
                      {t('softwareMeta.labelCreateBtn')}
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
        disabled={deleteLabel.isPending}
        title={t('softwareMeta.labelDeleteConfirmTitle', { name: confirmDelete?.name ?? '' })}
        description={t('softwareMeta.labelDeleteConfirmDesc')}
        confirm={t('softwareMeta.labelDeleteBtn')}
        onConfirm={() => {
          if (!confirmDelete) return;
          deleteLabel.mutate({
            projectId,
            labelId: confirmDelete.id,
            idempotencyKey: crypto.randomUUID(),
          });
        }}
      />
    </>
  );
}
