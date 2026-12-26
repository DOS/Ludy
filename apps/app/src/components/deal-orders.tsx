// SPDX-License-Identifier: AGPL-3.0-only
// The customer's decision on a sent quote and the deal's sales orders (#2696, ADR-0050, docs/plan/crm-quotes.md step Q4). A person records that the customer agreed
// (which makes one sales order from the quote as it was sent) or declined; nothing here invoices or moves stock. A person marks each goods line of an order delivered (#2697,
// Q4b). Kế toán's two commands (#2818) are called on a person's click with the order's facts, read fresh from `crm.salesOrders.handoff`: "Lập hóa đơn" makes a draft
// from the lines without a discount, and the stock move follows the click on "Đã giao" or "Hoàn giao" ("Chưa ghi kho" and a retry when it fails, the same key each time so a
// retry never moves stock twice). Both show only when the finance module runs, and the screen never writes a finance table. The core works with AI off; the sales coworker
// may suggest moving the deal, but never records a decision.
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { ENGAGE_WAKE_ROWS_MAX, ORDER_LINE_INVOICE_ORDERS_MAX, QUOTE_ACCEPTED_VIA_MANUAL, RETAINER_LIST_LIMIT_MAX, SALES_ORDER_REASON_MAX, SIGN_BY_SOURCE_MAX, vietnamToday, type QuoteSummary, type RetainerView, type ReviewAskCandidate, type ReviewLinkItem, type SalesOrder, type SalesOrderSettlementItem, type SalesOrderSummary, type SignEnvelopeBySourceItem } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { DateInput } from './date-input.tsx';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { refreshQuoteQueries } from './quote-send.tsx';
import { canDecideQuote, financeModuleInstalled, signEnvelopePollMs, useOrderInvoiceDraft, useSignAppEnabled } from './quote-sign-handoff.tsx';
import { OrderSignHandoff } from './order-sign-handoff.tsx';
import { OrderPaymentPanel } from './order-payment-panel.tsx';
import { OrderShippingPanel } from './order-shipping-card.tsx';
import { OrderZnsPanel } from './order-zns-card.tsx';
import { Empty, ErrorText, Field, MoneyText } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { keyFor, type KeyHolder } from '../lib/ads.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { lineStateOf } from '../lib/order-handoff.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useZaloZnsVisible } from '../lib/zns-visibility.ts';
import { OrderSettlementChip, useOrderSettlements } from './order-settlement-chip.tsx';
import { OrderRetainerTrigger } from './retainer-drawer.tsx';
import { ReviewAskButton } from './review-ask-button.tsx';
import { LoyaltyTierBadge } from './loyalty-badge.tsx';

// Kế toán's commands exist only where its module runs; a business without it sees the order screen as before, with no invoice or stock button.
const financeInstalled = financeModuleInstalled;
export { canDecideQuote };
const errorCode = (e: unknown): string | null => (typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string' ? e.code : null);

const refreshOrderQueries = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
  refreshQuoteQueries();
};

type ManualAcceptedVia = (typeof QUOTE_ACCEPTED_VIA_MANUAL)[number];

