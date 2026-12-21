// SPDX-License-Identifier: AGPL-3.0-only
// Save a Ludy Messenger thread or recent channel messages as a Note (Wave 33C Slice 2, #10427).
// Enforces ADR-0037 fail-closed visibility in UI: private/DM channels and private linked projects
// lock visibility to 'private', disable 'org', and explain why clearly.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  NOTE_TITLE_MAX,
  NOTES_MESSENGER_THREAD_DEFAULT_MESSAGES,
  NOTES_MESSENGER_THREAD_MAX_MESSAGES,
  type MessengerChannelView,
  type NoteFromMessengerThreadResult,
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
import { cn } from '@ludy/ui/lib/utils';
import { ErrorText } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';

export interface SaveMessengerThreadNoteDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  channel: MessengerChannelView;
  rootMessageId?: string | undefined;
  projectsEnabled: boolean;
}

const MESSAGE_LIMIT_OPTIONS = [10, 20, NOTES_MESSENGER_THREAD_DEFAULT_MESSAGES, NOTES_MESSENGER_THREAD_MAX_MESSAGES] as const;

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

export function SaveMessengerThreadNoteDialog({
  open,
  onOpenChange,
  slug,
  channel,
  rootMessageId,
  projectsEnabled,
}: SaveMessengerThreadNoteDialogProps) {
  const t = useTranslations('messenger.noteDialog');
  const titleFieldId = useId();
  const limitFieldId = useId();
  const projectFieldId = useId();

  const [title, setTitle] = useState('');
  const [maxMessages, setMaxMessages] = useState<number>(NOTES_MESSENGER_THREAD_DEFAULT_MESSAGES);
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [visibility, setVisibility] = useState<'private' | 'org'>('private');
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => newIdempotencyKey());
  const [result, setResult] = useState<NoteFromMessengerThreadResult | null>(null);
  const [submitError, setSubmitError] = useState<unknown>(null);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeContextRef = useRef({ channelId: channel.id, rootMessageId });
  activeContextRef.current = { channelId: channel.id, rootMessageId };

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

  const didAutoSelectProjectRef = useRef(false);

  // Reset form state when opened or when switching channel/thread/org.
  useEffect(() => {
    if (!open) return;
    didAutoSelectProjectRef.current = false;
    setTitle('');
    setMaxMessages(NOTES_MESSENGER_THREAD_DEFAULT_MESSAGES);
    setSelectedProjectId('');
    setVisibility('private');
    setResult(null);
    setSubmitError(null);
    setIdempotencyKey(newIdempotencyKey());
  }, [open, channel.id, rootMessageId, slug]);

  // Pre-select the channel-linked project once when projects list finishes loading.
  useEffect(() => {
    if (!open || !projectsEnabled || didAutoSelectProjectRef.current || projects.length === 0) return;
    didAutoSelectProjectRef.current = true;
    if (channel.objectType === 'project' && channel.objectId) {
      const target = channel.objectId.toLowerCase();
      const matched = projects.find((project) => project.id.toLowerCase() === target);
      if (matched) {
        setSelectedProjectId(matched.id);
      }
    }
  }, [open, projectsEnabled, projects, channel.objectType, channel.objectId]);

  const selectedProject = useMemo(
    () => (selectedProjectId ? projects.find((project) => project.id === selectedProjectId) ?? null : null),
    [projects, selectedProjectId],
  );

  // ADR-0037 fail-closed: private/DM channels and private linked projects lock visibility to 'private'.
  const isPrivateChannel = channel.kind !== 'public';
  const pendingChannelProjectCheck =
    projectsEnabled &&
    channel.objectType === 'project' &&
    Boolean(channel.objectId) &&
    (projectsQuery.isPending || projectsQuery.isError);
  const isPrivateProject =
    selectedProject?.visibility === 'private' ||
    (selectedProjectId !== '' && (selectedProject === null || projectsQuery.isError)) ||
    pendingChannelProjectCheck;
  const visibilityLockedPrivate = isPrivateChannel || isPrivateProject;
  const effectiveVisibility: 'private' | 'org' = visibilityLockedPrivate ? 'private' : visibility;

  useEffect(() => {
    if (visibilityLockedPrivate) {
      setVisibility('private');
    }
  }, [visibilityLockedPrivate]);

  const handleFieldEdit = <T,>(setter: (value: T) => void) => (value: T) => {
    setter(value);
    setSubmitError(null);
    setIdempotencyKey(newIdempotencyKey());
  };

  const saveNote = useMutation(orpc.notes.fromMessengerThread.mutationOptions());

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saveNote.isPending) return;

    const originOrg = captureCurrentOrg();
    const originEpoch = getCacheEpoch(queryClient);
    const submitChannelId = channel.id;
    const submitRootId = rootMessageId;
    const isStillCurrent = () =>
      mountedRef.current &&
      activeContextRef.current.channelId === submitChannelId &&
      activeContextRef.current.rootMessageId === submitRootId &&
      isSameOrgContext(originOrg) &&
      getCacheEpoch(queryClient) === originEpoch;

    setSubmitError(null);
    const trimmedTitle = title.trim();

    try {
      const response = await saveNote.mutateAsync({
        channelId: submitChannelId,
        ...(submitRootId ? { rootMessageId: submitRootId } : {}),
        maxMessages,
        ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
        visibility: effectiveVisibility,
        ...(projectsEnabled && selectedProjectId ? { projectId: selectedProjectId } : {}),
        ...(channel.objectType === 'task' && channel.objectId ? { taskId: channel.objectId } : {}),
        idempotencyKey,
      });

      if (!isStillCurrent()) return;

      setResult(response);
      toast(t('savedToast', { count: String(response.capturedCount) }), 'success');
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
    } catch (error) {
      if (!isStillCurrent()) return;
      setSubmitError(error);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={t('close')}>
        <div data-testid="messenger-save-thread-note-dialog">
          <DialogHeader>
            <DialogTitle>{rootMessageId ? t('titleThread') : t('titleChannel')}</DialogTitle>
            <DialogDescription>{t('description')}</DialogDescription>
          </DialogHeader>

          {result ? (
            <div className="mt-4 space-y-4">
              <Alert data-testid="save-thread-note-success-notice">
                <AlertDescription className="space-y-2">
                  <p>{t('savedNotice', { count: String(result.capturedCount) })}</p>
                  <Link
                    to="/$slug/notes"
                    params={{ slug }}
                    search={{ note: result.noteId }}
                    onClick={() => onOpenChange(false)}
                    className="inline-flex min-h-11 items-center text-sm font-medium text-link underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8"
                    data-testid="save-thread-note-open-link"
                  >
                    {t('openNote')}
                  </Link>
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
              data-testid="save-thread-note-form"
            >
              <div className="space-y-1.5">
                <Label htmlFor={titleFieldId}>{t('titleLabel')}</Label>
                <Input
                  id={titleFieldId}
                  value={title}
                  onChange={(e) => handleFieldEdit(setTitle)(e.target.value)}
                  placeholder={t('titlePlaceholder')}
                  maxLength={NOTE_TITLE_MAX}
                  className="min-h-11 md:min-h-9"
                  data-testid="save-thread-note-title-input"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={limitFieldId}>{t('maxMessagesLabel')}</Label>
                <NativeSelect
                  id={limitFieldId}
                  value={String(maxMessages)}
                  onChange={(e) => handleFieldEdit(setMaxMessages)(Number(e.target.value))}
                  className="w-full"
                  data-testid="save-thread-note-limit-select"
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
                      handleFieldEdit(setSelectedProjectId)(e.target.value);
                    }}
                    className="w-full"
                    data-testid="save-thread-note-project-select"
                  >
                    <NativeSelectOption value="">{t('projectNone')}</NativeSelectOption>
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

              <fieldset className="space-y-2">
                <legend className="text-sm font-medium text-foreground">{t('visibilityLabel')}</legend>
                <label className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md border border-border/70 px-3 py-2 text-sm hover:bg-muted/40 motion-reduce:transition-none md:min-h-9">
                  <input
                    type="radio"
                    name="thread-note-visibility"
                    value="private"
                    checked={effectiveVisibility === 'private'}
                    onChange={() => handleFieldEdit(setVisibility)('private')}
                    className="size-4 accent-primary"
                    data-testid="save-thread-note-visibility-private"
                  />
                  <span>{t('visibilityPrivate')}</span>
                </label>

                <label
                  className={cn(
                    'flex min-h-11 items-center gap-2.5 rounded-md border border-border/70 px-3 py-2 text-sm motion-reduce:transition-none md:min-h-9',
                    visibilityLockedPrivate
                      ? 'cursor-not-allowed opacity-60'
                      : 'cursor-pointer hover:bg-muted/40',
                  )}
                >
                  <input
                    type="radio"
                    name="thread-note-visibility"
                    value="org"
                    checked={effectiveVisibility === 'org'}
                    disabled={visibilityLockedPrivate}
                    onChange={() => {
                      if (!visibilityLockedPrivate) handleFieldEdit(setVisibility)('org');
                    }}
                    className="size-4 accent-primary"
                    data-testid="save-thread-note-visibility-org"
                  />
                  <span>{t('visibilityOrg')}</span>
                </label>

                {visibilityLockedPrivate ? (
                  <Alert data-testid="save-thread-note-privacy-lock-reason">
                    <AlertDescription>
                      {isPrivateChannel ? t('lockPrivateChannelInfo') : t('lockPrivateProjectInfo')}
                    </AlertDescription>
                  </Alert>
                ) : null}
              </fieldset>

              {submitError ? <ErrorText>{errorMessage(submitError)}</ErrorText> : null}

              <DialogFooter>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => onOpenChange(false)}
                  disabled={saveNote.isPending}
                  className="min-h-11 md:min-h-9"
                >
                  {t('cancel')}
                </Button>
                <Button
                  type="submit"
                  loading={saveNote.isPending}
                  disabled={saveNote.isPending}
                  className="min-h-11 md:min-h-9"
                  data-testid="save-thread-note-submit"
                >
                  {saveNote.isPending ? t('submitting') : t('submit')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
