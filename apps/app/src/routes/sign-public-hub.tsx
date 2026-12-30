// SPDX-License-Identifier: AGPL-3.0-only
// Mobile-first public self-service eSign template hub (/-/sign/p/$orgSlug, zero CAPTCHA, zero raw link tokens) (#3820).
import { useNavigate, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { cn } from '@ludy/ui/lib/utils';
import {
  getBrandedCtaAttributes,
  SignBrandedFooter,
  SignBrandedHeader,
  SignPublicHeaderActions,
} from '../components/sign/sign-public-branding.tsx';
import { ListSkeleton, ScreenTitle } from '../components/ui.tsx';
import {
  publicHubSignApi,
  PublicSignError,
  type PublicDirectSignViewState,
  type PublicHubListResponse,
  type PublicHubTemplateItem,
  type SignPublicBranding,
} from '../lib/sign-api.ts';
import { publicErrorMessage } from '../lib/public-errors.ts';
import { filterPublicHubTemplates } from '../lib/sign-bulk-public-ux.ts';
import { resolveAppOriginForOrgSubdomain } from '../lib/public-portal-url.ts';
import { buildSigningUrl } from '../lib/sign-hash.ts';
import { toast } from '../lib/toast.ts';
import {
  handoffDirectSigningToken,
  SignDirectOtpCard,
  SignDirectReadyView,
  validateDirectStartForm,
} from './sign-direct.tsx';
import { rememberDirectHandoffReceiptMeta } from '../features/sign/post-sign-receipt.ts';

const SIMPLE_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isOtpRequiredError(error: unknown): error is PublicSignError {
  return (
    error instanceof PublicSignError &&
    (error.code === 'OTP_REQUIRED' || error.code === 'SIGN_OTP_REQUIRED' || error.code === 'SIGN_OTP_EMAIL_MISMATCH')
  );
}

export function SignPublicHubDirectory({
  orgName,
  branding,
  items,
  onSelectTemplate,
  resetKey,
}: {
  orgName: string;
  branding?: SignPublicBranding | null | undefined;
  items: readonly PublicHubTemplateItem[];
  onSelectTemplate: (templateId: string) => void;
  resetKey?: string | undefined;
}) {
  const t = useTranslations('sign.publicHub');
  const tDirect = useTranslations('sign.direct');
  const tSign = useTranslations('sign');
  const tBulkPublic = useTranslations('sign.bulkPublicV2');
  const ctaBrand = getBrandedCtaAttributes(branding);
  const searchId = useId();
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const interactedRef = useRef(false);
  const pendingResetAnnounceRef = useRef(false);
  const prevResetKeyRef = useRef(resetKey ?? orgName);
  const [query, setQuery] = useState('');
  const [announcement, setAnnouncement] = useState('');

  const showSearch = items.length >= 2;
  const visibleItems = useMemo(
    () => (showSearch ? filterPublicHubTemplates(items, query) : [...items]),
    [items, query, showSearch],
  );

  useEffect(() => {
    const nextKey = resetKey ?? orgName;
    if (prevResetKeyRef.current === nextKey) return;
    prevResetKeyRef.current = nextKey;
    interactedRef.current = false;
    pendingResetAnnounceRef.current = false;
    setQuery('');
    setAnnouncement('');
  }, [resetKey, orgName]);

  useEffect(() => {
    if (!interactedRef.current || !showSearch) return;
    if (pendingResetAnnounceRef.current) {
      pendingResetAnnounceRef.current = false;
      setAnnouncement(tBulkPublic('publicHubSearchAnnounceReset', { total: String(items.length) }));
      return;
    }
    setAnnouncement(
      tBulkPublic('publicHubSearchAnnounce', {
        visible: String(visibleItems.length),
        total: String(items.length),
      }),
    );
  }, [query, visibleItems.length, items.length, showSearch, tBulkPublic]);

  const handleQueryChange = (next: string) => {
    interactedRef.current = true;
    setQuery(next);
  };

  const handleClearSearch = () => {
    interactedRef.current = true;
    setQuery('');
    searchInputRef.current?.focus();
  };

  const handleResetEmptySearch = () => {
    interactedRef.current = true;
    pendingResetAnnounceRef.current = true;
    setQuery('');
    searchInputRef.current?.focus();
  };

  return (
    <div className="space-y-4" data-testid="sign-public-hub-directory">
      <div className="space-y-1.5">
        <Badge variant="outline">{orgName}</Badge>
        <h1 className="text-xl font-semibold tracking-tight text-foreground">{t('heading', { org: orgName })}</h1>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        <p
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
          data-testid="sign-public-trust-badge"
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="size-3.5 shrink-0 text-primary"
            aria-hidden="true"
          >
            <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
            <path d="m9 12 2 2 4-4" />
          </svg>
          <span>{tBulkPublic('publicTrustBadge')}</span>
        </p>
      </div>

      {showSearch ? (
        <div className="space-y-1.5">
          <div className="relative">
            <Label htmlFor={searchId} className="sr-only">
              {tBulkPublic('publicHubSearchLabel')}
            </Label>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="8" />
              <path d="m21 21-4.3-4.3" />
            </svg>
            <Input
              ref={searchInputRef}
              id={searchId}
              type="search"
              value={query}
              placeholder={tBulkPublic('publicHubSearchPlaceholder')}
              onChange={(e) => handleQueryChange(e.target.value)}
              className={cn('min-h-11 pl-9 text-sm', query.length > 0 ? 'pr-12' : 'pr-3')}
              data-testid="sign-public-hub-search"
            />
            {query.length > 0 ? (
              <button
                type="button"
                onClick={handleClearSearch}
                aria-label={tBulkPublic('publicHubSearchClear')}
                className="absolute top-1/2 right-0.5 inline-flex min-h-11 min-w-11 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="sign-public-hub-search-clear"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="size-4"
                  aria-hidden="true"
                >
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            ) : null}
          </div>
          {query.trim().length > 0 ? (
            <p className="text-xs text-muted-foreground tabular-nums" data-testid="sign-public-hub-search-count">
              {tBulkPublic('publicHubSearchCount', {
                visible: String(visibleItems.length),
                total: String(items.length),
              })}
            </p>
          ) : null}
        </div>
      ) : null}

      {showSearch && visibleItems.length === 0 ? (
        <div
          className="rounded-lg border border-dashed border-border bg-muted/20 px-4 py-6 text-center"
          data-testid="sign-public-hub-search-empty"
        >
          <p className="text-sm font-medium text-foreground">{tBulkPublic('publicHubSearchEmptyTitle')}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleResetEmptySearch}
            className="mt-3 min-h-11"
            data-testid="sign-public-hub-search-reset"
          >
            {tBulkPublic('publicHubSearchReset')}
          </Button>
        </div>
      ) : (
        <ul className="grid grid-cols-1 gap-3" data-testid="sign-public-hub-list">
          {visibleItems.map((item) => {
            const isApprover = item.signerRole === 'approver';
            return (
              <li key={item.templateId}>
                <Card data-testid={`sign-public-hub-item-${item.templateId}`}>
                  <CardHeader className="space-y-2 pb-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary">
                        {isApprover ? tDirect('roleBadgeApprover') : tDirect('roleBadgeSigner')}
                      </Badge>
                      {item.roleLabel ? (
                        <span className="text-xs font-medium text-muted-foreground">{item.roleLabel}</span>
                      ) : null}
                      <Badge variant="outline">{tSign('pagesCount', { count: String(item.pageCount) })}</Badge>
                      {item.requireEmailOtp ? <Badge variant="outline">{t('otpRequiredBadge')}</Badge> : null}
                      {item.hasCountersigner ? <Badge variant="secondary">{t('countersignBadge')}</Badge> : null}
                    </div>
                    <CardTitle className="text-base leading-snug">{item.title}</CardTitle>
                    {item.description ? <CardDescription>{item.description}</CardDescription> : null}
                  </CardHeader>
                  <CardContent className="pt-0">
                    <Button
                      type="button"
                      className={cn('min-h-11 w-full sm:w-auto', ctaBrand.className)}
                      style={ctaBrand.style}
                      {...(ctaBrand['data-sign-branded-cta'] ? { 'data-sign-branded-cta': ctaBrand['data-sign-branded-cta'] } : {})}
                      onClick={() => onSelectTemplate(item.templateId)}
                      data-testid={`sign-public-hub-open-${item.templateId}`}
                    >
                      {isApprover ? t('openFormApprover') : t('openFormSigner')}
                    </Button>
                  </CardContent>
                </Card>
              </li>
            );
          })}
        </ul>
      )}

      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="sign-public-hub-search-live-region"
      >
        {announcement}
      </div>
    </div>
  );
}

