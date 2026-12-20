// SPDX-License-Identifier: AGPL-3.0-only
// 1-click "Send to Triage" / "Convert to task" action button & dialog (#4493, #10867, ADR-0058):
// used in Engage/Email Inbox thread header, Conversations, Meetings, and Public Roadmap moderation panels.
// Supports read-only source channel badge, SLA target presets/custom datetime, and Triage vs Direct Task mode.
// Pre-selects active project for 1-person SMEs and works 100% with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_TRIAGE_DESCRIPTION_MAX,
  PROJECT_TRIAGE_PRIORITIES,
  PROJECT_TRIAGE_TITLE_MAX,
  type ProjectTriageExtractFromThreadResult,
  type ProjectTriageItem,
  type ProjectTriagePriority,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { AiActionButton } from './ai-action-button.tsx';
import { AiWrittenBadge } from './ai-written-badge.tsx';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { DateInput } from './date-input.tsx';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  computeSlaPresetIso,
  invalidateTicketLoopQueries,
  mapChannelProviderToTriageChannel,
  useProjectsModuleInstalled,
  type ChannelProvider,
  type TriageSlaPreset,
} from '../lib/project-triage-ticket-loop.ts';
import { toast } from '../lib/toast.ts';

export type SendToTriageSourceType = 'kernel.conversation' | 'meetings.meeting' | 'roadmap.item';
export type { ChannelProvider };

