// SPDX-License-Identifier: AGPL-3.0-only
// 1-click Share Excerpt to Project Comms dialog with mandatory ADR-0037 private-note guard (Wave 16A Slice 3, #7874).
// Intentionally takes no noteId so it can never mutate note visibility or embed a raw private note link in Comms.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  PROJECT_COMMS_MESSAGE_BODY_MAX,
  PROJECT_COMMS_THREAD_TITLE_MAX,
  type ProjectCommsChannelItem,
  type ProjectCommsThreadItem,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { clientForOrg, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { projectsInstalled } from '../lib/projects.ts';
import { toast } from '../lib/toast.ts';
import { buildProjectCommsHref } from './projects/project-comms-workspace.tsx';
import { ErrorText, Spinner } from './ui.tsx';

export type ShareCommsMode = 'new_thread' | 'reply';

export const NOTE_COMMS_TITLE_MAX = PROJECT_COMMS_THREAD_TITLE_MAX;
export const NOTE_COMMS_BODY_MAX = PROJECT_COMMS_MESSAGE_BODY_MAX;

export function clampCommsTitle(raw: string): string {
  return raw.trim().slice(0, NOTE_COMMS_TITLE_MAX);
}

export function clampCommsBody(raw: string): string {
  return raw.trim().slice(0, NOTE_COMMS_BODY_MAX);
}

export interface CanSubmitNoteShareCommsInput {
  isPrivate: boolean;
  privateConfirmed: boolean;
  projectId: string;
  mode: ShareCommsMode;
  channelId: string;
  threadId: string;
  title: string;
  body: string;
  pending: boolean;
}

export function canSubmitNoteShareComms(input: CanSubmitNoteShareCommsInput): boolean {
  if (input.pending) return false;
  if (!input.projectId) return false;
  if (input.isPrivate && !input.privateConfirmed) return false;
  const trimmedBody = input.body.trim();
  if (trimmedBody.length === 0 || trimmedBody.length > NOTE_COMMS_BODY_MAX) return false;
  if (input.mode === 'new_thread') {
    const trimmedTitle = input.title.trim();
    return Boolean(input.channelId) && trimmedTitle.length > 0 && trimmedTitle.length <= NOTE_COMMS_TITLE_MAX;
  }
  return Boolean(input.threadId);
}

export interface NoteShareCommsProjectOption {
  id: string;
  name: string;
}

export interface NoteShareCommsSubmitResult {
  projectId: string;
  channelId: string;
  threadId: string;
}

export interface NoteShareCommsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  noteVisibility: 'private' | 'org';
  initialTitle: string;
  initialExcerpt: string;
  fromSelection?: boolean | undefined;
  /** Optional overrides for deterministic unit tests. */
  projectsOverride?: readonly NoteShareCommsProjectOption[] | undefined;
  channelsOverride?: readonly Pick<ProjectCommsChannelItem, 'id' | 'name' | 'slug' | 'isDefault' | 'archivedAt'>[] | undefined;
  threadsOverride?: readonly Pick<ProjectCommsThreadItem, 'id' | 'title' | 'channelId'>[] | undefined;
  onCreateThreadOverride?: (input: { projectId: string; channelId: string; title: string; body: string }) => Promise<NoteShareCommsSubmitResult>;
  onReplyThreadOverride?: (input: { projectId: string; threadId: string; body: string }) => Promise<NoteShareCommsSubmitResult>;
}

