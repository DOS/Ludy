// SPDX-License-Identifier: AGPL-3.0-only
// VietQR scan-to-pay sheet for one approved VND supplier payment (#10712, Wave 6C-2B).
// Non-custodial and 100% deterministic with AI off (zero AI buttons or coworker drawers per DESIGN.md 1.1 / #1210).
// Sensitive bank/QR details are fetched imperatively via `client.supplierPayment.vietqr` (never stored in React Query cache)
// and cleared immediately on close, payment switch, legal entity switch, or unmount.
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { useTranslations } from 'use-intl';
import type { SupplierPayment, SupplierPaymentVietQr } from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { scrollBehavior } from '../lib/media.ts';
import { copyText } from '../lib/minutes-link.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import { StepUpDialog } from './two-factor.tsx';
import { CardSkeleton, CodeText, MoneyText, PeekSheet } from './ui.tsx';

type BlockedKind = 'hold' | 'unsupported_bank' | 'currency';

type StepUpPending =
  | { kind: 'load'; paymentId: string; reexport: boolean; seq: number }
  | { kind: 'handover'; paymentId: string; reexport: boolean; seq: number };

const WRAP_BADGE_CLASS = 'h-auto max-w-full whitespace-normal text-left';

// Server refusals meaning the payment or its pinned account is no longer eligible to pay:
// hide the unsealed QR immediately and refresh the list rather than leaving stale bank details on screen.
const TERMINAL_HANDOVER_CODES = new Set([
  'SUPPLIER_PAYMENT_NOT_APPROVED',
  'SUPPLIER_PAYMENT_ACCOUNT_CHANGED',
  'SUPPLIER_PAYMENT_ACCOUNT_ERASED',
  'SUPPLIER_PAYMENT_DOCUMENT',
  'SUPPLIER_PAYMENT_AMOUNT_MISMATCH',
  'SUPPLIER_PAYMENT_NOT_FOUND',
]);

function errorCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === 'string' && direct !== '') return direct;
  const nested = (error as { data?: { code?: unknown } }).data?.code;
  return typeof nested === 'string' && nested !== '' ? nested : null;
}

function exportedAtOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const direct = (error as { exportedAt?: unknown }).exportedAt;
  if (typeof direct === 'string' && direct !== '') return direct;
  const nested = (error as { data?: { exportedAt?: unknown } }).data?.exportedAt;
  return typeof nested === 'string' && nested !== '' ? nested : null;
}

export function classifyVietQrBlockedError(error: unknown): BlockedKind | null {
  const code = errorCodeOf(error);
  if (code === 'SUPPLIER_PAYMENT_HELD' || code === 'SUPPLIER_PAYMENT_BANK_HOLD') return 'hold';
  if (code === 'SUPPLIER_PAYMENT_VIETQR_UNSUPPORTED_BANK' || code === 'SUPPLIER_PAYMENT_VIETQR_BANK_UNSUPPORTED') {
    return 'unsupported_bank';
  }
  if (code === 'SUPPLIER_PAYMENT_CURRENCY') return 'currency';
  return null;
}

/**
 * Copies plain text using Async Clipboard API first, falling back to a temporary readonly textarea +
 * `document.execCommand('copy')` inside the active container (preserving focus) when clipboard permissions are unavailable.
 */
export async function copyTextWithFallback(value: string, container?: HTMLElement | null): Promise<boolean> {
  if (value === '') return false;
  let clipboard: { writeText(text: string): Promise<void> } | undefined;
  try {
    if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
      clipboard = navigator.clipboard;
    }
  } catch {
    clipboard = undefined;
  }
  const execCopy = (): boolean => {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function' || typeof document.execCommand !== 'function') {
      return false;
    }
    const host = container ?? document.body;
    if (!host || typeof host.appendChild !== 'function') return false;
    const prevFocus = document.activeElement as HTMLElement | null;
    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.top = '0';
    textarea.style.left = '0';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    host.appendChild(textarea);
    try {
      textarea.focus?.({ preventScroll: true });
      textarea.select?.();
      return document.execCommand('copy') === true;
    } finally {
      textarea.remove?.();
      prevFocus?.focus?.({ preventScroll: true });
    }
  };
  return copyText(value, { clipboard, execCopy });
}