export function SignPublicHubPage({ orgSlug: propOrgSlug }: { orgSlug?: string | undefined } = {}) {
  const t = useTranslations('sign.publicHub');
  const tDirect = useTranslations('sign.direct');
  const navigate = useNavigate();
  const params = useParams({ strict: false }) as { orgSlug?: string };
  const orgSlug = (propOrgSlug ?? params.orgSlug ?? '').trim().toLowerCase();

  const [hub, setHub] = useState<PublicHubListResponse | null>(null);
  const [loadingHub, setLoadingHub] = useState(true);
  const [hubUnavailable, setHubUnavailable] = useState(false);

  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [otpSessionToken, setOtpSessionToken] = useState<string | null>(null);
  const [viewState, setViewState] = useState<PublicDirectSignViewState | null>(null);
  const [loadingView, setLoadingView] = useState(false);
  // Load failures are flags shown as t('unavailableHint') at render, so they follow the language switch (#8406).
  const [viewError, setViewError] = useState(false);

  const [pdfBytes, setPdfBytes] = useState<Uint8Array | null>(null);
  const [loadingPdf, setLoadingPdf] = useState(false);
  const [pdfError, setPdfError] = useState(false);
  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(0.95);

  const [otpEmail, setOtpEmail] = useState('');
  const [otpCode, setOtpCode] = useState('');
  const [otpSent, setOtpSent] = useState(false);
  const [maskedEmail, setMaskedEmail] = useState<string | null>(null);
  const [otpSending, setOtpSending] = useState(false);
  const [otpVerifying, setOtpVerifying] = useState(false);
  const [otpLocked, setOtpLocked] = useState(false);
  const [otpError, setOtpError] = useState<string | null>(null);

  const [recipientName, setRecipientName] = useState('');
  const [recipientEmail, setRecipientEmail] = useState('');
  const [mergeValues, setMergeValues] = useState<Record<string, string>>(() => Object.create(null) as Record<string, string>);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);

  const hubGenRef = useRef(0);
  const itemGenRef = useRef(0);
  const itemSessionRef = useRef(0);

  const resetSelectedTemplateState = useCallback(() => {
    itemGenRef.current += 1;
    itemSessionRef.current += 1;
    setSelectedTemplateId(null);
    setOtpSessionToken(null);
    setViewState(null);
    setLoadingView(false);
    setViewError(false);
    setPdfBytes(null);
    setLoadingPdf(false);
    setPdfError(false);
    setPageNumber(1);
    setOtpEmail('');
    setOtpCode('');
    setOtpSent(false);
    setMaskedEmail(null);
    setOtpSending(false);
    setOtpVerifying(false);
    setOtpLocked(false);
    setOtpError(null);
    setRecipientName('');
    setRecipientEmail('');
    setMergeValues(() => Object.create(null) as Record<string, string>);
    setStarting(false);
    setStartError(null);
  }, []);

  const loadHub = useCallback(
    async (slug: string) => {
      if (!slug) {
        setHub(null);
        setHubUnavailable(true);
        setLoadingHub(false);
        return;
      }
      const reqId = ++hubGenRef.current;
      setLoadingHub(true);
      setHubUnavailable(false);
      try {
        const res = await publicHubSignApi.list(slug);
        if (hubGenRef.current !== reqId) return;
        setHub(res);
      } catch {
        if (hubGenRef.current !== reqId) return;
        setHub(null);
        setHubUnavailable(true);
      } finally {
        if (hubGenRef.current === reqId) {
          setLoadingHub(false);
        }
      }
    },
    [],
  );

  useEffect(() => {
    resetSelectedTemplateState();
    void loadHub(orgSlug);
  }, [orgSlug, loadHub, resetSelectedTemplateState]);

  useEffect(
    () => () => {
      hubGenRef.current += 1;
      itemGenRef.current += 1;
      itemSessionRef.current += 1;
    },
    [],
  );

  const loadTemplateView = useCallback(
    async (slug: string, templateId: string, activeClaim: string | null) => {
      const reqId = ++itemGenRef.current;
      const session = itemSessionRef.current;
      setLoadingView(true);
      setViewError(false);
      setPdfError(false);
      setPdfBytes(null);
      try {
        const view = await publicHubSignApi.view(slug, templateId, activeClaim);
        if (itemGenRef.current !== reqId || itemSessionRef.current !== session) return;
        setViewState(view);
        if (view.state === 'ready') {
          if (view.verifiedEmail) {
            setRecipientEmail(view.verifiedEmail);
          }
          setLoadingPdf(true);
          try {
            const bytes = await publicHubSignApi.pdf(slug, templateId, activeClaim);
            if (itemGenRef.current !== reqId || itemSessionRef.current !== session) return;
            setPdfBytes(bytes);
          } catch (pdfErr) {
            if (itemGenRef.current !== reqId || itemSessionRef.current !== session) return;
            if (isOtpRequiredError(pdfErr)) {
              setOtpSessionToken(null);
              setOtpSent(false);
              setOtpCode('');
              setViewState({
                state: 'otp_required',
                orgName: view.orgName,
                ...(view.branding !== undefined ? { branding: view.branding } : {}),
                title: view.title,
                description: view.description,
                roleLabel: view.roleLabel,
                signerRole: view.signerRole,
                requireEmailOtp: true,
              });
            } else {
              setPdfError(true);
            }
          } finally {
            if (itemGenRef.current === reqId && itemSessionRef.current === session) {
              setLoadingPdf(false);
            }
          }
        }
      } catch {
        if (itemGenRef.current !== reqId || itemSessionRef.current !== session) return;
        setViewError(true);
        setViewState(null);
      } finally {
        if (itemGenRef.current === reqId && itemSessionRef.current === session) {
          setLoadingView(false);
        }
      }
    },
    [],
  );

  const handleSelectTemplate = (templateId: string) => {
    if (starting) return;
    resetSelectedTemplateState();
    setSelectedTemplateId(templateId);
    void loadTemplateView(orgSlug, templateId, null);
  };

  const handleRequestOtp = async () => {
    if (!selectedTemplateId) return;
    const activeTemplateId = selectedTemplateId;
    const session = itemSessionRef.current;
    const cleanEmail = otpEmail.trim().toLowerCase();
    if (!SIMPLE_EMAIL_PATTERN.test(cleanEmail)) {
      setOtpError(tDirect('emailInvalidError'));
      return;
    }
    setOtpSending(true);
    setOtpError(null);
    setOtpLocked(false);
    try {
      const res = await publicHubSignApi.requestOtp(orgSlug, activeTemplateId, cleanEmail);
      if (itemSessionRef.current !== session) return;
      setOtpSent(true);
      setMaskedEmail(res.maskedEmail ?? cleanEmail);
      setOtpCode('');
      toast(tDirect('otpSentToast'));
    } catch (error) {
      if (itemSessionRef.current !== session) return;
      if (error instanceof PublicSignError && error.status === 404) {
        setViewError(true);
        setViewState(null);
        return;
      }
      setOtpError(publicErrorMessage(error, tDirect('otpRequestFailed')));
    } finally {
      if (itemSessionRef.current === session) {
        setOtpSending(false);
      }
    }
  };

  const handleVerifyOtp = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedTemplateId) return;
    const activeTemplateId = selectedTemplateId;
    const session = itemSessionRef.current;
    const cleanEmail = otpEmail.trim().toLowerCase();
    setOtpVerifying(true);
    setOtpError(null);
    try {
      const res = await publicHubSignApi.verifyOtp(orgSlug, activeTemplateId, cleanEmail, otpCode.trim());
      if (itemSessionRef.current !== session) return;
      if (!res.ok) {
        if (res.locked) {
          setOtpLocked(true);
          setOtpError(tDirect('otpLocked'));
          return;
        }
        if (res.expired) {
          setOtpError(tDirect('otpExpired'));
          return;
        }
        if (res.notReady) {
          setOtpError(tDirect('otpNotReady'));
          return;
        }
        setOtpError(tDirect('otpInvalid', { attempts: String(res.attemptsRemaining) }));
        return;
      }
      const nextClaim = res.otpSessionToken ?? null;
      setOtpSessionToken(nextClaim);
      setRecipientEmail(res.verifiedEmail ?? cleanEmail);
      await loadTemplateView(orgSlug, activeTemplateId, nextClaim);
    } catch (error) {
      if (itemSessionRef.current !== session) return;
      if (error instanceof PublicSignError && error.status === 404) {
        setViewError(true);
        setViewState(null);
        return;
      }
      setOtpError(publicErrorMessage(error, tDirect('otpVerifyFailed')));
    } finally {
      if (itemSessionRef.current === session) {
        setOtpVerifying(false);
      }
    }
  };

  const handleStart = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (starting || !selectedTemplateId || viewState?.state !== 'ready') return;
    const activeTemplateId = selectedTemplateId;
    const session = itemSessionRef.current;
    const snapshotView = viewState;
    const effectiveEmail =
      snapshotView.otpVerified && snapshotView.verifiedEmail ? snapshotView.verifiedEmail : recipientEmail;
    const checked = validateDirectStartForm({
      name: recipientName,
      email: effectiveEmail,
      emailRequired: snapshotView.emailRequired,
      mergeVariables: snapshotView.mergeVariables,
      mergeValues,
    });
    if (!checked.ok) {
      setStartError(tDirect(checked.errorKey));
      return;
    }

    setStarting(true);
    setStartError(null);
    let redirecting = false;
    try {
      const started = await publicHubSignApi.start({
        orgSlug,
        templateId: activeTemplateId,
        name: checked.name,
        email: checked.email,
        otpSessionToken,
        ...(checked.mergeValues ? { mergeValues: checked.mergeValues } : {}),
      });
      if (itemSessionRef.current !== session) return;
      rememberDirectHandoffReceiptMeta({
        hasCountersigner: Boolean(snapshotView.hasCountersigner),
        countersignerRoleLabel: snapshotView.countersignerRoleLabel ?? null,
      });
      const ceremonyAppOrigin = resolveAppOriginForOrgSubdomain();
      if (ceremonyAppOrigin && typeof window !== 'undefined') {
        // Signing ceremonies stay on APP_URL because /api/sign/{view,pdf,submit} are not exposed on org subdomains (#13922).
        // Keep starting=true while navigation completes so a second click cannot call start() again.
        redirecting = true;
        window.location.replace(buildSigningUrl(started.signingToken, ceremonyAppOrigin));
        return;
      }
      handoffDirectSigningToken(started.signingToken, (opts) => navigate(opts as never));
    } catch (error) {
      if (itemSessionRef.current !== session) return;
      if (isOtpRequiredError(error)) {
        setOtpSessionToken(null);
        setOtpSent(false);
        setOtpCode('');
        setOtpError(tDirect('otpExpired'));
        setPdfBytes(null);
        setViewState({
          state: 'otp_required',
          orgName: snapshotView.orgName,
          ...(snapshotView.branding !== undefined ? { branding: snapshotView.branding } : {}),
          title: snapshotView.title,
          description: snapshotView.description,
          roleLabel: snapshotView.roleLabel,
          signerRole: snapshotView.signerRole,
          requireEmailOtp: true,
        });
        return;
      }
      if (error instanceof PublicSignError && error.status === 404) {
        setViewError(true);
        setViewState(null);
        return;
      }
      setStartError(publicErrorMessage(error, t('unavailableTitle')));
    } finally {
      if (!redirecting && itemSessionRef.current === session) {
        setStarting(false);
      }
    }
  };

  const activeBranding = viewState?.branding ?? hub?.branding ?? null;

  return (
    <div className="flex min-h-screen flex-col bg-background text-foreground">
      <ScreenTitle name={viewState?.title ?? (hub ? t('heading', { org: hub.orgName }) : t('unavailableTitle'))} />

      <SignBrandedHeader
        branding={activeBranding}
        orgName={viewState?.orgName ?? hub?.orgName}
        rightContent={<SignPublicHeaderActions note={t('securityNote')} />}
      />

      <main className="mx-auto w-full max-w-3xl flex-1 px-3 py-5 pb-20 sm:px-6">
        {loadingHub ? (
          <ListSkeleton rows={4} />
        ) : hubUnavailable || !hub || hub.items.length === 0 ? (
          <Card data-testid="sign-public-hub-unavailable">
            <CardHeader>
              <CardTitle>{t('unavailableTitle')}</CardTitle>
              <CardDescription>{t('unavailableHint')}</CardDescription>
            </CardHeader>
          </Card>
        ) : !selectedTemplateId ? (
          <SignPublicHubDirectory
            orgName={hub.orgName}
            branding={hub.branding}
            items={hub.items}
            onSelectTemplate={handleSelectTemplate}
            resetKey={orgSlug}
          />
        ) : (
          <div className="space-y-4">
            <div>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                disabled={starting}
                onClick={() => {
                  if (starting) return;
                  resetSelectedTemplateState();
                  void loadHub(orgSlug);
                }}
                data-testid="sign-public-hub-back-btn"
              >
                {t('backToDirectory')}
              </Button>
            </div>

            {viewError ? (
              <Card data-testid="sign-public-hub-item-unavailable">
                <CardHeader>
                  <CardTitle>{t('unavailableTitle')}</CardTitle>
                  <CardDescription>{t('unavailableHint')}</CardDescription>
                </CardHeader>
              </Card>
            ) : loadingView ? (
              <ListSkeleton rows={4} />
            ) : viewState?.state === 'otp_required' ? (
              <SignDirectOtpCard
                viewState={viewState}
                email={otpEmail}
                otpCode={otpCode}
                otpSent={otpSent}
                maskedEmail={maskedEmail}
                otpSending={otpSending}
                otpVerifying={otpVerifying}
                otpLocked={otpLocked}
                otpError={otpError}
                onEmailChange={(value) => {
                  setOtpEmail(value);
                  setOtpError(null);
                  setOtpLocked(false);
                }}
                onOtpCodeChange={(value) => {
                  setOtpCode(value);
                  setOtpError(null);
                }}
                onRequestOtp={() => void handleRequestOtp()}
                onVerifyOtp={(e) => void handleVerifyOtp(e)}
              />
            ) : viewState?.state === 'ready' ? (
              <SignDirectReadyView
                viewState={viewState}
                name={recipientName}
                email={recipientEmail}
                mergeValues={mergeValues}
                starting={starting}
                startError={startError}
                pdfBytes={pdfBytes}
                loadingPdf={loadingPdf}
                pdfError={pdfError ? t('unavailableHint') : null}
                pageNumber={pageNumber}
                scale={scale}
                onNameChange={(value) => {
                  setRecipientName(value);
                  setStartError(null);
                }}
                onEmailChange={(value) => {
                  setRecipientEmail(value);
                  setStartError(null);
                }}
                onMergeValueChange={(key, value) => {
                  setMergeValues((prev) => {
                    const next = Object.assign(Object.create(null), prev) as Record<string, string>;
                    Object.defineProperty(next, key, {
                      value,
                      enumerable: true,
                      writable: true,
                      configurable: true,
                    });
                    return next;
                  });
                  setStartError(null);
                }}
                onPageChange={setPageNumber}
                onScaleChange={setScale}
                onStart={(e) => void handleStart(e)}
              />
            ) : null}
          </div>
        )}
      </main>
      <SignBrandedFooter branding={activeBranding} />
    </div>
  );
}
