// SPDX-License-Identifier: AGPL-3.0-only
// Direct Sales Order creation and order list inside the Inbox right pane (#12121, Wave D1 Chat Commerce).
// - Works 100% with AI off and zero setup: create a confirmed DH-YYYY-NNNN sales order directly from an Inbox
//   conversation without a deal or quote (auto-creates and links a CRM contact when the thread has none).
// - Optional Dy tainted order-draft suggestion ("Goi y don tu tin nhan") runs only on user click, renders inside
//   ProposalSurface marked untrusted, and only pre-fills the editable form (never auto-creates or adds a chat UI).
// - Reuses DeliveryPanel (#11937), OrderShippingPanel (GHN #6823), and Finance invoice handoff (#2818) per order.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CURRENCY_MINOR_UNITS,
  QUOTE_DEFAULT_VAT,
  QUOTE_DESCRIPTION_MAX,
  QUOTE_LINES_MAX,
  QUOTE_UNIT_MAX,
  zBaseCurrency,
  type ChatOrderSuggested,
  type DirectOrderLineInput,
  type ItemBundleExpandResult,
  type PromoCodePreviewResult,
  type QuoteStockCatalogItem,
  type SalesOrderSourceChannel,
  type SalesOrderSummary,
} from '@ludy/kernel-contract';
import { Decimal, sumLineTotals, tryComputeLineTotals } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { handleInlineEscape } from '../lib/conversation-focus.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { DeliveryPanel } from './deal-orders.tsx';
import { OrderPaymentPanel } from './order-payment-panel.tsx';
import { OrderShippingPanel } from './order-shipping-card.tsx';
import { ProposalSurface } from './proposal-surface.tsx';
import { ComboBundlePicker } from './combo-bundle-picker.tsx';
import { financeModuleInstalled, useOrderInvoiceDraft } from './quote-sign-handoff.tsx';
import { buildStockLineDraft, computeLineStockWarning, QuoteStockPicker } from './quote-stock-picker.tsx';
import { ErrorText, Field, MoneyText } from './ui.tsx';

const VAT_RATES = ['0%', '5%', '8%', '10%', 'KCT', 'KKKNT'] as const;

type DirectLineDraft = {
  key: number;
  description: string;
  unit: string;
  quantity: string;
  unitPrice: string;
  // The canonical dot-decimal the system filled in (stock last-sold price or AI draft). While the field still shows
  // exactly that text, also after an edit was undone, it is not re-read as a locale string: "1.125" VND is not 1125 (#12309).
  systemUnitPrice?: string;
  vatRate: string;
  warrantyMonths: string;
  stockItemId: string | null;
  stockSku: string | null;
  stockOnHand: string | null;
  stockWarning: 'out_of_stock' | 'low_stock' | null;
  floorUnitPrice?: string | null;
  // Undiscounted catalog unit price, pre-rule price, and origin so qty-break re-resolution restores pre-rule price when qty drops below break and never compounds discounts.
  baseUnitPrice?: string | null;
  initialUnitPrice?: string;
  priceAppliedByRule?: boolean;
  priceOrigin?: 'catalog' | 'manual' | 'bundle';
  lastResolvedQty?: string | null;
};

type CreateDirectBody = {
  conversationId: string;
  partyId?: string;
  buyerName?: string;
  buyerPhone?: string;
  buyerAddress?: string;
  currency?: string;
  promoCode?: string;
  lines: DirectOrderLineInput[];
};

type PendingSubmitAttempt = {
  key: string;
  formFingerprint: string;
  body: CreateDirectBody;
};

let nextDraftKey = 1;

function emptyLine(defaultVat: string): DirectLineDraft {
  return {
    key: nextDraftKey++,
    description: '',
    unit: '',
    quantity: '1',
    unitPrice: '',
    vatRate: defaultVat,
    warrantyMonths: '',
    stockItemId: null,
    stockSku: null,
    stockOnHand: null,
    stockWarning: null,
  };
}

const QUANTITY_DECIMAL = /^\d{1,14}(?:\.\d{1,6})?$/;
const PRICE_DECIMAL = /^\d{1,16}(?:\.\d{1,8})?$/;
const PRICE_INTEGER = /^\d{1,16}$/;
const GROUPED_DOT_THOUSANDS = /^[1-9]\d{0,2}(?:\.\d{3})+$/;
const GROUPED_COMMA_THOUSANDS = /^[1-9]\d{0,2}(?:,\d{3})+$/;

function isGroupedThousands(value: string): boolean {
  return GROUPED_DOT_THOUSANDS.test(value) || GROUPED_COMMA_THOUSANDS.test(value);
}

function parseQuantityInput(raw: string): string | null {
  const compact = raw.trim().replace(/\s+/g, '');
  if (compact === '') return null;
  // Reject ambiguous grouped thousands like "1.000" or "1,000" so Vietnamese users never get 1 instead of 1000.
  if (isGroupedThousands(compact)) return null;
  const cleaned = compact.replace(',', '.');
  return QUANTITY_DECIMAL.test(cleaned) ? cleaned : null;
}

function parseUnitPriceInput(raw: string, minorUnits: number): string | null {
  const compact = raw.trim().replace(/\s+/g, '');
  if (compact === '') return null;
  if (minorUnits === 0) {
    const normalized = isGroupedThousands(compact) ? compact.replace(/[.,]/g, '') : compact;
    return PRICE_INTEGER.test(normalized) ? normalized : null;
  }
  // For fractional currencies (e.g. USD), canonical dot-decimals ("0.125", "1.125") are always decimals, never grouped thousands.
  if (PRICE_DECIMAL.test(compact)) return compact;
  // Reject ambiguous comma-grouped thousands like "1,000" in fractional currencies; allow unambiguous comma decimals like "1,25".
  if (GROUPED_COMMA_THOUSANDS.test(compact)) return null;
  const commaDecimal = compact.replace(',', '.');
  return PRICE_DECIMAL.test(commaDecimal) ? commaDecimal : null;
}

function resolveLineUnitPrice(line: DirectLineDraft, minorUnits: number): string | null {
  if (line.unitPrice === line.systemUnitPrice && PRICE_DECIMAL.test(line.unitPrice)) return line.unitPrice;
  return parseUnitPriceInput(line.unitPrice, minorUnits);
}

function computeDraftTotals(
  lines: readonly DirectLineDraft[],
  currency: string,
): { subtotal: string; vatAmount: string; total: string } {
  const minorUnits = CURRENCY_MINOR_UNITS[currency.trim().toUpperCase()] ?? 0;
  const computed: Array<{ amount: string; vatAmount: string }> = [];
  for (const line of lines) {
    const qty = parseQuantityInput(line.quantity);
    const price = resolveLineUnitPrice(line, minorUnits);
    if (!qty || !price) continue;
    const calc = tryComputeLineTotals({
      quantity: qty,
      unitPrice: price,
      discountPercent: '0',
      vatRate: line.vatRate,
      minorUnits,
    });
    if (calc) {
      computed.push({ amount: calc.amount, vatAmount: calc.vatAmount });
    }
  }
  return sumLineTotals(computed);
}

function sourceChannelBadgeLabel(
  tOrders: ReturnType<typeof useTranslations<'quotes.orders'>>,
  channel: SalesOrderSourceChannel | null | undefined,
): string | null {
  if (!channel) return null;
  return tOrders(`sourceChannel.${channel}`);
}

