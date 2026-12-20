// SPDX-License-Identifier: AGPL-3.0-only
// Metered @Vy Client Resolution Reply Draft dialog (Wave 35B Slice 3, Refs #10908).
// Opens from both Engage/Email Inbox thread header (<ConversationProjectTaskPill>) and Projects Triage (<ProjectTriagePanel>).
// Supports VI/EN language and polite/concise tone toggles, editable textarea with <AiWrittenBadge> (always tainted),
// 100% deterministic fallback when AI is off/unavailable, and human-in-the-loop composer handoff:
//   - In-thread (when canInsertQuoteLink(kind) is true): dispatches REPLY_INSERT_EVENT into the active reply box.
//   - From Projects Triage: calls putReplyHandoff(conversationId, editedText) and navigates to /$slug/social/inbox?c=<id>.
// Always offers a Copy fallback and manual "Mark client notified". NEVER sends any customer message automatically.
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_TRIAGE_RESOLUTION_BODY_MAX,
  PROJECT_TRIAGE_RESOLUTION_SUBJECT_MAX,
  type ConversationKind,
  type ProjectTriageDraftResolutionReplyResult,
  type ProjectTriageItem,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { AiWrittenBadge } from '../ai-written-badge.tsx';
import { REPLY_INSERT_EVENT, type ReplyInsert } from '../quote-send.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { invalidateTicketLoopQueries } from '../../lib/project-triage-ticket-loop.ts';
import { canInsertQuoteLink } from '../../lib/quote-reply.ts';
import { putReplyHandoff } from '../../lib/reply-handoff.ts';
import { toast } from '../../lib/toast.ts';

export type ResolutionDraftDialogMode = 'in-thread' | 'triage-panel';

export type ResolutionDraftTriageItem = Pick<
  ProjectTriageItem,
  | 'id'
  | 'projectId'
  | 'projectName'
  | 'sourceId'
  | 'sourceChannel'
  | 'title'
  | 'linkedTask'
  | 'readyToNotifyClient'
>;

export interface ProjectTriageResolutionDraftDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgSlug: string;
  triageItem: ResolutionDraftTriageItem;
  mode: ResolutionDraftDialogMode;
  conversationKind?: ConversationKind | undefined;
  canWrite: boolean;
  onMarkedNotified?: (() => void) | undefined;
}

/** Local deterministic fallback template used immediately before or if the server draft call fails. */
export function buildLocalFallbackResolutionDraft(args: {
  item: ResolutionDraftTriageItem;
  locale: 'vi' | 'en';
  tone: 'polite' | 'concise';
}): { subject: string | null; body: string } {
  const taskTitle = (args.item.linkedTask?.title ?? args.item.title).trim();
  const safeTitle = taskTitle || (args.locale === 'en' ? 'your request' : 'yêu cầu của anh/chị');
  const projectName = args.item.projectName.trim() || (args.locale === 'en' ? 'Our team' : 'Đội ngũ hỗ trợ');
  const isEmail = args.item.sourceChannel === 'email';

  if (args.locale === 'en') {
    const body =
      args.tone === 'concise'
        ? `Hello,\n\nYour request "${safeTitle}" has been completed by ${projectName}. Please let us know if you need any further help.`
        : `Hello,\n\nThank you for waiting. We would like to let you know that your request "${safeTitle}" has been completed.\n\nPlease check and reply if anything else is needed.\nBest regards,\n${projectName}`;
    return {
      subject: isEmail ? `Update: ${safeTitle}`.slice(0, PROJECT_TRIAGE_RESOLUTION_SUBJECT_MAX) : null,
      body,
    };
  }

  const body =
    args.tone === 'concise'
      ? `Chào anh/chị,\n\nYêu cầu "${safeTitle}" đã được hoàn tất. Anh/chị kiểm tra giúp và phản hồi lại nếu cần hỗ trợ thêm nhé.`
      : `Chào anh/chị,\n\nCảm ơn anh/chị đã chờ đợi. Nhóm xin thông báo yêu cầu "${safeTitle}" đã được hoàn thành.\n\nAnh/chị vui lòng kiểm tra lại và nhắn cho nhóm nếu cần hỗ trợ thêm.\nTrân trọng,\n${projectName}`;
  return {
    subject: isEmail ? `Cập nhật hoàn tất: ${safeTitle}`.slice(0, PROJECT_TRIAGE_RESOLUTION_SUBJECT_MAX) : null,
    body,
  };
}

