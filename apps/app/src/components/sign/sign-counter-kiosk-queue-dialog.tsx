// SPDX-License-Identifier: AGPL-3.0-only
// Counter Kiosk Sequential Multi-Contract Signing Queue Dialog (Slice 51, #8053).
// Supports setup selection (up to 10 eligible envelopes), switchable QR / isolated screen handoff (?in_person=1),
// generation-guarded live polling every 3s, multi-signer handoff, auto-advance, and redacted Zalo summary.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Label } from '@ludy/ui/components/label';
import { Switch } from '@ludy/ui/components/switch';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage } from '../../lib/api.ts';
import { safeQrSvgPath } from '../../lib/qr-svg.ts';
import { signApi, type SignInPersonStatusOutput } from '../../lib/sign-api.ts';
import { buildInPersonSigningUrl, buildPublicVerifyUrl, copyTextToClipboard } from '../../lib/sign-hash.ts';
import {
  KIOSK_QUEUE_MAX_ITEMS,
  advanceToNextPending,
  buildKioskQueueZaloSummary,
  filterKioskEligibleEnvelopes,
  initQueue,
  markStepSigned,
  markStepSkipped,
  pickNextDueSigner,
  summarizeKioskQueue,
  type KioskQueueEnvelopeInput,
  type KioskQueueState,
} from '../../lib/sign-kiosk-queue.ts';
import { isConfidentialSignSourceKind } from '../../lib/sign-zalo-handoff.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';
import {
  COUNTER_QR_AUTO_ROTATE_MAX,
  COUNTER_QR_AUTO_ROTATE_TTL_MINUTES,
  COUNTER_QR_TTL_MINUTES,
  shouldAutoRotateCounterQr,
} from './sign-counter-qr-dialog.tsx';
import { SIGN_QR_QUIET_ZONE } from './sign-qr-modal.tsx';

const KIOSK_POLL_MS = 3_000;
const KIOSK_AUTO_ADVANCE_MS = 1_500;

type KioskPhase = 'setup' | 'active' | 'summary';
type KioskHandoffMode = 'qr' | 'screen';

export interface SignCounterKioskQueueDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  envelopes: readonly KioskQueueEnvelopeInput[];
  skipSetup?: boolean | undefined;
  onQueueChanged?: (() => Promise<void> | void) | undefined;
}

