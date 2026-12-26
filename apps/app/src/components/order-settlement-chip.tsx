// SPDX-License-Identifier: AGPL-3.0-only
// Payment settlement status chips for CRM Deals and CS Inbox (Wave 1B-4, Refs #9093, #9223):
// - Composes CRM order IDs with `finance.sales_order.settlement` purely in the browser, gated on `finance` module enabled.
// - Hides silently on `not_invoiced`, `SIGNAL_PARTIAL_VIEW_CODE`, permission denials, or missing finance access with zero amount leakage.
// - Surfaces estimate indicators (`estimated` / undated receivable balances) in both badge note and `<InfoPopover>`.
// - Reuses `finance.payment_reminder.draft` (and optional `wording` polish) in CS Inbox for unpaid/overdue orders, keeping sending a person click.
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  SALES_ORDER_SETTLEMENT_ORDERS_MAX,
  SIGNAL_PARTIAL_VIEW_CODE,
  vietnamToday,
  type ConversationKind,
  type PaymentReminderDraft,
  type PaymentReminderWording,
  type ReminderChannel,
  type SalesOrderSettlementItem,
  type SalesOrderSummary,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { REPLY_INSERT_EVENT, type ReplyInsert } from './quote-send.tsx';
import { ErrorText } from './ui.tsx';
import type { Locale } from '../i18n/locale.ts';
import { normalizeOrgCurrency, useOrgCurrency } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { copyText } from '../lib/document-request-link.ts';
import { isModuleOff } from '../lib/errors.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { installedModules } from '../lib/org-modules.ts';
import { canInsertQuoteLink } from '../lib/quote-reply.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../lib/stream-hook.ts';
import { toast } from '../lib/toast.ts';

const DAY_MS = 86_400_000;
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const ZERO_DECIMAL = new Decimal(0);

function resolveSettlementCurrency(explicit: string | null | undefined, fallback: string): string {
  const trimmed = explicit?.trim().toUpperCase();
  if (trimmed && ISO_CURRENCY_RE.test(trimmed)) return trimmed;
  return normalizeOrgCurrency(fallback);
}
const FALLBACK_DISPLAY_ORDERS_MAX = 10;
const FALLBACK_FETCH_MAX_PAGES = 5;
const WORDING_KEYS = {
  off: 'wording.off',
  busy: 'wording.busy',
  budget: 'wording.budget',
  failed: 'wording.failed',
} as const;

type SettlementBadgeData = SalesOrderSettlementItem & {
  estimated?: boolean | undefined;
  undatedAmount?: string | null | undefined;
  currency?: string | null | undefined;
};

interface AggregatedSettlement {
  item: SalesOrderSettlementItem;
  orderCount: number;
  queriedCount: number;
  invoicedCount: number;
  estimated: boolean;
  truncated: boolean;
  hasMoreOrders: boolean;
  undatedAmount: string | null;
}

export function financeModuleEnabled(): boolean {
  try {
    return installedModules().includes('finance');
  } catch {
    return false;
  }
}

export function errorCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const err = error as { code?: unknown; data?: { code?: unknown } | null };
  if (typeof err.code === 'string') return err.code;
  if (err.data && typeof err.data === 'object' && typeof err.data.code === 'string') return err.data.code;
  return null;
}

export function isPartialViewError(error: unknown): boolean {
  return errorCodeOf(error) === SIGNAL_PARTIAL_VIEW_CODE;
}

function isSilentSettlementError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return code === SIGNAL_PARTIAL_VIEW_CODE || code === 'FORBIDDEN' || code === 'UNAUTHORIZED' || isModuleOff(error);
}

function settlementPollInterval(enabled: boolean, streamLive: boolean) {
  return (query: { state: { error: unknown } }): number | false =>
    !enabled || (query.state.error && isSilentSettlementError(query.state.error))
      ? false
      : pollEvery(streamLive, 60_000, SAFETY_POLL_MS);
}

function parseUtcDayMs(day: string): number | null {
  const match = ISO_DAY.exec(day.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(date)) return null;
  return Date.UTC(year, month - 1, date);
}

export function overdueDaysOf(dueDate: string | null | undefined, today: string = vietnamToday()): number | null {
  if (!dueDate) return null;
  const dueMs = parseUtcDayMs(dueDate);
  const todayMs = parseUtcDayMs(today);
  if (dueMs === null || todayMs === null) return null;
  const diff = Math.round((todayMs - dueMs) / DAY_MS);
  return diff > 0 ? diff : null;
}

function parseDecimal(value: string | null | undefined): InstanceType<typeof Decimal> | null {
  if (!value) return null;
  try {
    return new Decimal(value);
  } catch {
    return null;
  }
}

export function hasPositiveDecimal(value: string | null | undefined): boolean {
  const parsed = parseDecimal(value);
  return parsed !== null && parsed.greaterThan(ZERO_DECIMAL);
}

function sumDecimalStrings(values: ReadonlyArray<string | null | undefined>): InstanceType<typeof Decimal> {
  let total = ZERO_DECIMAL;
  for (const value of values) {
    const parsed = parseDecimal(value);
    if (parsed !== null) total = total.plus(parsed);
  }
  return total;
}

function combineInvoiced(items: readonly SalesOrderSettlementItem[]): SalesOrderSettlementItem['invoiced'] {
  if (items.length === 0) return 'none';
  if (items.every((i) => i.invoiced === 'issued')) return 'issued';
  if (items.some((i) => i.invoiced === 'issued' || i.invoiced === 'partly')) return 'partly';
  if (items.some((i) => i.invoiced === 'draft')) return 'draft';
  return 'none';
}

function earliestDueDate(items: readonly SalesOrderSettlementItem[]): string | null {
  const openDates = items
    .filter((i) => i.dueDate !== null && hasPositiveDecimal(i.openAmount))
    .map((i) => i.dueDate as string)
    .sort();
  if (openDates[0]) return openDates[0];
  const anyDates = items
    .filter((i) => i.dueDate !== null)
    .map((i) => i.dueDate as string)
    .sort();
  return anyDates[0] ?? null;
}

export function aggregateOrderSettlements(
  items: readonly SettlementBadgeData[],
  options?: {
    estimated?: boolean | undefined;
    undatedAmount?: string | null | undefined;
    totalOrdersCount?: number | undefined;
    hasMoreOrders?: boolean | undefined;
  },
): AggregatedSettlement | null {
  const active = items.filter((i) => i.state !== 'not_invoiced');
  if (active.length === 0) return null;

  const firstActive = active[0]!;
  const issuedTotal = sumDecimalStrings(active.map((i) => i.issuedTotal));
  const openAmount = sumDecimalStrings(active.map((i) => i.openAmount));
  const hasOverdue = active.some((i) => i.state === 'overdue');
  const hasPaidOrPartly = active.some((i) => i.state === 'paid' || i.state === 'partly_paid');

  const state: SalesOrderSettlementItem['state'] = hasOverdue
    ? 'overdue'
    : openAmount.greaterThan(ZERO_DECIMAL)
      ? hasPaidOrPartly
        ? 'partly_paid'
        : 'unpaid'
      : 'paid';

  const undatedFromItem = items.find((i) => hasPositiveDecimal(i.undatedAmount))?.undatedAmount ?? null;
  const undatedAmount = hasPositiveDecimal(options?.undatedAmount) ? (options?.undatedAmount ?? null) : undatedFromItem;
  const estimated = Boolean(options?.estimated) || hasPositiveDecimal(undatedAmount) || items.some((i) => Boolean(i.estimated));
  const queriedCount = items.length;
  const orderCount = Math.max(queriedCount, options?.totalOrdersCount ?? queriedCount);
  const hasMoreOrders = Boolean(options?.hasMoreOrders);
  const truncated = hasMoreOrders || orderCount > queriedCount;

  return {
    item: {
      orderId: firstActive.orderId,
      invoiced: combineInvoiced(items),
      issuedTotal: issuedTotal.toFixed(),
      openAmount: openAmount.toFixed(),
      state,
      dueDate: state === 'paid' ? null : earliestDueDate(active),
    },
    orderCount,
    queriedCount,
    invoicedCount: active.length,
    estimated,
    truncated,
    hasMoreOrders,
    undatedAmount,
  };
}

