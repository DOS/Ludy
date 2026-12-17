// SPDX-License-Identifier: AGPL-3.0-only
// 1-click approve-all Dy Action Bundle card for Deal Sheet, Contact Attention, and Inbox header (#9314).
// Renders pending ludy_crm.dy_action_bundle cards uniformly whether staged by Ludy's built-in generator or an
// external MCP coworker (ludy_propose_bundle). Strictly preserves human-in-the-loop approval:
//   - "Duyet tat ca" applies selected CRM updates/tasks and loads reply drafts into the composer (NEVER auto-sending).
//   - Inline editing captures bounded, non-PII style hints on approve.
//   - ZERO "Hoi Dy" buttons or separate coworker chat drawers (Vy remains the sole conversational interface).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useId, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import type {
  DyBundleApproveInput,
  DyBundleApproveOutput,
  DyBundleEdits,
  DyBundleItemKind,
  DyBundleListOutput,
  DyBundleView,
  DyReplyDraftItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { Textarea } from '@ludy/ui/components/textarea';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { RepStyleSetting } from './rep-style-setting.tsx';
import { ErrorText, Field } from './ui.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { installedModules } from '../lib/org-modules.ts';
import { putReplyHandoff } from '../lib/reply-handoff.ts';

function availableItemKinds(bundle: DyBundleView): DyBundleItemKind[] {
  const kinds: DyBundleItemKind[] = [];
  if (bundle.items.dealNote !== null) kinds.push('deal_note');
  if (bundle.items.replyDraft !== null) kinds.push('reply_draft');
  if (bundle.items.proposedTask !== null) kinds.push('proposed_task');
  return kinds;
}

export interface DyActionBundleCardProps {
  bundle: DyBundleView;
  canEdit: boolean;
  /** Compact header presentation inside Inbox or Contact Attention. */
  compact?: boolean;
  isApproving?: boolean;
  isDismissing?: boolean;
  errorText?: string | null;
  onApprove: (input: DyBundleApproveInput) => void;
  onDismiss: (bundleId: string) => void;
}