function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(remainingMs / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function isTerminalStatus(status: SignInPersonStatusOutput | null): boolean {
  if (!status) return false;
  if (
    status.signerStatus === 'signed' ||
    status.signerStatus === 'declined' ||
    status.signerStatus === 'voided' ||
    status.signerStatus === 'expired'
  ) {
    return true;
  }
  return (
    status.envelopeStatus === 'completed' ||
    status.envelopeStatus === 'declined' ||
    status.envelopeStatus === 'voided' ||
    status.envelopeStatus === 'expired'
  );
}

export function SignCounterKioskQueueDialog({
  open,
  onOpenChange,
  envelopes,
  skipSetup = false,
  onQueueChanged,
}: SignCounterKioskQueueDialogProps) {
  const t = useTranslations('sign.kioskQueue');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const autoRotateId = useId();

  const eligibleEnvelopes = useMemo(
    () => filterKioskEligibleEnvelopes(envelopes, KIOSK_QUEUE_MAX_ITEMS),
    [envelopes],
  );

  const [phase, setPhase] = useState<KioskPhase>(() =>
    skipSetup && eligibleEnvelopes.length > 0 ? 'active' : 'setup',
  );
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(eligibleEnvelopes.map((e) => e.id)),
  );
  const [queue, setQueue] = useState<KioskQueueState>(() =>
    skipSetup ? initQueue(eligibleEnvelopes, KIOSK_QUEUE_MAX_ITEMS) : initQueue([]),
  );
  const [handoffMode, setHandoffMode] = useState<KioskHandoffMode>('qr');
  const [autoRotate, setAutoRotate] = useState(false);
  const [autoRotateCount, setAutoRotateCount] = useState(0);

  const [activeSignerId, setActiveSignerId] = useState<string | null>(null);
  const [activeSignerName, setActiveSignerName] = useState('');
  const [activeSignerRole, setActiveSignerRole] = useState('');
  const [signingUrl, setSigningUrl] = useState('');
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [loadingStep, setLoadingStep] = useState(false);
  const [stepError, setStepError] = useState<string | null>(null);
  const [noDueSigner, setNoDueSigner] = useState(false);
  const [liveStatus, setLiveStatus] = useState<SignInPersonStatusOutput | null>(null);
  const [checkingStatus, setCheckingStatus] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedSummary, setCopiedSummary] = useState(false);
  const [autoAdvancing, setAutoAdvancing] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const stepGenRef = useRef(0);
  const mintGenRef = useRef(0);
  const wasOpenRef = useRef(false);
  const onQueueChangedRef = useRef(onQueueChanged);
  onQueueChangedRef.current = onQueueChanged;
  const lastAutoRotatedExpiryRef = useRef<string | null>(null);
  const autoAdvanceTimerRef = useRef<number | null>(null);
  const signedNotifiedRef = useRef<Set<string>>(new Set());

  const clearAutoAdvanceTimer = useCallback(() => {
    if (autoAdvanceTimerRef.current !== null) {
      window.clearTimeout(autoAdvanceTimerRef.current);
      autoAdvanceTimerRef.current = null;
    }
    setAutoAdvancing(false);
  }, []);

  // Cancel in-flight requests and pending timers on unmount.
  useEffect(() => {
    return () => {
      stepGenRef.current += 1;
      mintGenRef.current += 1;
      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current);
        autoAdvanceTimerRef.current = null;
      }
    };
  }, []);

  const resetActiveStepState = useCallback(() => {
    clearAutoAdvanceTimer();
    setActiveSignerId(null);
    setActiveSignerName('');
    setActiveSignerRole('');
    setSigningUrl('');
    setExpiresAt(null);
    setStepError(null);
    setNoDueSigner(false);
    setLiveStatus(null);
    setCheckingStatus(false);
    setCopiedLink(false);
    setAutoRotateCount(0);
    lastAutoRotatedExpiryRef.current = null;
  }, [clearAutoAdvanceTimer]);

  // Reset or initialize dialog only on open/close transitions so reactive envelope updates never reset active queue progress.
  useEffect(() => {
    if (!open) {
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        stepGenRef.current += 1;
        mintGenRef.current += 1;
        resetActiveStepState();
        setCopiedSummary(false);
        setLoadingStep(false);
        signedNotifiedRef.current.clear();
      }
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    stepGenRef.current += 1;
    mintGenRef.current += 1;
    resetActiveStepState();
    setCopiedSummary(false);
    setHandoffMode('qr');
    setAutoRotate(false);
    signedNotifiedRef.current.clear();

    if (skipSetup) {
      const initial = initQueue(eligibleEnvelopes, KIOSK_QUEUE_MAX_ITEMS);
      setQueue(initial);
      setPhase(initial.steps.length > 0 ? 'active' : 'setup');
    } else {
      setSelectedIds(new Set(eligibleEnvelopes.map((e) => e.id)));
      setQueue(initQueue([]));
      setPhase('setup');
    }
  }, [open, skipSetup, eligibleEnvelopes, resetActiveStepState]);

  // Transition to summary view cleanly whenever queue finishes during active phase.
  useEffect(() => {
    if (open && phase === 'active' && queue.finished) {
      setPhase('summary');
    }
  }, [open, phase, queue.finished]);

  const currentStep =
    phase === 'active' && queue.currentIndex >= 0 ? (queue.steps[queue.currentIndex] ?? null) : null;

  const mintSignerSession = useCallback(
    async (
      envelopeId: string,
      signerId: string,
      ttlMinutes: number,
      stepGen: number,
    ): Promise<void> => {
      const mintGen = ++mintGenRef.current;
      setLoadingStep(true);
      setStepError(null);
      setCopiedLink(false);
      try {
        const res = await signApi.startInPersonSigning(envelopeId, signerId, ttlMinutes);
        if (stepGenRef.current !== stepGen || mintGenRef.current !== mintGen) return;
        setSigningUrl(buildInPersonSigningUrl(res.token));
        setExpiresAt(res.expiresAt);
        setNowMs(Date.now());
      } catch (err) {
        if (stepGenRef.current !== stepGen || mintGenRef.current !== mintGen) return;
        setStepError(errorMessage(err));
      } finally {
        if (stepGenRef.current === stepGen && mintGenRef.current === mintGen) {
          setLoadingStep(false);
        }
      }
    },
    [],
  );

  // Load due signer and mint initial in-person token when entering an active step.
  const currentEnvelopeId = currentStep?.envelopeId ?? null;
  const currentStepSourceKind = currentStep?.sourceKind ?? '';
  useEffect(() => {
    if (!open || phase !== 'active' || !currentEnvelopeId) return;
    const gen = ++stepGenRef.current;
    mintGenRef.current += 1;
    resetActiveStepState();
    setLoadingStep(true);

    void (async () => {
      try {
        const detail = await signApi.getEnvelope(currentEnvelopeId);
        if (stepGenRef.current !== gen) return;
        const due = pickNextDueSigner(detail.signers ?? []);
        if (!due) {
          setNoDueSigner(true);
          setLoadingStep(false);
          return;
        }
        setActiveSignerId(due.id);
        setActiveSignerName(due.name);
        setActiveSignerRole(due.roleLabel ?? due.signerRole ?? 'signer');
        const ttl = autoRotate ? COUNTER_QR_AUTO_ROTATE_TTL_MINUTES : COUNTER_QR_TTL_MINUTES;
        await mintSignerSession(currentEnvelopeId, due.id, ttl, gen);
      } catch (err) {
        if (stepGenRef.current !== gen) return;
        setStepError(errorMessage(err));
        setLoadingStep(false);
      }
    })();

    return () => {
      stepGenRef.current += 1;
      mintGenRef.current += 1;
    };
    // Intentionally keyed on open/phase/currentEnvelopeId so toggling autoRotate does not reload getEnvelope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, phase, currentEnvelopeId, resetActiveStepState, mintSignerSession]);

  const pollStatusOnce = useCallback(
    async (
      envelopeId: string,
      signerId: string,
      gen: number,
      isCancelled?: () => boolean,
    ): Promise<void> => {
      setCheckingStatus(true);
      try {
        const status = await signApi.getInPersonStatus(envelopeId, signerId);
        if (isCancelled?.() || stepGenRef.current !== gen) return;
        setLiveStatus(status);
      } catch {
        // Keep polling resilient; manual refresh shows error if needed.
      } finally {
        if (!isCancelled?.() && stepGenRef.current === gen) {
          setCheckingStatus(false);
        }
      }
    },
    [],
  );

  const isTerminal = isTerminalStatus(liveStatus);
  const isSignerSigned = liveStatus?.signerStatus === 'signed';
  const hasNextDueOnSameEnvelope = Boolean(isSignerSigned && liveStatus?.nextDueSigner);
  const isEnvelopeDoneForStep = Boolean(
    liveStatus &&
      (liveStatus.envelopeStatus === 'completed' ||
        (liveStatus.signerStatus === 'signed' && liveStatus.nextDueSigner === null)),
  );

  // Poll live status every 3s while active and non-terminal; stop immediately on close, unmount, or terminal status.
  useEffect(() => {
    if (!open || phase !== 'active' || !currentEnvelopeId || !activeSignerId || isTerminal) {
      return;
    }
    let cancelled = false;
    const gen = stepGenRef.current;
    const isCancelled = () => cancelled;
    void pollStatusOnce(currentEnvelopeId, activeSignerId, gen, isCancelled);
    const intervalId = window.setInterval(() => {
      if (cancelled || stepGenRef.current !== gen) return;
      void pollStatusOnce(currentEnvelopeId, activeSignerId, gen, isCancelled);
    }, KIOSK_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
    };
  }, [open, phase, currentEnvelopeId, activeSignerId, isTerminal, pollStatusOnce]);

  // Mark step signed and auto-advance after brief 1.5s notice once contract is complete (no nextDueSigner).
  const liveSignerId = liveStatus?.signerId ?? null;
  const liveSignerName = liveStatus?.signerName ?? '';
  const liveSourceKind = liveStatus?.sourceKind ?? '';
  const liveCertificateCode = liveStatus?.certificateCode ?? null;
  useEffect(() => {
    if (!open || phase !== 'active' || !currentEnvelopeId || !isEnvelopeDoneForStep || !liveSignerId) {
      return;
    }
    const stepKey = `${currentEnvelopeId}:${liveSignerId}`;
    if (!signedNotifiedRef.current.has(stepKey)) {
      signedNotifiedRef.current.add(stepKey);
      const confidential = isConfidentialSignSourceKind(liveSourceKind || currentStepSourceKind);
      const cleanCode = !confidential ? (liveCertificateCode?.trim().toUpperCase() ?? null) : null;
      const verifyUrl = cleanCode ? buildPublicVerifyUrl(cleanCode) : null;
      setQueue((prev) =>
        markStepSigned(prev, currentEnvelopeId, {
          signedByName: liveSignerName || activeSignerName || null,
          certificateCode: cleanCode,
          verifyUrl,
        }),
      );
      void onQueueChangedRef.current?.();
    }

    if (autoAdvanceTimerRef.current !== null) return;
    setAutoAdvancing(true);
    const envelopeIdx = queue.currentIndex;
    autoAdvanceTimerRef.current = window.setTimeout(() => {
      autoAdvanceTimerRef.current = null;
      setAutoAdvancing(false);
      setQueue((prev) => advanceToNextPending(prev, envelopeIdx));
    }, KIOSK_AUTO_ADVANCE_MS);

    return () => {
      clearAutoAdvanceTimer();
    };
  }, [
    open,
    phase,
    currentEnvelopeId,
    currentStepSourceKind,
    isEnvelopeDoneForStep,
    liveSignerId,
    liveSignerName,
    liveSourceKind,
    liveCertificateCode,
    activeSignerName,
    queue.currentIndex,
    clearAutoAdvanceTimer,
  ]);

  // Notify parent when one signer signs in a multi-signer contract so list/detail stay fresh.
  useEffect(() => {
    if (!open || phase !== 'active' || !currentEnvelopeId || !hasNextDueOnSameEnvelope || !liveSignerId) return;
    const key = `${currentEnvelopeId}:${liveSignerId}`;
    if (signedNotifiedRef.current.has(key)) return;
    signedNotifiedRef.current.add(key);
    void onQueueChangedRef.current?.();
  }, [open, phase, currentEnvelopeId, hasNextDueOnSameEnvelope, liveSignerId]);

  const effectiveExpiresAt = expiresAt ?? liveStatus?.activeInPersonExpiresAt ?? null;
  const hasOpened = Boolean(
    liveStatus &&
      (liveStatus.viewedAt ||
        liveStatus.signerStatus === 'viewed' ||
        liveStatus.uploadedAttachments.length > 0 ||
        liveStatus.signerStatus === 'signed'),
  );
  const remainingMs = effectiveExpiresAt ? new Date(effectiveExpiresAt).getTime() - nowMs : null;
  const isExpired = remainingMs !== null && remainingMs <= 0 && !isSignerSigned;

  // Live 1s countdown timer while active and not yet signed.
  useEffect(() => {
    if (!open || phase !== 'active' || !effectiveExpiresAt || isSignerSigned) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, phase, effectiveExpiresAt, isSignerSigned]);

  const shouldAutoRotateNow = shouldAutoRotateCounterQr({
    autoRotate,
    hasOpened,
    isCompleted: isSignerSigned,
    isTerminal,
    minting: loadingStep,
    hasMintError: Boolean(stepError),
    autoRotateCount,
    remainingMs,
  });

  // Auto-rotate 5-min QR at T-10s while customer has not opened the link.
  useEffect(() => {
    if (!open || phase !== 'active' || !currentEnvelopeId || !activeSignerId || !effectiveExpiresAt) return;
    if (!shouldAutoRotateNow) return;
    if (lastAutoRotatedExpiryRef.current === effectiveExpiresAt) return;
    lastAutoRotatedExpiryRef.current = effectiveExpiresAt;
    setAutoRotateCount((c) => c + 1);
    void mintSignerSession(currentEnvelopeId, activeSignerId, COUNTER_QR_AUTO_ROTATE_TTL_MINUTES, stepGenRef.current);
  }, [open, phase, currentEnvelopeId, activeSignerId, effectiveExpiresAt, shouldAutoRotateNow, mintSignerSession]);

  const qr = useMemo(
    () => (signingUrl ? safeQrSvgPath(signingUrl, SIGN_QR_QUIET_ZONE) : null),
    [signingUrl],
  );
  const summary = useMemo(() => summarizeKioskQueue(queue), [queue]);
  const zaloSummary = useMemo(
    () => buildKioskQueueZaloSummary({ steps: queue.steps, locale }),
    [queue.steps, locale],
  );

  if (!open) return null;

  const handleToggleEnvelopeSelection = (id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) {
        if (next.size < KIOSK_QUEUE_MAX_ITEMS) next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  };

  const handleStartQueueFromSetup = () => {
    const chosen = eligibleEnvelopes.filter((e) => selectedIds.has(e.id));
    if (chosen.length === 0) return;
    const nextQueue = initQueue(chosen, KIOSK_QUEUE_MAX_ITEMS);
    setQueue(nextQueue);
    setPhase('active');
  };

  const handleSwitchNextSignerOnSameContract = () => {
    const next = liveStatus?.nextDueSigner;
    if (!next || !currentEnvelopeId) return;
    const gen = ++stepGenRef.current;
    clearAutoAdvanceTimer();
    setActiveSignerId(next.id);
    setActiveSignerName(next.name);
    setActiveSignerRole(next.roleLabel || 'signer');
    setLiveStatus(null);
    setSigningUrl('');
    setExpiresAt(null);
    setAutoRotateCount(0);
    lastAutoRotatedExpiryRef.current = null;
    const ttl = autoRotate ? COUNTER_QR_AUTO_ROTATE_TTL_MINUTES : COUNTER_QR_TTL_MINUTES;
    void mintSignerSession(currentEnvelopeId, next.id, ttl, gen);
  };

  const handleRefreshQr = () => {
    if (!currentEnvelopeId || !activeSignerId || loadingStep) return;
    lastAutoRotatedExpiryRef.current = null;
    const ttl = autoRotate ? COUNTER_QR_AUTO_ROTATE_TTL_MINUTES : COUNTER_QR_TTL_MINUTES;
    void mintSignerSession(currentEnvelopeId, activeSignerId, ttl, stepGenRef.current);
  };

  const handleToggleAutoRotate = (checked: boolean) => {
    setAutoRotate(checked);
    if (
      checked &&
      currentEnvelopeId &&
      activeSignerId &&
      !hasOpened &&
      !isSignerSigned &&
      !isTerminal &&
      !loadingStep
    ) {
      lastAutoRotatedExpiryRef.current = null;
      void mintSignerSession(
        currentEnvelopeId,
        activeSignerId,
        COUNTER_QR_AUTO_ROTATE_TTL_MINUTES,
        stepGenRef.current,
      );
    }
  };

  const handleCopyIsolatedLink = async () => {
    if (!signingUrl) return;
    if (await copyTextToClipboard(signingUrl)) {
      setCopiedLink(true);
      toast(t('copiedToast'), 'success');
    }
  };

  const handleCopyZaloSummary = async () => {
    if (!zaloSummary.text) return;
    if (await copyTextToClipboard(zaloSummary.text)) {
      setCopiedSummary(true);
      toast(t('zaloSummaryCopiedToast'), 'success');
    }
  };

  const handleSkipCurrent = () => {
    if (!currentStep) return;
    stepGenRef.current += 1;
    mintGenRef.current += 1;
    clearAutoAdvanceTimer();
    setQueue((prev) => markStepSkipped(prev, currentStep.envelopeId));
  };

  const handleJumpStep = (delta: -1 | 1) => {
    if (queue.steps.length <= 1) return;
    const targetIdx = queue.currentIndex + delta;
    if (targetIdx < 0 || targetIdx >= queue.steps.length) return;
    stepGenRef.current += 1;
    mintGenRef.current += 1;
    clearAutoAdvanceTimer();
    setQueue((prev) => ({ ...prev, currentIndex: targetIdx, finished: false }));
  };

  const handleAdvanceNow = () => {
    stepGenRef.current += 1;
    mintGenRef.current += 1;
    clearAutoAdvanceTimer();
    setQueue((prev) => advanceToNextPending(prev, prev.currentIndex));
  };

  const handleEndEarly = () => {
    stepGenRef.current += 1;
    mintGenRef.current += 1;
    clearAutoAdvanceTimer();
    setQueue((prev) => ({ ...prev, finished: true }));
    setPhase('summary');
  };

  const progressPct =
    queue.steps.length > 0
      ? Math.round(((summary.signed + summary.skipped) / queue.steps.length) * 100)
      : 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-xl"
        closeLabel={common('close')}
        data-testid="sign-counter-kiosk-queue-dialog"
      >
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>{t('title')}</DialogTitle>
            {phase === 'active' && queue.steps.length > 0 ? (
              <Badge variant="secondary" data-testid="sign-kiosk-step-badge">
                {t('stepBadge', {
                  current: String(queue.currentIndex + 1),
                  total: String(queue.steps.length),
                })}
              </Badge>
            ) : null}
          </div>
          <DialogDescription>
            {phase === 'setup'
              ? t('setupDescription', { max: String(KIOSK_QUEUE_MAX_ITEMS) })
              : phase === 'active'
                ? t('activeDescription', {
                    current: String(Math.max(1, queue.currentIndex + 1)),
                    total: String(queue.steps.length),
                  })
                : t('summaryDescription')}
          </DialogDescription>
        </DialogHeader>

        {phase === 'setup' ? (
          <div className="space-y-3" data-testid="sign-kiosk-setup-view">
            {eligibleEnvelopes.length === 0 ? (
              <Alert>
                <AlertDescription>{t('emptyEligible')}</AlertDescription>
              </Alert>
            ) : (
              <>
                <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>
                    {t('selectedCount', {
                      count: String(selectedIds.size),
                      max: String(KIOSK_QUEUE_MAX_ITEMS),
                    })}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="max-md:min-h-11"
                    onClick={() => setSelectedIds(new Set(eligibleEnvelopes.map((e) => e.id)))}
                  >
                    {t('selectAll', { count: String(eligibleEnvelopes.length) })}
                  </Button>
                </div>
                <div className="max-h-64 space-y-1.5 overflow-y-auto rounded-lg border border-border p-2">
                  {eligibleEnvelopes.map((env) => {
                    const checked = selectedIds.has(env.id);
                    const checkboxId = `kiosk-select-${env.id}`;
                    return (
                      <div
                        key={env.id}
                        className="flex min-h-11 items-center gap-3 rounded-md px-2 py-1.5 hover:bg-muted/50"
                      >
                        <Checkbox
                          id={checkboxId}
                          checked={checked}
                          onCheckedChange={(val) => handleToggleEnvelopeSelection(env.id, Boolean(val))}
                        />
                        <Label
                          htmlFor={checkboxId}
                          className="min-w-0 flex-1 cursor-pointer truncate text-sm font-medium text-foreground"
                        >
                          {env.title}
                        </Label>
                        <Badge variant="outline" className="shrink-0">
                          {env.status}
                        </Badge>
                      </div>
                    );
                  })}
                </div>
              </>
            )}
            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11 sm:min-h-9"
                onClick={() => onOpenChange(false)}
              >
                {common('close')}
              </Button>
              <Button
                type="button"
                className="min-h-11 sm:min-h-9"
                disabled={selectedIds.size === 0}
                onClick={handleStartQueueFromSetup}
                data-testid="sign-kiosk-queue-start-btn"
              >
                {t('startQueueButton', { count: String(selectedIds.size) })}
              </Button>
            </DialogFooter>
          </div>
        ) : null}

        {phase === 'active' && currentStep ? (
          <div className="space-y-4" data-testid="sign-kiosk-active-view">
            {/* Progress bar */}
            <div
              className="h-2 w-full overflow-hidden rounded-full bg-muted"
              role="progressbar"
              aria-label={t('title')}
              aria-valuenow={summary.signed + summary.skipped}
              aria-valuemin={0}
              aria-valuemax={queue.steps.length}
            >
              <div
                className="h-full rounded-full bg-primary transition-all"
                style={{ width: `${progressPct}%` }}
              />
            </div>

            {/* Active contract & signer header */}
            <div className="space-y-1 rounded-lg border border-border bg-muted/30 p-3">
              <p className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]" data-testid="sign-kiosk-current-title">
                {currentStep.title}
              </p>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {activeSignerName ? (
                  <span data-testid="sign-kiosk-current-signer">
                    {t('signerLabel', { signer: activeSignerName })}
                  </span>
                ) : null}
                {activeSignerRole ? (
                  <Badge variant="outline">{t('signerRoleBadge', { role: activeSignerRole })}</Badge>
                ) : null}
                {liveStatus ? (
                  <Badge
                    variant={
                      isSignerSigned
                        ? 'success'
                        : liveStatus.signerStatus === 'viewed'
                          ? 'secondary'
                          : 'outline'
                    }
                    data-testid="sign-kiosk-live-status-badge"
                  >
                    {isSignerSigned
                      ? t('statusSigned')
                      : liveStatus.signerStatus === 'viewed'
                        ? t('statusViewed')
                        : t('statusWaiting')}
                  </Badge>
                ) : null}
              </div>
            </div>

            {/* Mode switcher: Counter QR vs Open Counter Screen */}
            <div className="grid grid-cols-2 gap-2" role="group" aria-label={t('title')}>
              <Button
                type="button"
                size="sm"
                variant={handoffMode === 'qr' ? 'default' : 'outline'}
                className="min-h-11"
                aria-pressed={handoffMode === 'qr'}
                onClick={() => setHandoffMode('qr')}
                data-testid="sign-kiosk-mode-qr-btn"
              >
                {t('modeQrTab')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={handoffMode === 'screen' ? 'default' : 'outline'}
                className="min-h-11"
                aria-pressed={handoffMode === 'screen'}
                onClick={() => setHandoffMode('screen')}
                data-testid="sign-kiosk-mode-screen-btn"
              >
                {t('modeScreenTab')}
              </Button>
            </div>

            {stepError ? <ErrorText>{stepError}</ErrorText> : null}

            {noDueSigner ? (
              <Alert data-testid="sign-kiosk-no-due-signer">
                <AlertDescription>{t('noDueSigner')}</AlertDescription>
              </Alert>
            ) : loadingStep && !signingUrl ? (
              <p className="py-6 text-center text-sm text-muted-foreground" role="status">
                {t('loadingEnvelope')}
              </p>
            ) : (
              <>
                {hasNextDueOnSameEnvelope && liveStatus?.nextDueSigner ? (
                  <Alert data-testid="sign-kiosk-next-signer-alert">
                    <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                      <span>{t('nextDueSignerHeading')}</span>
                      <Button
                        type="button"
                        size="sm"
                        className="min-h-11 sm:min-h-9"
                        onClick={handleSwitchNextSignerOnSameContract}
                        data-testid="sign-kiosk-switch-next-signer-btn"
                      >
                        {t('switchNextSignerButton', { signer: liveStatus.nextDueSigner.name })}
                      </Button>
                    </AlertDescription>
                  </Alert>
                ) : isEnvelopeDoneForStep ? (
                  <Alert data-testid="sign-kiosk-auto-advance-alert">
                    <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                      <span>
                        {autoAdvancing
                          ? t('autoAdvancingNotice')
                          : t('signerSignedNotice', { signer: liveStatus?.signerName || activeSignerName })}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        className="min-h-11 sm:min-h-9"
                        onClick={handleAdvanceNow}
                        data-testid="sign-kiosk-next-now-btn"
                      >
                        {t('nextContractNowButton')}
                      </Button>
                    </AlertDescription>
                  </Alert>
                ) : isTerminal && liveStatus ? (
                  <Alert>
                    <AlertDescription>
                      {t('statusTerminalOther', { status: liveStatus.signerStatus })}
                    </AlertDescription>
                  </Alert>
                ) : null}

                {handoffMode === 'qr' ? (
                  <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="sign-kiosk-qr-panel">
                    <div className="flex flex-col items-center gap-2">
                      {qr?.ok ? (
                        <div className="flex items-center justify-center rounded-lg border border-border bg-image-surface p-3 text-foreground dark:text-background">
                          <svg
                            viewBox={qr.viewBox}
                            className="h-44 w-44"
                            role="img"
                            aria-label={t('qrImageAria', { signer: activeSignerName || currentStep.title })}
                            shapeRendering="crispEdges"
                            data-testid="sign-kiosk-qr-svg"
                          >
                            <path d={qr.d} fill="currentColor" />
                          </svg>
                        </div>
                      ) : signingUrl ? (
                        <p className="text-xs text-muted-foreground">{t('qrUnavailableFallback')}</p>
                      ) : null}

                      <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
                        {remainingMs !== null && !isSignerSigned ? (
                          <Badge variant={isExpired ? 'destructive' : 'outline'} className="tabular-nums">
                            {isExpired
                              ? t('expiredLabel')
                              : t('countdownLabel', { time: formatCountdown(remainingMs) })}
                          </Badge>
                        ) : null}
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 sm:min-h-9"
                          disabled={loadingStep || !activeSignerId}
                          onClick={handleRefreshQr}
                          data-testid="sign-kiosk-refresh-qr-btn"
                        >
                          {t('refreshQrButton')}
                        </Button>
                      </div>
                    </div>

                    <div className="flex items-start justify-between gap-3 rounded-md border border-border/80 bg-muted/20 p-2.5">
                      <div className="space-y-0.5">
                        <Label htmlFor={autoRotateId} className="text-xs font-medium text-foreground">
                          {t('autoRotateLabel')}
                        </Label>
                        <p className="text-xs text-muted-foreground">
                          {autoRotate
                            ? t('autoRotateStatus', {
                                count: String(autoRotateCount),
                                max: String(COUNTER_QR_AUTO_ROTATE_MAX),
                              })
                            : t('autoRotateHint', { max: String(COUNTER_QR_AUTO_ROTATE_MAX) })}
                        </p>
                      </div>
                      <Switch
                        id={autoRotateId}
                        checked={autoRotate}
                        onCheckedChange={handleToggleAutoRotate}
                        data-testid="sign-kiosk-auto-rotate-switch"
                      />
                    </div>
                  </div>
                ) : (
                  <div className="space-y-3 rounded-lg border border-border bg-card p-3" data-testid="sign-kiosk-screen-panel">
                    <Alert data-testid="sign-kiosk-auth-isolation-notice">
                      <AlertDescription>{t('authIsolationNotice')}</AlertDescription>
                    </Alert>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      {signingUrl ? (
                        <a
                          href={signingUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={cn(buttonVariants({ variant: 'default' }), 'min-h-11 flex-1')}
                          data-testid="sign-kiosk-open-screen-link"
                        >
                          {t('openScreenButton')}
                        </a>
                      ) : null}
                      <Button
                        type="button"
                        variant="outline"
                        className="min-h-11 flex-1"
                        disabled={!signingUrl}
                        onClick={() => void handleCopyIsolatedLink()}
                        data-testid="sign-kiosk-copy-incognito-btn"
                      >
                        {copiedLink ? t('copiedButton') : t('copyIncognitoButton')}
                      </Button>
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>{t('pollingActive')}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11 sm:min-h-9"
                    disabled={checkingStatus || !currentEnvelopeId || !activeSignerId}
                    onClick={() => {
                      if (!currentEnvelopeId || !activeSignerId) return;
                      void pollStatusOnce(currentEnvelopeId, activeSignerId, stepGenRef.current);
                    }}
                    data-testid="sign-kiosk-check-status-btn"
                  >
                    {t('checkStatusButton')}
                  </Button>
                </div>
              </>
            )}

            <DialogFooter className="flex-wrap justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  disabled={queue.currentIndex <= 0}
                  onClick={() => handleJumpStep(-1)}
                  data-testid="sign-kiosk-prev-btn"
                >
                  {t('previousButton')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  disabled={queue.currentIndex >= queue.steps.length - 1}
                  onClick={() => handleJumpStep(1)}
                  data-testid="sign-kiosk-next-btn"
                >
                  {t('nextButton')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  onClick={handleSkipCurrent}
                  data-testid="sign-kiosk-skip-btn"
                >
                  {t('skipContractButton')}
                </Button>
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11 sm:min-h-9"
                onClick={handleEndEarly}
                data-testid="sign-kiosk-end-early-btn"
              >
                {t('endQueueEarlyButton')}
              </Button>
            </DialogFooter>
          </div>
        ) : null}

        {phase === 'summary' ? (
          <div className="space-y-4" data-testid="sign-kiosk-summary-view">
            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="rounded-lg border border-border bg-card p-2.5">
                <p className="text-lg font-semibold tabular-nums text-foreground">{summary.signed}</p>
                <p className="text-xs text-muted-foreground">{t('summarySigned')}</p>
              </div>
              <div className="rounded-lg border border-border bg-card p-2.5">
                <p className="text-lg font-semibold tabular-nums text-foreground">{summary.skipped}</p>
                <p className="text-xs text-muted-foreground">{t('summarySkipped')}</p>
              </div>
              <div className="rounded-lg border border-border bg-card p-2.5">
                <p className="text-lg font-semibold tabular-nums text-foreground">{summary.pending}</p>
                <p className="text-xs text-muted-foreground">{t('summaryPending')}</p>
              </div>
            </div>

            <div className="max-h-60 space-y-1.5 overflow-y-auto rounded-lg border border-border p-2">
              {queue.steps.map((step) => (
                <div
                  key={step.envelopeId}
                  className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm"
                >
                  <span className="min-w-0 flex-1 truncate text-foreground">{step.title}</span>
                  <Badge
                    variant={
                      step.status === 'signed'
                        ? 'success'
                        : step.status === 'skipped'
                          ? 'secondary'
                          : 'outline'
                    }
                  >
                    {step.status === 'signed'
                      ? t('statusSigned')
                      : step.status === 'skipped'
                        ? t('statusSkipped')
                        : t('statusPending')}
                  </Badge>
                </div>
              ))}
            </div>

            {zaloSummary.redactedCount > 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="sign-kiosk-confidential-note">
                {t('confidentialRedactedNote', { count: String(zaloSummary.redactedCount) })}
              </p>
            ) : null}

            <DialogFooter className="gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11 sm:min-h-9"
                onClick={() => void handleCopyZaloSummary()}
                data-testid="sign-kiosk-copy-zalo-btn"
              >
                {copiedSummary ? t('copiedZaloSummaryButton') : t('copyZaloSummaryButton')}
              </Button>
              <Button
                type="button"
                className="min-h-11 sm:min-h-9"
                onClick={() => onOpenChange(false)}
              >
                {common('close')}
              </Button>
            </DialogFooter>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