function dedupeCappedOrderIds(orderIds: readonly string[]): { deduped: string[]; totalCount: number } {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const id of orderIds) {
    if (!seen.has(id)) {
      seen.add(id);
      if (deduped.length < SALES_ORDER_SETTLEMENT_ORDERS_MAX) {
        deduped.push(id);
      }
    }
  }
  return { deduped, totalCount: seen.size };
}

export function useOrderSettlements(orderIds: readonly string[], options?: { enabled?: boolean | undefined }) {
  const financeOn = financeModuleEnabled();
  const streamLive = useStreamLive();
  const { deduped, totalCount } = dedupeCappedOrderIds(orderIds);

  const enabled = Boolean(options?.enabled ?? true) && financeOn && deduped.length > 0;
  const query = useQuery({
    ...orpc.financeSalesOrders.settlement.queryOptions({ input: { orderIds: deduped } }),
    enabled,
    retry: false,
    staleTime: 60_000,
    refetchInterval: settlementPollInterval(enabled, streamLive),
  });

  const isPartialView = Boolean(query.isError && isPartialViewError(query.error));
  const isSilentError = Boolean(query.isError && isSilentSettlementError(query.error));
  const items = !enabled || query.isError || !query.data ? [] : query.data.items;
  const itemsByOrderId = new Map<string, SalesOrderSettlementItem>();
  for (const item of items) {
    itemsByOrderId.set(item.orderId, item);
  }

  return {
    items,
    itemsByOrderId,
    totalOrdersCount: totalCount,
    queriedCount: deduped.length,
    isTruncated: totalCount > deduped.length,
    isPartialView,
    isSilentError,
    isPending: enabled && query.isPending,
    isError: Boolean(query.isError),
    enabled,
    dataUpdatedAt: enabled ? query.dataUpdatedAt : 0,
  };
}

function badgeVariantFor(state: Exclude<SalesOrderSettlementItem['state'], 'not_invoiced'>): 'success' | 'warning' | 'destructive' {
  if (state === 'paid') return 'success';
  if (state === 'overdue') return 'destructive';
  return 'warning';
}

interface OrderSettlementChipProps {
  settlement: SettlementBadgeData | readonly SettlementBadgeData[] | null | undefined;
  currency?: string | null | undefined;
  estimated?: boolean | undefined;
  undatedAmount?: string | null | undefined;
  totalOrdersCount?: number | undefined;
  hasMoreOrders?: boolean | undefined;
  today?: string | undefined;
  className?: string | undefined;
  testId?: string | undefined;
}

export function OrderSettlementChip({
  settlement,
  currency,
  estimated,
  undatedAmount,
  totalOrdersCount,
  hasMoreOrders,
  today,
  className,
  testId,
}: OrderSettlementChipProps) {
  const t = useTranslations('quotes.orders.settlement');
  const locale = useLocale() as Locale;
  const orgCurrency = useOrgCurrency();
  const list = Array.isArray(settlement) ? settlement : settlement ? [settlement] : [];
  const aggregated = aggregateOrderSettlements(list, { estimated, undatedAmount, totalOrdersCount, hasMoreOrders });

  if (!aggregated) return null;

  const { item } = aggregated;
  if (item.state === 'not_invoiced') return null;

  const activeCurrencies = new Set(
    list
      .filter((entry) => entry.state !== 'not_invoiced')
      .map((entry) => entry.currency?.trim().toUpperCase())
      .filter((code): code is string => Boolean(code && ISO_CURRENCY_RE.test(code))),
  );
  const inferredItemCurrency = activeCurrencies.size === 1 ? [...activeCurrencies][0] : undefined;
  const displayCurrency = resolveSettlementCurrency(currency, inferredItemCurrency ?? orgCurrency);

  const showExactTotalCap = aggregated.orderCount > aggregated.queriedCount;
  const partialPaid = item.state === 'paid' && aggregated.truncated;
  const overdueDays = item.state === 'overdue' ? overdueDaysOf(item.dueDate, today) : null;
  const label = partialPaid
    ? t('partialPaid', { count: String(aggregated.queriedCount) })
    : item.state === 'paid'
      ? t('paid')
      : item.state === 'overdue'
        ? overdueDays !== null
          ? t('overdueDays', { days: String(overdueDays) })
          : t('overdue')
        : t('owed', { amount: formatMoney(item.openAmount, locale, displayCurrency) });
  const variant = partialPaid ? 'outline' : badgeVariantFor(item.state);

  return (
    <span className={cn('inline-flex flex-wrap items-center gap-1', className)} data-testid={testId ?? 'order-settlement-chip'} data-state={item.state}>
      <Badge variant={variant} className="tabular-nums" data-testid="order-settlement-badge">
        {label}
      </Badge>
      {aggregated.truncated && !partialPaid && (
        <Badge variant="outline" className="tabular-nums" data-testid="order-settlement-truncated">
          {showExactTotalCap
            ? t('partialOrdersTag', { queried: String(aggregated.queriedCount), total: String(aggregated.orderCount) })
            : t('partialOrdersPlusTag', { count: String(aggregated.queriedCount) })}
        </Badge>
      )}
      {aggregated.estimated && (
        <Badge variant="outline" data-testid="order-settlement-estimate">
          {t('estimateTag')}
        </Badge>
      )}
      <InfoPopover label={t('infoLabel', { status: label })} title={t('infoTitle')} side="bottom" align="start" className="md:size-6 md:min-h-6 md:min-w-6">
        <div className="space-y-1 text-xs leading-relaxed tabular-nums">
          <p className="font-medium text-foreground">{t(`invoiced.${item.invoiced}`)}</p>
          {aggregated.truncated ? (
            <p className="font-medium text-warning" data-testid="order-settlement-truncated-note">
              {showExactTotalCap
                ? t('ordersCountPartialInfo', {
                    invoiced: String(aggregated.invoicedCount),
                    queried: String(aggregated.queriedCount),
                    total: String(aggregated.orderCount),
                  })
                : t('ordersCountPartialMoreInfo', { invoiced: String(aggregated.invoicedCount), queried: String(aggregated.queriedCount) })}
            </p>
          ) : (
            aggregated.orderCount > 1 && (
              <p>{t('ordersCount', { invoiced: String(aggregated.invoicedCount), total: String(aggregated.orderCount) })}</p>
            )
          )}
          <p>{t('issuedTotal', { amount: formatMoney(item.issuedTotal, locale, displayCurrency) })}</p>
          {hasPositiveDecimal(item.openAmount) && (
            <p>{t('openAmount', { amount: formatMoney(item.openAmount, locale, displayCurrency) })}</p>
          )}
          {item.dueDate && <p>{t('dueDate', { date: formatDate(item.dueDate, locale) })}</p>}
          {aggregated.estimated && (
            <p className="font-medium text-warning" data-testid="order-settlement-estimate-note">
              {t('estimateInfo')}
            </p>
          )}
          {aggregated.undatedAmount && (
            <p>{t('undatedAmount', { amount: formatMoney(aggregated.undatedAmount, locale, displayCurrency) })}</p>
          )}
          <p>{t('agingRuleInfo')}</p>
        </div>
      </InfoPopover>
    </span>
  );
}

