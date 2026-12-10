// SPDX-License-Identifier: AGPL-3.0-only
// 1-click Counter QR Kiosk Dialog for in-person shop/counter signing (Slice 14b, #6956; Slice 35, #7880).
// Auto-mints a 15-minute in-person token (or opt-in auto-rotating 5-minute token, capped at 6 rotations),
// renders an offline SVG QR, polls live stage progression every 3s, and renders an inline Post-Seal
// Verification QR Zalo receipt once sealed for non-confidential envelopes.
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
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
import { Switch } from '@ludy/ui/components/switch';
import { errorMessage } from '../../lib/api.ts';
import { safeQrSvgPath } from '../../lib/qr-svg.ts';
import { signApi, type SignInPersonStatusOutput } from '../../lib/sign-api.ts';
import { buildInPersonSigningUrl, buildPublicVerifyUrl, copyTextToClipboard } from '../../lib/sign-hash.ts';
import {
  buildSignZaloCompletedDraft,
  downloadQrSvgAsPng,
  isConfidentialSignSourceKind,
} from '../../lib/sign-zalo-handoff.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';
import { SIGN_QR_QUIET_ZONE } from './sign-qr-modal.tsx';

export const COUNTER_QR_TTL_MINUTES = 15;
export const COUNTER_QR_AUTO_ROTATE_TTL_MINUTES = 5;
export const COUNTER_QR_AUTO_ROTATE_LEAD_MS = 10_000;
export const COUNTER_QR_AUTO_ROTATE_MAX = 6;
export const COUNTER_QR_SEAL_POLL_MAX_ATTEMPTS = 20;
const COUNTER_QR_POLL_MS = 3_000;

export interface SignCounterQrDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  envelopeId: string;
  envelopeTitle: string;
  initialSignerId: string | null;
  initialSignerName?: string | undefined;
  initialAutoRotate?: boolean | undefined;
  onSignedOrChanged?: (() => Promise<void> | void) | undefined;
  onJumpToKyc?: (() => void) | undefined;
}

type CounterStageKey = 'waiting' | 'opened' | 'uploaded_id' | 'signed';

function isTerminalSignerStatus(status: SignInPersonStatusOutput['signerStatus'] | undefined): boolean {
  return status === 'signed' || status === 'declined' || status === 'voided' || status === 'expired';
}

export function shouldAutoRotateCounterQr(input: {
  autoRotate: boolean;
  hasOpened: boolean;
  isCompleted: boolean;
  isTerminal: boolean;
  minting: boolean;
  hasMintError: boolean;
  autoRotateCount: number;
  remainingMs: number | null;
}): boolean {
  if (!input.autoRotate) return false;
  if (input.hasOpened || input.isCompleted || input.isTerminal) return false;
  if (input.minting || input.hasMintError) return false;
  if (input.autoRotateCount >= COUNTER_QR_AUTO_ROTATE_MAX) return false;
  if (input.remainingMs === null) return false;
  return input.remainingMs <= COUNTER_QR_AUTO_ROTATE_LEAD_MS;
}

export function canShowCounterQrVerifyReceipt(
  status: Pick<SignInPersonStatusOutput, 'envelopeStatus' | 'sealStatus' | 'certificateCode' | 'sourceKind'> | null | undefined,
): boolean {
  if (!status) return false;
  if (status.envelopeStatus !== 'completed') return false;
  if (status.sealStatus === 'failed') return false;
  const code = status.certificateCode?.trim() ?? '';
  if (!code) return false;
  if (isConfidentialSignSourceKind(status.sourceKind)) return false;
  return true;
}

