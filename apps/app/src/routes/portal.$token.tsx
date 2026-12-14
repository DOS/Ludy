// SPDX-License-Identifier: AGPL-3.0-only
// Public read-only Client Portal view (/-/portal/:token and /-/portal#<token>, #5893 Slice 1, #5894 Slice 2, #6284, parent #2603, ADR-0062).
// Zero internal workspace chrome, zero links to /o/$slug/*, POST-only token lookup, 2-step 6-digit email OTP,
// published status updates (zero raw HTML), opt-in tainted client feedback, and noindex meta.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_PORTAL_FEEDBACK_AUTHOR_MAX,
  PROJECT_PORTAL_FEEDBACK_BODY_MAX,
  PROJECT_PORTAL_FEEDBACK_VERDICTS,
  normalizeSafeHttpUrl,
  vietnamToday,
  type ProjectPortalFeedbackVerdict,
  type ProjectPortalPublicDeliverable,
  type ProjectPortalPublicFeedback,
  type ProjectPortalPublicTask,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { formatCustomFieldMoneyDisplay } from '../components/project-custom-fields-dialog.tsx';
import { PortalMilestoneProgressStrip } from '../components/projects/portal-milestone-progress-strip.tsx';
import { Empty, ErrorText, PageSkeleton, ScreenTitle } from '../components/ui.tsx';
import type { Locale } from '../i18n/locale.ts';
import { useFormat } from '../i18n/provider.tsx';
import { triggerBlobDownload } from '../lib/attachments.ts';
import { formatFileSize } from '../lib/format.ts';
import { addNoindexMeta } from '../lib/minutes-link.ts';
import { publicErrorMessage } from '../lib/public-errors.ts';
import {
  downloadProjectPortalDeliverable,
  groupPortalTasksByStatus,
  loadProjectPortalView,
  portalTokenOfHash,
  requestProjectPortalOtp,
  submitProjectPortalFeedback,
  subscribeToPortalHash,
  verifyProjectPortalOtp,
} from '../lib/project-portal.ts';
import { PublicIntakeFormCard } from './public-intake.tsx';

export type PublicPortalState =
  | { kind: 'loading' }
  | { kind: 'ok'; view: ProjectPortalPublicView }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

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