export function DealSettlementSummary({ dealId }: { dealId: string }) {
  const financeOn = financeModuleEnabled();
  const orgCurrency = useOrgCurrency();
  const streamLive = useStreamLive();
  const orders = useQuery({
    ...orpc.crm.salesOrders.byDeal.queryOptions({ input: { dealId } }),
    enabled: financeOn,
    retry: false,
    refetchInterval: settlementPollInterval(financeOn, streamLive),
  });
  const allOrders = orders.data ?? [];
  const hitByDealCap = allOrders.length === SALES_ORDER_SETTLEMENT_ORDERS_MAX;
  // crm.deal.sales_orders caps at 100 rows without a cursor; when byDeal returns exactly 100 rows,
  // probe crm.salesOrders.list to distinguish an exact 100-order deal from >100 confirmed orders.
  const confirmedPage = useQuery({
    ...orpc.crm.salesOrders.list.queryOptions({
      input: { dealId, status: 'confirmed', limit: SALES_ORDER_SETTLEMENT_ORDERS_MAX },
    }),
    enabled: financeOn && hitByDealCap,
    retry: false,
    refetchInterval: settlementPollInterval(financeOn && hitByDealCap, streamLive),
  });
  const waitForCapCheck = hitByDealCap && confirmedPage.isPending;
  const confirmedIds =
    hitByDealCap && confirmedPage.isSuccess
      ? confirmedPage.data.items.map((o) => o.id)
      : allOrders.filter((o) => o.status === 'confirmed').map((o) => o.id);
  const settlements = useOrderSettlements(confirmedIds, {
    enabled: financeOn && confirmedIds.length > 0 && !waitForCapCheck,
  });

  if (
    !financeOn ||
    waitForCapCheck ||
    (orders.isError && isSilentSettlementError(orders.error)) ||
    (hitByDealCap && confirmedPage.isError && isSilentSettlementError(confirmedPage.error)) ||
    settlements.isPartialView ||
    settlements.isSilentError ||
    settlements.isError ||
    settlements.items.length === 0
  ) {
    return null;
  }

  const hasMoreOrders = hitByDealCap ? (confirmedPage.isSuccess ? Boolean(confirmedPage.data.next) : true) : false;

  return (
    <OrderSettlementChip
      settlement={settlements.items}
      currency={orgCurrency}
      totalOrdersCount={settlements.totalOrdersCount}
      hasMoreOrders={hasMoreOrders}
      testId="deal-settlement-chip"
    />
  );
}

type SettlementTranslator = ReturnType<typeof useTranslations<'quotes.orders.settlement'>>;

export function formatPaymentReminderDraftText(
  draft: PaymentReminderDraft,
  locale: Locale,
  t: SettlementTranslator,
  overrides?: { lead?: string | undefined; closing?: string | undefined },
): string {
  const lead = (overrides?.lead ?? draft.words.lead).trim();
  const closing = (overrides?.closing ?? draft.words.closing).trim();
  const lines: string[] = [draft.words.greeting.trim(), '', lead, ''];

  const shown = draft.invoices.slice(0, 10);
  const draftCurrency = draft.currency.trim().toUpperCase();
  for (const inv of shown) {
    const label = inv.opening
      ? t('draftOpeningBalance', { number: inv.number })
      : inv.series
        ? `${inv.series}-${inv.number}`
        : inv.number;
    const invCurrency = inv.currency.trim().toUpperCase();
    const amountText =
      invCurrency !== draftCurrency && inv.foreignAmountDue !== null
        ? `${formatMoney(inv.foreignAmountDue, locale, invCurrency)} (${formatMoney(inv.amountDue, locale, draft.currency)})`
        : formatMoney(inv.amountDue, locale, draft.currency);
    const duePart =
      inv.daysOverdue > 0
        ? t('draftInvoiceOverdue', { days: String(inv.daysOverdue) })
        : t('draftInvoiceDue', { date: formatDate(inv.dueDate, locale) });
    const tagPart = inv.transferTag ? ` (${inv.transferTag})` : '';
    lines.push(`- ${label}: ${amountText}, ${duePart}${tagPart}`);
  }
  if (draft.invoices.length > shown.length) {
    lines.push(t('draftMoreInvoices', { count: String(draft.invoices.length - shown.length) }));
  }

  const totalAmount = formatMoney(draft.total, locale, draft.currency);
  lines.push('', t('draftTotalLine', { amount: totalAmount }));
  if (draft.hasForeignCurrency && draft.foreignTotals.length > 0) {
    const foreignText = draft.foreignTotals.map((ft) => formatMoney(ft.amountDue, locale, ft.currency)).join(' + ');
    if (foreignText) lines.push(t('draftForeignTotalLine', { amount: foreignText }));
  }

  const payTo = draft.payTo[0];
  if (payTo) {
    const transferTag = draft.invoices.length === 1 ? draft.invoices[0]?.transferTag : undefined;
    const memo = transferTag ?? draft.memo;
    lines.push(
      '',
      t('draftTransferHeader'),
      t('draftTransferBank', { bank: payTo.bank }),
      t('draftTransferAccount', { number: payTo.number }),
      t('draftTransferHolder', { holder: payTo.holder }),
      t('draftTransferMemo', { memo }),
    );
  }

  if (closing) lines.push('', closing);
  lines.push('', draft.org);
  return lines.join('\n').trim();
}