export function NoteShareCommsDialog({
  open,
  onOpenChange,
  slug,
  noteVisibility,
  initialTitle,
  initialExcerpt,
  fromSelection = false,
  projectsOverride,
  channelsOverride,
  threadsOverride,
  onCreateThreadOverride,
  onReplyThreadOverride,
}: NoteShareCommsDialogProps) {
  const t = useTranslations('notes');
  const tCommon = useTranslations('common');
  const hasProjects = projectsOverride !== undefined || projectsInstalled();
  const isPrivate = noteVisibility === 'private';

  const [projectId, setProjectId] = useState('');
  const [channelId, setChannelId] = useState('');
  const [mode, setMode] = useState<ShareCommsMode>('new_thread');
  const [threadId, setThreadId] = useState('');
  const [title, setTitle] = useState(() => clampCommsTitle(initialTitle));
  const [body, setBody] = useState(() => clampCommsBody(initialExcerpt));
  const [privateConfirmed, setPrivateConfirmed] = useState(false);
  const [posted, setPosted] = useState<NoteShareCommsSubmitResult | null>(null);

  const api = useMemo(() => clientForOrg(slug), [slug]);

  const projectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold'] } }),
    enabled: open && hasProjects && projectsOverride === undefined,
  });

  const projects = useMemo<readonly NoteShareCommsProjectOption[]>(() => {
    if (projectsOverride !== undefined) return projectsOverride;
    return (projectsQuery.data?.projects ?? [])
      .filter((p) => p.status !== 'archived')
      .map((p) => ({ id: p.id, name: p.name }));
  }, [projectsOverride, projectsQuery.data]);

  const effectiveProjectId = projects.some((p) => p.id === projectId)
    ? projectId
    : (projects[0]?.id ?? '');

  const channelsQuery = useQuery({
    ...orpc.projects.comms.channels.list.queryOptions({
      input: { projectId: effectiveProjectId || '00000000-0000-4000-8000-000000000000' },
    }),
    enabled: open && hasProjects && channelsOverride === undefined && Boolean(effectiveProjectId),
  });

  const channels = useMemo(() => {
    const raw = channelsOverride ?? channelsQuery.data?.channels ?? [];
    return raw.filter((ch) => ch.archivedAt === null);
  }, [channelsOverride, channelsQuery.data]);

  const effectiveChannelId = channels.some((ch) => ch.id === channelId)
    ? channelId
    : (channels.find((ch) => ch.isDefault)?.id ?? channels[0]?.id ?? '');

  const threadsQuery = useQuery({
    ...orpc.projects.comms.threads.list.queryOptions({
      input: {
        projectId: effectiveProjectId || '00000000-0000-4000-8000-000000000000',
        ...(effectiveChannelId ? { channelId: effectiveChannelId } : {}),
        status: 'open',
        limit: 50,
      },
    }),
    enabled:
      open &&
      hasProjects &&
      threadsOverride === undefined &&
      Boolean(effectiveProjectId) &&
      mode === 'reply',
  });

  const threads = useMemo(() => {
    const raw = threadsOverride ?? threadsQuery.data?.threads ?? [];
    return effectiveChannelId ? raw.filter((th) => th.channelId === effectiveChannelId) : raw;
  }, [threadsOverride, threadsQuery.data, effectiveChannelId]);

  const effectiveThreadId = threads.some((th) => th.id === threadId)
    ? threadId
    : (threads[0]?.id ?? '');

  const submitMutation = useMutation({
    mutationFn: async (): Promise<NoteShareCommsSubmitResult> => {
      const cleanBody = clampCommsBody(body);
      if (mode === 'new_thread') {
        const cleanTitle = clampCommsTitle(title);
        if (onCreateThreadOverride) {
          return onCreateThreadOverride({
            projectId: effectiveProjectId,
            channelId: effectiveChannelId,
            title: cleanTitle,
            body: cleanBody,
          });
        }
        const res = await api.projects.comms.threads.create({
          projectId: effectiveProjectId,
          channelId: effectiveChannelId,
          title: cleanTitle,
          body: cleanBody,
        });
        return {
          projectId: effectiveProjectId,
          channelId: res.thread.channelId,
          threadId: res.thread.id,
        };
      }
      if (onReplyThreadOverride) {
        return onReplyThreadOverride({
          projectId: effectiveProjectId,
          threadId: effectiveThreadId,
          body: cleanBody,
        });
      }
      const res = await api.projects.comms.messages.create({
        projectId: effectiveProjectId,
        threadId: effectiveThreadId,
        body: cleanBody,
      });
      return {
        projectId: effectiveProjectId,
        channelId: res.thread.channelId,
        threadId: res.thread.id,
      };
    },
    onSuccess: async (result) => {
      setPosted(result);
      await queryClient.invalidateQueries({ queryKey: orpc.projects.comms.key() });
      toast(t('shareComms.successToast'), 'success');
    },
  });

  // Always reset private confirmation and form fields when the dialog opens or closes (ADR-0037).
  const resetMutation = submitMutation.reset;
  useEffect(() => {
    setPrivateConfirmed(false);
    setPosted(null);
    resetMutation();
    if (open) {
      setMode('new_thread');
      setTitle(clampCommsTitle(initialTitle));
      setBody(clampCommsBody(initialExcerpt));
    }
  }, [open, initialTitle, initialExcerpt, resetMutation]);

  const canSubmit = canSubmitNoteShareComms({
    isPrivate,
    privateConfirmed,
    projectId: effectiveProjectId,
    mode,
    channelId: effectiveChannelId,
    threadId: effectiveThreadId,
    title,
    body,
    pending: submitMutation.isPending,
  });

  const postedHref = posted
    ? buildProjectCommsHref(slug, posted.projectId, {
        channelId: posted.channelId,
        threadId: posted.threadId,
      })
    : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tCommon('close')}
        className="max-h-[90dvh] max-w-2xl overflow-y-auto"
        data-testid="note-share-comms-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {fromSelection ? t('shareComms.titleSelection') : t('shareComms.title')}
          </DialogTitle>
          <DialogDescription>{t('shareComms.description')}</DialogDescription>
        </DialogHeader>

        {!hasProjects ? (
          <p className="text-sm text-subtle-foreground">{t('shareComms.noProjectsModule')}</p>
        ) : posted && postedHref ? (
          <div className="space-y-4" data-testid="note-share-comms-success">
            <div
              role="status"
              className="space-y-2 rounded-md border border-border bg-muted/40 p-4 text-sm text-foreground"
            >
              <p className="font-medium">{t('shareComms.successToast')}</p>
              {isPrivate && (
                <p className="text-xs text-subtle-foreground">{t('shareComms.stillPrivateInfo')}</p>
              )}
              <div className="pt-1">
                <a
                  href={postedHref}
                  onClick={() => onOpenChange(false)}
                  className="inline-flex min-h-11 items-center font-medium text-link underline"
                  data-testid="note-share-comms-open-link"
                >
                  {t('shareComms.openInComms')}
                </a>
              </div>
            </div>
            <div className="flex justify-end">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={() => onOpenChange(false)}
                data-testid="note-share-comms-done"
              >
                {tCommon('close')}
              </Button>
            </div>
          </div>
        ) : (
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!canSubmit) return;
              submitMutation.mutate();
            }}
          >
            {isPrivate && (
              <div
                role="alert"
                data-testid="note-share-comms-private-warning"
                className="space-y-3 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground"
              >
                <p className="font-semibold">{t('shareComms.privateWarningTitle')}</p>
                <p className="text-xs text-foreground">{t('shareComms.privateWarningBody')}</p>
                <label
                  htmlFor="note-share-comms-private-confirm"
                  className="flex min-h-11 cursor-pointer items-start gap-2.5 pt-1 text-xs font-medium text-foreground"
                >
                  <Checkbox
                    id="note-share-comms-private-confirm"
                    checked={privateConfirmed}
                    onCheckedChange={(checked) => setPrivateConfirmed(checked === true)}
                    className="mt-0.5"
                    data-testid="note-share-comms-private-checkbox"
                  />
                  <span>{t('shareComms.privateConfirmLabel')}</span>
                </label>
              </div>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <label htmlFor="note-share-comms-project" className="block text-xs font-medium text-foreground">
                  {t('shareComms.projectLabel')}
                </label>
                {projectsQuery.isLoading ? (
                  <div className="flex min-h-11 items-center gap-2 text-xs text-subtle-foreground">
                    <Spinner />
                    <span>{t('shareComms.loadingProjects')}</span>
                  </div>
                ) : projects.length === 0 ? (
                  <p className="text-xs text-subtle-foreground" data-testid="note-share-comms-no-projects">
                    {t('shareComms.noProjects')}
                  </p>
                ) : (
                  <NativeSelect
                    id="note-share-comms-project"
                    aria-label={t('shareComms.projectLabel')}
                    className="min-h-11 w-full"
                    value={effectiveProjectId}
                    onChange={(e) => {
                      setProjectId(e.target.value);
                      setChannelId('');
                      setThreadId('');
                    }}
                    data-testid="note-share-comms-project"
                  >
                    {projects.map((p) => (
                      <NativeSelectOption key={p.id} value={p.id}>
                        {p.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </div>

              <div className="space-y-1.5">
                <label htmlFor="note-share-comms-channel" className="block text-xs font-medium text-foreground">
                  {t('shareComms.channelLabel')}
                </label>
                {channelsQuery.isLoading ? (
                  <div className="flex min-h-11 items-center gap-2 text-xs text-subtle-foreground">
                    <Spinner />
                    <span>{t('shareComms.loadingChannels')}</span>
                  </div>
                ) : channels.length === 0 ? (
                  <p className="text-xs text-subtle-foreground" data-testid="note-share-comms-no-channels">
                    {t('shareComms.noChannels')}
                  </p>
                ) : (
                  <NativeSelect
                    id="note-share-comms-channel"
                    aria-label={t('shareComms.channelLabel')}
                    className="min-h-11 w-full"
                    value={effectiveChannelId}
                    onChange={(e) => {
                      setChannelId(e.target.value);
                      setThreadId('');
                    }}
                    data-testid="note-share-comms-channel"
                  >
                    {channels.map((ch) => (
                      <NativeSelectOption key={ch.id} value={ch.id}>
                        #{ch.slug} ({ch.name})
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2" role="group" aria-label={t('shareComms.modeLabel')}>
              <Button
                type="button"
                size="sm"
                variant={mode === 'new_thread' ? 'outline' : 'ghost'}
                aria-pressed={mode === 'new_thread'}
                className="min-h-11"
                onClick={() => setMode('new_thread')}
                data-testid="note-share-comms-mode-new"
              >
                {t('shareComms.modeNewThread')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={mode === 'reply' ? 'outline' : 'ghost'}
                aria-pressed={mode === 'reply'}
                className="min-h-11"
                onClick={() => setMode('reply')}
                data-testid="note-share-comms-mode-reply"
              >
                {t('shareComms.modeReply')}
              </Button>
            </div>

            {mode === 'new_thread' ? (
              <div className="space-y-1.5">
                <label htmlFor="note-share-comms-title" className="block text-xs font-medium text-foreground">
                  {t('shareComms.threadTitleLabel')}
                </label>
                <Input
                  id="note-share-comms-title"
                  value={title}
                  maxLength={NOTE_COMMS_TITLE_MAX}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t('shareComms.threadTitlePlaceholder')}
                  className="min-h-11"
                  data-testid="note-share-comms-title"
                />
              </div>
            ) : (
              <div className="space-y-1.5">
                <label htmlFor="note-share-comms-thread" className="block text-xs font-medium text-foreground">
                  {t('shareComms.threadSelectLabel')}
                </label>
                {threadsQuery.isLoading ? (
                  <div className="flex min-h-11 items-center gap-2 text-xs text-subtle-foreground">
                    <Spinner />
                    <span>{t('shareComms.loadingThreads')}</span>
                  </div>
                ) : threads.length === 0 ? (
                  <p className="text-xs text-subtle-foreground" data-testid="note-share-comms-no-threads">
                    {t('shareComms.noThreads')}
                  </p>
                ) : (
                  <NativeSelect
                    id="note-share-comms-thread"
                    aria-label={t('shareComms.threadSelectLabel')}
                    className="min-h-11 w-full"
                    value={effectiveThreadId}
                    onChange={(e) => setThreadId(e.target.value)}
                    data-testid="note-share-comms-thread"
                  >
                    {threads.map((th) => (
                      <NativeSelectOption key={th.id} value={th.id}>
                        {th.title}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </div>
            )}

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="note-share-comms-body" className="font-medium text-foreground">
                  {t('shareComms.excerptLabel')}
                </label>
                <span className="tabular-nums text-subtle-foreground">
                  {t('shareComms.charCount', {
                    count: String(body.length),
                    max: String(NOTE_COMMS_BODY_MAX),
                  })}
                </span>
              </div>
              <Textarea
                id="note-share-comms-body"
                value={body}
                rows={6}
                maxLength={NOTE_COMMS_BODY_MAX}
                onChange={(e) => setBody(e.target.value)}
                placeholder={t('shareComms.excerptPlaceholder')}
                className="font-mono text-sm"
                data-testid="note-share-comms-body"
              />
            </div>

            {submitMutation.error && <ErrorText>{errorMessage(submitMutation.error)}</ErrorText>}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={submitMutation.isPending}
                onClick={() => onOpenChange(false)}
                data-testid="note-share-comms-cancel"
              >
                {t('cancel')}
              </Button>
              <Button
                type="submit"
                className="min-h-11"
                loading={submitMutation.isPending}
                disabled={!canSubmit}
                data-testid="note-share-comms-submit"
              >
                {mode === 'new_thread' ? t('shareComms.submitNewThread') : t('shareComms.submitReply')}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
