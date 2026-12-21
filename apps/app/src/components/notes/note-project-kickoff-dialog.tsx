// SPDX-License-Identifier: AGPL-3.0-only
// 1-click Project Kickoff from Notes Dialog (#9091, Refs #9087, ADR-0037, ADR-0049):
// opens at 0ms with a deterministic client-side Markdown outline preview, lets @Vy refine inside ProposalSurface,
// enforces explicit human review (including private-note -> org-project ADR-0037 warning), confirms atomically via
// projects.confirmKickoffFromNote with a stable UUID idempotency key, and optionally embeds {{project:<id>}} at the top.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_DESCRIPTION_MAX,
  PROJECT_KICKOFF_TASK_PRIORITIES,
  PROJECT_MILESTONE_NAME_MAX,
  PROJECT_NAME_MAX,
  PROJECT_TASK_TITLE_MAX,
  isRealCalendarDate,
  type Note,
  type ProjectKickoffConfirmInput,
  type ProjectKickoffConfirmResult,
  type ProjectKickoffDraft,
  type ProjectKickoffFromNoteStatus,
  type ProjectKickoffProposeResult,
  type ProjectKickoffTaskPriority,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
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
import { useFormat } from '../../i18n/provider.tsx';
import { taskDueFromDay } from '../../lib/agents.ts';
import { useAiAvailability, type AiAvailabilityStatus } from '../../lib/ai-availability.ts';
import { clientForOrg, errorMessage, orpc } from '../../lib/api.ts';
import { browserTimeZone } from '../../lib/my-work.ts';
import {
  NOTE_KICKOFF_LIMITS,
  buildClientNoteKickoffPreview,
  findDuplicateMilestoneIds,
  prependProjectEmbedToNoteBody,
  resolveKickoffIdempotencyKey,
  type KickoffIdempotencyState,
} from '../../lib/note-project-kickoff.ts';
import { extractNoteEmbedIds } from '../../lib/notes.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { DateInput, hasInvalidDate } from '../date-input.tsx';
import { refreshNotes } from '../notes-panel.tsx';
import { refreshProjectQueries } from '../project-task-dialog.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

interface EditableKickoffMilestone {
  tempId: string;
  name: string;
  targetOn: string;
}

interface EditableKickoffTask {
  localId: string;
  selected: boolean;
  title: string;
  milestoneTempId: string | null;
  priority: ProjectKickoffTaskPriority | null;
  dueOn: string | null;
}

export interface NoteProjectKickoffDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  note: Pick<Note, 'id' | 'title' | 'body' | 'visibility' | 'mine' | 'deletedAt' | 'revision'>;
  editable: boolean;
  beforeAction?: (() => Promise<boolean>) | undefined;
  getNoteSnapshot?: (() => { body: string; revision: number }) | undefined;
  onEmbedApplied?: ((nextBody: string, nextRevision: number) => void) | undefined;
  onCreated?: ((result: ProjectKickoffConfirmResult) => void) | undefined;
}

type KickoffBlockedReason = 'off' | 'noModel' | 'forbidden' | 'paused' | 'budget';

function resolveKickoffBlockedReason(
  status: ProjectKickoffFromNoteStatus | undefined,
  aiStatus: AiAvailabilityStatus,
): KickoffBlockedReason | null {
  if (status && !status.available) {
    if (status.reason === 'off' && aiStatus === 'off') return 'noModel';
    return status.reason ?? 'off';
  }
  if (aiStatus === 'off') return 'noModel';
  if (aiStatus === 'budgetStop') return 'budget';
  return null;
}

function normalizeFallbackReasonKey(
  reason: string | null,
): 'off' | 'noModel' | 'paused' | 'budget' | 'forbidden' | 'busy' | 'stale' | 'empty' | 'noteTooLong' | 'unavailable' {
  switch (reason) {
    case 'off':
    case 'noModel':
    case 'paused':
    case 'budget':
    case 'forbidden':
    case 'busy':
    case 'stale':
    case 'empty':
      return reason;
    case 'note_too_long':
      return 'noteTooLong';
    default:
      return 'unavailable';
  }
}

interface KickoffDraftFormState {
  name: string;
  description: string;
  targetOn: string;
  milestones: EditableKickoffMilestone[];
  tasks: EditableKickoffTask[];
}

const EMPTY_FORM_DRAFT: KickoffDraftFormState = {
  name: '',
  description: '',
  targetOn: '',
  milestones: [],
  tasks: [],
};