type InboxOrderActionPanel = 'payment' | 'delivery' | 'shipping' | null;

function InboxOrderInvoiceButton({ orderId, canEdit }: { orderId: string; canEdit: boolean }) {
  const tOrders = useTranslations('quotes.orders');
  const { slug = '' } = useParams({ strict: false }) as { slug?: string };
  const withFinance = financeModuleInstalled();
  // Keep handoff lazy (enabled = false) so listing orders in Inbox never triggers N+1 handoff queries;
  // clicking the button fetches handoff + orderLines fresh inside draft.invoice.mutate().
  const draft = useOrderInvoiceDraft(orderId, false, undefined);
  if (!withFinance || !canEdit) return null;
  return (
    <div className="space-y-1">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className={TOUCH_BUTTON}
        loading={draft.invoice.isPending}
        disabled={draft.allSkipped}
        onClick={() => draft.invoice.mutate()}
        data-testid="inbox-order-invoice"
      >
        {tOrders('invoice')}
      </Button>
      {draft.invoice.isSuccess && (
        <p className="text-xs text-muted-foreground" data-testid="inbox-order-invoice-done">
          {tOrders('invoiceDone')}{' '}
          <Link to="/$slug/sales-invoices" params={{ slug }} className="text-link hover:underline">
            {tOrders('invoiceOpen')}
          </Link>
        </p>
      )}
      {draft.invoice.error && <ErrorText>{errorMessage(draft.invoice.error)}</ErrorText>}
    </div>
  );
}

