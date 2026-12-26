// SPDX-License-Identifier: AGPL-3.0-only
// Public read-only Client Portal view (/-/portal/:token and /-/portal#<token>, #5893 Slice 1, #5894 Slice 2, #6284, parent #2603, ADR-0062).
// Zero internal workspace chrome, zero links to /$slug/*, POST-only token lookup, 2-step 6-digit email OTP,
// published status updates (zero raw HTML), opt-in tainted client feedback, and noindex meta.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_PORTAL_FEEDBACK_AUTHOR_MAX,
  PROJECT_PORTAL_FEEDBACK_BODY_MAX,
  PROJECT_PORTAL_FEEDBACK_VERDICTS,
  vietnamToday,
  type ProjectPortalFeedbackVerdict,
  type ProjectPortalProofDecideResult,
  type ProjectPortalPublicChangeOrder,
  type ProjectPortalPublicCsatRating,
  type ProjectPortalPublicDefectTicket,
  type ProjectPortalPublicDeliverable,
  type ProjectPortalPublicDocumentRequest,
  type ProjectPortalPublicFeedback,
  type ProjectPortalPublicProofPin,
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
import { PortalBrandHeader } from '../components/projects/portal-brand-header.tsx';
import { PortalChangeOrdersCard } from '../components/projects/portal-change-orders-card.tsx';
import { PortalDeliverableCard } from '../components/projects/portal-deliverable-card.tsx';
import { PortalDrawingsSection } from '../components/projects/portal-drawings-section.tsx';
import { PortalDocumentRequestsChecklist } from '../components/projects/portal-document-requests-checklist.tsx';
import { PortalHandoverCsatCard } from '../components/projects/portal-handover-csat-card.tsx';
import { PortalMilestoneProgressStrip } from '../components/projects/portal-milestone-progress-strip.tsx';
import { PortalPaymentStripCard } from '../components/projects/portal-payment-strip-card.tsx';
import { PortalProofingSection } from '../components/projects/portal-proofing-section.tsx';
import { PortalPunchHandoverSection } from '../components/projects/portal-punch-handover-section.tsx';
import { PortalRetainerStatementCard } from '../components/projects/portal-retainer-statement-card.tsx';
import { ProjectPortalSiteLogs } from '../components/projects/project-portal-site-logs.tsx';
import { PortalWarrantyCard } from '../components/projects/portal-warranty-card.tsx';
import { PortalWikiGuideCard } from '../components/projects/portal-wiki-guide-card.tsx';
import { SafeRoadmapMarkdown } from '../components/roadmap-markdown.tsx';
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
  isPortalHandoverUpdate,
  isSafePortalBrandLogo,
  loadProjectPortalView,
  matchesPortalApprovalFilter,
  normalizePortalBrandAccent,
  portalBrandAccentStyle,
  portalTokenOfHash,
  requestProjectPortalOtp,
  submitProjectPortalFeedback,
  subscribeToPortalHash,
  summarizePortalPublicApprovals,
  verifyProjectPortalOtp,
  type PortalDeliverableApprovalFilter,
} from '../lib/project-portal.ts';
import { PublicIntakeFormCard } from './public-intake.tsx';

export type PublicPortalState =
  | { kind: 'loading' }
  | { kind: 'ok'; view: ProjectPortalPublicView }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

function verdictBadgeVariant(verdict: ProjectPortalFeedbackVerdict): 'success' | 'warning' | 'outline' {
  if (verdict === 'approved') return 'success';
  if (verdict === 'changes_requested') return 'warning';
  return 'outline';
}

const APPROVAL_FILTER_ORDER: readonly PortalDeliverableApprovalFilter[] = [
  'all',
  'approved',
  'changes_requested',
  'awaiting',
];

