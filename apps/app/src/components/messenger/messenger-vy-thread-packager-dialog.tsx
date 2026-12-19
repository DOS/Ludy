// SPDX-License-Identifier: AGPL-3.0-only
// Wave 33C Slice 3 (#10474): Metered @Vy Thread-to-Action & Decision Packager dialog for Ludy Messenger.
// Strictly Vy (gm) only, zero queries on mount, calls orpc.projects.messenger.threadActions only on click
// with org/cache-epoch/request-seq fencing, renders ProposalSurface + CoworkerAttribution(coworker="gm"),
// enforces ADR-0037 fail-closed private visibility, and requires explicit human approval before invoking
// Wave 33C Slice 1 commands (projects.messenger.taskFromMessage, notes.fromMessengerThread).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  NOTE_TITLE_MAX,
  PROJECT_TASK_TITLE_MAX,
  PROJECTS_MESSENGER_THREAD_ACTIONS_DEFAULT_MESSAGES,
  PROJECTS_MESSENGER_THREAD_ACTIONS_MAX_MESSAGES,
  PROJECTS_MESSENGER_THREAD_ACTIONS_TASK_DESC_MAX,
  type MessengerChannelView,
  type NoteFromMessengerThreadResult,
  type ProjectMessengerThreadActionsAiState,
  type ProjectMessengerThreadActionsResult,
  type ProjectTaskFromMessengerMessageResult,
  type ProjectTaskIssueType,
  type ProjectTaskPriority,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';

export interface MessengerVyThreadPackagerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  channel: MessengerChannelView;
  rootMessageId?: string | undefined;
  projectsEnabled: boolean;
  notesEnabled: boolean;
}

interface EditableProposedTask {
  key: string;
  checked: boolean;
  title: string;
  description: string;
  priority: ProjectTaskPriority;
  issueType: ProjectTaskIssueType;
  sourceMessageId: string;
  sourceAuthorName: string;
  rationale: string;
  createdResult: ProjectTaskFromMessengerMessageResult | null;
  errorText: string | null;
}

const MESSAGE_LIMIT_OPTIONS = [
  10,
  20,
  PROJECTS_MESSENGER_THREAD_ACTIONS_DEFAULT_MESSAGES,
  PROJECTS_MESSENGER_THREAD_ACTIONS_MAX_MESSAGES,
] as const;

const PRIORITY_OPTIONS: readonly ProjectTaskPriority[] = ['urgent', 'high', 'medium', 'low', 'none'];
const ISSUE_TYPE_OPTIONS: readonly ProjectTaskIssueType[] = ['task', 'bug', 'feature', 'improvement'];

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

type AiNoticeKey =
  | 'stateUsed'
  | 'stateOff'
  | 'statePaused'
  | 'stateBudget'
  | 'stateBusy'
  | 'stateRefused'
  | 'stateEmpty'
  | 'stateForbidden'
  | 'stateFailed';

function aiStateNoticeKey(aiState: ProjectMessengerThreadActionsAiState): AiNoticeKey {
  switch (aiState) {
    case 'used':
      return 'stateUsed';
    case 'off':
      return 'stateOff';
    case 'paused':
      return 'statePaused';
    case 'budget':
      return 'stateBudget';
    case 'busy':
      return 'stateBusy';
    case 'refused':
      return 'stateRefused';
    case 'empty':
      return 'stateEmpty';
    case 'forbidden':
      return 'stateForbidden';
    case 'failed':
      return 'stateFailed';
  }
}

