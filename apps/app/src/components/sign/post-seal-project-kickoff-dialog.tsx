// SPDX-License-Identifier: AGPL-3.0-only
// 1-click post-seal contract to Ludy Projects kickoff review dialog (Slice 27, #7830).
// Uses @ludy/ui primitives only; human reviews/edits project name, description, and kickoff tasks
// before explicitly confirming project & task creation via client.projects.create / createTask.
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_DESCRIPTION_MAX,
  PROJECT_NAME_MAX,
  PROJECT_TASK_TITLE_MAX,
  type SignEnvelopeObligationRecordContract,
  type SignPostSealDraftResult,
  type SignPricingTableComputed,
} from '@ludy/kernel-contract';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import {
  SIGN_PROJECT_KICKOFF_MAX_TASKS,
  applyVyProjectKickoffSuggestion,
  buildDeterministicProjectKickoffDraft,
  buildProjectCreatePayload,
  buildProjectTaskCreatePayloads,
  type SignProjectKickoffDraft,
  type SignProjectKickoffTaskDraft,
} from '../../lib/sign-project-kickoff.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export interface PostSealProjectKickoffCreated {
  projectId: string;
  projectName: string;
  taskCount: number;
}

export interface PostSealProjectKickoffDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  envelope: {
    id: string;
    title: string;
    certificateCode?: string | null;
    completedAt?: string | null;
    createdAt: string;
  };
  buyerName: string | null;
  obligation: SignEnvelopeObligationRecordContract | null;
  pricingTable: SignPricingTableComputed | null;
  depositDueDays: number | null;
  canEdit: boolean;
  aiDraft: SignPostSealDraftResult | null;
  vyPending: boolean;
  idempotencyEpoch?: string | null | undefined;
  onRequestVyDraft: () => void;
  onBeforeCreateProject?: (() => Promise<boolean>) | undefined;
  onProjectRecorded?: ((projectId: string) => Promise<void>) | undefined;
  onProjectCreated: (created: PostSealProjectKickoffCreated) => void;
}

