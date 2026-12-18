// SPDX-License-Identifier: AGPL-3.0-only
// Interactive Client Portal Deliverable Card (#9787, Wave 29B Slice 2).
// Displays deliverable metadata, milestone chip, custom fields, curated files, latestVerdict badge,
// inline Approve / Request changes / Comment quick actions posting to /api/projects/portal/feedback,
// and the scoped client-visible comment + team-reply thread.
import { useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_PORTAL_FEEDBACK_AUTHOR_MAX,
  PROJECT_PORTAL_FEEDBACK_BODY_MAX,
  normalizeSafeHttpUrl,
  vietnamToday,
  type ProjectPortalFeedbackVerdict,
  type ProjectPortalPublicDeliverable,
  type ProjectPortalPublicFeedback,
  type ProjectPortalPublicTask,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { formatCustomFieldMoneyDisplay } from '../project-custom-fields-dialog.tsx';
import { ErrorText } from '../ui.tsx';
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { formatFileSize } from '../../lib/format.ts';
import { resolvePortalTaskEffectiveVerdict, submitProjectPortalFeedback } from '../../lib/project-portal.ts';
import { publicErrorMessage } from '../../lib/public-errors.ts';

function statusBadgeVariant(status: ProjectPortalPublicTask['status']): 'default' | 'secondary' | 'outline' | 'destructive' {
  if (status === 'done') return 'default';
  if (status === 'in_progress' || status === 'in_review') return 'secondary';
  if (status === 'cancelled') return 'destructive';
  return 'outline';
}

function verdictBadgeVariant(verdict: ProjectPortalFeedbackVerdict): 'success' | 'warning' | 'outline' {
  if (verdict === 'approved') return 'success';
  if (verdict === 'changes_requested') return 'warning';
  return 'outline';
}

export interface PortalDeliverableCardProps {
  task: ProjectPortalPublicTask;
  token: string;
  showDueDate: boolean;
  allowClientFeedback: boolean;
  milestoneName?: string | null | undefined;
  deliverableFiles: readonly ProjectPortalPublicDeliverable[];
  feedbackItems: readonly ProjectPortalPublicFeedback[];
  downloadingFileId: string | null;
  onDownloadFile: (file: ProjectPortalPublicDeliverable) => void;
  defaultAuthorName: string;
  onAuthorNameChange: (name: string) => void;
  onFeedbackSubmitted?: ((feedback: ProjectPortalPublicFeedback) => void) | undefined;
  onInvalidLink?: (() => void) | undefined;
  initialComposerVerdict?: ProjectPortalFeedbackVerdict | null | undefined;
}

export function PortalDeliverableCard({
  task,
  token,
  showDueDate,
  allowClientFeedback,
  milestoneName,
  deliverableFiles,
  feedbackItems,
  downloadingFileId,
  onDownloadFile,
  defaultAuthorName,
  onAuthorNameChange,
  onFeedbackSubmitted,
  onInvalidLink,
  initialComposerVerdict = null,
}: PortalDeliverableCardProps) {
  const t = useTranslations('projects.portal.public');
  const tStatus = useTranslations('tasks.status');
  const locale = useLocale() as Locale;
  const f = useFormat();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));

  const [composerVerdict, setComposerVerdict] = useState<ProjectPortalFeedbackVerdict | null>(initialComposerVerdict);
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  const openComposer = (verdict: ProjectPortalFeedbackVerdict) => {
    setError(null);
    setSuccess(false);
    setComposerVerdict((prev) => (prev === verdict ? null : verdict));
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!composerVerdict || !token.trim()) return;
    if (!defaultAuthorName.trim()) {
      setError(t('feedbackInvalidInput'));
      return;
    }
    if (composerVerdict === 'comment' && !body.trim()) {
      setError(t('feedbackBodyRequired'));
      return;
    }
    setBusy(true);
    setError(null);
    setSuccess(false);
    try {
      const res = await submitProjectPortalFeedback({
        token,
        portalTaskId: task.id,
        verdict: composerVerdict,
        authorName: defaultAuthorName,
        body: body.trim() ? body.trim() : null,
      });
      if (res.kind === 'ok') {
        setBody('');
        setComposerVerdict(null);
        setSuccess(true);
        onFeedbackSubmitted?.(res.feedback);
      } else if (res.kind === 'otpRequired') {
        setError(t('feedbackReverifyNeeded'));
        onInvalidLink?.();
      } else if (res.kind === 'disabled') {
        setError(t('feedbackDisabled'));
      } else if (res.kind === 'limitReached') {
        setError(t('feedbackLimitReached'));
      } else if (res.kind === 'rateLimited') {
        setError(t('rateLimited'));
      } else if (res.kind === 'invalidLink') {
        onInvalidLink?.();
      } else {
        setError(publicErrorMessage(res.code ? { code: res.code } : null, t('feedbackInvalidInput')));
      }
    } catch (err) {
      setError(publicErrorMessage(err, t('error')));
    } finally {
      setBusy(false);
    }
  };

  const composerPlaceholder =
    composerVerdict === 'approved'
      ? t('deliverableBodyPlaceholderApproved')
      : composerVerdict === 'changes_requested'
        ? t('deliverableBodyPlaceholderChanges')
        : t('deliverableBodyPlaceholderComment');

  const effectiveVerdict = resolvePortalTaskEffectiveVerdict(task, feedbackItems);

  return (
    <Card data-testid={`portal-task-card-${task.id}`}>
      <CardContent className="space-y-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h3 className="min-w-0 flex-1 break-words text-sm font-medium text-foreground">{task.title}</h3>
          <div className="flex flex-wrap items-center gap-1.5">
            {effectiveVerdict ? (
              <Badge
                variant={verdictBadgeVariant(effectiveVerdict)}
                data-testid={`portal-task-verdict-${task.id}`}
              >
                {t(`deliverableVerdicts.${effectiveVerdict}`)}
              </Badge>
            ) : allowClientFeedback ? (
              <Badge variant="outline" data-testid={`portal-task-awaiting-${task.id}`}>
                {t('deliverableAwaitingBadge')}
              </Badge>
            ) : null}
            <Badge variant={statusBadgeVariant(task.status)}>{tStatus(task.status)}</Badge>
          </div>
        </div>

        {(milestoneName || (showDueDate && task.due)) && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            {milestoneName && (
              <Badge variant="secondary" data-testid={`portal-task-milestone-${task.id}`}>
                {milestoneName}
              </Badge>
            )}
            {showDueDate && task.due && (
              <p data-testid={`portal-task-due-${task.id}`}>{t('dueOn', { date: formatDay(task.due) })}</p>
            )}
          </div>
        )}

        {task.summary && (
          <p className="break-words whitespace-pre-line text-sm text-muted-foreground">{task.summary}</p>
        )}

        {(task.customFields?.length ?? 0) > 0 && (
          <div
            className="flex flex-wrap items-center gap-1.5 pt-0.5"
            data-testid={`portal-task-custom-fields-${task.id}`}
            aria-label={t('customFieldsSection')}
          >
            {(task.customFields ?? []).map((cf) => {
              let formatted: string | null = null;
              let safeHref: string | null = null;
              if (cf.fieldType === 'text') formatted = cf.textValue;
              else if (cf.fieldType === 'url' && cf.textValue) {
                safeHref = normalizeSafeHttpUrl(cf.textValue);
                formatted = safeHref;
              } else if (cf.fieldType === 'number' && cf.numericValue !== null) {
                formatted = formatCustomFieldMoneyDisplay(cf.numericValue, null);
              } else if (cf.fieldType === 'money' && cf.numericValue !== null) {
                formatted = formatCustomFieldMoneyDisplay(cf.numericValue, cf.currencyCode);
              } else if (cf.fieldType === 'date' && cf.dateValue) {
                formatted = f.date(cf.dateValue);
              } else if (cf.fieldType === 'checkbox' && cf.boolValue !== null) {
                formatted = cf.boolValue ? t('customFieldYes') : t('customFieldNo');
              } else if (
                (cf.fieldType === 'select' || cf.fieldType === 'multi_select') &&
                cf.selectedOptions &&
                cf.selectedOptions.length > 0
              ) {
                formatted = cf.selectedOptions.map((o) => o.label).join(', ');
              }
              if (!formatted) return null;
              if (safeHref) {
                return (
                  <a
                    key={cf.fieldId}
                    href={safeHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-11 items-center rounded focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-6"
                    data-testid={`portal-task-custom-field-${cf.fieldId}`}
                  >
                    <Badge variant="outline" className="h-5 px-1.5 text-xs text-link">
                      {`${cf.name}: ${formatted}`}
                    </Badge>
                  </a>
                );
              }
              return (
                <Badge
                  key={cf.fieldId}
                  variant="outline"
                  className="h-5 px-1.5 text-xs tabular-nums"
                  data-testid={`portal-task-custom-field-${cf.fieldId}`}
                >
                  {`${cf.name}: ${formatted}`}
                </Badge>
              );
            })}
          </div>
        )}

        {deliverableFiles.length > 0 && (
          <div className="space-y-2 border-t border-border pt-3" data-testid={`portal-deliverable-files-${task.id}`}>
            <p className="text-xs font-medium text-muted-foreground">{t('deliverableFilesHeading')}</p>
            <ul className="space-y-1.5">
              {deliverableFiles.map((file) => (
                <li
                  key={file.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/25 px-3 py-2"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <ProjectIcon name="file" className="size-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-foreground">{file.filename}</p>
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {formatFileSize(file.sizeBytes, locale)}
                      </p>
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 shrink-0"
                    loading={downloadingFileId === file.id}
                    disabled={downloadingFileId === file.id}
                    aria-label={`${t('deliverableDownloadBtn')}: ${file.filename}`}
                    data-testid={`portal-task-file-download-${file.id}`}
                    onClick={() => onDownloadFile(file)}
                  >
                    <ProjectIcon name="download" />
                    <span>{t('deliverableDownloadBtn')}</span>
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        )}

        {allowClientFeedback && (
          <div className="space-y-3 border-t border-border pt-3" data-testid={`portal-deliverable-actions-${task.id}`}>
            <div
              role="group"
              aria-label={t('deliverableActionsLabel')}
              className="flex flex-wrap items-center gap-2"
            >
              <Button
                type="button"
                size="sm"
                variant={composerVerdict === 'approved' ? 'default' : 'outline'}
                aria-pressed={composerVerdict === 'approved'}
                className="min-h-11"
                data-testid={`portal-deliverable-approve-btn-${task.id}`}
                onClick={() => openComposer('approved')}
              >
                <ProjectIcon name="check" className="mr-1.5 size-4" />
                {t('deliverableApproveBtn')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={composerVerdict === 'changes_requested' ? 'default' : 'outline'}
                aria-pressed={composerVerdict === 'changes_requested'}
                className="min-h-11"
                data-testid={`portal-deliverable-changes-btn-${task.id}`}
                onClick={() => openComposer('changes_requested')}
              >
                <ProjectIcon name="edit" className="mr-1.5 size-4" />
                {t('deliverableChangesBtn')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={composerVerdict === 'comment' ? 'default' : 'outline'}
                aria-pressed={composerVerdict === 'comment'}
                className="min-h-11"
                data-testid={`portal-deliverable-comment-btn-${task.id}`}
                onClick={() => openComposer('comment')}
              >
                <ProjectIcon name="cornerDownRight" className="mr-1.5 size-4" />
                {t('deliverableCommentBtn')}
              </Button>
            </div>

            {success && (
              <p
                role="status"
                aria-live="polite"
                className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
                data-testid={`portal-deliverable-feedback-success-${task.id}`}
              >
                {t('feedbackSubmitted')}
              </p>
            )}

            {composerVerdict && (
              <form
                onSubmit={(e) => void handleSubmit(e)}
                className="space-y-3 rounded-lg border border-border bg-muted/25 p-3"
                data-testid={`portal-deliverable-composer-${task.id}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Badge variant={verdictBadgeVariant(composerVerdict)}>
                    {t(`feedbackVerdicts.${composerVerdict}`)}
                  </Badge>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11"
                    onClick={() => {
                      setComposerVerdict(null);
                      setError(null);
                    }}
                  >
                    {t('deliverableCancelBtn')}
                  </Button>
                </div>

                {error && (
                  <div aria-live="polite">
                    <ErrorText>{error}</ErrorText>
                  </div>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor={`portal-deliverable-author-${task.id}`}>{t('feedbackAuthorLabel')}</Label>
                  <Input
                    id={`portal-deliverable-author-${task.id}`}
                    data-testid={`portal-deliverable-author-${task.id}`}
                    required
                    maxLength={PROJECT_PORTAL_FEEDBACK_AUTHOR_MAX}
                    value={defaultAuthorName}
                    placeholder={t('feedbackAuthorPlaceholder')}
                    onChange={(e) => onAuthorNameChange(e.target.value)}
                    className="min-h-11"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={`portal-deliverable-body-${task.id}`}>{t('feedbackBodyLabel')}</Label>
                  <Textarea
                    id={`portal-deliverable-body-${task.id}`}
                    data-testid={`portal-deliverable-body-${task.id}`}
                    rows={3}
                    required={composerVerdict === 'comment'}
                    maxLength={PROJECT_PORTAL_FEEDBACK_BODY_MAX}
                    value={body}
                    placeholder={composerPlaceholder}
                    onChange={(e) => setBody(e.target.value)}
                  />
                </div>

                <Button
                  type="submit"
                  className="min-h-11"
                  data-testid={`portal-deliverable-submit-btn-${task.id}`}
                  disabled={
                    busy ||
                    !defaultAuthorName.trim() ||
                    (composerVerdict === 'comment' && !body.trim())
                  }
                >
                  {busy ? t('feedbackSubmittingBtn') : t('feedbackSubmitBtn')}
                </Button>
              </form>
            )}
          </div>
        )}

        {feedbackItems.length > 0 && (
          <div className="space-y-2 border-t border-border pt-3" data-testid={`portal-deliverable-thread-${task.id}`}>
            <p className="text-xs font-medium text-muted-foreground">{t('deliverableThreadHeading')}</p>
            <div className="space-y-2">
              {feedbackItems.map((item) => (
                <div
                  key={item.id}
                  data-testid={`portal-public-feedback-${item.id}`}
                  className="space-y-2 rounded-lg border border-border bg-muted/20 p-3"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-foreground">{item.authorName}</span>
                      <Badge variant={verdictBadgeVariant(item.verdict)}>
                        {t(`feedbackVerdicts.${item.verdict}`)}
                      </Badge>
                      <Badge variant="outline">{t('feedbackExternalBadge')}</Badge>
                      {item.replyBody && (
                        <Badge
                          variant="success"
                          data-testid={`portal-public-feedback-replied-badge-${item.id}`}
                        >
                          {t('deliverableRepliedBadge')}
                        </Badge>
                      )}
                    </div>
                    <span className="text-xs text-muted-foreground">{formatDay(item.createdAt)}</span>
                  </div>
                  {item.body && (
                    <p className="break-words whitespace-pre-line text-sm text-foreground">{item.body}</p>
                  )}
                  {item.replyBody && (
                    <div
                      className="space-y-1 rounded-md border border-border bg-card p-2.5"
                      data-testid={`portal-public-feedback-reply-${item.id}`}
                    >
                      <p className="text-xs font-medium text-muted-foreground">
                        {t('feedbackTeamReplyLabel')}
                        {item.repliedAt ? ` - ${formatDay(item.repliedAt)}` : ''}
                      </p>
                      <p className="break-words whitespace-pre-line text-sm text-foreground">{item.replyBody}</p>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