function toDatetimeLocalValue(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const SLA_PRESETS: readonly TriageSlaPreset[] = ['none', '4h', '24h', '48h', 'custom'];

/** Computes initial or fallback project selection for SendToTriageDialog without overwriting valid user choices. */
export function resolveSendDialogProjectSelection(args: {
  initializedOnOpen: boolean;
  projectId: string;
  defaultProjectId?: string | undefined;
  writableProjectIds: readonly string[];
}): { nextProjectId: string; initializedOnOpen: boolean } {
  const { initializedOnOpen, projectId, defaultProjectId, writableProjectIds } = args;
  if (writableProjectIds.length === 0) {
    return { nextProjectId: projectId, initializedOnOpen };
  }
  const isCurrentValid = projectId !== '' && writableProjectIds.includes(projectId);
  const preferredDefault =
    defaultProjectId && writableProjectIds.includes(defaultProjectId)
      ? defaultProjectId
      : (writableProjectIds[0] ?? '');

  if (!initializedOnOpen) {
    return {
      nextProjectId: defaultProjectId && writableProjectIds.includes(defaultProjectId) ? defaultProjectId : isCurrentValid ? projectId : preferredDefault,
      initializedOnOpen: true,
    };
  }
  if (!isCurrentValid) {
    return { nextProjectId: preferredDefault, initializedOnOpen: true };
  }
  return { nextProjectId: projectId, initializedOnOpen: true };
}

export function SendToTriageDialog({
  slug,
  sourceType,
  sourceId,
  sourceMessageId,
  channelProvider,
  defaultTitle = '',
  defaultDescription = null,
  defaultProjectId,
  canWrite = true,
  size = 'sm',
  variant = 'outline',
  buttonTestId,
  triggerLabel,
  triggerClassName,
  onCreated,
}: {
  slug: string;
  sourceType: SendToTriageSourceType;
  sourceId: string;
  sourceMessageId?: string | undefined;
  channelProvider?: ChannelProvider | undefined;
  defaultTitle?: string;
  defaultDescription?: string | null;
  defaultProjectId?: string | undefined;
  canWrite?: boolean;
  size?: 'sm' | 'default';
  variant?: 'outline' | 'ghost' | 'secondary';
  buttonTestId?: string;
  triggerLabel?: string | undefined;
  triggerClassName?: string | undefined;
  onCreated?: ((item: ProjectTriageItem) => void) | undefined;
}) {
  const t = useTranslations('projects.triage');
  const appLocale = useLocale();
  const projectsEnabled = useProjectsModuleInstalled();
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState(defaultProjectId ?? '');
  const [title, setTitle] = useState(defaultTitle);
  const [description, setDescription] = useState(defaultDescription ?? '');
  const [priority, setPriority] = useState<ProjectTriagePriority>('medium');
  const [acceptImmediately, setAcceptImmediately] = useState(false);
  const [dueDate, setDueDate] = useState('');
  const [slaPreset, setSlaPreset] = useState<TriageSlaPreset>('none');
  const [customSlaLocal, setCustomSlaLocal] = useState('');
  const [createdResult, setCreatedResult] = useState<{ projectId: string; taskId: string | null } | null>(null);
  const [vyExtractResult, setVyExtractResult] = useState<ProjectTriageExtractFromThreadResult | null>(null);
  const [vyExtractFailed, setVyExtractFailed] = useState(false);
  const initializedOnOpenRef = useRef(false);
  const idempotencyKeyRef = useRef<string>(crypto.randomUUID());
  const slaDueAtByKeyRef = useRef<{ key: string; value: string | null } | null>(null);
  const extractSessionSeqRef = useRef(0);
  const editedDuringExtractRef = useRef({
    title: false,
    description: false,
    priority: false,
    projectId: false,
    sla: false,
  });

  const wasOpenRef = useRef(false);
  const resolvedChannel = useMemo(() => {
    if (channelProvider) return mapChannelProviderToTriageChannel(channelProvider);
    return null;
  }, [channelProvider]);

  const projectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold'] } }),
    enabled: open && projectsEnabled,
    staleTime: 30_000,
  });

  const writableProjects = useMemo(
    () =>
      projectsQuery.data?.canWrite === true
        ? (projectsQuery.data.projects ?? []).filter((p) => p.status !== 'archived')
        : [],
    [projectsQuery.data],
  );

  const createMutation = useMutation(
    orpc.projects.triage.create.mutationOptions({
      onSuccess: (res) => {
        const taskId = res.item.linkedTask?.id ?? res.item.acceptedTaskId ?? null;
        setCreatedResult({ projectId: res.item.projectId, taskId });
        idempotencyKeyRef.current = crypto.randomUUID();
        slaDueAtByKeyRef.current = null;
        invalidateTicketLoopQueries(queryClient);
        onCreated?.(res.item);
        toast(
          taskId ? t('ticketLoop.sendDialog.createdTaskToast') : t('sendDialog.sentToast'),
          'success',
        );
      },
    }),
  );

  const writableProjectsRef = useRef(writableProjects);
  writableProjectsRef.current = writableProjects;

  const extractMutation = useMutation(
    orpc.projects.triage.extractFromThread.mutationOptions({}),
  );

  const handleVyExtract = () => {
    const seq = ++extractSessionSeqRef.current;
    editedDuringExtractRef.current = {
      title: false,
      description: false,
      priority: false,
      projectId: false,
      sla: false,
    };
    setVyExtractFailed(false);
    extractMutation.mutate(
      {
        conversationId: sourceId,
        language: appLocale.startsWith('en') ? 'en' : 'vi',
      },
      {
        onSuccess: (res) => {
          if (extractSessionSeqRef.current !== seq) return;
          const edited = editedDuringExtractRef.current;
          setVyExtractResult(res);
          if (!edited.title) setTitle(res.title);
          if (!edited.description) setDescription(res.description);
          if (!edited.priority) setPriority(res.priority);
          if (
            !edited.projectId &&
            res.suggestedProjectId &&
            writableProjectsRef.current.some((p) => p.id === res.suggestedProjectId)
          ) {
            setProjectId(res.suggestedProjectId);
          }
          if (!edited.sla) {
            if (res.suggestedSlaHours === 4) {
              setSlaPreset('4h');
            } else if (res.suggestedSlaHours === 24) {
              setSlaPreset('24h');
            } else if (res.suggestedSlaHours === 48) {
              setSlaPreset('48h');
            } else if (res.suggestedSlaHours !== null && res.suggestedSlaHours > 0) {
              setSlaPreset('custom');
              setCustomSlaLocal(
                toDatetimeLocalValue(new Date(Date.now() + res.suggestedSlaHours * 3_600_000).toISOString()),
              );
            }
          }
          idempotencyKeyRef.current = crypto.randomUUID();
          slaDueAtByKeyRef.current = null;
        },
        onError: () => {
          if (extractSessionSeqRef.current !== seq) return;
          setVyExtractFailed(true);
        },
      },
    );
  };

  const resetCreateMutationRef = useRef(createMutation.reset);
  resetCreateMutationRef.current = createMutation.reset;
  const resetExtractMutationRef = useRef(extractMutation.reset);
  resetExtractMutationRef.current = extractMutation.reset;

  useEffect(() => {
    extractSessionSeqRef.current += 1;
    setOpen(false);
    setCreatedResult(null);
    setVyExtractResult(null);
    setVyExtractFailed(false);
    wasOpenRef.current = false;
    initializedOnOpenRef.current = false;
    idempotencyKeyRef.current = crypto.randomUUID();
    slaDueAtByKeyRef.current = null;
    resetCreateMutationRef.current();
    resetExtractMutationRef.current();
  }, [sourceId]);

  useEffect(() => {
    if (!open) {
      extractSessionSeqRef.current += 1;
      wasOpenRef.current = false;
      initializedOnOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    setTitle(defaultTitle);
    setDescription(defaultDescription ?? '');
    setPriority('medium');
    setAcceptImmediately(false);
    setDueDate('');
    setSlaPreset('none');
    setCustomSlaLocal(toDatetimeLocalValue(computeSlaPresetIso('24h')));
    setCreatedResult(null);
    setVyExtractResult(null);
    setVyExtractFailed(false);
    idempotencyKeyRef.current = crypto.randomUUID();
    slaDueAtByKeyRef.current = null;
    resetCreateMutationRef.current();
    resetExtractMutationRef.current();
  }, [open, defaultTitle, defaultDescription]);

  useEffect(() => {
    if (!open) {
      initializedOnOpenRef.current = false;
      return;
    }
    if (writableProjects.length === 0) return;
    const resolution = resolveSendDialogProjectSelection({
      initializedOnOpen: initializedOnOpenRef.current,
      projectId,
      defaultProjectId,
      writableProjectIds: writableProjects.map((p) => p.id),
    });
    initializedOnOpenRef.current = resolution.initializedOnOpen;
    if (resolution.nextProjectId !== projectId) {
      setProjectId(resolution.nextProjectId);
      idempotencyKeyRef.current = crypto.randomUUID();
    }
  }, [open, defaultProjectId, writableProjects, projectId]);

  if (!canWrite || !projectsEnabled) return null;

  const resolveSlaDueAt = (): string | null => {
    if (slaPreset === 'none') return null;
    if (slaPreset === 'custom') {
      if (!customSlaLocal) return null;
      const parsed = new Date(customSlaLocal);
      return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
    }
    return computeSlaPresetIso(slaPreset);
  };

  const customSlaInvalid = slaPreset === 'custom' && resolveSlaDueAt() === null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!projectId || title.trim() === '' || customSlaInvalid) return;
    const idempotencyKey = idempotencyKeyRef.current;
    let slaDueAt: string | null;
    if (slaDueAtByKeyRef.current?.key === idempotencyKey) {
      slaDueAt = slaDueAtByKeyRef.current.value;
    } else {
      slaDueAt = resolveSlaDueAt();
      slaDueAtByKeyRef.current = { key: idempotencyKey, value: slaDueAt };
    }
    createMutation.mutate({
      projectId,
      sourceType,
      sourceId,
      ...(sourceType === 'kernel.conversation' && sourceMessageId ? { sourceMessageId } : {}),
      ...(slaDueAt ? { slaDueAt } : {}),
      ...(acceptImmediately
        ? {
            acceptImmediately: true,
            ...(dueDate ? { dueDate } : {}),
          }
        : {}),
      priority,
      title: title.trim().slice(0, PROJECT_TRIAGE_TITLE_MAX),
      description: description.trim() ? description.trim().slice(0, PROJECT_TRIAGE_DESCRIPTION_MAX) : null,
      idempotencyKey,
    });
  };

  const slaPresetLabel = (preset: TriageSlaPreset): string => {
    switch (preset) {
      case 'none':
        return t('ticketLoop.sendDialog.slaNone');
      case '4h':
        return t('ticketLoop.sendDialog.sla4h');
      case '24h':
        return t('ticketLoop.sendDialog.sla24h');
      case '48h':
        return t('ticketLoop.sendDialog.sla48h');
      case 'custom':
        return t('ticketLoop.sendDialog.slaCustom');
    }
  };

  return (
    <>
      <Button
        type="button"
        size={size}
        variant={variant}
        className={cn('min-h-11', triggerClassName)}
        onClick={() => setOpen(true)}
        data-testid={buttonTestId ?? `send-to-triage-${sourceType}-${sourceId}`}
      >
        {triggerLabel ?? t('sendDialog.trigger')}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg" closeLabel={t('common.cancel')} data-testid="send-to-triage-dialog">
          <DialogHeader>
            <DialogTitle>{t('sendDialog.title')}</DialogTitle>
            <DialogDescription>{t('sendDialog.subtitle')}</DialogDescription>
          </DialogHeader>
          {createdResult ? (
            <div className="space-y-4">
              <p className="text-sm text-foreground">
                {createdResult.taskId
                  ? t('ticketLoop.sendDialog.createdTaskMessage')
                  : t('sendDialog.sentMessage')}
              </p>
              <DialogFooter>
                {createdResult.taskId ? (
                  <Link
                    to="/$slug/projects/$id"
                    params={{ slug, id: createdResult.projectId }}
                    search={{ task: createdResult.taskId } as never}
                    onClick={() => setOpen(false)}
                    className={`${buttonVariants({ size: 'sm', variant: 'outline' })} min-h-11`}
                    data-testid="send-to-triage-open-task-link"
                  >
                    {t('ticketLoop.sendDialog.openTaskLink')}
                  </Link>
                ) : (
                  <Link
                    to="/$slug/projects/$id"
                    params={{ slug, id: createdResult.projectId }}
                    search={{ view: 'triage' } as never}
                    onClick={() => setOpen(false)}
                    className={`${buttonVariants({ size: 'sm', variant: 'outline' })} min-h-11`}
                    data-testid="send-to-triage-open-triage-link"
                  >
                    {t('sendDialog.openTriageLink')}
                  </Link>
                )}
                <DialogClose render={<Button type="button" size="sm" className="min-h-11" />}>
                  {t('common.done')}
                </DialogClose>
              </DialogFooter>
            </div>
          ) : (
            <form onSubmit={submit} className="space-y-4">
              {resolvedChannel && (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <div className="flex flex-wrap items-center gap-2">
                    <span>{t('ticketLoop.sendDialog.sourceChannelLabel')}:</span>
                    <Badge variant="outline" data-testid="send-to-triage-channel-badge">
                      {t(`ticketLoop.channels.${resolvedChannel}`)}
                    </Badge>
                  </div>
                  {sourceType === 'kernel.conversation' && (
                    <AiActionButton
                      type="button"
                      size="sm"
                      variant="outline"
                      aiModule="projects"
                      className="min-h-11"
                      loading={extractMutation.isPending}
                      disabled={writableProjects.length === 0}
                      onClick={handleVyExtract}
                      data-testid="send-to-triage-vy-extract-btn"
                    >
                      {extractMutation.isPending
                        ? t('ticketLoop.vyExtract.loading')
                        : t('ticketLoop.vyExtract.btn')}
                    </AiActionButton>
                  )}
                </div>
              )}

              {!resolvedChannel && sourceType === 'kernel.conversation' && (
                <div className="flex justify-end">
                  <AiActionButton
                    type="button"
                    size="sm"
                    variant="outline"
                    aiModule="projects"
                    className="min-h-11"
                    loading={extractMutation.isPending}
                    disabled={writableProjects.length === 0}
                    onClick={handleVyExtract}
                    data-testid="send-to-triage-vy-extract-btn"
                  >
                    {extractMutation.isPending
                      ? t('ticketLoop.vyExtract.loading')
                      : t('ticketLoop.vyExtract.btn')}
                  </AiActionButton>
                </div>
              )}

              {vyExtractResult && (
                <Alert data-testid="send-to-triage-vy-extract-banner">
                  <AlertDescription className="space-y-1.5">
                    <AiWrittenBadge actorOrigin="mcp" tainted showHint />
                    <p className="text-xs text-foreground">
                      {vyExtractResult.usedAi
                        ? t('ticketLoop.vyExtract.appliedHint')
                        : t('ticketLoop.vyExtract.fallbackNote')}
                    </p>
                    {vyExtractResult.confidenceNote && (
                      <p className="text-xs text-muted-foreground">{vyExtractResult.confidenceNote}</p>
                    )}
                    {vyExtractResult.suggestedAssigneeLabel && (
                      <p className="text-xs text-muted-foreground">
                        {t('ticketLoop.vyExtract.suggestedAssignee', {
                          label: vyExtractResult.suggestedAssigneeLabel,
                        })}
                      </p>
                    )}
                  </AlertDescription>
                </Alert>
              )}

              {vyExtractFailed && (
                <ErrorText>{t('ticketLoop.vyExtract.failed')}</ErrorText>
              )}

              <div className="space-y-1.5">
                <Label htmlFor={`send-triage-project-${sourceId}`}>{t('sendDialog.projectLabel')}</Label>
                {projectsQuery.isLoading ? (
                  <p className="text-sm text-muted-foreground">{t('common.loading')}</p>
                ) : writableProjects.length === 0 ? (
                  <p className="text-sm text-destructive">{t('sendDialog.noWritableProjects')}</p>
                ) : (
                  <NativeSelect
                    id={`send-triage-project-${sourceId}`}
                    value={projectId}
                    onChange={(e) => {
                      editedDuringExtractRef.current.projectId = true;
                      setProjectId(e.target.value);
                      idempotencyKeyRef.current = crypto.randomUUID();
                    }}
                    className="min-h-11 [&_select]:min-h-11"
                  >
                    {writableProjects.map((p) => (
                      <NativeSelectOption key={p.id} value={p.id}>
                        {p.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                )}
              </div>

              <div className="space-y-1.5">
                <span className="block text-sm font-medium text-foreground">
                  {t('ticketLoop.sendDialog.modeLabel')}
                </span>
                <div
                  role="group"
                  aria-label={t('ticketLoop.sendDialog.modeLabel')}
                  className="grid grid-cols-1 gap-2 sm:grid-cols-2"
                  data-testid="send-to-triage-mode-group"
                >
                  <Button
                    type="button"
                    size="sm"
                    variant={!acceptImmediately ? 'default' : 'outline'}
                    aria-pressed={!acceptImmediately}
                    className="min-h-11 justify-center"
                    onClick={() => {
                      setAcceptImmediately(false);
                      idempotencyKeyRef.current = crypto.randomUUID();
                    }}
                    data-testid="send-to-triage-mode-queue"
                  >
                    {t('ticketLoop.sendDialog.modeTriage')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={acceptImmediately ? 'default' : 'outline'}
                    aria-pressed={acceptImmediately}
                    className="min-h-11 justify-center"
                    onClick={() => {
                      setAcceptImmediately(true);
                      idempotencyKeyRef.current = crypto.randomUUID();
                    }}
                    data-testid="send-to-triage-mode-direct"
                  >
                    {t('ticketLoop.sendDialog.modeDirectTask')}
                  </Button>
                </div>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`send-triage-title-${sourceId}`}>{t('fields.titleLabel')}</Label>
                <Input
                  id={`send-triage-title-${sourceId}`}
                  required
                  maxLength={PROJECT_TRIAGE_TITLE_MAX}
                  value={title}
                  onChange={(e) => {
                    editedDuringExtractRef.current.title = true;
                    setTitle(e.target.value);
                    idempotencyKeyRef.current = crypto.randomUUID();
                  }}
                  placeholder={t('fields.titlePlaceholder')}
                  className="min-h-11"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`send-triage-priority-${sourceId}`}>{t('fields.priorityLabel')}</Label>
                  <NativeSelect
                    id={`send-triage-priority-${sourceId}`}
                    value={priority}
                    onChange={(e) => {
                      editedDuringExtractRef.current.priority = true;
                      setPriority(e.target.value as ProjectTriagePriority);
                      idempotencyKeyRef.current = crypto.randomUUID();
                    }}
                    className="min-h-11 [&_select]:min-h-11"
                  >
                    {PROJECT_TRIAGE_PRIORITIES.map((p) => (
                      <NativeSelectOption key={p} value={p}>
                        {t(`priorities.${p}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                {acceptImmediately && (
                  <label className="block space-y-1.5 text-sm font-medium text-foreground">
                    <span>{t('ticketLoop.sendDialog.dueDateLabel')}</span>
                    <DateInput
                      value={dueDate}
                      onChange={(next) => {
                        setDueDate(next);
                        idempotencyKeyRef.current = crypto.randomUUID();
                      }}
                      aria-label={t('ticketLoop.sendDialog.dueDateLabel')}
                      inputClassName="min-h-11"
                    />
                  </label>
                )}
              </div>

              <div className="space-y-1.5">
                <span className="block text-sm font-medium text-foreground">
                  {t('ticketLoop.sendDialog.slaLabel')}
                </span>
                <div
                  role="group"
                  aria-label={t('ticketLoop.sendDialog.slaLabel')}
                  className="flex flex-wrap items-center gap-1.5"
                  data-testid="send-to-triage-sla-presets"
                >
                  {SLA_PRESETS.map((preset) => (
                    <Button
                      key={preset}
                      type="button"
                      size="sm"
                      variant={slaPreset === preset ? 'default' : 'outline'}
                      aria-pressed={slaPreset === preset}
                      className="min-h-11"
                      onClick={() => {
                        editedDuringExtractRef.current.sla = true;
                        setSlaPreset(preset);
                        idempotencyKeyRef.current = crypto.randomUUID();
                      }}
                      data-testid={`send-to-triage-sla-${preset}`}
                    >
                      {slaPresetLabel(preset)}
                    </Button>
                  ))}
                </div>
                {slaPreset === 'custom' && (
                  <Input
                    type="datetime-local"
                    aria-label={t('ticketLoop.sendDialog.slaCustomInputLabel')}
                    value={customSlaLocal}
                    onChange={(e) => {
                      editedDuringExtractRef.current.sla = true;
                      setCustomSlaLocal(e.target.value);
                      idempotencyKeyRef.current = crypto.randomUUID();
                    }}
                    className="min-h-11"
                    data-testid="send-to-triage-sla-custom-input"
                  />
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`send-triage-desc-${sourceId}`}>{t('fields.descriptionLabel')}</Label>
                <Textarea
                  id={`send-triage-desc-${sourceId}`}
                  rows={3}
                  maxLength={PROJECT_TRIAGE_DESCRIPTION_MAX}
                  value={description}
                  onChange={(e) => {
                    editedDuringExtractRef.current.description = true;
                    setDescription(e.target.value);
                    idempotencyKeyRef.current = crypto.randomUUID();
                  }}
                  placeholder={t('fields.descriptionPlaceholder')}
                />
              </div>

              {createMutation.error && <ErrorText>{errorMessage(createMutation.error)}</ErrorText>}

              <DialogFooter>
                <DialogClose render={<Button type="button" variant="ghost" className="min-h-11" />}>
                  {t('common.cancel')}
                </DialogClose>
                <Button
                  type="submit"
                  loading={createMutation.isPending}
                  disabled={!projectId || title.trim() === '' || writableProjects.length === 0 || customSlaInvalid}
                  className="min-h-11"
                  data-testid="send-to-triage-submit"
                >
                  {acceptImmediately ? t('ticketLoop.sendDialog.submitDirectTask') : t('sendDialog.submit')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
