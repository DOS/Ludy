// SPDX-License-Identifier: AGPL-3.0-only
// Public Unified Customer Self-Service Hub (#12389, Wave F3): /-/customer#<token>, no account required.
// Token stays strictly in window.location.hash and goes to POST /api/customer-portal/view and
// POST /api/customer-portal/logo in a JSON body only with credentials: 'omit' and referrerPolicy: 'no-referrer'.
// Displays ONLY customer-facing summaries of Quotes, Sales Orders (with expandable VietQR & zero-PII shipping),
// Recurring Retainers, and verified Bookings: mobile-first, bilingual VI/EN, 44 px touch targets.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  FEEDBACK_COMMENT_MAX,
  FEEDBACK_DISPLAY_NAME_MAX,
  isSafeFeedbackDisplayName,
  ORDER_RETURN_CLAIM_EVIDENCE_MAX,
  ORDER_RETURN_CLAIM_REASON_MAX,
  type CustomerPortalPublicFeedbackStatus,
  type CustomerPortalPublicHub,
  type CustomerPortalPublicOrder,
  type FeedbackPublicSubmitResult,
  type FeedbackSourceKind,
  type OrderReturnClaimPublicSubmitResult,
  type OrderReturnClaimType,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, isEmailAddress, Logo, PageSkeleton, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { apiUrl, serverOrigin } from '../lib/api-base.ts';
import { errorMessage } from '../lib/api.ts';
import { customerPortalTokenOfHash, subscribeToHash } from '../lib/customer-portal-hash.ts';
import { apiErrorFromResponse } from '../lib/errors.ts';
import { safeQrSvgPath } from '../lib/qr-svg.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