export function PostSealProjectKickoffDialog({
  open,
  onOpenChange,
  slug,
  envelope,
  buyerName,
  obligation,
  pricingTable,
  depositDueDays,
  canEdit,
  aiDraft,
  vyPending,
  idempotencyEpoch,
  onRequestVyDraft,
  onBeforeCreateProject,
  onProjectRecorded,
  onProjectCreated,
}: PostSealProjectKickoffDialogProps) {
  const t = useTranslations('sign.postSealBridge');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const aiAvailability = useAiAvailability('sign', { enabled: open });

  const deterministicDraft = useMemo(
    () =>
      buildDeterministicProjectKickoffDraft({
        envelope,
        buyerName,
        obligation,
        pricingTable,
        depositDueDays,
        locale,
      }),
    [envelope, buyerName, obligation, pricingTable, depositDueDays, locale],
  );

  const [draft, setDraft] = useState<SignProjectKickoffDraft>(deterministicDraft);
  const [appliedVyDraftRef, setAppliedVyDraftRef] = useState<SignPostSealDraftResult | null>(null);
  const [vyApplied, setVyApplied] = useState(false);
  const sharedAttemptNonce = idempotencyEpoch ? `epoch:${idempotencyEpoch}` : 'epoch:initial';
  const [partialProjectId, setPartialProjectId] = useState<string | null>(null);
  const attemptNonceRef = useRef<string>(sharedAttemptNonce);
  const createdTaskKeysRef = useRef<Set<string>>(new Set());
  const nextCustomIdRef = useRef(1);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      if (!partialProjectId) {
        setDraft(deterministicDraft);
        setVyApplied(false);
        setAppliedVyDraftRef(aiDraft);
        attemptNonceRef.current = sharedAttemptNonce;
        createdTaskKeysRef.current = new Set();
      }
    }
    wasOpenRef.current = open;
  }, [open, deterministicDraft, aiDraft, partialProjectId, sharedAttemptNonce]);

  useEffect(() => {
    if (!open || !aiDraft || aiDraft === appliedVyDraftRef) return;
    if (aiDraft.projectKickoff) {
      setDraft((prev) => applyVyProjectKickoffSuggestion(prev, aiDraft.projectKickoff!));
      setVyApplied(true);
    }
    setAppliedVyDraftRef(aiDraft);
  }, [open, aiDraft, appliedVyDraftRef]);

  const selectedValidTasks = useMemo(
    () => draft.tasks.filter((task) => task.selected && task.title.trim().length > 0),
    [draft.tasks],
  );

  const createKickoffMutation = useMutation({
    mutationFn: async (): Promise<PostSealProjectKickoffCreated> => {
      const trimmedName = draft.projectName.trim();
      if (!trimmedName) {
        throw new Error(t('projectNameRequiredError'));
      }
      const nonce = attemptNonceRef.current;
      let projectId = partialProjectId;
      if (!projectId) {
        if (onBeforeCreateProject) {
          const allowed = await onBeforeCreateProject();
          if (!allowed) {
            throw new Error(t('persistedProjectCreatedNote'));
          }
        }
        const projectPayload = buildProjectCreatePayload({
          envelopeId: envelope.id,
          attemptNonce: nonce,
          projectName: trimmedName,
          projectDescription: draft.projectDescription,
        });
        const created = await client.projects.create(projectPayload);
        projectId = created.projectId;
        if (onProjectRecorded) {
          await onProjectRecorded(projectId);
        }
        setPartialProjectId(projectId);
      }

      const taskPayloads = buildProjectTaskCreatePayloads({
        envelopeId: envelope.id,
        attemptNonce: nonce,
        projectId,
        tasks: draft.tasks,
      });

      for (const taskPayload of taskPayloads) {
        if (createdTaskKeysRef.current.has(taskPayload.idempotencyKey)) {
          continue;
        }
        await client.projects.createTask(taskPayload);
        createdTaskKeysRef.current.add(taskPayload.idempotencyKey);
      }

      return {
        projectId,
        projectName: trimmedName,
        taskCount: taskPayloads.length,
      };
    },
    onSuccess: (created) => {
      setPartialProjectId(null);
      createdTaskKeysRef.current = new Set();
      toast(t('projectCreatedToast', { count: String(created.taskCount) }));
      void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      onProjectCreated(created);
      onOpenChange(false);
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const updateTask = (taskId: string, patch: Partial<SignProjectKickoffTaskDraft>) => {
    setDraft((prev) => ({
      ...prev,
      tasks: prev.tasks.map((item) => (item.id === taskId ? { ...item, ...patch } : item)),
    }));
  };

  const removeTask = (taskId: string) => {
    setDraft((prev) => ({
      ...prev,
      tasks: prev.tasks.filter((item) => item.id !== taskId),
    }));
  };

  const addCustomTask = () => {
    if (draft.tasks.length >= SIGN_PROJECT_KICKOFF_MAX_TASKS) return;
    const seq = nextCustomIdRef.current;
    nextCustomIdRef.current += 1;
    setDraft((prev) => ({
      ...prev,
      tasks: [
        ...prev.tasks,
        {
          id: `custom-task-${seq}`,
          selected: true,
          title: '',
          description: '',
          dueDate: '',
        },
      ],
    }));
  };

  const canSubmit = canEdit && draft.projectName.trim().length > 0 && !createKickoffMutation.isPending;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[85vh] overflow-y-auto sm:max-w-xl"
        closeLabel={t('projectCancelButton')}
        data-testid="post-seal-project-kickoff-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('projectDialogTitle')}</DialogTitle>
          <DialogDescription>{t('projectDialogSubtitle')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-xs">
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-project-name`} className="text-xs font-medium text-foreground">
              {t('projectNameLabel')}
            </Label>
            <Input
              id={`${idPrefix}-project-name`}
              value={draft.projectName}
              maxLength={PROJECT_NAME_MAX}
              onChange={(e) => setDraft((prev) => ({ ...prev, projectName: e.target.value }))}
              className="min-h-11 text-xs"
              data-testid="post-seal-project-name-input"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-project-desc`} className="text-xs font-medium text-foreground">
              {t('projectDescriptionLabel')}
            </Label>
            <Textarea
              id={`${idPrefix}-project-desc`}
              value={draft.projectDescription}
              maxLength={PROJECT_DESCRIPTION_MAX}
              rows={3}
              onChange={(e) => setDraft((prev) => ({ ...prev, projectDescription: e.target.value }))}
              className="text-xs"
              data-testid="post-seal-project-description-input"
            />
          </div>

          <div className="rounded-md border border-border bg-muted/10 p-2.5 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-medium text-foreground">{t('projectVySectionTitle')}</p>
              <AiActionButton
                type="button"
                size="sm"
                variant="outline"
                aiModule="sign"
                className="min-h-11"
                loading={vyPending}
                onClick={onRequestVyDraft}
                data-testid="post-seal-project-vy-btn"
              >
                {t('projectVySuggestButton')}
              </AiActionButton>
            </div>

            {vyApplied && aiDraft ? (
              <ProposalSurface
                proposed={aiDraft.proposedByAi}
                className="space-y-1 p-2.5"
                data-testid="post-seal-project-vy-surface"
              >
                <CoworkerAttribution
                  coworker="gm"
                  badgeLabel={aiDraft.proposedByAi ? t('proposedBadge') : t('deterministicBadge')}
                  badgeVariant={aiDraft.proposedByAi ? 'proposal' : 'secondary'}
                  tag={aiDraft.proposedByAi ? 'ai' : null}
                />
                <p className="text-muted-foreground">{t('projectVyAppliedNote')}</p>
              </ProposalSurface>
            ) : aiAvailability.status === 'off' ? (
              <p className="text-muted-foreground" data-testid="post-seal-project-ai-off-note">
                {t('projectAiOffDeterministicNote')}
              </p>
            ) : (
              <p className="text-muted-foreground">{t('projectDeterministicNote')}</p>
            )}
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-medium text-foreground">
                {t('projectTasksHeading', { count: String(selectedValidTasks.length) })}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                disabled={draft.tasks.length >= SIGN_PROJECT_KICKOFF_MAX_TASKS}
                onClick={addCustomTask}
                data-testid="post-seal-project-add-task-btn"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                  className="mr-1 size-4 shrink-0"
                >
                  <path d="M12 5v14" />
                  <path d="M5 12h14" />
                </svg>
                {t('projectAddTaskButton')}
              </Button>
            </div>

            {draft.tasks.length === 0 ? (
              <p className="rounded-md border border-border bg-muted/20 p-3 text-muted-foreground">
                {t('projectNoTasksHint')}
              </p>
            ) : (
              <div className="space-y-2" data-testid="post-seal-project-task-list">
                {draft.tasks.map((task, idx) => (
                  <div
                    key={task.id}
                    className="rounded-md border border-border bg-background p-2.5 space-y-2"
                    data-testid={`post-seal-project-task-row-${idx}`}
                  >
                    <div className="flex items-center gap-2">
                      <div className="flex min-h-11 min-w-11 items-center justify-center">
                        <Checkbox
                          id={`${idPrefix}-task-check-${task.id}`}
                          checked={task.selected}
                          onCheckedChange={(checked) => updateTask(task.id, { selected: Boolean(checked) })}
                          aria-label={t('projectTaskToggleAria', { index: String(idx + 1) })}
                          data-testid={`post-seal-project-task-toggle-${idx}`}
                        />
                      </div>
                      <Input
                        value={task.title}
                        maxLength={PROJECT_TASK_TITLE_MAX}
                        placeholder={t('projectTaskTitlePlaceholder')}
                        aria-label={t('projectTaskTitleAria', { index: String(idx + 1) })}
                        onChange={(e) => updateTask(task.id, { title: e.target.value })}
                        className="min-h-11 flex-1 text-xs"
                        data-testid={`post-seal-project-task-title-${idx}`}
                      />
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="min-h-11 min-w-11 shrink-0"
                        aria-label={t('projectRemoveTaskAria', { index: String(idx + 1) })}
                        onClick={() => removeTask(task.id)}
                        data-testid={`post-seal-project-task-remove-${idx}`}
                      >
                        <svg
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.75"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                          className="size-4 shrink-0 text-muted-foreground"
                        >
                          <path d="M3 6h18" />
                          <path d="M8 6V4h8v2" />
                          <path d="M19 6l-1 14H6L5 6" />
                          <path d="M10 11v6" />
                          <path d="M14 11v6" />
                        </svg>
                      </Button>
                    </div>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 pl-0 sm:pl-11">
                      <Input
                        type="date"
                        value={task.dueDate}
                        aria-label={t('projectTaskDueAria', { index: String(idx + 1) })}
                        onChange={(e) => updateTask(task.id, { dueDate: e.target.value })}
                        className="min-h-11 text-xs"
                        data-testid={`post-seal-project-task-due-${idx}`}
                      />
                      <Input
                        value={task.description}
                        maxLength={1000}
                        placeholder={t('projectTaskDescriptionPlaceholder')}
                        aria-label={t('projectTaskDescriptionAria', { index: String(idx + 1) })}
                        onChange={(e) => updateTask(task.id, { description: e.target.value })}
                        className="min-h-11 text-xs"
                        data-testid={`post-seal-project-task-desc-${idx}`}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {partialProjectId && createKickoffMutation.error ? (
            <div className="rounded-md border border-border bg-muted/20 p-2.5 space-y-1">
              <ErrorText>{errorMessage(createKickoffMutation.error)}</ErrorText>
              <Link
                to="/$slug/projects/$id"
                params={{ slug, id: partialProjectId }}
                className="inline-flex min-h-11 items-center font-medium text-link underline"
                data-testid="post-seal-project-partial-link"
              >
                {t('openCreatedProjectLink')}
              </Link>
            </div>
          ) : createKickoffMutation.error ? (
            <ErrorText>{errorMessage(createKickoffMutation.error)}</ErrorText>
          ) : null}
        </div>

        <DialogFooter className="gap-2 sm:justify-end">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
            data-testid="post-seal-project-cancel-btn"
          >
            {t('projectCancelButton')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            disabled={!canSubmit}
            loading={createKickoffMutation.isPending}
            onClick={() => createKickoffMutation.mutate()}
            data-testid="post-seal-project-confirm-create-btn"
          >
            {t('projectConfirmCreateButton')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