export function PublicPortalView({
  state,
  token = '',
  onRetry,
  onOtpVerified,
  onFeedbackSubmitted,
  onDocumentRequestUploaded,
  onChangeOrderDecided,
  onCsatSubmitted,
  onDefectSubmitted,
  onDefectUpdated,
  onProofPinCreated,
  onProofDecided,
  initialApprovalFilter = 'all',
  initialTab = 'overview',
}: {
  state: PublicPortalState;
  token?: string | undefined;
  onRetry?: (() => void) | undefined;
  onOtpVerified?: (() => void) | undefined;
  onFeedbackSubmitted?: ((feedback: ProjectPortalPublicFeedback) => void) | undefined;
  onDocumentRequestUploaded?: ((docRequest: ProjectPortalPublicDocumentRequest) => void) | undefined;
  onChangeOrderDecided?: ((changeOrder: ProjectPortalPublicChangeOrder) => void) | undefined;
  onCsatSubmitted?: ((rating: ProjectPortalPublicCsatRating) => void) | undefined;
  onDefectSubmitted?: ((ticket: ProjectPortalPublicDefectTicket) => void) | undefined;
  onDefectUpdated?: ((ticket: ProjectPortalPublicDefectTicket) => void) | undefined;
  onProofPinCreated?: ((proofId: string, pin: ProjectPortalPublicProofPin) => void) | undefined;
  onProofDecided?: ((proof: ProjectPortalProofDecideResult['proof']) => void) | undefined;
  initialApprovalFilter?: PortalDeliverableApprovalFilter | undefined;
  initialTab?: 'overview' | 'request' | undefined;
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
  const [approvalFilter, setApprovalFilter] = useState<PortalDeliverableApprovalFilter>(initialApprovalFilter);
  const activeMilestoneId =
    selectedMilestoneId && milestones.some((ms) => ms.id === selectedMilestoneId)
      ? selectedMilestoneId
      : null;

  const milestoneFilteredTasks = useMemo(() => {
    if (!openView) return [];
    return activeMilestoneId
      ? openView.tasks.filter((item) => item.milestoneId === activeMilestoneId)
      : openView.tasks;
  }, [openView, activeMilestoneId]);

  const approvalSummary = useMemo(
    () => summarizePortalPublicApprovals(openView?.tasks ?? [], openView?.feedback ?? []),
    [openView?.tasks, openView?.feedback],
  );

  const visibleApprovalCounts = useMemo(
    () => summarizePortalPublicApprovals(milestoneFilteredTasks, openView?.feedback ?? []),
    [milestoneFilteredTasks, openView?.feedback],
  );

  const visibleTasks = useMemo(
    () =>
      milestoneFilteredTasks.filter((item) =>
        matchesPortalApprovalFilter(item, approvalFilter, openView?.feedback ?? []),
      ),
    [milestoneFilteredTasks, approvalFilter, openView?.feedback],
  );

  const grouped = openView ? groupPortalTasksByStatus(visibleTasks) : [];
  const handoverUpdates = useMemo(
    () => (openView ? openView.updates.filter((item) => isPortalHandoverUpdate(item)) : []),
    [openView],
  );
  const statusUpdates = useMemo(
    () => (openView ? openView.updates.filter((item) => !isPortalHandoverUpdate(item)) : []),
    [openView],
  );
  const doneCount = openView ? openView.tasks.filter((item) => item.status === 'done').length : 0;
  const deliverables = openView?.deliverables ?? [];
  const documentRequests = openView?.documentRequests ?? [];
  const changeOrders = openView?.changeOrders ?? [];
  const embeddedIntakeForm = openView?.intakeForm ?? null;
  const esignAcceptance =
    openView?.esignAcceptance &&
    openView.esignAcceptance.url.startsWith('/-/sign/') &&
    !openView.esignAcceptance.url.includes('..') &&
    !openView.esignAcceptance.url.includes('//')
      ? openView.esignAcceptance
      : null;

  const milestoneNameById = useMemo(
    () => new Map<string, string>(milestones.map((ms) => [ms.id, ms.name])),
    [milestones],
  );
  const taskTitleById = useMemo(
    () => new Map<string, string>(openView ? openView.tasks.map((item) => [item.id, item.title]) : []),
    [openView],
  );
  const deliverablesByTaskId = useMemo(() => {
    const map = new Map<string, ProjectPortalPublicDeliverable[]>();
    for (const file of deliverables) {
      const list = map.get(file.portalTaskId) ?? [];
      list.push(file);
      map.set(file.portalTaskId, list);
    }
    return map;
  }, [deliverables]);
  const feedbackByTaskId = useMemo(() => {
    const map = new Map<string, ProjectPortalPublicFeedback[]>();
    if (!openView) return map;
    for (const item of openView.feedback) {
      if (!item.portalTaskId || !taskTitleById.has(item.portalTaskId)) continue;
      const list = map.get(item.portalTaskId) ?? [];
      list.push(item);
      map.set(item.portalTaskId, list);
    }
    return map;
  }, [openView, taskTitleById]);
  const generalFeedback = useMemo(() => {
    if (!openView) return [];
    return openView.feedback.filter((item) => !item.portalTaskId || !taskTitleById.has(item.portalTaskId));
  }, [openView, taskTitleById]);

  const [portalTab, setPortalTab] = useState<'overview' | 'request'>(initialTab);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const [otpStep, setOtpStep] = useState<'email' | 'code'>('email');
  const [otpEmail, setOtpEmail] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpBusy, setOtpBusy] = useState(false);
  const [otpNotice, setOtpNotice] = useState<string | null>(null);
  const [otpError, setOtpError] = useState<string | null>(null);

  const [feedbackTaskId, setFeedbackTaskId] = useState('');
  const [feedbackVerdict, setFeedbackVerdict] = useState<ProjectPortalFeedbackVerdict>('comment');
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
    setPortalTab(initialTab);
    setSelectedMilestoneId(null);
    setApprovalFilter(initialApprovalFilter);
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
        <Card
          className="overflow-hidden"
          style={portalBrandAccentStyle(view.brand?.accent)}
          data-testid="client-portal-otp-required"
        >
          {normalizePortalBrandAccent(view.brand?.accent) && (
            <div
              aria-hidden="true"
              data-testid="portal-otp-brand-accent-stripe"
              className="h-1.5 w-full bg-[var(--portal-brand-accent)]"
            />
          )}
          <CardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                {isSafePortalBrandLogo(view.brand?.logo) && (
                  <img
                    src={view.brand.logo}
                    alt={view.brand?.name?.trim() || view.org}
                    className="h-7 w-auto max-w-32 shrink-0 rounded object-contain"
                    data-testid="portal-otp-brand-logo"
                  />
                )}
                <p className="truncate text-xs font-medium text-muted-foreground">
                  {t('sharedBy', { org: view.brand?.name?.trim() || view.org })}
                </p>
              </div>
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
        <article
          className="space-y-6"
          aria-labelledby="client-portal-title"
          style={portalBrandAccentStyle(openView.brand?.accent)}
        >
          <PortalBrandHeader
            brand={openView.brand}
            org={openView.org}
            portalLabel={openView.portalLabel}
            expiresAt={openView.expiresAt}
            doneCount={doneCount}
            totalTaskCount={openView.tasks.length}
            approvalSummary={approvalSummary}
            embeddedIntakeTab={
              embeddedIntakeForm
                ? {
                    activeTab: portalTab,
                    onSelectTab: setPortalTab,
                  }
                : undefined
            }
          />

          {embeddedIntakeForm && portalTab === 'request' ? (
            <section aria-label={t('tabSubmitRequest')} data-testid="client-portal-intake-section">
              <PublicIntakeFormCard
                token={token}
                title={embeddedIntakeForm.title}
                description={embeddedIntakeForm.description}
                allowedFields={embeddedIntakeForm.allowedFields}
                customQuestions={embeddedIntakeForm.customQuestions}
                brand={openView.brand}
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
                        referrerPolicy="no-referrer"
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

              {openView.paymentStrip && (
                <PortalPaymentStripCard paymentStrip={openView.paymentStrip} />
              )}

              {openView.retainerStatement && (
                <PortalRetainerStatementCard retainerStatement={openView.retainerStatement} />
              )}

              {openView.wikiGuide && (
                <PortalWikiGuideCard wikiGuide={openView.wikiGuide} />
              )}

              {documentRequests.length > 0 && (
                <PortalDocumentRequestsChecklist
                  requests={documentRequests}
                  token={token}
                  showDueDate={openView.showDueDate}
                  taskTitleById={taskTitleById}
                  defaultUploaderName={feedbackAuthor}
                  onUploaderNameChange={setFeedbackAuthor}
                  onUploaded={onDocumentRequestUploaded}
                  onOtpRequired={onRetry}
                  onInvalidLink={onRetry}
                  onRefresh={onRetry}
                />
              )}

              {changeOrders.length > 0 && (
                <PortalChangeOrdersCard
                  changeOrders={changeOrders}
                  token={token}
                  esignAcceptance={esignAcceptance}
                  defaultSignerName={feedbackAuthor}
                  onSignerNameChange={setFeedbackAuthor}
                  onDecided={onChangeOrderDecided}
                  onOtpRequired={onRetry}
                  onInvalidLink={onRetry}
                  onRefresh={onRetry}
                />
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

          {handoverUpdates.length > 0 && (
            <section
              className="space-y-3"
              aria-label={t('handoverSection')}
              data-testid="client-portal-handover-section"
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold text-muted-foreground">
                  {t('handoverSection')}
                </h2>
                <Badge variant="success">{handoverUpdates.length}</Badge>
              </div>
              {esignAcceptance && (
                <div
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3"
                  data-testid="client-portal-handover-esign-bar"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="text-xs font-medium text-foreground">{esignAcceptance.title}</p>
                    <p className="text-xs text-muted-foreground">
                      {esignAcceptance.kind === 'verify'
                        ? t('handoverEsignVerifiedHint')
                        : t('handoverEsignSignHint')}
                    </p>
                  </div>
                  <a
                    href={esignAcceptance.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    referrerPolicy="no-referrer"
                    className={buttonVariants({ size: 'sm', variant: 'outline', className: 'min-h-11' })}
                    data-testid="client-portal-handover-esign-link"
                  >
                    {esignAcceptance.kind === 'verify'
                      ? t('esignVerifyButton')
                      : t('esignSignButton')}
                  </a>
                </div>
              )}
              <div className="space-y-3">
                {handoverUpdates.map((update) => (
                  <Card
                    key={update.id}
                    className="border-primary/30"
                    data-testid={`portal-public-handover-${update.id}`}
                  >
                    <CardContent className="space-y-3 p-4" data-testid={`portal-public-update-${update.id}`}>
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          <Badge variant="success">{t('handoverBadge')}</Badge>
                          <h3 className="break-words text-sm font-semibold text-foreground">{update.title}</h3>
                        </div>
                        <span className="text-xs text-muted-foreground">
                          {t('updatePublishedOn', { date: formatDay(update.publishedAt) })}
                        </span>
                      </div>
                      <SafeRoadmapMarkdown markdown={update.bodyMd} />
                    </CardContent>
                  </Card>
                ))}
              </div>
            </section>
          )}

          {statusUpdates.length > 0 && (
            <section className="space-y-3" aria-label={t('updatesSection')} data-testid="client-portal-updates-section">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-xs font-semibold text-muted-foreground">
                  {t('updatesSection')}
                </h2>
                <Badge variant="outline">{statusUpdates.length}</Badge>
              </div>
              <div className="space-y-3">
                {statusUpdates.map((update) => (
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

          {openView.tasks.length > 0 && (
            <div
              role="group"
              aria-label={t('approvalFilterLabel')}
              className="flex flex-wrap items-center gap-2"
              data-testid="portal-approval-filter-pills"
            >
              {APPROVAL_FILTER_ORDER.map((filterKey) => {
                const count =
                  filterKey === 'all'
                    ? visibleApprovalCounts.total
                    : filterKey === 'approved'
                      ? visibleApprovalCounts.approved
                      : filterKey === 'changes_requested'
                        ? visibleApprovalCounts.changesRequested
                        : visibleApprovalCounts.awaiting;
                const active = approvalFilter === filterKey;
                return (
                  <Button
                    key={filterKey}
                    type="button"
                    size="sm"
                    variant={active ? 'default' : 'outline'}
                    aria-pressed={active}
                    className="min-h-11 gap-1.5"
                    data-testid={`portal-approval-filter-${filterKey}`}
                    onClick={() => setApprovalFilter(filterKey)}
                  >
                    <span>{t(`approvalFilters.${filterKey}`)}</span>
                    <Badge variant={active ? 'secondary' : 'outline'} className="tabular-nums">
                      {count}
                    </Badge>
                  </Button>
                );
              })}
            </div>
          )}

          {openView.tasks.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyBody')} />
          ) : visibleTasks.length === 0 ? (
            <section className="space-y-3" aria-label={t('deliverablesSection')} data-testid="portal-milestone-empty">
              <Empty
                title={approvalFilter !== 'all' ? t('approvalFilterEmptyTitle') : t('milestoneFilterEmptyTitle')}
                hint={approvalFilter !== 'all' ? t('approvalFilterEmptyBody') : t('milestoneFilterEmptyBody')}
              />
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                data-testid="portal-filter-reset-btn"
                onClick={() => {
                  setSelectedMilestoneId(null);
                  setApprovalFilter('all');
                }}
              >
                {approvalFilter !== 'all' ? t('approvalFilterResetBtn') : t('milestoneFilterAll')}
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
                      <PortalDeliverableCard
                        key={item.id}
                        task={item}
                        token={token}
                        showDueDate={openView.showDueDate}
                        allowClientFeedback={openView.allowClientFeedback}
                        milestoneName={item.milestoneId ? (milestoneNameById.get(item.milestoneId) ?? null) : null}
                        deliverableFiles={deliverablesByTaskId.get(item.id) ?? []}
                        feedbackItems={feedbackByTaskId.get(item.id) ?? []}
                        downloadingFileId={downloadingId}
                        onDownloadFile={(file) => void handleDeliverableDownload(file)}
                        defaultAuthorName={feedbackAuthor}
                        onAuthorNameChange={setFeedbackAuthor}
                        onFeedbackSubmitted={onFeedbackSubmitted}
                        onInvalidLink={onRetry}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </section>
          )}

          {(openView.drawings?.length ?? 0) > 0 && (
            <PortalDrawingsSection
              drawings={openView.drawings ?? []}
              token={token}
              onOtpRequired={onRetry}
              onInvalidLink={onRetry}
            />
          )}

          {(openView.proofs?.length ?? 0) > 0 && (
            <PortalProofingSection
              proofs={openView.proofs ?? []}
              allowProofFeedback={openView.allowClientFeedback}
              token={token}
              defaultAuthorName={feedbackAuthor}
              onAuthorNameChange={setFeedbackAuthor}
              onPinCreated={onProofPinCreated}
              onProofDecided={onProofDecided}
              onOtpRequired={onRetry}
              onInvalidLink={onRetry}
              onRefresh={onRetry}
            />
          )}

          {(Boolean(openView.punchReadiness) || (openView.handovers?.length ?? 0) > 0) && (
            <PortalPunchHandoverSection
              punchReadiness={openView.punchReadiness}
              handovers={openView.handovers}
            />
          )}

          {(openView.siteLogs?.length ?? 0) > 0 && (
            <ProjectPortalSiteLogs
              siteLogs={openView.siteLogs ?? []}
              token={token}
              onOtpRequired={onRetry}
              onInvalidLink={onRetry}
            />
          )}

          {openView.csat && (
            <PortalHandoverCsatCard
              csat={openView.csat}
              milestones={milestones}
              paymentMilestones={openView.paymentStrip?.milestones}
              retainerCycles={openView.retainerStatement?.cycles}
              token={token}
              defaultAuthorName={feedbackAuthor}
              onAuthorNameChange={setFeedbackAuthor}
              onSubmitted={onCsatSubmitted}
              onOtpRequired={onRetry}
              onInvalidLink={onRetry}
              onRefresh={onRetry}
            />
          )}

          {(Boolean(openView.warrantyCard) ||
            Boolean(openView.allowDefectIntake) ||
            (openView.defectTickets?.length ?? 0) > 0) && (
            <PortalWarrantyCard
              warrantyCard={openView.warrantyCard ?? null}
              allowDefectIntake={openView.allowDefectIntake ?? openView.warrantyCard?.allowDefectIntake ?? false}
              defectTickets={openView.defectTickets ?? []}
              token={token}
              defaultReporterName={feedbackAuthor}
              onReporterNameChange={setFeedbackAuthor}
              onDefectSubmitted={onDefectSubmitted}
              onDefectUpdated={onDefectUpdated}
              onOtpRequired={onRetry}
              onInvalidLink={onRetry}
              onRefresh={onRetry}
            />
          )}

          {(openView.allowClientFeedback || generalFeedback.length > 0) && (
            <section className="space-y-4" aria-label={t('feedbackSection')} data-testid="client-portal-feedback-section">
              <div className="flex items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <h2 className="text-xs font-semibold text-muted-foreground">
                    {t('generalFeedbackHeading')}
                  </h2>
                  <p className="text-xs text-muted-foreground">{t('generalFeedbackHint')}</p>
                </div>
                <Badge variant="outline">{generalFeedback.length}</Badge>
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

              {generalFeedback.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('feedbackListEmpty')}</p>
              ) : (
                <div className="space-y-2.5" data-testid="client-portal-feedback-list">
                  {generalFeedback.map((item) => {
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
                  ? prev.view.tasks.map((task) => {
                      if (task.id !== feedback.portalTaskId) return task;
                      // A follow-up plain comment must never overwrite an existing approval or changes-requested decision.
                      const keepExistingDecision =
                        feedback.verdict === 'comment' &&
                        (task.latestVerdict === 'approved' || task.latestVerdict === 'changes_requested');
                      return keepExistingDecision ? task : { ...task, latestVerdict: feedback.verdict };
                    })
                  : prev.view.tasks,
                feedback: [feedback, ...prev.view.feedback],
              },
            };
          },
        );
        void query.refetch();
      }}
      onDocumentRequestUploaded={(docRequest) => {
        queryClient.setQueryData(
          ['projects.portal.public.view', token],
          (prev: Awaited<ReturnType<typeof loadProjectPortalView>> | undefined) => {
            if (!prev || prev.kind !== 'ok' || prev.view.requiresEmailOtp) return prev;
            const current = prev.view.documentRequests ?? [];
            const exists = current.some((item) => item.id === docRequest.id);
            const nextList = exists
              ? current.map((item) => (item.id === docRequest.id ? docRequest : item))
              : [...current, docRequest];
            return {
              kind: 'ok' as const,
              view: {
                ...prev.view,
                documentRequests: nextList,
              },
            };
          },
        );
        void query.refetch();
      }}
      onChangeOrderDecided={(changeOrder) => {
        queryClient.setQueryData(
          ['projects.portal.public.view', token],
          (prev: Awaited<ReturnType<typeof loadProjectPortalView>> | undefined) => {
            if (!prev || prev.kind !== 'ok' || prev.view.requiresEmailOtp) return prev;
            const current = prev.view.changeOrders ?? [];
            const exists = current.some((item) => item.id === changeOrder.id);
            const nextList = exists
              ? current.map((item) => (item.id === changeOrder.id ? changeOrder : item))
              : [...current, changeOrder];
            return {
              kind: 'ok' as const,
              view: {
                ...prev.view,
                changeOrders: nextList,
              },
            };
          },
        );
        void query.refetch();
      }}
      onCsatSubmitted={(rating) => {
        queryClient.setQueryData(
          ['projects.portal.public.view', token],
          (prev: Awaited<ReturnType<typeof loadProjectPortalView>> | undefined) => {
            if (!prev || prev.kind !== 'ok' || prev.view.requiresEmailOtp || !prev.view.csat) return prev;
            const current = prev.view.csat.ratings ?? [];
            if (current.some((item) => item.id === rating.id)) return prev;
            return {
              kind: 'ok' as const,
              view: {
                ...prev.view,
                csat: {
                  ...prev.view.csat,
                  ratings: [rating, ...current],
                },
              },
            };
          },
        );
        void query.refetch();
      }}
      onDefectSubmitted={(ticket) => {
        queryClient.setQueryData(
          ['projects.portal.public.view', token],
          (prev: Awaited<ReturnType<typeof loadProjectPortalView>> | undefined) => {
            if (!prev || prev.kind !== 'ok' || prev.view.requiresEmailOtp) return prev;
            const current = prev.view.defectTickets ?? [];
            if (current.some((item) => item.id === ticket.id)) return prev;
            return {
              kind: 'ok' as const,
              view: {
                ...prev.view,
                defectTickets: [ticket, ...current],
              },
            };
          },
        );
        void query.refetch();
      }}
      onDefectUpdated={(ticket) => {
        queryClient.setQueryData(
          ['projects.portal.public.view', token],
          (prev: Awaited<ReturnType<typeof loadProjectPortalView>> | undefined) => {
            if (!prev || prev.kind !== 'ok' || prev.view.requiresEmailOtp) return prev;
            const current = prev.view.defectTickets ?? [];
            const exists = current.some((item) => item.id === ticket.id);
            return {
              kind: 'ok' as const,
              view: {
                ...prev.view,
                defectTickets: exists
                  ? current.map((item) => (item.id === ticket.id ? ticket : item))
                  : [ticket, ...current],
              },
            };
          },
        );
        void query.refetch();
      }}
      onProofPinCreated={(proofId, pin) => {
        queryClient.setQueryData(
          ['projects.portal.public.view', token],
          (prev: Awaited<ReturnType<typeof loadProjectPortalView>> | undefined) => {
            if (!prev || prev.kind !== 'ok' || prev.view.requiresEmailOtp) return prev;
            const current = prev.view.proofs ?? [];
            return {
              kind: 'ok' as const,
              view: {
                ...prev.view,
                proofs: current.map((proof) => {
                  if (proof.id !== proofId) return proof;
                  return {
                    ...proof,
                    revisions: proof.revisions.map((rev) => {
                      if (rev.id !== pin.revisionId) return rev;
                      if (rev.pins.some((item) => item.id === pin.id)) return rev;
                      return { ...rev, pins: [...rev.pins, pin] };
                    }),
                  };
                }),
              },
            };
          },
        );
        void query.refetch();
      }}
      onProofDecided={(decided) => {
        queryClient.setQueryData(
          ['projects.portal.public.view', token],
          (prev: Awaited<ReturnType<typeof loadProjectPortalView>> | undefined) => {
            if (!prev || prev.kind !== 'ok' || prev.view.requiresEmailOtp) return prev;
            const current = prev.view.proofs ?? [];
            return {
              kind: 'ok' as const,
              view: {
                ...prev.view,
                proofs: current.map((proof) =>
                  proof.id === decided.id
                    ? {
                        ...proof,
                        status: decided.status,
                        decision: decided.decision,
                        decisionRevisionId: decided.decisionRevisionId,
                        decisionNote: decided.decisionNote,
                        decidedVia: decided.decidedVia,
                        decidedByName: decided.decidedByName,
                        decidedAt: decided.decidedAt,
                        tainted: decided.tainted,
                        updatedAt: decided.updatedAt,
                      }
                    : proof,
                ),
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