export function formatChipFallbackReminderText(
  params: {
    partyName: string;
    orders: readonly SalesOrderSummary[];
    settlementsByOrderId: ReadonlyMap<string, SalesOrderSettlementItem>;
    totalOpenAmount: string;
    currency?: string | null | undefined;
    truncated?: boolean | undefined;
    listedOrderCount?: number | undefined;
  },
  locale: Locale,
  t: SettlementTranslator,
): string {
  const lines: string[] = [t('fallbackGreeting', { name: params.partyName }), '', t('fallbackLead'), ''];
  const openOrders: Array<{ order: SalesOrderSummary; settlement: SalesOrderSettlementItem }> = [];
  for (const order of params.orders) {
    const settlement = params.settlementsByOrderId.get(order.id);
    if (!settlement || settlement.state === 'not_invoiced' || settlement.state === 'paid') continue;
    openOrders.push({ order, settlement });
  }
  const explicitCurrency = params.currency?.trim().toUpperCase();
  const openOrderCurrencies = new Set(
    openOrders
      .map(({ order }) => order.currency?.trim().toUpperCase())
      .filter((code): code is string => Boolean(code && ISO_CURRENCY_RE.test(code))),
  );
  const fallbackCurrency =
    explicitCurrency && ISO_CURRENCY_RE.test(explicitCurrency)
      ? explicitCurrency
      : openOrderCurrencies.size === 1
        ? [...openOrderCurrencies][0]!
        : 'VND';
  const shown = openOrders.slice(0, FALLBACK_DISPLAY_ORDERS_MAX);
  for (const { order, settlement } of shown) {
    const amount = formatMoney(settlement.openAmount, locale, fallbackCurrency);
    if (settlement.dueDate) {
      lines.push(t('fallbackOrderLineWithDue', { number: order.number, amount, date: formatDate(settlement.dueDate, locale) }));
    } else {
      lines.push(t('fallbackOrderLine', { number: order.number, amount }));
    }
  }
  if (openOrders.length > shown.length) {
    lines.push(t('fallbackMoreOrders', { count: String(openOrders.length - shown.length) }));
  }
  if (params.truncated) {
    const listedCount = String(params.listedOrderCount ?? params.orders.length);
    lines.push(
      '',
      t('fallbackTruncatedNote', { count: listedCount }),
      t('fallbackPartialTotalLine', {
        count: listedCount,
        amount: formatMoney(params.totalOpenAmount, locale, fallbackCurrency),
      }),
    );
  } else {
    lines.push('', t('fallbackTotalLine', { amount: formatMoney(params.totalOpenAmount, locale, fallbackCurrency) }));
  }
  lines.push('', t('fallbackClosing'));
  return lines.join('\n').trim();
}

export function reminderWordingChannelForKind(conversationKind: ConversationKind): ReminderChannel {
  return conversationKind === 'direct' ? 'zalo_oa' : 'email';
}

function isOpenDebtState(aggregated: AggregatedSettlement | null): boolean {
  return (
    aggregated !== null &&
    (aggregated.item.state === 'unpaid' ||
      aggregated.item.state === 'partly_paid' ||
      aggregated.item.state === 'overdue')
  );
}

function settlementSnapshotSignature(aggregated: AggregatedSettlement | null): string | null {
  if (!aggregated) return null;
  return `${aggregated.item.state}|${aggregated.item.openAmount}|${aggregated.item.issuedTotal}|${aggregated.item.dueDate ?? ''}`;
}

function draftMayIncludeUnlinkedInvoices(
  draft: PaymentReminderDraft,
  baseline: SettlementBaseline | null,
): boolean {
  if (draft.invoices.some((inv) => inv.opening === true)) return true;
  if (baseline === null) return false;
  if (!baseline.hasOpenDebt) return true;
  const draftDec = parseDecimal(draft.total);
  const openDec = parseDecimal(baseline.openAmount);
  return draftDec !== null && openDec !== null && draftDec.greaterThan(openDec);
}

interface ReminderDraftBoxState {
  mode: 'finance_draft' | 'chip_fallback';
  draft: PaymentReminderDraft | null;
  text: string;
  originalText: string;
  aiState: 'deterministic' | 'used';
  wordingNotice: PaymentReminderWording['ai'] | null;
  truncated?: boolean | undefined;
  listedOrderCount?: number | undefined;
  extraOrderBatches: readonly (readonly string[])[];
  includesUnlinkedInvoices: boolean;
  lastVerifiedSignature: string | null;
  lastVerifiedAt: number;
  snapshotHasBaseline: boolean;
  snapshotHasOpenDebt: boolean;
  snapshotSignature: string | null;
  staleReason: 'settled' | 'changed' | null;
}

export function canShowVerifiedSettlement(params: {
  partyLinkedBy?: 'person' | 'grant' | undefined;
  conversationKind: ConversationKind;
  senderUnverified?: boolean | undefined;
}): boolean {
  // Refuse unconfirmed connected-app grant links and unverified senders (lead forms, typed bio inquiries,
  // or unverified emails) before loading or inserting private customer invoice/payment reminder details.
  if (params.partyLinkedBy === 'grant') return false;
  if (params.conversationKind === 'lead') return false;
  if (params.senderUnverified === true) return false;
  if (params.conversationKind === 'email' && params.senderUnverified !== false) return false;
  return true;
}

interface ContactOrderSettlementSectionProps {
  conversationId: string;
  partyId: string;
  partyName: string;
  conversationKind: ConversationKind;
  partyLinkedBy?: 'person' | 'grant' | undefined;
  senderUnverified?: boolean | undefined;
  canWrite: boolean;
  canWriteThread?: boolean | undefined;
  canReply: boolean;
  paused?: boolean | undefined;
}

type SettlementBaseline = {
  hasOpenDebt: boolean;
  openAmount: string | null;
  signature: string | null;
  verifiedAt: number;
};

type DraftMutationOutcome =
  | { kind: 'finance_draft'; draft: PaymentReminderDraft; baseline: SettlementBaseline | null }
  | {
      kind: 'chip_fallback';
      text: string;
      truncated: boolean;
      listedOrderCount: number;
      extraOrderBatches: string[][];
      snapshotHasOpenDebt: boolean;
      snapshotSignature: string | null;
    }
  | { kind: 'no_overdue' };

async function fetchPage1SettlementBaseline(partyId: string) {
  const listOpts = orpc.crm.salesOrders.list.queryOptions({
    input: { partyId, status: 'confirmed', limit: SALES_ORDER_SETTLEMENT_ORDERS_MAX },
  });
  await queryClient.cancelQueries({ queryKey: listOpts.queryKey, exact: true });
  await queryClient.invalidateQueries({ queryKey: listOpts.queryKey, exact: true, refetchType: 'none' });
  const freshOrdersPage = await queryClient.fetchQuery({ ...listOpts, staleTime: 0, retry: false });
  const listUpdatedAt = queryClient.getQueryState(listOpts.queryKey)?.dataUpdatedAt ?? 0;
  const { deduped: page1OrderIds } = dedupeCappedOrderIds(freshOrdersPage.items.map((o) => o.id));
  if (page1OrderIds.length === 0) {
    return {
      freshOrdersPage,
      page1SettlementItems: [] as SalesOrderSettlementItem[],
      page1HasOpenDebt: false,
      page1OpenAmount: null as string | null,
      page1Signature: null as string | null,
      page1DataUpdatedAt: listUpdatedAt,
    };
  }
  const settlementOpts = orpc.financeSalesOrders.settlement.queryOptions({ input: { orderIds: page1OrderIds } });
  await queryClient.cancelQueries({ queryKey: settlementOpts.queryKey, exact: true });
  await queryClient.invalidateQueries({ queryKey: settlementOpts.queryKey, exact: true, refetchType: 'none' });
  const page1Settlements = await queryClient.fetchQuery({ ...settlementOpts, staleTime: 0, retry: false });
  const settlementUpdatedAt = queryClient.getQueryState(settlementOpts.queryKey)?.dataUpdatedAt ?? 0;
  const page1Aggregated = aggregateOrderSettlements(page1Settlements.items, {
    totalOrdersCount: freshOrdersPage.items.length,
    hasMoreOrders: Boolean(freshOrdersPage.next),
  });
  return {
    freshOrdersPage,
    page1SettlementItems: page1Settlements.items,
    page1HasOpenDebt: isOpenDebtState(page1Aggregated),
    page1OpenAmount: page1Aggregated?.item.openAmount ?? null,
    page1Signature: settlementSnapshotSignature(page1Aggregated),
    page1DataUpdatedAt: Math.max(listUpdatedAt, settlementUpdatedAt),
  };
}