export function DyActionBundleCard({
  bundle,
  canEdit,
  compact = false,
  isApproving = false,
  isDismissing = false,
  errorText = null,
  onApprove,
  onDismiss,
}: DyActionBundleCardProps) {
  const t = useTranslations('deals.dyBundle');
  const coworkers = useCoworkerNames();
  const available = useMemo(() => availableItemKinds(bundle), [bundle]);
  const [selected, setSelected] = useState<Set<DyBundleItemKind>>(() => new Set(available));
  const [editing, setEditing] = useState(false);

  // Editable draft fields initialized from the staged bundle.
  const [noteSummary, setNoteSummary] = useState(() => bundle.items.dealNote?.summary ?? '');
  const [noteNextStep, setNoteNextStep] = useState(() => bundle.items.dealNote?.nextStep ?? '');
  const [noteDueOn, setNoteDueOn] = useState(() => bundle.items.dealNote?.dueOn ?? '');
  const [replySubject, setReplySubject] = useState(() => bundle.items.replyDraft?.subject ?? '');
  const [replyBody, setReplyBody] = useState(() => bundle.items.replyDraft?.body ?? '');
  const [taskTitle, setTaskTitle] = useState(() => bundle.items.proposedTask?.title ?? '');
  const [taskDescription, setTaskDescription] = useState(() => bundle.items.proposedTask?.description ?? '');
  const [taskDueOn, setTaskDueOn] = useState(() => bundle.items.proposedTask?.dueOn ?? '');

  const noteCheckId = useId();
  const replyCheckId = useId();
  const taskCheckId = useId();
  const editRegionId = useId();

  const busy = isApproving || isDismissing;
  const selectedList = available.filter((k) => selected.has(k));
  const allSelected = selectedList.length === available.length && available.length > 0;

  const toggleItem = (kind: DyBundleItemKind, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(kind);
      else next.delete(kind);
      return next;
    });
  };

  const buildApproveInput = (): DyBundleApproveInput => {
    const edits: DyBundleEdits = {};
    if (selected.has('deal_note') && bundle.items.dealNote) {
      const summary = noteSummary.trim();
      const nextStep = noteNextStep.trim() || null;
      const dueOn = noteDueOn.trim() || null;
      if (
        summary !== bundle.items.dealNote.summary ||
        nextStep !== bundle.items.dealNote.nextStep ||
        dueOn !== bundle.items.dealNote.dueOn
      ) {
        edits.dealNote = {
          summary: summary || bundle.items.dealNote.summary,
          nextStep,
          dueOn,
        };
      }
    }
    if (selected.has('reply_draft') && bundle.items.replyDraft) {
      const subject = replySubject.trim() || null;
      const body = replyBody.trim();
      if (subject !== bundle.items.replyDraft.subject || body !== bundle.items.replyDraft.body) {
        edits.replyDraft = {
          subject,
          body: body || bundle.items.replyDraft.body,
          conversationId: bundle.items.replyDraft.conversationId,
        };
      }
    }
    if (selected.has('proposed_task') && bundle.items.proposedTask) {
      const title = taskTitle.trim();
      const description = taskDescription.trim() || null;
      const dueOn = taskDueOn.trim() || null;
      if (
        title !== bundle.items.proposedTask.title ||
        description !== bundle.items.proposedTask.description ||
        dueOn !== bundle.items.proposedTask.dueOn
      ) {
        edits.proposedTask = {
          title: title || bundle.items.proposedTask.title,
          description,
          dueOn,
        };
      }
    }
    const hasEdits = Object.keys(edits).length > 0;
    return {
      bundleId: bundle.id,
      ...(allSelected ? {} : { applyItems: selectedList }),
      ...(hasEdits ? { edits } : {}),
    };
  };

  const sourceBadge =
    bundle.sourceKind === 'meeting_published' ? t('sourceMeeting') : t('sourceInbound');

  return (
    <ProposalSurface
      as="article"
      proposed
      className={compact ? 'space-y-3 p-3' : 'space-y-3 p-4'}
      aria-label={t('cardLabel', { sales: coworkers.sales })}
      data-testid={`dy-bundle-card-${bundle.id}`}
      data-dy-bundle-origin={bundle.origin}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <CoworkerAttribution
          coworker="sales"
          badgeLabel={t('pendingBadge')}
          source={compact ? bundle.dealTitle : undefined}
          aside={
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="secondary" className="text-xs">
                {sourceBadge}
              </Badge>
              {bundle.origin === 'mcp' && (
                <Badge variant="outline" className="text-xs" data-testid="dy-bundle-mcp-badge">
                  {t('originExternal')}
                </Badge>
              )}
              <InfoPopover label={t('safetyInfoLabel')} title={t('safetyInfoTitle')}>
                <p>{t('safetyInfoBody', { sales: coworkers.sales })}</p>
              </InfoPopover>
            </div>
          }
        />
      </div>

      <ul className="space-y-2.5" aria-label={t('itemsListLabel')}>
        {bundle.items.dealNote && (
          <li
            className="rounded-lg border border-border/80 bg-card/80 p-2.5"
            data-testid="dy-bundle-item-deal-note"
          >
            <div className="flex items-start gap-2.5">
              <Checkbox
                id={noteCheckId}
                checked={selected.has('deal_note')}
                disabled={!canEdit || busy}
                onCheckedChange={(checked) => toggleItem('deal_note', checked === true)}
                aria-label={t('itemDealNote')}
                className="mt-0.5"
                data-testid="dy-bundle-check-deal-note"
              />
              <div className="min-w-0 flex-1 space-y-1">
                <label
                  htmlFor={noteCheckId}
                  className="block cursor-pointer text-xs font-semibold text-foreground"
                >
                  {t('itemDealNote')}
                </label>
                {editing && selected.has('deal_note') ? (
                  <div className="space-y-2 pt-1">
                    <Field label={t('noteSummaryLabel')}>
                      {(c) => (
                        <Textarea
                          {...c}
                          value={noteSummary}
                          maxLength={1000}
                          disabled={busy}
                          onChange={(e) => setNoteSummary(e.target.value)}
                          data-testid="dy-bundle-edit-note-summary"
                        />
                      )}
                    </Field>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Field label={t('noteNextStepLabel')}>
                        {(c) => (
                          <Input
                            {...c}
                            value={noteNextStep}
                            maxLength={300}
                            disabled={busy}
                            onChange={(e) => setNoteNextStep(e.target.value)}
                            data-testid="dy-bundle-edit-note-next-step"
                          />
                        )}
                      </Field>
                      <Field label={t('dueOnLabel')}>
                        {(c) => (
                          <Input
                            {...c}
                            type="date"
                            value={noteDueOn}
                            disabled={busy}
                            onChange={(e) => setNoteDueOn(e.target.value)}
                            data-testid="dy-bundle-edit-note-due"
                          />
                        )}
                      </Field>
                    </div>
                  </div>
                ) : (
                  <>
                    <p className="text-sm text-foreground">{noteSummary}</p>
                    {noteNextStep && (
                      <p className="text-xs text-muted-foreground">
                        {t('nextStepPrefix')}: {noteNextStep}
                        {noteDueOn ? ` (${noteDueOn})` : ''}
                      </p>
                    )}
                  </>
                )}
              </div>
            </div>
          </li>
        )}

        {bundle.items.replyDraft && (
          <li
            className="rounded-lg border border-border/80 bg-card/80 p-2.5"
            data-testid="dy-bundle-item-reply-draft"
          >
            <div className="flex items-start gap-2.5">
              <Checkbox
                id={replyCheckId}
                checked={selected.has('reply_draft')}
                disabled={!canEdit || busy}
                onCheckedChange={(checked) => toggleItem('reply_draft', checked === true)}
                aria-label={t('itemReplyDraft')}
                className="mt-0.5"
                data-testid="dy-bundle-check-reply-draft"
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <label
                    htmlFor={replyCheckId}
                    className="cursor-pointer text-xs font-semibold text-foreground"
                  >
                    {t('itemReplyDraft')}
                  </label>
                  <Badge variant="outline" className="text-xs">
                    {t('composerOnlyBadge')}
                  </Badge>
                </div>
                {editing && selected.has('reply_draft') ? (
                  <div className="space-y-2 pt-1">
                    {bundle.items.replyDraft.subject !== null && (
                      <Field label={t('replySubjectLabel')}>
                        {(c) => (
                          <Input
                            {...c}
                            value={replySubject}
                            maxLength={300}
                            disabled={busy}
                            onChange={(e) => setReplySubject(e.target.value)}
                            data-testid="dy-bundle-edit-reply-subject"
                          />
                        )}
                      </Field>
                    )}
                    <Field label={t('replyBodyLabel')}>
                      {(c) => (
                        <Textarea
                          {...c}
                          value={replyBody}
                          maxLength={4000}
                          disabled={busy}
                          onChange={(e) => setReplyBody(e.target.value)}
                          data-testid="dy-bundle-edit-reply-body"
                        />
                      )}
                    </Field>
                  </div>
                ) : (
                  <>
                    {replySubject && (
                      <p className="text-xs font-medium text-muted-foreground">
                        {t('subjectPrefix')}: {replySubject}
                      </p>
                    )}
                    <p className="whitespace-pre-line text-sm text-foreground">{replyBody}</p>
                  </>
                )}
              </div>
            </div>
          </li>
        )}

        {bundle.items.proposedTask && (
          <li
            className="rounded-lg border border-border/80 bg-card/80 p-2.5"
            data-testid="dy-bundle-item-proposed-task"
          >
            <div className="flex items-start gap-2.5">
              <Checkbox
                id={taskCheckId}
                checked={selected.has('proposed_task')}
                disabled={!canEdit || busy}
                onCheckedChange={(checked) => toggleItem('proposed_task', checked === true)}
                aria-label={t('itemProposedTask')}
                className="mt-0.5"
                data-testid="dy-bundle-check-proposed-task"
              />
              <div className="min-w-0 flex-1 space-y-1">
                <label
                  htmlFor={taskCheckId}
                  className="block cursor-pointer text-xs font-semibold text-foreground"
                >
                  {t('itemProposedTask')}
                </label>
                {editing && selected.has('proposed_task') ? (
                  <div className="space-y-2 pt-1">
                    <Field label={t('taskTitleLabel')}>
                      {(c) => (
                        <Input
                          {...c}
                          value={taskTitle}
                          maxLength={300}
                          disabled={busy}
                          onChange={(e) => setTaskTitle(e.target.value)}
                          data-testid="dy-bundle-edit-task-title"
                        />
                      )}
                    </Field>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Field label={t('taskDescriptionLabel')}>
                        {(c) => (
                          <Input
                            {...c}
                            value={taskDescription}
                            maxLength={1000}
                            disabled={busy}
                            onChange={(e) => setTaskDescription(e.target.value)}
                            data-testid="dy-bundle-edit-task-description"
                          />
                        )}
                      </Field>
                      <Field label={t('dueOnLabel')}>
                        {(c) => (
                          <Input
                            {...c}
                            type="date"
                            value={taskDueOn}
                            disabled={busy}
                            onChange={(e) => setTaskDueOn(e.target.value)}
                            data-testid="dy-bundle-edit-task-due"
                          />
                        )}
                      </Field>
                    </div>
                  </div>
                ) : (
                  <>
                    <p className="text-sm font-medium text-foreground">
                      {taskTitle}
                      {taskDueOn ? ` · ${taskDueOn}` : ''}
                    </p>
                    {taskDescription && <p className="text-xs text-muted-foreground">{taskDescription}</p>}
                  </>
                )}
              </div>
            </div>
          </li>
        )}
      </ul>

      {canEdit ? (
        <div id={editRegionId} className="flex flex-wrap items-center gap-2 pt-0.5">
          <Button
            type="button"
            size="sm"
            className="max-md:min-h-11"
            disabled={selectedList.length === 0 || busy}
            loading={isApproving}
            onClick={() => onApprove(buildApproveInput())}
            data-testid="dy-bundle-approve"
          >
            {allSelected
              ? t('approveAll')
              : t('approveSelected', { count: String(selectedList.length) })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            aria-expanded={editing}
            aria-controls={editRegionId}
            disabled={selectedList.length === 0 || busy}
            onClick={() => setEditing((v) => !v)}
            data-testid="dy-bundle-edit-toggle"
          >
            {editing ? t('doneEditing') : t('editBeforeApprove')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            disabled={busy}
            loading={isDismissing}
            onClick={() => onDismiss(bundle.id)}
            data-testid="dy-bundle-dismiss"
          >
            {t('dismiss')}
          </Button>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground" data-testid="dy-bundle-readonly">
          {t('readOnlyHint')}
        </p>
      )}

      {errorText && <ErrorText>{errorText}</ErrorText>}
    </ProposalSurface>
  );
}

export interface DyActionBundleSectionProps {
  dealId?: string;
  conversationId?: string;
  partyId?: string;
  canEdit: boolean;
  compact?: boolean;
  /** Invoked when approving a bundle returns a reply draft inside an open Inbox thread (inserts into composer, NEVER auto-sends). */
  onReplyDraftReady?: (draft: DyReplyDraftItem) => void;
}

export function DyActionBundleSection({
  dealId,
  conversationId,
  partyId,
  canEdit,
  compact = false,
  onReplyDraftReady,
}: DyActionBundleSectionProps) {
  const t = useTranslations('deals.dyBundle');
  const coworkers = useCoworkerNames();
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const navigate = useNavigate();
  const crmInstalled = installedModules().includes('crm');

  const queryInput = useMemo(
    () => ({
      ...(dealId ? { dealId } : {}),
      ...(conversationId ? { conversationId } : {}),
      ...(partyId ? { partyId } : {}),
      status: 'pending' as const,
      limit: compact ? 3 : 5,
    }),
    [dealId, conversationId, partyId, compact],
  );
  const queryKey = orpc.crm.dyBundles.list.queryKey({ input: queryInput });

  const list = useQuery({
    ...orpc.crm.dyBundles.list.queryOptions({ input: queryInput }),
    enabled: crmInstalled && Boolean(dealId || conversationId || partyId),
    staleTime: 15_000,
  });

  const [busyApproveId, setBusyApproveId] = useState<string | null>(null);
  const [busyDismissId, setBusyDismissId] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<{
    message: string;
    handoffConversationId?: string | null;
  } | null>(null);
  const [cardError, setCardError] = useState<string | null>(null);

  const invalidateAfterDecision = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.dyBundles.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.nextSteps.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.tasks.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.repStyle.get.key() });
  };

  const approve = useMutation(
    orpc.crm.dyBundles.approve.mutationOptions({
      onMutate: async (variables) => {
        setCardError(null);
        setStatusBanner(null);
        setBusyApproveId(variables.bundleId);
        await queryClient.cancelQueries({ queryKey });
        const previous = queryClient.getQueryData<DyBundleListOutput>(queryKey);
        if (previous) {
          queryClient.setQueryData<DyBundleListOutput>(queryKey, {
            bundles: previous.bundles.filter((b) => b.id !== variables.bundleId),
          });
        }
        return { previous };
      },
      onError: (err, _variables, context) => {
        if (context?.previous) {
          queryClient.setQueryData(queryKey, context.previous);
        }
        setCardError(errorMessage(err));
      },
      onSuccess: (result: DyBundleApproveOutput) => {
        if (result.replyDraft) {
          if (onReplyDraftReady) {
            onReplyDraftReady(result.replyDraft);
            setStatusBanner({ message: t('approvedDraftInserted') });
          } else if (result.replyDraft.conversationId) {
            const stored = putReplyHandoff(result.replyDraft.conversationId, result.replyDraft.body);
            setStatusBanner({
              message: stored ? t('approvedDraftReadyForInbox') : t('approvedApplied'),
              handoffConversationId: stored ? result.replyDraft.conversationId : null,
            });
          } else {
            setStatusBanner({ message: t('approvedApplied') });
          }
        } else {
          setStatusBanner({ message: t('approvedApplied') });
        }
      },
      onSettled: () => {
        setBusyApproveId(null);
        invalidateAfterDecision();
      },
    }),
  );

  const dismiss = useMutation(
    orpc.crm.dyBundles.dismiss.mutationOptions({
      onMutate: async (variables) => {
        setCardError(null);
        setStatusBanner(null);
        setBusyDismissId(variables.bundleId);
        await queryClient.cancelQueries({ queryKey });
        const previous = queryClient.getQueryData<DyBundleListOutput>(queryKey);
        if (previous) {
          queryClient.setQueryData<DyBundleListOutput>(queryKey, {
            bundles: previous.bundles.filter((b) => b.id !== variables.bundleId),
          });
        }
        return { previous };
      },
      onError: (err, _variables, context) => {
        if (context?.previous) {
          queryClient.setQueryData(queryKey, context.previous);
        }
        setCardError(errorMessage(err));
      },
      onSuccess: () => {
        setStatusBanner({ message: t('dismissedStatus') });
      },
      onSettled: () => {
        setBusyDismissId(null);
        invalidateAfterDecision();
      },
    }),
  );

  const bundles = list.data?.bundles ?? [];
  if (!crmInstalled || (bundles.length === 0 && !statusBanner && !cardError)) {
    return null;
  }

  return (
    <section
      className="space-y-2.5"
      aria-label={t('sectionLabel', { sales: coworkers.sales })}
      data-testid="dy-bundle-section"
    >
      {statusBanner && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
          data-testid="dy-bundle-status"
        >
          <span>{statusBanner.message}</span>
          {statusBanner.handoffConversationId && slug && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              onClick={() =>
                void navigate({
                  to: '/$slug/social/inbox',
                  params: { slug },
                  search: { c: statusBanner.handoffConversationId! },
                })
              }
              data-testid="dy-bundle-open-inbox"
            >
              {t('openInboxToSend')}
            </Button>
          )}
        </div>
      )}

      {bundles.map((bundle) => (
        <DyActionBundleCard
          key={bundle.id}
          bundle={bundle}
          canEdit={canEdit}
          compact={compact}
          isApproving={busyApproveId === bundle.id}
          isDismissing={busyDismissId === bundle.id}
          errorText={cardError}
          onApprove={(input) => approve.mutate(input)}
          onDismiss={(bundleId) => dismiss.mutate({ bundleId })}
        />
      ))}

      {canEdit && bundles.length > 0 && !compact && (
        <DisclosureCard
          title={t('styleDisclosureTitle', { sales: coworkers.sales })}
          summary={t('styleDisclosureSummary')}
          data-testid="dy-bundle-style-disclosure"
        >
          <RepStyleSetting compact />
        </DisclosureCard>
      )}
    </section>
  );
}