function InboxOrderItem({
  order,
  canEdit,
  fallbackCurrency,
  conversationId,
}: {
  order: SalesOrderSummary;
  canEdit: boolean;
  fallbackCurrency: string;
  conversationId: string;
}) {
  const tOrders = useTranslations('quotes.orders');
  const { locale } = useLocaleSetting();
  const [panel, setPanel] = useState<InboxOrderActionPanel>(null);
  const confirmed = order.status === 'confirmed';
  const pendingConfirmation = order.status === 'pending_confirmation';
  const activeOrder = confirmed || pendingConfirmation;
  const channelLabel = sourceChannelBadgeLabel(tOrders, order.sourceChannel);
  const toggle = (next: Exclude<InboxOrderActionPanel, null>) => {
    setPanel((cur) => (cur === next ? null : next));
  };
  return (
    <li className="space-y-2 rounded-md border border-border bg-card p-2.5 text-xs" data-testid="inbox-order-row">
      <div className="flex flex-wrap items-start justify-between gap-1.5">
        <div className="min-w-0 space-y-0.5">
          <div className="flex flex-wrap items-center gap-1">
            <span className="font-semibold text-foreground">{order.number}</span>
            <Badge variant={confirmed ? 'success' : pendingConfirmation ? 'warning' : 'destructive'}>
              {tOrders(`status.${order.status}`)}
            </Badge>
            {channelLabel && <Badge variant="outline">{channelLabel}</Badge>}
            {activeOrder && order.paymentStatus === 'paid' && (
              <Badge variant="success" data-testid="inbox-order-payment-paid">
                {tOrders('paymentLink.paidBadge')}
              </Badge>
            )}
            {activeOrder && order.paymentStatus === 'proposed' && (
              <Badge variant="warning" data-testid="inbox-order-payment-proposed">
                {tOrders('paymentLink.proposedBadge')}
              </Badge>
            )}
          </div>
          <p className="text-muted-foreground">
            {tOrders('dateAndLines', { date: formatDate(order.orderDate, locale), count: String(order.lineCount) })}
          </p>
        </div>
        <MoneyText className="font-semibold text-foreground">
          {formatMoney(order.total, locale, order.currency ?? fallbackCurrency)}
        </MoneyText>
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant={panel === 'payment' ? 'secondary' : 'outline'}
          className={TOUCH_BUTTON}
          aria-expanded={panel === 'payment'}
          onClick={() => toggle('payment')}
          data-testid="inbox-order-payment-toggle"
        >
          {tOrders('paymentLink.open')}
        </Button>
        {confirmed && (
          <>
            <Button
              type="button"
              size="sm"
              variant={panel === 'delivery' ? 'secondary' : 'outline'}
              className={TOUCH_BUTTON}
              aria-expanded={panel === 'delivery'}
              onClick={() => toggle('delivery')}
              data-testid="inbox-order-delivery-toggle"
            >
              {tOrders('delivery.open')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={panel === 'shipping' ? 'secondary' : 'outline'}
              className={TOUCH_BUTTON}
              aria-expanded={panel === 'shipping'}
              onClick={() => toggle('shipping')}
              data-testid="inbox-order-shipping-toggle"
            >
              {tOrders('shipping.open')}
            </Button>
            <InboxOrderInvoiceButton orderId={order.id} canEdit={canEdit} />
          </>
        )}
      </div>
      {panel === 'payment' && (
        <OrderPaymentPanel
          orderId={order.id}
          orderNumber={order.number}
          orderStatus={order.status}
          version={order.version}
          canEdit={canEdit}
          conversationId={conversationId}
        />
      )}
      {confirmed && panel === 'delivery' && <DeliveryPanel orderId={order.id} canEdit={canEdit} />}
      {confirmed && panel === 'shipping' && <OrderShippingPanel orderId={order.id} orderNumber={order.number} canEdit={canEdit} />}
    </li>
  );
}

export function InboxDirectOrderSection({
  conversationId,
  partyId,
  defaultBuyerName,
  canWrite,
  paused = false,
}: {
  conversationId: string;
  partyId: string | null;
  defaultBuyerName: string;
  canWrite: boolean;
  paused?: boolean;
}) {
  const t = useTranslations('quotes.chatOrder');
  const tc = useTranslations('common');
  const { locale } = useLocaleSetting();
  const { slug = '' } = useParams({ strict: false }) as { slug?: string };
  const formId = useId();
  const withFinance = financeModuleInstalled();

  const org = useQuery(orpc.org.get.queryOptions());
  const quoteSetting = useQuery({
    ...orpc.crm.quotes.setting.queryOptions({ input: {} }),
    enabled: !paused,
  });
  const orgCurrency = org.data?.baseCurrency ?? 'VND';
  const orgMinorUnits = CURRENCY_MINOR_UNITS[orgCurrency.trim().toUpperCase()] ?? 0;
  const isGlobalPack = org.data?.localizationPack === 'global';
  const defaultVat = quoteSetting.data?.defaultVat ?? (isGlobalPack ? '0%' : QUOTE_DEFAULT_VAT);

  const ordersQuery = useQuery({
    ...orpc.crm.salesOrders.list.queryOptions({ input: { conversationId } }),
    enabled: !paused,
  });
  const orders = ordersQuery.data?.items ?? [];

  const [formOpen, setFormOpen] = useState(false);
  const partyPriceListQuery = useQuery({
    ...orpc.crm.priceLists.resolveForParty.queryOptions({
      input: { partyId: partyId ?? '', currency: orgCurrency },
    }),
    enabled: !paused && formOpen && partyId !== null,
    retry: false,
    staleTime: 30_000,
  });
  const activePriceList = partyPriceListQuery.data?.activePriceList ?? null;
  const hasActivePriceList = activePriceList !== null && activePriceList.source !== 'default';
  const definitelyNoPriceList = partyPriceListQuery.isSuccess && !hasActivePriceList;
  const [stockPickerOpen, setStockPickerOpen] = useState(false);
  const [buyerName, setBuyerName] = useState(defaultBuyerName);
  const [buyerPhone, setBuyerPhone] = useState('');
  const [buyerAddress, setBuyerAddress] = useState('');
  const [lines, setLines] = useState<DirectLineDraft[]>(() => [emptyLine(defaultVat)]);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [createdOrderNumber, setCreatedOrderNumber] = useState<string | null>(null);

  // Dy tainted order-draft state (never auto-runs; strictly user-triggered).
  const [suggestion, setSuggestion] = useState<ChatOrderSuggested | null>(null);
  const [suggestError, setSuggestError] = useState<unknown>(null);
  const [suggestionApplied, setSuggestionApplied] = useState(false);
  const suggestSeqRef = useRef(0);
  const submitAttempt = useRef<PendingSubmitAttempt | null>(null);
  const buyerNameDirtyRef = useRef(false);
  const linesTouchedRef = useRef(false);
  const latestDefaultsRef = useRef({ defaultBuyerName, defaultVat });
  latestDefaultsRef.current = { defaultBuyerName, defaultVat };

  useEffect(() => {
    suggestSeqRef.current += 1;
    submitAttempt.current = null;
    buyerNameDirtyRef.current = false;
    linesTouchedRef.current = false;
    setFormOpen(false);
    setStockPickerOpen(false);
    setBuyerName(latestDefaultsRef.current.defaultBuyerName);
    setBuyerPhone('');
    setBuyerAddress('');
    setLines([emptyLine(latestDefaultsRef.current.defaultVat)]);
    setValidationError(null);
    setCreatedOrderNumber(null);
    setSuggestion(null);
    setSuggestError(null);
    setSuggestionApplied(false);
  }, [conversationId]);

  useEffect(() => {
    if (!buyerNameDirtyRef.current) {
      setBuyerName(defaultBuyerName);
    }
  }, [defaultBuyerName]);

  useEffect(() => {
    if (!linesTouchedRef.current) {
      setLines((prev) => prev.map((row) => ({ ...row, vatRate: defaultVat })));
    }
  }, [defaultVat]);

  const suggestMutation = useMutation({
    mutationFn: async (seq: number) => {
      const parsedCurrency = zBaseCurrency.safeParse(orgCurrency);
      const res = await client.crm.salesOrders.chatSuggest({
        conversationId,
        ...(parsedCurrency.success ? { currency: parsedCurrency.data } : {}),
      });
      return { res, seq };
    },
    onMutate: () => {
      setSuggestError(null);
    },
    onSuccess: ({ res, seq }) => {
      if (suggestSeqRef.current !== seq) return;
      setSuggestion(res);
      setSuggestionApplied(false);
    },
    onError: (err, seq) => {
      if (suggestSeqRef.current !== seq) return;
      setSuggestError(err);
    },
  });

  const createMutation = useMutation({
    mutationFn: (payload: {
      conversationId: string;
      partyId?: string;
      buyerName?: string;
      buyerPhone?: string;
      buyerAddress?: string;
      promoCode?: string;
      currency?: string;
      lines: DirectOrderLineInput[];
      idempotencyKey: string;
    }) => {
      const parsedCurrency = payload.currency ? zBaseCurrency.safeParse(payload.currency) : null;
      return client.crm.salesOrders.createDirect({
        conversationId: payload.conversationId,
        ...(payload.partyId ? { partyId: payload.partyId } : {}),
        ...(payload.buyerName ? { buyerName: payload.buyerName } : {}),
        ...(payload.buyerPhone ? { buyerPhone: payload.buyerPhone } : {}),
        ...(payload.buyerAddress ? { buyerAddress: payload.buyerAddress } : {}),
        ...(payload.promoCode ? { promoCode: payload.promoCode } : {}),
        ...(parsedCurrency?.success ? { currency: parsedCurrency.data } : {}),
        lines: payload.lines,
        idempotencyKey: payload.idempotencyKey,
      });
    },
    onSuccess: (created) => {
      submitAttempt.current = null;
      buyerNameDirtyRef.current = false;
      linesTouchedRef.current = false;
      setCreatedOrderNumber(created.number);
      setFormOpen(false);
      setStockPickerOpen(false);
      setBuyerName(latestDefaultsRef.current.defaultBuyerName);
      setLines([emptyLine(defaultVat)]);
      setBuyerPhone('');
      setBuyerAddress('');
      setPromoCode('');
      setPromoPreview(null);
      setSuggestion(null);
      setSuggestionApplied(false);
      setValidationError(null);
      void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.loyalty.getParty.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.conversations.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.contacts.conversations.key() });
    },
    onError: (err) => {
      // Clear saved attempt only on a definitive 4xx server refusal (not timeout/rate-limit/5xx/network drop),
      // so retrying after a lost response replays the exact original idempotencyKey + body even if partyId refreshed.
      const status = typeof err === 'object' && err !== null && 'status' in err ? Number((err as { status?: unknown }).status) : Number.NaN;
      if (Number.isFinite(status) && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        submitAttempt.current = null;
      }
    },
  });

  const totals = useMemo(() => computeDraftTotals(lines, orgCurrency), [lines, orgCurrency]);
  const [promoCode, setPromoCode] = useState('');
  const [promoPreview, setPromoPreview] = useState<{ key: string; result: PromoCodePreviewResult } | null>(null);
  const currentPromoPreviewKey = `${promoCode.trim().toUpperCase()}|${totals.subtotal}|${totals.vatAmount}|${orgCurrency}|${partyId ?? ''}`;
  const activePromoPreview = promoPreview && promoPreview.key === currentPromoPreviewKey ? promoPreview.result : null;
  const previewPromoMutation = useMutation({
    mutationFn: async (key: string) => {
      const result = await client.crm.promoCodes.preview({
        code: promoCode.trim().toUpperCase(),
        subtotal: totals.subtotal,
        vatAmount: totals.vatAmount,
        currency: orgCurrency,
        ...(partyId ? { partyId } : {}),
      });
      return { key, result };
    },
    onSuccess: (entry) => setPromoPreview(entry),
  });
  const displayTotals = useMemo(() => {
    if (!activePromoPreview?.valid) {
      return { discountAmount: '0', total: totals.total };
    }
    const sub = new Decimal(totals.subtotal);
    const vat = new Decimal(totals.vatAmount);
    const disc = Decimal.min(new Decimal(activePromoPreview.discountAmount), sub);
    const net = sub.plus(vat).minus(disc);
    return {
      discountAmount: disc.toFixed(),
      total: net.greaterThan(0) ? net.toFixed() : '0',
    };
  }, [activePromoPreview, totals.subtotal, totals.total, totals.vatAmount]);

  const updateLine = (key: number, patch: Partial<DirectLineDraft>) => {
    linesTouchedRef.current = true;
    setLines((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));
    setValidationError(null);
  };

  const removeLine = (key: number) => {
    linesTouchedRef.current = true;
    setLines((prev) => (prev.length <= 1 ? prev : prev.filter((row) => row.key !== key)));
    setValidationError(null);
  };

  const resolveSeqRef = useRef(new Map<number, number>());
  const [pendingResolveCount, setPendingResolveCount] = useState(0);
  const [resolvingSubmit, setResolvingSubmit] = useState(false);
  const activeCurrencyRef = useRef(orgCurrency);
  activeCurrencyRef.current = orgCurrency;
  const activePartyRef = useRef(partyId);
  activePartyRef.current = partyId;
  const activeConversationRef = useRef(conversationId);
  activeConversationRef.current = conversationId;

  const applyResolvedPriceForLine = (
    lineKey: number,
    req: {
      stockItemId?: string | null;
      description?: string | null;
      unit?: string | null;
      quantity: string;
      baseUnitPrice?: string | null;
    },
    overwritePrice: boolean,
  ) => {
    if (!partyId || definitelyNoPriceList) return;
    const qtyClean = parseQuantityInput(req.quantity);
    if (!qtyClean) return;
    const baseClean = req.baseUnitPrice ? parseUnitPriceInput(req.baseUnitPrice, orgMinorUnits) : null;
    const reqCurrency = orgCurrency;
    const reqPartyId = partyId;
    const reqConversationId = conversationId;
    const reqSeq = (resolveSeqRef.current.get(lineKey) ?? 0) + 1;
    resolveSeqRef.current.set(lineKey, reqSeq);
    setPendingResolveCount((c) => c + 1);
    void client.crm.priceLists
      .resolveForParty({
        partyId: reqPartyId,
        currency: reqCurrency,
        lines: [
          {
            stockItemId: req.stockItemId ?? null,
            description: req.description ?? null,
            unit: req.unit ?? null,
            quantity: qtyClean,
            baseUnitPrice: baseClean,
          },
        ],
      })
      .then((res) => {
        if (
          resolveSeqRef.current.get(lineKey) !== reqSeq ||
          activeCurrencyRef.current !== reqCurrency ||
          activePartyRef.current !== reqPartyId ||
          activeConversationRef.current !== reqConversationId
        ) {
          return;
        }
        const hit = res.resolvedLines[0];
        if (!hit) return;
        setLines((prev) =>
          prev.map((row) => {
            if (row.key !== lineKey) return row;
            if (row.priceOrigin !== 'catalog' || parseQuantityInput(row.quantity) !== qtyClean) return row;
            const nextFloor = hit.floorUnitPrice ?? null;
            if (overwritePrice && hit.resolvedUnitPrice !== null && hit.appliedRule !== 'none') {
              return {
                ...row,
                unitPrice: hit.resolvedUnitPrice,
                systemUnitPrice: hit.resolvedUnitPrice,
                priceAppliedByRule: true,
                floorUnitPrice: nextFloor,
                lastResolvedQty: qtyClean,
              };
            }
            if (overwritePrice && row.priceAppliedByRule) {
              return {
                ...row,
                unitPrice: row.initialUnitPrice ?? '',
                systemUnitPrice: row.initialUnitPrice ?? '',
                priceAppliedByRule: false,
                floorUnitPrice: nextFloor,
                lastResolvedQty: qtyClean,
              };
            }
            return { ...row, floorUnitPrice: nextFloor, lastResolvedQty: qtyClean };
          }),
        );
      })
      .catch(() => {
        // Non-blocking price preview lookup.
      })
      .finally(() => {
        setPendingResolveCount((c) => Math.max(0, c - 1));
      });
  };

  const insertExpandedBundle = (expanded: ItemBundleExpandResult) => {
    if (expanded.currency.trim().toUpperCase() !== activeCurrencyRef.current.trim().toUpperCase()) return;
    linesTouchedRef.current = true;
    const nextRows: DirectLineDraft[] = expanded.lines.map((l) => ({
      key: nextDraftKey++,
      description: l.description,
      unit: l.unit ?? '',
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      systemUnitPrice: l.unitPrice,
      vatRate: l.vatRate,
      warrantyMonths: '',
      stockItemId: l.stockItemId,
      stockSku: null,
      stockOnHand: null,
      stockWarning: null,
      floorUnitPrice: l.floorUnitPrice,
      baseUnitPrice: null,
      priceOrigin: 'bundle',
      lastResolvedQty: l.quantity,
    }));
    setLines((prev) => {
      const onlyBlank = prev.length === 1 && prev[0]!.description.trim() === '' && prev[0]!.unitPrice.trim() === '';
      if (onlyBlank) return nextRows.slice(0, QUOTE_LINES_MAX);
      return [...prev, ...nextRows].slice(0, QUOTE_LINES_MAX);
    });
    setValidationError(null);
  };

  const expandSuggestedBundleMutation = useMutation({
    mutationFn: (bundleId: string) =>
      client.crm.bundles.expand({
        bundleId,
        ...(partyId ? { partyId } : {}),
        currency: orgCurrency,
      }),
    onSuccess: (expanded) => {
      insertExpandedBundle(expanded);
      setSuggestionApplied(true);
    },
    onError: (err) => setSuggestError(err),
  });

  const insertStockItem = (item: QuoteStockCatalogItem) => {
    linesTouchedRef.current = true;
    const built = buildStockLineDraft(item, orgCurrency, defaultVat);
    const newKey = nextDraftKey++;
    const nextRow: DirectLineDraft = {
      key: newKey,
      description: built.description,
      unit: built.unit ?? '',
      quantity: built.quantity,
      unitPrice: built.unitPrice,
      systemUnitPrice: built.unitPrice,
      vatRate: defaultVat,
      warrantyMonths: '',
      stockItemId: built.stockItemId,
      stockSku: built.stockSku,
      stockOnHand: built.stockOnHand ?? null,
      stockWarning: built.stockWarning,
      floorUnitPrice: null,
      // Never use lastSoldPrice as a percentage base (it may already be discounted); only fixed price-list rules override stock lines.
      baseUnitPrice: null,
      initialUnitPrice: built.unitPrice,
      priceAppliedByRule: false,
      priceOrigin: 'catalog',
      lastResolvedQty: null,
    };
    setLines((prev) => {
      const onlyBlank = prev.length === 1 && prev[0]!.description.trim() === '' && prev[0]!.unitPrice.trim() === '';
      if (onlyBlank) return [nextRow];
      if (prev.length >= QUOTE_LINES_MAX) return prev;
      return [...prev, nextRow];
    });
    setValidationError(null);
    applyResolvedPriceForLine(
      newKey,
      {
        stockItemId: built.stockItemId,
        description: built.description,
        unit: built.unit || null,
        quantity: built.quantity,
        baseUnitPrice: null,
      },
      true,
    );
  };

  const applySuggestion = () => {
    if (!suggestion || suggestion.ai !== 'used') return;
    if (suggestion.buyerName && suggestion.buyerName.trim() !== '') {
      buyerNameDirtyRef.current = true;
      setBuyerName(suggestion.buyerName);
    }
    if (partyId === null && suggestion.buyerPhone && suggestion.buyerPhone.trim() !== '') {
      setBuyerPhone(suggestion.buyerPhone);
    }
    if (suggestion.buyerAddress && suggestion.buyerAddress.trim() !== '') setBuyerAddress(suggestion.buyerAddress);
    if (suggestion.lines.length > 0) {
      linesTouchedRef.current = true;
      setLines(
        suggestion.lines.slice(0, QUOTE_LINES_MAX).map((l) => ({
          key: nextDraftKey++,
          description: l.description,
          unit: l.unit ?? '',
          quantity: l.quantity,
          unitPrice: l.unitPrice ?? '',
          systemUnitPrice: l.unitPrice ?? '',
          vatRate: l.vatRate ?? defaultVat,
          warrantyMonths: '',
          stockItemId: l.stockItemId ?? null,
          stockSku: l.stockSku ?? null,
          stockOnHand: l.stockOnHand ?? null,
          stockWarning: l.stockWarning ?? null,
          floorUnitPrice: l.floorUnitPrice ?? null,
          baseUnitPrice: null,
          priceOrigin: 'manual',
          lastResolvedQty: l.quantity,
        })),
      );
    }
    if (suggestion.suggestedPromo?.valid) {
      setPromoCode(suggestion.suggestedPromo.code);
      setPromoPreview(null);
    }
    setSuggestionApplied(true);
    setValidationError(null);
  };

  const flushUnresolvedCatalogLines = async (): Promise<
    { ok: true; lines: DirectLineDraft[]; priceChanged: boolean } | { ok: false; error: unknown }
  > => {
    if (!partyId || definitelyNoPriceList) return { ok: true, lines, priceChanged: false };
    const dirtyEntries: Array<{ row: DirectLineDraft; qtyClean: string; baseClean: string | null }> = [];
    for (const row of lines) {
      if (row.priceOrigin !== 'catalog') continue;
      const qtyClean = parseQuantityInput(row.quantity);
      if (!qtyClean || qtyClean === (row.lastResolvedQty ?? '')) continue;
      const baseClean = row.baseUnitPrice ? parseUnitPriceInput(row.baseUnitPrice, orgMinorUnits) : null;
      dirtyEntries.push({ row, qtyClean, baseClean });
    }
    if (dirtyEntries.length === 0) return { ok: true, lines, priceChanged: false };
    const reqCurrency = orgCurrency;
    const reqPartyId = partyId;
    const reqConversationId = conversationId;
    setResolvingSubmit(true);
    try {
      const res = await client.crm.priceLists.resolveForParty({
        partyId: reqPartyId,
        currency: reqCurrency,
        lines: dirtyEntries.map(({ row, qtyClean, baseClean }) => ({
          lineKey: String(row.key),
          stockItemId: row.stockItemId ?? null,
          description: row.description || null,
          unit: row.unit.trim() || null,
          quantity: qtyClean,
          baseUnitPrice: baseClean,
        })),
      });
      if (
        activeCurrencyRef.current !== reqCurrency ||
        activePartyRef.current !== reqPartyId ||
        activeConversationRef.current !== reqConversationId
      ) {
        return { ok: false, error: new Error('Conversation or currency changed during price resolution') };
      }
      const hitsByKey = new Map(res.resolvedLines.map((h) => [h.lineKey, h]));
      const qtyByKey = new Map(dirtyEntries.map((d) => [String(d.row.key), d.qtyClean]));
      let priceChanged = false;
      const updated = lines.map((row) => {
        const hit = hitsByKey.get(String(row.key));
        const qtyClean = qtyByKey.get(String(row.key));
        if (!hit || !qtyClean || row.priceOrigin !== 'catalog') return row;
        const nextFloor = hit.floorUnitPrice ?? null;
        if (hit.resolvedUnitPrice !== null && hit.appliedRule !== 'none') {
          if (hit.resolvedUnitPrice !== row.unitPrice) priceChanged = true;
          return {
            ...row,
            unitPrice: hit.resolvedUnitPrice,
            systemUnitPrice: hit.resolvedUnitPrice,
            priceAppliedByRule: true,
            floorUnitPrice: nextFloor,
            lastResolvedQty: qtyClean,
          };
        }
        if (row.priceAppliedByRule) {
          const restoredPrice = row.initialUnitPrice ?? '';
          if (restoredPrice !== row.unitPrice) priceChanged = true;
          return {
            ...row,
            unitPrice: restoredPrice,
            systemUnitPrice: restoredPrice,
            priceAppliedByRule: false,
            floorUnitPrice: nextFloor,
            lastResolvedQty: qtyClean,
          };
        }
        return { ...row, floorUnitPrice: nextFloor, lastResolvedQty: qtyClean };
      });
      setLines(updated);
      return { ok: true, lines: updated, priceChanged };
    } catch (err) {
      return { ok: false, error: err };
    } finally {
      setResolvingSubmit(false);
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (pendingResolveCount > 0 || resolvingSubmit) return;
    const cleanedName = buyerName.trim();
    if (!partyId && cleanedName === '') {
      setValidationError(t('buyerNameRequired'));
      return;
    }
    const flushed = await flushUnresolvedCatalogLines();
    if (!flushed.ok) {
      setValidationError(errorMessage(flushed.error));
      return;
    }
    if (flushed.priceChanged) {
      setValidationError(t('priceUpdatedReview'));
      return;
    }
    const effectiveLines = flushed.lines;
    const prepared: DirectOrderLineInput[] = [];
    for (const line of effectiveLines) {
      const desc = line.description.trim();
      const qty = parseQuantityInput(line.quantity);
      const price = resolveLineUnitPrice(line, orgMinorUnits);
      if (!desc) {
        setValidationError(t('lineDescRequired'));
        return;
      }
      if (!qty || !price) {
        setValidationError(t('lineNumbersInvalid'));
        return;
      }
      const warrantyRaw = line.warrantyMonths.trim();
      let warrantyMonths: number | null = null;
      if (warrantyRaw !== '') {
        const warrantyParsed = /^\d{1,3}$/.test(warrantyRaw) ? Number(warrantyRaw) : Number.NaN;
        if (!Number.isInteger(warrantyParsed) || warrantyParsed < 1 || warrantyParsed > 120) {
          setValidationError(t('lineNumbersInvalid'));
          return;
        }
        warrantyMonths = warrantyParsed;
      }
      prepared.push({
        kind: 'item',
        description: desc,
        ...(line.unit.trim() ? { unit: line.unit.trim() } : {}),
        quantity: qty,
        unitPrice: price,
        discountPercent: '0',
        vatRate: line.vatRate,
        ...(line.stockItemId ? { stockItemId: line.stockItemId } : {}),
        ...(warrantyMonths !== null ? { warrantyMonths } : {}),
      });
    }
    if (prepared.length === 0) {
      setValidationError(t('lineDescRequired'));
      return;
    }
    setValidationError(null);
    // Fingerprint only user-entered fields (excluding server-refetched partyId) so a retry after a lost response
    // on an auto-linked thread replays the exact original body + idempotencyKey without creating a duplicate order.
    const normalizedPromo = promoCode.trim().toUpperCase();
    const formFingerprint = JSON.stringify({
      conversationId,
      buyerName: cleanedName,
      buyerPhone: buyerPhone.trim(),
      buyerAddress: buyerAddress.trim(),
      promoCode: normalizedPromo,
      currency: orgCurrency,
      lines: prepared,
    });
    if (submitAttempt.current !== null && submitAttempt.current.formFingerprint === formFingerprint) {
      createMutation.mutate({ ...submitAttempt.current.body, idempotencyKey: submitAttempt.current.key });
      return;
    }
    const body: CreateDirectBody = {
      conversationId,
      ...(partyId ? { partyId } : {}),
      ...(cleanedName ? { buyerName: cleanedName } : {}),
      ...(partyId === null && buyerPhone.trim() ? { buyerPhone: buyerPhone.trim() } : {}),
      ...(buyerAddress.trim() ? { buyerAddress: buyerAddress.trim() } : {}),
      ...(normalizedPromo ? { promoCode: normalizedPromo } : {}),
      currency: orgCurrency,
      lines: prepared,
    };
    const key = crypto.randomUUID();
    submitAttempt.current = { key, formFingerprint, body };
    createMutation.mutate({ ...body, idempotencyKey: key });
  };

  return (
    <DisclosureCard
      title={t('sectionTitle')}
      badge={orders.length > 0 ? <Badge variant="outline" className="tabular-nums">{orders.length}</Badge> : undefined}
      defaultOpen={orders.length > 0 || formOpen}
    >
      <div className="space-y-2.5" data-testid="inbox-direct-order-section">
        {createdOrderNumber && (
          <p role="status" className="rounded-md border border-border bg-muted/40 p-2 text-xs text-foreground" data-testid="inbox-order-created-status">
            {t('createdNotice', { number: createdOrderNumber })}
          </p>
        )}

        {canWrite && !paused && !formOpen && (
          <Button
            type="button"
            size="sm"
            variant="default"
            className={`w-full ${TOUCH_BUTTON}`}
            onClick={() => {
              setFormOpen(true);
              setCreatedOrderNumber(null);
            }}
            data-testid="inbox-order-open-form"
          >
            {t('openForm')}
          </Button>
        )}

        {canWrite && !paused && formOpen && (
          <form
            id={formId}
            className="space-y-2.5 rounded-md border border-border bg-muted/20 p-2.5"
            aria-label={t('formTitle')}
            data-testid="inbox-direct-order-form"
            onKeyDown={(e) => handleInlineEscape(e, () => setFormOpen(false), createMutation.isPending)}
            onSubmit={handleSubmit}
          >
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <h4 className="text-xs font-semibold text-foreground">{t('formTitle')}</h4>
                {hasActivePriceList && activePriceList && (
                  <Badge variant="secondary" data-testid="inbox-order-price-list-badge">
                    {activePriceList.source === 'loyalty_tier_price_list'
                      ? t('priceListLoyaltyBadge', {
                          name: activePriceList.priceListName ?? activePriceList.priceListCode ?? '',
                          tier: activePriceList.loyaltyTierName ?? '',
                        })
                      : t('priceListContactBadge', {
                          name: activePriceList.priceListName ?? activePriceList.priceListCode ?? '',
                        })}
                  </Badge>
                )}
              </div>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className={TOUCH_BUTTON}
                disabled={createMutation.isPending}
                onClick={() => setFormOpen(false)}
                data-testid="inbox-order-close-form"
              >
                {tc('cancel')}
              </Button>
            </div>

            {/* Optional Dy tainted order-draft suggestion: strictly user-triggered, never auto-creates, zero chat UI. */}
            <ProposalSurface proposed className="space-y-2 p-2.5" data-testid="inbox-order-suggest-panel">
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={TOUCH_BUTTON}
                  loading={suggestMutation.isPending}
                  disabled={suggestMutation.isPending || createMutation.isPending}
                  onClick={() => {
                    const seq = suggestSeqRef.current + 1;
                    suggestSeqRef.current = seq;
                    suggestMutation.mutate(seq);
                  }}
                  data-testid="inbox-order-suggest-button"
                >
                  {t('suggest.button')}
                </Button>
                <span className="text-xs text-muted-foreground">{t('suggest.hint')}</span>
              </div>
              {suggestError !== null && <ErrorText>{errorMessage(suggestError)}</ErrorText>}
              {suggestion !== null && (
                <p className="text-xs text-foreground" role="status" data-testid="inbox-order-suggest-state" data-state={suggestion.ai}>
                  {t(`suggest.state.${suggestion.ai}`)}
                </p>
              )}
              {suggestion?.appliedPriceList && suggestion.appliedPriceList.source !== 'default' && (
                <div className="flex flex-wrap items-center gap-1" data-testid="inbox-order-suggest-price-list">
                  <Badge variant="secondary">
                    {suggestion.appliedPriceList.source === 'loyalty_tier_price_list'
                      ? t('priceListLoyaltyBadge', {
                          name: suggestion.appliedPriceList.priceListName ?? suggestion.appliedPriceList.priceListCode ?? '',
                          tier: suggestion.appliedPriceList.loyaltyTierName ?? '',
                        })
                      : t('priceListContactBadge', {
                          name: suggestion.appliedPriceList.priceListName ?? suggestion.appliedPriceList.priceListCode ?? '',
                        })}
                  </Badge>
                </div>
              )}
              {suggestion?.suggestedBundles && suggestion.suggestedBundles.length > 0 && (
                <div className="space-y-1" data-testid="inbox-order-suggest-bundles">
                  <p className="text-xs font-medium text-foreground">{t('suggest.bundlesTitle')}</p>
                  <ul className="space-y-1">
                    {suggestion.suggestedBundles.map((b) => (
                      <li
                        key={b.bundleId}
                        className="flex flex-wrap items-center justify-between gap-1.5 rounded border border-border/70 bg-background p-2 text-xs"
                      >
                        <div className="min-w-0">
                          <span className="font-medium text-foreground">{b.name}</span>{' '}
                          <Badge variant="outline">{b.code}</Badge>
                          <p className="text-muted-foreground tabular-nums">
                            {formatMoney(b.estimatedTotal, locale, b.currency)}
                          </p>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={TOUCH_BUTTON}
                          loading={expandSuggestedBundleMutation.isPending}
                          disabled={lines.length + b.lineCount > QUOTE_LINES_MAX}
                          onClick={() => expandSuggestedBundleMutation.mutate(b.bundleId)}
                          data-testid={`inbox-order-insert-bundle-${b.code}`}
                        >
                          {t('suggest.insertBundle')}
                        </Button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {suggestion?.suggestedPromo && (
                <div className="flex flex-wrap items-center justify-between gap-1.5 rounded border border-border/70 bg-background p-2 text-xs" data-testid="inbox-order-suggested-promo">
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      <Badge variant={suggestion.suggestedPromo.valid ? 'success' : 'warning'}>
                        {suggestion.suggestedPromo.code}
                      </Badge>
                      <span className="font-medium text-foreground">{suggestion.suggestedPromo.name}</span>
                    </div>
                    {!suggestion.suggestedPromo.valid && suggestion.suggestedPromo.reason && (
                      <p className="text-muted-foreground">{suggestion.suggestedPromo.reason}</p>
                    )}
                  </div>
                  {suggestion.suggestedPromo.valid && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={TOUCH_BUTTON}
                      onClick={() => {
                        setPromoCode(suggestion.suggestedPromo!.code);
                        setPromoPreview(null);
                      }}
                      data-testid="inbox-order-apply-suggested-promo"
                    >
                      {t('promoUseSuggested')}
                    </Button>
                  )}
                </div>
              )}
              {suggestion !== null && suggestion.ai === 'used' && (
                <div className="space-y-1.5 text-xs" data-testid="inbox-order-suggest-card">
                  {(suggestion.buyerName || suggestion.buyerPhone || suggestion.buyerAddress) && (
                    <dl className="space-y-0.5 rounded border border-border/70 bg-background p-2">
                      {suggestion.buyerName && (
                        <div>
                          <dt className="inline text-muted-foreground">{t('buyerName')}: </dt>
                          <dd className="inline font-medium text-foreground">{suggestion.buyerName}</dd>
                        </div>
                      )}
                      {suggestion.buyerPhone && (
                        <div>
                          <dt className="inline text-muted-foreground">{t('buyerPhone')}: </dt>
                          <dd className="inline font-medium text-foreground">{suggestion.buyerPhone}</dd>
                        </div>
                      )}
                      {suggestion.buyerAddress && (
                        <div>
                          <dt className="inline text-muted-foreground">{t('buyerAddress')}: </dt>
                          <dd className="inline font-medium text-foreground">{suggestion.buyerAddress}</dd>
                        </div>
                      )}
                    </dl>
                  )}
                  {suggestion.lines.length > 0 && (
                    <ul className="space-y-1" aria-label={t('suggest.linesLabel')}>
                      {suggestion.lines.map((line, idx) => (
                        <li key={`${line.description}-${idx}`} className="rounded border border-border/70 bg-background p-2">
                          <div className="flex flex-wrap items-center justify-between gap-1">
                            <span className="font-medium text-foreground">{line.description}</span>
                            {line.stockWarning && (
                              <Badge variant={line.stockWarning === 'out_of_stock' ? 'destructive' : 'warning'}>
                                {t(`suggest.stock.${line.stockWarning}`)}
                              </Badge>
                            )}
                          </div>
                          <p className="text-muted-foreground">
                            {line.quantity} {line.unit ?? ''} ·{' '}
                            {line.unitPrice !== null
                              ? `${formatMoney(line.unitPrice, locale, orgCurrency)}${line.priceFrom ? ` (${t(`suggest.priceFrom.${line.priceFrom}`)})` : ''}`
                              : t('suggest.priceEmpty')}
                          </p>
                          {line.belowFloor && line.floorUnitPrice && (
                            <Badge variant="warning" className="mt-1" data-testid="inbox-order-suggest-below-floor">
                              {t('belowFloorWarning', {
                                floor: formatMoney(line.floorUnitPrice, locale, orgCurrency),
                              })}
                            </Badge>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={TOUCH_BUTTON}
                      onClick={applySuggestion}
                      data-testid="inbox-order-suggest-apply"
                    >
                      {t('suggest.apply')}
                    </Button>
                    {suggestionApplied && (
                      <span className="text-xs text-muted-foreground" role="status">
                        {t('suggest.applied')}
                      </span>
                    )}
                  </div>
                </div>
              )}
            </ProposalSurface>

            {partyId === null && <p className="text-xs text-muted-foreground">{t('autoContactHint')}</p>}

            <div className="space-y-2">
              <Field label={t('buyerName')}>
                {(c) => (
                  <Input
                    {...c}
                    value={buyerName}
                    maxLength={400}
                    required={partyId === null}
                    placeholder={t('buyerNamePlaceholder')}
                    onChange={(e) => {
                      buyerNameDirtyRef.current = true;
                      setBuyerName(e.target.value);
                      setValidationError(null);
                    }}
                    data-testid="inbox-order-buyer-name"
                  />
                )}
              </Field>
              {partyId === null && (
                <Field label={t('buyerPhone')}>
                  {(c) => (
                    <Input
                      {...c}
                      type="tel"
                      value={buyerPhone}
                      maxLength={40}
                      placeholder={t('buyerPhonePlaceholder')}
                      onChange={(e) => setBuyerPhone(e.target.value)}
                      data-testid="inbox-order-buyer-phone"
                    />
                  )}
                </Field>
              )}
              <Field label={t('buyerAddress')}>
                {(c) => (
                  <Input
                    {...c}
                    value={buyerAddress}
                    maxLength={500}
                    placeholder={t('buyerAddressPlaceholder')}
                    onChange={(e) => setBuyerAddress(e.target.value)}
                    data-testid="inbox-order-buyer-address"
                  />
                )}
              </Field>
            </div>

            {withFinance && (
              <div className="space-y-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={TOUCH_BUTTON}
                  aria-expanded={stockPickerOpen}
                  onClick={() => setStockPickerOpen((open) => !open)}
                  data-testid="inbox-order-stock-picker-toggle"
                >
                  {stockPickerOpen ? t('hideStockPicker') : t('showStockPicker')}
                </Button>
                {stockPickerOpen && (
                  <QuoteStockPicker
                    partyId={partyId ?? undefined}
                    currency={orgCurrency}
                    room={QUOTE_LINES_MAX - lines.length}
                    onInsert={insertStockItem}
                  />
                )}
              </div>
            )}

            <ComboBundlePicker
              compact
              partyId={partyId}
              currency={orgCurrency}
              room={QUOTE_LINES_MAX - lines.length}
              onInsert={insertExpandedBundle}
            />

            <div className="space-y-2" data-testid="inbox-order-lines">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">{t('linesTitle')}</span>
                {lines.length < QUOTE_LINES_MAX && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={TOUCH_BUTTON}
                    onClick={() => setLines((prev) => [...prev, emptyLine(defaultVat)])}
                    data-testid="inbox-order-add-line"
                  >
                    {t('addLine')}
                  </Button>
                )}
              </div>
              {lines.map((line, index) => (
                <div key={line.key} className="space-y-1.5 rounded-md border border-border bg-background p-2" data-testid="inbox-order-line">
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t('lineLabel', { no: String(index + 1) })}
                      {line.stockSku ? ` · ${line.stockSku}` : ''}
                    </span>
                    {lines.length > 1 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={TOUCH_BUTTON}
                        aria-label={t('removeLineOf', { no: String(index + 1) })}
                        onClick={() => removeLine(line.key)}
                        data-testid="inbox-order-remove-line"
                      >
                        {t('removeLine')}
                      </Button>
                    )}
                  </div>
                  <Input
                    aria-label={t('lineDescriptionLabel', { no: String(index + 1) })}
                    placeholder={t('lineDescriptionPlaceholder')}
                    maxLength={QUOTE_DESCRIPTION_MAX}
                    value={line.description}
                    onChange={(e) => updateLine(line.key, { description: e.target.value })}
                    data-testid={`inbox-order-line-desc-${index}`}
                  />
                  <div className="grid grid-cols-2 gap-1.5">
                    <Input
                      aria-label={t('lineQuantityLabel', { no: String(index + 1) })}
                      placeholder={t('lineQuantityPlaceholder')}
                      inputMode="decimal"
                      value={line.quantity}
                      onChange={(e) => updateLine(line.key, { quantity: e.target.value })}
                      onBlur={() => {
                        if (
                          !definitelyNoPriceList &&
                          line.priceOrigin === 'catalog' &&
                          parseQuantityInput(line.quantity) !== (line.lastResolvedQty ?? '')
                        ) {
                          applyResolvedPriceForLine(
                            line.key,
                            {
                              stockItemId: line.stockItemId,
                              description: line.description,
                              unit: line.unit.trim() || null,
                              quantity: line.quantity,
                              baseUnitPrice: line.baseUnitPrice ?? null,
                            },
                            true,
                          );
                        }
                      }}
                      data-testid={`inbox-order-line-qty-${index}`}
                    />
                    <Input
                      aria-label={t('lineUnitLabel', { no: String(index + 1) })}
                      placeholder={t('lineUnitPlaceholder')}
                      maxLength={QUOTE_UNIT_MAX}
                      value={line.unit}
                      onChange={(e) => updateLine(line.key, { unit: e.target.value })}
                      data-testid={`inbox-order-line-unit-${index}`}
                    />
                  </div>
                  <div className="grid grid-cols-[minmax(0,1fr)_5.5rem] gap-1.5">
                    <Input
                      aria-label={t('linePriceLabel', { no: String(index + 1) })}
                      placeholder={t('linePricePlaceholder', { currency: orgCurrency })}
                      inputMode="decimal"
                      value={line.unitPrice}
                      onChange={(e) => updateLine(line.key, { unitPrice: e.target.value, priceOrigin: 'manual', priceAppliedByRule: false })}
                      data-testid={`inbox-order-line-price-${index}`}
                    />
                    <NativeSelect
                      aria-label={t('lineVatLabel', { no: String(index + 1) })}
                      value={line.vatRate}
                      onChange={(e) => updateLine(line.key, { vatRate: e.target.value })}
                      data-testid={`inbox-order-line-vat-${index}`}
                    >
                      {(VAT_RATES as readonly string[]).includes(line.vatRate) ? null : (
                        <NativeSelectOption value={line.vatRate}>{line.vatRate}</NativeSelectOption>
                      )}
                      {VAT_RATES.map((rate) => (
                        <NativeSelectOption key={rate} value={rate}>
                          {rate}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                  <Input
                    aria-label={t('lineWarrantyLabel', { no: String(index + 1) })}
                    placeholder={t('lineWarrantyPlaceholder')}
                    inputMode="numeric"
                    value={line.warrantyMonths}
                    onChange={(e) =>
                      updateLine(line.key, {
                        warrantyMonths: e.target.value.replace(/[^\d]/g, '').slice(0, 3),
                      })
                    }
                    data-testid={`inbox-order-line-warranty-${index}`}
                  />
                  {line.floorUnitPrice && (() => {
                    const parsedPrice = resolveLineUnitPrice(line, orgMinorUnits);
                    if (!parsedPrice) return null;
                    if (!new Decimal(parsedPrice).lessThan(new Decimal(line.floorUnitPrice))) return null;
                    return (
                      <Badge
                        variant="warning"
                        data-testid={`inbox-order-line-below-floor-${index}`}
                      >
                        {t('belowFloorWarning', {
                          floor: formatMoney(line.floorUnitPrice, locale, orgCurrency),
                        })}
                      </Badge>
                    );
                  })()}
                  {(() => {
                    const effectiveWarning =
                      line.stockOnHand !== null
                        ? computeLineStockWarning(parseQuantityInput(line.quantity) ?? line.quantity, line.stockOnHand)
                        : line.stockWarning;
                    return effectiveWarning ? (
                      <Badge
                        variant={effectiveWarning === 'out_of_stock' ? 'destructive' : 'warning'}
                        data-testid={`inbox-order-line-stock-warning-${index}`}
                      >
                        {t(`suggest.stock.${effectiveWarning}`)}
                      </Badge>
                    ) : null;
                  })()}
                </div>
              ))}
            </div>

            <div className="space-y-1.5" data-testid="inbox-order-promo-box">
              <div className="flex items-center gap-1.5">
                <Input
                  aria-label={t('promoLabel')}
                  placeholder={t('promoPlaceholder')}
                  maxLength={32}
                  value={promoCode}
                  onChange={(e) => {
                    setPromoCode(e.target.value.toUpperCase());
                    setPromoPreview(null);
                  }}
                  data-testid="inbox-order-promo-input"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={TOUCH_BUTTON}
                  loading={previewPromoMutation.isPending}
                  disabled={promoCode.trim().length < 3 || totals.subtotal === '0'}
                  onClick={() => previewPromoMutation.mutate(currentPromoPreviewKey)}
                  data-testid="inbox-order-promo-check"
                >
                  {t('promoCheck')}
                </Button>
              </div>
              {previewPromoMutation.error && <ErrorText>{errorMessage(previewPromoMutation.error)}</ErrorText>}
              {activePromoPreview && (
                <p
                  className={`text-xs ${activePromoPreview.valid ? 'text-foreground' : 'text-destructive'}`}
                  role="status"
                  data-testid="inbox-order-promo-preview"
                >
                  {activePromoPreview.valid
                    ? t('promoValid', {
                        code: activePromoPreview.code ?? promoCode.trim().toUpperCase(),
                        amount: formatMoney(activePromoPreview.discountAmount, locale, orgCurrency),
                      })
                    : activePromoPreview.reason}
                </p>
              )}
            </div>

            <dl className="space-y-0.5 rounded-md border border-border bg-background p-2 text-xs" data-testid="inbox-order-totals">
              <div className="flex items-center justify-between gap-2">
                <dt className="text-muted-foreground">{t('subtotal')}</dt>
                <dd><MoneyText>{formatMoney(totals.subtotal, locale, orgCurrency)}</MoneyText></dd>
              </div>
              <div className="flex items-center justify-between gap-2">
                <dt className="text-muted-foreground">{t('vat')}</dt>
                <dd data-testid="inbox-order-vat-value"><MoneyText>{formatMoney(totals.vatAmount, locale, orgCurrency)}</MoneyText></dd>
              </div>
              {displayTotals.discountAmount !== '0' && (
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted-foreground">{t('promoDiscount')}</dt>
                  <dd data-testid="inbox-order-promo-discount">
                    <MoneyText>-{formatMoney(displayTotals.discountAmount, locale, orgCurrency)}</MoneyText>
                  </dd>
                </div>
              )}
              <div className="flex items-center justify-between gap-2 font-semibold text-foreground">
                <dt>{t('total')}</dt>
                <dd data-testid="inbox-order-total-value"><MoneyText>{formatMoney(displayTotals.total, locale, orgCurrency)}</MoneyText></dd>
              </div>
            </dl>

            {validationError && <ErrorText>{validationError}</ErrorText>}
            {createMutation.error && <ErrorText>{errorMessage(createMutation.error)}</ErrorText>}

            <Button
              type="submit"
              size="sm"
              className={`w-full ${TOUCH_BUTTON}`}
              loading={createMutation.isPending || pendingResolveCount > 0 || resolvingSubmit}
              data-testid="inbox-order-submit"
            >
              {t('submit')}
            </Button>
          </form>
        )}

        {ordersQuery.error && <ErrorText>{errorMessage(ordersQuery.error)}</ErrorText>}
        {!ordersQuery.isPending && orders.length === 0 && !formOpen && (
          <p className="text-xs text-muted-foreground" data-testid="inbox-orders-empty">
            {t('empty')}
          </p>
        )}
        {orders.length > 0 && (
          <ul className="space-y-2" aria-label={t('listLabel')} data-testid="inbox-orders-list">
            {orders.map((order) => (
              <InboxOrderItem
                key={order.id}
                order={order}
                canEdit={canWrite}
                fallbackCurrency={orgCurrency}
                conversationId={conversationId}
              />
            ))}
          </ul>
        )}
        {orders.length > 0 && slug && (
          <Link
            to="/$slug/orders"
            params={{ slug }}
            className="inline-flex min-h-11 items-center text-xs text-link hover:underline"
            data-testid="inbox-orders-open-workspace"
          >
            {t('openOrdersWorkspace')}
          </Link>
        )}
      </div>
    </DisclosureCard>
  );
}
