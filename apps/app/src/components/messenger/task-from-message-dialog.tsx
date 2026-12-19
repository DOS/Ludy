// SPDX-License-Identifier: AGPL-3.0-only
// Create Project Task from a Ludy Messenger message (Wave 33C Slice 2, #10427).
// Lazy-loads non-archived writable projects only when open, pre-selects channel-linked project,
// fences writes against org/cache-epoch changes, and handles alreadyExisted: true calmly inline.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  PROJECT_TASK_ISSUE_TYPES,
  PROJECT_TASK_PRIORITIES,
  PROJECT_TASK_TITLE_MAX,
  PROJECTS_MESSENGER_TASK_DESCRIPTION_MAX,
  type MessengerChannelView,
  type MessengerMessageView,
  type ProjectTaskFromMessengerMessageResult,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, RowsSkeleton } from '../ui.tsx';
import { taskDueFromDay } from '../../lib/agents.ts';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';

export interface TaskFromMessengerMessageDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  channel: MessengerChannelView;
  message: MessengerMessageView | null;
}

function defaultTitleFromMessage(body: string): string {
  const firstLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return (firstLine ?? '').slice(0, PROJECT_TASK_TITLE_MAX);
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function TaskFromMessengerMessageDialog({
  open,
  onOpenChange,
  slug,
  channel,
  message,
}: TaskFromMessengerMessageDialogProps) {
  const t = useTranslations('messenger.taskDialog');
  const tCard = useTranslations('messenger.recordCard');
  const projectFieldId = useId();
  const titleFieldId = useId();
  const priorityFieldId = useId();
  const issueTypeFieldId = useId();
  const dueFieldId = useId();
  const descFieldId = useId();

  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [title, setTitle] = useState('');
  const [priority, setPriority] = useState<ProjectTaskPriority>('none');
  const [issueType, setIssueType] = useState<ProjectTaskIssueType>('task');
  const [dueDay, setDueDay] = useState('');
  const [description, setDescription] = useState('');
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => newIdempotencyKey());
  const [result, setResult] = useState<ProjectTaskFromMessengerMessageResult | null>(null);
  const [submitError, setSubmitError] = useState<unknown>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeMessageIdRef = useRef<string | null>(message?.id ?? null);
  activeMessageIdRef.current = message?.id ?? null;

  const projectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({
      input: { status: ['active', 'on_hold', 'done'], limit: 200 },
    }),
    enabled: open && Boolean(message),
    retry: false,
  });

  const writableProjects = useMemo(() => {
    const data = projectsQuery.data;
    if (!data || !data.canWrite) return [];
    return data.projects.filter((project) => project.status !== 'archived');
  }, [projectsQuery.data]);

  const canWriteProjects = projectsQuery.data?.canWrite ?? true;

  // Reset form fields whenever the dialog opens for a message or switches orgs.
  useEffect(() => {
    if (!open || !message) return;
    setTitle(defaultTitleFromMessage(message.body));
    setPriority('none');
    setIssueType('task');
    setDueDay('');
    setDescription(message.body.slice(0, PROJECTS_MESSENGER_TASK_DESCRIPTION_MAX));
    setResult(null);
    setSubmitError(null);
    setSelectedProjectId('');
    setIdempotencyKey(newIdempotencyKey());
  }, [open, message, slug]);

  // Pre-select the channel-linked project when available, else first writable project.
  useEffect(() => {
    if (!open || writableProjects.length === 0) return;
    if (selectedProjectId && writableProjects.some((p) => p.id === selectedProjectId)) return;
    const channelProjectId =
      channel.objectType === 'project' && channel.objectId ? channel.objectId.toLowerCase() : null;
    const matched = channelProjectId
      ? writableProjects.find((p) => p.id.toLowerCase() === channelProjectId)
      : undefined;
    setSelectedProjectId(matched?.id ?? writableProjects[0]?.id ?? '');
  }, [open, writableProjects, selectedProjectId, channel.objectType, channel.objectId]);

  const createTask = useMutation(orpc.projects.messenger.taskFromMessage.mutationOptions());

  const handleFieldEdit = <T,>(setter: (value: T) => void) => (value: T) => {
    setter(value);
    setSubmitError(null);
    setIdempotencyKey(newIdempotencyKey());
  };

  const handleProjectChange = (nextProjectId: string) => {
    setSelectedProjectId(nextProjectId);
    setResult(null);
    setSubmitError(null);
    setIdempotencyKey(newIdempotencyKey());
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!message || !selectedProjectId || !canWriteProjects || createTask.isPending) return;

    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);
    const submittedMessageId = message.id;
    const isStillCurrent = () =>
      mountedRef.current &&
      activeMessageIdRef.current === submittedMessageId &&
      isSameOrgContext(originOrg) &&
      getCacheEpoch(queryClient) === originEpoch;

    setSubmitError(null);
    const trimmedTitle = title.trim();
    const trimmedDesc = description.trim();
    const resolvedDue = dueDay ? taskDueFromDay(dueDay, browserTimeZone()) : null;

    try {
      const response = await createTask.mutateAsync({
        projectId: selectedProjectId,
        channelId: channel.id,
        messageId: message.id,
        ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
        ...(trimmedDesc.length > 0 ? { description: trimmedDesc } : {}),
        priority,
        issueType,
        ...(resolvedDue !== null ? { due: resolvedDue } : {}),
        idempotencyKey,
      });

      if (!isStillCurrent()) return;

      setResult(response);
      if (!response.alreadyExisted) {
        toast(t('createdToast'), 'success');
        void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      }
    } catch (error) {
      if (!isStillCurrent()) return;
      setSubmitError(error);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={t('close')}>
        <div data-testid="messenger-task-from-message-dialog">
          <DialogHeader>
            <DialogTitle>{t('title')}</DialogTitle>
            <DialogDescription>{t('description')}</DialogDescription>
          </DialogHeader>

          {result ? (
            <div className="mt-4 space-y-4">
              <Alert
                data-testid={
                  result.alreadyExisted
                    ? 'messenger-task-already-existed-notice'
                    : 'messenger-task-created-notice'
                }
              >
                <AlertDescription className="space-y-2">
                  <p>
                    {result.alreadyExisted ? t('alreadyExistedNotice') : t('createdNotice')}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    {result.taskKey ? (
                      <span className="rounded border border-border bg-muted/50 px-1.5 py-0.5 font-mono text-xs tabular-nums text-foreground">
                        {result.taskKey}
                      </span>
                    ) : null}
                    <Link
                      to="/$slug/tasks/$id"
                      params={{ slug, id: result.taskId }}
                      onClick={() => onOpenChange(false)}
                      className="inline-flex min-h-11 items-center text-sm font-medium text-link underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8"
                      data-testid="messenger-task-created-link"
                    >
                      {t('openTask')}
                    </Link>
                  </div>
                </AlertDescription>
              </Alert>

              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => onOpenChange(false)}
                  className="min-h-11 md:min-h-9"
                >
                  {t('close')}
                </Button>
              </DialogFooter>
            </div>
          ) : (
            <form
              onSubmit={(e) => void handleSubmit(e)}
              className="mt-4 space-y-4"
              data-testid="messenger-task-from-message-form"
            >
              {projectsQuery.isPending ? (
                <RowsSkeleton />
              ) : projectsQuery.error ? (
                <ErrorText>{errorMessage(projectsQuery.error)}</ErrorText>
              ) : !canWriteProjects ? (
                <p className="text-sm text-muted-foreground" data-testid="messenger-task-readonly-hint">
                  {t('readOnlyHint')}
                </p>
              ) : writableProjects.length === 0 ? (
                <p className="text-sm text-muted-foreground" data-testid="messenger-task-no-projects">
                  {t('noProjects')}
                </p>
              ) : (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor={projectFieldId}>{t('projectLabel')}</Label>
                    <NativeSelect
                      id={projectFieldId}
                      value={selectedProjectId}
                      onChange={(e) => handleProjectChange(e.target.value)}
                      required
                      className="w-full"
                      data-testid="messenger-task-project-select"
                    >
                      {!selectedProjectId ? (
                        <NativeSelectOption value="" disabled>
                          {t('projectPlaceholder')}
                        </NativeSelectOption>
                      ) : null}
                      {writableProjects.map((project) => (
                        <NativeSelectOption key={project.id} value={project.id}>
                          {project.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor={titleFieldId}>{t('titleLabel')}</Label>
                    <Input
                      id={titleFieldId}
                      value={title}
                      onChange={(e) => handleFieldEdit(setTitle)(e.target.value)}
                      placeholder={t('titlePlaceholder')}
                      maxLength={PROJECT_TASK_TITLE_MAX}
                      required
                      className="min-h-11 md:min-h-9"
                      data-testid="messenger-task-title-input"
                    />
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <div className="space-y-1.5">
                      <Label htmlFor={priorityFieldId}>{t('priorityLabel')}</Label>
                      <NativeSelect
                        id={priorityFieldId}
                        value={priority}
                        onChange={(e) => handleFieldEdit(setPriority)(e.target.value as ProjectTaskPriority)}
                        className="w-full"
                        data-testid="messenger-task-priority-select"
                      >
                        {PROJECT_TASK_PRIORITIES.map((value) => (
                          <NativeSelectOption key={value} value={value}>
                            {tCard(`priority.${value}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor={issueTypeFieldId}>{t('issueTypeLabel')}</Label>
                      <NativeSelect
                        id={issueTypeFieldId}
                        value={issueType}
                        onChange={(e) => handleFieldEdit(setIssueType)(e.target.value as ProjectTaskIssueType)}
                        className="w-full"
                        data-testid="messenger-task-type-select"
                      >
                        {PROJECT_TASK_ISSUE_TYPES.map((value) => (
                          <NativeSelectOption key={value} value={value}>
                            {t(`issueTypes.${value}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>

                    <div className="space-y-1.5">
                      <Label htmlFor={dueFieldId}>{t('dueLabel')}</Label>
                      <Input
                        id={dueFieldId}
                        type="date"
                        value={dueDay}
                        onChange={(e) => handleFieldEdit(setDueDay)(e.target.value)}
                        className="min-h-11 tabular-nums md:min-h-8"
                        data-testid="messenger-task-due-input"
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor={descFieldId}>{t('descriptionLabel')}</Label>
                    <Textarea
                      id={descFieldId}
                      value={description}
                      onChange={(e) => handleFieldEdit(setDescription)(e.target.value)}
                      placeholder={t('descriptionPlaceholder')}
                      maxLength={PROJECTS_MESSENGER_TASK_DESCRIPTION_MAX}
                      rows={3}
                      data-testid="messenger-task-description-input"
                    />
                  </div>
                </>
              )}

              {submitError ? <ErrorText>{errorMessage(submitError)}</ErrorText> : null}

              <DialogFooter>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => onOpenChange(false)}
                  disabled={createTask.isPending}
                  className="min-h-11 md:min-h-9"
                >
                  {t('cancel')}
                </Button>
                <Button
                  type="submit"
                  loading={createTask.isPending}
                  disabled={
                    createTask.isPending ||
                    !canWriteProjects ||
                    writableProjects.length === 0 ||
                    !selectedProjectId ||
                    !title.trim()
                  }
                  className="min-h-11 md:min-h-9"
                  data-testid="messenger-task-submit"
                >
                  {createTask.isPending ? t('submitting') : t('submit')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