async function resolveNothingOverdueFallback(params: {
  partyId: string;
  partyName: string;
  locale: Locale;
  t: SettlementTranslator;
  currency: string;
  hadCachedAggregated: boolean;
}): Promise<DraftMutationOutcome> {
  try {
    const { freshOrdersPage, page1SettlementItems } = await fetchPage1SettlementBaseline(
      params.partyId,
    );
    if (freshOrdersPage.items.length === 0) {
      return { kind: 'no_overdue' };
    }

    const allOrders: SalesOrderSummary[] = [...freshOrdersPage.items];
    const seenOrderIds = new Set<string>(allOrders.map((o) => o.id));
    const allSettlementItems: SalesOrderSettlementItem[] = [...page1SettlementItems];
    const extraOrderBatches: string[][] = [];
    let nextCursor = freshOrdersPage.next;
    let pagesFetched = 1;

    while (nextCursor && pagesFetched < FALLBACK_FETCH_MAX_PAGES) {
      const nextListOpts = orpc.crm.salesOrders.list.queryOptions({
        input: {
          partyId: params.partyId,
          status: 'confirmed',
          limit: SALES_ORDER_SETTLEMENT_ORDERS_MAX,
          cursor: nextCursor,
        },
      });
      const nextPage = await queryClient.fetchQuery({ ...nextListOpts, staleTime: 0, retry: false });
      const newOrders = nextPage.items.filter((o) => !seenOrderIds.has(o.id));
      if (newOrders.length === 0) {
        if (!nextPage.next) {
          nextCursor = null;
        }
        break;
      }
      for (const order of newOrders) {
        seenOrderIds.add(order.id);
        allOrders.push(order);
      }
      const { deduped: chunkIds } = dedupeCappedOrderIds(newOrders.map((o) => o.id));
      if (chunkIds.length > 0) {
        extraOrderBatches.push(chunkIds);
        const nextSettlementOpts = orpc.financeSalesOrders.settlement.queryOptions({ input: { orderIds: chunkIds } });
        const nextSettlements = await queryClient.fetchQuery({ ...nextSettlementOpts, staleTime: 0, retry: false });
        allSettlementItems.push(...nextSettlements.items);
      }
      pagesFetched += 1;
      if (!nextPage.next) {
        nextCursor = null;
        break;
      }
      if (nextPage.next.createdAt === nextCursor.createdAt && nextPage.next.id === nextCursor.id) {
        break;
      }
      nextCursor = nextPage.next;
    }

    const freshAggregated = aggregateOrderSettlements(allSettlementItems, {
      totalOrdersCount: allOrders.length,
      hasMoreOrders: Boolean(nextCursor),
    });
    if (!isOpenDebtState(freshAggregated) || !freshAggregated) {
      return { kind: 'no_overdue' };
    }
    const freshByOrderId = new Map<string, SalesOrderSettlementItem>();
    for (const item of allSettlementItems) {
      freshByOrderId.set(item.orderId, item);
    }
    return {
      kind: 'chip_fallback',
      truncated: freshAggregated.truncated,
      listedOrderCount: allOrders.length,
      extraOrderBatches,
      snapshotHasOpenDebt: true,
      snapshotSignature: settlementSnapshotSignature(freshAggregated),
      text: formatChipFallbackReminderText(
        {
          partyName: params.partyName,
          orders: allOrders,
          settlementsByOrderId: freshByOrderId,
          totalOpenAmount: freshAggregated.item.openAmount,
          currency: params.currency,
          truncated: freshAggregated.truncated,
          listedOrderCount: allOrders.length,
        },
        params.locale,
        params.t,
      ),
    };
  } catch (reReadError) {
    if (isSilentSettlementError(reReadError)) throw reReadError;
    if (!params.hadCachedAggregated) return { kind: 'no_overdue' };
    throw reReadError;
  }
}

