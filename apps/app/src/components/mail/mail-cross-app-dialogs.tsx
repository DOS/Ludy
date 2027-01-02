// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 4c (#13579, Refs #13355, docs/plan/ludy-mail.md section 5.3):
// Pane 3 persisted cross-app linked chips strip + 3 interactive cross-app action dialogs
// (Forward to Chat, Create Teamwork Task, Link CRM Contact/Deal).
// Works 100% with AI off; respects org module enablement, caller RLS, and 44px mobile tap targets.
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type {
  MailCrossAppCreateTaskInput,
  MailCrossAppCrmMatchesResult,
  MailThreadLinkView,
  MessengerChannelView,
  ProjectTaskPriority,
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
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { taskDueFromDay } from '../../lib/agents.ts';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import { useRootAssigneeLabel } from '../../lib/root-assignee.ts';
import { DateInput } from '../date-input.tsx';

interface MailThreadLinksStripProps {
  slug: string;
  links: readonly MailThreadLinkView[];
  messengerEnabled: boolean;
  crmEnabled: boolean;
  financeEnabled: boolean;
  chatChannelByMessageId?: Readonly<Record<string, string>> | undefined;
}

export function MailThreadLinksStrip({
  slug,
  links,
  messengerEnabled,
  crmEnabled,
  financeEnabled,
  chatChannelByMessageId = {},
}: MailThreadLinksStripProps) {
  const t = useTranslations('ludyMail');
  if (links.length === 0) return null;

  return (
    <div
      role="group"
      className="flex flex-wrap items-center gap-1.5 pt-1"
      aria-label={t('linkedChipsLabel')}
      data-testid="mail-thread-links-strip"
    >
      {links.map((link) => {
        const chipTestId = `mail-thread-link-${link.targetKind}-${link.targetId}`;
        if (link.targetKind === 'messenger_message') {
          const channelId =
            link.channelId !== undefined ? link.channelId : (chatChannelByMessageId[link.targetId] ?? null);
          const parentMessageId = link.parentMessageId ?? undefined;
          return messengerEnabled && channelId ? (
            <Link
              key={link.id}
              to="/$slug/messenger"
              params={{ slug }}
              search={{
                channel: channelId,
                ...(parentMessageId ? { thread: parentMessageId } : {}),
                message: link.targetId,
              }}
              data-testid={chipTestId}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-secondary px-2.5 py-0.5 text-xs font-medium text-secondary-foreground transition-colors hover:bg-accent max-md:min-h-11"
            >
              <NavIcon name="messenger" className="size-3.5" />
              <span>{t('linkedChipChat')}</span>
            </Link>
          ) : (
            <Badge key={link.id} variant="outline" data-testid={chipTestId}>
              <NavIcon name="messenger" className="size-3" />
              <span>{t('linkedChipChat')}</span>
            </Badge>
          );
        }

        if (link.targetKind === 'task') {
          // Tasks are part of the kernel, so the link works with the Projects app off.
          return (
            <Link
              key={link.id}
              to="/$slug/tasks/$id"
              params={{ slug, id: link.targetId }}
              data-testid={chipTestId}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-secondary px-2.5 py-0.5 text-xs font-medium text-secondary-foreground transition-colors hover:bg-accent max-md:min-h-11"
            >
              <NavIcon name="tasks" className="size-3.5" />
              <span>{t('linkedChipTask')}</span>
            </Link>
          );
        }

        if (link.targetKind === 'crm_party') {
          return crmEnabled ? (
            <Link
              key={link.id}
              to="/$slug/contacts/$contactId"
              params={{ slug, contactId: link.targetId }}
              data-testid={chipTestId}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-secondary px-2.5 py-0.5 text-xs font-medium text-secondary-foreground transition-colors hover:bg-accent max-md:min-h-11"
            >
              <NavIcon name="contacts" className="size-3.5" />
              <span>{t('linkedChipCrmContact')}</span>
            </Link>
          ) : (
            <Badge key={link.id} variant="outline" data-testid={chipTestId}>
              <NavIcon name="contacts" className="size-3" />
              <span>{t('linkedChipCrmContact')}</span>
            </Badge>
          );
        }

        if (link.targetKind === 'crm_deal') {
          return crmEnabled ? (
            <Link
              key={link.id}
              to="/$slug/deals/$dealId"
              params={{ slug, dealId: link.targetId }}
              data-testid={chipTestId}
              className="inline-flex items-center gap-1 rounded-full border border-border bg-secondary px-2.5 py-0.5 text-xs font-medium text-secondary-foreground transition-colors hover:bg-accent max-md:min-h-11"
            >
              <NavIcon name="deals" className="size-3.5" />
              <span>{t('linkedChipCrmDeal')}</span>
            </Link>
          ) : (
            <Badge key={link.id} variant="outline" data-testid={chipTestId}>
              <NavIcon name="deals" className="size-3" />
              <span>{t('linkedChipCrmDeal')}</span>
            </Badge>
          );
        }

        return financeEnabled ? (
          <Link
            key={link.id}
            to="/$slug/documents"
            params={{ slug }}
            data-testid={chipTestId}
            className="inline-flex items-center gap-1 rounded-full border border-success/30 bg-success/10 px-2.5 py-0.5 text-xs font-medium text-success transition-colors hover:bg-success/20 max-md:min-h-11"
          >
            <NavIcon name="documents" className="size-3.5" />
            <span>{t('linkedChipFinance')}</span>
          </Link>
        ) : (
          <Badge key={link.id} variant="success" data-testid={chipTestId}>
            <NavIcon name="documents" className="size-3" />
            <span>{t('linkedChipFinance')}</span>
          </Badge>
        );
      })}
    </div>
  );
}

interface MailForwardToChatDialogProps {
  open: boolean;
  slug: string;
  threadId: string | null;
  threadSubject: string;
  messengerEnabled: boolean;
  onOpenChange: (open: boolean) => void;
  onForwarded: (message: string, result: { channelId: string; messageId: string }) => void;
}

export function MailForwardToChatDialog({
  open,
  slug,
  threadId,
  threadSubject,
  messengerEnabled,
  onOpenChange,
  onForwarded,
}: MailForwardToChatDialogProps) {
  const t = useTranslations('ludyMail');
  const [channelId, setChannelId] = useState('');
  const [note, setNote] = useState('');
  const channelSelectId = useId();
  const noteId = useId();
  const currentThreadIdRef = useRef<string | null>(threadId);
  currentThreadIdRef.current = threadId;

  const channelsQuery = useQuery({
    ...orpc.messenger.channelList.queryOptions({
      input: { includeArchived: false, limit: 100 },
    }),
    enabled: open && messengerEnabled && Boolean(threadId),
    staleTime: 15_000,
  });

  const channels: MessengerChannelView[] = useMemo(() => {
    const raw = channelsQuery.data ?? [];
    return raw.filter((ch) => !ch.archivedAt && (ch.isMember || ch.kind === 'public'));
  }, [channelsQuery.data]);

  const forwardMutation = useMutation({
    mutationFn: ({
      targetThreadId,
      targetChannelId,
      targetNote,
    }: {
      targetThreadId: string;
      targetChannelId: string;
      targetNote: string;
    }) =>
      client.mail.crossAppForwardToChat({
        threadId: targetThreadId,
        channelId: targetChannelId,
        ...(targetNote ? { note: targetNote } : {}),
      }),
    onSuccess: (res, vars) => {
      void queryClient.invalidateQueries({ queryKey: orpc.mail.threadLinks.key() });
      onForwarded(t('forwardChatSuccess'), {
        channelId: res.channelId,
        messageId: res.messageId,
      });
      if (vars.targetThreadId === currentThreadIdRef.current) {
        onOpenChange(false);
      }
    },
  });

  useEffect(() => {
    if (!open) return;
    setNote('');
    forwardMutation.reset();
  }, [open, threadId]);

  useEffect(() => {
    if (!open) return;
    if (channels.length > 0 && !channels.some((c) => c.id === channelId)) {
      setChannelId(channels[0]!.id);
    }
  }, [channelId, channels, open]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!channelId || !threadId || forwardMutation.isPending) return;
    forwardMutation.mutate({
      targetThreadId: threadId,
      targetChannelId: channelId,
      targetNote: note.trim(),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={t('crossAppClose')}
        className="sm:max-w-lg"
        data-testid="mail-forward-chat-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('forwardChatTitle')}</DialogTitle>
          <DialogDescription>{t('forwardChatDescription')}</DialogDescription>
        </DialogHeader>

        {threadSubject && (
          <div className="truncate rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            {threadSubject}
          </div>
        )}

        {forwardMutation.error && (
          <Alert variant="destructive" data-testid="mail-forward-chat-error">
            <AlertDescription>{errorMessage(forwardMutation.error)}</AlertDescription>
          </Alert>
        )}

        {channelsQuery.isPending ? (
          <p className="text-xs text-muted-foreground">{t('crossAppLoading')}</p>
        ) : channelsQuery.isError ? (
          <Alert variant="destructive" data-testid="mail-forward-chat-load-error">
            <AlertDescription>{errorMessage(channelsQuery.error)}</AlertDescription>
          </Alert>
        ) : channels.length === 0 ? (
          <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
            <p>{t('forwardChatEmpty')}</p>
            <Link
              to="/$slug/messenger"
              params={{ slug }}
              onClick={() => onOpenChange(false)}
              className="inline-flex h-9 items-center justify-center rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground hover:bg-accent max-md:min-h-11"
            >
              {t('forwardChatOpenMessenger')}
            </Link>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3">
            <div className="space-y-1.5">
              <label htmlFor={channelSelectId} className="text-xs font-medium text-foreground">
                {t('forwardChatChannelLabel')}
              </label>
              <NativeSelect
                id={channelSelectId}
                value={channelId}
                onChange={(e) => setChannelId(e.target.value)}
                data-testid="mail-forward-chat-channel-select"
                className="w-full"
              >
                <NativeSelectOption value="">{t('forwardChatChannelPlaceholder')}</NativeSelectOption>
                {channels.map((ch) => {
                  const prefix = ch.kind === 'public' ? '#' : '';
                  const suffix =
                    ch.kind === 'dm'
                      ? ` (${t('forwardChatChannelKindDm')})`
                      : ch.kind === 'private'
                        ? ` (${t('forwardChatChannelKindPrivate')})`
                        : '';
                  return (
                    <NativeSelectOption key={ch.id} value={ch.id}>
                      {prefix}
                      {ch.name}
                      {suffix}
                    </NativeSelectOption>
                  );
                })}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <label htmlFor={noteId} className="text-xs font-medium text-foreground">
                {t('forwardChatNoteLabel')}
              </label>
              <Textarea
                id={noteId}
                rows={3}
                maxLength={2000}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={t('forwardChatNotePlaceholder')}
                data-testid="mail-forward-chat-note-input"
              />
            </div>

            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                disabled={forwardMutation.isPending}
                onClick={() => onOpenChange(false)}
                className="max-md:min-h-11"
              >
                {t('crossAppCancel')}
              </Button>
              <Button
                type="submit"
                disabled={!channelId || forwardMutation.isPending}
                loading={forwardMutation.isPending}
                data-testid="mail-forward-chat-submit-btn"
                className="max-md:min-h-11"
              >
                {t('forwardChatSubmit')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

interface MailTaskForm {
  title: string;
  description: string;
  /** '' is the company owner, the default of the Tasks screen. */
  assigneePositionId: string;
  /** YYYY-MM-DD, or '' for no due date. */
  dueOn: string;
  projectId: string;
  priority: ProjectTaskPriority;
}

/** What `mail.cross_app.create_task` gets. A priority belongs to a project's task, so it goes only with a project. */
export function buildMailTaskInput(threadId: string, form: MailTaskForm, timeZone: string): MailCrossAppCreateTaskInput {
  const title = form.title.trim().slice(0, 300);
  const description = form.description.trim().slice(0, 8000);
  const due = taskDueFromDay(form.dueOn, timeZone);
  return {
    threadId,
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(form.assigneePositionId ? { assigneePositionId: form.assigneePositionId } : {}),
    ...(due ? { due } : {}),
    ...(form.projectId ? { projectId: form.projectId } : {}),
    ...(form.projectId && form.priority !== 'none' ? { priority: form.priority } : {}),
  };
}

interface MailTaskAssigneeDueFieldsProps {
  positions: ReadonlyArray<{ id: string; title: string; status: string }>;
  assigneePositionId: string;
  dueOn: string;
  onAssigneeChange: (positionId: string) => void;
  onDueChange: (day: string) => void;
}

export function MailTaskAssigneeDueFields({
  positions,
  assigneePositionId,
  dueOn,
  onAssigneeChange,
  onDueChange,
}: MailTaskAssigneeDueFieldsProps) {
  const t = useTranslations('tasks');
  const rootAssignee = useRootAssigneeLabel();
  const assigneeId = useId();
  const dueId = useId();

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
      <div className="space-y-1.5">
        <label htmlFor={assigneeId} className="text-xs font-medium text-foreground">
          {t('assignTo')}
        </label>
        <NativeSelect
          id={assigneeId}
          value={assigneePositionId}
          onChange={(e) => onAssigneeChange(e.target.value)}
          data-testid="mail-create-task-assignee-select"
          className="w-full"
        >
          <NativeSelectOption value="">{rootAssignee}</NativeSelectOption>
          {positions
            .filter((position) => position.status !== 'archived')
            .map((position) => (
              <NativeSelectOption key={position.id} value={position.id}>
                {position.title}
              </NativeSelectOption>
            ))}
        </NativeSelect>
      </div>

      <div className="space-y-1.5">
        <label htmlFor={dueId} className="text-xs font-medium text-foreground">
          {t('dueOptional')}
        </label>
        <DateInput id={dueId} value={dueOn} onChange={onDueChange} data-testid="mail-create-task-due-input" />
      </div>
    </div>
  );
}

interface MailCreateTaskDialogProps {
  open: boolean;
  threadId: string | null;
  initialTitle: string;
  initialDescription: string;
  projectsEnabled: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (message: string) => void;
}

export function MailCreateTaskDialog({
  open,
  threadId,
  initialTitle,
  initialDescription,
  projectsEnabled,
  onOpenChange,
  onCreated,
}: MailCreateTaskDialogProps) {
  const t = useTranslations('ludyMail');
  const [title, setTitle] = useState(initialTitle);
  const [projectId, setProjectId] = useState('');
  const [priority, setPriority] = useState<ProjectTaskPriority>('medium');
  const [description, setDescription] = useState(initialDescription);
  const [assigneePositionId, setAssigneePositionId] = useState('');
  const [dueOn, setDueOn] = useState('');

  const titleId = useId();
  const projectSelectId = useId();
  const prioritySelectId = useId();
  const descId = useId();
  const currentThreadIdRef = useRef<string | null>(threadId);
  currentThreadIdRef.current = threadId;

  const projectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({
      input: { status: ['active'], limit: 100 },
    }),
    enabled: open && projectsEnabled && Boolean(threadId),
    staleTime: 15_000,
  });

  const projects = projectsQuery.data?.projects ?? [];

  const chartQuery = useQuery({
    ...orpc.chart.get.queryOptions(),
    enabled: open && Boolean(threadId),
    staleTime: 15_000,
  });

  const createTaskMutation = useMutation({
    mutationFn: (input: MailCrossAppCreateTaskInput) => client.mail.crossAppCreateTask(input),
    onSuccess: (_, vars) => {
      void queryClient.invalidateQueries({ queryKey: orpc.mail.threadLinks.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
      if (vars.projectId) void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      onCreated(t('createTaskSuccess'));
      if (vars.threadId === currentThreadIdRef.current) {
        onOpenChange(false);
      }
    },
  });

  useEffect(() => {
    if (!open) return;
    setTitle(initialTitle);
    setDescription(initialDescription);
    setPriority('medium');
    setProjectId('');
    setAssigneePositionId('');
    setDueOn('');
    createTaskMutation.reset();
  }, [initialDescription, initialTitle, open, threadId]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!threadId || !title.trim() || createTaskMutation.isPending) return;
    createTaskMutation.mutate(
      buildMailTaskInput(
        threadId,
        { title, description, assigneePositionId, dueOn, projectId, priority },
        browserTimeZone(),
      ),
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={t('crossAppClose')}
        className="sm:max-w-lg"
        data-testid="mail-create-task-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('createTaskTitle')}</DialogTitle>
          <DialogDescription>{t('createTaskDescription')}</DialogDescription>
        </DialogHeader>

        {createTaskMutation.error && (
          <Alert variant="destructive" data-testid="mail-create-task-error">
            <AlertDescription>{errorMessage(createTaskMutation.error)}</AlertDescription>
          </Alert>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="space-y-1.5">
            <label htmlFor={titleId} className="text-xs font-medium text-foreground">
              {t('createTaskNameLabel')}
            </label>
            <Input
              id={titleId}
              type="text"
              required
              maxLength={300}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={t('createTaskNamePlaceholder')}
              data-testid="mail-create-task-title-input"
              className="max-md:min-h-11"
            />
          </div>

          <MailTaskAssigneeDueFields
            positions={chartQuery.data?.positions ?? []}
            assigneePositionId={assigneePositionId}
            dueOn={dueOn}
            onAssigneeChange={setAssigneePositionId}
            onDueChange={setDueOn}
          />
          {chartQuery.error && (
            <Alert variant="destructive" data-testid="mail-create-task-assignee-error">
              <AlertDescription>{errorMessage(chartQuery.error)}</AlertDescription>
            </Alert>
          )}

          {projectsEnabled && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor={projectSelectId} className="text-xs font-medium text-foreground">
                  {t('createTaskProjectLabel')}
                </label>
                <NativeSelect
                  id={projectSelectId}
                  value={projectId}
                  onChange={(e) => setProjectId(e.target.value)}
                  data-testid="mail-create-task-project-select"
                  className="w-full"
                >
                  <NativeSelectOption value="">{t('createTaskProjectNone')}</NativeSelectOption>
                  {projects.map((proj) => (
                    <NativeSelectOption key={proj.id} value={proj.id}>
                      {proj.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1.5">
                <label htmlFor={prioritySelectId} className="text-xs font-medium text-foreground">
                  {t('createTaskPriorityLabel')}
                </label>
                <NativeSelect
                  id={prioritySelectId}
                  value={priority}
                  disabled={!projectId}
                  onChange={(e) => setPriority(e.target.value as ProjectTaskPriority)}
                  data-testid="mail-create-task-priority-select"
                  className="w-full"
                >
                  <NativeSelectOption value="none">{t('createTaskPriorityNone')}</NativeSelectOption>
                  <NativeSelectOption value="low">{t('createTaskPriorityLow')}</NativeSelectOption>
                  <NativeSelectOption value="medium">{t('createTaskPriorityMedium')}</NativeSelectOption>
                  <NativeSelectOption value="high">{t('createTaskPriorityHigh')}</NativeSelectOption>
                  <NativeSelectOption value="urgent">{t('createTaskPriorityUrgent')}</NativeSelectOption>
                </NativeSelect>
              </div>
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor={descId} className="text-xs font-medium text-foreground">
              {t('createTaskNotesLabel')}
            </label>
            <Textarea
              id={descId}
              rows={3}
              maxLength={8000}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('createTaskNotesPlaceholder')}
              data-testid="mail-create-task-description-input"
            />
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={createTaskMutation.isPending}
              onClick={() => onOpenChange(false)}
              className="max-md:min-h-11"
            >
              {t('crossAppCancel')}
            </Button>
            <Button
              type="submit"
              disabled={!title.trim() || createTaskMutation.isPending}
              loading={createTaskMutation.isPending}
              data-testid="mail-create-task-submit-btn"
              className="max-md:min-h-11"
            >
              {t('createTaskSubmit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface MailLinkCrmMatchesListProps {
  matches: MailCrossAppCrmMatchesResult['matches'];
  existingLinkKeys: ReadonlySet<string>;
  linkPending: boolean;
  pendingTargetKey: string | null;
  onLink: (targetKind: 'crm_party' | 'crm_deal', targetId: string) => void;
}

export function MailLinkCrmMatchesList({
  matches,
  existingLinkKeys,
  linkPending,
  pendingTargetKey,
  onLink,
}: MailLinkCrmMatchesListProps) {
  const t = useTranslations('ludyMail');
  return (
    <ul className="space-y-2" data-testid="mail-link-crm-matches-list">
      {matches.map((match) => {
        const partyKey = `crm_party:${match.partyId}`;
        const partyLinked = existingLinkKeys.has(partyKey);
        const viaNames = match.matchedViaContactNames?.filter((name) => name.trim().length > 0) ?? [];
        const hasEmail = typeof match.email === 'string' && match.email.trim().length > 0;
        return (
          <li
            key={match.partyId}
            className="space-y-2 rounded-lg border border-border bg-card p-3 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate font-semibold text-foreground">{match.name}</div>
                {viaNames.length > 0 && (
                  <div
                    className="truncate text-muted-foreground"
                    data-testid={`mail-link-crm-party-via-${match.partyId}`}
                  >
                    {t('linkCrmMatchedViaCompany', { names: viaNames.join(', ') })}
                  </div>
                )}
                {hasEmail && (
                  <div className="truncate text-muted-foreground">{match.email}</div>
                )}
              </div>
              {partyLinked ? (
                <Badge variant="success" data-testid={`mail-link-crm-party-linked-${match.partyId}`}>
                  {t('linkCrmLinkedBadge')}
                </Badge>
              ) : (
                <Button
                  type="button"
                  size="xs"
                  variant="secondary"
                  loading={pendingTargetKey === partyKey}
                  disabled={linkPending}
                  onClick={() => onLink('crm_party', match.partyId)}
                  data-testid={`mail-link-crm-party-${match.partyId}`}
                  className="max-md:min-h-11"
                >
                  {t('linkCrmLinkContactBtn')}
                </Button>
              )}
            </div>

            {match.openDeals.length > 0 && (
              <ul className="space-y-1.5 border-t border-border/70 pt-2">
                {match.openDeals.map((deal) => {
                  const dealKey = `crm_deal:${deal.id}`;
                  const dealLinked = existingLinkKeys.has(dealKey);
                  return (
                    <li
                      key={deal.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-2.5 py-1.5"
                    >
                      <div className="min-w-0">
                        <span className="font-medium text-foreground">{deal.title}</span>
                        {deal.stageName && (
                          <span className="ml-1.5 text-muted-foreground">({deal.stageName})</span>
                        )}
                      </div>
                      {dealLinked ? (
                        <Badge variant="success" data-testid={`mail-link-crm-deal-linked-${deal.id}`}>
                          {t('linkCrmLinkedBadge')}
                        </Badge>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          loading={pendingTargetKey === dealKey}
                          disabled={linkPending}
                          onClick={() => onLink('crm_deal', deal.id)}
                          data-testid={`mail-link-crm-deal-${deal.id}`}
                          className="max-md:min-h-11"
                        >
                          {t('linkCrmLinkDealBtn')}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}

interface MailLinkCrmDialogProps {
  open: boolean;
  threadId: string | null;
  crmEnabled: boolean;
  onOpenChange: (open: boolean) => void;
  onLinked: (message: string) => void;
}

export function MailLinkCrmDialog({
  open,
  threadId,
  crmEnabled,
  onOpenChange,
  onLinked,
}: MailLinkCrmDialogProps) {
  const t = useTranslations('ludyMail');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [logActivity, setLogActivity] = useState(true);
  const [pendingTargetKey, setPendingTargetKey] = useState<string | null>(null);
  const searchId = useId();

  const linkMutation = useMutation({
    mutationFn: ({
      targetThreadId,
      targetKind,
      targetId,
      shouldLogActivity,
    }: {
      targetThreadId: string;
      targetKind: 'crm_party' | 'crm_deal';
      targetId: string;
      shouldLogActivity: boolean;
    }) =>
      client.mail.crossAppLinkCrm({
        threadId: targetThreadId,
        targetKind,
        targetId,
        logActivity: shouldLogActivity,
      }),
    onMutate: ({ targetKind, targetId }) => {
      setPendingTargetKey(`${targetKind}:${targetId}`);
    },
    onSuccess: (res) => {
      setPendingTargetKey(null);
      void queryClient.invalidateQueries({ queryKey: orpc.mail.threadLinks.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.mail.crossAppCrmMatches.key() });
      onLinked(res.alreadyLinked ? t('linkCrmAlreadyLinked') : t('linkCrmSuccess'));
    },
    onError: () => {
      setPendingTargetKey(null);
    },
  });

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchInput.trim()), 250);
    return () => clearTimeout(timer);
  }, [searchInput]);

  useEffect(() => {
    if (!open) return;
    setSearchInput('');
    setDebouncedSearch('');
    setLogActivity(true);
    setPendingTargetKey(null);
    linkMutation.reset();
  }, [open, threadId]);

  const matchesQuery = useQuery<MailCrossAppCrmMatchesResult>({
    ...orpc.mail.crossAppCrmMatches.queryOptions({
      input: { threadId: threadId ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: open && crmEnabled && Boolean(threadId),
    staleTime: 10_000,
  });

  const searchQuery = useQuery({
    ...orpc.crm.parties.search.queryOptions({
      input: { q: debouncedSearch, limit: 15 },
    }),
    enabled: open && crmEnabled && debouncedSearch.length >= 2,
    staleTime: 10_000,
  });

  const existingLinkKeys = useMemo(() => {
    const set = new Set<string>();
    for (const item of matchesQuery.data?.existingLinks ?? []) {
      set.add(`${item.targetKind}:${item.targetId}`);
    }
    return set;
  }, [matchesQuery.data?.existingLinks]);

  const matches = matchesQuery.data?.matches ?? [];
  const matchedPartyIds = useMemo(() => new Set(matches.map((m) => m.partyId)), [matches]);
  const extraSearchResults = useMemo(
    () => (searchQuery.data ?? []).filter((p) => !matchedPartyIds.has(p.id)),
    [matchedPartyIds, searchQuery.data],
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={t('crossAppClose')}
        className="sm:max-w-xl"
        data-testid="mail-link-crm-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('linkCrmTitle')}</DialogTitle>
          <DialogDescription>{t('linkCrmDescription')}</DialogDescription>
        </DialogHeader>

        {linkMutation.error && (
          <Alert variant="destructive" data-testid="mail-link-crm-error">
            <AlertDescription>{errorMessage(linkMutation.error)}</AlertDescription>
          </Alert>
        )}

        <label className="flex items-center gap-2 text-xs text-foreground max-md:min-h-11">
          <Checkbox
            checked={logActivity}
            onCheckedChange={(checked) => setLogActivity(checked === true)}
            data-testid="mail-link-crm-log-activity"
          />
          <span>{t('linkCrmLogActivity')}</span>
        </label>

        <div className="space-y-2">
          <div className="text-xs font-medium text-muted-foreground">{t('linkCrmMatchesHeading')}</div>
          {matchesQuery.isPending ? (
            <p className="text-xs text-muted-foreground">{t('crossAppLoading')}</p>
          ) : matchesQuery.isError ? (
            <Alert variant="destructive" data-testid="mail-link-crm-matches-error">
              <AlertDescription>{errorMessage(matchesQuery.error)}</AlertDescription>
            </Alert>
          ) : matches.length === 0 ? (
            <p
              className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground"
              data-testid="mail-link-crm-matches-empty"
            >
              {t('linkCrmMatchesEmpty')}
            </p>
          ) : (
            <MailLinkCrmMatchesList
              matches={matches}
              existingLinkKeys={existingLinkKeys}
              linkPending={linkMutation.isPending}
              pendingTargetKey={pendingTargetKey}
              onLink={(targetKind, targetId) =>
                threadId &&
                linkMutation.mutate({
                  targetThreadId: threadId,
                  targetKind,
                  targetId,
                  shouldLogActivity: logActivity,
                })
              }
            />
          )}
        </div>

        <div className="space-y-2 border-t border-border pt-3">
          <label htmlFor={searchId} className="text-xs font-medium text-foreground">
            {t('linkCrmSearchLabel')}
          </label>
          <Input
            id={searchId}
            type="search"
            maxLength={100}
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder={t('linkCrmSearchPlaceholder')}
            data-testid="mail-link-crm-search-input"
            className="max-md:min-h-11"
          />
          {debouncedSearch.length >= 2 && (
            searchQuery.isPending ? (
              <p className="text-xs text-muted-foreground">{t('crossAppLoading')}</p>
            ) : searchQuery.isError ? (
              <Alert variant="destructive" data-testid="mail-link-crm-search-error">
                <AlertDescription>{errorMessage(searchQuery.error)}</AlertDescription>
              </Alert>
            ) : extraSearchResults.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t('linkCrmSearchEmpty')}</p>
            ) : (
              <ul className="space-y-1.5" data-testid="mail-link-crm-search-results">
                {extraSearchResults.map((party) => {
                  const partyKey = `crm_party:${party.id}`;
                  const partyLinked = existingLinkKeys.has(partyKey);
                  return (
                    <li
                      key={party.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <div className="truncate font-medium text-foreground">{party.name}</div>
                        {party.taxCode && (
                          <div className="truncate text-muted-foreground">{party.taxCode}</div>
                        )}
                      </div>
                      {partyLinked ? (
                        <Badge variant="success">{t('linkCrmLinkedBadge')}</Badge>
                      ) : (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          loading={pendingTargetKey === partyKey}
                          disabled={linkMutation.isPending}
                          onClick={() =>
                            threadId &&
                            linkMutation.mutate({
                              targetThreadId: threadId,
                              targetKind: 'crm_party',
                              targetId: party.id,
                              shouldLogActivity: logActivity,
                            })
                          }
                          data-testid={`mail-link-crm-search-party-${party.id}`}
                          className="max-md:min-h-11"
                        >
                          {t('linkCrmLinkContactBtn')}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
            className="max-md:min-h-11"
          >
            {t('crossAppClose')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