export function MessengerVyThreadPackagerDialog({
  open,
  onOpenChange,
  slug,
  channel,
  rootMessageId,
  projectsEnabled,
  notesEnabled,
}: MessengerVyThreadPackagerDialogProps) {
  const t = useTranslations('messenger.vyPackager');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const limitFieldId = useId();
  const projectFieldId = useId();
  const noteTitleFieldId = useId();

  const [maxMessages, setMaxMessages] = useState<number>(
    PROJECTS_MESSENGER_THREAD_ACTIONS_DEFAULT_MESSAGES,
  );
  const [packagedMaxMessages, setPackagedMaxMessages] = useState<number>(
    PROJECTS_MESSENGER_THREAD_ACTIONS_DEFAULT_MESSAGES,
  );
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [result, setResult] = useState<ProjectMessengerThreadActionsResult | null>(null);
  const [runError, setRunError] = useState<unknown>(null);

  const [tasks, setTasks] = useState<EditableProposedTask[]>([]);
  const [approvingTasks, setApprovingTasks] = useState(false);
  const [tasksActionError, setTasksActionError] = useState<string | null>(null);

  const [noteTitle, setNoteTitle] = useState('');
  const [noteVisibility, setNoteVisibility] = useState<'private' | 'org'>('private');
  const [noteIdempotencyKey, setNoteIdempotencyKey] = useState<string>(() => newIdempotencyKey());
  const [savedNote, setSavedNote] = useState<NoteFromMessengerThreadResult | null>(null);
  const [noteError, setNoteError] = useState<unknown>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeContextRef = useRef({ channelId: channel.id, rootMessageId, slug });
  activeContextRef.current = { channelId: channel.id, rootMessageId, slug };
  const requestSeqRef = useRef(0);
  const didAutoSelectProjectRef = useRef(false);

  // Lazy projects list only when the dialog is explicitly opened and Projects is enabled.
  const projectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({
      input: { status: ['active', 'on_hold', 'done'], limit: 200 },
    }),
    enabled: open && projectsEnabled,
    retry: false,
  });

  const projects = useMemo(
    () => (projectsQuery.data?.projects ?? []).filter((project) => project.status !== 'archived'),
    [projectsQuery.data?.projects],
  );

  // Reset state cleanly when opened or when switching channel/thread/org.
  useEffect(() => {
    if (!open) return;
    requestSeqRef.current += 1;
    didAutoSelectProjectRef.current = false;
    setMaxMessages(PROJECTS_MESSENGER_THREAD_ACTIONS_DEFAULT_MESSAGES);
    setPackagedMaxMessages(PROJECTS_MESSENGER_THREAD_ACTIONS_DEFAULT_MESSAGES);
    setSelectedProjectId('');
    setResult(null);
    setRunError(null);
    setTasks([]);
    setApprovingTasks(false);
    setTasksActionError(null);
    setNoteTitle('');
    setNoteVisibility('private');
    setNoteIdempotencyKey(newIdempotencyKey());
    setSavedNote(null);
    setNoteError(null);
  }, [open, channel.id, rootMessageId, slug]);

  // Auto-select linked project once when projects finish loading.
  useEffect(() => {
    if (!open || !projectsEnabled || didAutoSelectProjectRef.current || projects.length === 0) return;
    didAutoSelectProjectRef.current = true;
    const preferredId =
      result?.projectId ??
      (channel.objectType === 'project' && channel.objectId ? channel.objectId : null);
    if (preferredId) {
      const target = preferredId.toLowerCase();
      const matched = projects.find((project) => project.id.toLowerCase() === target);
      if (matched) {
        setSelectedProjectId(matched.id);
      }
    }
  }, [open, projectsEnabled, projects, channel.objectType, channel.objectId, result?.projectId]);

  const selectedProject = useMemo(
    () => (selectedProjectId ? projects.find((p) => p.id === selectedProjectId) ?? null : null),
    [projects, selectedProjectId],
  );

  // ADR-0037 fail-closed visibility lock across channel, server draft, and selected/linked project.
  const isPrivateChannel = channel.kind !== 'public';
  const serverLockedPrivate =
    result !== null && !result.decisionNoteDraft.allowedVisibilities.includes('org');
  const pendingOrFailedChannelProjectCheck =
    projectsEnabled &&
    channel.objectType === 'project' &&
    Boolean(channel.objectId) &&
    (projectsQuery.isPending || projectsQuery.isError);
  const isPrivateProject =
    selectedProject?.visibility === 'private' ||
    (selectedProjectId !== '' && (selectedProject === null || projectsQuery.isError)) ||
    pendingOrFailedChannelProjectCheck;
  const visibilityLockedPrivate = isPrivateChannel || serverLockedPrivate || isPrivateProject;
  const effectiveNoteVisibility: 'private' | 'org' = visibilityLockedPrivate
    ? 'private'
    : noteVisibility;

  useEffect(() => {
    if (visibilityLockedPrivate) {
      setNoteVisibility('private');
    }
  }, [visibilityLockedPrivate]);

  const packageMutation = useMutation(orpc.projects.messenger.threadActions.mutationOptions());
  const createTaskMutation = useMutation(orpc.projects.messenger.taskFromMessage.mutationOptions());
  const saveNoteMutation = useMutation(orpc.notes.fromMessengerThread.mutationOptions());

  const handleRunPackager = async () => {
    if (packageMutation.isPending) return;
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);
    const submitChannelId = channel.id;
    const submitRootId = rootMessageId;
    const submitSlug = slug;

    const isStillCurrent = () =>
      mountedRef.current &&
      requestSeqRef.current === seq &&
      activeContextRef.current.channelId === submitChannelId &&
      activeContextRef.current.rootMessageId === submitRootId &&
      activeContextRef.current.slug === submitSlug &&
      isSameOrgContext(originOrg) &&
      getCacheEpoch(queryClient) === originEpoch;

    setRunError(null);
    setTasksActionError(null);
    setNoteError(null);
    setSavedNote(null);

    try {
      const response = await packageMutation.mutateAsync({
        channelId: submitChannelId,
        ...(submitRootId ? { rootMessageId: submitRootId } : {}),
        ...(projectsEnabled && selectedProjectId ? { projectId: selectedProjectId } : {}),
        maxMessages,
        language: locale,
      });

      if (!isStillCurrent()) return;

      setPackagedMaxMessages(maxMessages);
      setResult(response);
      if (response.projectId && !selectedProjectId && projects.some((p) => p.id === response.projectId)) {
        setSelectedProjectId(response.projectId);
      }
      setTasks(
        response.proposedTasks.map((task, idx) => ({
          key: `${task.sourceMessageId}-${idx}`,
          checked: true,
          title: task.title,
          description: task.description,
          priority: task.priority,
          issueType: task.issueType,
          sourceMessageId: task.sourceMessageId,
          sourceAuthorName: task.sourceAuthorName,
          rationale: task.rationale,
          createdResult: null,
          errorText: null,
        })),
      );
      setNoteTitle(response.decisionNoteDraft.title);
      setNoteVisibility(response.decisionNoteDraft.defaultVisibility);
      setNoteIdempotencyKey(newIdempotencyKey());
    } catch (error) {
      if (!isStillCurrent()) return;
      setRunError(error);
    }
  };

  const pendingCheckedTasks = useMemo(
    () => tasks.filter((item) => item.checked && item.createdResult === null),
    [tasks],
  );

  const handleApproveTasks = async () => {
    if (!result || !projectsEnabled || approvingTasks) return;
    if (!selectedProjectId) {
      setTasksActionError(t('selectProjectRequired'));
      return;
    }
    if (pendingCheckedTasks.length === 0) return;

    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);
    const submitChannelId = result.channelId;
    const submitRootId = rootMessageId;
    const submitSlug = slug;
    const isStillCurrent = () =>
      mountedRef.current &&
      activeContextRef.current.channelId === submitChannelId &&
      activeContextRef.current.rootMessageId === submitRootId &&
      activeContextRef.current.slug === submitSlug &&
      isSameOrgContext(originOrg) &&
      getCacheEpoch(queryClient) === originEpoch;

    setApprovingTasks(true);
    setTasksActionError(null);

    let createdCount = 0;
    let existingCount = 0;
    let staleAbort = false;

    try {
      for (const item of pendingCheckedTasks) {
        const trimmedTitle = item.title.trim();
        const trimmedDesc = item.description.trim();
        try {
          const created = await createTaskMutation.mutateAsync({
            projectId: selectedProjectId,
            channelId: submitChannelId,
            messageId: item.sourceMessageId,
            ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
            ...(trimmedDesc.length > 0 ? { description: trimmedDesc } : {}),
            priority: item.priority,
            issueType: item.issueType,
            idempotencyKey: newIdempotencyKey(),
          });
          if (!isStillCurrent()) {
            staleAbort = true;
            break;
          }
          if (created.alreadyExisted) {
            existingCount += 1;
          } else {
            createdCount += 1;
          }
          setTasks((prev) =>
            prev.map((row) =>
              row.key === item.key ? { ...row, createdResult: created, errorText: null } : row,
            ),
          );
        } catch (error) {
          if (!isStillCurrent()) {
            staleAbort = true;
            break;
          }
          const msg = errorMessage(error);
          setTasks((prev) =>
            prev.map((row) => (row.key === item.key ? { ...row, errorText: msg } : row)),
          );
        }
      }
    } finally {
      if (mountedRef.current) {
        setApprovingTasks(false);
      }
    }

    if (staleAbort || !isStillCurrent()) return;

    if (createdCount > 0 || existingCount > 0) {
      toast(
        t('tasksCreatedToast', {
          created: String(createdCount),
          existing: String(existingCount),
        }),
        'success',
      );
      void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
    }
  };

  const handleSaveNote = async () => {
    if (!result || !notesEnabled || saveNoteMutation.isPending) return;

    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);
    const submitChannelId = result.channelId;
    const submitRootId = result.rootMessageId ?? undefined;
    const submitSlug = slug;
    const isStillCurrent = () =>
      mountedRef.current &&
      activeContextRef.current.channelId === submitChannelId &&
      activeContextRef.current.rootMessageId === rootMessageId &&
      activeContextRef.current.slug === submitSlug &&
      isSameOrgContext(originOrg) &&
      getCacheEpoch(queryClient) === originEpoch;

    setNoteError(null);
    const trimmedTitle = noteTitle.trim();

    try {
      const response = await saveNoteMutation.mutateAsync({
        channelId: submitChannelId,
        ...(submitRootId ? { rootMessageId: submitRootId } : {}),
        maxMessages: packagedMaxMessages,
        ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
        visibility: effectiveNoteVisibility,
        ...(projectsEnabled && selectedProjectId ? { projectId: selectedProjectId } : {}),
        ...(channel.objectType === 'task' && channel.objectId ? { taskId: channel.objectId } : {}),
        idempotencyKey: noteIdempotencyKey,
      });

      if (!isStillCurrent()) return;

      setSavedNote(response);
      toast(t('noteSavedToast', { count: String(response.capturedCount) }), 'success');
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
    } catch (error) {
      if (!isStillCurrent()) return;
      setNoteError(error);
    }
  };

  const updateTaskField = <K extends keyof EditableProposedTask>(
    key: string,
    field: K,
    value: EditableProposedTask[K],
  ) => {
    setTasks((prev) =>
      prev.map((row) => (row.key === key ? { ...row, [field]: value, errorText: null } : row)),
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={t('close')}
        className="max-h-[90vh] max-w-2xl overflow-y-auto"
      >
        <div className="space-y-4" data-testid="messenger-vy-packager-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ProjectIcon name="sparkles" className="size-4 shrink-0 text-proposal" />
              <span>{rootMessageId ? t('titleThread') : t('titleChannel')}</span>
            </DialogTitle>
            <DialogDescription>{t('description')}</DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={limitFieldId}>{t('maxMessagesLabel')}</Label>
              <NativeSelect
                id={limitFieldId}
                value={String(maxMessages)}
                onChange={(e) => setMaxMessages(Number(e.target.value))}
                disabled={packageMutation.isPending}
                className="w-full"
                data-testid="vy-packager-limit-select"
              >
                {MESSAGE_LIMIT_OPTIONS.map((count) => (
                  <NativeSelectOption key={count} value={String(count)}>
                    {t('maxMessagesOption', { count: String(count) })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            {projectsEnabled ? (
              <div className="space-y-1.5">
                <Label htmlFor={projectFieldId}>{t('projectLabel')}</Label>
                <NativeSelect
                  id={projectFieldId}
                  value={selectedProjectId}
                  onChange={(e) => {
                    didAutoSelectProjectRef.current = true;
                    setSelectedProjectId(e.target.value);
                    setTasksActionError(null);
                    setNoteIdempotencyKey(newIdempotencyKey());
                  }}
                  disabled={packageMutation.isPending || approvingTasks}
                  className="w-full"
                  data-testid="vy-packager-project-select"
                >
                  <NativeSelectOption value="">{t('projectSelectPlaceholder')}</NativeSelectOption>
                  {projects.map((project) => (
                    <NativeSelectOption key={project.id} value={project.id}>
                      {project.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                {projectsQuery.error ? (
                  <ErrorText>{errorMessage(projectsQuery.error)}</ErrorText>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              onClick={() => void handleRunPackager()}
              loading={packageMutation.isPending}
              disabled={packageMutation.isPending}
              className="min-h-11 gap-1.5 md:min-h-9"
              data-testid="vy-packager-run-button"
            >
              <ProjectIcon name="sparkles" className="size-3.5 shrink-0" />
              <span>
                {packageMutation.isPending
                  ? t('running')
                  : result
                    ? t('rerunButton')
                    : t('runButton')}
              </span>
            </Button>
            <p className="text-xs text-muted-foreground">{t('manualApprovalHint')}</p>
          </div>

          {runError ? <ErrorText>{errorMessage(runError)}</ErrorText> : null}

          {packageMutation.isPending && !result ? <RowsSkeleton /> : null}

          {result ? (
            <ProposalSurface
              proposed={result.source === 'ai'}
              className="space-y-4"
              data-testid="vy-packager-proposal-surface"
            >
              <CoworkerAttribution
                coworker="gm"
                badgeLabel={result.source === 'ai' ? t('badgeAi') : t('badgeDeterministic')}
                badgeVariant={result.source === 'ai' ? 'proposal' : 'secondary'}
                source={t(aiStateNoticeKey(result.aiState))}
                sourceTestId="vy-packager-provenance-notice"
              />

              <div className="space-y-1.5">
                <p className="text-sm text-foreground" data-testid="vy-packager-summary">
                  {result.summary}
                </p>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="outline">
                    {t('scannedMessages', { count: String(result.messageCount) })}
                  </Badge>
                  {result.truncatedMessagesCount > 0 ? (
                    <Badge variant="outline">
                      {t('truncatedMessages', { count: String(result.truncatedMessagesCount) })}
                    </Badge>
                  ) : null}
                </div>
              </div>

              {projectsEnabled ? (
                <section className="space-y-3 border-t border-border/60 pt-3" data-testid="vy-packager-tasks-section">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold text-foreground">
                      {t('tasksSectionTitle', { count: String(tasks.length) })}
                    </h3>
                  </div>

                  {tasks.length === 0 ? (
                    <p className="text-xs text-muted-foreground" data-testid="vy-packager-no-tasks">
                      {t('noProposedTasks')}
                    </p>
                  ) : (
                    <ul className="space-y-3">
                      {tasks.map((task, idx) => (
                        <li
                          key={task.key}
                          className="space-y-2 rounded-lg border border-border/70 bg-background/70 p-3"
                          data-testid={`vy-packager-task-item-${idx}`}
                        >
                          <div className="flex items-start gap-2.5">
                            <Checkbox
                              checked={task.checked}
                              disabled={approvingTasks || task.createdResult !== null}
                              onCheckedChange={(checked) =>
                                updateTaskField(task.key, 'checked', Boolean(checked))
                              }
                              aria-label={t('taskSelectAria', { title: task.title })}
                              className="mt-1"
                              data-testid={`vy-packager-task-check-${idx}`}
                            />
                            <div className="min-w-0 flex-1 space-y-2">
                              <Input
                                value={task.title}
                                onChange={(e) => updateTaskField(task.key, 'title', e.target.value)}
                                disabled={approvingTasks || task.createdResult !== null}
                                maxLength={PROJECT_TASK_TITLE_MAX}
                                aria-label={t('taskTitleLabel')}
                                className="min-h-11 md:min-h-9"
                                data-testid={`vy-packager-task-title-${idx}`}
                              />
                              <Textarea
                                value={task.description}
                                onChange={(e) =>
                                  updateTaskField(task.key, 'description', e.target.value)
                                }
                                disabled={approvingTasks || task.createdResult !== null}
                                maxLength={PROJECTS_MESSENGER_THREAD_ACTIONS_TASK_DESC_MAX}
                                rows={2}
                                aria-label={t('taskDescriptionLabel')}
                                data-testid={`vy-packager-task-desc-${idx}`}
                              />
                              <div className="grid gap-2 sm:grid-cols-2">
                                <NativeSelect
                                  value={task.priority}
                                  onChange={(e) =>
                                    updateTaskField(
                                      task.key,
                                      'priority',
                                      e.target.value as ProjectTaskPriority,
                                    )
                                  }
                                  disabled={approvingTasks || task.createdResult !== null}
                                  aria-label={t('taskPriorityLabel')}
                                  className="w-full"
                                  data-testid={`vy-packager-task-priority-${idx}`}
                                >
                                  {PRIORITY_OPTIONS.map((p) => (
                                    <NativeSelectOption key={p} value={p}>
                                      {t(`priorities.${p}`)}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                                <NativeSelect
                                  value={task.issueType}
                                  onChange={(e) =>
                                    updateTaskField(
                                      task.key,
                                      'issueType',
                                      e.target.value as ProjectTaskIssueType,
                                    )
                                  }
                                  disabled={approvingTasks || task.createdResult !== null}
                                  aria-label={t('taskIssueTypeLabel')}
                                  className="w-full"
                                  data-testid={`vy-packager-task-type-${idx}`}
                                >
                                  {ISSUE_TYPE_OPTIONS.map((kind) => (
                                    <NativeSelectOption key={kind} value={kind}>
                                      {t(`issueTypes.${kind}`)}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                              </div>
                              <p className="text-xs text-muted-foreground">
                                {t('taskSourceHint', {
                                  author: task.sourceAuthorName,
                                  rationale: task.rationale,
                                })}
                              </p>
                              {task.errorText ? <ErrorText>{task.errorText}</ErrorText> : null}
                              {task.createdResult ? (
                                <div
                                  className="flex flex-wrap items-center gap-2 text-xs text-foreground"
                                  data-testid={`vy-packager-task-created-${idx}`}
                                >
                                  <Badge variant="secondary">
                                    {task.createdResult.alreadyExisted
                                      ? t('taskAlreadyExistedBadge')
                                      : t('taskCreatedBadge')}
                                  </Badge>
                                  <Link
                                    to="/$slug/tasks/$id"
                                    params={{ slug, id: task.createdResult.taskId }}
                                    onClick={() => onOpenChange(false)}
                                    className="inline-flex min-h-11 items-center font-medium text-link underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-7"
                                  >
                                    {task.createdResult.taskKey
                                      ? `${task.createdResult.taskKey} ${t('openTask')}`
                                      : t('openTask')}
                                  </Link>
                                </div>
                              ) : null}
                            </div>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}

                  {tasksActionError ? <ErrorText>{tasksActionError}</ErrorText> : null}

                  {tasks.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        onClick={() => void handleApproveTasks()}
                        loading={approvingTasks}
                        disabled={
                          approvingTasks || pendingCheckedTasks.length === 0 || !selectedProjectId
                        }
                        className="min-h-11 md:min-h-9"
                        data-testid="vy-packager-approve-tasks-button"
                      >
                        {approvingTasks
                          ? t('approvingTasks')
                          : t('approveTasksButton', {
                              count: String(pendingCheckedTasks.length),
                            })}
                      </Button>
                    </div>
                  ) : null}
                </section>
              ) : null}

              {notesEnabled ? (
                <section className="space-y-3 border-t border-border/60 pt-3" data-testid="vy-packager-note-section">
                  <h3 className="text-sm font-semibold text-foreground">{t('noteSectionTitle')}</h3>

                  <div className="space-y-1.5">
                    <Label htmlFor={noteTitleFieldId}>{t('noteTitleLabel')}</Label>
                    <Input
                      id={noteTitleFieldId}
                      value={noteTitle}
                      onChange={(e) => {
                        setNoteTitle(e.target.value);
                        setNoteError(null);
                        setNoteIdempotencyKey(newIdempotencyKey());
                      }}
                      disabled={saveNoteMutation.isPending || savedNote !== null}
                      maxLength={NOTE_TITLE_MAX}
                      className="min-h-11 md:min-h-9"
                      data-testid="vy-packager-note-title-input"
                    />
                  </div>

                  <div className="space-y-1.5 rounded-lg border border-border/70 bg-background/70 p-3 text-xs text-foreground">
                    <p>
                      <strong className="font-semibold">{t('noteContextLabel')}: </strong>
                      {result.decisionNoteDraft.context}
                    </p>
                    <p>
                      <strong className="font-semibold">{t('noteDecisionLabel')}: </strong>
                      {result.decisionNoteDraft.decision}
                    </p>
                    {result.decisionNoteDraft.actionItems.length > 0 ? (
                      <div>
                        <p className="font-semibold">{t('noteActionItemsLabel')}:</p>
                        <ul className="mt-1 list-disc space-y-0.5 pl-4">
                          {result.decisionNoteDraft.actionItems.map((item, idx) => (
                            <li key={`${idx}-${item}`}>{item}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                  </div>

                  <fieldset className="space-y-2">
                    <legend className="text-sm font-medium text-foreground">
                      {t('visibilityLabel')}
                    </legend>
                    <label className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md border border-border/70 px-3 py-2 text-sm hover:bg-muted/40 motion-reduce:transition-none md:min-h-9">
                      <input
                        type="radio"
                        name="vy-packager-note-visibility"
                        value="private"
                        checked={effectiveNoteVisibility === 'private'}
                        disabled={saveNoteMutation.isPending || savedNote !== null}
                        onChange={() => {
                          setNoteVisibility('private');
                          setNoteError(null);
                          setNoteIdempotencyKey(newIdempotencyKey());
                        }}
                        className="size-4 accent-primary"
                        data-testid="vy-packager-note-visibility-private"
                      />
                      <span>{t('visibilityPrivate')}</span>
                    </label>
                    <label
                      className={cn(
                        'flex min-h-11 items-center gap-2.5 rounded-md border border-border/70 px-3 py-2 text-sm motion-reduce:transition-none md:min-h-9',
                        visibilityLockedPrivate || savedNote !== null
                          ? 'cursor-not-allowed opacity-60'
                          : 'cursor-pointer hover:bg-muted/40',
                      )}
                    >
                      <input
                        type="radio"
                        name="vy-packager-note-visibility"
                        value="org"
                        checked={effectiveNoteVisibility === 'org'}
                        disabled={
                          visibilityLockedPrivate ||
                          saveNoteMutation.isPending ||
                          savedNote !== null
                        }
                        onChange={() => {
                          if (!visibilityLockedPrivate) {
                            setNoteVisibility('org');
                            setNoteError(null);
                            setNoteIdempotencyKey(newIdempotencyKey());
                          }
                        }}
                        className="size-4 accent-primary"
                        data-testid="vy-packager-note-visibility-org"
                      />
                      <span>{t('visibilityOrg')}</span>
                    </label>
                    {visibilityLockedPrivate ? (
                      <Alert data-testid="vy-packager-note-privacy-lock-reason">
                        <AlertDescription>
                          {isPrivateChannel
                            ? t('lockPrivateChannelInfo')
                            : t('lockPrivateProjectInfo')}
                        </AlertDescription>
                      </Alert>
                    ) : null}
                  </fieldset>

                  {noteError ? <ErrorText>{errorMessage(noteError)}</ErrorText> : null}

                  {savedNote ? (
                    <Alert data-testid="vy-packager-note-saved-notice">
                      <AlertDescription className="space-y-2">
                        <p>{t('noteSavedNotice', { count: String(savedNote.capturedCount) })}</p>
                        <Link
                          to="/$slug/notes"
                          params={{ slug }}
                          search={{ note: savedNote.noteId }}
                          onClick={() => onOpenChange(false)}
                          className="inline-flex min-h-11 items-center text-sm font-medium text-link underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8"
                          data-testid="vy-packager-note-open-link"
                        >
                          {t('openNote')}
                        </Link>
                      </AlertDescription>
                    </Alert>
                  ) : (
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void handleSaveNote()}
                      loading={saveNoteMutation.isPending}
                      disabled={saveNoteMutation.isPending || result.messageCount === 0}
                      className="min-h-11 md:min-h-9"
                      data-testid="vy-packager-save-note-button"
                    >
                      {saveNoteMutation.isPending ? t('savingNote') : t('saveNoteButton')}
                    </Button>
                  )}
                </section>
              ) : null}
            </ProposalSurface>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpenChange(false)}
              className="min-h-11 md:min-h-9"
            >
              {t('close')}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