export function ContactOrderSettlementSection({
  conversationId,
  partyId,
  partyName,
  conversationKind,
  partyLinkedBy,
  senderUnverified,
  canWrite,
  canWriteThread = canWrite,
  canReply,
  paused = false,
}: ContactOrderSettlementSectionProps) {
  const t = useTranslations('quotes.orders.settlement');
  const tCommon = useTranslations('common');
  const locale = useLocale() as Locale;
  const orgCurrency = useOrgCurrency();
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const financeOn = financeModuleEnabled();
  const streamLive = useStreamLive();
  const verifiedRecipient = canShowVerifiedSettlement({ partyLinkedBy, conversationKind, senderUnverified });
  const active = financeOn && !paused && verifiedRecipient;

  const ordersQuery = useQuery({
    ...orpc.crm.salesOrders.list.queryOptions({ input: { partyId, status: 'confirmed', limit: SALES_ORDER_SETTLEMENT_ORDERS_MAX } }),
    enabled: active,
    retry: false,
    refetchInterval: settlementPollInterval(active, streamLive),
  });
  const orders = ordersQuery.data?.items ?? [];
  const hasMoreOrders = Boolean(ordersQuery.data?.next);
  const orderIds = orders.map((o) => o.id);
  const settlements = useOrderSettlements(orderIds, { enabled: active && orderIds.length > 0 });

  const [hiddenPartial, setHiddenPartial] = useState(false);
  const [draftState, setDraftState] = useState<ReminderDraftBoxState | null>(null);
  const [customerPaused, setCustomerPaused] = useState(false);
  const [noOverdueDirect, setNoOverdueDirect] = useState(false);
  const [copied, setCopied] = useState(false);
  const [inserted, setInserted] = useState(false);

  const ai = useAiAvailability('finance', { enabled: active && draftState !== null });
  const aiUnavailable = ai.status === 'off' || ai.status === 'budgetStop';

  const extraOrderBatches = draftState?.mode === 'chip_fallback' ? draftState.extraOrderBatches : [];
  const extraSettlementQueries = useQueries({
    queries: extraOrderBatches.map((batchIds) => ({
      ...orpc.financeSalesOrders.settlement.queryOptions({ input: { orderIds: [...batchIds] } }),
      enabled: active && !hiddenPartial,
      retry: false,
      staleTime: 60_000,
      refetchInterval: settlementPollInterval(active && !hiddenPartial, streamLive),
    })),
  });
  const extraSilentError = extraSettlementQueries.some((q) => q.isError && isSilentSettlementError(q.error));
  const extraTransientError = extraSettlementQueries.some((q) => q.isError && !isSilentSettlementError(q.error));
  const extraPending = extraSettlementQueries.some((q) => q.isPending);

  const aggregated = aggregateOrderSettlements(settlements.items, {
    undatedAmount: draftState?.draft?.other ?? null,
    totalOrdersCount: orders.length,
    hasMoreOrders,
  });
  const hasOpenDebt = isOpenDebtState(aggregated);

  const trackedAggregated =
    draftState?.mode === 'chip_fallback' && extraOrderBatches.length > 0
      ? (() => {
          const combinedById = new Map<string, SalesOrderSettlementItem>();
          for (const item of settlements.items) combinedById.set(item.orderId, item);
          for (const query of extraSettlementQueries) {
            for (const item of query.data?.items ?? []) combinedById.set(item.orderId, item);
          }
          return aggregateOrderSettlements([...combinedById.values()], {
            totalOrdersCount: Math.max(orders.length, draftState.listedOrderCount ?? orders.length),
            hasMoreOrders: Boolean(draftState.truncated),
          });
        })()
      : aggregated;
  const trackedHasOpenDebt = isOpenDebtState(trackedAggregated);
  const trackedOpenAmount = trackedAggregated?.item.openAmount ?? null;
  const trackedSignature = settlementSnapshotSignature(trackedAggregated);
  const trackedHasMoreOrders =
    draftState?.mode === 'chip_fallback' && extraOrderBatches.length > 0 ? Boolean(draftState.truncated) : hasMoreOrders;

  const silentOrdersError = Boolean(ordersQuery.isError && isSilentSettlementError(ordersQuery.error));
  const transientUnavailable = settlements.isError || ordersQuery.isError || extraTransientError;
  const queriesReady =
    active &&
    !hiddenPartial &&
    !settlements.isPartialView &&
    !settlements.isSilentError &&
    !silentOrdersError &&
    !extraSilentError &&
    !transientUnavailable &&
    !ordersQuery.isPending &&
    !settlements.isPending &&
    !extraPending;
  const recoveredLessThanDraft =
    draftState !== null &&
    !draftState.snapshotHasBaseline &&
    draftState.mode === 'finance_draft' &&
    draftState.draft !== null &&
    !trackedHasMoreOrders &&
    (() => {
      const openDec = parseDecimal(trackedOpenAmount);
      const draftDec = parseDecimal(draftState.draft.total);
      return openDec !== null && draftDec !== null && openDec.lessThan(draftDec);
    })();
  const detectedStaleReason: 'settled' | 'changed' | null =
    draftState && queriesReady && !draftState.includesUnlinkedInvoices
      ? !trackedHasOpenDebt && (!trackedHasMoreOrders || draftState.snapshotHasOpenDebt)
        ? 'settled'
        : recoveredLessThanDraft ||
            (draftState.snapshotHasBaseline && trackedSignature !== draftState.snapshotSignature)
          ? 'changed'
          : null
      : null;
  const draftStaleReason = draftState?.staleReason ?? detectedStaleReason;

  const hasTrackedAggregated = trackedAggregated !== null;
  const currentRefreshAt = Math.max(ordersQuery.dataUpdatedAt, settlements.dataUpdatedAt);
  const hasDraftState = draftState !== null;
  const draftIncludesUnlinked = draftState?.includesUnlinkedInvoices ?? false;
  const draftInvoiceKey = draftState?.draft?.invoiceKey ?? null;
  const draftTotal = draftState?.draft?.total ?? null;
  const draftOther = draftState?.draft?.other ?? null;
  const draftLastVerifiedSignature = draftState?.lastVerifiedSignature ?? null;
  const draftLastVerifiedAt = draftState?.lastVerifiedAt ?? 0;
  const draftSnapshotHasBaseline = draftState?.snapshotHasBaseline ?? false;
  const draftLatchedStaleReason = draftState?.staleReason ?? null;

  useEffect(() => {
    if (!hasDraftState) return;
    if (queriesReady && !hasTrackedAggregated && !trackedHasMoreOrders && !draftIncludesUnlinked) {
      setDraftState(null);
      return;
    }
    if (!draftLatchedStaleReason && detectedStaleReason !== null) {
      setDraftState((current) =>
        current && !current.staleReason ? { ...current, staleReason: detectedStaleReason } : current,
      );
      return;
    }
    if (!queriesReady || draftStaleReason !== null) return;
    if (
      draftIncludesUnlinked &&
      draftInvoiceKey !== null &&
      (trackedSignature !== draftLastVerifiedSignature || currentRefreshAt > draftLastVerifiedAt)
    ) {
      let cancelled = false;
      const expectedInvoiceKey = draftInvoiceKey;
      const expectedTotal = draftTotal;
      const expectedOther = draftOther;
      const verifiedSig = trackedSignature;
      const verifiedAt = currentRefreshAt;
      const verifiedOpenDebt = trackedHasOpenDebt;
      void client.paymentReminders
        .draft({ partyId })
        .then((nextDraft) => {
          if (cancelled) return;
          setDraftState((current) => {
            if (!current || current.draft?.invoiceKey !== expectedInvoiceKey || current.staleReason) return current;
            const nextVerifiedAt = Math.max(current.lastVerifiedAt, verifiedAt);
            if (
              nextDraft.invoiceKey !== expectedInvoiceKey ||
              nextDraft.total !== expectedTotal ||
              nextDraft.other !== expectedOther
            ) {
              return {
                ...current,
                staleReason: 'changed',
                lastVerifiedSignature: verifiedSig,
                lastVerifiedAt: nextVerifiedAt,
              };
            }
            return {
              ...current,
              lastVerifiedSignature: verifiedSig,
              lastVerifiedAt: nextVerifiedAt,
              snapshotHasBaseline: true,
              snapshotHasOpenDebt: verifiedOpenDebt,
              snapshotSignature: verifiedSig,
            };
          });
        })
        .catch((err) => {
          if (cancelled) return;
          if (isSilentSettlementError(err)) {
            setHiddenPartial(true);
            setDraftState(null);
            return;
          }
          const code = errorCodeOf(err);
          if (code === 'CUSTOMER_PAUSED') {
            setCustomerPaused(true);
            setDraftState(null);
            return;
          }
          if (code === 'NOTHING_OVERDUE') {
            setDraftState((current) =>
              current && current.draft?.invoiceKey === expectedInvoiceKey && !current.staleReason
                ? {
                    ...current,
                    staleReason: 'settled',
                    lastVerifiedSignature: verifiedSig,
                    lastVerifiedAt: Math.max(current.lastVerifiedAt, verifiedAt),
                  }
                : current,
            );
          }
        });
      return () => {
        cancelled = true;
      };
    }
    if (!draftSnapshotHasBaseline) {
      setDraftState((current) =>
        current && !current.snapshotHasBaseline
          ? {
              ...current,
              snapshotHasBaseline: true,
              snapshotHasOpenDebt: trackedHasOpenDebt,
              snapshotSignature: trackedSignature,
            }
          : current,
      );
    }
  }, [
    currentRefreshAt,
    detectedStaleReason,
    draftIncludesUnlinked,
    draftInvoiceKey,
    draftLastVerifiedAt,
    draftLastVerifiedSignature,
    draftLatchedStaleReason,
    draftOther,
    draftSnapshotHasBaseline,
    draftStaleReason,
    draftTotal,
    hasDraftState,
    hasTrackedAggregated,
    partyId,
    queriesReady,
    trackedHasMoreOrders,
    trackedHasOpenDebt,
    trackedSignature,
  ]);

  const draftMutation = useMutation({
    mutationFn: async (): Promise<DraftMutationOutcome> => {
      // Check per-customer pause state ahead of reminder drafting because finance.payment_reminder.draft
      // throws NOTHING_OVERDUE before checking customer.paused when invoices are not yet due/overdue.
      const getCollection = client.paymentReminders.customer?.get;
      if (typeof getCollection === 'function') {
        const collection = await getCollection({ partyId });
        // Inclusive comparison matches Finance isCollectionPaused: pausedUntil is the last paused YYYY-MM-DD day.
        if (collection.pausedUntil !== null && collection.pausedUntil >= vietnamToday()) {
          throw Object.assign(new Error('Customer collection paused'), { code: 'CUSTOMER_PAUSED', status: 409 });
        }
      }
      try {
        const draft = await client.paymentReminders.draft({ partyId });
        let baseline: SettlementBaseline | null = null;
        try {
          const base = await fetchPage1SettlementBaseline(partyId);
          baseline = {
            hasOpenDebt: base.page1HasOpenDebt,
            openAmount: base.page1OpenAmount,
            signature: base.page1Signature,
            verifiedAt: base.page1DataUpdatedAt,
          };
        } catch (err) {
          if (isSilentSettlementError(err)) throw err;
        }
        return { kind: 'finance_draft', draft, baseline };
      } catch (error) {
        if (errorCodeOf(error) !== 'NOTHING_OVERDUE') throw error;
        // Re-read live settlement statuses before deciding on fallback so a payment cleared
        // after the cached read never drafts a reminder for already-settled orders.
        return resolveNothingOverdueFallback({
          partyId,
          partyName,
          locale,
          t,
          currency: orgCurrency,
          hadCachedAggregated: aggregated !== null,
        });
      }
    },
    onMutate: () => {
      setCustomerPaused(false);
      setNoOverdueDirect(false);
      setCopied(false);
      setInserted(false);
      wordingMutation.reset();
    },
    onSuccess: (outcome) => {
      if (outcome.kind === 'no_overdue') {
        setNoOverdueDirect(true);
        setDraftState(null);
        return;
      }
      if (outcome.kind === 'chip_fallback') {
        setDraftState({
          mode: 'chip_fallback',
          draft: null,
          text: outcome.text,
          originalText: outcome.text,
          aiState: 'deterministic',
          wordingNotice: null,
          truncated: outcome.truncated,
          listedOrderCount: outcome.listedOrderCount,
          extraOrderBatches: outcome.extraOrderBatches,
          includesUnlinkedInvoices: false,
          lastVerifiedSignature: outcome.snapshotSignature,
          lastVerifiedAt: currentRefreshAt,
          snapshotHasBaseline: true,
          snapshotHasOpenDebt: outcome.snapshotHasOpenDebt,
          snapshotSignature: outcome.snapshotSignature,
          staleReason: null,
        });
        return;
      }
      const text = formatPaymentReminderDraftText(outcome.draft, locale, t);
      const includesUnlinked = draftMayIncludeUnlinkedInvoices(outcome.draft, outcome.baseline);
      setDraftState({
        mode: 'finance_draft',
        draft: outcome.draft,
        text,
        originalText: text,
        aiState: 'deterministic',
        wordingNotice: null,
        extraOrderBatches: [],
        includesUnlinkedInvoices: includesUnlinked,
        lastVerifiedSignature: outcome.baseline?.signature ?? null,
        lastVerifiedAt: outcome.baseline?.verifiedAt ?? 0,
        snapshotHasBaseline: outcome.baseline !== null,
        snapshotHasOpenDebt: outcome.baseline?.hasOpenDebt ?? false,
        snapshotSignature: outcome.baseline?.signature ?? null,
        staleReason: null,
      });
    },
    onError: (error) => {
      if (isSilentSettlementError(error)) {
        setHiddenPartial(true);
        setDraftState(null);
        return;
      }
      if (errorCodeOf(error) === 'CUSTOMER_PAUSED') {
        setCustomerPaused(true);
        setDraftState(null);
      }
    },
  });

  const canInsertReply = canWrite && canWriteThread && canReply && canInsertQuoteLink(conversationKind);
  const wordingChannel = reminderWordingChannelForKind(conversationKind);
  const wordingMutation = useMutation({
    mutationFn: async (draft: PaymentReminderDraft) =>
      client.paymentReminders.wording({
        partyId,
        ...(draft.stage ? { stage: draft.stage } : {}),
        channel: wordingChannel,
      }),
    onSuccess: (answer, draft) => {
      if (answer.ai === 'used' && answer.words) {
        const nextText = formatPaymentReminderDraftText(draft, locale, t, answer.words);
        setDraftState((current) =>
          current
            ? {
                ...current,
                text: nextText,
                aiState: 'used',
                wordingNotice: 'used',
              }
            : current,
        );
      } else {
        setDraftState((current) => (current ? { ...current, wordingNotice: answer.ai } : current));
      }
    },
    onError: (error) => {
      if (isSilentSettlementError(error)) {
        setHiddenPartial(true);
        setDraftState(null);
        return;
      }
      if (errorCodeOf(error) === 'CUSTOMER_PAUSED') {
        setCustomerPaused(true);
        setDraftState(null);
      }
    },
  });

  if (!active || hiddenPartial || settlements.isPartialView || settlements.isSilentError || silentOrdersError || extraSilentError) {
    return null;
  }

  const draftError =
    draftMutation.error &&
    !isSilentSettlementError(draftMutation.error) &&
    errorCodeOf(draftMutation.error) !== 'CUSTOMER_PAUSED' &&
    errorCodeOf(draftMutation.error) !== 'NOTHING_OVERDUE'
      ? draftMutation.error
      : null;
  const hasActionFeedback = canWrite && (customerPaused || noOverdueDirect || Boolean(draftError));

  if (!transientUnavailable && !aggregated && !hasMoreOrders && !hasActionFeedback && !draftState) {
    return null;
  }

  const canDraftReminder =
    canWrite &&
    (hasOpenDebt ||
      hasMoreOrders ||
      (draftState?.includesUnlinkedInvoices === true && draftState.staleReason !== 'settled') ||
      (transientUnavailable && (ordersQuery.isError || orders.length > 0)));
  const publicThread = !canInsertQuoteLink(conversationKind);
  const isDraftStale = draftStaleReason !== null;

  const copyDraft = async () => {
    if (!draftState || isDraftStale || draftState.text.trim() === '') return;
    const ok = await copyText(draftState.text, {
      clipboard: typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
    });
    if (ok) {
      setCopied(true);
    } else {
      setCopied(false);
      toast(tCommon('copy_failed'), 'error');
    }
  };

  const insertDraftIntoReply = () => {
    if (!draftState || isDraftStale || draftState.text.trim() === '' || !canInsertReply) return;
    window.dispatchEvent(new CustomEvent<ReplyInsert>(REPLY_INSERT_EVENT, { detail: { conversationId, text: draftState.text } }));
    setInserted(true);
  };

  return (
    <div className="space-y-2 border-b border-border/60 py-2.5" data-testid="contact-order-settlement">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-semibold text-foreground">{t('contactTitle')}</p>
        {aggregated ? (
          <OrderSettlementChip
            settlement={settlements.items}
            currency={orgCurrency}
            undatedAmount={draftState?.draft?.other ?? null}
            totalOrdersCount={orders.length}
            hasMoreOrders={hasMoreOrders}
            testId="contact-settlement-chip"
          />
        ) : (
          hasMoreOrders && (
            <Badge variant="outline" className="tabular-nums" data-testid="order-settlement-truncated">
              {t('partialOrdersPlusTag', { count: String(orders.length) })}
            </Badge>
          )
        )}
      </div>

      {transientUnavailable && (
        <p className="text-xs text-muted-foreground" role="status" data-testid="contact-order-settlement-unavailable">
          {t('settlementUnavailableHint')}
        </p>
      )}

      {(canDraftReminder || hasActionFeedback) && (
        <div className="space-y-2">
          {canDraftReminder && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={TOUCH_BUTTON}
              loading={draftMutation.isPending}
              disabled={draftMutation.isPending || wordingMutation.isPending}
              onClick={() => draftMutation.mutate()}
              data-testid="contact-payment-reminder-draft"
            >
              {t('draftReminder')}
            </Button>
          )}
          {customerPaused && (
            <p className="text-xs text-muted-foreground" role="status" data-testid="contact-payment-reminder-paused">
              {t('customerPausedHint')}
            </p>
          )}
          {noOverdueDirect && (
            <p className="text-xs text-muted-foreground" role="status" data-testid="contact-payment-reminder-no-overdue">
              {t('noOverdueDirectHint')}
            </p>
          )}
          {draftError && <ErrorText>{errorMessage(draftError)}</ErrorText>}
        </div>
      )}

      {draftState && (
        <ProposalSurface proposed={draftState.aiState === 'used'} className="space-y-2 p-2.5" data-testid="contact-payment-reminder-box">
          <CoworkerAttribution
            coworker={draftState.aiState === 'used' ? 'sales' : undefined}
            showIcon={draftState.aiState === 'used'}
            badgeLabel={draftState.aiState === 'used' ? t('dyPolishedBadge') : t('deterministicBadge')}
            badgeVariant={draftState.aiState === 'used' ? 'proposal' : 'outline'}
            showRole={false}
            source={ai.status === 'off' ? t('aiOffHint') : ai.status === 'budgetStop' ? t('aiBudgetHint') : undefined}
          />
          {draftState.mode === 'chip_fallback' && (
            <p className="text-xs text-muted-foreground" role="status" data-testid="contact-payment-reminder-fallback-note">
              {draftState.truncated
                ? t('notOverdueFallbackPartialHint', { count: String(draftState.listedOrderCount ?? 0) })
                : t('notOverdueFallbackHint')}
            </p>
          )}
          {draftStaleReason && (
            <p className="text-xs font-medium text-warning" role="status" data-testid="contact-payment-reminder-stale">
              {t(draftStaleReason === 'settled' ? 'draftStaleSettledHint' : 'draftStaleChangedHint')}
            </p>
          )}
          <label className="block space-y-1 text-xs font-medium text-foreground">
            {t('draftTextLabel')}
            <Textarea
              rows={6}
              maxLength={4000}
              value={draftState.text}
              readOnly={wordingMutation.isPending || isDraftStale}
              onChange={(e) => {
                const value = e.target.value;
                setDraftState((current) => (current ? { ...current, text: value } : current));
                setCopied(false);
                setInserted(false);
              }}
              data-testid="contact-payment-reminder-text"
            />
          </label>
          <p className="text-xs text-muted-foreground">{t('sendApprovalHint')}</p>
          {draftState.mode === 'finance_draft' && !aiUnavailable && (
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={TOUCH_BUTTON}
                loading={wordingMutation.isPending}
                disabled={wordingMutation.isPending || isDraftStale}
                onClick={() => {
                  if (draftState.draft) wordingMutation.mutate(draftState.draft);
                }}
                data-testid="contact-payment-reminder-wording"
              >
                {t('polishWording')}
              </Button>
              {draftState.aiState === 'used' && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={TOUCH_BUTTON}
                  disabled={wordingMutation.isPending || isDraftStale}
                  onClick={() => {
                    wordingMutation.reset();
                    setDraftState((current) =>
                      current ? { ...current, text: current.originalText, aiState: 'deterministic', wordingNotice: null } : current,
                    );
                    setCopied(false);
                    setInserted(false);
                  }}
                  data-testid="contact-payment-reminder-undo"
                >
                  {t('undoPolish')}
                </Button>
              )}
            </div>
          )}
          {draftState.wordingNotice && (
            <p className="text-xs text-muted-foreground" role="status" data-testid="contact-payment-reminder-wording-state">
              {draftState.wordingNotice === 'used'
                ? t('wording.used')
                : t(WORDING_KEYS[draftState.wordingNotice])}
            </p>
          )}
          {wordingMutation.error && <ErrorText>{errorMessage(wordingMutation.error)}</ErrorText>}
          {publicThread && <p className="text-xs text-muted-foreground">{t('replyPublicBlocked')}</p>}
          {!publicThread && !canWriteThread && <p className="text-xs text-muted-foreground">{t('replyNoDirectPermission')}</p>}
          {!publicThread && canWriteThread && !canReply && <p className="text-xs text-muted-foreground">{t('replyWindowClosed')}</p>}
          {inserted && !isDraftStale && (
            <p className="text-xs text-foreground" role="status" data-testid="contact-payment-reminder-inserted">
              {t('inserted')}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {!publicThread && canWriteThread && (
              <Button
                type="button"
                size="sm"
                className={TOUCH_BUTTON}
                disabled={!canInsertReply || isDraftStale || draftState.text.trim() === '' || wordingMutation.isPending}
                onClick={insertDraftIntoReply}
                data-testid="contact-payment-reminder-insert"
              >
                {t('insertReply')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={TOUCH_BUTTON}
              disabled={isDraftStale || draftState.text.trim() === '' || wordingMutation.isPending}
              onClick={() => void copyDraft()}
              data-testid="contact-payment-reminder-copy"
            >
              {!isDraftStale && copied ? t('copied') : t('copy')}
            </Button>
            {slug && (
              <Link
                to="/$slug/payment-reminders"
                params={{ slug }}
                className="inline-flex min-h-8 items-center text-xs text-link underline max-sm:min-h-11 pointer-coarse:min-h-11"
                data-testid="contact-payment-reminder-open-finance"
              >
                {t('openReminders')}
              </Link>
            )}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={TOUCH_BUTTON}
              disabled={wordingMutation.isPending}
              onClick={() => {
                wordingMutation.reset();
                setNoOverdueDirect(false);
                setDraftState(null);
              }}
              data-testid="contact-payment-reminder-close"
            >
              {t('close')}
            </Button>
          </div>
        </ProposalSurface>
      )}
    </div>
  );
}