export function shouldContinueCounterQrPolling(
  data: SignInPersonStatusOutput | undefined,
  postSignPollCount: number,
): boolean {
  if (!data) return true;
  if (data.signerStatus === 'declined' || data.signerStatus === 'voided' || data.signerStatus === 'expired') {
    return false;
  }
  if (data.envelopeStatus === 'declined' || data.envelopeStatus === 'voided' || data.envelopeStatus === 'expired') {
    return false;
  }
  if (data.signerStatus === 'signed') {
    if (data.nextDueSigner !== null) return false;
    if (canShowCounterQrVerifyReceipt(data)) return false;
    if (data.sealStatus === 'failed') return false;
    if (isConfidentialSignSourceKind(data.sourceKind)) return false;
    if (postSignPollCount >= COUNTER_QR_SEAL_POLL_MAX_ATTEMPTS) return false;
    return true;
  }
  return true;
}

function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(remainingMs / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function kycStatusVariant(
  status: 'pending' | 'matched' | 'mismatch' | 'needs_review' | null,
): 'outline' | 'brand' | 'success' | 'destructive' | 'secondary' {
  switch (status) {
    case 'matched':
      return 'success';
    case 'mismatch':
      return 'destructive';
    case 'needs_review':
      return 'brand';
    case 'pending':
      return 'secondary';
    default:
      return 'outline';
  }
}

export function SignCounterQrDialog({
  open,
  onOpenChange,
  envelopeId,
  envelopeTitle,
  initialSignerId,
  initialSignerName,
  initialAutoRotate = false,
  onSignedOrChanged,
  onJumpToKyc,
}: SignCounterQrDialogProps) {
  const t = useTranslations('sign.counterQr');
  const tKyc = useTranslations('sign.kyc');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const urlInputId = useId();
  const autoRotateId = useId();

  const [activeSignerId, setActiveSignerId] = useState<string | null>(initialSignerId);
  const [activeSignerName, setActiveSignerName] = useState<string>(initialSignerName ?? '');
  const [signingUrl, setSigningUrl] = useState<string>('');
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [minting, setMinting] = useState(false);
  const [mintError, setMintError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [autoRotate, setAutoRotate] = useState(initialAutoRotate);
  const [autoRotateCount, setAutoRotateCount] = useState(0);
  const [copiedZaloReceipt, setCopiedZaloReceipt] = useState(false);
  const [copiedVerifyLink, setCopiedVerifyLink] = useState(false);
  const [downloadingVerifyQr, setDownloadingVerifyQr] = useState(false);

  const mintGenRef = useRef(0);
  const notifiedSignedRef = useRef<Set<string>>(new Set());
  const notifiedSealedRef = useRef(false);
  const postSignPollsRef = useRef(0);
  const lastAutoRotatedExpiryRef = useRef<string | null>(null);

  const mintForSigner = useCallback(
    async (signerId: string, ttlMinutes: number = COUNTER_QR_TTL_MINUTES) => {
      const gen = ++mintGenRef.current;
      setMinting(true);
      setMintError(null);
      setCopied(false);
      try {
        const res = await signApi.startInPersonSigning(envelopeId, signerId, ttlMinutes);
        if (mintGenRef.current !== gen) return;
        setSigningUrl(buildInPersonSigningUrl(res.token));
        setExpiresAt(res.expiresAt);
        setNowMs(Date.now());
      } catch (err) {
        if (mintGenRef.current !== gen) return;
        setMintError(errorMessage(err));
      } finally {
        if (mintGenRef.current === gen) {
          setMinting(false);
        }
      }
    },
    [envelopeId],
  );

  // Sync initial signer and auto-mint whenever dialog opens for a signer.
  useEffect(() => {
    if (!open) {
      mintGenRef.current += 1;
      postSignPollsRef.current = 0;
      lastAutoRotatedExpiryRef.current = null;
      notifiedSealedRef.current = false;
      setSigningUrl('');
      setExpiresAt(null);
      setMintError(null);
      setMinting(false);
      setCopied(false);
      setAutoRotate(initialAutoRotate);
      setAutoRotateCount(0);
      setCopiedZaloReceipt(false);
      setCopiedVerifyLink(false);
      setDownloadingVerifyQr(false);
      return;
    }
    setActiveSignerId(initialSignerId);
    setActiveSignerName(initialSignerName ?? '');
    setAutoRotate(initialAutoRotate);
    setAutoRotateCount(0);
    setCopiedZaloReceipt(false);
    setCopiedVerifyLink(false);
    postSignPollsRef.current = 0;
    lastAutoRotatedExpiryRef.current = null;
    notifiedSignedRef.current.clear();
    notifiedSealedRef.current = false;
    if (initialSignerId) {
      void mintForSigner(
        initialSignerId,
        initialAutoRotate ? COUNTER_QR_AUTO_ROTATE_TTL_MINUTES : COUNTER_QR_TTL_MINUTES,
      );
    }
  }, [open, initialSignerId, initialSignerName, initialAutoRotate, mintForSigner]);

  const statusQuery = useQuery({
    queryKey: ['sign', 'in-person-status', envelopeId, activeSignerId],
    queryFn: async () => {
      const data = await signApi.getInPersonStatus(envelopeId, activeSignerId!);
      if (data.signerStatus === 'signed') {
        postSignPollsRef.current += 1;
      }
      return data;
    },
    enabled: open && Boolean(envelopeId) && Boolean(activeSignerId),
    refetchInterval: (query) => {
      if (!open) return false;
      if (query.state.status === 'error') return false;
      return shouldContinueCounterQrPolling(query.state.data, postSignPollsRef.current)
        ? COUNTER_QR_POLL_MS
        : false;
    },
  });

  const liveStatus = statusQuery.data ?? null;
  const effectiveSignerName = liveStatus?.signerName || activeSignerName;
  const effectiveExpiresAt = expiresAt ?? liveStatus?.activeInPersonExpiresAt ?? null;
  const isCompleted = liveStatus?.signerStatus === 'signed';
  const isTerminalSigner = isTerminalSignerStatus(liveStatus?.signerStatus);
  const uploadedAttachments = liveStatus?.uploadedAttachments ?? [];
  const hasOpened = Boolean(
    liveStatus &&
      (liveStatus.viewedAt ||
        liveStatus.signerStatus === 'viewed' ||
        uploadedAttachments.length > 0 ||
        liveStatus.signerStatus === 'signed'),
  );
  const remainingMs = effectiveExpiresAt ? new Date(effectiveExpiresAt).getTime() - nowMs : null;
  const isExpired = remainingMs !== null && remainingMs <= 0 && !isCompleted;

  const shouldAutoRotateNow = shouldAutoRotateCounterQr({
    autoRotate,
    hasOpened,
    isCompleted,
    isTerminal: isTerminalSigner,
    minting,
    hasMintError: Boolean(mintError),
    autoRotateCount,
    remainingMs,
  });

  const showVerifyReceipt = canShowCounterQrVerifyReceipt(liveStatus);
  const cleanCertificateCode = liveStatus?.certificateCode?.trim().toUpperCase() ?? '';
  const verifyUrl = useMemo(
    () => (showVerifyReceipt && cleanCertificateCode ? buildPublicVerifyUrl(cleanCertificateCode) : ''),
    [showVerifyReceipt, cleanCertificateCode],
  );
  const verifyQr = useMemo(
    () => (verifyUrl ? safeQrSvgPath(verifyUrl, SIGN_QR_QUIET_ZONE) : null),
    [verifyUrl],
  );
  const zaloReceiptDraft = useMemo(
    () =>
      showVerifyReceipt && cleanCertificateCode && verifyUrl
        ? buildSignZaloCompletedDraft({
            envelopeTitle,
            signerName: effectiveSignerName || null,
            certificateCode: cleanCertificateCode,
            verifyUrl,
            locale,
          })
        : null,
    [showVerifyReceipt, cleanCertificateCode, verifyUrl, envelopeTitle, effectiveSignerName, locale],
  );
  const qr = useMemo(
    () => (signingUrl ? safeQrSvgPath(signingUrl, SIGN_QR_QUIET_ZONE) : null),
    [signingUrl],
  );

  // Notify parent once when the active signer finishes signing so envelope detail & KYC card refresh.
  useEffect(() => {
    if (!open || !activeSignerId || !isCompleted) return;
    if (notifiedSignedRef.current.has(activeSignerId)) return;
    notifiedSignedRef.current.add(activeSignerId);
    void onSignedOrChanged?.();
  }, [open, activeSignerId, isCompleted, onSignedOrChanged]);

  // Notify parent once more when sealing finishes so parent envelope status reflects sealed certificate.
  useEffect(() => {
    if (!open || !showVerifyReceipt || notifiedSealedRef.current) return;
    notifiedSealedRef.current = true;
    void onSignedOrChanged?.();
  }, [open, showVerifyReceipt, onSignedOrChanged]);

  // Live 1s countdown while open and not yet completed.
  useEffect(() => {
    if (!open || !effectiveExpiresAt || isCompleted) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, effectiveExpiresAt, isCompleted]);

  // Auto-rotate at T-10s/expiry only while customer has not opened the QR and cap (< 6) is not reached.
  useEffect(() => {
    if (!open || !activeSignerId || !effectiveExpiresAt) return;
    if (!shouldAutoRotateNow) return;
    if (lastAutoRotatedExpiryRef.current === effectiveExpiresAt) return;
    lastAutoRotatedExpiryRef.current = effectiveExpiresAt;
    setAutoRotateCount((count) => count + 1);
    void mintForSigner(activeSignerId, COUNTER_QR_AUTO_ROTATE_TTL_MINUTES);
  }, [open, activeSignerId, effectiveExpiresAt, shouldAutoRotateNow, mintForSigner]);

  if (!open) return null;

  const hasUploadedId = uploadedAttachments.length > 0;
  const stages: Array<{ key: CounterStageKey; reached: boolean; active: boolean }> = [
    { key: 'waiting', reached: true, active: !hasOpened && !hasUploadedId && !isCompleted },
    { key: 'opened', reached: hasOpened, active: hasOpened && !hasUploadedId && !isCompleted },
    { key: 'uploaded_id', reached: hasUploadedId, active: hasUploadedId && !isCompleted },
    { key: 'signed', reached: isCompleted, active: isCompleted },
  ];

  const waitingForSealReceipt =
    isCompleted &&
    !showVerifyReceipt &&
    liveStatus !== null &&
    liveStatus.envelopeStatus === 'completed' &&
    liveStatus.nextDueSigner === null &&
    liveStatus.sealStatus !== 'failed' &&
    !isConfidentialSignSourceKind(liveStatus.sourceKind) &&
    postSignPollsRef.current < COUNTER_QR_SEAL_POLL_MAX_ATTEMPTS;

  const autoRotateCapReached = autoRotate && autoRotateCount >= COUNTER_QR_AUTO_ROTATE_MAX;

  const handleToggleAutoRotate = (checked: boolean) => {
    setAutoRotate(checked);
    if (checked && activeSignerId && !hasOpened && !isCompleted && !isTerminalSigner && !minting) {
      lastAutoRotatedExpiryRef.current = null;
      void mintForSigner(activeSignerId, COUNTER_QR_AUTO_ROTATE_TTL_MINUTES);
    }
  };

  const handleCopy = async () => {
    if (!signingUrl) return;
    if (await copyTextToClipboard(signingUrl)) {
      setCopied(true);
      toast(t('copiedToast'), 'success');
    }
  };

  const handleCopyZaloReceipt = async () => {
    if (!zaloReceiptDraft?.text) return;
    if (await copyTextToClipboard(zaloReceiptDraft.text)) {
      setCopiedZaloReceipt(true);
      toast(t('zaloReceiptCopiedToast'), 'success');
    }
  };

  const handleCopyVerifyLink = async () => {
    if (!verifyUrl) return;
    if (await copyTextToClipboard(verifyUrl)) {
      setCopiedVerifyLink(true);
      toast(t('verifyLinkCopiedToast'), 'success');
    }
  };

  const handleDownloadVerifyQr = async () => {
    if (!verifyQr?.ok || !cleanCertificateCode || downloadingVerifyQr) return;
    setDownloadingVerifyQr(true);
    try {
      const safeFileCode = cleanCertificateCode.replace(/[^A-Z0-9_-]/g, '');
      const ok = await downloadQrSvgAsPng({
        viewBox: verifyQr.viewBox,
        pathD: verifyQr.d,
        filename: `ludy-verify-${safeFileCode || 'receipt'}.png`,
      });
      if (ok) {
        toast(t('verifyQrDownloadedToast'), 'success');
      } else {
        toast(t('verifyQrDownloadFailedToast'), 'error');
      }
    } finally {
      setDownloadingVerifyQr(false);
    }
  };

  const handleSwitchNextSigner = () => {
    const next = liveStatus?.nextDueSigner;
    if (!next) return;
    setActiveSignerId(next.id);
    setActiveSignerName(next.name);
    setSigningUrl('');
    setExpiresAt(null);
    setMintError(null);
    setAutoRotateCount(0);
    setCopiedZaloReceipt(false);
    setCopiedVerifyLink(false);
    postSignPollsRef.current = 0;
    lastAutoRotatedExpiryRef.current = null;
    void mintForSigner(next.id, autoRotate ? COUNTER_QR_AUTO_ROTATE_TTL_MINUTES : COUNTER_QR_TTL_MINUTES);
  };

  const handleJumpToKyc = () => {
    onOpenChange(false);
    onJumpToKyc?.();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        closeLabel={common('close')}
        data-testid="sign-counter-qr-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>
            {t('description', {
              signer: effectiveSignerName || envelopeTitle,
              title: envelopeTitle,
            })}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div
            className="flex flex-wrap items-center gap-1.5"
            role="status"
            aria-live="polite"
            data-testid="counter-qr-stage-pills"
          >
            {stages.map((stage) => (
              <Badge
                key={stage.key}
                variant={
                  stage.key === 'signed' && stage.reached
                    ? 'success'
                    : stage.active
                      ? 'brand'
                      : stage.reached
                        ? 'secondary'
                        : 'outline'
                }
                data-testid={`counter-qr-stage-${stage.key}`}
                data-active={stage.active ? 'true' : 'false'}
                data-reached={stage.reached ? 'true' : 'false'}
              >
                {t(`stages.${stage.key}`)}
              </Badge>
            ))}
          </div>

          {mintError ? <ErrorText>{mintError}</ErrorText> : null}

          {isCompleted ? (
            <div className="space-y-3">
              <Alert data-testid="counter-qr-completed-alert">
                <AlertDescription>{t('completedNotice', { signer: effectiveSignerName })}</AlertDescription>
              </Alert>

              {waitingForSealReceipt ? (
                <p
                  className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                  role="status"
                  data-testid="counter-qr-sealing-wait"
                >
                  {t('sealingWaitNotice')}
                </p>
              ) : null}

              {showVerifyReceipt && cleanCertificateCode && verifyUrl ? (
                <div
                  className="space-y-3 rounded-lg border border-border bg-muted/30 p-3"
                  data-testid="counter-qr-verify-receipt"
                >
                  <div className="space-y-0.5">
                    <p className="text-xs font-semibold text-foreground [overflow-wrap:anywhere]">
                      {t('verifyReceiptTitle')}
                    </p>
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {t('verifyReceiptDescription')}
                    </p>
                  </div>

                  <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
                    {verifyQr?.ok ? (
                      <div
                        className="flex shrink-0 items-center justify-center rounded-lg border border-border bg-image-surface p-2 text-foreground dark:text-background"
                        data-testid="counter-qr-verify-svg-wrap"
                      >
                        <svg
                          viewBox={verifyQr.viewBox}
                          className="h-28 w-28"
                          role="img"
                          aria-label={t('verifyQrImageAria', { code: cleanCertificateCode })}
                          shapeRendering="crispEdges"
                          data-testid="counter-qr-verify-svg"
                        >
                          <path d={verifyQr.d} fill="currentColor" />
                        </svg>
                      </div>
                    ) : null}

                    <div className="min-w-0 flex-1 space-y-2 self-stretch">
                      <div className="rounded-md border border-border/80 bg-card px-2.5 py-1.5">
                        <p className="text-xs text-muted-foreground">{t('verifyCodeLabel')}</p>
                        <p
                          className="font-mono text-xs font-semibold text-foreground [overflow-wrap:anywhere]"
                          data-testid="counter-qr-verify-code"
                        >
                          {cleanCertificateCode}
                        </p>
                      </div>

                      <div className="grid grid-cols-1 gap-1.5">
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          className="min-h-11 w-full"
                          disabled={!zaloReceiptDraft?.text}
                          onClick={() => void handleCopyZaloReceipt()}
                          data-testid="counter-qr-copy-zalo-receipt-btn"
                        >
                          {copiedZaloReceipt ? t('copiedZaloReceiptButton') : t('copyZaloReceiptButton')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 w-full"
                          onClick={() => void handleCopyVerifyLink()}
                          data-testid="counter-qr-copy-verify-link-btn"
                        >
                          {copiedVerifyLink ? t('copiedVerifyLinkButton') : t('copyVerifyLinkButton')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 w-full"
                          disabled={!verifyQr?.ok || downloadingVerifyQr}
                          loading={downloadingVerifyQr}
                          onClick={() => void handleDownloadVerifyQr()}
                          data-testid="counter-qr-download-verify-qr-btn"
                        >
                          {t('downloadVerifyQrButton')}
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3">
              {minting && !qr ? (
                <div
                  className="flex h-56 w-56 items-center justify-center rounded-xl border border-border bg-muted/40 text-xs text-muted-foreground"
                  data-testid="counter-qr-loading"
                >
                  {t('mintingLabel')}
                </div>
              ) : qr && qr.ok ? (
                <div
                  className="mx-auto flex w-fit items-center justify-center rounded-xl border border-border bg-image-surface p-4 text-foreground dark:text-background"
                  data-testid="counter-qr-svg-wrap"
                >
                  <svg
                    viewBox={qr.viewBox}
                    className="h-56 w-56 max-sm:h-52 max-sm:w-52"
                    role="img"
                    aria-label={t('qrImageAria', { signer: effectiveSignerName || envelopeTitle })}
                    shapeRendering="crispEdges"
                    data-testid="counter-qr-svg"
                  >
                    <path d={qr.d} fill="currentColor" />
                  </svg>
                </div>
              ) : qr && !qr.ok ? (
                <Alert data-testid="counter-qr-fallback">
                  <AlertDescription>{t('qrUnavailableFallback')}</AlertDescription>
                </Alert>
              ) : null}

              <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
                {remainingMs !== null ? (
                  <Badge
                    variant={isExpired ? 'destructive' : 'outline'}
                    className="font-mono"
                    data-testid="counter-qr-countdown"
                  >
                    {isExpired
                      ? t('expiredLabel')
                      : t('countdownLabel', { time: formatCountdown(remainingMs) })}
                  </Badge>
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  loading={minting}
                  disabled={!activeSignerId}
                  onClick={() => {
                    if (activeSignerId) {
                      lastAutoRotatedExpiryRef.current = null;
                      void mintForSigner(
                        activeSignerId,
                        autoRotate ? COUNTER_QR_AUTO_ROTATE_TTL_MINUTES : COUNTER_QR_TTL_MINUTES,
                      );
                    }
                  }}
                  data-testid="counter-qr-remint-btn"
                >
                  {t('remintButton')}
                </Button>
              </div>

              <div className="w-full space-y-1.5 rounded-lg border border-border bg-muted/30 p-3">
                <div className="flex items-center justify-between gap-3">
                  <Label
                    htmlFor={autoRotateId}
                    className="min-w-0 flex-1 cursor-pointer text-xs font-medium text-foreground [overflow-wrap:anywhere]"
                  >
                    {t('autoRotateLabel')}
                  </Label>
                  <Switch
                    id={autoRotateId}
                    checked={autoRotate}
                    disabled={!activeSignerId || isTerminalSigner}
                    className="min-h-11 min-w-11 shrink-0"
                    onCheckedChange={(checked) => handleToggleAutoRotate(Boolean(checked))}
                    data-testid="counter-qr-auto-rotate-toggle"
                  />
                </div>
                <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {t('autoRotateHint', { max: String(COUNTER_QR_AUTO_ROTATE_MAX) })}
                </p>
                {autoRotate ? (
                  autoRotateCapReached ? (
                    <p
                      className="text-xs font-medium text-destructive [overflow-wrap:anywhere]"
                      role="status"
                      data-testid="counter-qr-auto-rotate-cap"
                    >
                      {t('autoRotateCapReached', { max: String(COUNTER_QR_AUTO_ROTATE_MAX) })}
                    </p>
                  ) : hasOpened ? (
                    <p
                      className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                      role="status"
                      data-testid="counter-qr-auto-rotate-paused"
                    >
                      {t('autoRotatePausedOpened')}
                    </p>
                  ) : (
                    <p
                      className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
                      role="status"
                      data-testid="counter-qr-auto-rotate-status"
                    >
                      {t('autoRotateStatus', {
                        count: String(autoRotateCount),
                        max: String(COUNTER_QR_AUTO_ROTATE_MAX),
                      })}
                    </p>
                  )
                ) : null}
              </div>

              {signingUrl ? (
                <div className="w-full space-y-1.5">
                  <Label htmlFor={urlInputId} className="text-xs">
                    {autoRotate ? t('linkLabelAutoRotate') : t('linkLabel')}
                  </Label>
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <Input
                      id={urlInputId}
                      readOnly
                      value={signingUrl}
                      className="min-h-11 min-w-0 flex-1 font-mono text-xs"
                      data-testid="counter-qr-url-input"
                    />
                    <Button
                      type="button"
                      variant="outline"
                      className="min-h-11 shrink-0"
                      onClick={() => void handleCopy()}
                      data-testid="counter-qr-copy-btn"
                    >
                      {copied ? t('copiedButton') : t('copyButton')}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          )}

          {uploadedAttachments.length > 0 ? (
            <div
              className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-xs"
              data-testid="counter-qr-attachments"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">{t('attachmentsHeading')}</span>
                {onJumpToKyc ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    onClick={handleJumpToKyc}
                    data-testid="counter-qr-jump-kyc-btn"
                  >
                    {t('jumpToKycButton')}
                  </Button>
                ) : null}
              </div>
              <ul className="space-y-1.5">
                {uploadedAttachments.map((att) => (
                  <li
                    key={att.fieldId}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5"
                    data-testid={`counter-qr-attachment-${att.fieldId}`}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium text-foreground">{att.filename}</p>
                      <p className="truncate font-mono text-xs text-muted-foreground">
                        SHA-256: {att.sha256.slice(0, 12)}...
                      </p>
                    </div>
                    <Badge variant={kycStatusVariant(att.kycStatus)} className="shrink-0 text-xs">
                      {tKyc(`status.${att.kycStatus ?? 'unverified'}`)}
                    </Badge>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {liveStatus?.nextDueSigner ? (
            <div
              className="flex flex-col gap-2 rounded-lg border border-border bg-muted/40 p-3 sm:flex-row sm:items-center sm:justify-between"
              data-testid="counter-qr-next-signer-box"
            >
              <div className="min-w-0 text-xs">
                <p className="font-medium text-foreground">{t('nextSignerHeading')}</p>
                <p className="truncate text-muted-foreground">
                  {liveStatus.nextDueSigner.name} ({liveStatus.nextDueSigner.roleLabel})
                </p>
              </div>
              <Button
                type="button"
                variant="default"
                className="min-h-11 shrink-0"
                onClick={handleSwitchNextSigner}
                data-testid="counter-qr-next-signer-btn"
              >
                {t('nextSignerButton')}
              </Button>
            </div>
          ) : null}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => onOpenChange(false)}
            data-testid="counter-qr-close-btn"
          >
            {common('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