export function ProjectTriageResolutionDraftDialog({
  open,
  onOpenChange,
  orgSlug,
  triageItem,
  mode,
  conversationKind,
  canWrite,
  onMarkedNotified,
}: ProjectTriageResolutionDraftDialogProps) {
  const t = useTranslations('projects.triage');
  const appLocale = useLocale();
  const initialLocale: 'vi' | 'en' = appLocale.startsWith('en') ? 'en' : 'vi';

  const [locale, setLocale] = useState<'vi' | 'en'>(initialLocale);
  const [tone, setTone] = useState<'polite' | 'concise'>('polite');
  const [draftResult, setDraftResult] = useState<ProjectTriageDraftResolutionReplyResult | null>(null);
  const [editedSubject, setEditedSubject] = useState('');
  const [editedBody, setEditedBody] = useState('');
  const [copiedNotice, setCopiedNotice] = useState<'copied' | 'failed' | null>(null);
  const notifyKeyRef = useRef<{ itemId: string; key: string } | null>(null);
  const requestSeqRef = useRef(0);

  const localFallback = useMemo(
    () => buildLocalFallbackResolutionDraft({ item: triageItem, locale, tone }),
    [triageItem, locale, tone],
  );

  const draftMutation = useMutation(
    orpc.projects.triage.draftResolutionReply.mutationOptions({}),
  );

  const markNotifiedMutation = useMutation(
    orpc.projects.triage.markClientNotified.mutationOptions({
      onSuccess: () => {
        notifyKeyRef.current = null;
        invalidateTicketLoopQueries(queryClient);
        toast(t('ticketLoop.toast.markedNotified'), 'success');
        onMarkedNotified?.();
        onOpenChange(false);
      },
    }),
  );

  const runDraft = (nextLocale: 'vi' | 'en', nextTone: 'polite' | 'concise') => {
    const seq = ++requestSeqRef.current;
    setCopiedNotice(null);
    draftMutation.mutate(
      {
        triageItemId: triageItem.id,
        locale: nextLocale,
        tone: nextTone,
      },
      {
        onSuccess: (res) => {
          if (requestSeqRef.current !== seq) return;
          setDraftResult(res);
          setEditedSubject(res.subject ?? '');
          setEditedBody(res.body);
        },
        onError: () => {
          if (requestSeqRef.current !== seq) return;
          const fb = buildLocalFallbackResolutionDraft({
            item: triageItem,
            locale: nextLocale,
            tone: nextTone,
          });
          setDraftResult(null);
          setEditedSubject(fb.subject ?? '');
          setEditedBody(fb.body);
        },
      },
    );
  };

  const runDraftRef = useRef(runDraft);
  runDraftRef.current = runDraft;
  const triageItemRef = useRef(triageItem);
  triageItemRef.current = triageItem;
  const resetMarkRef = useRef(markNotifiedMutation.reset);
  resetMarkRef.current = markNotifiedMutation.reset;
  const resetDraftRef = useRef(draftMutation.reset);
  resetDraftRef.current = draftMutation.reset;

  useEffect(() => {
    if (!open) {
      requestSeqRef.current += 1;
      return;
    }
    const startLocale: 'vi' | 'en' = appLocale.startsWith('en') ? 'en' : 'vi';
    setLocale(startLocale);
    setTone('polite');
    setDraftResult(null);
    setCopiedNotice(null);
    notifyKeyRef.current = null;
    resetMarkRef.current();
    resetDraftRef.current();
    const initialFallback = buildLocalFallbackResolutionDraft({
      item: triageItemRef.current,
      locale: startLocale,
      tone: 'polite',
    });
    setEditedSubject(initialFallback.subject ?? '');
    setEditedBody(initialFallback.body);
    runDraftRef.current(startLocale, 'polite');
  }, [open, triageItem.id, appLocale]);

  const resolvedConversationId = draftResult?.conversationId ?? triageItem.sourceId;
  const resolvedChannel = draftResult?.channel ?? triageItem.sourceChannel;
  const resolvedKind: ConversationKind | null = draftResult?.conversationKind ?? conversationKind ?? null;
  const replyAllowed = draftResult?.replyAllowed ?? true;
  const replyMaxLength = draftResult?.replyMaxLength ?? PROJECT_TRIAGE_RESOLUTION_BODY_MAX;
  const isEmail = resolvedChannel === 'email';
  const trimmedBody = editedBody.trim();
  const isOverLimit = trimmedBody.length > replyMaxLength;
  const directReplySupported =
    replyAllowed && (resolvedKind === null ? mode === 'triage-panel' : canInsertQuoteLink(resolvedKind));
  const canInsertInThread =
    mode === 'in-thread' && Boolean(resolvedConversationId) && resolvedKind !== null && directReplySupported;
  const canOpenInboxHandoff =
    mode === 'triage-panel' && Boolean(resolvedConversationId) && directReplySupported;
  const showDirectReplyUnavailable =
    Boolean(resolvedConversationId) &&
    (!replyAllowed || (resolvedKind !== null && !canInsertQuoteLink(resolvedKind)));

  const handleToggleLocale = (nextLocale: 'vi' | 'en') => {
    if (nextLocale === locale) return;
    setLocale(nextLocale);
    runDraft(nextLocale, tone);
  };

  const handleToggleTone = (nextTone: 'polite' | 'concise') => {
    if (nextTone === tone) return;
    setTone(nextTone);
    runDraft(locale, nextTone);
  };

  const handleInsertIntoReplyBox = () => {
    if (!resolvedConversationId || !trimmedBody || !canInsertInThread) return;
    window.dispatchEvent(
      new CustomEvent<ReplyInsert>(REPLY_INSERT_EVENT, {
        detail: {
          conversationId: resolvedConversationId,
          text: trimmedBody,
        },
      }),
    );
    toast(t('ticketLoop.resolutionDraft.insertedToast'), 'success');
    onOpenChange(false);
  };

  const handlePrepareInboxHandoff = () => {
    if (!resolvedConversationId || !trimmedBody) return;
    putReplyHandoff(resolvedConversationId, trimmedBody);
    toast(t('ticketLoop.resolutionDraft.handoffToast'), 'success');
    onOpenChange(false);
  };

  const handleCopy = async () => {
    const textToCopy =
      isEmail && editedSubject.trim()
        ? `${editedSubject.trim()}\n\n${trimmedBody}`
        : trimmedBody || localFallback.body;
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
        setCopiedNotice('failed');
        toast(t('ticketLoop.resolutionDraft.copyFailedToast'), 'error');
        return;
      }
      await navigator.clipboard.writeText(textToCopy);
      setCopiedNotice('copied');
      toast(t('ticketLoop.resolutionDraft.copiedToast'), 'success');
    } catch {
      setCopiedNotice('failed');
      toast(t('ticketLoop.resolutionDraft.copyFailedToast'), 'error');
    }
  };

  const handleMarkNotified = () => {
    if (!canWrite || !triageItem.readyToNotifyClient) return;
    if (notifyKeyRef.current?.itemId !== triageItem.id) {
      notifyKeyRef.current = { itemId: triageItem.id, key: crypto.randomUUID() };
    }
    markNotifiedMutation.mutate({
      triageItemId: triageItem.id,
      idempotencyKey: notifyKeyRef.current.key,
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-xl"
        closeLabel={t('common.cancel')}
        data-testid="project-triage-resolution-draft-dialog"
      >
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            <span>{t('ticketLoop.resolutionDraft.title')}</span>
            <Badge variant="outline" data-testid="resolution-draft-channel-badge">
              {t(`ticketLoop.channels.${resolvedChannel}`)}
            </Badge>
          </DialogTitle>
          <DialogDescription>{t('ticketLoop.resolutionDraft.description')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div
                role="group"
                aria-label={t('ticketLoop.resolutionDraft.localeLabel')}
                className="inline-flex items-center gap-1"
              >
                <Button
                  type="button"
                  size="sm"
                  variant={locale === 'vi' ? 'default' : 'outline'}
                  aria-pressed={locale === 'vi'}
                  className="min-h-11"
                  disabled={draftMutation.isPending}
                  onClick={() => handleToggleLocale('vi')}
                  data-testid="resolution-draft-locale-vi"
                >
                  {t('ticketLoop.resolutionDraft.langVi')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={locale === 'en' ? 'default' : 'outline'}
                  aria-pressed={locale === 'en'}
                  className="min-h-11"
                  disabled={draftMutation.isPending}
                  onClick={() => handleToggleLocale('en')}
                  data-testid="resolution-draft-locale-en"
                >
                  {t('ticketLoop.resolutionDraft.langEn')}
                </Button>
              </div>

              <div
                role="group"
                aria-label={t('ticketLoop.resolutionDraft.toneLabel')}
                className="inline-flex items-center gap-1"
              >
                <Button
                  type="button"
                  size="sm"
                  variant={tone === 'polite' ? 'default' : 'outline'}
                  aria-pressed={tone === 'polite'}
                  className="min-h-11"
                  disabled={draftMutation.isPending}
                  onClick={() => handleToggleTone('polite')}
                  data-testid="resolution-draft-tone-polite"
                >
                  {t('ticketLoop.resolutionDraft.tonePolite')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={tone === 'concise' ? 'default' : 'outline'}
                  aria-pressed={tone === 'concise'}
                  className="min-h-11"
                  disabled={draftMutation.isPending}
                  onClick={() => handleToggleTone('concise')}
                  data-testid="resolution-draft-tone-concise"
                >
                  {t('ticketLoop.resolutionDraft.toneConcise')}
                </Button>
              </div>
            </div>

            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              loading={draftMutation.isPending}
              onClick={() => runDraft(locale, tone)}
              data-testid="resolution-draft-refresh-btn"
            >
              {draftMutation.isPending
                ? t('ticketLoop.resolutionDraft.refreshing')
                : t('ticketLoop.resolutionDraft.refreshBtn')}
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <AiWrittenBadge actorOrigin="mcp" tainted showHint />
          </div>

          {draftResult && !draftResult.usedAi && (
            <Alert data-testid="resolution-draft-deterministic-notice">
              <AlertDescription>{t('ticketLoop.resolutionDraft.deterministicNotice')}</AlertDescription>
            </Alert>
          )}

          {draftResult?.truncated && (
            <Alert data-testid="resolution-draft-truncated-notice">
              <AlertDescription>{t('ticketLoop.resolutionDraft.truncatedNotice')}</AlertDescription>
            </Alert>
          )}

          {draftMutation.isError && (
            <Alert data-testid="resolution-draft-error-notice">
              <AlertDescription>{t('ticketLoop.resolutionDraft.failed')}</AlertDescription>
            </Alert>
          )}

          {isEmail && (
            <div className="space-y-1.5">
              <Label htmlFor={`resolution-draft-subject-${triageItem.id}`}>
                {t('ticketLoop.resolutionDraft.subjectLabel')}
              </Label>
              <Input
                id={`resolution-draft-subject-${triageItem.id}`}
                maxLength={PROJECT_TRIAGE_RESOLUTION_SUBJECT_MAX}
                value={editedSubject}
                onChange={(e) => setEditedSubject(e.target.value)}
                className="min-h-11"
                data-testid="resolution-draft-subject-input"
              />
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={`resolution-draft-body-${triageItem.id}`}>
                {t('ticketLoop.resolutionDraft.bodyLabel')}
              </Label>
              <span
                className={
                  isOverLimit
                    ? 'text-xs font-medium text-destructive tabular-nums'
                    : 'text-xs text-muted-foreground tabular-nums'
                }
                data-testid="resolution-draft-char-count"
              >
                {t('ticketLoop.resolutionDraft.charCount', {
                  count: String(trimmedBody.length),
                  max: String(replyMaxLength),
                })}
              </span>
            </div>
            <Textarea
              id={`resolution-draft-body-${triageItem.id}`}
              rows={6}
              value={editedBody}
              onChange={(e) => setEditedBody(e.target.value)}
              data-testid="resolution-draft-body-textarea"
            />
            {isOverLimit && (
              <p className="text-xs text-destructive" data-testid="resolution-draft-over-limit">
                {t('ticketLoop.resolutionDraft.overLimit', { max: String(replyMaxLength) })}
              </p>
            )}
          </div>

          {showDirectReplyUnavailable && (
            <p className="text-xs text-muted-foreground" data-testid="resolution-draft-reply-unavailable">
              {t('ticketLoop.resolutionDraft.replyUnavailableNote')}
            </p>
          )}

          <p className="text-xs text-muted-foreground" data-testid="resolution-draft-no-autosend">
            {t('ticketLoop.resolutionDraft.noAutoSendNote')}
          </p>

          {copiedNotice === 'copied' && (
            <p className="text-xs text-success" role="status" data-testid="resolution-draft-copied-status">
              {t('ticketLoop.resolutionDraft.copiedToast')}
            </p>
          )}
          {copiedNotice === 'failed' && (
            <p className="text-xs text-destructive" role="alert">
              {t('ticketLoop.resolutionDraft.copyFailedToast')}
            </p>
          )}
          {markNotifiedMutation.error && <ErrorText>{errorMessage(markNotifiedMutation.error)}</ErrorText>}
        </div>

        <DialogFooter className="flex-wrap gap-2">
          <DialogClose render={<Button type="button" variant="ghost" className="min-h-11" />}>
            {t('common.cancel')}
          </DialogClose>

          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={!trimmedBody}
            onClick={() => void handleCopy()}
            data-testid="resolution-draft-copy-btn"
          >
            {t('ticketLoop.resolutionDraft.copyBtn')}
          </Button>

          {canInsertInThread && (
            <Button
              type="button"
              variant="default"
              className="min-h-11"
              disabled={!trimmedBody || isOverLimit}
              onClick={handleInsertIntoReplyBox}
              data-testid="resolution-draft-insert-reply-btn"
            >
              {t('ticketLoop.resolutionDraft.insertReplyBtn')}
            </Button>
          )}

          {canOpenInboxHandoff && resolvedConversationId && trimmedBody && !isOverLimit && (
            <Link
              to="/$slug/social/inbox"
              params={{ slug: orgSlug }}
              search={{ c: resolvedConversationId }}
              onClick={handlePrepareInboxHandoff}
              className={`${buttonVariants({ variant: 'default', size: 'default' })} min-h-11`}
              data-testid="resolution-draft-open-inbox-btn"
            >
              {t('ticketLoop.resolutionDraft.openInboxHandoffBtn')}
            </Link>
          )}

          {canWrite && triageItem.readyToNotifyClient && (
            <Button
              type="button"
              variant="secondary"
              className="min-h-11 border border-success/40 bg-success/10 text-success hover:bg-success/20"
              loading={markNotifiedMutation.isPending}
              onClick={handleMarkNotified}
              data-testid="resolution-draft-mark-notified-btn"
            >
              {t('ticketLoop.resolutionDraft.markNotifiedBtn')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