async function loadCustomerPortal(token: string): Promise<CustomerPortalPublicHub | null> {
  const res = await fetch(apiUrl('/api/customer-portal/view'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as CustomerPortalPublicHub;
}

async function loadCustomerPortalLogo(token: string): Promise<Blob | null> {
  const res = await fetch(apiUrl('/api/customer-portal/logo'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`customer portal logo: ${res.status}`);
  const blob = await res.blob();
  return blob.type === 'image/png' || blob.type === 'image/jpeg' ? blob : null;
}

function usePortalLogoUrl(token: string | null, wanted: boolean): string | null {
  const logo = useQuery({
    queryKey: ['customer-portal-logo', token],
    queryFn: () => loadCustomerPortalLogo(token as string),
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

type HubSection = 'all' | 'orders' | 'quotes' | 'retainers' | 'packages' | 'giftCards' | 'bookings' | 'referrals' | 'affiliate';

export function CustomerPortalPage() {
  const token = useSyncExternalStore(subscribeToHash, customerPortalTokenOfHash, customerPortalTokenOfHash);
  return <CustomerPortalView key={token ?? 'empty'} token={token} />;
}

async function submitCustomerPortalFeedback(payload: {
  token: string;
  sourceKind: FeedbackSourceKind;
  targetRef: string;
  rating: number;
  comment: string | null;
  publicConsent: boolean;
  displayName: string | null;
}): Promise<FeedbackPublicSubmitResult> {
  const res = await fetch(apiUrl('/api/customer-portal/feedback'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as FeedbackPublicSubmitResult;
}

async function submitCustomerPortalReturnClaim(payload: {
  token: string;
  targetRef: string;
  lineNo: number;
  claimType: OrderReturnClaimType;
  quantity: string;
  reason: string;
  evidenceNote: string | null;
}): Promise<OrderReturnClaimPublicSubmitResult> {
  const res = await fetch(apiUrl('/api/customer-portal/return-claim'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as OrderReturnClaimPublicSubmitResult;
}

function InlinePortalReturns({
  token,
  order,
  onSubmitted,
}: {
  token: string;
  order: CustomerPortalPublicOrder;
  onSubmitted: () => void;
}) {
  const t = useTranslations('customerPortal.returns');
  const f = useFormat();
  const warrantyLines = order.warrantyLines ?? [];
  const existingClaims = order.returnClaims ?? [];
  const eligibleLines = warrantyLines.filter(
    (l) => !l.hasOpenClaim && !/^0+(?:\.0+)?$/.test(l.deliveredQuantity),
  );
  const [open, setOpen] = useState(false);
  const [lineNo, setLineNo] = useState<number>(eligibleLines[0]?.lineNo ?? 1);
  const [claimType, setClaimType] = useState<OrderReturnClaimType>('return');
  const [quantity, setQuantity] = useState<string>(eligibleLines[0]?.deliveredQuantity ?? '1');
  const [reason, setReason] = useState('');
  const [evidenceNote, setEvidenceNote] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [doneMsg, setDoneMsg] = useState<string | null>(null);

  const submitMutation = useMutation({
    mutationFn: submitCustomerPortalReturnClaim,
    onSuccess: (res) => {
      setOpen(false);
      setReason('');
      setEvidenceNote('');
      setValidationError(null);
      setDoneMsg(res.status === 'already_open' ? t('alreadyOpenNote') : t('submittedSuccess'));
      onSubmitted();
    },
  });

  if (warrantyLines.length === 0 && existingClaims.length === 0) return null;

  const activeLine = eligibleLines.find((l) => l.lineNo === lineNo) ?? eligibleLines[0] ?? null;
  const targetRef = order.returnClaimTargetRef ?? null;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!targetRef || !activeLine) return;
    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      setValidationError(t('reasonRequired'));
      return;
    }
    const trimmedQty = quantity.trim().replace(',', '.');
    if (!/^\d{1,12}(?:\.\d{1,4})?$/.test(trimmedQty) || /^0+(?:\.0+)?$/.test(trimmedQty)) {
      setValidationError(t('quantityInvalid'));
      return;
    }
    if (claimType === 'warranty' && !activeLine.warrantyMonths) {
      setValidationError(t('warrantyNotAvailable'));
      return;
    }
    setValidationError(null);
    submitMutation.mutate({
      token,
      targetRef,
      lineNo: activeLine.lineNo,
      claimType,
      quantity: trimmedQty,
      reason: trimmedReason,
      evidenceNote: evidenceNote.trim() || null,
    });
  };

  return (
    <div className="space-y-2 border-t border-border/60 pt-2.5" data-testid="customer-portal-returns">
      {warrantyLines.some((l) => l.warrantyMonths !== null) && (
        <div className="flex flex-wrap gap-1.5">
          {warrantyLines
            .filter((l) => l.warrantyMonths !== null)
            .map((l) => (
              <Badge
                key={l.lineNo}
                variant={l.warrantyStatus === 'active' ? 'success' : 'outline'}
                data-testid={`portal-warranty-badge-${l.lineNo}`}
              >
                {l.description}:{' '}
                {l.warrantyStatus === 'active' && l.warrantyExpiresOn
                  ? t('warrantyActiveUntil', { date: f.date(l.warrantyExpiresOn) })
                  : l.warrantyStatus === 'expired' && l.warrantyExpiresOn
                    ? t('warrantyExpiredOn', { date: f.date(l.warrantyExpiresOn) })
                    : t('warrantyMonthsPending', { months: String(l.warrantyMonths) })}
              </Badge>
            ))}
        </div>
      )}

      {existingClaims.length > 0 && (
        <ul className="space-y-1 text-xs">
          {existingClaims.map((c, idx) => (
            <li key={`${c.lineNo}-${c.submittedAt}-${idx}`} className="flex flex-wrap items-center gap-1.5">
              <Badge variant="secondary">{t(`claimType.${c.claimType}`)}</Badge>
              <Badge variant={c.status === 'rejected' ? 'destructive' : c.status === 'closed' ? 'outline' : 'warning'}>
                {t(`claimStatus.${c.status}`)}
              </Badge>
              <span className="text-muted-foreground tabular-nums">{f.date(c.submittedAt.slice(0, 10))}</span>
            </li>
          ))}
        </ul>
      )}

      {doneMsg && (
        <p role="status" aria-live="polite" className="text-xs font-medium text-foreground">
          {doneMsg}
        </p>
      )}

      {targetRef && eligibleLines.length > 0 && !open && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={PHONE_TARGET}
          data-testid="customer-portal-return-trigger"
          onClick={() => {
            const first = eligibleLines[0];
            if (first) {
              setLineNo(first.lineNo);
              setQuantity(
                (first.deliveredQuantity.includes('.')
                  ? first.deliveredQuantity.replace(/0+$/, '').replace(/\.$/, '')
                  : first.deliveredQuantity) || '1',
              );
              setClaimType(first.warrantyMonths ? 'warranty' : 'return');
            }
            setDoneMsg(null);
            setOpen(true);
          }}
        >
          {t('requestButton')}
        </Button>
      )}

      {open && targetRef && activeLine && (
        <form
          className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3"
          noValidate
          onSubmit={handleSubmit}
          data-testid="customer-portal-return-form"
        >
          <p className="text-xs font-medium text-foreground">{t('formTitle')}</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <NativeSelect
              aria-label={t('lineLabel')}
              value={String(activeLine.lineNo)}
              onChange={(e) => {
                const nextNo = Number(e.target.value);
                setLineNo(nextNo);
                const chosen = eligibleLines.find((l) => l.lineNo === nextNo);
                if (chosen) {
                  setQuantity(
                    (chosen.deliveredQuantity.includes('.')
                      ? chosen.deliveredQuantity.replace(/0+$/, '').replace(/\.$/, '')
                      : chosen.deliveredQuantity) || '1',
                  );
                  if (claimType === 'warranty' && !chosen.warrantyMonths) setClaimType('return');
                }
              }}
            >
              {eligibleLines.map((l) => (
                <NativeSelectOption key={l.lineNo} value={String(l.lineNo)}>
                  {l.description}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <div className="grid grid-cols-2 gap-2">
              <NativeSelect
                aria-label={t('typeLabel')}
                value={claimType}
                onChange={(e) => setClaimType(e.target.value as OrderReturnClaimType)}
              >
                <NativeSelectOption value="return">{t('claimType.return')}</NativeSelectOption>
                <NativeSelectOption value="exchange">{t('claimType.exchange')}</NativeSelectOption>
                {activeLine.warrantyMonths ? (
                  <NativeSelectOption value="warranty">{t('claimType.warranty')}</NativeSelectOption>
                ) : null}
              </NativeSelect>
              <Input
                aria-label={t('qtyLabel')}
                inputMode="decimal"
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
              />
            </div>
          </div>
          <Textarea
            rows={2}
            aria-label={t('reasonPlaceholder')}
            maxLength={ORDER_RETURN_CLAIM_REASON_MAX}
            placeholder={t('reasonPlaceholder')}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <Input
            aria-label={t('evidencePlaceholder')}
            maxLength={ORDER_RETURN_CLAIM_EVIDENCE_MAX}
            placeholder={t('evidencePlaceholder')}
            value={evidenceNote}
            onChange={(e) => setEvidenceNote(e.target.value)}
          />
          {validationError && <ErrorText>{validationError}</ErrorText>}
          {submitMutation.error && <ErrorText>{errorMessage(submitMutation.error)}</ErrorText>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" className={PHONE_TARGET} loading={submitMutation.isPending}>
              {t('submitButton')}
            </Button>
            <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={() => setOpen(false)}>
              {t('cancelButton')}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

function InlinePortalCsat({
  token,
  sourceKind,
  feedback,
  onSubmitted,
}: {
  token: string;
  sourceKind: FeedbackSourceKind;
  feedback?: CustomerPortalPublicFeedbackStatus | undefined;
  onSubmitted: () => void;
}) {
  const t = useTranslations('customerPortal.feedback');
  const [open, setOpen] = useState(false);
  const [rating, setRating] = useState<number | null>(null);
  const [comment, setComment] = useState('');
  const [publicConsent, setPublicConsent] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [doneRating, setDoneRating] = useState<number | null>(null);

  const submitMutation = useMutation({
    mutationFn: submitCustomerPortalFeedback,
    onSuccess: (res) => {
      setDoneRating(res.rating);
      setOpen(false);
      setValidationError(null);
      onSubmitted();
    },
  });

  if (!feedback) return null;

  const rated = doneRating ?? (feedback.submitted ? feedback.rating : null);
  if (rated !== null) {
    return (
      <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2.5 text-xs" data-testid="customer-portal-csat-done">
        <Badge variant="success">
          {t('ratedBadge', { rating: String(rated) })}
        </Badge>
      </div>
    );
  }

  if (!feedback.eligible || !feedback.targetRef) return null;
  const targetRef = feedback.targetRef;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (rating === null) {
      setValidationError(t('ratingRequired'));
      return;
    }
    const cleanName = displayName.trim();
    if (cleanName.length > 0 && !isSafeFeedbackDisplayName(cleanName)) {
      setValidationError(t('displayNameUnsafe'));
      return;
    }
    setValidationError(null);
    submitMutation.mutate({
      token,
      sourceKind,
      targetRef,
      rating,
      comment: comment.trim() || null,
      publicConsent: rating >= 4 ? publicConsent : false,
      displayName: cleanName || null,
    });
  };

  return (
    <div className="space-y-2.5 border-t border-border/60 pt-2.5" data-testid="customer-portal-csat-box">
      {!open ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={PHONE_TARGET}
          onClick={() => setOpen(true)}
          data-testid="customer-portal-csat-trigger"
        >
          {t('rateButton')}
        </Button>
      ) : (
        <form className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3" noValidate onSubmit={handleSubmit}>
          <p className="text-xs font-medium text-foreground">{t('prompt')}</p>
          <div className="grid grid-cols-5 gap-1.5" role="radiogroup" aria-label={t('prompt')}>
            {([1, 2, 3, 4, 5] as const).map((stars) => (
              <button
                key={stars}
                type="button"
                role="radio"
                aria-checked={rating === stars}
                aria-label={t('starAria', { count: String(stars) })}
                onClick={() => {
                  setRating(stars);
                  if (stars < 4) setPublicConsent(false);
                  setValidationError(null);
                }}
                className={`flex min-h-11 items-center justify-center rounded-md border text-sm font-medium ${
                  rating === stars
                    ? 'border-warning bg-warning/10 text-warning'
                    : 'border-border bg-background text-foreground'
                }`}
              >
                {stars}★
              </button>
            ))}
          </div>
          <Textarea
            rows={2}
            maxLength={FEEDBACK_COMMENT_MAX}
            placeholder={t('commentPlaceholder')}
            value={comment}
            onChange={(e) => setComment(e.target.value)}
          />
          {rating !== null && rating >= 4 && (
            <div className="space-y-2">
              <label className="flex min-h-11 cursor-pointer items-start gap-2 text-xs text-foreground">
                <Checkbox
                  className="mt-0.5"
                  checked={publicConsent}
                  onCheckedChange={(checked) => setPublicConsent(checked === true)}
                />
                <span>{t('publicConsent')}</span>
              </label>
              {publicConsent && (
                <div className="space-y-1">
                  <Label htmlFor={`portal-csat-name-${targetRef}`} className="text-xs">{t('displayNameLabel')}</Label>
                  <Input
                    id={`portal-csat-name-${targetRef}`}
                    maxLength={FEEDBACK_DISPLAY_NAME_MAX}
                    placeholder={t('displayNamePlaceholder')}
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                  />
                </div>
              )}
            </div>
          )}
          {validationError && <ErrorText>{validationError}</ErrorText>}
          {submitMutation.error && <ErrorText>{errorMessage(submitMutation.error)}</ErrorText>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="sm" className={PHONE_TARGET} loading={submitMutation.isPending}>
              {t('submit')}
            </Button>
            <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={() => setOpen(false)}>
              {t('cancel')}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

function OrderHubCard({
  order,
  token,
  onCopy,
  onFeedbackSubmitted,
}: {
  order: CustomerPortalPublicOrder;
  token: string;
  onCopy: (value: string, labelKey: 'copiedAccount' | 'copiedAmount' | 'copiedCode' | 'copiedTracking') => void;
  onFeedbackSubmitted: () => void;
}) {
  const t = useTranslations('customerPortal');
  const f = useFormat();
  const [qrOpen, setQrOpen] = useState(false);

  const isConfirmed = order.status === 'confirmed';
  const isPaid = order.paymentStatus === 'paid';
  const isAwaitingConfirm = isConfirmed && !isPaid && (order.paymentStatus === 'proposed' || order.hasPartialCollection);
  const appliedGiftCard = order.giftCardAppliedAmount ? new Decimal(order.giftCardAppliedAmount) : new Decimal(0);
  const hasGiftCardApplied = appliedGiftCard.greaterThan(0);
  const netDue = Decimal.max(new Decimal(order.total).minus(appliedGiftCard), new Decimal(0));
  const isNetZero = netDue.lte(0);
  const vietQr = order.vietQr;
  const vietQrSvg = vietQr && vietQr.status === 'pending' && vietQr.qrData ? safeQrSvgPath(vietQr.qrData, 2) : null;
  const canShowVietQr = Boolean(isConfirmed && !isPaid && !isAwaitingConfirm && !isNetZero && vietQr && vietQr.status === 'pending' && vietQrSvg?.ok);
  const milestones = order.milestones ?? [];
  const milestoneSummary = order.milestoneSummary ?? null;
  const hasMilestones = milestones.length > 0 && milestoneSummary !== null;
  const nextMilestone = hasMilestones
    ? milestones.find((m) => m.status === 'pending' && m.vietQr?.status === 'pending' && m.vietQr.qrData)
    : undefined;
  const nextMilestoneQrSvg =
    nextMilestone?.vietQr?.qrData ? safeQrSvgPath(nextMilestone.vietQr.qrData, 2) : null;
  const canShowMilestoneQr = Boolean(
    isConfirmed && !isPaid && !isAwaitingConfirm && nextMilestone?.vietQr && nextMilestoneQrSvg?.ok,
  );

  return (
    <li className="space-y-3 rounded-xl border border-border bg-card p-4" data-testid="customer-portal-order">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <p className="text-sm font-semibold text-foreground">{order.number}</p>
          <p className="text-xs text-muted-foreground tabular-nums">{f.date(order.orderDate)}</p>
        </div>
        <div className="text-right space-y-1">
          <p className="text-sm font-semibold tabular-nums text-foreground" data-testid="customer-portal-order-amount">
            {f.money(netDue.toFixed(), order.currency || 'VND')}
          </p>
          {hasGiftCardApplied && (
            <p className="text-xs tabular-nums text-success" data-testid="customer-portal-order-gift-card">
              {t('orders.giftCardApplied', { amount: f.money(appliedGiftCard.toFixed(), order.currency || 'VND') })}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-1">
            <Badge variant={isConfirmed ? 'success' : 'destructive'}>{t(`orderStatus.${order.status}`)}</Badge>
            <Badge variant={isPaid ? 'success' : order.paymentStatus === 'proposed' ? 'warning' : 'outline'}>
              {t(`paymentStatus.${order.paymentStatus}`)}
            </Badge>
            {isConfirmed && (
              <Badge
                variant={
                  order.fulfillment.status === 'delivered'
                    ? 'success'
                    : order.fulfillment.status === 'partial'
                      ? 'warning'
                      : 'outline'
                }
              >
                {t(`fulfillmentStatus.${order.fulfillment.status}`)}
              </Badge>
            )}
          </div>
        </div>
      </div>

      {isConfirmed && !isPaid && !isAwaitingConfirm && !hasMilestones && !isNetZero && order.paymentCode && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2">
          <div className="text-xs text-muted-foreground">
            <span>{t('orders.transferCode')}: </span>
            <span className="font-mono font-medium text-foreground">{order.paymentCode}</span>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={PHONE_TARGET}
            aria-label={t('copy.copyCodeAria', { number: order.number })}
            onClick={() => onCopy(order.paymentCode as string, 'copiedCode')}
          >
            {t('copy.action')}
          </Button>
        </div>
      )}

      {isPaid && order.paymentPaidAt && (
        <p className="text-xs text-muted-foreground">{t('orders.paidAt', { date: f.dateTime(order.paymentPaidAt) })}</p>
      )}

      {isAwaitingConfirm && (
        <p className="rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
          {t('orders.awaitingConfirm')}
        </p>
      )}

      {hasMilestones && milestoneSummary && (
        <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3" data-testid="customer-portal-order-milestones">
          <p className="text-xs font-medium text-foreground tabular-nums">
            {t('orders.milestoneProgress', {
              paidCount: String(milestoneSummary.paidCount),
              count: String(milestoneSummary.count),
              remaining: f.money(milestoneSummary.remainingAmount, order.currency || 'VND'),
            })}
          </p>
          <ol className="space-y-1.5">
            {milestones.map((m) => (
              <li key={m.position} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-foreground">
                    #{m.position} {m.label}
                  </span>
                  <Badge variant={m.status === 'paid' ? 'success' : m.status === 'waived' ? 'secondary' : 'outline'}>
                    {t(`orders.milestoneStatus.${m.status}`)}
                  </Badge>
                  {m.dueDate && (
                    <span className="text-muted-foreground">{t('orders.milestoneDue', { date: f.date(m.dueDate) })}</span>
                  )}
                </div>
                <span className="font-semibold tabular-nums text-foreground">
                  {f.money(m.amount, order.currency || 'VND')}
                </span>
              </li>
            ))}
          </ol>
          {canShowMilestoneQr && nextMilestone?.vietQr && nextMilestoneQrSvg?.ok && (
            <div className="space-y-2 pt-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                aria-expanded={qrOpen}
                data-testid="customer-portal-milestone-vietqr-toggle"
                onClick={() => setQrOpen((prev) => !prev)}
              >
                {qrOpen
                  ? t('orders.hideNextMilestoneQr', { n: String(nextMilestone.position) })
                  : t('orders.showNextMilestoneQr', { n: String(nextMilestone.position) })}
              </Button>
              {qrOpen && (
                <div
                  className="grid gap-4 rounded-lg border border-border bg-background p-3 sm:grid-cols-[auto_1fr]"
                  data-testid="customer-portal-milestone-vietqr"
                >
                  <div className="flex flex-col items-center gap-1.5">
                    <div className="w-fit rounded-lg border border-border bg-image-surface p-2 text-foreground dark:text-background">
                      <svg
                        viewBox={nextMilestoneQrSvg.viewBox}
                        className="h-36 w-36"
                        role="img"
                        aria-label={t('orders.qrAria')}
                        shapeRendering="crispEdges"
                      >
                        <path d={nextMilestoneQrSvg.d} fill="currentColor" />
                      </svg>
                    </div>
                    <span className="text-xs text-muted-foreground">{t('orders.scanHint')}</span>
                  </div>
                  <dl className="space-y-2 text-xs">
                    {nextMilestone.vietQr.bankCode && (
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-muted-foreground">{t('orders.bankLabel')}</dt>
                        <dd className="font-medium text-foreground">{nextMilestone.vietQr.bankCode}</dd>
                      </div>
                    )}
                    {nextMilestone.vietQr.accountNumber && (
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-muted-foreground">{t('orders.accountLabel')}</dt>
                        <dd className="flex items-center gap-1.5 font-mono font-medium text-foreground">
                          <span>{nextMilestone.vietQr.accountNumber}</span>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className={PHONE_TARGET}
                            aria-label={t('copy.copyAccountAria', { number: order.number })}
                            onClick={() => onCopy(nextMilestone.vietQr!.accountNumber as string, 'copiedAccount')}
                          >
                            {t('copy.action')}
                          </Button>
                        </dd>
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-muted-foreground">{t('orders.amountLabel')}</dt>
                      <dd className="flex items-center gap-1.5 font-semibold tabular-nums text-foreground">
                        <span>{f.money(nextMilestone.vietQr.amount, 'VND')}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          aria-label={t('copy.copyAmountAria', { number: order.number })}
                          onClick={() => onCopy(nextMilestone.vietQr!.amount, 'copiedAmount')}
                        >
                          {t('copy.action')}
                        </Button>
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-muted-foreground">{t('orders.transferCode')}</dt>
                      <dd className="flex items-center gap-1.5 font-mono font-semibold text-foreground">
                        <span>{nextMilestone.vietQr.transferCode}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          aria-label={t('copy.copyCodeAria', { number: order.number })}
                          onClick={() => onCopy(nextMilestone.vietQr!.transferCode, 'copiedCode')}
                        >
                          {t('copy.action')}
                        </Button>
                      </dd>
                    </div>
                  </dl>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {!hasMilestones && canShowVietQr && vietQr && vietQrSvg?.ok && (
        <div className="space-y-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            aria-expanded={qrOpen}
            data-testid="customer-portal-vietqr-toggle"
            onClick={() => setQrOpen((prev) => !prev)}
          >
            {qrOpen ? t('orders.hideQr') : t('orders.showQr')}
          </Button>
          {qrOpen && (
            <div
              className="grid gap-4 rounded-lg border border-border bg-muted/20 p-3.5 sm:grid-cols-[auto_1fr]"
              data-testid="customer-portal-vietqr"
            >
              <div className="flex flex-col items-center gap-1.5">
                <div className="w-fit rounded-lg border border-border bg-image-surface p-2 text-foreground dark:text-background">
                  <svg
                    viewBox={vietQrSvg.viewBox}
                    className="h-40 w-40"
                    role="img"
                    aria-label={t('orders.qrAria')}
                    shapeRendering="crispEdges"
                  >
                    <path d={vietQrSvg.d} fill="currentColor" />
                  </svg>
                </div>
                <span className="text-xs text-muted-foreground">{t('orders.scanHint')}</span>
              </div>
              <dl className="space-y-2 text-xs">
                {vietQr.bankCode && (
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('orders.bankLabel')}</dt>
                    <dd className="font-medium text-foreground">{vietQr.bankCode}</dd>
                  </div>
                )}
                {vietQr.accountNumber && (
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-muted-foreground">{t('orders.accountLabel')}</dt>
                    <dd className="flex items-center gap-1.5 font-mono font-medium text-foreground">
                      <span>{vietQr.accountNumber}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        aria-label={t('copy.copyAccountAria', { number: order.number })}
                        onClick={() => onCopy(vietQr.accountNumber as string, 'copiedAccount')}
                      >
                        {t('copy.action')}
                      </Button>
                    </dd>
                  </div>
                )}
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted-foreground">{t('orders.amountLabel')}</dt>
                  <dd className="flex items-center gap-1.5 font-semibold tabular-nums text-foreground">
                    <span>{f.money(vietQr.amount, 'VND')}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      aria-label={t('copy.copyAmountAria', { number: order.number })}
                      onClick={() => onCopy(vietQr.amount, 'copiedAmount')}
                    >
                      {t('copy.action')}
                    </Button>
                  </dd>
                </div>
              </dl>
            </div>
          )}
        </div>
      )}

      {order.fulfillment.totalLines > 0 && (
        <p className="text-xs text-muted-foreground tabular-nums">
          {t('orders.deliveredProgress', {
            delivered: f.number(order.fulfillment.deliveredLines),
            total: f.number(order.fulfillment.totalLines),
          })}
        </p>
      )}

      {order.fulfillment.shipments.length > 0 && (
        <div className="space-y-1.5 border-t border-border/60 pt-2.5" data-testid="customer-portal-shipments">
          {order.fulfillment.shipments.map((shipment, idx) => (
            <div key={`${shipment.carrier}-${shipment.trackingCode ?? idx}`} className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline">
                  {shipment.carrier === 'ghn' || shipment.carrier === 'ghtk' || shipment.carrier === 'viettel_post'
                    ? t(`carriers.${shipment.carrier}`)
                    : shipment.carrier.toUpperCase()}
                </Badge>
                <Badge variant={shipment.status === 'delivered' ? 'success' : 'secondary'}>
                  {isShipmentStatusKey(shipment.status) ? t(`shipmentStatus.${shipment.status}`) : shipment.status}
                </Badge>
                {shipment.trackingCode && (
                  <span className="font-mono text-foreground">{shipment.trackingCode}</span>
                )}
              </div>
              {shipment.trackingCode && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  aria-label={t('copy.copyTrackingAria', { code: shipment.trackingCode })}
                  onClick={() => onCopy(shipment.trackingCode as string, 'copiedTracking')}
                >
                  {t('copy.action')}
                </Button>
              )}
            </div>
          ))}
        </div>
      )}

      <InlinePortalReturns
        token={token}
        order={order}
        onSubmitted={onFeedbackSubmitted}
      />

      <InlinePortalCsat
        token={token}
        sourceKind="order"
        feedback={order.feedback}
        onSubmitted={onFeedbackSubmitted}
      />
    </li>
  );
}

function CustomerPortalView({ token }: { token: string | null }) {
  const t = useTranslations('customerPortal');
  const f = useFormat();
  const queryClient = useQueryClient();
  const [section, setSection] = useState<HubSection>('all');
  const [copyStatus, setCopyStatus] = useState('');

  const page = useQuery({
    queryKey: ['customer-portal', token],
    queryFn: () => loadCustomerPortal(token as string),
    enabled: token !== null,
    retry: false,
  });

  const hub = page.data;
  const logoUrl = usePortalLogoUrl(token, hub?.hasLogo === true);
  const loading = token !== null && page.isLoading;

  const handleCopy = async (
    value: string,
    labelKey:
      | 'copiedAccount'
      | 'copiedAmount'
      | 'copiedCode'
      | 'copiedTracking'
      | 'copiedReferralCode'
      | 'copiedReferralLink'
      | 'copiedVoucherCode'
      | 'copiedGiftCardCode'
      | 'copiedAffiliateCode'
      | 'copiedAffiliateLink',
  ) => {
    const ok = await copyTextToClipboard(value);
    setCopyStatus(ok ? t(`copy.${labelKey}`) : t('copy.failed'));
  };

  if (loading) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-12" data-testid="customer-portal-loading">
        <ScreenTitle name={t('pageTitle')} />
        <PageSkeleton />
      </main>
    );
  }

  if (page.error) {
    return (
      <main className="mx-auto max-w-2xl space-y-4 px-4 py-12" data-testid="customer-portal-error">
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

  if (!token || !hub) {
    return (
      <main className="mx-auto max-w-2xl space-y-4 px-4 py-12" data-testid="customer-portal-invalid">
        <ScreenTitle name={t('pageTitle')} />
        <div className="rounded-xl border border-border bg-card p-6 text-center space-y-2">
          <div className="flex justify-center"><Logo /></div>
          <h1 className="text-lg font-semibold text-foreground">{t('invalid')}</h1>
          <p className="text-sm text-muted-foreground">{t('invalidNext')}</p>
        </div>
      </main>
    );
  }

  const phoneDial = hub.seller.phone ? dialOf(hub.seller.phone) : null;
  const phoneZalo = hub.seller.phone ? zaloOf(hub.seller.phone) : null;
  const sellerMail = hub.seller.email ? mailOf(hub.seller.email) : null;
  const hasReferral = Boolean(hub.referral);
  const hasAffiliate = Boolean(hub.affiliate);
  const servicePacks = hub.servicePacks ?? [];
  const giftCards = hub.giftCards ?? [];
  const totalCount =
    hub.orders.length +
    hub.quotes.length +
    hub.retainers.length +
    servicePacks.length +
    giftCards.length +
    hub.bookings.length +
    (hub.referral ? hub.referral.earnedVouchers.length : 0) +
    (hub.affiliate ? hub.affiliate.currentMonthOrders : 0);

  const tabs: Array<{ id: HubSection; label: string; count: number }> = [
    { id: 'all', label: t('tabs.all'), count: totalCount },
    { id: 'orders', label: t('tabs.orders'), count: hub.orders.length },
    { id: 'quotes', label: t('tabs.quotes'), count: hub.quotes.length },
    { id: 'retainers', label: t('tabs.retainers'), count: hub.retainers.length },
    { id: 'packages', label: t('tabs.packages'), count: servicePacks.length },
    { id: 'giftCards', label: t('tabs.giftCards'), count: giftCards.length },
    { id: 'bookings', label: t('tabs.bookings'), count: hub.bookings.length },
    ...(hub.referral
      ? [{ id: 'referrals' as const, label: t('tabs.referrals'), count: hub.referral.earnedVouchers.length }]
      : []),
    ...(hub.affiliate
      ? [{ id: 'affiliate' as const, label: t('tabs.affiliate'), count: hub.affiliate.currentMonthOrders }]
      : []),
  ];

  const showSection = (id: Exclude<HubSection, 'all'>): boolean => section === 'all' || section === id;

  return (
    <main className="mx-auto max-w-3xl space-y-6 px-4 py-6" data-testid="customer-portal">
      <ScreenTitle name={t('title', { seller: hub.seller.name })} />

      <header className="space-y-4 rounded-xl border border-border bg-card p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex items-start gap-3.5 min-w-0">
            {logoUrl ? (
              <img
                src={logoUrl}
                alt={hub.seller.name}
                className="h-12 w-12 shrink-0 rounded-lg border border-border object-contain bg-image-surface p-1"
              />
            ) : null}
            <div className="min-w-0 space-y-1">
              <p className="text-xs font-medium text-muted-foreground">{t('pageSubtitle')}</p>
              <h1 className="text-xl font-semibold tracking-tight text-foreground" data-testid="customer-portal-seller">
                {hub.seller.name}
              </h1>
              {hub.seller.taxCode && (
                <p className="text-xs text-muted-foreground">{t('taxCode', { code: hub.seller.taxCode })}</p>
              )}
              {hub.seller.address && <p className="text-xs text-muted-foreground">{hub.seller.address}</p>}
            </div>
          </div>

          {(phoneDial || phoneZalo || sellerMail) && (
            <div className="flex flex-wrap gap-2">
              {phoneDial && (
                <a href={`tel:${phoneDial}`} className={buttonVariants({ size: 'sm', variant: 'outline', className: PHONE_TARGET })}>
                  {t('contact.call')}
                </a>
              )}
              {phoneZalo && (
                <a
                  href={`https://zalo.me/${phoneZalo}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={buttonVariants({ size: 'sm', variant: 'outline', className: PHONE_TARGET })}
                >
                  {t('contact.zalo')}
                </a>
              )}
              {sellerMail && (
                <a href={`mailto:${sellerMail}`} className={buttonVariants({ size: 'sm', variant: 'outline', className: PHONE_TARGET })}>
                  {t('contact.email')}
                </a>
              )}
            </div>
          )}
        </div>

        {hub.seller.bankNote && (
          <p className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2 text-xs text-muted-foreground whitespace-pre-wrap">
            {hub.seller.bankNote}
          </p>
        )}
      </header>

      <nav aria-label={t('tabs.ariaLabel')} className="flex flex-wrap gap-1.5" data-testid="customer-portal-tabs">
        {tabs.map((tab) => (
          <Button
            key={tab.id}
            type="button"
            size="sm"
            variant={section === tab.id ? 'default' : 'outline'}
            className={PHONE_TARGET}
            aria-pressed={section === tab.id}
            onClick={() => setSection(tab.id)}
          >
            <span>{tab.label}</span>
            <span className="ml-1.5 text-xs opacity-80 tabular-nums">{f.number(tab.count)}</span>
          </Button>
        ))}
      </nav>

      {copyStatus && (
        <p role="status" aria-live="polite" className="text-xs font-medium text-foreground">
          {copyStatus}
        </p>
      )}

      {totalCount === 0 && !hasReferral && !hasAffiliate && (
        <section className="rounded-xl border border-border bg-card p-6 text-center" data-testid="customer-portal-empty">
          <p className="text-sm text-muted-foreground">{t('empty')}</p>
        </section>
      )}

      {hub.affiliate && showSection('affiliate') && (
        <section
          aria-labelledby="portal-affiliate-heading"
          className="space-y-3 rounded-xl border border-border bg-card p-4"
          data-testid="customer-portal-affiliate-section"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="space-y-0.5">
              <h2 id="portal-affiliate-heading" className="text-sm font-semibold text-foreground">
                {t('affiliate.title')}
              </h2>
              <p className="text-xs text-muted-foreground">{t('affiliate.subtitle')}</p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={hub.affiliate.status === 'active' ? 'success' : 'outline'}>
                {t(`affiliate.status.${hub.affiliate.status}`)}
              </Badge>
              <Badge variant="secondary">
                {hub.affiliate.rateKind === 'percent'
                  ? `${hub.affiliate.rateValue}%`
                  : f.money(hub.affiliate.rateValue, hub.affiliate.currency)}
              </Badge>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5">
            <div className="space-y-0.5">
              <p className="text-xs text-muted-foreground">{t('affiliate.yourCodeLabel')}</p>
              <p className="font-mono text-sm font-semibold text-foreground" data-testid="customer-portal-affiliate-code">
                {hub.affiliate.code}
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                data-testid="customer-portal-copy-affiliate-code"
                onClick={() => void handleCopy(hub.affiliate!.code, 'copiedAffiliateCode')}
              >
                {t('affiliate.copyCode')}
              </Button>
              {hub.affiliate.sharePath && (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  className={PHONE_TARGET}
                  data-testid="customer-portal-copy-affiliate-link"
                  onClick={() => {
                    const p = hub.affiliate!.sharePath!;
                    const fullUrl =
                      typeof window !== 'undefined'
                        ? `${serverOrigin()}${p.startsWith('/') ? p : `/${p}`}`
                        : p;
                    void handleCopy(fullUrl, 'copiedAffiliateLink');
                  }}
                >
                  {t('affiliate.copyLink')}
                </Button>
              )}
              {hub.affiliate.qrPath && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  onClick={() => {
                    const p = hub.affiliate!.qrPath!;
                    const fullUrl =
                      typeof window !== 'undefined'
                        ? `${serverOrigin()}${p.startsWith('/') ? p : `/${p}`}`
                        : p;
                    void handleCopy(fullUrl, 'copiedAffiliateLink');
                  }}
                >
                  {t('affiliate.copyQrLink')}
                </Button>
              )}
            </div>
          </div>

          <dl className="grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
            <div className="rounded-lg border border-border/60 p-2.5">
              <dt className="text-muted-foreground">{t('affiliate.currentMonthOrders', { month: hub.affiliate.currentMonth })}</dt>
              <dd className="font-semibold tabular-nums text-foreground">{f.number(hub.affiliate.currentMonthOrders)}</dd>
            </div>
            <div className="rounded-lg border border-border/60 p-2.5">
              <dt className="text-muted-foreground">{t('affiliate.currentMonthNet')}</dt>
              <dd className="font-semibold tabular-nums text-foreground">
                {f.money(hub.affiliate.currentMonthNet, hub.affiliate.currency)}
              </dd>
            </div>
            <div className="rounded-lg border border-border/60 p-2.5">
              <dt className="text-muted-foreground">{t('affiliate.lifetimeNet')}</dt>
              <dd className="font-semibold tabular-nums text-foreground">
                {f.money(hub.affiliate.lifetimeNetEarned, hub.affiliate.currency)}
              </dd>
            </div>
            <div className="rounded-lg border border-border/60 p-2.5">
              <dt className="text-muted-foreground">{t('affiliate.lifetimeSettled')}</dt>
              <dd className="font-semibold tabular-nums text-foreground">
                {f.money(hub.affiliate.lifetimeSettled, hub.affiliate.currency)}
              </dd>
            </div>
          </dl>

          {hub.affiliate.recentMonths.length > 0 && (
            <div className="space-y-2 border-t border-border/60 pt-3" data-testid="customer-portal-affiliate-months">
              <h3 className="text-xs font-semibold text-foreground">{t('affiliate.recentMonthsHeading')}</h3>
              <ul className="space-y-1.5">
                {hub.affiliate.recentMonths.map((m) => (
                  <li
                    key={m.month}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/60 px-3 py-2 text-xs"
                  >
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-semibold text-foreground">{m.month}</span>
                        <Badge variant={m.settled ? 'success' : 'warning'}>
                          {m.settled ? t('affiliate.settledBadge') : t('affiliate.pendingBadge')}
                        </Badge>
                      </div>
                      <p className="text-muted-foreground tabular-nums">
                        {t('affiliate.monthSummaryLine', {
                          orders: f.number(m.orderCount),
                          accrued: f.money(m.accrued, hub.affiliate!.currency),
                          clawback: f.money(m.clawback, hub.affiliate!.currency),
                        })}
                      </p>
                    </div>
                    <p className="font-semibold tabular-nums text-foreground">
                      {f.money(m.netPayable, hub.affiliate!.currency)}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {hub.referral && showSection('referrals') && (
        <section
          aria-labelledby="portal-referrals-heading"
          className="space-y-3 rounded-xl border border-border bg-card p-4"
          data-testid="customer-portal-referrals-section"
        >
          <div className="space-y-1">
            <h2 id="portal-referrals-heading" className="text-sm font-semibold text-foreground">
              {t('referral.title')}
            </h2>
            <p className="text-xs text-muted-foreground">{t('referral.subtitle')}</p>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/20 px-3 py-2.5">
            <div className="space-y-0.5">
              <p className="text-xs text-muted-foreground">{t('referral.yourCodeLabel')}</p>
              <p className="font-mono text-sm font-semibold text-foreground" data-testid="customer-portal-referral-code">
                {hub.referral.code}
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                data-testid="customer-portal-copy-referral-code"
                onClick={() => void handleCopy(hub.referral!.code, 'copiedReferralCode')}
              >
                {t('referral.copyCode')}
              </Button>
              {hub.referral.sharePath && (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  className={PHONE_TARGET}
                  data-testid="customer-portal-copy-referral-link"
                  onClick={() => {
                    const sharePath = hub.referral!.sharePath!;
                    const fullUrl =
                      typeof window !== 'undefined'
                        ? `${window.location.origin}${sharePath.startsWith('/') ? sharePath : `/${sharePath}`}`
                        : sharePath;
                    void handleCopy(fullUrl, 'copiedReferralLink');
                  }}
                >
                  {t('referral.copyLink')}
                </Button>
              )}
            </div>
          </div>

          <dl className="grid grid-cols-3 gap-2 text-xs">
            <div className="rounded-lg border border-border/60 p-2.5">
              <dt className="text-muted-foreground">{t('referral.successfulLabel')}</dt>
              <dd className="font-semibold tabular-nums text-foreground">
                {f.number(hub.referral.totalSuccessfulReferrals)}
              </dd>
            </div>
            <div className="rounded-lg border border-border/60 p-2.5">
              <dt className="text-muted-foreground">{t('referral.pendingLabel')}</dt>
              <dd className="font-semibold tabular-nums text-foreground">
                {f.number(hub.referral.pendingReferrals)}
              </dd>
            </div>
            <div className="rounded-lg border border-border/60 p-2.5">
              <dt className="text-muted-foreground">{t('referral.monthlyCapLabel')}</dt>
              <dd className="font-semibold tabular-nums text-foreground">
                {`${f.number(hub.referral.rewardsEarnedThisMonth)}/${f.number(hub.referral.monthlyRewardCap)}`}
              </dd>
            </div>
          </dl>

          {hub.referral.earnedVouchers.length > 0 && (
            <div className="space-y-2 border-t border-border/60 pt-3" data-testid="customer-portal-referral-vouchers">
              <h3 className="text-xs font-semibold text-foreground">{t('referral.vouchersHeading')}</h3>
              <ul className="space-y-2">
                {hub.referral.earnedVouchers.map((voucher) => (
                  <li
                    key={voucher.code}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 px-3 py-2 text-xs"
                    data-testid="customer-portal-referral-voucher"
                  >
                    <div className="space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-semibold text-foreground">{voucher.code}</span>
                        <Badge variant={voucher.status === 'available' ? 'success' : 'secondary'}>
                          {t(`referral.voucherStatus.${voucher.status}`)}
                        </Badge>
                      </div>
                      <p className="text-muted-foreground tabular-nums">
                        {voucher.discountKind === 'percent'
                          ? `${voucher.discountValue}%`
                          : f.money(voucher.discountValue, voucher.currency ?? hub.referral?.currency ?? 'VND')}
                        {voucher.expiresAt ? ` · ${t('referral.expiresOn', { date: f.date(voucher.expiresAt) })}` : ''}
                      </p>
                    </div>
                    {voucher.status === 'available' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        aria-label={t('referral.copyVoucherAria', { code: voucher.code })}
                        onClick={() => void handleCopy(voucher.code, 'copiedVoucherCode')}
                      >
                        {t('copy.action')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}

      {showSection('orders') && (hub.orders.length > 0 || section === 'orders') && (
        <section aria-labelledby="portal-orders-heading" className="space-y-3" data-testid="customer-portal-orders-section">
          <h2 id="portal-orders-heading" className="text-sm font-semibold text-foreground">
            {t('sections.orders')}
          </h2>
          {hub.orders.length === 0 ? (
            <p className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">{t('orders.empty')}</p>
          ) : (
            <ul className="space-y-3">
              {hub.orders.map((order) => (
                <OrderHubCard
                  key={`${order.number}-${order.confirmedAt}`}
                  order={order}
                  token={token}
                  onCopy={handleCopy}
                  onFeedbackSubmitted={() => void queryClient.invalidateQueries({ queryKey: ['customer-portal', token] })}
                />
              ))}
            </ul>
          )}
        </section>
      )}

      {showSection('quotes') && (hub.quotes.length > 0 || section === 'quotes') && (
        <section aria-labelledby="portal-quotes-heading" className="space-y-3" data-testid="customer-portal-quotes-section">
          <h2 id="portal-quotes-heading" className="text-sm font-semibold text-foreground">
            {t('sections.quotes')}
          </h2>
          {hub.quotes.length === 0 ? (
            <p className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">{t('quotes.empty')}</p>
          ) : (
            <ul className="space-y-2.5">
              {hub.quotes.map((quote) => (
                <li
                  key={`${quote.number}-r${quote.revision}`}
                  className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-border bg-card p-4"
                  data-testid="customer-portal-quote"
                >
                  <div className="space-y-0.5">
                    <p className="text-sm font-semibold text-foreground">
                      {quote.number}
                      {quote.revision > 1 ? ` · v${quote.revision}` : ''}
                    </p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {t('quotes.validUntil', { date: f.date(quote.validUntil) })}
                      {quote.lineCount > 0 ? ` · ${t('quotes.lineCount', { count: f.number(quote.lineCount) })}` : ''}
                    </p>
                  </div>
                  <div className="text-right space-y-1">
                    <p className="text-sm font-semibold tabular-nums text-foreground">
                      {f.money(quote.total, quote.currency || 'VND')}
                    </p>
                    <div className="flex flex-wrap justify-end gap-1">
                      <Badge
                        variant={
                          quote.status === 'accepted'
                            ? 'success'
                            : quote.status === 'declined'
                              ? 'destructive'
                              : 'secondary'
                        }
                      >
                        {t(`quoteStatus.${quote.status}`)}
                      </Badge>
                      {quote.paymentStatus !== 'unpaid' && (
                        <Badge variant={quote.paymentStatus === 'paid' ? 'success' : 'warning'}>
                          {t(`paymentStatus.${quote.paymentStatus}`)}
                        </Badge>
                      )}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {showSection('retainers') && (hub.retainers.length > 0 || section === 'retainers') && (
        <section aria-labelledby="portal-retainers-heading" className="space-y-3" data-testid="customer-portal-retainers-section">
          <h2 id="portal-retainers-heading" className="text-sm font-semibold text-foreground">
            {t('sections.retainers')}
          </h2>
          {hub.retainers.length === 0 ? (
            <p className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">{t('retainers.empty')}</p>
          ) : (
            <ul className="space-y-2.5">
              {hub.retainers.map((retainer, idx) => (
                <li
                  key={`${retainer.cadence}-${retainer.nextRenewalDate}-${idx}`}
                  className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-border bg-card p-4"
                  data-testid="customer-portal-retainer"
                >
                  <div className="space-y-0.5">
                    <p className="text-sm font-semibold text-foreground">
                      {t('retainers.itemTitle', { index: f.number(idx + 1) })}
                    </p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {t(`retainerCadence.${retainer.cadence}`)} · {t('retainers.nextRenewal', { date: f.date(retainer.nextRenewalDate) })}
                    </p>
                  </div>
                  <div className="text-right space-y-1">
                    <p className="text-sm font-semibold tabular-nums text-foreground">
                      {f.money(retainer.amount, retainer.currency || 'VND')}
                    </p>
                    <Badge variant={retainer.status === 'active' ? 'success' : 'warning'}>
                      {t(`retainerStatus.${retainer.status}`)}
                    </Badge>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {showSection('packages') && (servicePacks.length > 0 || section === 'packages') && (
        <section aria-labelledby="portal-packages-heading" className="space-y-3" data-testid="customer-portal-packages-section">
          <h2 id="portal-packages-heading" className="text-sm font-semibold text-foreground">
            {t('sections.packages')}
          </h2>
          {servicePacks.length === 0 ? (
            <p className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">{t('packages.empty')}</p>
          ) : (
            <ul className="space-y-3">
              {servicePacks.map((pack, idx) => {
                const pct =
                  pack.totalSessions > 0
                    ? Math.min(100, Math.round((pack.remainingSessions / pack.totalSessions) * 100))
                    : 0;
                return (
                  <li
                    key={`${pack.name}-${pack.grantedAt}-${idx}`}
                    className="space-y-3 rounded-xl border border-border bg-card p-4"
                    data-testid="customer-portal-service-pack"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-0.5">
                        <p className="text-sm font-semibold text-foreground">{pack.name}</p>
                        <p className="text-xs text-muted-foreground tabular-nums">
                          {t('packages.remainingOfTotal', {
                            remaining: f.number(pack.remainingSessions),
                            total: f.number(pack.totalSessions),
                          })}
                          {' · '}
                          {pack.expiresAt
                            ? t('packages.expiresOn', { date: f.date(pack.expiresAt) })
                            : t('packages.noExpiry')}
                        </p>
                      </div>
                      <Badge
                        variant={
                          pack.status === 'active'
                            ? 'success'
                            : pack.status === 'exhausted'
                              ? 'warning'
                              : 'outline'
                        }
                      >
                        {t(`packageStatus.${pack.status}`)}
                      </Badge>
                    </div>

                    <div
                      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                      role="progressbar"
                      aria-valuenow={pack.remainingSessions}
                      aria-valuemin={0}
                      aria-valuemax={pack.totalSessions}
                      aria-label={t('packages.progressAria', {
                        name: pack.name,
                        remaining: f.number(pack.remainingSessions),
                        total: f.number(pack.totalSessions),
                      })}
                    >
                      <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
                    </div>

                    {pack.recentHistory.length > 0 && (
                      <div className="space-y-1.5 border-t border-border/60 pt-2.5" data-testid="customer-portal-service-pack-history">
                        <p className="text-xs font-medium text-muted-foreground">{t('packages.recentHistory')}</p>
                        <ul className="space-y-1">
                          {pack.recentHistory.map((entry, hIdx) => (
                            <li
                              key={`${entry.occurredAt}-${entry.entryKind}-${hIdx}`}
                              className="flex flex-wrap items-center justify-between gap-2 text-xs"
                            >
                              <span className="text-muted-foreground tabular-nums">
                                {f.dateTime(entry.occurredAt)} · {t(`packageEntryKind.${entry.entryKind}`)}
                              </span>
                              <span className="font-medium tabular-nums text-foreground">
                                {entry.delta > 0 ? `+${entry.delta}` : String(entry.delta)}{' '}
                                ({t('packages.balanceShort', { balance: f.number(entry.balanceAfter) })})
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {showSection('giftCards') && (giftCards.length > 0 || section === 'giftCards') && (
        <section aria-labelledby="portal-gift-cards-heading" className="space-y-3" data-testid="customer-portal-gift-cards-section">
          <h2 id="portal-gift-cards-heading" className="text-sm font-semibold text-foreground">
            {t('sections.giftCards')}
          </h2>
          {giftCards.length === 0 ? (
            <p className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">{t('giftCards.empty')}</p>
          ) : (
            <ul className="space-y-3">
              {giftCards.map((card, idx) => {
                let pct = 0;
                try {
                  const bal = new Decimal(card.balanceAmount);
                  const init = new Decimal(card.initialAmount);
                  if (init.greaterThan(0) && bal.greaterThan(0)) {
                    pct = Math.max(0, Math.min(100, bal.div(init).mul(100).toDecimalPlaces(0).toNumber()));
                  }
                } catch {
                  pct = 0;
                }
                return (
                  <li
                    key={`${card.code}-${card.issuedAt}-${idx}`}
                    className="space-y-3 rounded-xl border border-border bg-card p-4"
                    data-testid="customer-portal-gift-card"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-sm font-semibold text-foreground">{card.code}</span>
                          <Badge variant="outline">{t(`giftCardKind.${card.kind}`)}</Badge>
                        </div>
                        <p className="text-xs text-muted-foreground tabular-nums">
                          {t('giftCards.remainingOfInitial', {
                            remaining: f.money(card.balanceAmount, card.currency),
                            initial: f.money(card.initialAmount, card.currency),
                          })}
                          {' · '}
                          {card.expiresAt
                            ? t('giftCards.expiresOn', { date: f.date(card.expiresAt) })
                            : t('giftCards.noExpiry')}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge
                          variant={
                            card.status === 'active'
                              ? 'success'
                              : card.status === 'depleted'
                                ? 'warning'
                                : 'outline'
                          }
                        >
                          {t(`giftCardStatus.${card.status}`)}
                        </Badge>
                        {card.status === 'active' && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className={PHONE_TARGET}
                            aria-label={t('giftCards.copyCodeAria', { code: card.code })}
                            onClick={() => void handleCopy(card.code, 'copiedGiftCardCode')}
                          >
                            {t('copy.action')}
                          </Button>
                        )}
                      </div>
                    </div>

                    <div
                      className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
                      role="progressbar"
                      aria-valuenow={pct}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-label={t('giftCards.progressAria', {
                        code: card.code,
                        remaining: f.money(card.balanceAmount, card.currency),
                        initial: f.money(card.initialAmount, card.currency),
                      })}
                    >
                      <div className="h-full rounded-full bg-primary transition-all" style={{ width: `${pct}%` }} />
                    </div>

                    {card.recentHistory.length > 0 && (
                      <div className="space-y-1.5 border-t border-border/60 pt-2.5" data-testid="customer-portal-gift-card-history">
                        <p className="text-xs font-medium text-muted-foreground">{t('giftCards.recentHistory')}</p>
                        <ul className="space-y-1">
                          {card.recentHistory.map((entry, hIdx) => {
                            const isPos = !entry.deltaAmount.startsWith('-');
                            return (
                              <li
                                key={`${entry.occurredAt}-${entry.entryKind}-${hIdx}`}
                                className="flex flex-wrap items-center justify-between gap-2 text-xs"
                              >
                                <span className="text-muted-foreground tabular-nums">
                                  {f.dateTime(entry.occurredAt)} · {t(`giftCardEntryKind.${entry.entryKind}`)}
                                </span>
                                <span className="font-medium tabular-nums text-foreground">
                                  {isPos ? `+${f.money(entry.deltaAmount, card.currency)}` : f.money(entry.deltaAmount, card.currency)}{' '}
                                  ({t('giftCards.balanceShort', { balance: f.money(entry.balanceAfter, card.currency) })})
                                </span>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {showSection('bookings') && (hub.bookings.length > 0 || section === 'bookings') && (
        <section aria-labelledby="portal-bookings-heading" className="space-y-3" data-testid="customer-portal-bookings-section">
          <h2 id="portal-bookings-heading" className="text-sm font-semibold text-foreground">
            {t('sections.bookings')}
          </h2>
          {hub.bookings.length === 0 ? (
            <p className="rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">{t('bookings.empty')}</p>
          ) : (
            <ul className="space-y-2.5">
              {hub.bookings.map((booking, idx) => (
                <li
                  key={`${booking.eventTitle}-${booking.startsAt}-${idx}`}
                  className="space-y-2 rounded-xl border border-border bg-card p-4"
                  data-testid="customer-portal-booking"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-0.5">
                      <p className="text-sm font-semibold text-foreground">{booking.eventTitle}</p>
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {f.dateTime(booking.startsAt)} · {t('bookings.durationMin', { minutes: f.number(booking.durationMin) })}
                      </p>
                    </div>
                    <Badge
                      variant={
                        booking.status === 'confirmed'
                          ? 'success'
                          : booking.status === 'cancelled'
                            ? 'destructive'
                            : 'outline'
                      }
                    >
                      {t(`bookingStatus.${booking.status}`)}
                    </Badge>
                  </div>
                  <InlinePortalCsat
                    token={token}
                    sourceKind="booking"
                    feedback={booking.feedback}
                    onSubmitted={() => void queryClient.invalidateQueries({ queryKey: ['customer-portal', token] })}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </main>
  );
}