function VietQrCopyRow({
  label,
  value,
  copyLabel,
  copiedLabel,
  copyFailedLabel,
  copyAriaLabel,
  valueTestId,
  buttonTestId,
  hint,
  hintTestId,
}: {
  label: string;
  value: string;
  copyLabel: string;
  copiedLabel: string;
  copyFailedLabel: string;
  copyAriaLabel: string;
  valueTestId: string;
  buttonTestId: string;
  hint?: string | undefined;
  hintTestId?: string | undefined;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    setStatus('idle');
  }, [value]);

  const handleCopy = async () => {
    const ok = await copyTextWithFallback(value, containerRef.current);
    setStatus(ok ? 'copied' : 'failed');
  };

  return (
    <div ref={containerRef} className="space-y-1.5 rounded-lg border border-border bg-muted/30 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-muted-foreground">{label}</p>
          <CodeText className="mt-0.5 block break-all text-sm font-semibold text-foreground" data-testid={valueTestId}>
            {value}
          </CodeText>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 shrink-0"
          aria-label={copyAriaLabel}
          data-testid={buttonTestId}
          onClick={() => {
            void handleCopy();
          }}
        >
          {status === 'copied' ? copiedLabel : copyLabel}
        </Button>
      </div>
      {/* Live region lives outside the button so screen readers reliably announce copy outcomes. */}
      <p
        role={status !== 'idle' ? 'status' : undefined}
        aria-live="polite"
        className={status === 'failed' ? 'text-xs text-destructive' : status === 'copied' ? 'text-xs text-success' : 'sr-only'}
        data-testid={`${buttonTestId}-status`}
      >
        {status === 'copied' ? copiedLabel : status === 'failed' ? copyFailedLabel : ''}
      </p>
      {hint && (
        <p className="text-xs text-muted-foreground" data-testid={hintTestId}>
          {hint}
        </p>
      )}
    </div>
  );
}

interface SupplierVietQrSheetProps {
  open: boolean;
  payment: SupplierPayment | null;
  supplierName: string;
  legalEntityId?: string | undefined;
  onClose: () => void;
  finalFocus?: ComponentProps<typeof PeekSheet>['finalFocus'] | undefined;
  returnFocus?: (() => HTMLElement | null) | undefined;
}

