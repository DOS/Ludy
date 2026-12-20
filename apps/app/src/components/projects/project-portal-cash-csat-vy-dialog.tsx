// SPDX-License-Identifier: AGPL-3.0-only
// Wave 35A Slice 3 (#10913): On-demand metered @Vy Payment-Nudge & CSAT Recovery / Testimonial Drafter dialog.
// Strictly Vy (gm) only, zero DB writes, zero outbound sends, copy-only editable draft,
// lazy-mounted (#9293), org & cache-epoch guarded (#9331/#9364), >= 44px mobile touch targets,
// accessible tablist keyboard navigation, visible role="status" tainted/human-approval banner,
// and 100% deterministic fallback when AI is off, paused, budget-exhausted, busy, or refused.
import { useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_PORTAL_CASH_CSAT_BODY_MAX,
  PROJECT_PORTAL_CASH_CSAT_CHANNELS,
  PROJECT_PORTAL_CASH_CSAT_SUBJECT_MAX,
  type ProjectPortalCashCsatAiState,
  type ProjectPortalCashCsatChannel,
  type ProjectPortalCashCsatDraftMode,
  type ProjectPortalCashCsatVyDraftResult,
} from '@ludy/kernel-contract';
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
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
import { Textarea } from '@ludy/ui/components/textarea';
import * as apiModule from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import {
  captureCurrentOrg,
  isSameProjectOrgEpoch,
  type ProjectOrgEpochGuard,
} from '../../lib/project-optimistic.ts';
import { formatDecimalMoney } from '../../lib/projects-time.ts';
import { toast } from '../../lib/toast.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export interface ProjectPortalCashCsatVyDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug?: string | undefined;
  projectId: string;
  portalLinkId?: string | undefined;
  mode: ProjectPortalCashCsatDraftMode;
  milestoneId?: string | undefined;
  ratingId?: string | undefined;
  initialChannel?: ProjectPortalCashCsatChannel | undefined;
  initialResult?: ProjectPortalCashCsatVyDraftResult | null | undefined;
}

type CashCsatFallbackNoticeKey =
  | 'fallbackEmpty'
  | 'fallbackAiOff'
  | 'fallbackPaused'
  | 'fallbackBudget'
  | 'fallbackBusy'
  | 'fallbackRefused'
  | 'fallbackUnavailable';

export function resolveCashCsatFallbackNoticeKey(
  aiState: ProjectPortalCashCsatAiState,
): CashCsatFallbackNoticeKey | null {
  switch (aiState) {
    case 'empty':
      return 'fallbackEmpty';
    case 'off':
      return 'fallbackAiOff';
    case 'paused':
      return 'fallbackPaused';
    case 'budget':
      return 'fallbackBudget';
    case 'busy':
      return 'fallbackBusy';
    case 'refused':
      return 'fallbackRefused';
    case 'failed':
      return 'fallbackUnavailable';
    case 'ok':
      return null;
  }
}

export function formatCashCsatDraftForClipboard(
  channel: ProjectPortalCashCsatChannel,
  subjectPrefix: string,
  subject: string,
  body: string,
): string {
  const cleanBody = body.trim();
  if (channel !== 'email') return cleanBody;
  const cleanSubject = subject.trim();
  if (!cleanSubject) return cleanBody;
  if (!cleanBody) return `${subjectPrefix}: ${cleanSubject}`;
  return `${subjectPrefix}: ${cleanSubject}\n\n${cleanBody}`;
}

function resolveVyClient(slug: string | undefined): typeof apiModule.client {
  if (slug) {
    try {
      if (typeof apiModule.clientForOrg === 'function') {
        return apiModule.clientForOrg(slug);
      }
    } catch {
      // Partial test mocks of lib/api.ts may omit clientForOrg; fall back to client.
    }
  }
  return apiModule.client;
}

function safeErrorMessage(err: unknown): string {
  try {
    if (typeof apiModule.errorMessage === 'function') {
      return apiModule.errorMessage(err);
    }
  } catch {
    // Partial test mocks of lib/api.ts may omit errorMessage.
  }
  return err instanceof Error ? err.message : String(err);
}

