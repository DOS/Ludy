// SPDX-License-Identifier: AGPL-3.0-only
// Dialogs for managing per-project issue templates and creating tasks from a template (#6340, ADR-0064).
import { useMutation } from '@tanstack/react-query';
import {
  PROJECT_ISSUE_TEMPLATES_MAX,
  PROJECT_ISSUE_TEMPLATE_BODY_MAX,
  PROJECT_ISSUE_TEMPLATE_NAME_MAX,
  PROJECT_ISSUE_TEMPLATE_TITLE_PREFIX_MAX,
  PROJECT_TASK_LABELS_MAX,
  PROJECT_TASK_TITLE_MAX,
  type ProjectBulkCustomFieldUpdateItem,
  type ProjectCustomField,
  type ProjectIssueTemplate,
  type ProjectLabel,
  type ProjectMilestone,
  type ProjectSeat,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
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
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { taskDueFromDay } from '../lib/agents.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { browserTimeZone } from '../lib/my-work.ts';
import { useRootAssigneeLabel } from '../lib/root-assignee.ts';
import {
  ISSUE_TYPE_BADGE_VARIANT,
  ISSUE_TYPE_ICON_NAME,
  PRIORITY_BADGE_VARIANT,
  PRIORITY_ICON_NAME,
  PROJECT_LABEL_SWATCH,
  PROJECT_LABEL_TONE,
  PROJECT_TASK_ISSUE_TYPES,
  PROJECT_TASK_PRIORITIES,
} from '../lib/projects.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput } from './date-input.tsx';
import { ProjectIssueTriageCard, type ProjectIssueTriageApplySelection } from './project-issue-triage-card.tsx';
import {
  ProjectCustomFieldTypedControl,
  collectCreateCustomFieldsPayload,
  emptyCustomFieldInputDraft,
  type CustomFieldInputDraft,
} from './project-custom-fields-dialog.tsx';
import { ProjectTaskLabelsSelector } from './project-labels-dialog.tsx';
import { seatOptionLabel } from './project-task-dialog.tsx';
import { ErrorText } from './ui.tsx';

/**
 * Replaces the previous template's prefix (if present) and prepends the next template's prefix cleanly
 * without duplicating prefixes when switching issue templates in a task composer.
 */
export function applyIssueTemplateTitle(
  currentTitle: string,
  nextTemplate: ProjectIssueTemplate | null,
  previousPrefix: string | null,
): string {
  let base = currentTitle;
  const prevTrimmed = previousPrefix?.trim() ?? '';
  if (prevTrimmed && base.startsWith(prevTrimmed)) {
    base = base.slice(prevTrimmed.length).replace(/^\s+/, '');
  }
  const nextTrimmed = nextTemplate?.titlePrefix?.trim() ?? '';
  if (!nextTrimmed) return base;
  if (base.length === 0) return `${nextTrimmed} `;
  if (base.startsWith(nextTrimmed)) return base;
  return `${nextTrimmed} ${base}`;
}

export function ProjectIssueTemplatesDialog({
  open,
  onOpenChange,
  projectId,
  templates,
  labels,
  canManage,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  templates: readonly ProjectIssueTemplate[];
  labels: readonly ProjectLabel[];
  canManage: boolean;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const createNameId = useId();
  const createPrefixId = useId();
  const createBodyId = useId();
  const createTypeId = useId();
  const createPriorityId = useId();

  const [name, setName] = useState('');
  const [issueType, setIssueType] = useState<ProjectTaskIssueType>('task');
  const [defaultPriority, setDefaultPriority] = useState<ProjectTaskPriority>('none');
  const [defaultLabelIds, setDefaultLabelIds] = useState<string[]>([]);
  const [titlePrefix, setTitlePrefix] = useState('');
  const [bodyTemplate, setBodyTemplate] = useState('');

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editType, setEditType] = useState<ProjectTaskIssueType>('task');
  const [editPriority, setEditPriority] = useState<ProjectTaskPriority>('none');
  const [editLabelIds, setEditLabelIds] = useState<string[]>([]);
  const [editPrefix, setEditPrefix] = useState('');
  const [editBody, setEditBody] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<ProjectIssueTemplate | null>(null);

  const labelsById = new Map(labels.map((lbl) => [lbl.id, lbl]));

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.projects.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.tasks.key() }),
    ]);
  };

  const createTemplate = useMutation(
    orpc.projects.issueTemplates.create.mutationOptions({
      onSuccess: async () => {
        setName('');
        setIssueType('task');
        setDefaultPriority('none');
        setDefaultLabelIds([]);
        setTitlePrefix('');
        setBodyTemplate('');
        await invalidate();
      },
    }),
  );

  const updateTemplate = useMutation(
    orpc.projects.issueTemplates.update.mutationOptions({
      onSuccess: async () => {
        setEditingId(null);
        await invalidate();
      },
    }),
  );

  const deleteTemplate = useMutation(
    orpc.projects.issueTemplates.delete.mutationOptions({
      onSuccess: async () => {
        setConfirmDelete(null);
        await invalidate();
      },
    }),
  );

  const atLimit = templates.length >= PROJECT_ISSUE_TEMPLATES_MAX;
  const mutationError = createTemplate.error ?? updateTemplate.error ?? deleteTemplate.error;

  const startEdit = (tpl: ProjectIssueTemplate) => {
    setEditingId(tpl.id);
    setEditName(tpl.name);
    setEditType(tpl.issueType);
    setEditPriority(tpl.defaultPriority);
    setEditLabelIds([...tpl.defaultLabelIds]);
    setEditPrefix(tpl.titlePrefix ?? '');
    setEditBody(tpl.bodyTemplate ?? '');
  };

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!canManage || atLimit || !trimmedName || createTemplate.isPending) return;
    const trimmedPrefix = titlePrefix.trim();
    const trimmedBody = bodyTemplate.trim();
    createTemplate.mutate({
      projectId,
      name: trimmedName,
      issueType,
      defaultPriority,
      ...(defaultLabelIds.length > 0 ? { defaultLabelIds } : {}),
      ...(trimmedPrefix ? { titlePrefix: trimmedPrefix } : {}),
      ...(trimmedBody ? { bodyTemplate: bodyTemplate } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleSaveEdit = (e: FormEvent) => {
    e.preventDefault();
    if (!editingId || !canManage || updateTemplate.isPending) return;
    const trimmedName = editName.trim();
    if (!trimmedName) return;
    const trimmedPrefix = editPrefix.trim();
    updateTemplate.mutate({
      projectId,
      templateId: editingId,
      name: trimmedName,
      issueType: editType,
      defaultPriority: editPriority,
      defaultLabelIds: editLabelIds,
      titlePrefix: trimmedPrefix ? trimmedPrefix : null,
      bodyTemplate: editBody.trim() ? editBody : null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          closeLabel={tc('close')}
          className="max-h-[90vh] overflow-y-auto sm:max-w-xl"
          data-testid="project-issue-templates-dialog"
        >
          <DialogHeader>
            <DialogTitle>{t('softwareMeta.issueTemplatesTitle')}</DialogTitle>
            <DialogDescription>{t('softwareMeta.issueTemplatesDescription')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {mutationError && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

            {templates.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">
                {t('softwareMeta.issueTemplateEmpty')}
              </p>
            ) : (
              <ul className="space-y-2" aria-label={t('softwareMeta.issueTemplatesTitle')}>
                {templates.map((tpl) => {
                  const isEditing = editingId === tpl.id;
                  const tplLabels = tpl.defaultLabelIds
                    .map((lid) => labelsById.get(lid))
                    .filter((item): item is ProjectLabel => item !== undefined);
                  return (
                    <li
                      key={tpl.id}
                      data-testid={`project-issue-template-row-${tpl.id}`}
                      className="rounded-lg border border-border bg-card p-3"
                    >
                      {isEditing ? (
                        <form onSubmit={handleSaveEdit} className="space-y-3">
                          <div className="grid gap-3 sm:grid-cols-2">
                            <div className="space-y-1">
                              <Label htmlFor={`edit-tpl-name-${tpl.id}`}>{t('softwareMeta.issueTemplateNameLabel')}</Label>
                              <Input
                                id={`edit-tpl-name-${tpl.id}`}
                                required
                                maxLength={PROJECT_ISSUE_TEMPLATE_NAME_MAX}
                                value={editName}
                                onChange={(e) => setEditName(e.target.value)}
                                className="min-h-11 md:min-h-9"
                              />
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`edit-tpl-prefix-${tpl.id}`}>{t('softwareMeta.issueTemplatePrefixLabel')}</Label>
                              <Input
                                id={`edit-tpl-prefix-${tpl.id}`}
                                maxLength={PROJECT_ISSUE_TEMPLATE_TITLE_PREFIX_MAX}
                                placeholder={t('softwareMeta.issueTemplatePrefixPlaceholder')}
                                value={editPrefix}
                                onChange={(e) => setEditPrefix(e.target.value)}
                                className="min-h-11 md:min-h-9"
                              />
                            </div>
                          </div>
                          <div className="grid gap-3 sm:grid-cols-2">
                            <div className="space-y-1">
                              <Label htmlFor={`edit-tpl-type-${tpl.id}`}>{t('softwareMeta.issueTypeLabel')}</Label>
                              <NativeSelect
                                id={`edit-tpl-type-${tpl.id}`}
                                value={editType}
                                onChange={(e) => setEditType(e.target.value as ProjectTaskIssueType)}
                                className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
                              >
                                {PROJECT_TASK_ISSUE_TYPES.map((kind) => (
                                  <NativeSelectOption key={kind} value={kind}>
                                    {t(`softwareMeta.issueTypes.${kind}`)}
                                  </NativeSelectOption>
                                ))}
                              </NativeSelect>
                            </div>
                            <div className="space-y-1">
                              <Label htmlFor={`edit-tpl-priority-${tpl.id}`}>{t('softwareMeta.priorityLabel')}</Label>
                              <NativeSelect
                                id={`edit-tpl-priority-${tpl.id}`}
                                value={editPriority}
                                onChange={(e) => setEditPriority(e.target.value as ProjectTaskPriority)}
                                className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
                              >
                                {PROJECT_TASK_PRIORITIES.map((p) => (
                                  <NativeSelectOption key={p} value={p}>
                                    {t(`softwareMeta.priorities.${p}`)}
                                  </NativeSelectOption>
                                ))}
                              </NativeSelect>
                            </div>
                          </div>
                          {labels.length > 0 && (
                            <div className="space-y-1">
                              <span className="text-xs font-medium text-foreground">{t('softwareMeta.issueTemplateLabelsLabel')}</span>
                              <ProjectTaskLabelsSelector labels={labels} selectedIds={editLabelIds} onChange={setEditLabelIds} />
                            </div>
                          )}
                          <div className="space-y-1">
                            <Label htmlFor={`edit-tpl-body-${tpl.id}`}>{t('softwareMeta.issueTemplateBodyLabel')}</Label>
                            <Textarea
                              id={`edit-tpl-body-${tpl.id}`}
                              rows={3}
                              maxLength={PROJECT_ISSUE_TEMPLATE_BODY_MAX}
                              placeholder={t('softwareMeta.issueTemplateBodyPlaceholder')}
                              value={editBody}
                              onChange={(e) => setEditBody(e.target.value)}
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
                              {t('softwareMeta.issueTemplateCancelBtn')}
                            </Button>
                            <Button
                              type="submit"
                              size="sm"
                              disabled={!editName.trim()}
                              loading={updateTemplate.isPending}
                              className="min-h-11 md:min-h-8"
                            >
                              {t('softwareMeta.issueTemplateSaveBtn')}
                            </Button>
                          </div>
                        </form>
                      ) : (
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-sm font-medium text-foreground">{tpl.name}</span>
                              {tpl.titlePrefix && (
                                <Badge variant="outline" className="h-5 font-mono text-[11px]">
                                  {tpl.titlePrefix}
                                </Badge>
                              )}
                              {tpl.issueType !== 'task' && (
                                <Badge variant={ISSUE_TYPE_BADGE_VARIANT[tpl.issueType]} className="h-5 gap-1 text-[11px]">
                                  <ProjectIcon name={ISSUE_TYPE_ICON_NAME[tpl.issueType]} className="size-3" />
                                  <span>{t(`softwareMeta.issueTypes.${tpl.issueType}`)}</span>
                                </Badge>
                              )}
                              {tpl.defaultPriority !== 'none' && (
                                <Badge variant={PRIORITY_BADGE_VARIANT[tpl.defaultPriority]} className="h-5 gap-1 text-[11px]">
                                  <ProjectIcon name={PRIORITY_ICON_NAME[tpl.defaultPriority]} className="size-3" />
                                  <span>{t(`softwareMeta.priorities.${tpl.defaultPriority}`)}</span>
                                </Badge>
                              )}
                            </div>
                            {tplLabels.length > 0 && (
                              <div className="flex flex-wrap gap-1">
                                {tplLabels.map((lbl) => (
                                  <span
                                    key={lbl.id}
                                    className={`inline-flex h-5 items-center gap-1 rounded-full border px-2 text-[11px] font-medium ${PROJECT_LABEL_TONE[lbl.colorToken]}`}
                                  >
                                    <span className={`size-1.5 rounded-full ${PROJECT_LABEL_SWATCH[lbl.colorToken]}`} aria-hidden="true" />
                                    <span>{lbl.name}</span>
                                  </span>
                                ))}
                              </div>
                            )}
                            {tpl.bodyTemplate && (
                              <p className="line-clamp-2 whitespace-pre-line text-xs text-muted-foreground">{tpl.bodyTemplate}</p>
                            )}
                          </div>
                          {canManage && (
                            <div className="flex items-center gap-1">
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                aria-label={`${t('softwareMeta.issueTemplateEditBtn')}: ${tpl.name}`}
                                onClick={() => startEdit(tpl)}
                                className="min-h-11 md:min-h-8"
                              >
                                <ProjectIcon name="edit" />
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                aria-label={`${t('softwareMeta.issueTemplateDeleteBtn')}: ${tpl.name}`}
                                onClick={() => setConfirmDelete(tpl)}
                                className="min-h-11 text-destructive hover:text-destructive md:min-h-8"
                              >
                                <ProjectIcon name="trash" />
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

            {canManage && (
              <form onSubmit={handleCreate} className="space-y-3 border-t border-border pt-4" data-testid="create-issue-template-form">
                <h3 className="text-xs font-semibold text-muted-foreground">
                  {t('softwareMeta.issueTemplateCreateHeading')}
                </h3>
                {atLimit ? (
                  <p className="text-xs text-muted-foreground">{t('softwareMeta.issueTemplateCapHint')}</p>
                ) : (
                  <>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor={createNameId}>{t('softwareMeta.issueTemplateNameLabel')}</Label>
                        <Input
                          id={createNameId}
                          required
                          maxLength={PROJECT_ISSUE_TEMPLATE_NAME_MAX}
                          placeholder={t('softwareMeta.issueTemplateNamePlaceholder')}
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          className="min-h-11 md:min-h-9"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={createPrefixId}>{t('softwareMeta.issueTemplatePrefixLabel')}</Label>
                        <Input
                          id={createPrefixId}
                          maxLength={PROJECT_ISSUE_TEMPLATE_TITLE_PREFIX_MAX}
                          placeholder={t('softwareMeta.issueTemplatePrefixPlaceholder')}
                          value={titlePrefix}
                          onChange={(e) => setTitlePrefix(e.target.value)}
                          className="min-h-11 md:min-h-9"
                        />
                      </div>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor={createTypeId}>{t('softwareMeta.issueTypeLabel')}</Label>
                        <NativeSelect
                          id={createTypeId}
                          value={issueType}
                          onChange={(e) => setIssueType(e.target.value as ProjectTaskIssueType)}
                          className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
                        >
                          {PROJECT_TASK_ISSUE_TYPES.map((kind) => (
                            <NativeSelectOption key={kind} value={kind}>
                              {t(`softwareMeta.issueTypes.${kind}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={createPriorityId}>{t('softwareMeta.priorityLabel')}</Label>
                        <NativeSelect
                          id={createPriorityId}
                          value={defaultPriority}
                          onChange={(e) => setDefaultPriority(e.target.value as ProjectTaskPriority)}
                          className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
                        >
                          {PROJECT_TASK_PRIORITIES.map((p) => (
                            <NativeSelectOption key={p} value={p}>
                              {t(`softwareMeta.priorities.${p}`)}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    </div>
                    {labels.length > 0 && (
                      <div className="space-y-1">
                        <span className="text-xs font-medium text-foreground">{t('softwareMeta.issueTemplateLabelsLabel')}</span>
                        <ProjectTaskLabelsSelector labels={labels} selectedIds={defaultLabelIds} onChange={setDefaultLabelIds} />
                      </div>
                    )}
                    <div className="space-y-1">
                      <Label htmlFor={createBodyId}>{t('softwareMeta.issueTemplateBodyLabel')}</Label>
                      <Textarea
                        id={createBodyId}
                        rows={3}
                        maxLength={PROJECT_ISSUE_TEMPLATE_BODY_MAX}
                        placeholder={t('softwareMeta.issueTemplateBodyPlaceholder')}
                        value={bodyTemplate}
                        onChange={(e) => setBodyTemplate(e.target.value)}
                      />
                    </div>
                    <div className="flex justify-end">
                      <Button
                        type="submit"
                        disabled={!name.trim()}
                        loading={createTemplate.isPending}
                        data-testid="create-issue-template-submit"
                        className="min-h-11 md:min-h-9"
                      >
                        {t('softwareMeta.issueTemplateCreateBtn')}
                      </Button>
                    </div>
                  </>
                )}
              </form>
            )}
          </div>

          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" className="min-h-11 md:min-h-9" />}>
              {tc('close')}
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {confirmDelete && (
        <ConfirmDialog
          open
          onOpenChange={(next) => {
            if (!next) setConfirmDelete(null);
          }}
          destructive
          title={t('softwareMeta.issueTemplateDeleteConfirmTitle', { name: confirmDelete.name })}
          description={t('softwareMeta.issueTemplateDeleteConfirmDesc')}
          confirm={t('softwareMeta.issueTemplateDeleteBtn')}
          onConfirm={() => {
            deleteTemplate.mutate({
              projectId,
              templateId: confirmDelete.id,
              idempotencyKey: crypto.randomUUID(),
            });
          }}
        />
      )}
    </>
  );
}

export function CreateProjectTaskWithTemplateDialog({
  slug,
  projectId,
  open,
  onOpenChange,
  templates,
  seats,
  labels,
  milestones,
  customFields = [],
  creating,
  error = null,
  onCreate,
}: {
  slug?: string | undefined;
  projectId?: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  templates: readonly ProjectIssueTemplate[];
  seats: readonly ProjectSeat[];
  labels: readonly ProjectLabel[];
  milestones: readonly ProjectMilestone[];
  customFields?: readonly ProjectCustomField[] | undefined;
  creating: boolean;
  error?: unknown;
  onCreate: (
    input: {
      title: string;
      description?: string;
      assigneePositionId: string | null;
      due?: string;
      priority?: ProjectTaskPriority;
      issueType?: ProjectTaskIssueType;
      milestoneId?: string | null;
      labelIds?: string[];
      templateId?: string;
      customFields?: ProjectBulkCustomFieldUpdateItem[];
    },
    done: () => void,
  ) => void;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');
  const rootAssignee = useRootAssigneeLabel();
  const templateSelectId = useId();
  const titleId = useId();
  const bodyId = useId();
  const seatId = useId();
  const dueId = useId();

  const [selectedTemplateId, setSelectedTemplateId] = useState('');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [assignee, setAssignee] = useState('');
  const [dueOn, setDueOn] = useState('');
  const [priority, setPriority] = useState<ProjectTaskPriority>('none');
  const [issueType, setIssueType] = useState<ProjectTaskIssueType>('task');
  const [milestoneId, setMilestoneId] = useState('');
  const [labelIds, setLabelIds] = useState<string[]>([]);
  const [customFieldDrafts, setCustomFieldDrafts] = useState<Record<string, CustomFieldInputDraft>>({});
  const [customFieldErrors, setCustomFieldErrors] = useState<Record<string, 'url' | 'money' | null>>({});

  const activeCustomFields = customFields.filter((f) => f.archivedAt === null);
  const selectedTemplate = templates.find((tpl) => tpl.id === selectedTemplateId) ?? null;

  const handleApplyAiTriage = (selection: ProjectIssueTriageApplySelection) => {
    if (selection.priority !== undefined) setPriority(selection.priority);
    if (selection.issueType !== undefined) setIssueType(selection.issueType);
    if (selection.labelIds.length > 0) {
      setLabelIds((prev) => Array.from(new Set([...prev, ...selection.labelIds])).slice(0, PROJECT_TASK_LABELS_MAX));
    }
  };

  const resetAll = () => {
    setSelectedTemplateId('');
    setTitle('');
    setDescription('');
    setAssignee('');
    setDueOn('');
    setPriority('none');
    setIssueType('task');
    setMilestoneId('');
    setLabelIds([]);
    setCustomFieldDrafts({});
    setCustomFieldErrors({});
  };

  const handleSelectTemplate = (nextId: string) => {
    const prevPrefix = selectedTemplate?.titlePrefix ?? null;
    const nextTpl = templates.find((tpl) => tpl.id === nextId) ?? null;
    setSelectedTemplateId(nextId);
    setTitle((cur) => applyIssueTemplateTitle(cur, nextTpl, prevPrefix));
    if (nextTpl) {
      setIssueType(nextTpl.issueType);
      setPriority(nextTpl.defaultPriority);
      setLabelIds([...nextTpl.defaultLabelIds]);
      if (nextTpl.bodyTemplate !== null) {
        setDescription((cur) => (cur.trim() === '' || cur === (selectedTemplate?.bodyTemplate ?? '') ? nextTpl.bodyTemplate ?? '' : cur));
      } else if (description === (selectedTemplate?.bodyTemplate ?? '')) {
        setDescription('');
      }
    } else {
      setIssueType('task');
      setPriority('none');
      setLabelIds([]);
      if (description === (selectedTemplate?.bodyTemplate ?? '')) {
        setDescription('');
      }
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || creating) return;
    const collected = collectCreateCustomFieldsPayload(activeCustomFields, customFieldDrafts);
    if (collected.hasError) {
      setCustomFieldErrors(collected.errors);
      return;
    }
    setCustomFieldErrors({});
    const due = taskDueFromDay(dueOn, browserTimeZone());
    const trimmedDesc = description.trim();
    onCreate(
      {
        title: trimmed,
        ...(trimmedDesc || selectedTemplate ? { description: trimmedDesc } : {}),
        assigneePositionId: assignee || null,
        ...(due ? { due } : {}),
        priority,
        issueType,
        ...(milestoneId ? { milestoneId } : {}),
        ...(labelIds.length > 0 || selectedTemplate ? { labelIds } : {}),
        ...(selectedTemplate ? { templateId: selectedTemplate.id } : {}),
        ...(collected.items.length > 0 ? { customFields: collected.items } : {}),
      },
      () => {
        resetAll();
        onOpenChange(false);
      },
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) resetAll();
        onOpenChange(next);
      }}
    >
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
        data-testid="create-task-from-template-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('softwareMeta.createFromTemplateTitle')}</DialogTitle>
          <DialogDescription>{t('softwareMeta.createFromTemplateDescription')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3 py-2">
          {error !== null && <ErrorText>{errorMessage(error)}</ErrorText>}

          <div className="space-y-1">
            <Label htmlFor={templateSelectId}>{t('softwareMeta.useTemplateLabel')}</Label>
            <NativeSelect
              id={templateSelectId}
              value={selectedTemplateId}
              onChange={(e) => handleSelectTemplate(e.target.value)}
              data-testid="task-template-picker"
              className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
            >
              <NativeSelectOption value="">{t('softwareMeta.useTemplateNone')}</NativeSelectOption>
              {templates.map((tpl) => (
                <NativeSelectOption key={tpl.id} value={tpl.id}>
                  {tpl.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          {selectedTemplate && (
            <Alert className="border-border bg-muted/40">
              <ProjectIcon name="template" className="text-primary" />
              <AlertDescription className="text-xs text-foreground">
                {t('softwareMeta.templateAppliedHint', { name: selectedTemplate.name })}
              </AlertDescription>
            </Alert>
          )}

          <div className="space-y-1">
            <Label htmlFor={titleId}>{t('modals.taskTitleLabel')}</Label>
            <Input
              id={titleId}
              required
              maxLength={PROJECT_TASK_TITLE_MAX}
              placeholder={t('board.quickAddPlaceholder')}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="min-h-11 md:min-h-9"
            />
          </div>

          <div className="space-y-1">
            <Label htmlFor={bodyId}>{t('modals.taskDescLabel')}</Label>
            <Textarea
              id={bodyId}
              rows={4}
              maxLength={10000}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={seatId}>{t('modals.taskSeatLabel')}</Label>
              <NativeSelect
                id={seatId}
                value={assignee}
                onChange={(e) => setAssignee(e.target.value)}
                className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
              >
                <NativeSelectOption value="">{rootAssignee}</NativeSelectOption>
                {seats.map((seat) => (
                  <NativeSelectOption key={seat.id} value={seat.id}>
                    {seatOptionLabel(seat, t('modals.aiSeatSuffix'), t('modals.openSeatSuffix'))}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={dueId}>{t('modals.taskDueLabel')}</Label>
              <DateInput id={dueId} value={dueOn} onChange={setDueOn} className="min-h-11 md:min-h-9" />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <span className="text-xs font-medium text-foreground">{t('softwareMeta.priorityLabel')}</span>
              <NativeSelect
                aria-label={t('softwareMeta.priorityLabel')}
                value={priority}
                onChange={(e) => setPriority(e.target.value as ProjectTaskPriority)}
                className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
              >
                {PROJECT_TASK_PRIORITIES.map((p) => (
                  <NativeSelectOption key={p} value={p}>
                    {t(`softwareMeta.priorities.${p}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <span className="text-xs font-medium text-foreground">{t('softwareMeta.issueTypeLabel')}</span>
              <NativeSelect
                aria-label={t('softwareMeta.issueTypeLabel')}
                value={issueType}
                onChange={(e) => setIssueType(e.target.value as ProjectTaskIssueType)}
                className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
              >
                {PROJECT_TASK_ISSUE_TYPES.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {t(`softwareMeta.issueTypes.${kind}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          {milestones.length > 0 && (
            <div className="space-y-1">
              <span className="text-xs font-medium text-foreground">{t('softwareMeta.milestonesLabel')}</span>
              <NativeSelect
                aria-label={t('softwareMeta.milestonesLabel')}
                value={milestoneId}
                onChange={(e) => setMilestoneId(e.target.value)}
                className="w-full [&>select]:min-h-11 md:[&>select]:min-h-9"
              >
                <NativeSelectOption value="">{t('softwareMeta.milestoneOptionNone')}</NativeSelectOption>
                {milestones.map((ms) => (
                  <NativeSelectOption key={ms.id} value={ms.id}>
                    {ms.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {labels.length > 0 && (
            <div className="space-y-1">
              <span className="text-xs font-medium text-foreground">{t('softwareMeta.taskMeta.labels')}</span>
              <ProjectTaskLabelsSelector labels={labels} selectedIds={labelIds} onChange={setLabelIds} />
            </div>
          )}

          {activeCustomFields.length > 0 && (
            <div className="space-y-2.5 rounded-lg border border-border bg-muted/15 p-3" data-testid="create-task-custom-fields">
              <p className="text-xs font-semibold text-foreground">{t('customFields.taskSectionHeading')}</p>
              <div className="grid gap-3 sm:grid-cols-2">
                {activeCustomFields.map((cf) => (
                  <ProjectCustomFieldTypedControl
                    key={cf.id}
                    idPrefix="create-template"
                    field={cf}
                    draft={customFieldDrafts[cf.id] ?? emptyCustomFieldInputDraft()}
                    disabled={creating}
                    errorKind={customFieldErrors[cf.id] ?? null}
                    onChange={(nextDraft) => {
                      setCustomFieldDrafts((prev) => ({ ...prev, [cf.id]: nextDraft }));
                      setCustomFieldErrors((prev) => ({ ...prev, [cf.id]: null }));
                    }}
                  />
                ))}
              </div>
            </div>
          )}

          {projectId && (
            <ProjectIssueTriageCard
              slug={slug}
              projectId={projectId}
              draftTitle={title}
              draftDescription={description}
              resetKey={open ? 'open' : 'closed'}
              onApply={handleApplyAiTriage}
              testIdPrefix="create-template-ai-triage"
            />
          )}

          <DialogFooter className="pt-2">
            <DialogClose render={<Button type="button" variant="outline" className="min-h-11 md:min-h-9" />}>
              {tc('cancel')}
            </DialogClose>
            <Button
              type="submit"
              disabled={!title.trim()}
              loading={creating}
              data-testid="create-from-template-submit"
              className="min-h-11 md:min-h-9"
            >
              {t('softwareMeta.createFromTemplateSubmit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