export function SupplierVietQrSheet({
  open,
  payment,
  supplierName,
  legalEntityId,
  onClose,
  finalFocus,
  returnFocus,
}: SupplierVietQrSheetProps) {
  const t = useTranslations('vendors.payments.vietqr');
  const f = useFormat();

  const [vietQrData, setVietQrData] = useState<SupplierPaymentVietQr | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [blockedKind, setBlockedKind] = useState<BlockedKind | null>(null);
  const [reexportPrompt, setReexportPrompt] = useState<{ exportedAt: string | null } | null>(null);
  const [reexportConfirmed, setReexportConfirmed] = useState(false);
  const [handoverPending, setHandoverPending] = useState(false);
  const [handoverError, setHandoverError] = useState<unknown>(null);
  const [handoverReexportPrompt, setHandoverReexportPrompt] = useState(false);
  const [handoverConfirmed, setHandoverConfirmed] = useState(false);
  const [stepUpPending, setStepUpPending] = useState<StepUpPending | null>(null);

  const activePaymentId = open ? (payment?.id ?? null) : null;
  const activeCurrency = payment?.currency?.trim().toUpperCase() ?? '';

  const mountedRef = useRef(true);
  const openRef = useRef(open);
  const activePaymentIdRef = useRef<string | null>(activePaymentId);
  const requestSeqRef = useRef(0);
  const stepUpActiveRef = useRef(false);
  const stepUpPendingRef = useRef<StepUpPending | null>(null);
  const returningToSheetRef = useRef(false);
  const lastLoadReexportRef = useRef(false);
  const errorBannerRef = useRef<HTMLDivElement>(null);
  const prevEntityRef = useRef(legalEntityId);

  openRef.current = open;
  activePaymentIdRef.current = activePaymentId;
  stepUpActiveRef.current = stepUpPending !== null;
  stepUpPendingRef.current = stepUpPending;

  const clearSensitiveState = useCallback(() => {
    requestSeqRef.current += 1;
    stepUpActiveRef.current = false;
    stepUpPendingRef.current = null;
    returningToSheetRef.current = false;
    lastLoadReexportRef.current = false;
    setVietQrData(null);
    setLoading(false);
    setLoadError(null);
    setBlockedKind(null);
    setReexportPrompt(null);
    setReexportConfirmed(false);
    setHandoverPending(false);
    setHandoverError(null);
    setHandoverReexportPrompt(false);
    setHandoverConfirmed(false);
    setStepUpPending(null);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      openRef.current = false;
      activePaymentIdRef.current = null;
      stepUpActiveRef.current = false;
      stepUpPendingRef.current = null;
      returningToSheetRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  // Immediately clear sensitive bank/QR details and close when legal entity switches.
  useEffect(() => {
    if (prevEntityRef.current !== legalEntityId) {
      prevEntityRef.current = legalEntityId;
      activePaymentIdRef.current = null;
      clearSensitiveState();
      if (open) {
        openRef.current = false;
        onClose();
      }
    }
  }, [legalEntityId, open, onClose, clearSensitiveState]);

  const loadVietQr = useCallback(async (paymentId: string, reexport: boolean) => {
    const seq = ++requestSeqRef.current;
    lastLoadReexportRef.current = reexport;
    setLoading(true);
    setLoadError(null);
    setBlockedKind(null);
    setReexportPrompt(null);
    setVietQrData(null);
    try {
      const result = await client.supplierPayment.vietqr({
        paymentId,
        ...(reexport ? { reexport: true } : {}),
      });
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      setVietQrData(result);
      setReexportConfirmed(reexport);
    } catch (error) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      if (isStepUpRequired(error)) {
        const pending: StepUpPending = { kind: 'load', paymentId, reexport, seq };
        returningToSheetRef.current = false;
        stepUpActiveRef.current = true;
        stepUpPendingRef.current = pending;
        setStepUpPending(pending);
        return;
      }
      if (errorCodeOf(error) === 'SUPPLIER_PAYMENT_ALREADY_EXPORTED') {
        setReexportPrompt({ exportedAt: exportedAtOf(error) });
        return;
      }
      const blocked = classifyVietQrBlockedError(error);
      if (blocked !== null) {
        setBlockedKind(blocked);
        return;
      }
      setLoadError(error);
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  const runConfirmHandover = useCallback(async (paymentId: string, reexport: boolean) => {
    const seq = ++requestSeqRef.current;
    setHandoverPending(true);
    setHandoverError(null);
    setHandoverReexportPrompt(false);
    try {
      await client.supplierPayment.confirmVietqrHandover({
        paymentId,
        ...(reexport ? { reexport: true } : {}),
      });
      // Always refresh the payments list once the server commits, even if the user closed the sheet in flight.
      try {
        await queryClient.invalidateQueries({ queryKey: orpc.supplierPayment.key() });
      } catch {
        // The handover was already committed; ignore query refresh errors.
      }
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      setHandoverConfirmed(true);
    } catch (error) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return;
      if (isStepUpRequired(error)) {
        const pending: StepUpPending = { kind: 'handover', paymentId, reexport, seq };
        returningToSheetRef.current = false;
        stepUpActiveRef.current = true;
        stepUpPendingRef.current = pending;
        setStepUpPending(pending);
        return;
      }
      if (errorCodeOf(error) === 'SUPPLIER_PAYMENT_ALREADY_EXPORTED') {
        setHandoverReexportPrompt(true);
        return;
      }
      const blocked = classifyVietQrBlockedError(error);
      if (blocked !== null) {
        setVietQrData(null);
        setBlockedKind(blocked);
        return;
      }
      const code = errorCodeOf(error);
      if (code !== null && TERMINAL_HANDOVER_CODES.has(code)) {
        setVietQrData(null);
        setLoadError(error);
        try {
          await queryClient.invalidateQueries({ queryKey: orpc.supplierPayment.key() });
        } catch {
          // Ignore cache refresh errors after clearing invalid QR data.
        }
        return;
      }
      setHandoverError(error);
    } finally {
      if (mountedRef.current && requestSeqRef.current === seq) {
        setHandoverPending(false);
      }
    }
  }, []);

  // Load VietQR imperatively when opened for a payment; clear sensitive state immediately on close or payment switch.
  useEffect(() => {
    if (!open || !activePaymentId) {
      clearSensitiveState();
      return;
    }
    clearSensitiveState();
    if (activeCurrency !== 'VND') {
      setBlockedKind('currency');
      return;
    }
    void loadVietQr(activePaymentId, false);
  }, [open, activePaymentId, activeCurrency, clearSensitiveState, loadVietQr]);

  // Bring error or blocked banners into view cleanly with reduced-motion safety.
  const hasAlert = Boolean(blockedKind || reexportPrompt || loadError || handoverError || handoverReexportPrompt);
  useEffect(() => {
    if (!hasAlert || !open || stepUpPending !== null) return;
    errorBannerRef.current?.scrollIntoView?.({ behavior: scrollBehavior(), block: 'nearest' });
  }, [hasAlert, open, stepUpPending]);

  const handleClose = useCallback(() => {
    openRef.current = false;
    activePaymentIdRef.current = null;
    clearSensitiveState();
    onClose();
  }, [clearSensitiveState, onClose]);

  const sheetFinalFocus = useMemo<NonNullable<ComponentProps<typeof PeekSheet>['finalFocus']>>(() => {
    return (closeType) => {
      if (stepUpActiveRef.current) return false;
      if (finalFocus === undefined) return true;
      if (typeof finalFocus === 'function') return finalFocus(closeType);
      if (typeof finalFocus === 'object' && finalFocus !== null && 'current' in finalFocus) {
        return finalFocus.current ?? true;
      }
      return finalFocus;
    };
  }, [finalFocus]);

  const stepUpReturnFocus = useCallback(
    () => (returningToSheetRef.current ? false : (returnFocus?.() ?? null)),
    [returnFocus],
  );

  // Gate QR & sensitive bank rendering strictly to the currently selected payment to eliminate any 1-frame flash on switch.
  const currentVietQrData =
    open && payment !== null && vietQrData !== null && vietQrData.paymentId === payment.id ? vietQrData : null;

  const qr = useMemo(
    () => (currentVietQrData?.qrPayload ? safeQrSvgPath(currentVietQrData.qrPayload) : null),
    [currentVietQrData?.qrPayload],
  );

  const sheetOpen = open && stepUpPending === null;
  const displaySupplier = currentVietQrData?.supplierName?.trim() || supplierName.trim() || t('supplierLabel');
  const exportedAtDisplay = reexportPrompt?.exportedAt ?? payment?.exportedAt ?? null;

  const actions = (
    <>
      <Button
        type="button"
        variant="outline"
        className="h-auto min-h-11 max-w-full whitespace-normal py-2"
        onClick={handleClose}
        data-testid="supplier-vietqr-close"
      >
        {t('close')}
      </Button>
      {currentVietQrData && !handoverConfirmed && (
        <Button
          type="button"
          className="h-auto min-h-11 max-w-full whitespace-normal py-2 text-center"
          loading={handoverPending}
          disabled={handoverPending}
          onClick={() => {
            void runConfirmHandover(currentVietQrData.paymentId, reexportConfirmed);
          }}
          data-testid="supplier-vietqr-confirm-handover"
        >
          {t('confirmHandover')}
        </Button>
      )}
    </>
  );

  return (
    <>
      <PeekSheet
        open={sheetOpen}
        onClose={handleClose}
        peekId="supplier-vietqr"
        title={t('title')}
        description={t('description')}
        badges={
          <>
            <Badge variant="outline" className={WRAP_BADGE_CLASS}>
              {t('badgeNonCustodial')}
            </Badge>
            {currentVietQrData?.invoiceNumber && (
              <Badge variant="secondary" className={WRAP_BADGE_CLASS} data-testid="supplier-vietqr-invoice-badge">
                {t('badgeInvoice', { number: currentVietQrData.invoiceNumber })}
              </Badge>
            )}
            {currentVietQrData?.dueDate && (
              <Badge variant="secondary" className={WRAP_BADGE_CLASS} data-testid="supplier-vietqr-due-badge">
                {t('badgeDueDate', { date: f.date(currentVietQrData.dueDate) })}
              </Badge>
            )}
          </>
        }
        actions={actions}
        finalFocus={sheetFinalFocus}
        data-testid="supplier-vietqr-sheet"
      >
        {loading && (
          <div className="space-y-3" data-testid="supplier-vietqr-loading">
            <CardSkeleton />
            <p className="text-xs text-muted-foreground" role="status" aria-live="polite">
              {t('loading')}
            </p>
          </div>
        )}

        {reexportPrompt && payment && (
          <div ref={errorBannerRef}>
            <Alert variant="destructive" data-testid="supplier-vietqr-already-exported">
              <AlertTitle>{t('alreadyExportedTitle')}</AlertTitle>
              <AlertDescription className="space-y-3">
                <p>{t('alreadyExportedHint')}</p>
                {exportedAtDisplay && <p className="text-xs font-medium">{t('alreadyExportedWhen', { when: f.dateTime(exportedAtDisplay) })}</p>}
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button
                    type="button"
                    variant="outline"
                    className="h-auto min-h-11 max-w-full whitespace-normal py-2"
                    onClick={() => {
                      void loadVietQr(payment.id, true);
                    }}
                    data-testid="supplier-vietqr-reexport-confirm"
                  >
                    {t('alreadyExportedConfirm')}
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          </div>
        )}

        {blockedKind === 'hold' && (
          <div ref={errorBannerRef}>
            <Alert variant="destructive" data-testid="supplier-vietqr-blocked-hold">
              <AlertTitle>{t('blockedHoldTitle')}</AlertTitle>
              <AlertDescription className="space-y-2">
                <p>{t('blockedHoldHint')}</p>
                {payment?.payableAfter && (
                  <p className="font-medium text-foreground" data-testid="supplier-vietqr-hold-until">
                    {t('blockedHoldUntil', { when: f.dateTime(payment.payableAfter) })}
                  </p>
                )}
              </AlertDescription>
            </Alert>
          </div>
        )}

        {blockedKind === 'unsupported_bank' && (
          <div ref={errorBannerRef}>
            <Alert variant="destructive" data-testid="supplier-vietqr-blocked-bank">
              <AlertTitle>{t('blockedBankTitle')}</AlertTitle>
              <AlertDescription>
                {payment?.bankName ? t('blockedBankNamed', { bank: payment.bankName }) : t('blockedBankHint')}
              </AlertDescription>
            </Alert>
          </div>
        )}

        {blockedKind === 'currency' && (
          <div ref={errorBannerRef}>
            <Alert variant="destructive" data-testid="supplier-vietqr-blocked-currency">
              <AlertTitle>{t('blockedCurrencyTitle')}</AlertTitle>
              <AlertDescription>{t('blockedCurrencyHint', { currency: payment?.currency ?? 'USD' })}</AlertDescription>
            </Alert>
          </div>
        )}

        {Boolean(loadError) && (
          <div ref={errorBannerRef}>
            <Alert variant="destructive" data-testid="supplier-vietqr-error">
              <AlertDescription className="space-y-3">
                <p>{errorMessage(loadError)}</p>
                {payment && !TERMINAL_HANDOVER_CODES.has(errorCodeOf(loadError) ?? '') && (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => {
                      void loadVietQr(payment.id, lastLoadReexportRef.current || reexportConfirmed);
                    }}
                    data-testid="supplier-vietqr-retry"
                  >
                    {t('retry')}
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          </div>
        )}

        {currentVietQrData && (
          <div className="space-y-4" data-testid="supplier-vietqr-body">
            <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-muted/20 p-4">
              {qr?.ok ? (
                <div className="w-fit rounded-xl border border-border bg-image-surface p-3 text-foreground dark:text-background">
                  <svg
                    viewBox={qr.viewBox}
                    className="h-48 w-48 max-w-full"
                    role="img"
                    aria-label={t('qrAlt', { supplier: displaySupplier })}
                    shapeRendering="crispEdges"
                    data-testid="supplier-vietqr-svg"
                  >
                    <path d={qr.d} fill="currentColor" />
                  </svg>
                </div>
              ) : (
                <p className="rounded-md border border-dashed border-border p-3 text-center text-xs text-muted-foreground" data-testid="supplier-vietqr-qr-fallback">
                  {t('qrFallback')}
                </p>
              )}

              <div className="text-center">
                <p className="text-xs text-muted-foreground">{t('amountLabel')}</p>
                <MoneyText className="text-xl font-semibold text-foreground" data-testid="supplier-vietqr-amount">
                  {f.money(currentVietQrData.amount, currentVietQrData.currency)}
                </MoneyText>
              </div>
            </div>

            <dl className="grid gap-2 rounded-lg border border-border bg-card p-3 text-sm sm:grid-cols-2">
              <div className="min-w-0">
                <dt className="text-xs text-muted-foreground">{t('supplierLabel')}</dt>
                <dd className="break-words font-medium text-foreground" data-testid="supplier-vietqr-supplier">
                  {displaySupplier}
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-xs text-muted-foreground">{t('bankLabel')}</dt>
                <dd className="break-words font-medium text-foreground" data-testid="supplier-vietqr-bank">
                  {currentVietQrData.bankName}{' '}
                  <span className="text-xs font-normal text-muted-foreground">
                    ({t('bankBinLabel')}: {currentVietQrData.bankBin})
                  </span>
                </dd>
              </div>
              <div className="min-w-0 sm:col-span-2">
                <dt className="text-xs text-muted-foreground">{t('holderLabel')}</dt>
                <dd className="break-words font-medium text-foreground" data-testid="supplier-vietqr-holder">
                  {currentVietQrData.accountHolder}
                </dd>
              </div>
            </dl>

            <VietQrCopyRow
              label={t('accountLabel')}
              value={currentVietQrData.accountNumber}
              copyLabel={t('copy')}
              copiedLabel={t('copied')}
              copyFailedLabel={t('copyFailed')}
              copyAriaLabel={t('copyAccountAria')}
              valueTestId="supplier-vietqr-account-number"
              buttonTestId="supplier-vietqr-copy-account"
            />

            <VietQrCopyRow
              label={t('memoLabel')}
              value={currentVietQrData.memo}
              copyLabel={t('copy')}
              copiedLabel={t('copied')}
              copyFailedLabel={t('copyFailed')}
              copyAriaLabel={t('copyMemoAria')}
              valueTestId="supplier-vietqr-memo"
              buttonTestId="supplier-vietqr-copy-memo"
              hint={t('memoHint')}
              hintTestId="supplier-vietqr-memo-hint"
            />

            {handoverConfirmed && (
              <div
                role="status"
                aria-live="polite"
                className="rounded-lg border border-success/40 bg-success/10 p-3 text-sm text-foreground"
                data-testid="supplier-vietqr-handover-done"
              >
                {t('handoverDone')}
              </div>
            )}

            {handoverReexportPrompt && (
              <div ref={errorBannerRef}>
                <Alert variant="destructive" data-testid="supplier-vietqr-handover-reexport">
                  <AlertDescription className="space-y-3">
                    <p>{t('handoverAlreadyExportedHint')}</p>
                    <Button
                      type="button"
                      variant="outline"
                      className="h-auto min-h-11 max-w-full whitespace-normal py-2"
                      loading={handoverPending}
                      disabled={handoverPending}
                      onClick={() => {
                        void runConfirmHandover(currentVietQrData.paymentId, true);
                      }}
                      data-testid="supplier-vietqr-handover-reexport-confirm"
                    >
                      {t('handoverAlreadyExportedConfirm')}
                    </Button>
                  </AlertDescription>
                </Alert>
              </div>
            )}

            {Boolean(handoverError) && (
              <div ref={errorBannerRef}>
                <Alert variant="destructive" data-testid="supplier-vietqr-handover-error">
                  <AlertDescription>{errorMessage(handoverError)}</AlertDescription>
                </Alert>
              </div>
            )}
          </div>
        )}
      </PeekSheet>

      <StepUpDialog
        open={stepUpPending !== null}
        action={stepUpPending?.kind === 'handover' ? t('stepUpHandover') : t('stepUpLoad')}
        returnFocus={stepUpReturnFocus}
        onVerified={async () => {
          const pending = stepUpPending;
          if (
            !mountedRef.current ||
            !openRef.current ||
            !pending ||
            stepUpPendingRef.current?.seq !== pending.seq ||
            requestSeqRef.current !== pending.seq ||
            activePaymentIdRef.current !== pending.paymentId
          ) {
            return;
          }
          returningToSheetRef.current = true;
          stepUpActiveRef.current = false;
          stepUpPendingRef.current = null;
          setStepUpPending(null);
          if (pending.kind === 'handover') {
            await runConfirmHandover(pending.paymentId, pending.reexport);
          } else {
            await loadVietQr(pending.paymentId, pending.reexport);
          }
        }}
        onCancel={() => {
          const pending = stepUpPending;
          if (!pending || stepUpPendingRef.current?.seq !== pending.seq) return;
          returningToSheetRef.current = pending.kind === 'handover';
          stepUpActiveRef.current = false;
          stepUpPendingRef.current = null;
          setStepUpPending(null);
          if (pending.kind === 'load') {
            handleClose();
          }
        }}
      />
    </>
  );
}