export function PublicPortalView({
  state,
  token = '',
  onRetry,
  onOtpVerified,
  onFeedbackSubmitted,
}: {
  state: PublicPortalState;
  token?: string | undefined;
  onRetry?: (() => void) | undefined;
  onOtpVerified?: (() => void) | undefined;
  onFeedbackSubmitted?: ((feedback: ProjectPortalPublicFeedback) => void) | undefined;
}) {
  const t = useTranslations('projects.portal.public');
  const tStatus = useTranslations('tasks.status');
  const locale = useLocale() as Locale;
  const f = useFormat();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));
  const view = state.kind === 'ok' ? state.view : null;
  const openView = view && !view.requiresEmailOtp ? view : null;
  const milestones = openView?.milestones ?? [];
  const [selectedMilestoneId, setSelectedMilestoneId] = useState<string | null>(null);
  const activeMilestoneId =
    selectedMilestoneId && milestones.some((ms) => ms.id === selectedMilestoneId)
      ? selectedMilestoneId
      : null;
  const visibleTasks = openView
    ? activeMilestoneId
      ? openView.tasks.filter((item) => item.milestoneId === activeMilestoneId)
      : openView.tasks
    : [];
  const grouped = openView ? groupPortalTasksByStatus(visibleTasks) : [];
  const doneCount = openView ? openView.tasks.filter((item) => item.status === 'done').length : 0;
  const deliverables = openView?.deliverables ?? [];
  const embeddedIntakeForm = openView?.intakeForm ?? null;
  const esignAcceptance =
    openView?.esignAcceptance && openView.esignAcceptance.url.startsWith('/-/sign/')
      ? openView.esignAcceptance
      : null;
  const taskTitleById = new Map<string, string>(
    openView ? openView.tasks.map((item) => [item.id, item.title]) : [],
  );

  const [portalTab, setPortalTab] = useState<'overview' | 'request'>('overview');
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const [otpStep, setOtpStep] = useState<'email' | 'code'>('email');
  const [otpEmail, setOtpEmail] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpBusy, setOtpBusy] = useState(false);
  const [otpNotice, setOtpNotice] = useState<string | null>(null);
  const [otpError, setOtpError] = useState<string | null>(null);

  const [feedbackTaskId, setFeedbackTaskId] = useState('');
  const [feedbackVerdict, setFeedbackVerdict] = useState<ProjectPortalFeedbackVerdict>('approved');
  const [feedbackAuthor, setFeedbackAuthor] = useState('');
  const [feedbackBody, setFeedbackBody] = useState('');
  const [feedbackBusy, setFeedbackBusy] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState(false);

  useEffect(() => {
    setOtpStep('email');
    setOtpEmail('');
    setOtpCode('');
    setOtpNotice(null);
    setOtpError(null);
    setFeedbackError(null);
    setFeedbackSuccess(false);
    setPortalTab('overview');
    setSelectedMilestoneId(null);
    setDownloadingId(null);
    setDownloadError(null);
  }, [token]);

  const handleDeliverableDownload = async (item: ProjectPortalPublicDeliverable) => {
    if (!token.trim()) return;
    setDownloadingId(item.id);
    setDownloadError(null);
    try {
      const res = await downloadProjectPortalDeliverable(token, item.id);
      if (res.kind === 'ok') {
        triggerBlobDownload(res.blob, item.filename);
      } else if (res.kind === 'otpRequired') {
        setDownloadError(t('feedbackReverifyNeeded'));
        onRetry?.();
      } else if (res.kind === 'rateLimited') {
        setDownloadError(t('rateLimited'));
      } else if (res.kind === 'invalidLink') {
        setDownloadError(t('deliverableUnavailable'));
      } else {
        setDownloadError(publicErrorMessage(res.code ? { code: res.code } : null, t('error')));
      }
    } catch (err) {
      setDownloadError(publicErrorMessage(err, t('error')));
    } finally {
      setDownloadingId(null);
    }
  };

  const handleOtpRequest = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setOtpBusy(true);
    setOtpError(null);
    setOtpNotice(null);
    try {
      const res = await requestProjectPortalOtp(token, otpEmail);
      if (res.kind === 'sent') {
        setOtpStep('code');
        setOtpCode('');
        setOtpNotice(t('otpSentNotice'));
      } else if (res.kind === 'rateLimited') {
        setOtpError(t('rateLimited'));
      } else if (res.kind === 'invalidLink') {
        onRetry?.();
      } else {
        setOtpError(publicErrorMessage(res.code ? { code: res.code } : null, t('otpEmailInvalid')));
      }
    } catch (error) {
      setOtpError(publicErrorMessage(error, t('error')));
    } finally {
      setOtpBusy(false);
    }
  };

  const handleOtpVerify = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    setOtpBusy(true);
    setOtpError(null);
    try {
      const res = await verifyProjectPortalOtp(token, otpEmail, otpCode);
      if (res.kind === 'verified') {
        onOtpVerified?.();
      } else if (res.kind === 'invalidCode') {
        setOtpError(t('otpInvalidCode'));
      } else if (res.kind === 'rateLimited') {
        setOtpError(t('rateLimited'));
      } else if (res.kind === 'invalidLink') {
        onRetry?.();
      } else {
        setOtpError(publicErrorMessage(res.code ? { code: res.code } : null, t('otpVerifyInvalid')));
      }
    } catch (error) {
      setOtpError(publicErrorMessage(error, t('error')));
    } finally {
      setOtpBusy(false);
    }
  };

  const handleFeedbackSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    if (feedbackVerdict === 'comment' && !feedbackBody.trim()) {
      setFeedbackError(t('feedbackBodyRequired'));
      return;
    }
    setFeedbackBusy(true);
    setFeedbackError(null);
    setFeedbackSuccess(false);
    try {
      const res = await submitProjectPortalFeedback({
        token,
        portalTaskId: feedbackTaskId ? feedbackTaskId : null,
        verdict: feedbackVerdict,
        authorName: feedbackAuthor,
        body: feedbackBody.trim() ? feedbackBody.trim() : null,
      });
      if (res.kind === 'ok') {
        setFeedbackBody('');
        setFeedbackSuccess(true);
        onFeedbackSubmitted?.(res.feedback);
      } else if (res.kind === 'otpRequired') {
        setFeedbackError(t('feedbackReverifyNeeded'));
        onRetry?.();
      } else if (res.kind === 'disabled') {
        setFeedbackError(t('feedbackDisabled'));
      } else if (res.kind === 'limitReached') {
        setFeedbackError(t('feedbackLimitReached'));
      } else if (res.kind === 'rateLimited') {
        setFeedbackError(t('rateLimited'));
      } else if (res.kind === 'invalidLink') {
        onRetry?.();
      } else {
        setFeedbackError(publicErrorMessage(res.code ? { code: res.code } : null, t('feedbackInvalidInput')));
      }
    } catch (error) {
      setFeedbackError(publicErrorMessage(error, t('error')));
    } finally {
      setFeedbackBusy(false);
    }
  };

  return (
    <main className="mx-auto min-h-screen max-w-3xl space-y-6 bg-background px-4 py-6 text-foreground" data-testid="client-portal-page">
      <ScreenTitle name={openView ? openView.portalLabel : t('heading')} />
      {!view && (
        <header className="space-y-1">
          <h1 className="break-words text-xl font-semibold text-foreground">{t('heading')}</h1>
        </header>
      )}

      {state.kind === 'loading' && (
        <div data-testid="client-portal-loading">
          <PageSkeleton />
        </div>
      )}

      {state.kind === 'invalid' && (
        <div
          className="space-y-2 rounded-lg border border-border bg-card p-6 text-sm text-muted-foreground"
          role="alert"
          data-testid="client-portal-invalid"
        >
          <p className="font-medium text-foreground">{t('invalid')}</p>
          <p>{t('invalidHint')}</p>
        </div>
      )}

      {state.kind === 'rateLimited' && (
        <div className="space-y-3 rounded-lg border border-border bg-card p-6" data-testid="client-portal-rate-limited">
          <ErrorText>{t('rateLimited')}</ErrorText>
          {onRetry && (
            <Button variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {state.kind === 'error' && (
        <div className="space-y-3 rounded-lg border border-border bg-card p-6" data-testid="client-portal-error">
          <ErrorText>{t('error')}</ErrorText>
          {onRetry && (
            <Button variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {view && view.requiresEmailOtp && (
        <Card data-testid="client-portal-otp-required">
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground">
                {t('sharedBy', { org: view.brand?.name ?? view.org })}
              </p>
              <Badge variant="outline">{t('expiresOn', { date: formatDay(view.expiresAt) })}</Badge>
            </div>
            <CardTitle className="text-lg">{t('otpRequiredTitle')}</CardTitle>
            <CardDescription>{t('otpRequiredHint')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm text-muted-foreground">{t('otpStepRequestHint')}</p>

            {otpError && <ErrorText>{otpError}</ErrorText>}
            {otpNotice && (
              <p
                className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
                data-testid="client-portal-otp-sent-notice"
              >
                {otpNotice}
              </p>
            )}

            {otpStep === 'email' ? (
              <form onSubmit={(e) => void handleOtpRequest(e)} className="space-y-3" data-testid="portal-otp-request-form">
                <div className="space-y-1.5">
                  <Label htmlFor="portal-otp-email">{t('otpEmailLabel')}</Label>
                  <Input
                    id="portal-otp-email"
                    data-testid="portal-otp-email-input"
                    type="email"
                    required
                    value={otpEmail}
                    placeholder={t('otpEmailPlaceholder')}
                    onChange={(e) => setOtpEmail(e.target.value)}
                    className="min-h-11"
                  />
                </div>
                <Button
                  type="submit"
                  className="min-h-11"
                  data-testid="portal-otp-send-btn"
                  disabled={otpBusy || !otpEmail.trim()}
                >
                  {otpBusy ? t('otpSendingBtn') : t('otpSendBtn')}
                </Button>
              </form>
            ) : (
              <form onSubmit={(e) => void handleOtpVerify(e)} className="space-y-3" data-testid="portal-otp-verify-form">
                <div className="space-y-1.5">
                  <Label htmlFor="portal-otp-code">{t('otpCodeLabel')}</Label>
                  <Input
                    id="portal-otp-code"
                    data-testid="portal-otp-code-input"
                    type="text"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    pattern="\d{6}"
                    required
                    value={otpCode}
                    placeholder={t('otpCodePlaceholder')}
                    onChange={(e) => setOtpCode(e.target.value.replace(/\D+/g, '').slice(0, 6))}
                    className="min-h-11 font-mono tracking-widest"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="submit"
                    className="min-h-11"
                    data-testid="portal-otp-verify-btn"
                    disabled={otpBusy || otpCode.length !== 6}
                  >
                    {otpBusy ? t('otpVerifyingBtn') : t('otpVerifyBtn')}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    data-testid="portal-otp-reset-btn"
                    disabled={otpBusy}
                    onClick={() => {
                      setOtpStep('email');
                      setOtpCode('');
                      setOtpNotice(null);
                      setOtpError(null);
                    }}
                  >
                    {t('otpResendBtn')}
                  </Button>
                </div>
              </form>
            )}
          </CardContent>
        </Card>
      )}

      {openView && (
        <article className="space-y-6" aria-labelledby="client-portal-title">
          <header className="space-y-3 rounded-xl border border-border bg-card p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-medium text-muted-foreground" data-testid="client-portal-org">
                {t('sharedBy', { org: openView.brand?.name ?? openView.org })}
              </p>
              <Badge variant="outline" data-testid="client-portal-expiry">
                {t('expiresOn', { date: formatDay(openView.expiresAt) })}
              </Badge>
            </div>
            <h1 id="client-portal-title" className="break-words text-xl font-semibold text-foreground" data-testid="client-portal-label">
              {openView.portalLabel}
            </h1>
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="secondary" data-testid="client-portal-progress">
                {t('progressSummary', { done: doneCount, total: openView.tasks.length })}
              </Badge>
              <span>{t('readOnlyHint')}</span>
            </div>
            {embeddedIntakeForm && (
              <nav
                aria-label={t('portalTabsLabel')}
                className="flex flex-wrap items-center gap-2 border-t border-border pt-3"
                data-testid="client-portal-tabs"
              >
                <Button
                  type="button"
                  aria-pressed={portalTab === 'overview'}
                  variant={portalTab === 'overview' ? 'default' : 'outline'}
                  size="sm"
                  className="min-h-11"
                  data-testid="client-portal-tab-overview"
                  onClick={() => setPortalTab('overview')}
                >
                  {t('tabOverview')}
                </Button>
                <Button
                  type="button"
                  aria-pressed={portalTab === 'request'}
                  variant={portalTab === 'request' ? 'default' : 'outline'}
                  size="sm"
                  className="min-h-11"
                  data-testid="client-portal-tab-request"
                  onClick={() => setPortalTab('request')}
                >
                  {t('tabSubmitRequest')}
                </Button>
              </nav>
            )}
          </header>

          {embeddedIntakeForm && portalTab === 'request' ? (
            <section aria-label={t('tabSubmitRequest')} data-testid="client-portal-intake-section">
              <PublicIntakeFormCard
                token={token}
                title={embeddedIntakeForm.title}
                description={embeddedIntakeForm.description}
                allowedFields={embeddedIntakeForm.allowedFields}
                customQuestions={embeddedIntakeForm.customQuestions}
                onInvalidLink={onRetry}
                testIdPrefix="portal-intake"
              />
            </section>
          ) : (
            <>
              {esignAcceptance && doneCount > 0 && (
                <section
                  aria-label={t('esignAcceptanceSection')}
                  data-testid="client-portal-esign-section"
                >
                  <Card>
                    <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
                      <div className="min-w-0 flex-1 space-y-1">
                        <h2 className="text-sm font-semibold text-foreground">{t('esignAcceptanceHeading')}</h2>
                        <p className="break-words text-xs text-muted-foreground">{esignAcceptance.title}</p>
                      </div>
                      <a
                        href={esignAcceptance.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={buttonVariants({ size: 'sm', variant: 'default', className: 'min-h-11' })}
                        data-testid="client-portal-esign-link"
                      >
                        {esignAcceptance.kind === 'verify'
                          ? t('esignVerifyButton')
                          : t('esignSignButton')}
                      </a>
                    </CardContent>
                  </Card>
                </section>
              )}

              {deliverables.length > 0 && (
                <section
                  className="space-y-3"
                  aria-label={t('deliverablesFilesSection')}
                  data-testid="client-portal-deliverables-section"
                >
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-xs font-semibold text-muted-foreground">
                      {t('deliverablesFilesSection')}
                    </h2>
                    <Badge variant="outline">{deliverables.length}</Badge>
                  </div>
                  {downloadError && <ErrorText>{downloadError}</ErrorText>}
                  <ul
                    className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card"
                    data-testid="client-portal-deliverables-list"
                  >
                    {deliverables.map((file) => (
                      <li
                        key={file.id}
                        data-testid={`portal-deliverable-row-${file.id}`}
                        className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <ProjectIcon name="file" className="size-4 shrink-0 text-muted-foreground" />
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium text-foreground">{file.filename}</p>
                            <p className="truncate text-xs text-muted-foreground tabular-nums">
                              {file.taskTitle} · {formatFileSize(file.sizeBytes, locale)}
                            </p>
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11"
                          loading={downloadingId === file.id}
                          disabled={downloadingId === file.id}
                          aria-label={`${t('deliverableDownloadBtn')}: ${file.filename}`}
                          data-testid={`portal-deliverable-download-${file.id}`}
                          onClick={() => void handleDeliverableDownload(file)}
                        >
                          <ProjectIcon name="download" />
                          <span>{t('deliverableDownloadBtn')}</span>
                        </Button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

          {openView.updates.length > 0 && (
            <section className="space-y-3" aria-label={t('updatesSection')} data-testid="client-portal-updates-section">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold text-muted-foreground">
                  {t('updatesSection')}
                </h2>
                <Badge variant="outline">{openView.updates.length}</Badge>
              </div>
              <div className="space-y-3">
                {openView.updates.map((update) => (
                  <Card key={update.id} data-testid={`portal-public-update-${update.id}`}>
                    <CardContent className="space-y-2 p-4">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <h3 className="break-words text-sm font-semibold text-foreground">{update.title}</h3>
                        <span className="text-xs text-muted-foreground">
                          {t('updatePublishedOn', { date: formatDay(update.publishedAt) })}
                        </span>
                      </div>
                      <p className="break-words whitespace-pre-line text-sm text-muted-foreground">
                        {update.bodyMd}
                      </p>
                    </CardContent>
                  </Card>
                ))}
              </div>
            </section>
          )}

          {milestones.length > 0 && (
            <PortalMilestoneProgressStrip
              milestones={milestones}
              selectedMilestoneId={activeMilestoneId}
              onSelectMilestone={setSelectedMilestoneId}
            />
          )}

          {openView.tasks.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyBody')} />
          ) : visibleTasks.length === 0 ? (
            <section className="space-y-3" aria-label={t('deliverablesSection')} data-testid="portal-milestone-empty">
              <Empty title={t('milestoneFilterEmptyTitle')} hint={t('milestoneFilterEmptyBody')} />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                onClick={() => setSelectedMilestoneId(null)}
              >
                {t('milestoneFilterAll')}
              </Button>
            </section>
          ) : (
            <section className="space-y-5" aria-label={t('deliverablesSection')}>
              {grouped.map((group) => (
                <div key={group.status} className="space-y-2.5" data-testid={`portal-status-group-${group.status}`}>
                  <div className="flex items-center justify-between gap-2">
                    {/* Capitals kept: the task status names are one or two words; the guard test watches the group (#6147). */}
                    <h2 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {tStatus(group.status)}
                    </h2>
                    <Badge variant="outline">{group.items.length}</Badge>
                  </div>
                  <div className="space-y-2.5">
                    {group.items.map((item) => (
                      <Card key={item.id} data-testid={`portal-task-card-${item.id}`}>
                        <CardContent className="space-y-2 p-4">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <h3 className="min-w-0 flex-1 break-words text-sm font-medium text-foreground">{item.title}</h3>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {item.latestVerdict && (
                                <Badge
                                  variant={verdictBadgeVariant(item.latestVerdict)}
                                  data-testid={`portal-task-verdict-${item.id}`}
                                >
                                  {t(`deliverableVerdicts.${item.latestVerdict}`)}
                                </Badge>
                              )}
                              <Badge variant={statusBadgeVariant(item.status)}>{tStatus(item.status)}</Badge>
                            </div>
                          </div>
                          {item.summary && (
                            <p className="break-words whitespace-pre-line text-sm text-muted-foreground">
                              {item.summary}
                            </p>
                          )}
                          {openView.showDueDate && item.due && (
                            <p className="text-xs text-muted-foreground" data-testid={`portal-task-due-${item.id}`}>
                              {t('dueOn', { date: formatDay(item.due) })}
                            </p>
                          )}
                          {(item.customFields?.length ?? 0) > 0 && (
                            <div
                              className="flex flex-wrap items-center gap-1.5 pt-1"
                              data-testid={`portal-task-custom-fields-${item.id}`}
                              aria-label={t('customFieldsSection')}
                            >
                              {(item.customFields ?? []).map((cf) => {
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
                        </CardContent>
                      </Card>
                    ))}
                  </div>
                </div>
              ))}
            </section>
          )}

          {(openView.allowClientFeedback || openView.feedback.length > 0) && (
            <section className="space-y-4" aria-label={t('feedbackSection')} data-testid="client-portal-feedback-section">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold text-muted-foreground">
                  {t('feedbackSection')}
                </h2>
                <Badge variant="outline">{openView.feedback.length}</Badge>
              </div>

              {openView.allowClientFeedback && (
                <Card>
                  <CardContent className="p-4">
                    <form
                      onSubmit={(e) => void handleFeedbackSubmit(e)}
                      className="space-y-3"
                      data-testid="client-portal-feedback-form"
                    >
                      {feedbackError && <ErrorText>{feedbackError}</ErrorText>}
                      {feedbackSuccess && (
                        <p
                          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
                          data-testid="portal-feedback-success"
                        >
                          {t('feedbackSubmitted')}
                        </p>
                      )}
                      <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <Label htmlFor="portal-feedback-deliverable">{t('feedbackDeliverableLabel')}</Label>
                          <NativeSelect
                            id="portal-feedback-deliverable"
                            data-testid="portal-feedback-deliverable"
                            value={feedbackTaskId}
                            onChange={(e) => setFeedbackTaskId(e.target.value)}
                            className="w-full [&>select]:min-h-11"
                          >
                            <NativeSelectOption value="">{t('feedbackGeneralOption')}</NativeSelectOption>
                            {openView.tasks.map((task) => (
                              <NativeSelectOption key={task.id} value={task.id}>
                                {task.title}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>
                        <div className="space-y-1.5">
                          <Label htmlFor="portal-feedback-verdict">{t('feedbackVerdictLabel')}</Label>
                          <NativeSelect
                            id="portal-feedback-verdict"
                            data-testid="portal-feedback-verdict"
                            value={feedbackVerdict}
                            onChange={(e) => setFeedbackVerdict(e.target.value as ProjectPortalFeedbackVerdict)}
                            className="w-full [&>select]:min-h-11"
                          >
                            {PROJECT_PORTAL_FEEDBACK_VERDICTS.map((verdict) => (
                              <NativeSelectOption key={verdict} value={verdict}>
                                {t(`feedbackVerdicts.${verdict}`)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="portal-feedback-author">{t('feedbackAuthorLabel')}</Label>
                        <Input
                          id="portal-feedback-author"
                          data-testid="portal-feedback-author"
                          required
                          maxLength={PROJECT_PORTAL_FEEDBACK_AUTHOR_MAX}
                          value={feedbackAuthor}
                          placeholder={t('feedbackAuthorPlaceholder')}
                          onChange={(e) => setFeedbackAuthor(e.target.value)}
                          className="min-h-11"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label htmlFor="portal-feedback-body">{t('feedbackBodyLabel')}</Label>
                        <Textarea
                          id="portal-feedback-body"
                          data-testid="portal-feedback-body"
                          rows={3}
                          required={feedbackVerdict === 'comment'}
                          maxLength={PROJECT_PORTAL_FEEDBACK_BODY_MAX}
                          value={feedbackBody}
                          placeholder={t('feedbackBodyPlaceholder')}
                          onChange={(e) => setFeedbackBody(e.target.value)}
                        />
                      </div>
                      <Button
                        type="submit"
                        className="min-h-11"
                        data-testid="portal-feedback-submit-btn"
                        disabled={
                          feedbackBusy ||
                          !feedbackAuthor.trim() ||
                          (feedbackVerdict === 'comment' && !feedbackBody.trim())
                        }
                      >
                        {feedbackBusy ? t('feedbackSubmittingBtn') : t('feedbackSubmitBtn')}
                      </Button>
                    </form>
                  </CardContent>
                </Card>
              )}

              {openView.feedback.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('feedbackListEmpty')}</p>
              ) : (
                <div className="space-y-2.5" data-testid="client-portal-feedback-list">
                  {openView.feedback.map((item) => {
                    const targetTitle = item.portalTaskId ? taskTitleById.get(item.portalTaskId) : undefined;
                    return (
                      <Card key={item.id} data-testid={`portal-public-feedback-${item.id}`}>
                        <CardContent className="space-y-2 p-4">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-medium text-foreground">{item.authorName}</span>
                              <Badge variant={verdictBadgeVariant(item.verdict)}>
                                {t(`feedbackVerdicts.${item.verdict}`)}
                              </Badge>
                              <Badge variant="outline">{t('feedbackExternalBadge')}</Badge>
                            </div>
                            <span className="text-xs text-muted-foreground">{formatDay(item.createdAt)}</span>
                          </div>
                          {targetTitle && (
                            <p className="text-xs font-medium text-muted-foreground">{targetTitle}</p>
                          )}
                          {item.body && (
                            <p className="break-words whitespace-pre-line text-sm text-foreground">{item.body}</p>
                          )}
                          {item.replyBody && (
                            <div
                              className="space-y-1 rounded-md border border-border bg-muted/40 p-3"
                              data-testid={`portal-public-feedback-reply-${item.id}`}
                            >
                              <p className="text-xs font-medium text-muted-foreground">
                                {t('feedbackTeamReplyLabel')}
                                {item.repliedAt ? ` - ${formatDay(item.repliedAt)}` : ''}
                              </p>
                              <p className="break-words whitespace-pre-line text-sm text-foreground">
                                {item.replyBody}
                              </p>
                            </div>
                          )}
                        </CardContent>
                      </Card>
                    );
                  })}
                </div>
              )}
            </section>
          )}
            </>
          )}
        </article>
      )}
    </main>
  );
}

export function PublicPortalPage({ token }: { token: string }) {
  useEffect(() => addNoindexMeta(document), []);
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: ['projects.portal.public.view', token],
    queryFn: () => loadProjectPortalView(token),
    enabled: token.trim().length > 0,
    retry: false,
    staleTime: 30_000,
  });

  let state: PublicPortalState;
  if (token.trim().length === 0) {
    state = { kind: 'invalid' };
  } else if (query.isPending) {
    state = { kind: 'loading' };
  } else if (query.isError) {
    state = { kind: 'error' };
  } else if (query.data.kind === 'invalid') {
    state = { kind: 'invalid' };
  } else if (query.data.kind === 'rateLimited') {
    state = { kind: 'rateLimited' };
  } else {
    state = { kind: 'ok', view: query.data.view };
  }

  return (
    <PublicPortalView
      state={state}
      token={token}
      onRetry={() => void query.refetch()}
      onOtpVerified={() => void query.refetch()}
      onFeedbackSubmitted={(feedback) => {
        queryClient.setQueryData(
          ['projects.portal.public.view', token],
          (prev: Awaited<ReturnType<typeof loadProjectPortalView>> | undefined) => {
            if (!prev || prev.kind !== 'ok' || prev.view.requiresEmailOtp) return prev;
            if (prev.view.feedback.some((item) => item.id === feedback.id)) return prev;
            return {
              kind: 'ok' as const,
              view: {
                ...prev.view,
                tasks: feedback.portalTaskId
                  ? prev.view.tasks.map((task) =>
                      task.id === feedback.portalTaskId
                        ? { ...task, latestVerdict: feedback.verdict }
                        : task,
                    )
                  : prev.view.tasks,
                feedback: [feedback, ...prev.view.feedback],
              },
            };
          },
        );
        void query.refetch();
      }}
    />
  );
}

export function PublicPortalHashPage() {
  const token = useSyncExternalStore(subscribeToPortalHash, portalTokenOfHash, () => null);
  return <PublicPortalPage token={token ?? ''} />;
}