function ProjectPortalCashCsatVyDialogContent({
  open,
  onOpenChange,
  slug,
  projectId,
  portalLinkId,
  mode,
  milestoneId,
  ratingId,
  initialChannel = 'zalo_oa',
  initialResult = null,
}: ProjectPortalCashCsatVyDialogProps) {
  const t = useTranslations('projects.portal.vyCashCsat');
  const tc = useTranslations('common');
  const localeRaw = useLocale();
  const locale: 'vi' | 'en' = localeRaw.toLowerCase().startsWith('en') ? 'en' : 'vi';
  const queryClient = useQueryClient();

  const ids = useId();
  const subjectInputId = `${ids}-subject`;
  const bodyInputId = `${ids}-body`;
  const panelId = `${ids}-tabpanel`;

  const [channel, setChannel] = useState<ProjectPortalCashCsatChannel>(
    initialResult?.channel ?? initialChannel,
  );
  const [pending, setPending] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [result, setResult] = useState<ProjectPortalCashCsatVyDraftResult | null>(initialResult);
  const [subjectDraft, setSubjectDraft] = useState(initialResult?.subject ?? '');
  const [bodyDraft, setBodyDraft] = useState(initialResult?.messageBody ?? '');
  const [copyStatus, setCopyStatus] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const tabRefs = useRef<Record<ProjectPortalCashCsatChannel, HTMLButtonElement | null>>({
    email: null,
    zalo_oa: null,
    portal_reply: null,
  });
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const scopeRef = useRef({ slug, projectId, portalLinkId, mode, milestoneId, ratingId });
  scopeRef.current = { slug, projectId, portalLinkId, mode, milestoneId, ratingId };
  const prevSlugRef = useRef(slug);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  const fetchDraft = useCallback(
    async (targetChannel: ProjectPortalCashCsatChannel) => {
      const reqSeq = requestSeqRef.current + 1;
      requestSeqRef.current = reqSeq;

      const capturedSlug = slug;
      const capturedProjectId = projectId;
      const capturedPortalLinkId = portalLinkId;
      const capturedMode = mode;
      const capturedMilestoneId = milestoneId;
      const capturedRatingId = ratingId;
      const guard: ProjectOrgEpochGuard = {
        originOrg: captureCurrentOrg(),
        originEpoch: getCacheEpoch(queryClient),
      };

      setPending(true);
      setErrorText(null);
      setCopyStatus(null);

      try {
        const orgClient = resolveVyClient(capturedSlug);
        const response = await orgClient.projects.portal.vyCashCsatDraft({
          projectId: capturedProjectId,
          ...(capturedPortalLinkId ? { portalLinkId: capturedPortalLinkId } : {}),
          mode: capturedMode,
          channel: targetChannel,
          locale,
          ...(capturedMode === 'payment_nudge' && capturedMilestoneId
            ? { milestoneId: capturedMilestoneId }
            : {}),
          ...(capturedMode !== 'payment_nudge' && capturedRatingId
            ? { ratingId: capturedRatingId }
            : {}),
        });

        const isFresh =
          mountedRef.current &&
          requestSeqRef.current === reqSeq &&
          scopeRef.current.slug === capturedSlug &&
          scopeRef.current.projectId === capturedProjectId &&
          scopeRef.current.portalLinkId === capturedPortalLinkId &&
          scopeRef.current.mode === capturedMode &&
          scopeRef.current.milestoneId === capturedMilestoneId &&
          scopeRef.current.ratingId === capturedRatingId &&
          isSameProjectOrgEpoch(queryClient, guard);

        if (!isFresh) {
          if (mountedRef.current && requestSeqRef.current === reqSeq) {
            setPending(false);
          }
          return;
        }

        setResult(response);
        setSubjectDraft(response.subject ?? '');
        setBodyDraft(response.messageBody);
        setPending(false);
      } catch (err: unknown) {
        const isFresh =
          mountedRef.current &&
          requestSeqRef.current === reqSeq &&
          scopeRef.current.slug === capturedSlug &&
          scopeRef.current.projectId === capturedProjectId &&
          scopeRef.current.portalLinkId === capturedPortalLinkId &&
          scopeRef.current.mode === capturedMode &&
          scopeRef.current.milestoneId === capturedMilestoneId &&
          scopeRef.current.ratingId === capturedRatingId &&
          isSameProjectOrgEpoch(queryClient, guard);

        if (!isFresh) {
          if (mountedRef.current && requestSeqRef.current === reqSeq) {
            setPending(false);
          }
          return;
        }

        setErrorText(safeErrorMessage(err));
        setPending(false);
      }
    },
    [slug, projectId, portalLinkId, mode, milestoneId, ratingId, locale, queryClient],
  );

  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      requestSeqRef.current += 1;
      setResult(null);
      setSubjectDraft('');
      setBodyDraft('');
      setErrorText(null);
      setCopyStatus(null);
      onOpenChangeRef.current(false);
      return;
    }

    if (initialResult) {
      setResult(initialResult);
      setChannel(initialResult.channel);
      setSubjectDraft(initialResult.subject ?? '');
      setBodyDraft(initialResult.messageBody);
      setErrorText(null);
      setCopyStatus(null);
      return;
    }

    setChannel(initialChannel);
    void fetchDraft(initialChannel);
  }, [slug, projectId, portalLinkId, mode, milestoneId, ratingId, initialChannel, initialResult, fetchDraft]);

  const handleSelectChannel = (nextChannel: ProjectPortalCashCsatChannel) => {
    setChannel(nextChannel);
    setCopyStatus(null);
    void fetchDraft(nextChannel);
  };

  const handleChannelKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    const count = PROJECT_PORTAL_CASH_CSAT_CHANNELS.length;
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight') nextIndex = (index + 1) % count;
    else if (e.key === 'ArrowLeft') nextIndex = (index - 1 + count) % count;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = count - 1;
    if (nextIndex === null) return;
    e.preventDefault();
    const nextChannel = PROJECT_PORTAL_CASH_CSAT_CHANNELS[nextIndex];
    if (!nextChannel) return;
    tabRefs.current[nextChannel]?.focus();
    handleSelectChannel(nextChannel);
  };

  const handleCopy = async () => {
    const payload = formatCashCsatDraftForClipboard(
      channel,
      t('emailSubjectCopyPrefix'),
      subjectDraft,
      bodyDraft,
    );
    if (!payload) return;
    if (!navigator.clipboard?.writeText) {
      setCopyStatus(t('copyFailedStatus'));
      toast(t('copyFailedStatus'), 'error');
      return;
    }
    try {
      await navigator.clipboard.writeText(payload);
      setCopyStatus(t('copiedStatus'));
      toast(t('copiedStatus'), 'success');
    } catch {
      setCopyStatus(t('copyFailedStatus'));
      toast(t('copyFailedStatus'), 'error');
    }
  };

  const dialogTitle = t(`modes.${mode}.dialogTitle`);
  const dialogDesc = t(`modes.${mode}.dialogDesc`);
  const fallbackKey = result ? resolveCashCsatFallbackNoticeKey(result.aiState) : null;
  const paymentFacts = result?.groundedFacts.payment ?? null;
  const csatFacts = result?.groundedFacts.csat ?? null;
  const hasCopyableText =
    channel === 'email'
      ? subjectDraft.trim().length > 0 || bodyDraft.trim().length > 0
      : bodyDraft.trim().length > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="portal-cash-csat-vy-dialog"
      >
        <DialogHeader>
          <DialogTitle data-testid="portal-cash-csat-vy-title">{dialogTitle}</DialogTitle>
          <DialogDescription>{dialogDesc}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div
            role="status"
            data-testid="portal-cash-csat-vy-safety-banner"
            className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-xs text-foreground"
          >
            {t('safetyBanner')}
          </div>

          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-muted-foreground">
              {t('channelGroupLabel')}
            </span>
            <div
              role="tablist"
              aria-label={t('channelGroupLabel')}
              className="flex flex-wrap gap-2"
              data-testid="portal-cash-csat-vy-channel-tabs"
            >
              {PROJECT_PORTAL_CASH_CSAT_CHANNELS.map((ch, idx) => {
                const selected = channel === ch;
                return (
                  <Button
                    key={ch}
                    ref={(el) => {
                      tabRefs.current[ch] = el;
                    }}
                    type="button"
                    role="tab"
                    id={`${ids}-tab-${ch}`}
                    aria-selected={selected}
                    aria-controls={panelId}
                    tabIndex={selected ? 0 : -1}
                    size="sm"
                    variant={selected ? 'default' : 'outline'}
                    className="min-h-11"
                    disabled={pending}
                    data-testid={`portal-cash-csat-vy-channel-${ch}`}
                    onClick={() => handleSelectChannel(ch)}
                    onKeyDown={(e) => handleChannelKeyDown(e, idx)}
                  >
                    {t(`channels.${ch}`)}
                  </Button>
                );
              })}
            </div>
          </div>

          {errorText && (
            <div data-testid="portal-cash-csat-vy-error">
              <ErrorText>{errorText}</ErrorText>
            </div>
          )}

          <div
            id={panelId}
            role="tabpanel"
            aria-labelledby={`${ids}-tab-${channel}`}
            className="space-y-3"
          >
            {pending && !result ? (
              <div data-testid="portal-cash-csat-vy-loading" className="space-y-2">
                <p className="text-xs text-muted-foreground">{t('loading')}</p>
                <ListSkeleton rows={3} />
              </div>
            ) : result ? (
              <ProposalSurface
                proposed={result.source === 'ai'}
                className="space-y-3"
                data-testid="portal-cash-csat-vy-proposal"
              >
                <CoworkerAttribution
                  coworker="gm"
                  title={t(`modes.${mode}.proposalTitle`)}
                  titleAs="h3"
                  badgeLabel={
                    result.source === 'ai' ? t('badgeAi') : t('badgeDeterministic')
                  }
                  badgeVariant={result.source === 'ai' ? 'proposal' : 'secondary'}
                  badgeTestId="portal-cash-csat-vy-source-badge"
                />

                {fallbackKey && (
                  <p
                    className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                    data-testid="portal-cash-csat-vy-fallback-notice"
                  >
                    {t(fallbackKey)}
                  </p>
                )}

                {paymentFacts && (
                  <dl
                    className="grid grid-cols-1 gap-2 rounded-lg border border-border bg-muted/25 p-3 text-xs sm:grid-cols-2"
                    data-testid="portal-cash-csat-vy-payment-facts"
                  >
                    <div>
                      <dt className="text-muted-foreground">{t('facts.milestoneLabel')}</dt>
                      <dd className="font-medium text-foreground">{paymentFacts.milestoneName}</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">{t('facts.remainingLabel')}</dt>
                      <dd
                        className="font-semibold tabular-nums text-foreground"
                        data-testid="portal-cash-csat-vy-remaining"
                      >
                        {formatDecimalMoney(paymentFacts.remainingAmount, locale)}{' '}
                        {paymentFacts.currency}
                      </dd>
                    </div>
                    {paymentFacts.invoiceRef && (
                      <div>
                        <dt className="text-muted-foreground">{t('facts.invoiceRefLabel')}</dt>
                        <dd className="font-medium text-foreground">{paymentFacts.invoiceRef}</dd>
                      </div>
                    )}
                    {paymentFacts.dueOn && (
                      <div>
                        <dt className="text-muted-foreground">{t('facts.dueOnLabel')}</dt>
                        <dd className="font-medium tabular-nums text-foreground">
                          {paymentFacts.dueOn}
                        </dd>
                      </div>
                    )}
                    {paymentFacts.bankAccountNumber && (
                      <div>
                        <dt className="text-muted-foreground">{t('facts.bankAccountLabel')}</dt>
                        <dd
                          className="font-medium tabular-nums text-foreground"
                          data-testid="portal-cash-csat-vy-bank-account"
                        >
                          {paymentFacts.bankName
                            ? `${paymentFacts.bankName} - ${paymentFacts.bankAccountNumber}`
                            : paymentFacts.bankAccountNumber}
                        </dd>
                      </div>
                    )}
                    {paymentFacts.transferMemo && (
                      <div>
                        <dt className="text-muted-foreground">{t('facts.transferMemoLabel')}</dt>
                        <dd
                          className="font-medium font-mono text-foreground"
                          data-testid="portal-cash-csat-vy-transfer-memo"
                        >
                          {paymentFacts.transferMemo}
                        </dd>
                      </div>
                    )}
                    {!paymentFacts.bankAccountNumber && (
                      <div className="sm:col-span-2">
                        <p
                          className="text-muted-foreground"
                          data-testid="portal-cash-csat-vy-no-bank-hint"
                        >
                          {t('facts.noBankConfiguredHint')}
                        </p>
                      </div>
                    )}
                  </dl>
                )}

                {csatFacts && (
                  <div
                    className="space-y-2 rounded-lg border border-border bg-muted/25 p-3 text-xs"
                    data-testid="portal-cash-csat-vy-csat-facts"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge
                        variant={
                          csatFacts.rating <= 2
                            ? 'destructive'
                            : csatFacts.rating === 3
                              ? 'warning'
                              : 'success'
                        }
                        className="tabular-nums"
                      >
                        {csatFacts.rating}/5
                      </Badge>
                      <span className="font-medium text-foreground">{csatFacts.authorName}</span>
                      {csatFacts.targetLabel && (
                        <Badge variant="outline">{csatFacts.targetLabel}</Badge>
                      )}
                      {mode === 'testimonial_request' && (
                        <Badge
                          variant={csatFacts.allowTestimonialUse ? 'success' : 'outline'}
                          data-testid="portal-cash-csat-vy-consent-badge"
                        >
                          {csatFacts.allowTestimonialUse
                            ? t('facts.testimonialOptedIn')
                            : t('facts.testimonialNeedsConsent')}
                        </Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground tabular-nums">
                      <span>
                        {t('facts.openFeedbackCount', {
                          count: String(csatFacts.openFeedbackCount),
                        })}
                      </span>
                      <span>
                        {t('facts.completedMilestonesCount', {
                          count: String(csatFacts.completedMilestoneCount),
                        })}
                      </span>
                    </div>
                  </div>
                )}

                {channel === 'email' && (
                  <div className="space-y-1">
                    <Label htmlFor={subjectInputId} className="text-xs">
                      {t('subjectLabel')}
                    </Label>
                    <Input
                      id={subjectInputId}
                      data-testid="portal-cash-csat-vy-subject-input"
                      maxLength={PROJECT_PORTAL_CASH_CSAT_SUBJECT_MAX}
                      value={subjectDraft}
                      disabled={pending}
                      onChange={(e) => setSubjectDraft(e.target.value)}
                      className="min-h-11"
                    />
                  </div>
                )}

                <div className="space-y-1">
                  <Label htmlFor={bodyInputId} className="text-xs">
                    {t('bodyLabel')}
                  </Label>
                  <Textarea
                    id={bodyInputId}
                    data-testid="portal-cash-csat-vy-body-input"
                    rows={channel === 'zalo_oa' ? 5 : 7}
                    maxLength={PROJECT_PORTAL_CASH_CSAT_BODY_MAX}
                    value={bodyDraft}
                    disabled={pending}
                    onChange={(e) => setBodyDraft(e.target.value)}
                  />
                </div>

                {result.internalChecklist.length > 0 && (
                  <div
                    className="space-y-1 rounded-md border border-border bg-muted/30 p-2.5"
                    data-testid="portal-cash-csat-vy-checklist"
                  >
                    <p className="text-xs font-medium text-foreground">{t('checklistTitle')}</p>
                    <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                      {result.internalChecklist.map((item, idx) => (
                        <li key={idx}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </ProposalSurface>
            ) : null}

            <div aria-live="polite" className="min-h-5 text-xs text-muted-foreground" data-testid="portal-cash-csat-vy-copy-status">
              {copyStatus ?? ''}
            </div>
          </div>
        </div>

        <DialogFooter className="flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={pending}
            loading={pending}
            data-testid="portal-cash-csat-vy-regenerate-btn"
            onClick={() => void fetchDraft(channel)}
          >
            {t('regenerateBtn')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            disabled={pending || !hasCopyableText}
            data-testid="portal-cash-csat-vy-copy-btn"
            onClick={() => void handleCopy()}
          >
            {t('copyBtn')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            data-testid="portal-cash-csat-vy-close-btn"
            onClick={() => onOpenChange(false)}
          >
            {tc('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Lazy-mounted wrapper (#9293): renders null and fires zero RPCs when closed. */
export function ProjectPortalCashCsatVyDialog(props: ProjectPortalCashCsatVyDialogProps) {
  if (!props.open) return null;
  return <ProjectPortalCashCsatVyDialogContent {...props} />;
}