function draftToEditableState(draft: ProjectKickoffDraft, seqStart: { current: number }): KickoffDraftFormState {
  const milestones: EditableKickoffMilestone[] = draft.milestones.map((ms) => ({
    tempId: ms.tempId,
    name: ms.name,
    targetOn: ms.targetOn ?? '',
  }));
  const milestoneIds = new Set(milestones.map((m) => m.tempId));
  const tasks: EditableKickoffTask[] = draft.tasks.map((task) => {
    const seq = seqStart.current;
    seqStart.current += 1;
    return {
      localId: `task-${seq}`,
      selected: true,
      title: task.title,
      milestoneTempId: task.milestoneTempId && milestoneIds.has(task.milestoneTempId) ? task.milestoneTempId : null,
      priority: task.priority,
      dueOn: task.dueOn,
    };
  });
  return {
    name: draft.name,
    description: draft.description ?? '',
    targetOn: draft.targetOn ?? '',
    milestones,
    tasks,
  };
}

export function NoteProjectKickoffDialog({
  open,
  onOpenChange,
  slug,
  note,
  editable,
  beforeAction,
  getNoteSnapshot,
  onEmbedApplied,
  onCreated,
}: NoteProjectKickoffDialogProps) {
  const t = useTranslations('notes.projectKickoff');
  const tNotes = useTranslations('notes');
  const tProjects = useTranslations('projects');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const locale = useLocale();
  const language: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';
  const navigate = useNavigate();
  const idPrefix = useId();
  const fallbackBannerId = useId();

  const statusQuery = useQuery({
    ...orpc.projects.kickoffFromNoteStatus.queryOptions({ input: {} }),
    enabled: open,
    retry: false,
  });
  const ai = useAiAvailability('projects', { enabled: open });

  const canLinkSourceNote = note.mine && note.deletedAt === null;
  const seqRef = useRef(1);
  const activeSessionRef = useRef(0);
  const draftVersionRef = useRef(0);
  const confirmKeyRef = useRef<KickoffIdempotencyState | null>(null);
  const submittingRef = useRef(false);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const wasOpenRef = useRef(open);
  const latestNoteSnapshotRef = useRef({ body: note.body, revision: note.revision });
  latestNoteSnapshotRef.current = { body: note.body, revision: note.revision };

  const [source, setSource] = useState<'deterministic' | 'ai'>('deterministic');
  const [fallbackReason, setFallbackReason] = useState<string | null>(null);
  const [draftForm, setDraftForm] = useState<KickoffDraftFormState>(() =>
    open
      ? draftToEditableState(buildClientNoteKickoffPreview(note.title, note.body, { language }), seqRef)
      : EMPTY_FORM_DRAFT,
  );
  const { name, description, targetOn, milestones, tasks } = draftForm;
  const [visibility, setVisibility] = useState<ProjectVisibility>(note.visibility === 'private' ? 'private' : 'org');
  const [linkSourceNote, setLinkSourceNote] = useState(canLinkSourceNote);
  const [embedInNote, setEmbedInNote] = useState(editable);
  const [settlingRefine, setSettlingRefine] = useState(false);
  const [refineError, setRefineError] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitAttempted, setSubmitAttempted] = useState(false);

  const proposeMutation = useMutation({
    mutationFn: async (vars: {
      sessionId: number;
      draftVersion: number;
      targetSlug: string;
      targetNoteId: string;
    }) => {
      const res = await clientForOrg(vars.targetSlug).projects.proposeKickoffFromNote({
        noteId: vars.targetNoteId,
        language,
      });
      return { res, sessionId: vars.sessionId, draftVersion: vars.draftVersion };
    },
    onSuccess: ({
      res,
      sessionId,
      draftVersion,
    }: {
      res: ProjectKickoffProposeResult;
      sessionId: number;
      draftVersion: number;
    }) => {
      if (sessionId !== activeSessionRef.current || draftVersion !== draftVersionRef.current) return;
      setRefineError(null);
      setValidationError(null);
      if (res.source === 'deterministic') {
        // Preserve existing user edits and current source/taint provenance when no AI proposal is returned.
        setFallbackReason(res.fallbackReason ?? 'unavailable');
        return;
      }
      setDraftForm(draftToEditableState(res.proposal, seqRef));
      setSource(res.source);
      setFallbackReason(null);
      confirmKeyRef.current = null;
    },
    onError: (err: unknown, vars) => {
      if (vars.sessionId !== activeSessionRef.current) return;
      setRefineError(errorMessage(err));
    },
  });

  const confirmMutation = useMutation({
    mutationFn: async (vars: {
      sessionId: number;
      payload: ProjectKickoffConfirmInput;
      idempotencyKey: string;
      embedEnabled: boolean;
    }) => {
      const settled = editable && beforeAction ? await beforeAction() : true;
      const created = await clientForOrg(slug).projects.confirmKickoffFromNote({
        ...vars.payload,
        idempotencyKey: vars.idempotencyKey,
      });

      if (vars.embedEnabled && editable) {
        const snapshot = getNoteSnapshot ? getNoteSnapshot() : latestNoteSnapshotRef.current;
        const nextBody = prependProjectEmbedToNoteBody(snapshot.body, created.projectId);
        if (nextBody !== snapshot.body) {
          if (settled) {
            try {
              const updated = await clientForOrg(slug).notes.update({
                noteId: note.id,
                revision: snapshot.revision,
                body: nextBody,
              });
              onEmbedApplied?.(nextBody, updated.revision);
            } catch (embedErr: unknown) {
              toast(t('embedFailedToast', { reason: errorMessage(embedErr) }), 'error');
            }
          } else {
            toast(t('embedUnsavedToast'), 'error');
          }
        } else if (!extractNoteEmbedIds(snapshot.body).projectIds.includes(created.projectId.toLowerCase())) {
          toast(tNotes('embeds.bodyTooLong'), 'error');
        }
      }

      return { created, sessionId: vars.sessionId };
    },
    onSuccess: async ({ created, sessionId }) => {
      await Promise.all([refreshProjectQueries(), refreshNotes()]);
      onCreated?.(created);
      if (sessionId === activeSessionRef.current) {
        confirmKeyRef.current = null;
        onOpenChange(false);
      }
      toast(
        t('createdToast', {
          name: created.projectName,
          milestones: created.milestoneCount,
          tasks: created.taskCount,
        }),
        'success',
        {
          action: {
            label: t('openProjectAction'),
            run: () => {
              void navigate({ to: '/$slug/projects/$id', params: { slug, id: created.projectId } });
            },
          },
        },
      );
    },
    onSettled: () => {
      submittingRef.current = false;
    },
  });

  const resetPropose = proposeMutation.reset;
  const resetConfirm = confirmMutation.reset;

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      activeSessionRef.current += 1;
      draftVersionRef.current = 0;
      const preview = buildClientNoteKickoffPreview(note.title, note.body, { language });
      setDraftForm(draftToEditableState(preview, seqRef));
      setSource('deterministic');
      setFallbackReason(null);
      setVisibility(note.visibility === 'private' ? 'private' : 'org');
      setLinkSourceNote(note.mine && note.deletedAt === null);
      setEmbedInNote(editable);
      setSettlingRefine(false);
      setRefineError(null);
      setValidationError(null);
      setSubmitAttempted(false);
      confirmKeyRef.current = null;
      submittingRef.current = false;
      resetPropose();
      resetConfirm();
    } else if (!open && wasOpenRef.current) {
      activeSessionRef.current += 1;
      submittingRef.current = false;
    }
    wasOpenRef.current = open;
  }, [
    open,
    note.id,
    note.title,
    note.body,
    note.visibility,
    note.mine,
    note.deletedAt,
    editable,
    language,
    resetPropose,
    resetConfirm,
  ]);

  const blockedReason = useMemo(
    () => resolveKickoffBlockedReason(statusQuery.data, ai.status),
    [statusQuery.data, ai.status],
  );

  const resetOnLabel = statusQuery.data?.resetOn ? f.date(`${statusQuery.data.resetOn}T00:00:00Z`) : null;
  const activeFallbackKey =
    blockedReason ?? (fallbackReason !== null ? normalizeFallbackReasonKey(fallbackReason) : null);
  const formatFallbackMessage = (key: ReturnType<typeof normalizeFallbackReasonKey>): string => {
    if (source === 'ai') {
      const reasonText =
        key === 'budget' && resetOnLabel
          ? t('fallback.aiReasons.budgetDate', { resetOn: resetOnLabel })
          : t(`fallback.aiReasons.${key}`);
      return t('fallback.aiNotice', { reason: reasonText });
    }
    if (key === 'budget' && resetOnLabel) {
      return t('fallback.budgetDate', { resetOn: resetOnLabel });
    }
    return t(`fallback.${key}`);
  };
  const blockedText = blockedReason !== null ? formatFallbackMessage(blockedReason) : null;
  const fallbackBannerMessage = activeFallbackKey !== null ? formatFallbackMessage(activeFallbackKey) : null;

  const duplicateMilestoneIds = useMemo(() => findDuplicateMilestoneIds(milestones), [milestones]);
  const selectedTasks = useMemo(() => tasks.filter((task) => task.selected), [tasks]);
  const showPrivacyWarning = note.visibility === 'private' && visibility === 'org';
  const isRefining = proposeMutation.isPending || settlingRefine;
  const isBusy = isRefining || confirmMutation.isPending;

  const handleRefineWithVy = async () => {
    if (isBusy) return;
    const sessionId = activeSessionRef.current;
    const draftVersion = draftVersionRef.current;
    setRefineError(null);
    setValidationError(null);
    if (editable && beforeAction) {
      setSettlingRefine(true);
      try {
        const savedOk = await beforeAction();
        if (sessionId !== activeSessionRef.current || draftVersion !== draftVersionRef.current) return;
        if (!savedOk) {
          setRefineError(t('errors.UNSAVED_NOTE'));
          return;
        }
      } finally {
        if (sessionId === activeSessionRef.current) {
          setSettlingRefine(false);
        }
      }
    }
    if (sessionId !== activeSessionRef.current || draftVersion !== draftVersionRef.current) return;
    proposeMutation.mutate({
      sessionId,
      draftVersion,
      targetSlug: slug,
      targetNoteId: note.id,
    });
  };

  const addMilestone = () => {
    if (isBusy || milestones.length >= NOTE_KICKOFF_LIMITS.maxMilestonesConfirm) return;
    draftVersionRef.current += 1;
    const seq = seqRef.current;
    seqRef.current += 1;
    setValidationError(null);
    setDraftForm((prev) => ({
      ...prev,
      milestones: [...prev.milestones, { tempId: `custom-m-${seq}`, name: '', targetOn: '' }],
    }));
  };

  const updateMilestone = (tempId: string, patch: Partial<EditableKickoffMilestone>) => {
    if (isBusy) return;
    draftVersionRef.current += 1;
    setValidationError(null);
    setDraftForm((prev) => ({
      ...prev,
      milestones: prev.milestones.map((ms) => (ms.tempId === tempId ? { ...ms, ...patch } : ms)),
    }));
  };

  const removeMilestone = (tempId: string) => {
    if (isBusy) return;
    draftVersionRef.current += 1;
    setValidationError(null);
    setDraftForm((prev) => ({
      ...prev,
      milestones: prev.milestones.filter((ms) => ms.tempId !== tempId),
      tasks: prev.tasks.map((task) => (task.milestoneTempId === tempId ? { ...task, milestoneTempId: null } : task)),
    }));
  };

  const addTask = () => {
    if (isBusy || tasks.length >= NOTE_KICKOFF_LIMITS.maxTasks) return;
    draftVersionRef.current += 1;
    const seq = seqRef.current;
    seqRef.current += 1;
    setValidationError(null);
    setDraftForm((prev) => ({
      ...prev,
      tasks: [
        ...prev.tasks,
        {
          localId: `custom-task-${seq}`,
          selected: true,
          title: '',
          milestoneTempId: prev.milestones.length > 0 ? prev.milestones[0]!.tempId : null,
          priority: null,
          dueOn: null,
        },
      ],
    }));
  };

  const updateTask = (localId: string, patch: Partial<EditableKickoffTask>) => {
    if (isBusy) return;
    draftVersionRef.current += 1;
    setValidationError(null);
    setDraftForm((prev) => ({
      ...prev,
      tasks: prev.tasks.map((task) => (task.localId === localId ? { ...task, ...patch } : task)),
    }));
  };

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submittingRef.current || isBusy) return;
    setSubmitAttempted(true);
    setValidationError(null);

    if (hasInvalidDate(e.currentTarget)) {
      setValidationError(t('errors.invalidDate'));
      e.currentTarget.querySelector<HTMLElement>('input[aria-invalid="true"]')?.focus();
      return;
    }

    const trimmedName = name.trim();
    if (trimmedName.length === 0) {
      setValidationError(t('errors.nameRequired'));
      nameInputRef.current?.focus();
      return;
    }

    const trimmedTargetOn = targetOn.trim();
    if (trimmedTargetOn.length > 0 && !isRealCalendarDate(trimmedTargetOn)) {
      setValidationError(t('errors.invalidDate'));
      return;
    }

    for (const ms of milestones) {
      if (ms.name.trim().length === 0) {
        setValidationError(t('errors.emptyMilestoneName'));
        return;
      }
      if (ms.targetOn.trim().length > 0 && !isRealCalendarDate(ms.targetOn.trim())) {
        setValidationError(t('errors.invalidDate'));
        return;
      }
    }

    if (duplicateMilestoneIds.size > 0) {
      setValidationError(t('errors.duplicateMilestoneName'));
      return;
    }

    for (const task of selectedTasks) {
      if (task.title.trim().length === 0) {
        setValidationError(t('errors.emptyTaskTitle'));
        return;
      }
      if (task.dueOn && !isRealCalendarDate(task.dueOn.trim())) {
        setValidationError(t('errors.invalidDate'));
        return;
      }
    }

    const validMilestoneIds = new Set(milestones.map((ms) => ms.tempId));
    const tz = browserTimeZone();
    const trimmedDescription = description.trim();
    const payload: ProjectKickoffConfirmInput = {
      noteId: note.id,
      source,
      name: trimmedName.slice(0, PROJECT_NAME_MAX),
      description: trimmedDescription.length > 0 ? trimmedDescription.slice(0, PROJECT_DESCRIPTION_MAX) : null,
      visibility,
      targetOn: trimmedTargetOn.length > 0 ? trimmedTargetOn : null,
      milestones: milestones.map((ms) => ({
        tempId: ms.tempId,
        name: ms.name.trim().normalize('NFC').slice(0, PROJECT_MILESTONE_NAME_MAX),
        targetOn: ms.targetOn.trim() || null,
      })),
      tasks: selectedTasks.map((task) => ({
        title: task.title.trim().slice(0, PROJECT_TASK_TITLE_MAX),
        milestoneTempId: task.milestoneTempId && validMilestoneIds.has(task.milestoneTempId) ? task.milestoneTempId : null,
        priority: task.priority,
        due: task.dueOn ? taskDueFromDay(task.dueOn.trim(), tz) : null,
      })),
      linkSourceNote: canLinkSourceNote ? linkSourceNote : false,
    };

    const keyState = resolveKickoffIdempotencyKey(confirmKeyRef.current, JSON.stringify(payload));
    confirmKeyRef.current = keyState;
    submittingRef.current = true;
    confirmMutation.mutate({
      sessionId: activeSessionRef.current,
      payload,
      idempotencyKey: keyState.key,
      embedEnabled: editable && embedInNote,
    });
  };

  const handleDialogOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && confirmMutation.isPending) return;
    onOpenChange(nextOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        closeLabel={tCommon('close')}
        data-testid="note-project-kickoff-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDescription')}</DialogDescription>
        </DialogHeader>

        <form noValidate onSubmit={handleSubmit} className="min-w-0 space-y-4 text-sm">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <AiActionButton
                type="button"
                size="sm"
                variant="outline"
                loading={isRefining}
                blockedReason={blockedText}
                {...(fallbackBannerMessage !== null ? { blockedReasonId: fallbackBannerId } : {})}
                disabled={confirmMutation.isPending}
                onClick={() => void handleRefineWithVy()}
                className="gap-1.5 max-md:min-h-11"
                data-testid="note-kickoff-refine-btn"
              >
                <ProjectIcon name="sparkles" className="size-3.5" />
                <span>{isRefining ? t('refining') : t('refineWithVy')}</span>
              </AiActionButton>
            </div>

            {fallbackBannerMessage !== null && (
              <div
                id={fallbackBannerId}
                role="status"
                data-testid="note-kickoff-fallback-banner"
                className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
              >
                {fallbackBannerMessage}
              </div>
            )}

            {refineError !== null && <ErrorText>{refineError}</ErrorText>}
          </div>

          <ProposalSurface
            proposed={source === 'ai'}
            className="min-w-0 space-y-4"
            data-testid="note-kickoff-proposal-surface"
            data-source={source}
          >
            <CoworkerAttribution
              coworker="gm"
              title={source === 'ai' ? t('proposalTitleAi') : t('proposalTitleDeterministic')}
              badgeLabel={source === 'ai' ? t('aiBadge') : t('deterministicBadge')}
              badgeVariant={source === 'ai' ? 'proposal' : 'secondary'}
              tag={source === 'ai' ? 'ai' : null}
              source={source === 'ai' ? t('proposalSourceAi') : t('proposalSourceDeterministic')}
              labelTestId="note-kickoff-coworker-label"
              badgeTestId="note-kickoff-source-badge"
              sourceTestId="note-kickoff-source-desc"
            />

            <div className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-name`} className="text-xs font-medium text-foreground">
                  {t('nameLabel')}
                </Label>
                <Input
                  ref={nameInputRef}
                  id={`${idPrefix}-name`}
                  value={name}
                  maxLength={PROJECT_NAME_MAX}
                  required
                  disabled={isBusy}
                  placeholder={t('namePlaceholder')}
                  aria-invalid={(submitAttempted && name.trim().length === 0) || undefined}
                  onChange={(e) => {
                    draftVersionRef.current += 1;
                    setDraftForm((prev) => ({ ...prev, name: e.target.value }));
                    setValidationError(null);
                  }}
                  className="max-md:min-h-11"
                  data-testid="note-kickoff-name-input"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-description`} className="text-xs font-medium text-foreground">
                  {t('descriptionLabel')}
                </Label>
                <Textarea
                  id={`${idPrefix}-description`}
                  value={description}
                  maxLength={PROJECT_DESCRIPTION_MAX}
                  rows={2}
                  disabled={isBusy}
                  placeholder={t('descriptionPlaceholder')}
                  onChange={(e) => {
                    draftVersionRef.current += 1;
                    setDraftForm((prev) => ({ ...prev, description: e.target.value }));
                    setValidationError(null);
                  }}
                  data-testid="note-kickoff-description-input"
                />
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="min-w-0 space-y-1.5">
                  <Label htmlFor={`${idPrefix}-visibility`} className="text-xs font-medium text-foreground">
                    {t('visibilityLabel')}
                  </Label>
                  <NativeSelect
                    id={`${idPrefix}-visibility`}
                    value={visibility}
                    disabled={isBusy}
                    onChange={(e) => {
                      draftVersionRef.current += 1;
                      setVisibility(e.target.value === 'private' ? 'private' : 'org');
                      setValidationError(null);
                    }}
                    className="w-full max-md:min-h-11"
                    data-testid="note-kickoff-visibility-select"
                  >
                    <NativeSelectOption value="org">{t('visibilityOrg')}</NativeSelectOption>
                    <NativeSelectOption value="private">{t('visibilityPrivate')}</NativeSelectOption>
                  </NativeSelect>
                </div>

                <div className="min-w-0 space-y-1.5">
                  <Label htmlFor={`${idPrefix}-target-on`} className="text-xs font-medium text-foreground">
                    {t('targetOnLabel')}
                  </Label>
                  <DateInput
                    id={`${idPrefix}-target-on`}
                    value={targetOn}
                    disabled={isBusy}
                    onChange={(next) => {
                      draftVersionRef.current += 1;
                      setDraftForm((prev) => ({ ...prev, targetOn: next }));
                      setValidationError(null);
                    }}
                    inputClassName="max-md:min-h-11"
                    data-testid="note-kickoff-target-on-input"
                  />
                </div>
              </div>

              {showPrivacyWarning && (
                <Alert
                  className="border-warning/40 bg-warning/10 text-foreground"
                  data-testid="note-kickoff-privacy-warning"
                >
                  <ProjectIcon name="alertTriangle" className="text-warning" />
                  <AlertTitle className="text-xs font-semibold">{t('privacyWarningTitle')}</AlertTitle>
                  <AlertDescription className="text-xs text-foreground">
                    {t('privacyWarningDescription')}
                  </AlertDescription>
                </Alert>
              )}
            </div>

            <div className="space-y-2 border-t border-border/70 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-foreground">
                  {t('milestonesHeading', { count: milestones.length })}
                </h3>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={milestones.length >= NOTE_KICKOFF_LIMITS.maxMilestonesConfirm || isBusy}
                  onClick={addMilestone}
                  className="gap-1 max-md:min-h-11"
                  data-testid="note-kickoff-add-milestone-btn"
                >
                  <ProjectIcon name="plus" className="size-3.5" />
                  <span>{t('addMilestone')}</span>
                </Button>
              </div>

              {milestones.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border px-3 py-2.5 text-xs text-muted-foreground">
                  {t('noMilestonesHint')}
                </p>
              ) : (
                <ul className="space-y-2" data-testid="note-kickoff-milestone-list">
                  {milestones.map((ms, idx) => {
                    const isDup = duplicateMilestoneIds.has(ms.tempId);
                    const isEmpty = submitAttempted && ms.name.trim().length === 0;
                    return (
                      <li
                        key={ms.tempId}
                        data-testid={`note-kickoff-milestone-row-${idx}`}
                        className="flex flex-col gap-2 rounded-lg border border-border bg-background p-2.5 sm:flex-row sm:items-center"
                      >
                        <Input
                          value={ms.name}
                          maxLength={PROJECT_MILESTONE_NAME_MAX}
                          disabled={isBusy}
                          placeholder={t('milestoneNamePlaceholder')}
                          aria-label={t('milestoneNameLabel', { n: String(idx + 1) })}
                          aria-invalid={isDup || isEmpty || undefined}
                          onChange={(e) => updateMilestone(ms.tempId, { name: e.target.value })}
                          className="min-w-0 flex-1 max-md:min-h-11"
                          data-testid={`note-kickoff-milestone-name-${idx}`}
                        />
                        <div className="flex items-center gap-2">
                          <DateInput
                            value={ms.targetOn}
                            disabled={isBusy}
                            aria-label={t('milestoneDateLabel', { n: String(idx + 1) })}
                            onChange={(next) => updateMilestone(ms.tempId, { targetOn: next })}
                            className="min-w-0 flex-1 sm:w-40 sm:flex-none"
                            inputClassName="max-md:min-h-11"
                            data-testid={`note-kickoff-milestone-date-${idx}`}
                          />
                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            disabled={isBusy}
                            aria-label={t('removeMilestoneAria', { n: String(idx + 1) })}
                            onClick={() => removeMilestone(ms.tempId)}
                            className="shrink-0 max-md:min-h-11 max-md:min-w-11"
                            data-testid={`note-kickoff-milestone-remove-${idx}`}
                          >
                            <ProjectIcon name="trash" className="size-4 text-muted-foreground" />
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="space-y-2 border-t border-border/70 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-foreground">
                  {t('tasksHeading', { selected: selectedTasks.length, total: tasks.length })}
                </h3>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={tasks.length >= NOTE_KICKOFF_LIMITS.maxTasks || isBusy}
                  onClick={addTask}
                  className="gap-1 max-md:min-h-11"
                  data-testid="note-kickoff-add-task-btn"
                >
                  <ProjectIcon name="plus" className="size-3.5" />
                  <span>{t('addTask')}</span>
                </Button>
              </div>

              {tasks.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border px-3 py-2.5 text-xs text-muted-foreground">
                  {t('noTasksHint')}
                </p>
              ) : (
                <ul className="space-y-2" data-testid="note-kickoff-task-list">
                  {tasks.map((task, idx) => {
                    const isEmptyTitle = submitAttempted && task.selected && task.title.trim().length === 0;
                    return (
                      <li
                        key={task.localId}
                        data-testid={`note-kickoff-task-row-${idx}`}
                        className="space-y-2 rounded-lg border border-border bg-background p-2.5"
                      >
                        <div className="flex items-center gap-2">
                          <div className="flex shrink-0 items-center justify-center max-md:min-h-11 max-md:min-w-11">
                            <Checkbox
                              checked={task.selected}
                              disabled={isBusy}
                              onCheckedChange={(checked) => updateTask(task.localId, { selected: Boolean(checked) })}
                              aria-label={t('taskIncludeAria', { n: String(idx + 1) })}
                              data-testid={`note-kickoff-task-toggle-${idx}`}
                            />
                          </div>
                          <Input
                            value={task.title}
                            maxLength={PROJECT_TASK_TITLE_MAX}
                            disabled={isBusy}
                            placeholder={t('taskTitlePlaceholder')}
                            aria-label={t('taskTitleAria', { n: String(idx + 1) })}
                            aria-invalid={isEmptyTitle || undefined}
                            onChange={(e) => updateTask(task.localId, { title: e.target.value })}
                            className="min-w-0 flex-1 max-md:min-h-11"
                            data-testid={`note-kickoff-task-title-${idx}`}
                          />
                        </div>

                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 sm:pl-6">
                          <NativeSelect
                            value={task.milestoneTempId ?? ''}
                            disabled={isBusy}
                            aria-label={t('taskMilestoneAria', { n: String(idx + 1) })}
                            onChange={(e) =>
                              updateTask(task.localId, { milestoneTempId: e.target.value || null })
                            }
                            className="w-full max-md:min-h-11"
                            data-testid={`note-kickoff-task-milestone-${idx}`}
                          >
                            <NativeSelectOption value="">{t('noMilestoneOption')}</NativeSelectOption>
                            {milestones.map((ms) => (
                              <NativeSelectOption key={ms.tempId} value={ms.tempId}>
                                {ms.name.trim() || t('unnamedMilestone')}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>

                          <NativeSelect
                            value={task.priority ?? ''}
                            disabled={isBusy}
                            aria-label={t('taskPriorityAria', { n: String(idx + 1) })}
                            onChange={(e) => {
                              const val = e.target.value;
                              updateTask(task.localId, {
                                priority: (PROJECT_KICKOFF_TASK_PRIORITIES as readonly string[]).includes(val)
                                  ? (val as ProjectKickoffTaskPriority)
                                  : null,
                              });
                            }}
                            className="w-full max-md:min-h-11"
                            data-testid={`note-kickoff-task-priority-${idx}`}
                          >
                            <NativeSelectOption value="">{t('noPriorityOption')}</NativeSelectOption>
                            {PROJECT_KICKOFF_TASK_PRIORITIES.map((priority) => (
                              <NativeSelectOption key={priority} value={priority}>
                                {tProjects(`softwareMeta.priorities.${priority}`)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>

                          <DateInput
                            value={task.dueOn ?? ''}
                            disabled={isBusy}
                            aria-label={t('taskDueOnAria', { n: String(idx + 1) })}
                            onChange={(next) => updateTask(task.localId, { dueOn: next || null })}
                            className="w-full min-w-0"
                            inputClassName="max-md:min-h-11"
                            data-testid={`note-kickoff-task-due-${idx}`}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </ProposalSurface>

          <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3 text-xs">
            <label
              data-testid="note-kickoff-link-note-row"
              className="flex min-h-9 cursor-pointer items-center gap-2.5 max-md:min-h-11"
            >
              <Checkbox
                checked={canLinkSourceNote ? linkSourceNote : false}
                disabled={!canLinkSourceNote || isBusy}
                onCheckedChange={(checked) => {
                  if (isBusy) return;
                  draftVersionRef.current += 1;
                  setLinkSourceNote(Boolean(checked));
                }}
                data-testid="note-kickoff-link-note-checkbox"
              />
              <span className="font-medium text-foreground">{t('linkSourceNoteLabel')}</span>
            </label>
            {!note.mine && (
              <p className="pl-6 text-xs text-muted-foreground" data-testid="note-kickoff-link-author-only-hint">
                {t('linkSourceNoteAuthorOnlyHint')}
              </p>
            )}

            {editable && (
              <label
                data-testid="note-kickoff-embed-row"
                className="flex min-h-9 cursor-pointer items-center gap-2.5 max-md:min-h-11"
              >
                <Checkbox
                  checked={embedInNote}
                  disabled={isBusy}
                  onCheckedChange={(checked) => {
                    if (isBusy) return;
                    draftVersionRef.current += 1;
                    setEmbedInNote(Boolean(checked));
                  }}
                  data-testid="note-kickoff-embed-checkbox"
                />
                <span className="font-medium text-foreground">{t('embedInNoteLabel')}</span>
              </label>
            )}
          </div>

          {validationError !== null && (
            <div data-testid="note-kickoff-validation-error">
              <ErrorText>{validationError}</ErrorText>
            </div>
          )}
          {confirmMutation.error ? (
            <div data-testid="note-kickoff-confirm-error">
              <ErrorText>{errorMessage(confirmMutation.error)}</ErrorText>
            </div>
          ) : null}

          <DialogFooter className="gap-2 sm:justify-end">
            <Button
              type="button"
              variant="outline"
              disabled={confirmMutation.isPending}
              onClick={() => onOpenChange(false)}
              className="max-md:min-h-11"
              data-testid="note-kickoff-cancel-btn"
            >
              {t('cancel')}
            </Button>
            <Button
              type="submit"
              loading={confirmMutation.isPending}
              disabled={isBusy}
              className="max-md:min-h-11"
              data-testid="note-kickoff-confirm-btn"
            >
              {confirmMutation.isPending ? t('confirming') : t('confirmButton')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
