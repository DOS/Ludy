// SPDX-License-Identifier: AGPL-3.0-only
// 1-click Counter QR Kiosk Dialog for in-person shop/counter signing (Slice 14b, #6956).
// Auto-mints a 15-minute in-person token, renders an offline SVG QR, polls live stage progression every 3s,
// and supports 1-click handoff to the next due signer or jumping directly to EnvelopeKycCard.
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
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
import { errorMessage } from '../../lib/api.ts';
import { safeQrSvgPath } from '../../lib/qr-svg.ts';
import { signApi, type SignInPersonStatusOutput } from '../../lib/sign-api.ts';
import { buildInPersonSigningUrl, copyTextToClipboard } from '../../lib/sign-hash.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';
import { SIGN_QR_QUIET_ZONE } from './sign-qr-modal.tsx';

const COUNTER_QR_TTL_MINUTES = 15;
const COUNTER_QR_POLL_MS = 3_000;

export interface SignCounterQrDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  envelopeId: string;
  envelopeTitle: string;
  initialSignerId: string | null;
  initialSignerName?: string | undefined;
  onSignedOrChanged?: (() => Promise<void> | void) | undefined;
  onJumpToKyc?: (() => void) | undefined;
}

type CounterStageKey = 'waiting' | 'opened' | 'uploaded_id' | 'signed';

function isTerminalSignerStatus(status: SignInPersonStatusOutput['signerStatus'] | undefined): boolean {
  return status === 'signed' || status === 'declined' || status === 'voided' || status === 'expired';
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
  onSignedOrChanged,
  onJumpToKyc,
}: SignCounterQrDialogProps) {
  const t = useTranslations('sign.counterQr');
  const tKyc = useTranslations('sign.kyc');
  const common = useTranslations('common');
  const urlInputId = useId();

  const [activeSignerId, setActiveSignerId] = useState<string | null>(initialSignerId);
  const [activeSignerName, setActiveSignerName] = useState<string>(initialSignerName ?? '');
  const [signingUrl, setSigningUrl] = useState<string>('');
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [minting, setMinting] = useState(false);
  const [mintError, setMintError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const mintGenRef = useRef(0);
  const notifiedSignedRef = useRef<Set<string>>(new Set());

  const mintForSigner = useCallback(
    async (signerId: string) => {
      const gen = ++mintGenRef.current;
      setMinting(true);
      setMintError(null);
      setCopied(false);
      try {
        const res = await signApi.startInPersonSigning(envelopeId, signerId, COUNTER_QR_TTL_MINUTES);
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
      setSigningUrl('');
      setExpiresAt(null);
      setMintError(null);
      setMinting(false);
      setCopied(false);
      return;
    }
    setActiveSignerId(initialSignerId);
    setActiveSignerName(initialSignerName ?? '');
    notifiedSignedRef.current.clear();
    if (initialSignerId) {
      void mintForSigner(initialSignerId);
    }
  }, [open, initialSignerId, initialSignerName, mintForSigner]);

  const statusQuery = useQuery({
    queryKey: ['sign', 'in-person-status', envelopeId, activeSignerId],
    queryFn: () => signApi.getInPersonStatus(envelopeId, activeSignerId!),
    enabled: open && Boolean(envelopeId) && Boolean(activeSignerId),
    refetchInterval: (query) => {
      if (!open) return false;
      if (query.state.status === 'error') return false;
      if (isTerminalSignerStatus(query.state.data?.signerStatus)) return false;
      return COUNTER_QR_POLL_MS;
    },
  });

  const liveStatus = statusQuery.data ?? null;
  const effectiveSignerName = liveStatus?.signerName || activeSignerName;
  const effectiveExpiresAt = expiresAt ?? liveStatus?.activeInPersonExpiresAt ?? null;
  const isCompleted = liveStatus?.signerStatus === 'signed';

  // Notify parent once when the active signer finishes signing so envelope detail & KYC card refresh.
  useEffect(() => {
    if (!open || !activeSignerId || !isCompleted) return;
    if (notifiedSignedRef.current.has(activeSignerId)) return;
    notifiedSignedRef.current.add(activeSignerId);
    void onSignedOrChanged?.();
  }, [open, activeSignerId, isCompleted, onSignedOrChanged]);

  // Live 1s countdown while open and not yet completed.
  useEffect(() => {
    if (!open || !effectiveExpiresAt || isCompleted) return;
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, effectiveExpiresAt, isCompleted]);

  if (!open) return null;

  const remainingMs = effectiveExpiresAt ? new Date(effectiveExpiresAt).getTime() - nowMs : null;
  const isExpired = remainingMs !== null && remainingMs <= 0 && !isCompleted;

  const uploadedAttachments = liveStatus?.uploadedAttachments ?? [];
  const hasOpened = Boolean(
    liveStatus &&
      (liveStatus.viewedAt ||
        liveStatus.signerStatus === 'viewed' ||
        uploadedAttachments.length > 0 ||
        liveStatus.signerStatus === 'signed'),
  );
  const hasUploadedId = uploadedAttachments.length > 0;
  const stages: Array<{ key: CounterStageKey; reached: boolean; active: boolean }> = [
    { key: 'waiting', reached: true, active: !hasOpened && !hasUploadedId && !isCompleted },
    { key: 'opened', reached: hasOpened, active: hasOpened && !hasUploadedId && !isCompleted },
    { key: 'uploaded_id', reached: hasUploadedId, active: hasUploadedId && !isCompleted },
    { key: 'signed', reached: isCompleted, active: isCompleted },
  ];

  const qr = signingUrl ? safeQrSvgPath(signingUrl, SIGN_QR_QUIET_ZONE) : null;

  const handleCopy = async () => {
    if (!signingUrl) return;
    if (await copyTextToClipboard(signingUrl)) {
      setCopied(true);
      toast(t('copiedToast'));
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
    void mintForSigner(next.id);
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
            <Alert data-testid="counter-qr-completed-alert">
              <AlertDescription>{t('completedNotice', { signer: effectiveSignerName })}</AlertDescription>
            </Alert>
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
                    if (activeSignerId) void mintForSigner(activeSignerId);
                  }}
                  data-testid="counter-qr-remint-btn"
                >
                  {t('remintButton')}
                </Button>
              </div>

              {signingUrl ? (
                <div className="w-full space-y-1.5">
                  <Label htmlFor={urlInputId} className="text-xs">
                    {t('linkLabel')}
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
                      <p className="truncate font-mono text-[11px] text-muted-foreground">
                        SHA-256: {att.sha256.slice(0, 12)}...
                      </p>
                    </div>
                    <Badge variant={kycStatusVariant(att.kycStatus)} className="shrink-0 text-[10px]">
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
