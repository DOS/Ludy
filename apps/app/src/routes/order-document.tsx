// SPDX-License-Identifier: AGPL-3.0-only
// Public Sales Order tracking & VietQR payment page (#12303, Wave E1): /-/order#<token>, no account required.
// Token stays strictly in the URL fragment and goes to POST /api/order/view & POST /api/order/logo in JSON body only.
// Strictly zero buyer PII, zero recipient PII, zero internal UUIDs; renders pure-SVG EMVCo VietQR or Tingee link
// with bank-note fallback, line items, fulfillment progress, and zero-PII shipment tracking.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  isSafeHttpsUrl,
  ORDER_RETURN_CLAIM_EVIDENCE_MAX,
  ORDER_RETURN_CLAIM_REASON_MAX,
  vietnamDayOf,
  type OrderPublicDocument,
  type OrderReturnClaimPublicSubmitResult,
  type OrderReturnClaimType,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, isEmailAddress, Logo, PageSkeleton, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { apiUrl } from '../lib/api-base.ts';
import { errorMessage } from '../lib/api.ts';
import { apiErrorFromResponse } from '../lib/errors.ts';
import { orderTokenOfHash, subscribeToHash } from '../lib/order-hash.ts';
import { usePrintInLight } from '../lib/print.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

async function loadOrder(token: string): Promise<OrderPublicDocument | null> {
  const res = await fetch(apiUrl('/api/order/view'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as OrderPublicDocument;
}

async function loadOrderLogo(token: string): Promise<Blob | null> {
  const res = await fetch(apiUrl('/api/order/logo'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`order logo: ${res.status}`);
  const blob = await res.blob();
  return blob.type === 'image/png' || blob.type === 'image/jpeg' ? blob : null;
}

async function submitOrderReturnClaim(payload: {
  token: string;
  lineNo: number;
  claimType: OrderReturnClaimType;
  quantity: string;
  reason: string;
  evidenceNote: string | null;
}): Promise<OrderReturnClaimPublicSubmitResult> {
  const res = await fetch(apiUrl('/api/order/return-claim'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as OrderReturnClaimPublicSubmitResult;
}

function useOrderLogoUrl(token: string | null, wanted: boolean): string | null {
  const logo = useQuery({
    queryKey: ['order-logo', token],
    queryFn: () => loadOrderLogo(token as string),
    enabled: token !== null && wanted,
    retry: false,
    staleTime: Infinity,
  });
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!logo.data) {
      setUrl(null);
      return;
    }
    const next = URL.createObjectURL(logo.data);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [logo.data]);
  return wanted ? url : null;
}

const plain = (value: string | null): string =>
  value === null ? '' : value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;

const dialOf = (phone: string): string | null => {
  const text = phone.trim();
  if (!/^\+?[\d\s.()-]+$/.test(text)) return null;
  const digits = text.replace(/[^\d+]/g, '');
  return /^\+?\d{6,15}$/.test(digits) ? digits : null;
};

const zaloOf = (phone: string): string | null => {
  const digits = dialOf(phone)?.replace(/^\+84/, '0') ?? null;
  return digits !== null && /^0[35789]\d{8}$/.test(digits) ? digits : null;
};

const mailOf = (email: string): string | null => {
  const text = email.trim();
  return isEmailAddress(text) && /^[A-Za-z0-9._+-]+@[A-Za-z0-9.-]+$/.test(text) ? text : null;
};

const hasPercent = (value: string): boolean => !/^0*(\.0*)?$/.test(value);

const SHIPMENT_STATUS_KEYS = [
  'queued',
  'created',
  'picking',
  'in_transit',
  'delivering',
  'delivery_failed',
  'delivered',
  'returning',
  'returned',
  'cancelled',
  'lost',
] as const;

type ShipmentStatusKey = (typeof SHIPMENT_STATUS_KEYS)[number];
const SHIPMENT_STATUS_SET = new Set<string>(SHIPMENT_STATUS_KEYS);
const isShipmentStatusKey = (status: string): status is ShipmentStatusKey => SHIPMENT_STATUS_SET.has(status);

export function OrderDocumentPage() {
  const token = useSyncExternalStore(subscribeToHash, orderTokenOfHash, orderTokenOfHash);
  return <OrderDocumentView key={token ?? 'empty'} token={token} />;
}

function OrderDocumentView({ token }: { token: string | null }) {
  const t = useTranslations('orderDocument');
  const f = useFormat();
  const page = useQuery({
    queryKey: ['order-document', token],
    queryFn: () => loadOrder(token as string),
    enabled: token !== null,
    retry: false,
  });
  usePrintInLight();
  const doc = page.data;
  const logoUrl = useOrderLogoUrl(token, doc?.hasLogo === true);
  const loading = token !== null && page.isLoading;
  const [copyStatus, setCopyStatus] = useState('');
  const [claimFormOpen, setClaimFormOpen] = useState(false);
  const [claimLineNo, setClaimLineNo] = useState<number>(0);
  const [claimType, setClaimType] = useState<OrderReturnClaimType>('return');
  const [claimQty, setClaimQty] = useState('1');
  const [claimReason, setClaimReason] = useState('');
  const [claimEvidence, setClaimEvidence] = useState('');
  const [claimValidationError, setClaimValidationError] = useState<string | null>(null);
  const [claimSuccessMsg, setClaimSuccessMsg] = useState<string | null>(null);

  const claimMutation = useMutation({
    mutationFn: submitOrderReturnClaim,
    onSuccess: (res) => {
      setClaimFormOpen(false);
      setClaimReason('');
      setClaimEvidence('');
      setClaimValidationError(null);
      setClaimSuccessMsg(
        res.status === 'already_open' ? t('returns.alreadyOpenNote') : t('returns.submittedSuccess'),
      );
      void page.refetch();
    },
  });

  const handleCopy = async (value: string, labelKey: 'copiedAccount' | 'copiedAmount' | 'copiedCode' | 'copiedTracking') => {
    const ok = await copyTextToClipboard(value);
    setCopyStatus(ok ? t(`copy.${labelKey}`) : t('copy.failed'));
  };

  if (loading) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-12" data-testid="order-document-loading">
        <ScreenTitle name={t('pageTitle')} />
        <PageSkeleton />
      </main>
    );
  }

  if (page.error) {
    return (
      <main className="mx-auto max-w-2xl space-y-4 px-4 py-12" data-testid="order-document-error">
        <ScreenTitle name={t('pageTitle')} />
        <div className="rounded-xl border border-border bg-card p-6 text-center space-y-3">
          <div className="flex justify-center"><Logo /></div>
          <ErrorText>{errorMessage(page.error)}</ErrorText>
          <Button type="button" variant="outline" className={PHONE_TARGET} onClick={() => void page.refetch()}>
            {t('retry')}
          </Button>
        </div>
      </main>
    );
  }

  if (!token || !doc) {
    return (
      <main className="mx-auto max-w-2xl space-y-4 px-4 py-12" data-testid="order-document-invalid">
        <ScreenTitle name={t('pageTitle')} />
        <div className="rounded-xl border border-border bg-card p-6 text-center space-y-2">
          <div className="flex justify-center"><Logo /></div>
          <h1 className="text-lg font-semibold text-foreground">{t('invalid')}</h1>
          <p className="text-sm text-muted-foreground">{t('invalidNext')}</p>
        </div>
      </main>
    );
  }

  const currency = doc.currency || 'VND';
  const money = (value: string) => f.money(value, currency);
  const items = doc.lines.filter((l) => l.kind === 'item');
  const hasDiscount = items.some((l) => hasPercent(l.discountPercent));
  const hasVat = items.some((l) => l.vatRate !== null && l.vatRate !== '0%');
  const isConfirmed = doc.status === 'confirmed';
  const isPendingConfirmation = doc.status === 'pending_confirmation';
  const isCancelled = doc.status === 'cancelled';
  const isPayable = isConfirmed || isPendingConfirmation;
  const giftCardApplied = doc.giftCardAppliedAmount ? new Decimal(doc.giftCardAppliedAmount) : new Decimal(0);
  const hasGiftCardApplied = giftCardApplied.gt(0);
  const netDue = Decimal.max(new Decimal(doc.total).minus(giftCardApplied), new Decimal(0));
  const isZeroTotal = netDue.lte(0);
  const isPaid = doc.paymentStatus === 'paid';
  const pc = doc.paymentCollection;
  const hasPartialCollection = doc.hasPartialCollection === true;
  const isAwaitingConfirm = isPayable && !isPaid && (doc.paymentStatus === 'proposed' || pc?.status === 'paid' || hasPartialCollection);
  const pcQrSvg = pc && pc.status === 'pending' && pc.qrData ? safeQrSvgPath(pc.qrData, 2) : null;
  const pcPayUrl = pc && pc.status === 'pending' && isSafeHttpsUrl(pc.paymentUrl) ? pc.paymentUrl : null;
  const showPc = Boolean(isPayable && !isPaid && !isAwaitingConfirm && !isZeroTotal && pc && pc.status === 'pending' && (pcQrSvg?.ok || pcPayUrl));
  const vietQr = doc.vietQr;
  const vietQrSvg = vietQr && vietQr.status === 'pending' && vietQr.qrData ? safeQrSvgPath(vietQr.qrData, 2) : null;
  const showVietQr = Boolean(isPayable && !isPaid && !isAwaitingConfirm && !isZeroTotal && !showPc && vietQr && vietQr.status === 'pending' && vietQrSvg?.ok);
  const milestones = doc.milestones ?? [];
  const milestoneSummary = doc.milestoneSummary ?? null;
  const hasMilestones = milestones.length > 0 && milestoneSummary !== null;
  const showBankNoteFallback = Boolean(isPayable && !isPaid && !isAwaitingConfirm && !isZeroTotal && !hasPartialCollection && !showPc && !showVietQr && !hasMilestones && (doc.seller.bankNote || doc.paymentCode));
  const phoneDial = doc.seller.phone ? dialOf(doc.seller.phone) : null;
  const phoneZalo = doc.seller.phone ? zaloOf(doc.seller.phone) : null;
  const sellerMail = doc.seller.email ? mailOf(doc.seller.email) : null;

  return (
    <main className="mx-auto max-w-3xl space-y-6 px-4 py-6 print:max-w-none print:p-0" data-testid="order-document">
      <ScreenTitle name={t('title', { number: doc.number })} />

      <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
        <span className="text-xs font-medium text-muted-foreground">{t('pageSubtitle')}</span>
        <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={() => window.print()}>
          {t('print')}
        </Button>
      </div>

      <article className="space-y-6 rounded-xl border border-border bg-card p-5 sm:p-7 print:border-0 print:p-0">
        {/* Seller letterhead */}
        <header className="flex flex-col gap-4 border-b border-border pb-5 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3.5 min-w-0">
            {logoUrl ? (
              <img
                src={logoUrl}
                alt={doc.seller.name}
                className="h-12 w-12 shrink-0 rounded-lg border border-border object-contain bg-image-surface p-1"
              />
            ) : null}
            <div className="min-w-0 space-y-1">
              <p className="text-base font-semibold text-foreground">{doc.seller.name}</p>
              {doc.seller.taxCode && (
                <p className="text-xs text-muted-foreground">{t('taxCode', { code: doc.seller.taxCode })}</p>
              )}
              {doc.seller.address && <p className="text-xs text-muted-foreground">{doc.seller.address}</p>}
              {(doc.seller.phone || doc.seller.email) && (
                <p className="text-xs text-muted-foreground">
                  {doc.seller.phone ? <span>{doc.seller.phone}</span> : null}
                  {doc.seller.phone && doc.seller.email ? ' · ' : null}
                  {doc.seller.email ? <span>{doc.seller.email}</span> : null}
                </p>
              )}
            </div>
          </div>

          <div className="space-y-1.5 sm:text-right">
            <h1 className="text-xl font-semibold tracking-tight text-foreground" data-testid="order-document-number">
              {t('title', { number: doc.number })}
            </h1>
            <p className="text-xs text-muted-foreground tabular-nums">
              {t('orderDate', { date: f.date(doc.orderDate) })}
            </p>
            <div className="flex flex-wrap gap-1.5 sm:justify-end">
              <Badge
                variant={isConfirmed ? 'success' : isPendingConfirmation ? 'warning' : 'destructive'}
                data-testid="order-document-status"
              >
                {t(`status.${doc.status}`)}
              </Badge>
              {(!isZeroTotal || doc.paymentStatus !== 'unpaid') && (
                <Badge
                  variant={isPaid ? 'success' : doc.paymentStatus === 'proposed' ? 'warning' : 'outline'}
                  data-testid="order-document-payment-status"
                >
                  {t(`paymentStatus.${doc.paymentStatus}`)}
                </Badge>
              )}
              {isConfirmed && (
                <Badge
                  variant={doc.fulfillment.status === 'delivered' ? 'success' : doc.fulfillment.status === 'partial' ? 'warning' : 'outline'}
                  data-testid="order-document-fulfillment-status"
                >
                  {t(`fulfillmentStatus.${doc.fulfillment.status}`)}
                </Badge>
              )}
            </div>
          </div>
        </header>

        {/* Payment section */}
        {(!isZeroTotal || isPaid || isAwaitingConfirm) && (
        <section aria-labelledby="order-payment-heading" className="space-y-3" data-testid="order-document-payment">
          <h2 id="order-payment-heading" className="text-sm font-semibold text-foreground">
            {t('payment.heading')}
          </h2>

          {copyStatus && (
            <p role="status" aria-live="polite" className="text-xs font-medium text-foreground">
              {copyStatus}
            </p>
          )}

          {isPendingConfirmation && !isPaid && (
            <p
              className="rounded-lg border border-warning/40 bg-warning/10 p-3 text-xs text-foreground"
              data-testid="order-document-pending-note"
            >
              {t('payment.pendingConfirmationNote')}
            </p>
          )}

          {isPaid ? (
            <div className="rounded-lg border border-border bg-muted/30 p-4 space-y-1" data-testid="order-document-paid-banner">
              <p className="text-sm font-medium text-foreground">{t('payment.paidHeading')}</p>
              <p className="text-xs text-muted-foreground">
                {doc.paymentPaidAt
                  ? t('payment.paidAt', { date: f.dateTime(doc.paymentPaidAt) })
                  : t('payment.paidConfirmed')}
              </p>
              {doc.paymentCode && (
                <p className="text-xs font-mono text-muted-foreground">
                  {t('payment.transferCodeLabel')}: {doc.paymentCode}
                </p>
              )}
            </div>
          ) : isCancelled ? (
            <p className="rounded-lg border border-border bg-muted/20 p-3.5 text-sm text-muted-foreground">
              {t('payment.cancelledNote')}
            </p>
          ) : isAwaitingConfirm ? (
            <div className="rounded-lg border border-border bg-muted/30 p-4 space-y-1" data-testid="order-document-awaiting-confirm">
              <p className="text-sm font-medium text-foreground">{t('payment.awaitingConfirmHeading')}</p>
              <p className="text-xs text-muted-foreground">{t('payment.awaitingConfirmNote')}</p>
              {doc.paymentCode && (
                <p className="text-xs font-mono text-muted-foreground">
                  {t('payment.transferCodeLabel')}: {doc.paymentCode}
                </p>
              )}
            </div>
          ) : hasMilestones && milestoneSummary ? (
            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-4" data-testid="order-document-milestones">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-foreground">
                  {t('payment.milestonesProgress', {
                    paid: money(milestoneSummary.paidAmount),
                    total: money(doc.total),
                    paidCount: String(milestoneSummary.paidCount),
                    count: String(milestoneSummary.count),
                  })}
                </span>
                <span className="tabular-nums text-muted-foreground">
                  {t('payment.milestonesRemaining', { remaining: money(milestoneSummary.remainingAmount) })}
                </span>
              </div>
              {milestoneSummary.nextUnpaidPosition === null && (
                <p className="text-xs text-muted-foreground">{t('payment.milestonesSettledNote')}</p>
              )}
              <ol className="space-y-2.5">
                {milestones.map((m) => {
                  const mQr = m.vietQr;
                  const mQrSvg = mQr && mQr.status === 'pending' && mQr.qrData ? safeQrSvgPath(mQr.qrData, 2) : null;
                  const showMilestoneQr = Boolean(isPayable && !isAwaitingConfirm && mQr && mQr.status === 'pending' && mQrSvg?.ok);
                  return (
                    <li
                      key={m.position}
                      className="space-y-2.5 rounded-md border border-border bg-background p-3 text-xs"
                      data-testid={`order-document-milestone-${m.position}`}
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">
                              #{m.position} · {m.label}
                            </span>
                            {m.percent && <span className="text-muted-foreground">({m.percent}%)</span>}
                            <Badge variant={m.status === 'paid' ? 'success' : m.status === 'waived' ? 'secondary' : 'outline'}>
                              {t(`payment.milestoneStatus.${m.status}`)}
                            </Badge>
                          </div>
                          {m.dueDate && (
                            <p className="text-muted-foreground">
                              {t('payment.milestoneDueOn', { date: f.date(m.dueDate) })}
                            </p>
                          )}
                        </div>
                        <span className="font-semibold tabular-nums text-foreground">{money(m.amount)}</span>
                      </div>
                      {showMilestoneQr && mQr && mQrSvg && mQrSvg.ok && (
                        <div
                          className="grid gap-4 border-t border-border/70 pt-3 sm:grid-cols-[auto_1fr]"
                          data-testid={`order-document-milestone-vietqr-${m.position}`}
                        >
                          <div className="flex flex-col items-center gap-1.5">
                            <div className="w-fit rounded-lg border border-border bg-image-surface p-2 text-foreground dark:text-background">
                              <svg
                                viewBox={mQrSvg.viewBox}
                                className="h-40 w-40"
                                role="img"
                                aria-label={t('payment.qrAria')}
                                shapeRendering="crispEdges"
                              >
                                <path d={mQrSvg.d} fill="currentColor" />
                              </svg>
                            </div>
                            <span className="text-xs text-muted-foreground">{t('payment.scanHint')}</span>
                          </div>
                          <div className="space-y-2">
                            <p className="font-medium text-foreground">
                              {t('payment.milestoneNextQrTitle', { n: String(m.position), label: m.label })}
                            </p>
                            <dl className="space-y-1.5">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <dt className="text-muted-foreground">{t('payment.amountLabel')}</dt>
                                <dd className="flex items-center gap-2">
                                  <span className="font-semibold tabular-nums text-foreground">{money(mQr.amount)}</span>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className={PHONE_TARGET}
                                    onClick={() => void handleCopy(mQr.amount, 'copiedAmount')}
                                  >
                                    {t('copy.button')}
                                  </Button>
                                </dd>
                              </div>
                              {mQr.bankCode && (
                                <div className="flex flex-wrap justify-between gap-2">
                                  <dt className="text-muted-foreground">{t('payment.bankLabel')}</dt>
                                  <dd className="font-medium text-foreground">{mQr.bankCode}</dd>
                                </div>
                              )}
                              {mQr.accountNumber && (
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <dt className="text-muted-foreground">{t('payment.accountLabel')}</dt>
                                  <dd className="flex items-center gap-2">
                                    <span className="font-mono font-medium text-foreground">{mQr.accountNumber}</span>
                                    <Button
                                      type="button"
                                      size="sm"
                                      variant="outline"
                                      className={PHONE_TARGET}
                                      onClick={() => void handleCopy(mQr.accountNumber as string, 'copiedAccount')}
                                    >
                                      {t('copy.button')}
                                    </Button>
                                  </dd>
                                </div>
                              )}
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <dt className="text-muted-foreground">{t('payment.transferCodeLabel')}</dt>
                                <dd className="flex items-center gap-2">
                                  <span className="font-mono font-semibold text-foreground" data-testid={`order-document-milestone-code-${m.position}`}>
                                    {mQr.transferCode}
                                  </span>
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className={PHONE_TARGET}
                                    onClick={() => void handleCopy(mQr.transferCode, 'copiedCode')}
                                  >
                                    {t('copy.button')}
                                  </Button>
                                </dd>
                              </div>
                            </dl>
                          </div>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ol>
              {doc.seller.bankNote && (
                <p className="whitespace-pre-line border-t border-border/70 pt-2 text-xs text-muted-foreground">
                  {doc.seller.bankNote}
                </p>
              )}
            </div>
          ) : showPc && pc ? (
            <div
              className="grid gap-4 rounded-lg border border-border bg-muted/20 p-4 sm:grid-cols-[auto_1fr]"
              data-testid="order-document-collection"
            >
              {pcQrSvg && pcQrSvg.ok && (
                <div className="flex flex-col items-center gap-2">
                  <div className="w-fit rounded-lg border border-border bg-image-surface p-2.5 text-foreground dark:text-background">
                    <svg
                      viewBox={pcQrSvg.viewBox}
                      className="h-44 w-44"
                      role="img"
                      aria-label={t('payment.qrAria')}
                      shapeRendering="crispEdges"
                    >
                      <path d={pcQrSvg.d} fill="currentColor" />
                    </svg>
                  </div>
                  <span className="text-xs text-muted-foreground">{t('payment.scanHint')}</span>
                </div>
              )}
              <div className="space-y-2.5 text-sm">
                <p className="text-xs text-muted-foreground">{t('payment.collectionHint')}</p>
                <dl className="space-y-1.5 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('payment.amountLabel')}</dt>
                    <dd className="flex items-center gap-2">
                      <span className="font-semibold text-foreground tabular-nums">{money(pc.amount)}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        onClick={() => void handleCopy(pc.amount, 'copiedAmount')}
                      >
                        {t('copy.button')}
                      </Button>
                    </dd>
                  </div>
                  {pc.bankCode && (
                    <div className="flex flex-wrap justify-between gap-2">
                      <dt className="text-muted-foreground">{t('payment.bankLabel')}</dt>
                      <dd className="font-medium text-foreground">{pc.bankCode}</dd>
                    </div>
                  )}
                  {pc.virtualAccountNumber && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <dt className="text-muted-foreground">{t('payment.accountLabel')}</dt>
                      <dd className="flex items-center gap-2">
                        <span className="font-mono font-medium text-foreground">{pc.virtualAccountNumber}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => void handleCopy(pc.virtualAccountNumber as string, 'copiedAccount')}
                        >
                          {t('copy.button')}
                        </Button>
                      </dd>
                    </div>
                  )}
                  {doc.paymentCode && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <dt className="text-muted-foreground">{t('payment.transferCodeLabel')}</dt>
                      <dd className="flex items-center gap-2">
                        <span className="font-mono font-semibold text-foreground">{doc.paymentCode}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => void handleCopy(doc.paymentCode as string, 'copiedCode')}
                        >
                          {t('copy.button')}
                        </Button>
                      </dd>
                    </div>
                  )}
                </dl>
                {pcPayUrl && (
                  <a
                    href={pcPayUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={`${buttonVariants({ variant: 'default', size: 'sm' })} ${PHONE_TARGET}`}
                  >
                    {t('payment.openPayLink')}
                  </a>
                )}
              </div>
            </div>
          ) : showVietQr && vietQr && vietQrSvg && vietQrSvg.ok ? (
            <div
              className="grid gap-4 rounded-lg border border-border bg-muted/20 p-4 sm:grid-cols-[auto_1fr]"
              data-testid="order-document-vietqr"
            >
              <div className="flex flex-col items-center gap-2">
                <div className="w-fit rounded-lg border border-border bg-image-surface p-2.5 text-foreground dark:text-background">
                  <svg
                    viewBox={vietQrSvg.viewBox}
                    className="h-44 w-44"
                    role="img"
                    aria-label={t('payment.qrAria')}
                    shapeRendering="crispEdges"
                  >
                    <path d={vietQrSvg.d} fill="currentColor" />
                  </svg>
                </div>
                <span className="text-xs text-muted-foreground">{t('payment.scanHint')}</span>
              </div>
              <div className="space-y-2.5 text-sm">
                <p className="text-xs text-muted-foreground">{t('payment.vietQrHint')}</p>
                <dl className="space-y-2 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('payment.amountLabel')}</dt>
                    <dd className="flex items-center gap-2">
                      <span className="font-semibold text-foreground tabular-nums">{money(vietQr.amount)}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        onClick={() => void handleCopy(vietQr.amount, 'copiedAmount')}
                      >
                        {t('copy.button')}
                      </Button>
                    </dd>
                  </div>
                  {vietQr.bankCode && (
                    <div className="flex flex-wrap justify-between gap-2">
                      <dt className="text-muted-foreground">{t('payment.bankLabel')}</dt>
                      <dd className="font-medium text-foreground">{vietQr.bankCode}</dd>
                    </div>
                  )}
                  {vietQr.accountNumber && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <dt className="text-muted-foreground">{t('payment.accountLabel')}</dt>
                      <dd className="flex items-center gap-2">
                        <span className="font-mono font-medium text-foreground">{vietQr.accountNumber}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          onClick={() => void handleCopy(vietQr.accountNumber as string, 'copiedAccount')}
                        >
                          {t('copy.button')}
                        </Button>
                      </dd>
                    </div>
                  )}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('payment.transferCodeLabel')}</dt>
                    <dd className="flex items-center gap-2">
                      <span className="font-mono font-semibold text-foreground" data-testid="order-document-transfer-code">
                        {vietQr.transferCode}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        onClick={() => void handleCopy(vietQr.transferCode, 'copiedCode')}
                      >
                        {t('copy.button')}
                      </Button>
                    </dd>
                  </div>
                </dl>
              </div>
            </div>
          ) : showBankNoteFallback ? (
            <div className="rounded-lg border border-border bg-muted/20 p-4 space-y-2 text-xs" data-testid="order-document-bank-note">
              {doc.seller.bankNote && <p className="whitespace-pre-line text-foreground">{doc.seller.bankNote}</p>}
              {doc.paymentCode && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <span className="text-muted-foreground">
                    {t('payment.transferCodeLabel')}:{' '}
                    <span className="font-mono font-semibold text-foreground">{doc.paymentCode}</span>
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => void handleCopy(doc.paymentCode as string, 'copiedCode')}
                  >
                    {t('copy.button')}
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <p className="rounded-lg border border-border bg-muted/20 p-3.5 text-xs text-muted-foreground">
              {t('payment.contactSellerHint')}
            </p>
          )}
        </section>
        )}

        {/* Line items */}
        <section aria-labelledby="order-lines-heading" className="space-y-3">
          <h2 id="order-lines-heading" className="text-sm font-semibold text-foreground">
            {t('lines.heading')}
          </h2>
          <div className="overflow-x-auto rounded-lg border border-border">
            <Table className="w-full text-xs sm:text-sm">
              <TableHeader>
                <TableRow className="bg-muted/40 text-xs text-muted-foreground">
                  <TableHead className="px-3 py-2 font-medium">{t('lines.item')}</TableHead>
                  <TableHead className="px-3 py-2 text-right font-medium">{t('lines.qty')}</TableHead>
                  <TableHead className="px-3 py-2 text-right font-medium">{t('lines.unitPrice')}</TableHead>
                  {hasDiscount && <TableHead className="px-3 py-2 text-right font-medium">{t('lines.discount')}</TableHead>}
                  {hasVat && <TableHead className="px-3 py-2 text-right font-medium">{t('lines.vat')}</TableHead>}
                  <TableHead className="px-3 py-2 text-right font-medium">{t('lines.amount')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {doc.lines.map((line) => {
                  if (line.kind === 'text') {
                    return (
                      <TableRow key={line.lineNo}>
                        <TableCell
                          colSpan={4 + Number(hasDiscount) + Number(hasVat)}
                          className="px-3 py-2 text-xs text-muted-foreground whitespace-pre-line"
                        >
                          {line.description}
                        </TableCell>
                      </TableRow>
                    );
                  }
                  const qtyStr = plain(line.quantity);
                  const delivStr = plain(line.deliveredQuantity);
                  return (
                    <TableRow key={line.lineNo}>
                      <TableCell className="px-3 py-2.5 text-foreground">
                        <div className="font-medium">{line.description}</div>
                        {delivStr && delivStr !== '0' && (
                          <div className="text-xs text-muted-foreground">
                            {t('lines.deliveredProgress', { delivered: delivStr, ordered: qtyStr })}
                          </div>
                        )}
                        {line.warrantyStatus === 'active' && line.warrantyExpiresOn && (
                          <div className="mt-1">
                            <Badge variant="success" data-testid={`order-line-warranty-${line.lineNo}`}>
                              {t('returns.warrantyActiveUntil', { date: f.date(line.warrantyExpiresOn) })}
                            </Badge>
                          </div>
                        )}
                        {line.warrantyStatus === 'expired' && line.warrantyExpiresOn && (
                          <div className="mt-1">
                            <Badge variant="outline" data-testid={`order-line-warranty-${line.lineNo}`}>
                              {t('returns.warrantyExpiredOn', { date: f.date(line.warrantyExpiresOn) })}
                            </Badge>
                          </div>
                        )}
                        {line.warrantyStatus === 'none' && line.warrantyMonths && (
                          <div className="mt-1">
                            <Badge variant="secondary" data-testid={`order-line-warranty-${line.lineNo}`}>
                              {t('returns.warrantyMonthsPending', { months: String(line.warrantyMonths) })}
                            </Badge>
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="px-3 py-2.5 text-right tabular-nums text-foreground">
                        {qtyStr}
                        {line.unit ? ` ${line.unit}` : ''}
                      </TableCell>
                      <TableCell className="px-3 py-2.5 text-right tabular-nums text-foreground">
                        {line.unitPrice !== null ? money(line.unitPrice) : ''}
                      </TableCell>
                      {hasDiscount && (
                        <TableCell className="px-3 py-2.5 text-right tabular-nums text-muted-foreground">
                          {hasPercent(line.discountPercent) ? `${plain(line.discountPercent)}%` : '0%'}
                        </TableCell>
                      )}
                      {hasVat && (
                        <TableCell className="px-3 py-2.5 text-right tabular-nums text-muted-foreground">
                          {line.vatRate ?? '0%'}
                        </TableCell>
                      )}
                      <TableCell className="px-3 py-2.5 text-right font-medium tabular-nums text-foreground">
                        {money(line.amount)}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>

          <dl className="ml-auto grid w-full max-w-xs grid-cols-2 gap-x-4 gap-y-1.5 text-sm tabular-nums" data-testid="order-document-totals">
            <dt className="text-muted-foreground">{t('totals.subtotal')}</dt>
            <dd className="text-right text-foreground">{money(doc.subtotal)}</dd>
            {(hasVat || doc.vatAmount !== '0') && (
              <>
                <dt className="text-muted-foreground">{t('totals.vat')}</dt>
                <dd className="text-right text-foreground">{money(doc.vatAmount)}</dd>
              </>
            )}
            {doc.promoDiscountAmount && hasPercent(doc.promoDiscountAmount) && (
              <>
                <dt className="text-muted-foreground">
                  {t('totals.promoDiscount')}
                  {doc.promoCode ? ` (${doc.promoCode})` : ''}
                </dt>
                <dd className="text-right text-success" data-testid="order-document-promo-discount">
                  -{money(doc.promoDiscountAmount)}
                </dd>
              </>
            )}
            <dt className="border-t border-border pt-1.5 font-semibold text-foreground">{t('totals.total')}</dt>
            <dd className="border-t border-border pt-1.5 text-right font-semibold text-foreground" data-testid="order-document-grand-total">
              {money(doc.total)}
            </dd>
            {hasGiftCardApplied && (
              <>
                <dt className="text-muted-foreground">
                  {t('totals.giftCardCredit')}
                  {doc.giftCardCode ? ` (${doc.giftCardCode})` : ''}
                </dt>
                <dd className="text-right text-success" data-testid="order-document-gift-card-credit">
                  -{money(giftCardApplied.toFixed())}
                </dd>
                <dt className="border-t border-border pt-1.5 font-semibold text-foreground">{t('totals.amountDue')}</dt>
                <dd className="border-t border-border pt-1.5 text-right font-semibold text-foreground" data-testid="order-document-amount-due">
                  {money(netDue.toFixed())}
                </dd>
              </>
            )}
          </dl>
        </section>

        {/* Fulfillment & zero-PII shipment status */}
        {isConfirmed && (
          <section aria-labelledby="order-fulfillment-heading" className="space-y-3 border-t border-border pt-5" data-testid="order-document-fulfillment">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 id="order-fulfillment-heading" className="text-sm font-semibold text-foreground">
                {t('fulfillment.heading')}
              </h2>
              <span className="text-xs text-muted-foreground tabular-nums">
                {t('fulfillment.progress', {
                  delivered: String(doc.fulfillment.deliveredLines),
                  total: String(doc.fulfillment.totalLines),
                })}
              </span>
            </div>

            {doc.fulfillment.shipments.length > 0 ? (
              <ul className="space-y-2">
                {doc.fulfillment.shipments.map((shipment, idx) => (
                  <li
                    key={`${shipment.carrier}-${shipment.trackingCode ?? idx}`}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs"
                  >
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold uppercase text-foreground">{shipment.carrier}</span>
                        <Badge variant={shipment.status === 'delivered' ? 'success' : 'outline'}>
                          {isShipmentStatusKey(shipment.status)
                            ? t(`shipmentStatus.${shipment.status}`)
                            : shipment.status}
                        </Badge>
                      </div>
                      {shipment.trackingCode && (
                        <p className="font-mono text-muted-foreground">
                          {t('fulfillment.trackingCode')}: {shipment.trackingCode}
                        </p>
                      )}
                      {shipment.expectedDeliveryAt && (
                        <p className="text-muted-foreground">
                          {t('fulfillment.expectedDelivery', { date: f.date(vietnamDayOf(shipment.expectedDeliveryAt)) })}
                        </p>
                      )}
                    </div>
                    {shipment.trackingCode && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        onClick={() => void handleCopy(shipment.trackingCode as string, 'copiedTracking')}
                      >
                        {t('copy.button')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-muted-foreground">{t('fulfillment.noShipment')}</p>
            )}
          </section>
        )}

        {/* Returns, Exchanges & Digital Warranty Claims (#12631, Wave H5) */}
        {isConfirmed && (() => {
          const existingClaims = doc.returnClaims ?? [];
          const deliveredLines = items.filter(
            (l) => l.deliveredQuantity !== null && !/^0+(?:\.0+)?$/.test(l.deliveredQuantity),
          );
          const eligibleLines = deliveredLines.filter((l) => !l.hasOpenClaim);
          if (deliveredLines.length === 0 && existingClaims.length === 0) return null;

          const activeLine =
            eligibleLines.find((l) => l.lineNo === claimLineNo) ?? eligibleLines[0] ?? null;

          const handleClaimSubmit = (event: FormEvent<HTMLFormElement>) => {
            event.preventDefault();
            if (!activeLine) return;
            const trimmedReason = claimReason.trim();
            if (!trimmedReason) {
              setClaimValidationError(t('returns.reasonRequired'));
              return;
            }
            const trimmedQty = claimQty.trim().replace(',', '.');
            if (!/^\d{1,12}(?:\.\d{1,4})?$/.test(trimmedQty) || /^0+(?:\.0+)?$/.test(trimmedQty)) {
              setClaimValidationError(t('returns.quantityInvalid'));
              return;
            }
            if (claimType === 'warranty' && !activeLine.warrantyMonths) {
              setClaimValidationError(t('returns.warrantyNotAvailable'));
              return;
            }
            setClaimValidationError(null);
            claimMutation.mutate({
              token,
              lineNo: activeLine.lineNo,
              claimType,
              quantity: trimmedQty,
              reason: trimmedReason,
              evidenceNote: claimEvidence.trim() || null,
            });
          };

          return (
            <section
              aria-labelledby="order-returns-heading"
              className="space-y-3 border-t border-border pt-5 print:hidden"
              data-testid="order-document-returns"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 id="order-returns-heading" className="text-sm font-semibold text-foreground">
                  {t('returns.heading')}
                </h2>
                {eligibleLines.length > 0 && !claimFormOpen && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    data-testid="order-document-claim-open"
                    onClick={() => {
                      const first = eligibleLines[0];
                      if (first) {
                        setClaimLineNo(first.lineNo);
                        setClaimQty(plain(first.deliveredQuantity) || '1');
                        setClaimType(first.warrantyMonths ? 'warranty' : 'return');
                      }
                      setClaimSuccessMsg(null);
                      setClaimFormOpen(true);
                    }}
                  >
                    {t('returns.requestButton')}
                  </Button>
                )}
              </div>

              {claimSuccessMsg && (
                <p
                  role="status"
                  aria-live="polite"
                  className="rounded-lg border border-border bg-muted/30 p-3 text-xs font-medium text-foreground"
                  data-testid="order-document-claim-success"
                >
                  {claimSuccessMsg}
                </p>
              )}

              {existingClaims.length > 0 && (
                <ul className="space-y-2" data-testid="order-document-claims-list">
                  {existingClaims.map((claim, idx) => {
                    const line = items.find((l) => l.lineNo === claim.lineNo);
                    return (
                      <li
                        key={`${claim.lineNo}-${claim.submittedAt}-${idx}`}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs"
                      >
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-medium text-foreground">
                              {line?.description ?? `#${claim.lineNo}`}
                            </span>
                            <Badge variant="secondary">{t(`returns.claimType.${claim.claimType}`)}</Badge>
                            <Badge variant={claim.status === 'rejected' ? 'destructive' : claim.status === 'closed' ? 'outline' : 'warning'}>
                              {t(`returns.claimStatus.${claim.status}`)}
                            </Badge>
                          </div>
                          <p className="text-muted-foreground tabular-nums">
                            {t('returns.claimMeta', {
                              qty: plain(claim.quantity),
                              date: f.date(claim.submittedAt.slice(0, 10)),
                            })}
                          </p>
                        </div>
                        {claim.warrantyExpiresOn && (
                          <Badge variant={claim.warrantyValidAtClaim ? 'success' : 'outline'}>
                            {claim.warrantyValidAtClaim
                              ? t('returns.warrantyActiveUntil', { date: f.date(claim.warrantyExpiresOn) })
                              : t('returns.warrantyExpiredOn', { date: f.date(claim.warrantyExpiresOn) })}
                          </Badge>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}

              {claimFormOpen && activeLine && (
                <form
                  className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
                  noValidate
                  onSubmit={handleClaimSubmit}
                  data-testid="order-document-claim-form"
                >
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor="order-claim-line" className="text-xs">
                        {t('returns.lineLabel')}
                      </Label>
                      <NativeSelect
                        id="order-claim-line"
                        value={String(activeLine.lineNo)}
                        onChange={(e) => {
                          const nextNo = Number(e.target.value);
                          setClaimLineNo(nextNo);
                          const chosen = eligibleLines.find((l) => l.lineNo === nextNo);
                          if (chosen) {
                            setClaimQty(plain(chosen.deliveredQuantity) || '1');
                            if (claimType === 'warranty' && !chosen.warrantyMonths) setClaimType('return');
                          }
                        }}
                      >
                        {eligibleLines.map((l) => (
                          <NativeSelectOption key={l.lineNo} value={String(l.lineNo)}>
                            {l.description} ({plain(l.deliveredQuantity)})
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1">
                        <Label htmlFor="order-claim-type" className="text-xs">
                          {t('returns.typeLabel')}
                        </Label>
                        <NativeSelect
                          id="order-claim-type"
                          value={claimType}
                          onChange={(e) => setClaimType(e.target.value as OrderReturnClaimType)}
                        >
                          <NativeSelectOption value="return">{t('returns.claimType.return')}</NativeSelectOption>
                          <NativeSelectOption value="exchange">{t('returns.claimType.exchange')}</NativeSelectOption>
                          {activeLine.warrantyMonths ? (
                            <NativeSelectOption value="warranty">{t('returns.claimType.warranty')}</NativeSelectOption>
                          ) : null}
                        </NativeSelect>
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="order-claim-qty" className="text-xs">
                          {t('returns.qtyLabel')}
                        </Label>
                        <Input
                          id="order-claim-qty"
                          inputMode="decimal"
                          value={claimQty}
                          onChange={(e) => setClaimQty(e.target.value)}
                        />
                      </div>
                    </div>
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="order-claim-reason" className="text-xs">
                      {t('returns.reasonLabel')}
                    </Label>
                    <Textarea
                      id="order-claim-reason"
                      rows={3}
                      maxLength={ORDER_RETURN_CLAIM_REASON_MAX}
                      placeholder={t('returns.reasonPlaceholder')}
                      value={claimReason}
                      onChange={(e) => setClaimReason(e.target.value)}
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="order-claim-evidence" className="text-xs">
                      {t('returns.evidenceLabel')}
                    </Label>
                    <Input
                      id="order-claim-evidence"
                      maxLength={ORDER_RETURN_CLAIM_EVIDENCE_MAX}
                      placeholder={t('returns.evidencePlaceholder')}
                      value={claimEvidence}
                      onChange={(e) => setClaimEvidence(e.target.value)}
                    />
                  </div>
                  {claimValidationError && <ErrorText>{claimValidationError}</ErrorText>}
                  {claimMutation.error && <ErrorText>{errorMessage(claimMutation.error)}</ErrorText>}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="submit"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={claimMutation.isPending}
                      data-testid="order-document-claim-submit"
                    >
                      {t('returns.submitButton')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      onClick={() => setClaimFormOpen(false)}
                    >
                      {t('returns.cancelButton')}
                    </Button>
                  </div>
                </form>
              )}
            </section>
          );
        })()}

        {/* Seller contact actions */}
        {(phoneDial || phoneZalo || sellerMail) && (
          <section className="space-y-2 border-t border-border pt-5 print:hidden">
            <h2 className="text-sm font-semibold text-foreground">{t('contact.heading')}</h2>
            <p className="text-xs text-muted-foreground">{t('contact.hint', { seller: doc.seller.name })}</p>
            <div className="flex flex-wrap gap-2">
              {phoneDial && (
                <a href={`tel:${phoneDial}`} className={`${buttonVariants({ variant: 'outline', size: 'sm' })} ${PHONE_TARGET}`}>
                  {t('contact.call', { phone: doc.seller.phone ?? phoneDial })}
                </a>
              )}
              {phoneZalo && (
                <a
                  href={`https://zalo.me/${phoneZalo}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`${buttonVariants({ variant: 'outline', size: 'sm' })} ${PHONE_TARGET}`}
                >
                  {t('contact.zalo')}
                </a>
              )}
              {sellerMail && (
                <a href={`mailto:${sellerMail}`} className={`${buttonVariants({ variant: 'outline', size: 'sm' })} ${PHONE_TARGET}`}>
                  {t('contact.email')}
                </a>
              )}
            </div>
          </section>
        )}
      </article>
    </main>
  );
}