// "Khách đã đồng ý": the day the customer said yes (today by default, never later) and how it arrived. The server checks both again and refuses an expired quote.
function AcceptPanel({ quote, onDone }: { quote: QuoteSummary; onDone: () => void }) {
  const t = useTranslations('quotes.decision');
  const [via, setVia] = useState<ManualAcceptedVia | ''>('');
  const [date, setDate] = useState(vietnamToday());
  const accept = useMutation(
    orpc.crm.quotes.accept.mutationOptions({
      onSuccess: () => {
        refreshOrderQueries();
        onDone();
      },
      onError: refreshOrderQueries,
    }),
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    accept.mutate({ quoteId: quote.id, version: quote.version, acceptedOn: date, ...(via ? { acceptedVia: via } : {}) });
  };
  return (
    <form onSubmit={submit} className="w-full space-y-2.5 rounded-lg border border-border bg-muted/20 p-3.5" aria-label={t('acceptTitle')} data-testid="quote-accept">
      <h4 className="text-sm font-medium text-foreground">{t('acceptTitle')}</h4>
      <p className="text-xs text-muted-foreground">{t('acceptHint')}</p>
      <Field label={t('date')}>{(c) => <DateInput {...c} max={vietnamToday()} required value={date} onChange={setDate} />}</Field>
      <Field label={t('via')}>
        {(c) => (
          <NativeSelect {...c} className="w-full" value={via} onChange={(e) => setVia(e.target.value as ManualAcceptedVia | '')}>
            <option value="">{t('viaNone')}</option>
            {QUOTE_ACCEPTED_VIA_MANUAL.map((v) => (
              <option key={v} value={v}>
                {t(`viaOptions.${v}`)}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      {accept.error && <ErrorText>{errorMessage(accept.error)}</ErrorText>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" className={PHONE_TARGET} loading={accept.isPending}>
          {t('acceptYes')}
        </Button>
        <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={onDone}>
          {t('back')}
        </Button>
      </div>
    </form>
  );
}

// "Khách từ chối": an optional reason; the quote stays as it was sent and can be revised.
function DeclinePanel({ quote, onDone }: { quote: QuoteSummary; onDone: () => void }) {
  const t = useTranslations('quotes.decision');
  const [reason, setReason] = useState('');
  const decline = useMutation(
    orpc.crm.quotes.decline.mutationOptions({
      onSuccess: () => {
        refreshOrderQueries();
        onDone();
      },
      onError: refreshOrderQueries,
    }),
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    decline.mutate({ quoteId: quote.id, version: quote.version, ...(reason.trim() ? { reason: reason.trim() } : {}) });
  };
  return (
    <form onSubmit={submit} className="w-full space-y-2.5 rounded-lg border border-border bg-muted/20 p-3.5" aria-label={t('declineTitle')} data-testid="quote-decline">
      <h4 className="text-sm font-medium text-foreground">{t('declineTitle')}</h4>
      <p className="text-xs text-muted-foreground">{t('declineHint')}</p>
      <Field label={t('reason')}>{(c) => <Input {...c} maxLength={SALES_ORDER_REASON_MAX} autoComplete="off" value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
      {decline.error && <ErrorText>{errorMessage(decline.error)}</ErrorText>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" variant="outline" className={PHONE_TARGET} loading={decline.isPending}>
          {t('declineYes')}
        </Button>
        <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={onDone}>
          {t('back')}
        </Button>
      </div>
    </form>
  );
}

// The panel a sent quote's "Ghi nhận khách đồng ý" or "Ghi nhận khách từ chối" opens (#3645: the buttons are in the quote row, the second in its menu). Owners, admins and members only (the server says the same).
export type QuoteDecisionMode = 'accept' | 'decline';

export function QuoteDecisionPanel({ quote, mode, onDone }: { quote: QuoteSummary; mode: QuoteDecisionMode; onDone: () => void }) {
  return mode === 'accept' ? <AcceptPanel quote={quote} onDone={onDone} /> : <DeclinePanel quote={quote} onDone={onDone} />;
}

function CancelPanel({ order, onDone }: { order: SalesOrderSummary; onDone: () => void }) {
  const t = useTranslations('quotes.orders');
  const back = useTranslations('quotes.decision')('back');
  const [reason, setReason] = useState('');
  const cancel = useMutation(
    orpc.crm.salesOrders.cancel.mutationOptions({
      onSuccess: () => {
        refreshOrderQueries();
        onDone();
      },
      onError: refreshOrderQueries,
    }),
  );
  const submit = (e: FormEvent) => {
    e.preventDefault();
    cancel.mutate({ orderId: order.id, version: order.version, reason: reason.trim() });
  };
  return (
    <form onSubmit={submit} className="w-full space-y-2.5 rounded-lg border border-border bg-muted/20 p-3.5" aria-label={t('cancelTitle')} data-testid="order-cancel">
      <h4 className="text-sm font-medium text-foreground">{t('cancelTitle')}</h4>
      <p className="text-xs text-muted-foreground">{t('cancelHint')}</p>
      <Field label={t('cancelReason')}>{(c) => <Input {...c} required maxLength={SALES_ORDER_REASON_MAX} autoComplete="off" value={reason} onChange={(e) => setReason(e.target.value)} />}</Field>
      {cancel.error && <ErrorText>{errorMessage(cancel.error)}</ErrorText>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" variant="outline" className={PHONE_TARGET} loading={cancel.isPending} disabled={reason.trim() === ''}>
          {t('cancelYes')}
        </Button>
        <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={onDone}>
          {back}
        </Button>
      </div>
    </form>
  );
}

// The goods lines of one order and their partial or full deliveries (Q4b #2697, partial delivery & re-delivery #11937). "Đã giao" defaults to the full remaining
// quantity for 1-click full delivery and also accepts a partial positive decimal quantity; "Hoàn giao" reverses a specific delivery batch and frees its quantity for
// re-delivery; a service line has none. Where Kế toán runs, stock-out runs automatically once the full line quantity is delivered (#2818): "Chưa ghi kho" and a retry say
// it did not, and a retry keeps the key so it cannot move stock twice. A stock failure never undoes the delivery; the two are separate commands.
type StockStep = { action: 'deliver' | 'return'; date: string };
const DELIVERY_QTY_PATTERN = /^\d+(?:\.\d{1,6})?$/;

function DeliveryRow({ order, line, canEdit }: { order: SalesOrder; line: SalesOrder['lines'][number]; canEdit: boolean }) {
  const t = useTranslations('quotes.orders.delivery');
  const tList = useTranslations('glossary');
  const { locale } = useLocaleSetting();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const withStock = financeInstalled();
  const lineDeliveries = order.deliveries.filter((d) => d.lineNo === line.lineNo);
  const activeDeliveries = lineDeliveries.filter((d) => !d.reversed);
  const zero = money('0');
  const orderedQty = line.quantity !== null ? money(line.quantity) : zero;
  // Quantities come from the server's totals: `deliveries` lists only the latest batches of a line (#12061).
  // Fall back to summing `lineDeliveries` only during a brief rolling-deploy window where an older kernel omits `deliveryTotals`.
  const hasServerTotals = Array.isArray(order.deliveryTotals);
  const totals = hasServerTotals ? order.deliveryTotals.find((d) => d.lineNo === line.lineNo) : undefined;
  const fallbackDelivered = hasServerTotals ? zero : activeDeliveries.reduce((acc, d) => acc.plus(money(d.quantity)), zero);
  const fallbackRemainingRaw = orderedQty.minus(fallbackDelivered);
  const deliveredQty = hasServerTotals ? money(totals?.deliveredQuantity ?? '0') : fallbackDelivered;
  const remainingQty = hasServerTotals
    ? totals
      ? money(totals.remainingQuantity)
      : orderedQty
    : fallbackRemainingRaw.lessThan(0)
      ? zero
      : fallbackRemainingRaw;
  const reversedQty = hasServerTotals
    ? money(totals?.reversedQuantity ?? '0')
    : lineDeliveries.filter((d) => d.reversed).reduce((acc, d) => acc.plus(money(d.quantity)), zero);
  const deliveryCount = hasServerTotals ? (totals?.deliveryCount ?? 0) : lineDeliveries.length;
  const remainingText = remainingQty.toFixed();
  const deliveredText = deliveredQty.toFixed();
  const orderedText = orderedQty.toFixed();
  const fullyDelivered = orderedQty.greaterThan(0) && remainingQty.lessThanOrEqualTo(0);
  const partiallyDelivered = deliveredQty.greaterThan(0) && remainingQty.greaterThan(0);
  const latestDelivery = lineDeliveries.at(-1);
  const latestActiveDelivery = activeDeliveries.at(-1);
  const allReversed = deliveryCount > 0 && deliveredQty.lessThanOrEqualTo(0);
  const canDeliverMore = canEdit && remainingQty.greaterThan(0);

  const [confirming, setConfirming] = useState(false);
  const [qtyInput, setQtyInput] = useState(remainingText);
  const [qtyError, setQtyError] = useState<string | null>(null);
  const confirmId = useId();
  const confirmTitleId = `${confirmId}-title`;
  const confirmDescId = `${confirmId}-desc`;
  const rowRef = useRef<HTMLLIElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const undoRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  const pendingFocusDeliveryId = useRef<string | null>(null);
  const pendingFocusUndeliverId = useRef<string | null>(null);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.timeline.key() });
  };
  const attempt = useRef<KeyHolder | null>(null);
  const deliverAttempt = useRef<KeyHolder | null>(null);
  const stock = useMutation({
    mutationFn: async (step: StockStep) => {
      const handoff = await client.crm.salesOrders.handoff({ orderId: order.id });
      attempt.current = keyFor(attempt.current, JSON.stringify({ orderId: order.id, lineNo: line.lineNo, ...step }));
      return client.stock.moveFromOrderLine({ handoff, lineNo: line.lineNo, date: step.date, action: step.action, idempotencyKey: attempt.current.key });
    },
    onSuccess: () => {
      attempt.current = null;
      void queryClient.invalidateQueries({ queryKey: orpc.stock.key() });
    },
  });
  const deliver = useMutation(
    orpc.crm.salesOrders.deliver.mutationOptions({
      onSuccess: (done) => {
        deliverAttempt.current = null;
        pendingFocusDeliveryId.current = done.delivery.id;
        pendingFocusUndeliverId.current = null;
        returnFocus.current = false;
        setConfirming(false);
        setQtyError(null);
        refresh();
        const doneRemaining = done.remainingQuantity !== undefined ? money(done.remainingQuantity) : zero;
        if (withStock && doneRemaining.lessThanOrEqualTo(0)) stock.mutate({ action: 'deliver', date: done.delivery.deliveredOn });
      },
      onError: refresh,
    }),
  );
  const undeliver = useMutation(
    orpc.crm.salesOrders.undeliver.mutationOptions({
      onSuccess: (done) => {
        pendingFocusUndeliverId.current = done.delivery.id;
        // Finance move_from_order_line is whole-line only (ADR-0050 A5): auto-return stock only when no active delivered quantity remains,
        // so reversing one batch of a multi-batch line never returns stock for units still with the customer, while reversing the final batch
        // of a previously fully delivered line returns whole-line stock automatically. Whether it was fully delivered is the server's answer, so a reload or
        // another browser between two reversals changes nothing (#12061).
        const shouldReturnStock = done.everFullyDelivered === true && money(done.deliveredQuantity).lessThanOrEqualTo(0);
        refresh();
        if (withStock && shouldReturnStock) stock.mutate({ action: 'return', date: vietnamToday() });
      },
      onError: refresh,
    }),
  );
  const deliveredNowVisible =
    pendingFocusDeliveryId.current !== null && lineDeliveries.some((d) => d.id === pendingFocusDeliveryId.current);
  // Taken back once the refetched order no longer lists the batch as active: it is marked reversed, or left out of a long list.
  const undeliveredNowVisible =
    pendingFocusUndeliverId.current !== null && !lineDeliveries.some((d) => d.id === pendingFocusUndeliverId.current && !d.reversed);
  useEffect(() => {
    const focusIfWithinRow = (target: HTMLElement | null) => {
      const active = document.activeElement;
      if (!active || active === document.body || rowRef.current?.contains(active)) target?.focus();
    };
    if (confirming && canDeliverMore) {
      cancelRef.current?.focus();
    } else if (deliveredNowVisible) {
      returnFocus.current = false;
      if (stock.isPending) {
        // Keep focus anchored on the row while stock.moveFromOrderLine runs: undoRef is disabled until it settles,
        // and browsers ignore focus() on disabled buttons while triggerRef has unmounted.
        focusIfWithinRow(rowRef.current);
      } else {
        pendingFocusDeliveryId.current = null;
        focusIfWithinRow(fullyDelivered ? undoRef.current : (triggerRef.current ?? undoRef.current));
      }
    } else if (pendingFocusDeliveryId.current !== null) {
      // Keep focus anchored inside the row while crm.salesOrders.get refetches the newly recorded delivery.
      focusIfWithinRow(rowRef.current);
    } else if (undeliveredNowVisible) {
      if (stock.isPending) {
        focusIfWithinRow(rowRef.current);
      } else {
        pendingFocusUndeliverId.current = null;
        focusIfWithinRow(triggerRef.current ?? undoRef.current ?? rowRef.current);
      }
    } else if (pendingFocusUndeliverId.current !== null) {
      focusIfWithinRow(rowRef.current);
    } else if (returnFocus.current && canDeliverMore) {
      returnFocus.current = false;
      triggerRef.current?.focus();
    }
  }, [confirming, canDeliverMore, deliveredNowVisible, undeliveredNowVisible, fullyDelivered, stock.isPending]);
  const cancelConfirm = () => {
    if (deliver.isPending) return;
    deliverAttempt.current = null;
    returnFocus.current = true;
    pendingFocusDeliveryId.current = null;
    setQtyError(null);
    deliver.reset();
    setConfirming(false);
  };
  const submitDeliver = () => {
    const trimmed = qtyInput.trim();
    if (!DELIVERY_QTY_PATTERN.test(trimmed)) {
      setQtyError(t('quantityInvalid'));
      return;
    }
    const parsed = money(trimmed);
    if (!parsed.isFinite() || parsed.lessThanOrEqualTo(0)) {
      setQtyError(t('quantityInvalid'));
      return;
    }
    if (parsed.greaterThan(remainingQty)) {
      setQtyError(t('quantityExceedsRemaining', { remaining: remainingText }));
      return;
    }
    setQtyError(null);
    const qtyText = parsed.toFixed();
    deliverAttempt.current = keyFor(deliverAttempt.current, JSON.stringify({ orderId: order.id, lineNo: line.lineNo, quantity: qtyText }));
    deliver.mutate({ orderId: order.id, lineNo: line.lineNo, quantity: qtyText, idempotencyKey: deliverAttempt.current.key });
  };
  // What the stock command last said, or what to ask when nothing was asked in this session (the order does not remember: asking again is safe, the answer is the same).
  // Partial deliveries wait until the full line quantity is delivered before recording a whole-line stock-out; whole-line stock return runs only when all deliveries are reversed.
  const hasReversed = reversedQty.greaterThan(0);
  const wasEverFullyDelivered = hasServerTotals ? totals?.everFullyDelivered === true : orderedQty.greaterThan(0) && reversedQty.greaterThanOrEqualTo(orderedQty);
  const step: StockStep | null = fullyDelivered && latestActiveDelivery !== undefined
    ? { action: 'deliver', date: latestActiveDelivery.deliveredOn }
    : allReversed && wasEverFullyDelivered
      ? { action: 'return', date: vietnamToday() }
      : null;
  // A stock answer counts only for the step the row is at now (another person may have reversed the delivery since), else the row offers the current step.
  const stockCurrent = stock.variables?.action === step?.action;
  const stockOk = stock.isSuccess && stockCurrent;
  const stockReturnedAlready = stock.isError && stockCurrent && errorCode(stock.error) === 'ORDER_LINE_RETURNED';
  const stockAlreadyMovedWithReversal = stockOk && step?.action === 'deliver' && stock.data.status === 'already_moved' && hasReversed;
  const stockAlreadyReturnedManual = stockOk && step?.action === 'return' && stock.data.status === 'already_returned' && reversedQty.greaterThan(orderedQty);
  const stockShown = withStock && canEdit && step !== null && !(stockOk && stock.data.status === 'service');
  const confirmOpen = canDeliverMore && confirming;
  const rowError = (!confirmOpen ? deliver.error : null) ?? undeliver.error;
  return (
    <li
      ref={rowRef}
      tabIndex={-1}
      className="space-y-2 rounded-md border border-border px-3 py-2 text-sm focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
      data-testid="order-delivery-line"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium text-foreground">{t('line', { no: String(line.lineNo), description: line.description })}</p>
          {partiallyDelivered ? (
            <p className="text-xs text-muted-foreground" data-testid="order-delivery-progress">
              {t('progress', { delivered: deliveredText, total: orderedText, remaining: remainingText, unit: line.unit ?? '' }).replace(/\s+/g, ' ').trim()}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">{t('quantity', { quantity: line.quantity ?? '', unit: line.unit ?? '' }).replace(/\s+/g, ' ').trim()}</p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {fullyDelivered && latestActiveDelivery !== undefined ? (
            <Badge variant="success">{t('delivered', { date: formatDate(latestActiveDelivery.deliveredOn, locale) })}</Badge>
          ) : partiallyDelivered ? (
            <Badge variant="warning" data-testid="order-delivery-partial-badge">
              {t('partial', { delivered: deliveredText, total: orderedText })}
            </Badge>
          ) : allReversed && latestDelivery !== undefined ? (
            <Badge variant="outline">{t('reversed', { date: formatDate(latestDelivery.deliveredOn, locale) })}</Badge>
          ) : (
            <Badge variant="outline">{t('notDelivered')}</Badge>
          )}
          {canDeliverMore && (
            <Button
              ref={triggerRef}
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 min-w-11"
              loading={deliver.isPending}
              aria-label={
                partiallyDelivered
                  ? t('markMoreOf', { no: String(line.lineNo), description: line.description })
                  : t('markOf', { no: String(line.lineNo), description: line.description })
              }
              aria-expanded={confirmOpen}
              aria-controls={confirmOpen ? confirmId : undefined}
              onClick={() => {
                if (confirming) {
                  cancelConfirm();
                  return;
                }
                pendingFocusDeliveryId.current = null;
                pendingFocusUndeliverId.current = null;
                deliverAttempt.current = null;
                deliver.reset();
                setQtyInput(remainingText);
                setQtyError(null);
                setConfirming(true);
              }}
              onKeyDown={(e) => {
                if (confirming && e.key === 'Escape' && !deliver.isPending) {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelConfirm();
                }
              }}
              data-testid="order-delivery-mark"
            >
              {partiallyDelivered ? t('markMore') : t('mark')}
            </Button>
          )}
        </div>
      </div>
      {lineDeliveries.length > 0 && (
        <ul className="space-y-1 border-t border-border/60 pt-2" aria-label={t('batchesLabel', { no: String(line.lineNo) })} data-testid="order-delivery-batches">
          {lineDeliveries.map((batch) => {
            const batchDate = formatDate(batch.deliveredOn, locale);
            const batchQtyText = money(batch.quantity).toFixed();
            const isLatestActive = !batch.reversed && batch.id === latestActiveDelivery?.id;
            return (
              <li
                key={batch.id}
                className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"
                data-testid="order-delivery-batch"
                data-reversed={batch.reversed ? 'true' : 'false'}
              >
                <span className="min-w-0">
                  {t('batchSummary', { quantity: batchQtyText, unit: line.unit ?? '', date: batchDate }).replace(/\s+/g, ' ').trim()}
                </span>
                <div className="flex flex-wrap items-center gap-1">
                  {batch.reversed ? (
                    <Badge variant="outline">{t('batchReversed')}</Badge>
                  ) : (
                    canEdit && (
                      <Button
                        ref={isLatestActive ? undoRef : undefined}
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11 min-w-11"
                        loading={undeliver.isPending && undeliver.variables?.deliveryId === batch.id}
                        disabled={stock.isPending || undeliver.isPending}
                        aria-label={
                          activeDeliveries.length === 1
                            ? t('takeBackOf', { no: String(line.lineNo), description: line.description })
                            : t('takeBackBatchOf', {
                                no: String(line.lineNo),
                                description: line.description,
                                quantity: batchQtyText,
                                date: batchDate,
                              })
                        }
                        onClick={() => undeliver.mutate({ orderId: order.id, lineNo: line.lineNo, deliveryId: batch.id })}
                        data-testid="order-delivery-undo"
                      >
                        {t('takeBack')}
                      </Button>
                    )
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {deliveryCount > lineDeliveries.length && (
        <p className="text-xs text-muted-foreground" data-testid="order-delivery-batches-shown">
          {t('batchesLabel', { no: String(line.lineNo) })}: {tList('filteredCount', { shown: String(lineDeliveries.length), total: String(deliveryCount) })}
        </p>
      )}
      {confirmOpen && (
        <div
          id={confirmId}
          role="alertdialog"
          tabIndex={-1}
          aria-labelledby={confirmTitleId}
          aria-describedby={confirmDescId}
          className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs"
          data-testid="order-delivery-confirm"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !deliver.isPending) {
              e.preventDefault();
              e.stopPropagation();
              cancelConfirm();
            }
          }}
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="warning">{t('confirmBadge')}</Badge>
            <h5 id={confirmTitleId} className="text-sm font-medium text-foreground">
              {t('confirmTitle', { no: String(line.lineNo), description: line.description })}
            </h5>
          </div>
          <div id={confirmDescId} className="space-y-1 text-xs text-foreground">
            <p>{withStock ? t('confirmBodyWithStock') : t('confirmBody')}</p>
            <p className="text-muted-foreground">{t('confirmPartialHint')}</p>
          </div>
          <Field label={t('quantityInputLabel', { remaining: remainingText, unit: line.unit ?? '' }).replace(/\s+/g, ' ').trim()}>
            {(c) => (
              <Input
                {...c}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                className="min-h-11 bg-background"
                value={qtyInput}
                onChange={(e) => {
                  setQtyInput(e.target.value);
                  setQtyError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !deliver.isPending) {
                    e.preventDefault();
                    submitDeliver();
                  }
                }}
                data-testid="order-delivery-quantity-input"
              />
            )}
          </Field>
          {qtyError && <ErrorText>{qtyError}</ErrorText>}
          {deliver.error && <ErrorText>{errorMessage(deliver.error)}</ErrorText>}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="default"
              className="min-h-11 min-w-11"
              loading={deliver.isPending}
              onClick={submitDeliver}
              data-testid="order-delivery-confirm-submit"
            >
              {t('confirmSubmit')}
            </Button>
            <Button
              ref={cancelRef}
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 min-w-11"
              disabled={deliver.isPending}
              onClick={cancelConfirm}
              data-testid="order-delivery-confirm-cancel"
            >
              {t('confirmCancel')}
            </Button>
          </div>
        </div>
      )}
      {withStock && canEdit && partiallyDelivered && !stockShown && !hasReversed && (
        <p className="text-xs text-muted-foreground" data-testid="order-delivery-stock-partial">
          {t('stockWaitFull')}
        </p>
      )}
      {withStock && canEdit && partiallyDelivered && !stockShown && hasReversed && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="order-delivery-stock-partial-undo">
          <span>{t('stockPartialUndoManual')}</span>
          <Link to="/$slug/stock" params={{ slug }} className="inline-flex min-h-11 items-center text-link hover:underline" data-testid="order-delivery-stock-open">
            {t('openStock')}
          </Link>
        </div>
      )}
      {stockShown && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="order-delivery-stock">
          {stock.isPending ? (
            <span>{t('stockWriting')}</span>
          ) : stockAlreadyMovedWithReversal ? (
            <span data-testid="order-delivery-stock-already-moved">{t('stockAlreadyMovedCheck')}</span>
          ) : stockAlreadyReturnedManual ? (
            <span data-testid="order-delivery-stock-already-returned">{t('stockAlreadyReturnedManual')}</span>
          ) : stockOk ? (
            <span>{stock.variables.action === 'return' ? t('stockReturned') : t('stockDone')}</span>
          ) : stockReturnedAlready ? (
            <span data-testid="order-delivery-stock-returned-manual">{t('stockReturnedManual')}</span>
          ) : (
            <span>{stock.isError && stockCurrent ? t('stockPending') : t('stockUnknown')}</span>
          )}
          {canEdit && !stock.isPending && !stockOk && !stockReturnedAlready && (
            <Button type="button" size="sm" variant="outline" className="min-h-11 min-w-11" onClick={() => stock.mutate(stockCurrent && stock.variables ? stock.variables : step)} data-testid="order-delivery-stock-retry">
              {stock.isError && stockCurrent ? t('stockRetry') : step.action === 'return' ? t('stockRecordReturn') : t('stockRecord')}
            </Button>
          )}
          {(stockReturnedAlready || stockAlreadyMovedWithReversal || stockAlreadyReturnedManual) && (
            <Link to="/$slug/stock" params={{ slug }} className="inline-flex min-h-11 items-center text-link hover:underline" data-testid="order-delivery-stock-open">
              {t('openStock')}
            </Link>
          )}
          {stock.isError && errorCode(stock.error) === 'STOCK_ORDER_LINE_NO_ITEM' && (
            <Link to="/$slug/stock" params={{ slug }} className="inline-flex min-h-11 items-center text-link hover:underline" data-testid="order-delivery-stock-teach">
              {t('stockTeach')}
            </Link>
          )}
        </div>
      )}
      {stock.isError && !stockReturnedAlready && <ErrorText>{errorMessage(stock.error)}</ErrorText>}
      {rowError && <ErrorText>{errorMessage(rowError)}</ErrorText>}
    </li>
  );
}

export function DeliveryPanel({ orderId, canEdit }: { orderId: string; canEdit: boolean }) {
  const t = useTranslations('quotes.orders.delivery');
  const order = useQuery(orpc.crm.salesOrders.get.queryOptions({ input: { orderId } }));
  const goods = order.data?.lines.filter((l) => l.kind === 'item') ?? [];
  return (
    <section className="w-full space-y-2 rounded-md border border-border p-3" aria-label={t('title')} data-testid="order-delivery">
      <h4 className="text-sm font-medium text-foreground">{t('title')}</h4>
      <p className="text-xs text-muted-foreground">{t('hint')}</p>
      {order.error ? (
        <ErrorText>{errorMessage(order.error)}</ErrorText>
      ) : order.data && goods.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('noGoods')}</p>
      ) : (
        <ul className="space-y-2">
          {order.data &&
            goods.map((l) => (
              <DeliveryRow key={l.lineNo} order={order.data} line={l} canEdit={canEdit} />
            ))}
        </ul>
      )}
    </section>
  );
}

// "Lập hóa đơn" (#2818): Kế toán makes a draft from the order's lines. A line with a discount is not invoiced yet (the draft takes a price after the discount), so those
// lines are left out and named; the click sends the rest, read fresh from the order, and a retry of the same call keeps its key. The draft is Kế toán's: a link opens its list.
// `held` is what Kế toán says each line is on (#3477): a hint that names the lines still open and hides the button when none is; the server still refuses a line twice.
function useInvoiceDraft(order: SalesOrderSummary, enabled: boolean, held: ReadonlyMap<number, 'draft' | 'issued'> | undefined) {
  return useOrderInvoiceDraft(order.id, enabled, held);
}

function InvoiceNote({ orderId, draft }: { orderId: string; draft: ReturnType<typeof useInvoiceDraft> }) {
  const t = useTranslations('quotes.orders');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const { invoice, skipped, allSkipped, open, partial } = draft;
  return (
    <p id={`order-invoice-note-${orderId}`} className="w-full space-y-1 text-xs text-muted-foreground">
      <span className="block">{t('invoiceHint')}</span>
      {partial && open.length > 0 && (
        <span className="block" data-testid="order-invoice-open-lines">
          {t('invoiceOpenLines', { lines: open.join(', ') })}
        </span>
      )}
      {allSkipped ? <span className="block">{t('invoiceAllDiscounted')}</span> : skipped.length > 0 ? <span className="block">{t('invoiceDiscounted', { lines: skipped.join(', ') })}</span> : null}
      {invoice.isSuccess && (
        <span className="block" data-testid="order-invoice-done">
          {t('invoiceDone')} {invoice.data.skipped.length > 0 ? `${t('invoiceDiscounted', { lines: invoice.data.skipped.join(', ') })} ` : ''}
          <Link to="/$slug/sales-invoices" params={{ slug }} className="text-link hover:underline">
            {t('invoiceOpen')}
          </Link>
        </span>
      )}
      {invoice.error && <ErrorText>{errorMessage(invoice.error)}</ErrorText>}
    </p>
  );
}

// The goods lines of a confirmed order and what Kế toán holds on each: "Chưa lập hóa đơn", "Đã lập nháp" or "Đã phát hành" (#3477, plan crm-quotes.md 6.2). Read from the drafts
// that name the order, never stored on it; shown only where the finance module runs. A line with no draft reads "none".
function InvoiceLines({ orderId, held }: { orderId: string; held: ReadonlyMap<number, 'draft' | 'issued'> | undefined }) {
  const t = useTranslations('quotes.orders');
  const order = useQuery(orpc.crm.salesOrders.get.queryOptions({ input: { orderId } }));
  const goods = order.data?.lines.filter((l) => l.kind === 'item') ?? [];
  if (goods.length === 0) return null;
  return (
    <ul className="w-full space-y-1" aria-label={t('invoiceLines')} data-testid="order-invoice-lines">
      {goods.map((l) => {
        const state = lineStateOf(held, l.lineNo);
        return (
          <li key={l.lineNo} className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground" data-testid="order-invoice-line" data-state={state}>
            <span className="min-w-0">{t('invoiceLine', { no: String(l.lineNo), description: l.description })}</span>
            <Badge variant={state === 'issued' ? 'success' : state === 'draft' ? 'warning' : 'outline'}>{t(`invoiceState.${state}`)}</Badge>
          </li>
        );
      })}
    </ul>
  );
}

type OrderActivePanel = 'invoice' | 'payment' | 'delivery' | 'shipping' | 'zns' | 'cancel' | null;

function OrderRow({
  order,
  canEdit,
  fallbackCurrency = 'VND',
  held,
  settlement,
  signEnabled,
  canHandOffOrderSign,
  signEnvelope,
  signEnvelopeLoading,
  acceptedQuoteEnvelope,
  reviewAsk,
  reviewLinks,
  znsVisible,
  retainer,
}: {
  order: SalesOrderSummary;
  canEdit: boolean;
  fallbackCurrency?: string | undefined;
  held: ReadonlyMap<number, 'draft' | 'issued'> | undefined;
  settlement: SalesOrderSettlementItem | null;
  signEnabled: boolean;
  canHandOffOrderSign: boolean;
  signEnvelope: SignEnvelopeBySourceItem | null;
  signEnvelopeLoading: boolean;
  acceptedQuoteEnvelope: SignEnvelopeBySourceItem | null;
  reviewAsk: ReviewAskCandidate | null;
  reviewLinks: readonly ReviewLinkItem[];
  znsVisible: boolean;
  retainer: RetainerView | null;
}) {
  const t = useTranslations('quotes.orders');
  const { locale } = useLocaleSetting();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const confirmed = order.status === 'confirmed';
  const pendingConfirmation = order.status === 'pending_confirmation';
  const activeOrder = confirmed || pendingConfirmation;
  const withFinance = financeInstalled();
  const hasInvoiceTab = confirmed && withFinance && (canEdit || held !== undefined);
  // Single mutually exclusive panel per order card: opening any operational panel closes the others (#10656).
  // Defaults to the invoice panel when Finance is enabled so per-line invoice state and "Lập hóa đơn" remain immediately visible.
  const [activePanel, setActivePanel] = useState<OrderActivePanel>(confirmed && withFinance ? 'invoice' : null);
  const draft = useInvoiceDraft(order, confirmed && withFinance && canEdit, held);
  const confirmOrder = useMutation(
    orpc.crm.salesOrders.confirm.mutationOptions({
      onSuccess: () => refreshOrderQueries(),
      onError: () => refreshOrderQueries(),
    }),
  );
  // UI hint aligned with the server-side cancel guard (#8198, closing ADR-0050 A7): crm.sales_order.cancel also refuses
  // orders with drafted or issued e-invoice lines (ORDER_HAS_INVOICE_DRAFT / ORDER_INVOICED) while Finance is enabled.
  const cancelBlocked = withFinance && held !== undefined && held.size > 0;
  const acceptedViaEsign = order.acceptedVia === 'esign' || Boolean(order.acceptedEnvelopeId);
  const matchingQuoteCert =
    acceptedQuoteEnvelope && order.acceptedEnvelopeId && acceptedQuoteEnvelope.envelopeId === order.acceptedEnvelopeId
      ? acceptedQuoteEnvelope.certificateCode
      : null;
  const togglePanel = (panel: Exclude<OrderActivePanel, null>) => {
    setActivePanel((current) => (current === panel ? null : panel));
  };
  const showInvoicePanel = activePanel === 'invoice' && hasInvoiceTab;
  const showPaymentPanel = activePanel === 'payment';
  const showDeliveryPanel = activePanel === 'delivery' && confirmed;
  const showShippingPanel = activePanel === 'shipping' && confirmed;
  const showZnsPanel = znsVisible && activePanel === 'zns' && confirmed;
  const showCancelPanel = activePanel === 'cancel' && activeOrder && canEdit && !cancelBlocked;
  return (
    <li className="space-y-3 rounded-xl border border-border bg-card p-3.5 text-sm" data-testid="order-row">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-foreground">{order.number}</span>
            <Badge variant={confirmed ? 'success' : pendingConfirmation ? 'warning' : 'destructive'}>
              {t(`status.${order.status}`)}
            </Badge>
            {!order.quoteNumber && order.sourceChannel && (
              <Badge variant="outline" data-testid="order-source-channel">
                {t(`sourceChannel.${order.sourceChannel}`)}
              </Badge>
            )}
            {order.partyLoyalty && (
              <LoyaltyTierBadge loyalty={order.partyLoyalty} testId={`order-row-loyalty-${order.id}`} />
            )}
            {activeOrder && order.paymentStatus === 'paid' && (
              <Badge variant="success" data-testid="order-row-payment-paid">
                {t('paymentLink.paidBadge')}
              </Badge>
            )}
            {activeOrder && order.paymentStatus === 'proposed' && (
              <Badge variant="warning" data-testid="order-row-payment-proposed">
                {t('paymentLink.proposedBadge')}
              </Badge>
            )}
            {confirmed && settlement && <OrderSettlementChip settlement={settlement} />}
          </div>
          <p className="text-xs text-muted-foreground">
            {t('dateAndLines', { date: formatDate(order.orderDate, locale), count: String(order.lineCount) })}
          </p>
          {order.quoteNumber && <p className="text-xs text-muted-foreground">{t('fromQuote', { quote: order.quoteNumber })}</p>}
          {acceptedViaEsign && (
            <p className="text-xs text-muted-foreground" data-testid="order-accepted-esign">
              {signEnabled && order.acceptedEnvelopeId ? (
                <>
                  {t('acceptedViaEsign')}{' '}
                  <Link
                    to="/$slug/sign/envelopes/$id"
                    params={{ slug, id: order.acceptedEnvelopeId }}
                    className="inline-flex min-h-11 md:min-h-0 items-center text-link underline underline-offset-2 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                    data-testid="order-accepted-esign-link"
                  >
                    {matchingQuoteCert ? t('acceptedViaEsignCert', { code: matchingQuoteCert }) : t('acceptedViaEsignEnvelope')}
                  </Link>
                </>
              ) : (
                t('acceptedViaEsign')
              )}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          <MoneyText className="text-sm font-semibold text-foreground" data-testid="order-row-total">
            {formatMoney(order.total, locale, order.currency ?? fallbackCurrency)}
          </MoneyText>
          <div className="flex flex-wrap items-center gap-1.5">
            {confirmed && canEdit && reviewAsk && reviewLinks.length > 0 && (
              <ReviewAskButton
                slug={slug}
                conversationId={reviewAsk.conversationId}
                reviewLinks={reviewLinks}
                draftForUrl={(url) => t('reviewAskDraft', { url })}
                label={t('reviewAsk')}
                ariaLabel={t('reviewAskOf', { number: order.number })}
                locationLabel={t('reviewAskLocation')}
                handoffError={t('reviewAskHandoffError')}
                testId="order-review-ask"
              />
            )}
            {confirmed && (
              <OrderRetainerTrigger
                orderId={order.id}
                orderNumber={order.number}
                orderSubtotal={order.subtotal}
                orderCurrency={order.currency ?? fallbackCurrency}
                retainer={retainer}
                canEdit={canEdit}
              />
            )}
            {confirmed && (
              <OrderSignHandoff
                order={order}
                canEdit={canEdit}
                signEnabled={canHandOffOrderSign}
                envelope={signEnvelope}
                envelopeLoading={signEnvelopeLoading}
              />
            )}
            {pendingConfirmation && canEdit && (
              <Button
                type="button"
                size="sm"
                variant="default"
                className={PHONE_TARGET}
                loading={confirmOrder.isPending}
                onClick={() => confirmOrder.mutate({ orderId: order.id, version: order.version })}
                data-testid="order-confirm-btn"
              >
                {t('confirmOrder')}
              </Button>
            )}
            {activeOrder && canEdit && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={cancelBlocked}
                aria-describedby={cancelBlocked ? `order-cancel-blocked-${order.id}` : undefined}
                onClick={() => togglePanel('cancel')}
                aria-expanded={showCancelPanel}
                data-testid="order-cancel-open"
              >
                {t('cancelOrder')}
              </Button>
            )}
          </div>
          {confirmOrder.error && <ErrorText>{errorMessage(confirmOrder.error)}</ErrorText>}
        </div>
      </div>

      <div
        className="flex flex-wrap items-center gap-1.5 border-t border-border/70 pt-2.5"
        role="group"
        aria-label={t('tabsLabel', { number: order.number })}
        data-testid="order-panel-tabs"
      >
        {hasInvoiceTab && (
          <Button
            type="button"
            size="sm"
            variant={showInvoicePanel ? 'secondary' : 'outline'}
            className={PHONE_TARGET}
            onClick={() => togglePanel('invoice')}
            aria-expanded={showInvoicePanel}
            data-testid="order-invoice-tab"
          >
            {t('invoiceTab')}
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          variant={showPaymentPanel ? 'secondary' : 'outline'}
          className={PHONE_TARGET}
          onClick={() => togglePanel('payment')}
          aria-expanded={showPaymentPanel}
          data-testid="order-payment-open"
        >
          {t('paymentLink.open')}
        </Button>
        {confirmed && (
          <>
            <Button
              type="button"
              size="sm"
              variant={showDeliveryPanel ? 'secondary' : 'outline'}
              className={PHONE_TARGET}
              onClick={() => togglePanel('delivery')}
              aria-expanded={showDeliveryPanel}
              data-testid="order-delivery-open"
            >
              {t('delivery.open')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={showShippingPanel ? 'secondary' : 'outline'}
              className={PHONE_TARGET}
              onClick={() => togglePanel('shipping')}
              aria-expanded={showShippingPanel}
              data-testid="order-shipping-open"
            >
              {t('shipping.open')}
            </Button>
            {znsVisible && (
              <Button
                type="button"
                size="sm"
                variant={showZnsPanel ? 'secondary' : 'outline'}
                className={PHONE_TARGET}
                onClick={() => togglePanel('zns')}
                aria-expanded={showZnsPanel}
                data-testid="order-zns-open"
              >
                {t('zns.open')}
              </Button>
            )}
          </>
        )}
      </div>

      {confirmed && canEdit && cancelBlocked && (
        <p id={`order-cancel-blocked-${order.id}`} className="w-full text-xs text-muted-foreground" data-testid="order-cancel-blocked">
          {t('cancelBlocked')}
        </p>
      )}

      {showInvoicePanel && (
        <section
          className="w-full space-y-2.5 rounded-lg border border-border bg-muted/20 p-3.5"
          aria-label={t('invoicePanelTitle')}
          data-testid="order-invoice-panel"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-sm font-medium text-foreground">{t('invoicePanelTitle')}</h4>
            {canEdit && !draft.hidden && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={draft.invoice.isPending}
                disabled={draft.allSkipped}
                aria-describedby={`order-invoice-note-${order.id}`}
                onClick={() => draft.invoice.mutate()}
                data-testid="order-invoice"
              >
                {t('invoice')}
              </Button>
            )}
          </div>
          {/* Not shown while Kế toán's answer is not known (or failed): "Chưa lập hóa đơn" must not be said on a guess. */}
          {held !== undefined && <InvoiceLines orderId={order.id} held={held} />}
          {canEdit && <InvoiceNote orderId={order.id} draft={draft} />}
        </section>
      )}
      {showPaymentPanel && (
        <OrderPaymentPanel
          orderId={order.id}
          orderNumber={order.number}
          orderStatus={order.status}
          version={order.version}
          canEdit={canEdit}
          conversationId={order.conversationId ?? null}
        />
      )}
      {showDeliveryPanel && <DeliveryPanel orderId={order.id} canEdit={canEdit} />}
      {showShippingPanel && <OrderShippingPanel orderId={order.id} orderNumber={order.number} canEdit={canEdit} />}
      {showZnsPanel && <OrderZnsPanel orderId={order.id} orderNumber={order.number} canEdit={canEdit} />}
      {showCancelPanel && <CancelPanel order={order} onDone={() => setActivePanel(null)} />}
    </li>
  );
}

// The deal's sales orders, newest first, under its quotes.
export function DealOrders({
  dealId,
  canEdit,
  fallbackCurrency,
  quoteEnvelopesByQuoteId,
}: {
  dealId: string;
  canEdit: boolean;
  fallbackCurrency?: string | undefined;
  quoteEnvelopesByQuoteId?: ReadonlyMap<string, SignEnvelopeBySourceItem> | undefined;
}) {
  const t = useTranslations('quotes.orders');
  const org = useQuery(orpc.org.get.queryOptions());
  const defaultCurrency = fallbackCurrency ?? org.data?.baseCurrency ?? 'VND';
  const signEnabled = useSignAppEnabled(true);
  const znsVisible = useZaloZnsVisible();
  const orders = useQuery(orpc.crm.salesOrders.byDeal.queryOptions({ input: { dealId } }));
  // What Kế toán holds on the lines of the deal's confirmed orders: one read for all of them, only where its module runs. A failed read leaves the screen as it was.
  const confirmedIds = (orders.data ?? []).filter((o) => o.status === 'confirmed').map((o) => o.id).slice(0, ORDER_LINE_INVOICE_ORDERS_MAX);
  const settlementOrderIds = (orders.data ?? []).filter((o) => o.status === 'confirmed').map((o) => o.id);
  const settlements = useOrderSettlements(settlementOrderIds);
  const states = useQuery({
    ...orpc.einvoice.drafts.orderLines.queryOptions({ input: { orderIds: confirmedIds } }),
    enabled: confirmedIds.length > 0 && financeInstalled(),
    retry: false,
  });
  const signOrderChunks = signEnabled && confirmedIds.length > 0 ? [confirmedIds] : [];
  const signEnvelopeQueries = useQueries({
    queries: signOrderChunks.map((sourceIds) => ({
      ...orpc.sign.envelope.by_source.queryOptions({
        input: { sourceKind: 'crm_order', sourceIds },
      }),
      retry: false,
      refetchInterval: (query: { state: { data: { items: SignEnvelopeBySourceItem[] } | undefined } }) =>
        signEnabled ? signEnvelopePollMs(query.state.data?.items) : false,
    })),
  });
  const signEnvelopes = signEnvelopeQueries[0];
  const signByOrderId = new Map((signEnvelopes?.data?.items ?? []).map((item) => [item.sourceId, item] as const));
  const acceptedQuoteIds =
    quoteEnvelopesByQuoteId === undefined && signEnabled
      ? [...new Set((orders.data ?? []).flatMap((o) => (o.acceptedEnvelopeId && o.quoteId ? [o.quoteId] : [])))]
      : [];
  const acceptedQuoteChunks: string[][] = [];
  for (let i = 0; i < acceptedQuoteIds.length; i += SIGN_BY_SOURCE_MAX) {
    acceptedQuoteChunks.push(acceptedQuoteIds.slice(i, i + SIGN_BY_SOURCE_MAX));
  }
  const acceptedQuoteEnvelopeQueries = useQueries({
    queries: acceptedQuoteChunks.map((sourceIds) => ({
      ...orpc.sign.envelope.by_source.queryOptions({
        input: { sourceKind: 'crm_quote', sourceIds },
      }),
      retry: false,
    })),
  });
  const resolvedQuoteEnvelopeMap = new Map<string, SignEnvelopeBySourceItem>(quoteEnvelopesByQuoteId ?? []);
  for (const q of acceptedQuoteEnvelopeQueries) {
    for (const item of q.data?.items ?? []) {
      resolvedQuoteEnvelopeMap.set(item.sourceId, item);
    }
  }
  const asked = new Set(confirmedIds);
  const heldOf = (orderId: string): ReadonlyMap<number, 'draft' | 'issued'> | undefined => {
    // An order that was not asked (beyond the read's 50) is unknown, never "no draft".
    if (!states.data || !asked.has(orderId)) return undefined;
    return new Map((states.data.orders.find((x) => x.orderId === orderId)?.lines ?? []).map((l) => [l.lineNo, l.state] as const));
  };
  const signLoading = signEnabled && confirmedIds.length > 0 && Boolean(signEnvelopes?.isPending || signEnvelopes?.isError);
  const reviewOrderIds = (orders.data ?? []).filter((o) => o.status === 'confirmed').map((o) => o.id).slice(0, ENGAGE_WAKE_ROWS_MAX);
  const reviewAsks = useQuery({
    ...orpc.crm.reviewAsks.list.queryOptions({ input: { source: 'order', sourceIds: reviewOrderIds } }),
    enabled: canEdit && reviewOrderIds.length > 0,
    retry: false,
  });
  const reviewAskByOrderId = new Map((reviewAsks.data?.items ?? []).filter((r) => r.source === 'order').map((r) => [r.sourceId, r] as const));
  const reviewLinks = reviewAsks.data?.reviewLinks ?? [];
  const retainerOrderIds = confirmedIds.slice(0, RETAINER_LIST_LIMIT_MAX);
  const retainersQuery = useQuery({
    ...orpc.crm.retainers.list.queryOptions({ input: { sourceOrderIds: retainerOrderIds, limit: RETAINER_LIST_LIMIT_MAX } }),
    enabled: retainerOrderIds.length > 0,
    retry: false,
  });
  const retainerByOrderId = new Map<string, RetainerView>();
  for (const r of retainersQuery.data?.retainers ?? []) {
    if (r.sourceOrderId && !retainerByOrderId.has(r.sourceOrderId)) {
      retainerByOrderId.set(r.sourceOrderId, r);
    }
  }
  return (
    <section className="space-y-3" aria-label={t('title')} data-testid="deal-orders">
      <div className="flex flex-wrap items-center gap-2">
        <h4 className="text-sm font-semibold text-foreground">{t('title')}</h4>
        {orders.data && orders.data.length > 0 && (
          <Badge variant="outline" className="tabular-nums">
            {orders.data.length}
          </Badge>
        )}
      </div>
      {orders.error ? (
        <ErrorText>{errorMessage(orders.error)}</ErrorText>
      ) : orders.data?.length === 0 ? (
        <Empty compact title={t('empty')} />
      ) : (
        <ul className="space-y-2.5">
          {orders.data?.map((o) => (
            <OrderRow
              key={o.id}
              order={o}
              canEdit={canEdit}
              fallbackCurrency={defaultCurrency}
              held={heldOf(o.id)}
              settlement={settlements.itemsByOrderId.get(o.id) ?? null}
              signEnabled={signEnabled}
              canHandOffOrderSign={signEnabled && asked.has(o.id)}
              signEnvelope={asked.has(o.id) ? (signByOrderId.get(o.id) ?? null) : null}
              signEnvelopeLoading={asked.has(o.id) ? signLoading : true}
              acceptedQuoteEnvelope={o.quoteId ? (resolvedQuoteEnvelopeMap.get(o.quoteId) ?? null) : null}
              reviewAsk={reviewAskByOrderId.get(o.id) ?? null}
              reviewLinks={reviewLinks}
              znsVisible={znsVisible}
              retainer={retainerByOrderId.get(o.id) ?? null}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

