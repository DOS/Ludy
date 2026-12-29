// SPDX-License-Identifier: AGPL-3.0-only
// The quotes of a deal and the quote editor (#2693, docs/plan/crm-quotes.md step Q1). "Tạo báo giá" makes a draft for the deal's customer in one click;
// the editor adds lines (typed, copied from an earlier quote to the customer, or started from the price the customer paid last time), shows the totals
// the way the server computes them, and saves. Nothing here sends a quote: sending is a later step, and a person always does it. The core works with AI
// off. The sales coworker's suggested lines (#2698) are a read the person asks for: each comes marked as the coworker's, with its price empty when no source
// holds one, and a person uses or drops it; a used line is only a line in this editor until the person saves.
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { Suspense, lazy, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CURRENCY_MINOR_UNITS,
  ORDER_LINE_INVOICE_ORDERS_MAX,
  PROJECT_CRM_SOURCE_LOOKUP_MAX,
  QUOTE_DESCRIPTION_MAX,
  QUOTE_LINES_MAX,
  QUOTE_TEXT_MAX,
  QUOTE_UNIT_MAX,
  SIGN_BY_SOURCE_MAX,
  vietnamToday,
  zBaseCurrency,
  zQuoteLineInput,
  type Deal,
  type ItemBundleExpandResult,
  type ProjectByCrmSourceItem,
  type Quote,
  type QuoteDecided,
  type QuoteHint,
  type QuoteLineInput,
  type QuoteLinkCreated,
  type QuoteStatus,
  type QuoteStockWarningKind,
  type QuoteSuggested,
  type QuoteSummary,
  type SalesOrderSummary,
  type SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
import { Decimal, sumLineTotals, tryComputeLineTotals } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@ludy/ui/components/dropdown-menu';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { DealOrders, QuoteDecisionPanel, canDecideQuote, type QuoteDecisionMode } from './deal-orders.tsx';
import { PaymentMilestoneEditor } from './payment-milestone-editor.tsx';
import { ProposalSurface } from './proposal-surface.tsx';
import { QuoteDealOffers } from './quote-deal-offers.tsx';
import {
  QuotePdfPreviewDialog,
  quotePdfFilename,
  type QuotePdfPreviewTarget,
} from './quote-pdf-preview.tsx';
import { QUOTE_SETTINGS_ID } from './quote-settings-card.tsx';
import { NewLink, QuoteLinks, QuoteSendPanel, quoteLabel, refreshQuoteQueries } from './quote-send.tsx';
import { QuoteMinutesCheck } from './quote-minutes-check.tsx';
import { QuoteSignHandoff, QuoteSignedBanner, financeModuleInstalled, isCompletedSignQuoteBannerVisible, signEnvelopePollMs, useSignAppEnabled } from './quote-sign-handoff.tsx';
import { meetingsInstalled } from './linked-meetings.tsx';
import { QuotePresetPicker, QuotePresetsDialog } from './quote-presets-dialog.tsx';
import { ComboBundlePicker } from './combo-bundle-picker.tsx';
import { QuoteStockPicker, buildStockLineDraft, computeLineStockWarning, type StockPriceMismatch } from './quote-stock-picker.tsx';
import type { QuoteKickoffSource } from './projects/quote-project-kickoff-dialog.tsx';
import { Empty, ErrorText, Field, MoneyText } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { apiFetch, client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useFinanceAppEnabled, useProjectsAppEnabled } from '../lib/cross-app-modules.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { useModulesVersion } from '../lib/org-modules.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { AiWrittenBadge } from './ai-written-badge.tsx';

const LazyQuoteProjectKickoffDialog = lazy(() =>
  import('./projects/quote-project-kickoff-dialog.tsx').then((m) => ({
    default: m.QuoteProjectKickoffDialog,
  })),
);

const refreshQuotes = refreshQuoteQueries;

// The rates a line may carry (the set of @ludy/l10n-vn's line rule); the server checks them again.
const VAT_RATES = ['0%', '5%', '8%', '10%', 'KCT', 'KKKNT'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeQuoteId(value: string | null | undefined): string | null {
  return typeof value === 'string' && UUID_RE.test(value.trim()) ? value.trim() : null;
}

export interface DealQuotesKpi {
  totalCount: number;
  draftCount: number;
  sentCount: number;
  acceptedCount: number;
  acceptedTotal: string;
}

export interface DealQuotesCurrencyTotal {
  currency: string;
  count: number;
  total: string;
}

export interface DealQuotesCurrencyKpi {
  totalCount: number;
  draftCount: number;
  sentCount: number;
  acceptedCount: number;
  acceptedByCurrency: DealQuotesCurrencyTotal[];
}

export function summarizeDealQuotes(items: readonly QuoteSummary[]): DealQuotesKpi {
  let draftCount = 0;
  let sentCount = 0;
  let acceptedCount = 0;
  let acceptedSum = new Decimal(0);
  for (const quote of items) {
    if (quote.status === 'draft') draftCount += 1;
    else if (quote.status === 'sent') sentCount += 1;
    else if (quote.status === 'accepted') {
      acceptedCount += 1;
      try {
        const parsed = new Decimal(quote.total);
        if (parsed.isFinite()) acceptedSum = acceptedSum.plus(parsed);
      } catch {
        // Ignore malformed amount strings in UI summary aggregation.
      }
    }
  }
  return {
    totalCount: items.length,
    draftCount,
    sentCount,
    acceptedCount,
    acceptedTotal: acceptedSum.toFixed(),
  };
}

// Group accepted totals by currency so a deal with quotes in multiple currencies never sums mixed currencies.
export function summarizeDealQuotesByCurrency(items: readonly QuoteSummary[], fallbackCurrency = 'VND'): DealQuotesCurrencyKpi {
  let draftCount = 0;
  let sentCount = 0;
  let acceptedCount = 0;
  const acceptedBuckets = new Map<string, { count: number; total: InstanceType<typeof Decimal> }>();
  for (const quote of items) {
    if (quote.status === 'draft') draftCount += 1;
    else if (quote.status === 'sent') sentCount += 1;
    else if (quote.status === 'accepted') {
      acceptedCount += 1;
      const code = quote.currency ?? fallbackCurrency;
      const entry = acceptedBuckets.get(code) ?? { count: 0, total: new Decimal(0) };
      entry.count += 1;
      try {
        const parsed = new Decimal(quote.total);
        if (parsed.isFinite()) entry.total = entry.total.plus(parsed);
      } catch {
        // Ignore malformed amount strings in UI summary aggregation.
      }
      acceptedBuckets.set(code, entry);
    }
  }
  const acceptedByCurrency = [...acceptedBuckets.entries()]
    .sort(([a], [b]) => {
      if (a === fallbackCurrency) return -1;
      if (b === fallbackCurrency) return 1;
      return a.localeCompare(b);
    })
    .map(([currency, bucket]) => ({
      currency,
      count: bucket.count,
      total: bucket.total.toFixed(),
    }));
  return {
    totalCount: items.length,
    draftCount,
    sentCount,
    acceptedCount,
    acceptedByCurrency,
  };
}

interface LineDraft {
  key: number;
  kind: 'item' | 'text';
  description: string;
  unit: string;
  quantity: string;
  unitPrice: string;
  discount: string;
  vatRate: string;
  stockItemId: string | null;
  stockSku?: string | null;
  stockUnit?: string | null;
  stockOnHand?: string | null;
  stockWarning?: QuoteStockWarningKind | null;
  stockPriceCurrency?: string | null;
  stockPriceMismatch?: StockPriceMismatch | null;
  quotePresetId?: string | null;
  floorUnitPrice?: string | null;
  // Undiscounted catalog/preset unit price, its currency, pre-rule price, auto-filled currency, and origin so currency switches and qty-break re-resolutions never carry stale prices across currencies or compound discounts.
  baseUnitPrice?: string | null;
  basePriceCurrency?: string | null;
  autoPriceCurrency?: string | null;
  initialUnitPrice?: string;
  priceAppliedByRule?: boolean;
  priceOrigin?: 'catalog' | 'manual' | 'bundle';
  lastResolvedQty?: string | null;
  optional: boolean;
  selected: boolean;
  // Optional warranty duration in months (1..120; empty string = none, #12631).
  warrantyMonths?: string;
  // Taken from the sales coworker's suggestion in this editor and not saved yet: marked until the person saves.
  suggested?: boolean;
}

let nextKey = 1;
const blank = (kind: 'item' | 'text', vatRate: string): LineDraft => ({ key: nextKey++, kind, description: '', unit: '', quantity: '1', unitPrice: '', discount: '', vatRate, stockItemId: null, optional: false, selected: true, warrantyMonths: '' });
const decimal = (value: string): string => value.trim().replace(',', '.');

const normalizeUnit = (value: string): string => value.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();

const isStockUnitMismatch = (line: Pick<LineDraft, 'stockItemId' | 'stockUnit' | 'unit'>): boolean =>
  line.stockItemId !== null &&
  line.stockUnit != null &&
  normalizeUnit(line.stockUnit) !== '' &&
  normalizeUnit(line.unit) !== '' &&
  normalizeUnit(line.unit) !== normalizeUnit(line.stockUnit);

// `pricedIn` is the currency the saved prices are in. A saved line no longer says where its price came from, so a currency
// switch clears it rather than keep the figures under another currency (#12659).
function fromQuote(quote: Quote, pricedIn: string | null = quote.currency ?? null): LineDraft[] {
  return quote.lines.map((l) => ({
    key: nextKey++,
    kind: l.kind,
    description: l.description,
    unit: l.unit ?? '',
    quantity: l.quantity ?? '1',
    unitPrice: l.unitPrice ?? '',
    discount: l.discountPercent === '0' ? '' : l.discountPercent,
    vatRate: l.vatRate ?? '10%',
    stockItemId: l.stockItemId,
    quotePresetId: l.quotePresetId ?? null,
    stockUnit: l.stockItemId && l.unit?.trim() ? l.unit : null,
    baseUnitPrice: null,
    basePriceCurrency: null,
    autoPriceCurrency: l.unitPrice === null ? null : (pricedIn?.trim().toUpperCase() ?? null),
    priceOrigin: 'manual',
    lastResolvedQty: l.quantity ?? '1',
    optional: l.optional ?? false,
    selected: l.selected ?? true,
    warrantyMonths: l.warrantyMonths != null ? String(l.warrantyMonths) : '',
  }));
}

function isWarrantyMonthsValid(raw: string | undefined): boolean {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return true;
  if (!/^\d{1,3}$/.test(trimmed)) return false;
  const parsed = Number(trimmed);
  return parsed >= 1 && parsed <= 120;
}

function parseWarrantyMonths(raw: string | undefined): number | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  if (!/^\d{1,3}$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return parsed >= 1 && parsed <= 120 ? parsed : null;
}

function toInput(line: LineDraft): QuoteLineInput {
  if (line.kind === 'text') return { kind: 'text', description: line.description.trim() };
  const warrantyMonths = parseWarrantyMonths(line.warrantyMonths);
  return {
    kind: 'item',
    description: line.description.trim(),
    unit: line.unit.trim() || null,
    quantity: decimal(line.quantity),
    unitPrice: decimal(line.unitPrice),
    ...(line.discount.trim() ? { discountPercent: decimal(line.discount) } : {}),
    vatRate: line.vatRate,
    stockItemId: isStockUnitMismatch(line) ? null : line.stockItemId,
    ...(line.quotePresetId ? { quotePresetId: line.quotePresetId } : {}),
    ...(line.optional ? { optional: true, selected: line.selected } : {}),
    ...(warrantyMonths !== null ? { warrantyMonths } : {}),
  };
}

const statusVariant = (status: QuoteStatus, expired: boolean): 'outline' | 'warning' | 'success' | 'destructive' | 'secondary' =>
  expired ? 'warning' : status === 'accepted' ? 'success' : status === 'declined' ? 'destructive' : status === 'draft' ? 'outline' : 'secondary';

type SuggestedLine = QuoteSuggested['lines'][number];

// The sales coworker's suggestions for the lines (#2698). A read the person asks for: nothing runs by itself, nothing is stored, and a line becomes a quote line only through the person's save.
// Each suggestion is marked as the coworker's, says where its price came from (a price no source holds is empty), and is used or dropped one by one. With no model, a spent budget, the org's
// switch for AI on customers' words off or a refused answer, one line says so and the editor works as it does without AI.
export function QuoteSuggestions({
  dealId,
  quoteId,
  partyId,
  room,
  vat,
  currency = 'VND',
  onApply,
  onInsertBundle,
}: {
  dealId: string;
  quoteId?: string | undefined;
  partyId?: string | null | undefined;
  room: number;
  vat: string;
  currency?: string | undefined;
  onApply: (lines: LineDraft[]) => void;
  onInsertBundle?: ((expanded: ItemBundleExpandResult) => void) | undefined;
}) {
  const t = useTranslations('quotes.suggest');
  const { locale } = useLocaleSetting();
  const [answer, setAnswer] = useState<QuoteSuggested | null>(null);
  const [shown, setShown] = useState<SuggestedLine[]>([]);
  const [applied, setApplied] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [isPending, setIsPending] = useState(false);
  const mountedRef = useRef(true);
  const activeCurrencyRef = useRef(currency);
  activeCurrencyRef.current = currency;
  const requestSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  // Reset rendered suggestions and invalidate any in-flight suggestion response when deal or quote currency changes (#11549).
  useEffect(() => {
    requestSeqRef.current += 1;
    setAnswer(null);
    setShown([]);
    setApplied(false);
    setError(null);
    setIsPending(false);
  }, [dealId, quoteId, currency]);

  const ask = useMutation({
    mutationFn: async (vars: { seq: number; requestCurrency: string }) => {
      const parsed = zBaseCurrency.safeParse(vars.requestCurrency);
      const result = await client.crm.quotes.suggest({
        dealId,
        ...(quoteId ? { quoteId } : {}),
        ...(parsed.success ? { currency: parsed.data } : {}),
      });
      return { result, ...vars };
    },
    onMutate: () => {
      setError(null);
      setIsPending(true);
    },
    onSuccess: ({ result, seq, requestCurrency }) => {
      if (!mountedRef.current || requestSeqRef.current !== seq || activeCurrencyRef.current !== requestCurrency) {
        return;
      }
      setIsPending(false);
      setError(null);
      setAnswer(result);
      setShown(result.lines);
      setApplied(false);
    },
    onError: (err, vars) => {
      if (!mountedRef.current || requestSeqRef.current !== vars.seq || activeCurrencyRef.current !== vars.requestCurrency) {
        return;
      }
      setIsPending(false);
      setError(err);
    },
  });
  const triggerAsk = () => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    ask.mutate({ seq, requestCurrency: currency });
  };
  const expandSuggestedBundle = useMutation({
    mutationFn: (bundleId: string) =>
      client.crm.bundles.expand({
        bundleId,
        ...(partyId ? { partyId } : {}),
        currency,
      }),
    onSuccess: (expanded) => {
      onInsertBundle?.(expanded);
      setApplied(true);
    },
    onError: (err) => setError(err),
  });
  const use = (lines: SuggestedLine[]) => {
    const take = lines.slice(0, Math.max(0, room));
    if (take.length === 0) return;
    onApply(
      take.map((l) => ({
        key: nextKey++,
        kind: 'item',
        description: l.description,
        unit: l.unit ?? '',
        quantity: l.quantity,
        unitPrice: l.unitPrice ?? '',
        discount: '',
        vatRate: l.vatRate ?? vat,
        stockItemId: l.stockItemId ?? null,
        stockSku: l.stockSku ?? null,
        stockUnit: l.stockItemId && l.unit?.trim() ? l.unit : null,
        stockOnHand: l.stockOnHand ?? null,
        stockWarning: l.stockWarning ?? null,
        stockPriceCurrency: null,
        stockPriceMismatch: null,
        floorUnitPrice: l.floorUnitPrice ?? null,
        baseUnitPrice: null,
        basePriceCurrency: null,
        // The suggested price is in the currency it was asked for, so a currency switch must clear it (#12659).
        autoPriceCurrency: l.unitPrice === null ? null : currency.trim().toUpperCase(),
        priceOrigin: 'manual',
        lastResolvedQty: l.quantity,
        optional: false,
        selected: true,
        suggested: true,
      })),
    );
    setShown((current) => current.filter((l) => !take.includes(l)));
    setApplied(true);
  };
  const price = (l: SuggestedLine) => (l.unitPrice === null ? t('priceEmpty') : `${formatMoney(l.unitPrice, locale, currency)}${l.priceFrom ? ` (${t(`priceFrom.${l.priceFrom}`)})` : ''}`);
  return (
    <ProposalSurface proposed className="space-y-2.5 p-3.5" data-testid="quote-suggest">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" className={PHONE_TARGET} loading={isPending} disabled={isPending || room <= 0} onClick={triggerAsk} data-testid="quote-suggest-ask">
          {t('button')}
        </Button>
        <p className="text-xs text-subtle-foreground">{t('hint')}</p>
      </div>
      {answer?.appliedPriceList && answer.appliedPriceList.source !== 'default' && (
        <div className="flex flex-wrap items-center gap-1.5" data-testid="quote-suggest-price-list">
          <Badge variant="secondary">
            {answer.appliedPriceList.source === 'loyalty_tier_price_list'
              ? t('appliedPriceListLoyalty', {
                  name: answer.appliedPriceList.priceListName ?? answer.appliedPriceList.priceListCode ?? '',
                  tier: answer.appliedPriceList.loyaltyTierName ?? '',
                })
              : t('appliedPriceListContact', {
                  name: answer.appliedPriceList.priceListName ?? answer.appliedPriceList.priceListCode ?? '',
                })}
          </Badge>
        </div>
      )}
      {answer !== null && (
        <p className="text-xs text-foreground" role="status" data-testid="quote-suggest-state" data-state={answer.ai}>
          {t(`state.${answer.ai}`)}
        </p>
      )}
      {answer?.suggestedBundles && answer.suggestedBundles.length > 0 && onInsertBundle && (
        <div className="space-y-1.5" data-testid="quote-suggest-bundles">
          <p className="text-xs font-medium text-foreground">{t('suggestedBundlesTitle')}</p>
          <ul className="space-y-1.5">
            {answer.suggestedBundles.map((b) => (
              <li
                key={b.bundleId}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs"
              >
                <div className="min-w-0 space-y-0.5">
                  <span className="font-medium text-foreground">{b.name}</span>{' '}
                  <Badge variant="outline">{b.code}</Badge>
                  <p className="text-muted-foreground tabular-nums">
                    {t('suggestedBundleMeta', {
                      count: String(b.lineCount),
                      total: formatMoney(b.estimatedTotal, locale, b.currency),
                    })}
                  </p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={expandSuggestedBundle.isPending}
                  disabled={room < b.lineCount}
                  onClick={() => expandSuggestedBundle.mutate(b.bundleId)}
                  data-testid={`quote-suggest-insert-bundle-${b.code}`}
                >
                  {t('insertBundle')}
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {answer !== null && answer.ai === 'used' && shown.length > 0 && (
        <div className="space-y-2">
          <h4 className="text-sm font-medium">{t('title')}</h4>
          <ol className="space-y-2" aria-label={t('title')}>
            {shown.map((l, i) => (
              <li key={`${l.description}-${i}`} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-sm" data-testid="quote-suggest-line">
                <div className="min-w-0 space-y-0.5">
                  <p className="break-words font-medium">{l.description}</p>
                  <p className="text-xs text-muted-foreground tabular-nums">{l.unit ? t('line', { quantity: l.quantity, unit: l.unit, price: price(l) }) : t('lineNoUnit', { quantity: l.quantity, price: price(l) })}</p>
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    <Badge variant="outline">{t('badge')}</Badge>
                    {l.matchedMinQuantity && (
                      <Badge variant="secondary" className="tabular-nums">
                        {t('qtyBreakBadge', { qty: l.matchedMinQuantity })}
                      </Badge>
                    )}
                    {l.belowFloor && l.floorUnitPrice && (
                      <Badge variant="warning" data-testid="quote-suggest-below-floor">
                        {t('belowFloorWarning', { floor: formatMoney(l.floorUnitPrice, locale, currency) })}
                      </Badge>
                    )}
                    {l.stockItemId && l.stockSku && (
                      <Badge variant="secondary" className="font-mono text-xs tabular-nums" data-testid="quote-suggest-stock-sku">
                        {t('stockSku', { sku: l.stockSku })}
                      </Badge>
                    )}
                    {l.stockItemId && l.stockOnHand != null && (
                      <Badge variant="outline" className="tabular-nums" data-testid="quote-suggest-stock-onhand">
                        {t('stockOnHandProvisional', { onHand: l.stockOnHand })}
                      </Badge>
                    )}
                    {l.stockWarning === 'out_of_stock' && (
                      <Badge variant="destructive" data-testid="quote-suggest-stock-warning">
                        {t('stockOutOfStock')}
                      </Badge>
                    )}
                    {l.stockWarning === 'low_stock' && (
                      <Badge variant="warning" data-testid="quote-suggest-stock-warning">
                        {t('stockLowStock')}
                      </Badge>
                    )}
                  </div>
                </div>
                <div className="flex gap-1">
                  <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} disabled={room <= 0} onClick={() => use([l])} aria-label={t('applyLine', { n: String(i + 1) })}>
                    {t('apply')}
                  </Button>
                  <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={() => setShown((current) => current.filter((x) => x !== l))} aria-label={t('dropLine', { n: String(i + 1) })}>
                    {t('drop')}
                  </Button>
                </div>
              </li>
            ))}
          </ol>
          <div className="flex flex-wrap gap-2">
            {shown.length > 1 && (
              <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} disabled={room <= 0} onClick={() => use(shown)}>
                {t('applyAll')}
              </Button>
            )}
            <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={() => setShown([])}>
              {t('close')}
            </Button>
          </div>
        </div>
      )}
      {room <= 0 && <p className="text-xs text-muted-foreground">{t('full')}</p>}
      {applied && <p className="text-xs text-foreground" role="status" data-testid="quote-suggest-applied">{t('applied')}</p>}
      {error !== null && <ErrorText>{errorMessage(error)}</ErrorText>}
    </ProposalSurface>
  );
}

type SentState = { link: QuoteLinkCreated | null; mailed: string | null };

// `sent` lives in the parent: a send bumps the quote's version, which remounts the editor (its key holds the version), and the link is shown once.
export function QuoteEditor({
  quote,
  canEdit,
  canManage,
  sent,
  onSent,
  onClose,
  fallbackCurrency,
  orgBaseCurrency: orgBaseCurrencyProp,
  isGlobal,
  signEnabled,
  signEnvelope,
  confirmedOrder,
  heldLines,
  onAccepted,
  projectsEnabled,
  linkedProject,
  onCreateProject,
}: {
  quote: Quote;
  canEdit: boolean;
  canManage?: boolean | undefined;
  sent: SentState | null;
  onSent: (done: SentState) => void;
  onClose: () => void;
  fallbackCurrency?: string | undefined;
  orgBaseCurrency?: string | undefined;
  isGlobal?: boolean | undefined;
  signEnabled?: boolean | undefined;
  signEnvelope?: SignEnvelopeBySourceItem | null | undefined;
  confirmedOrder?: Pick<SalesOrderSummary, 'id' | 'number'> | null | undefined;
  heldLines?: ReadonlyMap<number, 'draft' | 'issued'> | null | undefined;
  onAccepted?: ((decided: QuoteDecided) => void) | undefined;
  projectsEnabled?: boolean | undefined;
  linkedProject?: Pick<ProjectByCrmSourceItem, 'id' | 'name'> | null | undefined;
  onCreateProject?: (() => void) | undefined;
}) {
  useModulesVersion();
  const t = useTranslations('quotes');
  const { locale } = useLocaleSetting();
  const { slug = '' } = useParams({ strict: false }) as { slug?: string };
  const isDraft = quote.status === 'draft';
  const readOnly = !isDraft || !canEdit;
  const initialCurrency = quote.currency ?? fallbackCurrency ?? 'VND';
  const [currency, setCurrency] = useState(initialCurrency);
  const [validUntil, setValidUntil] = useState(quote.validUntil);
  const [notes, setNotes] = useState(quote.notes ?? '');
  const [terms, setTerms] = useState(quote.terms ?? '');
  const [lines, setLines] = useState<LineDraft[]>(() => fromQuote(quote, initialCurrency));
  const [invalid, setInvalid] = useState<number | null>(null);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [promoCodeInput, setPromoCodeInput] = useState('');
  const [giftCardCodeInput, setGiftCardCodeInput] = useState('');
  // What the form held when it opened: a send is of what was saved, so it waits while the form differs.
  const [opened] = useState(() =>
    JSON.stringify([initialCurrency, quote.validUntil, (quote.notes ?? '').trim(), (quote.terms ?? '').trim(), fromQuote(quote).map(toInput)]),
  );
  const quoteCurrency = isDraft ? currency : (quote.currency ?? fallbackCurrency ?? 'VND');
  const defaults = useQuery(
    orpc.crm.quotes.defaults.queryOptions({
      input: { partyId: quote.partyId, currency: quoteCurrency },
    }),
  );
  const partyPriceListQuery = useQuery({
    ...orpc.crm.priceLists.resolveForParty.queryOptions({
      input: { partyId: quote.partyId, currency: quoteCurrency },
    }),
    retry: false,
    staleTime: 30_000,
  });
  const activePriceList = partyPriceListQuery.data?.activePriceList ?? null;
  const hasActivePriceList = activePriceList !== null && activePriceList.source !== 'default';
  const definitelyNoPriceList = partyPriceListQuery.isSuccess && !hasActivePriceList;
  const earlier = useQuery({ ...orpc.crm.quotes.list.queryOptions({ input: { partyId: quote.partyId, limit: 20 } }), enabled: !readOnly });
  const financeEnabled = useFinanceAppEnabled(!readOnly);
  const resolvedOrgBaseCurrency = defaults.data?.baseCurrency ?? orgBaseCurrencyProp;
  const orgBaseCurrency = resolvedOrgBaseCurrency ?? fallbackCurrency ?? 'VND';
  const presetsMatchQuoteCurrency =
    resolvedOrgBaseCurrency !== undefined
      ? quoteCurrency === resolvedOrgBaseCurrency
      : !defaults.isPending && !defaults.isError && quoteCurrency === orgBaseCurrency;
  const currencyOptions = useMemo(() => {
    const known = Object.keys(CURRENCY_MINOR_UNITS);
    return known.includes(quoteCurrency) ? known : [quoteCurrency, ...known];
  }, [quoteCurrency]);
  const minorUnits = CURRENCY_MINOR_UNITS[quoteCurrency as keyof typeof CURRENCY_MINOR_UNITS] ?? 0;
  const isGlobalPack = (defaults.data?.localizationPack ?? (isGlobal ? 'global' : 'vn')) === 'global';
  const vat = defaults.data?.defaultVat ?? (isGlobalPack ? '0%' : '10%');
  const hints: readonly QuoteHint[] = defaults.data?.hints ?? [];
  const save = useMutation(
    orpc.crm.quotes.save.mutationOptions({
      // The editor stays open, keyed by the quote's version, so it reopens on the saved quote and the send panel can follow.
      onSuccess: refreshQuotes,
      // A refused save (someone saved first) reads the quote again; the editor is keyed by the quote's version.
      onError: refreshQuotes,
    }),
  );
  const applyPromo = useMutation(
    orpc.crm.quotes.applyPromo.mutationOptions({
      onSuccess: () => {
        setPromoCodeInput('');
        void refreshQuotes();
      },
      onError: refreshQuotes,
    }),
  );
  const removePromo = useMutation(
    orpc.crm.quotes.removePromo.mutationOptions({
      onSuccess: refreshQuotes,
      onError: refreshQuotes,
    }),
  );
  const setQuoteMilestones = useMutation(
    orpc.crm.quotes.setMilestones.mutationOptions({
      onSuccess: refreshQuotes,
      onError: refreshQuotes,
    }),
  );
  const copy = useMutation({
    mutationFn: (quoteId: string) => queryClient.fetchQuery(orpc.crm.quotes.get.queryOptions({ input: { quoteId } })),
    onSuccess: (source) => setLines((current) => [...current, ...fromQuote(source)].slice(0, QUOTE_LINES_MAX)),
  });

  const handleCurrencyChange = (nextCurrency: string) => {
    const normalizedNext = nextCurrency.trim().toUpperCase();
    setCurrency(nextCurrency);
    setLines((current) =>
      current.map((line) => {
        // Clear currency-bound base/floor/resolved state on currency switch so a VND base never carries into USD (#11934, #12509).
        const clearedPricing = {
          baseUnitPrice: null,
          basePriceCurrency: null,
          autoPriceCurrency: null,
          initialUnitPrice: '',
          priceAppliedByRule: false,
          floorUnitPrice: null,
          lastResolvedQty: null,
          ...(line.priceOrigin === 'catalog' && line.basePriceCurrency && line.basePriceCurrency !== normalizedNext
            ? { priceOrigin: 'manual' as const }
            : {}),
        };
        if (line.stockPriceCurrency && line.stockPriceCurrency !== normalizedNext && line.unitPrice.trim() !== '') {
          // Never carry an auto-filled stock last-sold price across currencies silently (#11934).
          return {
            ...line,
            ...clearedPricing,
            unitPrice: '',
            stockPriceCurrency: null,
            stockPriceMismatch: { price: line.unitPrice, currency: line.stockPriceCurrency },
          };
        }
        if (line.autoPriceCurrency && line.autoPriceCurrency !== normalizedNext && line.unitPrice.trim() !== '') {
          // Never carry an auto-filled price-list, preset, or bundle price across currencies (#12509).
          return {
            ...line,
            ...clearedPricing,
            unitPrice: '',
          };
        }
        if (line.stockPriceMismatch && line.stockPriceMismatch.currency === normalizedNext) {
          if (line.unitPrice.trim() === '') {
            return {
              ...line,
              ...clearedPricing,
              unitPrice: line.stockPriceMismatch.price,
              stockPriceCurrency: normalizedNext,
              stockPriceMismatch: null,
            };
          }
          return { ...line, ...clearedPricing, stockPriceMismatch: null };
        }
        return { ...line, ...clearedPricing };
      }),
    );
  };

  const resolveSeqRef = useRef(new Map<number, number>());
  const [pendingResolveCount, setPendingResolveCount] = useState(0);
  const [resolvingSubmit, setResolvingSubmit] = useState(false);
  const [priceResolveError, setPriceResolveError] = useState<unknown>(null);
  const activeCurrencyRef = useRef(quoteCurrency);
  activeCurrencyRef.current = quoteCurrency;
  const activePartyRef = useRef(quote.partyId);
  activePartyRef.current = quote.partyId;

  const patch = (key: number, change: Partial<LineDraft>) => setLines((current) => current.map((l) => (l.key === key ? { ...l, ...change } : l)));
  const applyResolvedPriceForLine = (
    lineKey: number,
    req: {
      stockItemId?: string | null;
      quotePresetId?: string | null;
      description?: string | null;
      unit?: string | null;
      quantity: string;
      baseUnitPrice?: string | null;
    },
    overwritePrice: boolean,
  ) => {
    if (definitelyNoPriceList) return;
    const qtyClean = decimal(req.quantity);
    if (!/^\d{1,14}(?:\.\d{1,6})?$/.test(qtyClean)) return;
    const baseClean = req.baseUnitPrice ? decimal(req.baseUnitPrice) : null;
    const validBase = baseClean && /^\d{1,16}(?:\.\d{1,8})?$/.test(baseClean) ? baseClean : null;
    const reqCurrency = quoteCurrency;
    const reqPartyId = quote.partyId;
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
            quotePresetId: req.quotePresetId ?? null,
            description: req.description ?? null,
            unit: req.unit ?? null,
            quantity: qtyClean,
            baseUnitPrice: validBase,
          },
        ],
      })
      .then((res) => {
        if (
          resolveSeqRef.current.get(lineKey) !== reqSeq ||
          activeCurrencyRef.current !== reqCurrency ||
          activePartyRef.current !== reqPartyId
        ) {
          return;
        }
        const hit = res.resolvedLines[0];
        if (!hit) return;
        const normalizedReqCur = reqCurrency.trim().toUpperCase();
        setLines((current) =>
          current.map((l) => {
            if (l.key !== lineKey) return l;
            if (l.priceOrigin !== 'catalog' || decimal(l.quantity) !== qtyClean) return l;
            if (l.basePriceCurrency && l.basePriceCurrency !== reqCurrency) return l;
            const nextFloor = hit.floorUnitPrice ?? null;
            if (overwritePrice && hit.resolvedUnitPrice !== null && hit.appliedRule !== 'none') {
              return {
                ...l,
                unitPrice: hit.resolvedUnitPrice,
                autoPriceCurrency: normalizedReqCur,
                priceAppliedByRule: true,
                floorUnitPrice: nextFloor,
                lastResolvedQty: qtyClean,
              };
            }
            if (overwritePrice && l.priceAppliedByRule) {
              return {
                ...l,
                unitPrice: l.initialUnitPrice ?? '',
                autoPriceCurrency: l.basePriceCurrency ? l.basePriceCurrency.trim().toUpperCase() : null,
                priceAppliedByRule: false,
                floorUnitPrice: nextFloor,
                lastResolvedQty: qtyClean,
              };
            }
            return { ...l, floorUnitPrice: nextFloor, lastResolvedQty: qtyClean };
          }),
        );
      })
      .catch(() => {
        // Non-blocking price preview lookup; user keeps full manual control.
      })
      .finally(() => {
        setPendingResolveCount((c) => Math.max(0, c - 1));
      });
  };
  const insertExpandedBundle = (expanded: ItemBundleExpandResult) => {
    const normalizedExpandedCur = expanded.currency.trim().toUpperCase();
    if (normalizedExpandedCur !== activeCurrencyRef.current.trim().toUpperCase()) return;
    const newLines: LineDraft[] = expanded.lines.map((l) => ({
      key: nextKey++,
      kind: 'item',
      description: l.description,
      unit: l.unit ?? '',
      quantity: l.quantity,
      unitPrice: l.unitPrice,
      discount: '',
      vatRate: l.vatRate,
      stockItemId: l.stockItemId,
      quotePresetId: l.quotePresetId,
      floorUnitPrice: l.floorUnitPrice,
      baseUnitPrice: null,
      autoPriceCurrency: normalizedExpandedCur,
      priceOrigin: 'bundle',
      lastResolvedQty: l.quantity,
      optional: false,
      selected: true,
    }));
    setLines((current) => [...current, ...newLines].slice(0, QUOTE_LINES_MAX));
  };
  const move = (index: number, by: -1 | 1) =>
    setLines((current) => {
      const next = [...current];
      const target = index + by;
      if (target < 0 || target >= next.length) return current;
      [next[index], next[target]] = [next[target] as LineDraft, next[index] as LineDraft];
      return next;
    });
  // Picking a description the customer was quoted before offers that price, unit and rate; a person edits them.
  const describe = (line: LineDraft, description: string) => {
    const hint = hints.find((h) => h.description.toLowerCase() === description.trim().toLowerCase());
    patch(line.key, hint && !line.unitPrice ? { description, unit: line.unit || (hint.unit ?? ''), unitPrice: hint.unitPrice, vatRate: hint.vatRate, autoPriceCurrency: quoteCurrency.trim().toUpperCase() } : { description });
  };

  // The totals as the server will compute them (the same rule), summing selected item lines only while typing.
  // Empty or in-progress numeric fields preview as zero explicitly at the UI boundary; submission and server persistence remain strict.
  const computed = lines.map((l) => {
    if (l.kind === 'text') return { amount: '0', vatAmount: '0' };
    const preview = tryComputeLineTotals({
      quantity: decimal(l.quantity),
      unitPrice: decimal(l.unitPrice),
      discountPercent: decimal(l.discount) || '0',
      vatRate: l.vatRate,
      minorUnits,
    });
    return preview ?? { amount: '0', vatAmount: '0' };
  });
  const totals = sumLineTotals(computed.filter((_, i) => lines[i]?.kind === 'item' && lines[i]?.selected !== false));
  const applyGiftCard = useMutation({
    mutationFn: (code: string) => client.crm.giftCards.redeem({ code, quoteId: quote.id }),
    onSuccess: () => {
      setGiftCardCodeInput('');
      void refreshQuotes();
      void queryClient.invalidateQueries({ queryKey: orpc.crm.giftCards.key() });
    },
  });
  const giftCardApplied = useMemo(() => {
    const raw = quote.giftCardAppliedAmount ?? '0';
    try {
      const dec = new Decimal(raw);
      return dec.isFinite() && dec.greaterThan(0) ? dec : new Decimal(0);
    } catch {
      return new Decimal(0);
    }
  }, [quote.giftCardAppliedAmount]);
  const promoDiscount = useMemo(() => {
    const raw = quote.promoDiscountAmount ?? '0';
    try {
      const dec = new Decimal(raw);
      return dec.isFinite() && dec.greaterThan(0) ? dec : new Decimal(0);
    } catch {
      return new Decimal(0);
    }
  }, [quote.promoDiscountAmount]);
  const dirty = JSON.stringify([quoteCurrency, validUntil, notes.trim(), terms.trim(), lines.map(toInput)]) !== opened;
  const displayTotal = useMemo(() => {
    if (dirty || promoDiscount.lessThanOrEqualTo(0)) return totals.total;
    const sub = new Decimal(totals.subtotal);
    const vatDec = new Decimal(totals.vatAmount);
    const capped = Decimal.min(promoDiscount, sub);
    const net = sub.plus(vatDec).minus(capped);
    return net.greaterThan(0) ? net.toFixed() : '0';
  }, [dirty, promoDiscount, totals.subtotal, totals.total, totals.vatAmount]);

  const buildSavePayload = (removePromoFlag?: boolean, overrideLines: readonly LineDraft[] = lines) => ({
    quoteId: quote.id,
    version: quote.version,
    currency: quoteCurrency,
    validUntil,
    notes: notes.trim() || null,
    terms: terms.trim() || null,
    ...(removePromoFlag ? { removePromo: true } : {}),
    lines: overrideLines.map(toInput),
  });

  const flushUnresolvedCatalogLines = async (): Promise<
    { ok: true; lines: LineDraft[] } | { ok: false; error: unknown }
  > => {
    if (definitelyNoPriceList) return { ok: true, lines };
    const dirtyEntries: Array<{ line: LineDraft; qtyClean: string; baseClean: string | null }> = [];
    for (const l of lines) {
      if (l.kind !== 'item' || l.priceOrigin !== 'catalog') continue;
      const qtyClean = decimal(l.quantity);
      if (!/^\d{1,14}(?:\.\d{1,6})?$/.test(qtyClean)) continue;
      if (qtyClean === (l.lastResolvedQty ?? '')) continue;
      const rawBase = l.basePriceCurrency === quoteCurrency ? (l.baseUnitPrice ?? null) : null;
      const baseClean = rawBase ? decimal(rawBase) : null;
      const validBase = baseClean && /^\d{1,16}(?:\.\d{1,8})?$/.test(baseClean) ? baseClean : null;
      dirtyEntries.push({ line: l, qtyClean, baseClean: validBase });
    }
    if (dirtyEntries.length === 0) return { ok: true, lines };
    const reqCurrency = quoteCurrency;
    const reqPartyId = quote.partyId;
    setResolvingSubmit(true);
    try {
      const res = await client.crm.priceLists.resolveForParty({
        partyId: reqPartyId,
        currency: reqCurrency,
        lines: dirtyEntries.map(({ line, qtyClean, baseClean }) => ({
          lineKey: String(line.key),
          stockItemId: line.stockItemId ?? null,
          quotePresetId: line.quotePresetId ?? null,
          description: line.description || null,
          unit: line.unit.trim() || null,
          quantity: qtyClean,
          baseUnitPrice: baseClean,
        })),
      });
      if (activeCurrencyRef.current !== reqCurrency || activePartyRef.current !== reqPartyId) {
        return { ok: false, error: new Error('Currency or customer changed during price resolution') };
      }
      const hitsByKey = new Map(res.resolvedLines.map((h) => [h.lineKey, h]));
      const qtyByKey = new Map(dirtyEntries.map((d) => [String(d.line.key), d.qtyClean]));
      const normalizedReqCur = reqCurrency.trim().toUpperCase();
      const updated = lines.map((l) => {
        const hit = hitsByKey.get(String(l.key));
        const qtyClean = qtyByKey.get(String(l.key));
        if (!hit || !qtyClean || l.priceOrigin !== 'catalog') return l;
        const nextFloor = hit.floorUnitPrice ?? null;
        if (hit.resolvedUnitPrice !== null && hit.appliedRule !== 'none') {
          return {
            ...l,
            unitPrice: hit.resolvedUnitPrice,
            autoPriceCurrency: normalizedReqCur,
            priceAppliedByRule: true,
            floorUnitPrice: nextFloor,
            lastResolvedQty: qtyClean,
          };
        }
        if (l.priceAppliedByRule) {
          return {
            ...l,
            unitPrice: l.initialUnitPrice ?? '',
            autoPriceCurrency: l.basePriceCurrency ? l.basePriceCurrency.trim().toUpperCase() : null,
            priceAppliedByRule: false,
            floorUnitPrice: nextFloor,
            lastResolvedQty: qtyClean,
          };
        }
        return { ...l, floorUnitPrice: nextFloor, lastResolvedQty: qtyClean };
      });
      setLines(updated);
      return { ok: true, lines: updated };
    } catch (err) {
      return { ok: false, error: err };
    } finally {
      setResolvingSubmit(false);
    }
  };

  const saveQuoteWithFlush = async (removePromoFlag: boolean) => {
    if (readOnly || pendingResolveCount > 0 || resolvingSubmit) return;
    setPriceResolveError(null);
    const flushed = await flushUnresolvedCatalogLines();
    if (!flushed.ok) {
      setPriceResolveError(flushed.error);
      return;
    }
    const bad = flushed.lines.findIndex(
      (l) => (l.kind === 'item' && !isWarrantyMonthsValid(l.warrantyMonths)) || !zQuoteLineInput.safeParse(toInput(l)).success,
    );
    setInvalid(bad < 0 ? null : bad + 1);
    if (bad >= 0) return;
    save.mutate(buildSavePayload(removePromoFlag, flushed.lines));
  };

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (readOnly || pendingResolveCount > 0 || resolvingSubmit) return;
    if (hasInvalidDate(e.currentTarget)) {
      e.currentTarget.reportValidity();
      return;
    }
    await saveQuoteWithFlush(false);
  };
  const saveErrorCode =
    save.error && typeof save.error === 'object' && 'code' in save.error && typeof save.error.code === 'string'
      ? save.error.code
      : '';
  const canRemovePromoAndSave = !readOnly && Boolean(quote.promoCode) && saveErrorCode.startsWith('PROMO_');
  const others = (earlier.data?.items ?? []).filter(
    (q) => q.id !== quote.id && q.lineCount > 0 && (q.currency ?? orgBaseCurrency) === quoteCurrency,
  );
  const money = (value: string, currency = quoteCurrency) => formatMoney(value, locale, currency);

  return (
    <>
      <form
        onSubmit={submit}
        noValidate
        className="@container/quote-editor space-y-4 rounded-xl border border-border bg-card p-4 shadow-xs sm:p-5"
        aria-label={t('editor.title')}
        data-testid="quote-editor"
      >
        <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border pb-3">
          <div className="min-w-0 space-y-0.5">
            <h3 className="text-base font-semibold text-foreground">
              {quote.number ? t('editor.titleNumbered', { number: quote.number }) : t('editor.title')}
            </h3>
            <p className="text-sm text-muted-foreground">{t('editor.for', { party: quote.partyName, deal: quote.dealTitle })}</p>
          </div>
          <span className="flex flex-wrap items-center gap-1.5">
            {hasActivePriceList && activePriceList && (
              <Badge variant="secondary" data-testid="quote-editor-price-list-badge">
                {activePriceList.source === 'loyalty_tier_price_list'
                  ? t('priceLists.loyaltyBadge', {
                      name: activePriceList.priceListName ?? activePriceList.priceListCode ?? '',
                      tier: activePriceList.loyaltyTierName ?? '',
                    })
                  : t('priceLists.contactBadge', {
                      name: activePriceList.priceListName ?? activePriceList.priceListCode ?? '',
                    })}
              </Badge>
            )}
            <AiWrittenBadge actorOrigin={quote.actorOrigin} tainted={quote.tainted} />
            <Badge variant={statusVariant(quote.status, quote.expired)}>{quote.expired ? t('status.expired') : t(`status.${quote.status}`)}</Badge>
          </span>
        </div>

        <div className="flex flex-col gap-5 @3xl/quote-editor:flex-row @3xl/quote-editor:items-start">
          {/* Main left column: line items, presets, AI coworker suggestions, and notes & terms. */}
          <div className="min-w-0 flex-1 space-y-4" data-testid="quote-editor-main">
            {!isDraft && <p className="text-sm text-muted-foreground">{t('editor.readOnly')}</p>}
            {!isDraft && quote.status === 'accepted' && quote.acceptedByName && (
              <section className="space-y-1 rounded-lg border border-border bg-muted/40 p-3 text-sm" data-testid="quote-self-accepted-record">
                <p className="font-medium text-foreground">{t('editor.selfAcceptedTitle')}</p>
                <p className="text-muted-foreground">{t('editor.selfAcceptedBy', { name: quote.acceptedByName })}</p>
                {quote.acceptedAt && (
                  <p className="text-muted-foreground">{t('editor.selfAcceptedAt', { time: formatDate(vietnamToday(new Date(quote.acceptedAt)), locale) })}</p>
                )}
                {quote.acceptedNote && (
                  <p className="break-words whitespace-pre-line text-muted-foreground">{t('editor.selfAcceptedNote', { note: quote.acceptedNote })}</p>
                )}
              </section>
            )}
            {!isDraft && quote.customerResponseAction && (
              <section
                className="space-y-1 rounded-lg border border-border bg-muted/40 p-3 text-sm"
                data-testid="quote-customer-response-record"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <p className="font-medium text-foreground">
                    {quote.customerResponseAction === 'decline'
                      ? t('editor.customerResponseDeclinedTitle')
                      : t('editor.customerResponseRevisionTitle')}
                  </p>
                  <Badge variant="outline">{t('editor.customerResponseUntrustedBadge')}</Badge>
                </div>
                {quote.customerResponseReasonCode && (
                  <p className="text-muted-foreground">
                    {t('editor.customerResponseReason', {
                      reason: t(`editor.customerResponseReasons.${quote.customerResponseReasonCode}`),
                    })}
                  </p>
                )}
                {quote.customerResponseAt && (
                  <p className="text-muted-foreground">
                    {t('editor.customerResponseAt', {
                      time: formatDate(vietnamToday(new Date(quote.customerResponseAt)), locale),
                    })}
                  </p>
                )}
                {quote.customerResponseNote && (
                  <p className="break-words whitespace-pre-line text-muted-foreground">
                    {t('editor.customerResponseNote', { note: quote.customerResponseNote })}
                  </p>
                )}
              </section>
            )}

            {!readOnly && (
              <div className="space-y-3">
                <div className="grid gap-3 rounded-lg border border-border bg-muted/20 p-3.5 sm:grid-cols-2">
                  {financeEnabled && (
                    <div className="min-w-0">
                      <QuoteStockPicker
                        quoteId={quote.id}
                        partyId={quote.partyId}
                        currency={quoteCurrency}
                        room={QUOTE_LINES_MAX - lines.length}
                        onInsert={(item) => {
                          const newKey = nextKey++;
                          const built = buildStockLineDraft(item, quoteCurrency, vat);
                          setLines((current) =>
                            [
                              ...current,
                              {
                                key: newKey,
                                ...built,
                                // Never use lastSoldPrice as a percentage base (it may already be discounted); only fixed price-list rules override stock lines.
                                baseUnitPrice: null,
                                basePriceCurrency: null,
                                initialUnitPrice: built.unitPrice,
                                priceAppliedByRule: false,
                                priceOrigin: 'catalog' as const,
                                lastResolvedQty: null,
                              },
                            ].slice(0, QUOTE_LINES_MAX),
                          );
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
                        }}
                      />
                    </div>
                  )}
                  {presetsMatchQuoteCurrency && (
                    <div className="min-w-0">
                      <QuotePresetPicker
                        room={QUOTE_LINES_MAX - lines.length}
                        canEdit={canEdit}
                        currency={quoteCurrency}
                        onInsert={(preset) => {
                          const newKey = nextKey++;
                          setLines((current) =>
                            [
                              ...current,
                              {
                                key: newKey,
                                kind: 'item' as const,
                                description: preset.description,
                                unit: preset.unit ?? '',
                                quantity: '1',
                                unitPrice: preset.unitPrice,
                                discount: '',
                                vatRate: preset.vatRate,
                                stockItemId: null,
                                quotePresetId: preset.id,
                                baseUnitPrice: preset.unitPrice,
                                basePriceCurrency: quoteCurrency,
                                autoPriceCurrency: quoteCurrency.trim().toUpperCase(),
                                initialUnitPrice: preset.unitPrice,
                                priceAppliedByRule: false,
                                priceOrigin: 'catalog' as const,
                                lastResolvedQty: null,
                                optional: false,
                                selected: true,
                              },
                            ].slice(0, QUOTE_LINES_MAX),
                          );
                          applyResolvedPriceForLine(
                            newKey,
                            {
                              quotePresetId: preset.id,
                              description: preset.description,
                              unit: preset.unit ?? null,
                              quantity: '1',
                              baseUnitPrice: preset.unitPrice,
                            },
                            true,
                          );
                        }}
                        onOpenManage={() => setPresetsOpen(true)}
                      />
                    </div>
                  )}
                  <div className="min-w-0">
                    <ComboBundlePicker
                      partyId={quote.partyId}
                      currency={quoteCurrency}
                      room={QUOTE_LINES_MAX - lines.length}
                      onInsert={insertExpandedBundle}
                    />
                  </div>
                  {others.length > 0 && (
                    <div className="min-w-0">
                      <Field label={t('editor.copyFrom')}>
                        {(c) => (
                          <NativeSelect
                            {...c}
                            className="w-full"
                            value=""
                            disabled={copy.isPending || lines.length >= QUOTE_LINES_MAX}
                            onChange={(e) => e.target.value && copy.mutate(e.target.value)}
                          >
                            <option value="">{t('editor.copyPick')}</option>
                            {others.map((q) => (
                              <option key={q.id} value={q.id}>
                                {t('editor.copyOption', { date: formatDate(q.createdAt.slice(0, 10), locale), count: String(q.lineCount), total: money(q.total, q.currency ?? quoteCurrency) })}
                              </option>
                            ))}
                          </NativeSelect>
                        )}
                      </Field>
                    </div>
                  )}
                </div>
                <QuoteSuggestions
                  key={quoteCurrency}
                  dealId={quote.dealId}
                  quoteId={quote.id}
                  partyId={quote.partyId}
                  room={QUOTE_LINES_MAX - lines.length}
                  vat={vat}
                  currency={quoteCurrency}
                  onApply={(added) => setLines((current) => [...current, ...added].slice(0, QUOTE_LINES_MAX))}
                  onInsertBundle={insertExpandedBundle}
                />
              </div>
            )}

            <section className="space-y-3 rounded-lg border border-border bg-muted/10 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-sm font-medium text-foreground">{t('editor.linesSection')}</h4>
                <Badge variant="outline" className="tabular-nums">
                  {t('editor.linesCount', { count: String(lines.length) })}
                </Badge>
              </div>
              <datalist id="quote-hints">
                {hints.map((h) => (
                  <option key={h.description} value={h.description} />
                ))}
              </datalist>
              <ol className="space-y-2.5" aria-label={t('editor.lines')}>
                {lines.map((line, i) => (
                  <li key={line.key} className="grid gap-2.5 rounded-lg border border-border bg-card p-3 sm:grid-cols-6" data-testid="quote-line">
                    <Field label={t('editor.description', { n: String(i + 1) })} className="sm:col-span-6">
                      {(c) => (
                        <Input
                          {...c}
                          list={line.kind === 'item' ? 'quote-hints' : undefined}
                          maxLength={QUOTE_DESCRIPTION_MAX}
                          disabled={readOnly}
                          value={line.description}
                          onChange={(e) => describe(line, e.target.value)}
                        />
                      )}
                    </Field>
                    {line.kind === 'item' && (
                      <>
                        <Field label={t('editor.quantity')} className="sm:col-span-1">
                          {(c) => (
                            <Input
                              {...c}
                              inputMode="decimal"
                              disabled={readOnly}
                              value={line.quantity}
                              onChange={(e) => patch(line.key, { quantity: e.target.value })}
                              onBlur={() => {
                                if (
                                  !readOnly &&
                                  !definitelyNoPriceList &&
                                  line.priceOrigin === 'catalog' &&
                                  decimal(line.quantity) !== (line.lastResolvedQty ?? '')
                                ) {
                                  applyResolvedPriceForLine(
                                    line.key,
                                    {
                                      stockItemId: line.stockItemId,
                                      quotePresetId: line.quotePresetId ?? null,
                                      description: line.description,
                                      unit: line.unit.trim() || null,
                                      quantity: line.quantity,
                                      baseUnitPrice:
                                        line.basePriceCurrency === quoteCurrency ? (line.baseUnitPrice ?? null) : null,
                                    },
                                    true,
                                  );
                                }
                              }}
                            />
                          )}
                        </Field>
                        <Field label={t('editor.unit')} className="sm:col-span-1">
                          {(c) => (
                            <Input
                              {...c}
                              maxLength={QUOTE_UNIT_MAX}
                              disabled={readOnly}
                              value={line.unit}
                              onChange={(e) => patch(line.key, { unit: e.target.value })}
                              onBlur={() => {
                                // Unlink on blur (and in toInput on submit) when the edited unit disagrees with the stock item's
                                // unit so retyping the same unit mid-keystroke never destroys the stock link, while mismatched
                                // units never reach Finance handoff at factor 1.
                                if (isStockUnitMismatch(line)) {
                                  patch(line.key, {
                                    stockItemId: null,
                                    stockSku: null,
                                    stockUnit: null,
                                    stockOnHand: null,
                                    stockWarning: null,
                                    stockPriceCurrency: null,
                                    stockPriceMismatch: null,
                                  });
                                }
                              }}
                            />
                          )}
                        </Field>
                        <Field label={t('editor.unitPrice')} className="sm:col-span-2">
                          {(c) => (
                            <Input
                              {...c}
                              inputMode="decimal"
                              disabled={readOnly}
                              value={line.unitPrice}
                              onChange={(e) => patch(line.key, { unitPrice: e.target.value, priceOrigin: 'manual', priceAppliedByRule: false, autoPriceCurrency: null, stockPriceCurrency: null, stockPriceMismatch: null })}
                            />
                          )}
                        </Field>
                        <Field label={t('editor.discount')} className="sm:col-span-1">
                          {(c) => <Input {...c} inputMode="decimal" disabled={readOnly} value={line.discount} onChange={(e) => patch(line.key, { discount: e.target.value })} />}
                        </Field>
                        <Field label={t('editor.vat')} className="sm:col-span-1">
                          {(c) => (
                            <NativeSelect {...c} className="w-full" disabled={readOnly} value={line.vatRate} onChange={(e) => patch(line.key, { vatRate: e.target.value })}>
                              {(VAT_RATES as readonly string[]).includes(line.vatRate) ? null : <option value={line.vatRate}>{line.vatRate}</option>}
                              {VAT_RATES.map((r) => (
                                <option key={r} value={r}>
                                  {r}
                                </option>
                              ))}
                            </NativeSelect>
                          )}
                        </Field>
                        <Field label={t('editor.warrantyMonths')} className="sm:col-span-2">
                          {(c) => (
                            <Input
                              {...c}
                              inputMode="numeric"
                              disabled={readOnly}
                              placeholder={t('editor.warrantyMonthsPlaceholder')}
                              value={line.warrantyMonths ?? ''}
                              onChange={(e) => patch(line.key, { warrantyMonths: e.target.value.replace(/[^\d]/g, '').slice(0, 3) })}
                            />
                          )}
                        </Field>
                      </>
                    )}
                    {line.kind === 'item' && line.floorUnitPrice && (() => {
                      const typed = decimal(line.unitPrice);
                      if (!/^\d{1,16}(?:\.\d{1,8})?$/.test(typed)) return null;
                      const discRaw = decimal(line.discount);
                      const disc =
                        discRaw !== '' && /^\d{1,3}(?:\.\d{1,4})?$/.test(discRaw)
                          ? Decimal.min(new Decimal(100), Decimal.max(new Decimal(0), new Decimal(discRaw)))
                          : new Decimal(0);
                      const effectiveUnitPrice = new Decimal(typed).times(new Decimal(100).minus(disc)).div(100);
                      const isBelow = effectiveUnitPrice.lessThan(new Decimal(line.floorUnitPrice));
                      if (!isBelow) return null;
                      return (
                        <div className="sm:col-span-6" data-testid="quote-line-below-floor-warning">
                          <Badge variant="warning">
                            {t('priceLists.belowFloorWarning', {
                              floor: formatMoney(line.floorUnitPrice, locale, quoteCurrency),
                            })}
                          </Badge>
                        </div>
                      );
                    })()}
                    {line.kind === 'item' && line.stockItemId && !isStockUnitMismatch(line) && (() => {
                      const liveWarning =
                        line.stockOnHand != null
                          ? computeLineStockWarning(decimal(line.quantity), line.stockOnHand)
                          : (line.stockWarning ?? null);
                      return (
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs sm:col-span-6" data-testid="quote-line-stock-meta">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant="secondary" className="font-mono text-xs tabular-nums" data-testid="quote-line-stock-sku">
                              {line.stockSku ? t('stockPicker.skuBadge', { sku: line.stockSku }) : t('stockPicker.linkedBadge')}
                            </Badge>
                            {line.stockOnHand != null && (
                              <Badge variant="outline" className="tabular-nums" data-testid="quote-line-stock-onhand">
                                {line.unit
                                  ? t('stockPicker.onHandWithUnit', { onHand: line.stockOnHand, unit: line.unit })
                                  : t('stockPicker.onHand', { onHand: line.stockOnHand })}
                              </Badge>
                            )}
                            {liveWarning === 'out_of_stock' && (
                              <Badge variant="destructive" data-testid="quote-line-stock-warning">
                                {t('stockPicker.outOfStockProvisional')}
                              </Badge>
                            )}
                            {liveWarning === 'low_stock' && (
                              <Badge variant="warning" data-testid="quote-line-stock-warning">
                                {t('stockPicker.lowStockProvisional')}
                              </Badge>
                            )}
                            {line.stockPriceMismatch &&
                              line.unitPrice === '' &&
                              line.stockPriceMismatch.currency !== quoteCurrency && (
                                <span className="text-muted-foreground" role="status" data-testid="quote-line-currency-mismatch">
                                  {t('stockPicker.currencyMismatch', {
                                    price: formatMoney(line.stockPriceMismatch.price, locale, line.stockPriceMismatch.currency),
                                    itemCurrency: line.stockPriceMismatch.currency,
                                    quoteCurrency,
                                  })}
                                </span>
                              )}
                          </div>
                          {!readOnly && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="min-h-11 px-2 text-xs md:min-h-7"
                              aria-label={t('stockPicker.unlinkAria')}
                              onClick={() =>
                                patch(line.key, {
                                  stockItemId: null,
                                  stockSku: null,
                                  stockUnit: null,
                                  stockOnHand: null,
                                  stockWarning: null,
                                  stockPriceCurrency: null,
                                  stockPriceMismatch: null,
                                })
                              }
                              data-testid="quote-line-stock-unlink"
                            >
                              {t('stockPicker.unlink')}
                            </Button>
                          )}
                        </div>
                      );
                    })()}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 sm:col-span-6">
                      <div className="flex flex-wrap items-center gap-2">
                        {line.suggested && <Badge variant="outline">{t('suggest.badge')}</Badge>}
                        {line.kind === 'item' && !readOnly && (
                          <>
                            <label className="inline-flex min-h-11 md:min-h-8 cursor-pointer items-center gap-2 text-xs text-foreground">
                              <Checkbox
                                checked={line.optional}
                                onCheckedChange={(checked) => {
                                  const isOpt = Boolean(checked);
                                  patch(line.key, { optional: isOpt, selected: isOpt ? line.selected : true });
                                }}
                                data-testid={`quote-line-optional-${i + 1}`}
                              />
                              <span>{t('editor.optional')}</span>
                            </label>
                            {line.optional && (
                              <label className="inline-flex min-h-11 md:min-h-8 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                                <Checkbox
                                  checked={line.selected}
                                  onCheckedChange={(checked) => patch(line.key, { selected: Boolean(checked) })}
                                  data-testid={`quote-line-selected-${i + 1}`}
                                />
                                <span>{t('editor.selectedByDefault')}</span>
                              </label>
                            )}
                          </>
                        )}
                        {line.kind === 'item' && readOnly && line.optional && (
                          <>
                            <Badge variant="outline">{t('editor.optionalBadge')}</Badge>
                            <Badge variant={line.selected ? 'secondary' : 'outline'} data-testid={`quote-line-selection-state-${i + 1}`}>
                              {quote.status === 'accepted'
                                ? line.selected
                                  ? t('editor.optionalSelected')
                                  : t('editor.optionalNotSelected')
                                : line.selected
                                  ? t('editor.selectedByDefault')
                                  : t('editor.notSelectedByDefault')}
                            </Badge>
                          </>
                        )}
                        <span className={cn('text-sm', line.kind === 'item' && !line.selected ? 'text-muted-foreground line-through' : 'font-medium text-foreground')}>
                          {line.kind === 'item' ? (
                            <MoneyText>{t('editor.lineAmount', { amount: money(computed[i]?.amount ?? '0') })}</MoneyText>
                          ) : (
                            t('editor.textLine')
                          )}
                        </span>
                      </div>
                      {!readOnly && (
                        <div className="flex gap-1">
                          <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} disabled={i === 0} onClick={() => move(i, -1)} aria-label={t('editor.moveUp', { n: String(i + 1) })}>
                            {t('editor.up')}
                          </Button>
                          <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} disabled={i === lines.length - 1} onClick={() => move(i, 1)} aria-label={t('editor.moveDown', { n: String(i + 1) })}>
                            {t('editor.down')}
                          </Button>
                          <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={() => setLines((current) => current.filter((l) => l.key !== line.key))} aria-label={t('editor.remove', { n: String(i + 1) })}>
                            {t('editor.removeLine')}
                          </Button>
                        </div>
                      )}
                    </div>
                  </li>
                ))}
              </ol>
              {lines.length === 0 && <p className="text-sm text-muted-foreground">{t('editor.noLines')}</p>}
              {!readOnly && (
                <div className="flex flex-wrap gap-2 pt-1">
                  <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} disabled={lines.length >= QUOTE_LINES_MAX} onClick={() => setLines((current) => [...current, blank('item', vat)])}>
                    {t('editor.addItem')}
                  </Button>
                  <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} disabled={lines.length >= QUOTE_LINES_MAX} onClick={() => setLines((current) => [...current, blank('text', vat)])}>
                    {t('editor.addText')}
                  </Button>
                </div>
              )}
            </section>

            <section className="space-y-3 rounded-lg border border-border bg-muted/10 p-3.5">
              <h4 className="text-sm font-medium text-foreground">{t('editor.notesSection')}</h4>
              <Field label={t('editor.notes')}>{(c) => <Textarea {...c} rows={2} maxLength={QUOTE_TEXT_MAX} disabled={readOnly} value={notes} onChange={(e) => setNotes(e.target.value)} />}</Field>
              <Field label={t('editor.terms')}>{(c) => <Textarea {...c} rows={3} maxLength={QUOTE_TEXT_MAX} disabled={readOnly} value={terms} onChange={(e) => setTerms(e.target.value)} />}</Field>
            </section>
          </div>

          {/* Sticky right sidebar: totals, save/close, validity/buyer details, eSign & send/links. */}
          <div className="w-full space-y-4 @3xl/quote-editor:sticky @3xl/quote-editor:top-4 @3xl/quote-editor:w-[300px] @3xl/quote-editor:shrink-0" data-testid="quote-editor-sidebar">
            <section className="space-y-3 rounded-lg border border-border bg-muted/20 p-3.5">
              <h4 className="text-sm font-medium text-foreground">{t('editor.summaryTitle')}</h4>
              <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm" data-testid="quote-totals">
                <dt className="text-muted-foreground">{t('editor.subtotal')}</dt>
                <dd className="text-right text-foreground">
                  <MoneyText>{money(totals.subtotal)}</MoneyText>
                </dd>
                <dt className="text-muted-foreground">{t('editor.vatAmount')}</dt>
                <dd className="text-right text-foreground">
                  <MoneyText>{money(totals.vatAmount)}</MoneyText>
                </dd>
                {!dirty && promoDiscount.greaterThan(0) && (
                  <>
                    <dt className="text-muted-foreground">
                      {t('editor.promoDiscount')}
                      {quote.promoCode ? ` (${quote.promoCode})` : ''}
                    </dt>
                    <dd className="text-right text-foreground" data-testid="quote-promo-discount">
                      <MoneyText>-{money(promoDiscount.toFixed())}</MoneyText>
                    </dd>
                  </>
                )}
                <dt className="border-t border-border pt-2 font-semibold text-foreground">{t('editor.total')}</dt>
                <dd className="border-t border-border pt-2 text-right font-semibold text-foreground">
                  <MoneyText>{money(displayTotal)}</MoneyText>
                </dd>
                {!dirty && giftCardApplied.greaterThan(0) && (
                  <>
                    <dt className="text-muted-foreground">
                      {t('editor.giftCardApplied')}
                      {quote.giftCardCode ? ` (${quote.giftCardCode})` : ''}
                    </dt>
                    <dd className="text-right text-foreground" data-testid="quote-gift-card-applied">
                      <MoneyText>-{money(giftCardApplied.toFixed())}</MoneyText>
                    </dd>
                    <dt className="font-semibold text-foreground">{t('editor.amountDue')}</dt>
                    <dd className="text-right font-semibold text-foreground" data-testid="quote-gift-card-amount-due">
                      <MoneyText>{money(Decimal.max(0, new Decimal(displayTotal).minus(giftCardApplied)).toFixed())}</MoneyText>
                    </dd>
                  </>
                )}
              </dl>
              {!readOnly && (
                <div className="space-y-1.5 border-t border-border pt-2.5" data-testid="quote-promo-controls">
                  {quote.promoCode ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <Badge variant="success" data-testid="quote-promo-badge">
                        {quote.promoCode}
                      </Badge>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        loading={removePromo.isPending}
                        disabled={dirty || save.isPending}
                        onClick={() => removePromo.mutate({ quoteId: quote.id, version: quote.version })}
                        data-testid="quote-promo-remove"
                      >
                        {t('editor.promoRemove')}
                      </Button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1.5">
                      <Input
                        aria-label={t('editor.promoLabel')}
                        placeholder={t('editor.promoPlaceholder')}
                        maxLength={32}
                        disabled={dirty || applyPromo.isPending}
                        value={promoCodeInput}
                        onChange={(e) => setPromoCodeInput(e.target.value.toUpperCase())}
                        data-testid="quote-promo-input"
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={applyPromo.isPending}
                        disabled={dirty || promoCodeInput.trim().length < 3}
                        onClick={() =>
                          applyPromo.mutate({
                            quoteId: quote.id,
                            version: quote.version,
                            code: promoCodeInput.trim().toUpperCase(),
                          })
                        }
                        data-testid="quote-promo-apply"
                      >
                        {t('editor.promoApply')}
                      </Button>
                    </div>
                  )}
                  {dirty && <p className="text-xs text-muted-foreground">{t('editor.promoSaveFirst')}</p>}
                  {(applyPromo.error || removePromo.error) && (
                    <ErrorText>{errorMessage(applyPromo.error ?? removePromo.error)}</ErrorText>
                  )}
                  <div className="pt-1.5" data-testid="quote-gift-card-controls">
                    {quote.giftCardCode ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        <Badge variant="outline" data-testid="quote-gift-card-badge">
                          {quote.giftCardCode}
                        </Badge>
                        <span className="text-muted-foreground">{t('editor.giftCardAppliedHint')}</span>
                      </div>
                    ) : (
                      <div className="flex items-center gap-1.5">
                        <Input
                          aria-label={t('editor.giftCardLabel')}
                          placeholder={t('editor.giftCardPlaceholder')}
                          maxLength={32}
                          disabled={dirty || applyGiftCard.isPending}
                          value={giftCardCodeInput}
                          onChange={(e) => setGiftCardCodeInput(e.target.value.toUpperCase())}
                          data-testid="quote-gift-card-input"
                        />
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          loading={applyGiftCard.isPending}
                          disabled={dirty || giftCardCodeInput.trim().length < 4}
                          onClick={() => applyGiftCard.mutate(giftCardCodeInput.trim().toUpperCase())}
                          data-testid="quote-gift-card-apply"
                        >
                          {t('editor.giftCardApply')}
                        </Button>
                      </div>
                    )}
                    {applyGiftCard.error && <ErrorText>{errorMessage(applyGiftCard.error)}</ErrorText>}
                  </div>
                </div>
              )}
              {!readOnly && quote.status === 'draft' && (
                <div className="space-y-1.5 border-t border-border pt-2.5">
                  <PaymentMilestoneEditor
                    mode="quote"
                    total={quote.total}
                    currency={quote.currency ?? 'VND'}
                    existing={quote.milestones ?? []}
                    disabled={dirty}
                    saving={setQuoteMilestones.isPending}
                    error={setQuoteMilestones.error ? errorMessage(setQuoteMilestones.error) : null}
                    onSave={(milestones) =>
                      setQuoteMilestones.mutate({
                        quoteId: quote.id,
                        version: quote.version,
                        milestones,
                      })
                    }
                    testIdPrefix="quote-milestone"
                  />
                  {dirty && <p className="text-xs text-muted-foreground">{t('orders.milestones.saveDraftFirst')}</p>}
                </div>
              )}
              {invalid !== null && <ErrorText>{t('editor.lineInvalid', { n: String(invalid) })}</ErrorText>}
              {(priceResolveError || save.error || copy.error) && (
                <ErrorText>{errorMessage(priceResolveError ?? save.error ?? copy.error)}</ErrorText>
              )}
              {canRemovePromoAndSave && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={cn('w-full', PHONE_TARGET)}
                  loading={save.isPending || pendingResolveCount > 0 || resolvingSubmit}
                  onClick={() => void saveQuoteWithFlush(true)}
                  data-testid="quote-promo-remove-and-save"
                >
                  {t('editor.promoRemoveAndSave')}
                </Button>
              )}
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {!readOnly && (
                  <Button
                    type="submit"
                    className={cn('flex-1', PHONE_TARGET)}
                    loading={save.isPending || pendingResolveCount > 0 || resolvingSubmit}
                  >
                    {t('editor.save')}
                  </Button>
                )}
                {dirty && !readOnly ? (
                  <ConfirmDialog
                    title={t('editor.discardTitle')}
                    render={<Button type="button" variant="ghost" className={PHONE_TARGET} />}
                    description={t('editor.discardDescription')}
                    confirm={t('editor.discardYes')}
                    cancel={t('editor.discardKeep')}
                    destructive
                    onConfirm={onClose}
                  >
                    {t('editor.cancel')}
                  </ConfirmDialog>
                ) : (
                  <Button type="button" variant="ghost" className={cn(readOnly ? 'w-full' : undefined, PHONE_TARGET)} onClick={onClose}>
                    {readOnly ? t('editor.close') : t('editor.cancel')}
                  </Button>
                )}
              </div>
            </section>

            <section className="space-y-3 rounded-lg border border-border bg-card p-3.5">
              <h4 className="text-sm font-medium text-foreground">{t('editor.detailsTitle')}</h4>
              <Field label={t('editor.currency')}>
                {(c) => (
                  <NativeSelect
                    {...c}
                    disabled={readOnly}
                    className="w-full"
                    value={quoteCurrency}
                    onChange={(e) => handleCurrencyChange(e.target.value)}
                    data-testid="quote-currency-select"
                  >
                    {currencyOptions.map((code) => (
                      <option key={code} value={code}>
                        {code}
                      </option>
                    ))}
                  </NativeSelect>
                )}
              </Field>
              <Field label={t('editor.validUntil')}>
                {(c) => <DateInput {...c} required disabled={readOnly} value={validUntil} onChange={setValidUntil} />}
              </Field>
              {!isDraft && quote.buyer && (
                <p className="text-sm text-muted-foreground" data-testid="quote-buyer">
                  {t('editor.buyer', { name: quote.buyer.name })}
                </p>
              )}
              {projectsEnabled &&
                quote.status === 'accepted' &&
                !isCompletedSignQuoteBannerVisible(quote, signEnvelope, Boolean(signEnabled)) &&
                (linkedProject || (canEdit && onCreateProject)) && (
                  <div className="pt-1">
                    {linkedProject ? (
                      <Link
                        to="/$slug/projects/$id"
                        params={{ slug, id: linkedProject.id }}
                        className="inline-flex min-h-11 md:min-h-8 w-full items-center justify-center rounded-md border border-border bg-background px-3 py-1 text-xs font-medium text-foreground hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                        data-testid="quote-editor-open-project"
                      >
                        {t('projectKickoff.openProject')}
                      </Link>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 md:min-h-8 w-full"
                        onClick={onCreateProject}
                        data-testid="quote-editor-create-project"
                      >
                        {t('projectKickoff.createProject')}
                      </Button>
                    )}
                  </div>
                )}
            </section>

            <QuoteSignedBanner
              quote={quote}
              canEdit={canEdit}
              {...(signEnabled !== undefined ? { signEnabled } : {})}
              {...(signEnvelope !== undefined ? { envelope: signEnvelope } : {})}
              {...(confirmedOrder !== undefined ? { confirmedOrder } : {})}
              {...(heldLines !== undefined ? { heldLines } : {})}
              {...(onAccepted ? { onAccepted } : {})}
              {...(projectsEnabled !== undefined ? { projectsEnabled } : {})}
              {...(linkedProject !== undefined ? { linkedProject } : {})}
              {...(onCreateProject ? { onCreateProject } : {})}
            />
            {sent?.link && <NewLink quote={quote} link={sent.link} />}
            {sent?.mailed !== undefined && sent.mailed !== null && (
              <p role="status" className="rounded-lg border border-border bg-muted p-3 text-sm text-foreground" data-testid="quote-mailed">
                {sent.mailed ? t('send.mailedTo', { to: sent.mailed }) : t('send.mailed')}
              </p>
            )}
            {!readOnly && !sent && meetingsInstalled() && (
              <QuoteMinutesCheck key={`${quote.id}-${quote.version}`} quoteId={quote.id} quoteVersion={quote.version} dirty={dirty} />
            )}
            {!readOnly && !sent && <QuoteSendPanel quote={quote} dirty={dirty} canManage={canManage ?? false} onSent={(done) => onSent({ link: done.link, mailed: done.mailed })} />}
            {!isDraft && <QuoteLinks quote={quote} canEdit={canEdit} />}
          </div>
        </div>
      </form>
      {!readOnly && <QuotePresetsDialog open={presetsOpen} onOpenChange={setPresetsOpen} canEdit={canEdit} currency={orgBaseCurrency} defaultVat={vat} />}
    </>
  );
}

function QuoteRow({
  quote,
  slug,
  canEdit,
  isOpen,
  fallbackCurrency = 'VND',
  isGlobal = false,
  signEnabled,
  signEnvelope,
  signLoading,
  withFinance,
  projectsEnabled,
  linkedProject,
  onCreateProject,
  confirmedOrder,
  heldLines,
  hasActiveRevision = false,
  onAccepted,
  onOpen,
  onPreviewPdf,
}: {
  quote: QuoteSummary;
  slug: string;
  canEdit: boolean;
  isOpen?: boolean | undefined;
  fallbackCurrency?: string | undefined;
  isGlobal?: boolean | undefined;
  signEnabled: boolean;
  signEnvelope: SignEnvelopeBySourceItem | null;
  signLoading: boolean;
  withFinance: boolean;
  projectsEnabled: boolean;
  linkedProject: Pick<ProjectByCrmSourceItem, 'id' | 'name'> | null;
  onCreateProject: () => void;
  confirmedOrder?: Pick<SalesOrderSummary, 'id' | 'number'> | null | undefined;
  heldLines?: ReadonlyMap<number, 'draft' | 'issued'> | null | undefined;
  hasActiveRevision?: boolean | undefined;
  onAccepted: (decided: QuoteDecided) => void;
  onOpen: () => void;
  onPreviewPdf?: (() => void) | undefined;
}) {
  const t = useTranslations('quotes');
  const { locale } = useLocaleSetting();
  const remove = useMutation(orpc.crm.quotes.deleteDraft.mutationOptions({ onSuccess: refreshQuotes }));
  const revise = useMutation(orpc.crm.quotes.revise.mutationOptions({ onSuccess: refreshQuotes }));
  const [syncNotice, setSyncNotice] = useState<'none' | 'proposed' | null>(null);
  const confirmPayment = useMutation(
    orpc.crm.quotes.confirmPayment.mutationOptions({
      onSuccess: () => {
        setSyncNotice(null);
        refreshQuotes();
      },
    }),
  );
  const dismissProposal = useMutation(
    orpc.crm.quotes.dismissPaymentProposal.mutationOptions({
      onSuccess: () => {
        setSyncNotice(null);
        refreshQuotes();
      },
    }),
  );
  const syncPayment = useMutation(
    orpc.crm.quotes.syncPaymentMatches.mutationOptions({
      onSuccess: (res) => {
        setSyncNotice(res.proposed > 0 ? 'proposed' : 'none');
        refreshQuotes();
      },
    }),
  );
  const label = quote.number ? quoteLabel(quote) : t('draftLabel');
  const decisionWords = useTranslations('quotes.decision');
  const [decision, setDecision] = useState<QuoteDecisionMode | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmManualPaid, setConfirmManualPaid] = useState(false);
  const canManagePayment = canEdit && (quote.status === 'sent' || quote.status === 'accepted');
  const paymentStatus = quote.paymentStatus ?? 'unpaid';
  const canDecide = canDecideQuote(quote, canEdit);
  const editing = quote.status === 'draft' && canEdit;
  const showSignedBanner = isCompletedSignQuoteBannerVisible(quote, signEnvelope, signEnabled);
  const showRowProjectCta =
    projectsEnabled &&
    quote.status === 'accepted' &&
    !showSignedBanner &&
    (linkedProject !== null || canEdit);
  // The quote as a PDF (#2695), for anyone who may read it: the same quote the screen shows, made by the server.
  const pdf = useMutation({
    mutationFn: async () => {
      const response = await apiFetch(`/api/crm/quotes/${quote.id}/pdf`, slug ? { orgSlug: slug } : {});
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement('a');
      link.href = url;
      link.download = quotePdfFilename(quote, isGlobal);
      link.click();
      URL.revokeObjectURL(url);
    },
  });
  return (
    <li
      className={cn(
        'space-y-3 rounded-xl border p-3.5 text-sm transition-colors motion-reduce:transition-none',
        isOpen ? 'border-primary/60 bg-primary/5' : 'border-border bg-card',
      )}
      aria-current={isOpen ? 'true' : undefined}
      data-testid="quote-row"
      data-active={isOpen ? 'true' : undefined}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-foreground">{label}</span>
            <Badge variant={statusVariant(quote.status, quote.expired)}>{quote.expired ? t('status.expired') : t(`status.${quote.status}`)}</Badge>
            {(quote.status === 'sent' || quote.status === 'accepted') && paymentStatus === 'paid' && (
              <Badge variant="success" data-testid="quote-payment-paid-badge">
                {t('payment.paidBadge')}
              </Badge>
            )}
            {(quote.status === 'sent' || quote.status === 'accepted') && paymentStatus === 'proposed' && (
              <Badge variant="warning" data-testid="quote-payment-proposed-badge">
                {t('payment.proposedBadge')}
              </Badge>
            )}
            <AiWrittenBadge actorOrigin={quote.actorOrigin} tainted={quote.tainted} />
          </div>
          <p className="text-xs text-muted-foreground">
            {t('row.validAndLines', { date: formatDate(quote.validUntil, locale), count: String(quote.lineCount) })}
          </p>
          {quote.paymentCode && (quote.status === 'sent' || quote.status === 'accepted') && (
            <p className="text-xs text-muted-foreground" data-testid="quote-payment-code">
              {t('payment.transferCode', { code: quote.paymentCode })}
            </p>
          )}
          {quote.firstViewedAt && (
            <p className="text-xs text-muted-foreground" data-testid="quote-viewed">
              {t('row.viewed', { time: formatDate(quote.firstViewedAt.slice(0, 10), locale) })}
            </p>
          )}
          {syncNotice && (
            <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="quote-payment-sync-status">
              {syncNotice === 'proposed' ? t('payment.syncProposed') : t('payment.syncNone')}
            </p>
          )}
          {(remove.error || revise.error || pdf.error || confirmPayment.error || dismissProposal.error || syncPayment.error) && (
            <ErrorText>
              {errorMessage(remove.error ?? revise.error ?? pdf.error ?? confirmPayment.error ?? dismissProposal.error ?? syncPayment.error)}
            </ErrorText>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 sm:justify-end">
          <MoneyText className="text-sm font-semibold text-foreground" data-testid="quote-row-total">
            {formatMoney(quote.total, locale, quote.currency ?? fallbackCurrency)}
          </MoneyText>
          <div className="flex flex-wrap items-center gap-1.5">
            {/* One primary action by the quote's state, the rest in the menu (#3645): a sent quote's next step is the customer's answer. */}
            {canDecide ? (
              <Button size="sm" className={PHONE_TARGET} onClick={() => setDecision((d) => (d === 'accept' ? null : 'accept'))} aria-expanded={decision === 'accept'} data-testid="quote-accept-open">
                {decisionWords('accept')}
              </Button>
            ) : (
              <Button size="sm" variant={editing ? 'default' : 'outline'} className={PHONE_TARGET} aria-expanded={Boolean(isOpen)} onClick={onOpen}>
                {editing ? t('row.edit') : t('row.view')}
              </Button>
            )}
            {signEnabled && (
              <QuoteSignHandoff quote={quote} canEdit={canEdit} envelope={signEnvelope} envelopeLoading={signLoading} signEnabled={signEnabled} />
            )}
            {showRowProjectCta &&
              (linkedProject ? (
                <Link
                  to="/$slug/projects/$id"
                  params={{ slug, id: linkedProject.id }}
                  className="inline-flex min-h-11 md:min-h-8 items-center justify-center rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                  data-testid="quote-row-open-project"
                >
                  {t('projectKickoff.openProject')}
                </Link>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 md:min-h-8"
                  onClick={onCreateProject}
                  data-testid="quote-row-create-project"
                >
                  {t('projectKickoff.createProject')}
                </Button>
              ))}
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button size="sm" variant="outline" className={PHONE_TARGET} aria-label={t('row.more', { label })} data-testid="quote-row-menu" />} disabled={pdf.isPending}>
                <span aria-hidden="true">⋯</span>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {canDecide && <DropdownMenuItem onClick={onOpen}>{t('row.view')}</DropdownMenuItem>}
                {onPreviewPdf && (
                  <DropdownMenuItem onClick={onPreviewPdf} data-testid="quote-row-preview-pdf">
                    {t('row.previewPdf')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={() => pdf.mutate()}>{t('row.pdf')}</DropdownMenuItem>
                {canDecide && paymentStatus === 'unpaid' && (
                  <DropdownMenuItem onClick={() => setDecision((d) => (d === 'decline' ? null : 'decline'))} data-testid="quote-decline-open">
                    {decisionWords('decline')}
                  </DropdownMenuItem>
                )}
                {canEdit && !hasActiveRevision && (quote.status === 'sent' || quote.status === 'declined') && paymentStatus === 'unpaid' && (
                  <DropdownMenuItem onClick={() => revise.mutate({ quoteId: quote.id })}>{t('row.revise')}</DropdownMenuItem>
                )}
                {canManagePayment && paymentStatus === 'unpaid' && withFinance && quote.paymentCode && (
                  <DropdownMenuItem
                    disabled={syncPayment.isPending}
                    onClick={() => syncPayment.mutate({ quoteId: quote.id })}
                    data-testid="quote-payment-sync"
                  >
                    {t('payment.checkBankMatch')}
                  </DropdownMenuItem>
                )}
                {canManagePayment && paymentStatus !== 'paid' && (
                  <DropdownMenuItem onClick={() => setConfirmManualPaid(true)} data-testid="quote-payment-mark-manual">
                    {t('payment.markManualPaid')}
                  </DropdownMenuItem>
                )}
                {editing && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={() => setConfirmDelete(true)}>{t('row.delete')}</DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            <ConfirmDialog
              open={confirmDelete}
              onOpenChange={setConfirmDelete}
              title={t('row.deleteTitle')}
              description={t('row.deleteDescription')}
              confirm={t('row.deleteYes')}
              destructive
              onConfirm={() => remove.mutate({ quoteId: quote.id })}
            />
            <ConfirmDialog
              open={confirmManualPaid}
              onOpenChange={setConfirmManualPaid}
              title={t('payment.manualDialogTitle')}
              description={t('payment.manualDialogDescription', {
                total: formatMoney(quote.total, locale, quote.currency ?? fallbackCurrency),
              })}
              confirm={t('payment.confirmPaidButton')}
              onConfirm={() => confirmPayment.mutate({ quoteId: quote.id, version: quote.version, mode: 'manual' })}
            />
          </div>
        </div>
      </div>
      {quote.customerResponseAction && (
        <section
          className="space-y-1.5 rounded-md border border-border bg-muted/30 p-3 text-xs"
          data-testid="quote-row-customer-response"
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <p className="text-sm font-medium text-foreground">
                  {quote.customerResponseAction === 'decline'
                    ? t('editor.customerResponseDeclinedTitle')
                    : t('editor.customerResponseRevisionTitle')}
                </p>
                <Badge variant="outline">{t('editor.customerResponseUntrustedBadge')}</Badge>
              </div>
              {quote.customerResponseReasonCode && (
                <p className="text-muted-foreground">
                  {t('editor.customerResponseReason', {
                    reason: t(`editor.customerResponseReasons.${quote.customerResponseReasonCode}`),
                  })}
                </p>
              )}
              {quote.customerResponseNote && (
                <p className="break-words whitespace-pre-line text-muted-foreground">
                  {t('editor.customerResponseNote', { note: quote.customerResponseNote })}
                </p>
              )}
            </div>
            {canEdit && !hasActiveRevision && (quote.status === 'sent' || quote.status === 'declined') && paymentStatus === 'unpaid' && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={revise.isPending}
                disabled={revise.isPending}
                onClick={() => revise.mutate({ quoteId: quote.id })}
                data-testid="quote-row-customer-response-revise"
              >
                {t('editor.customerResponseReviseCta')}
              </Button>
            )}
          </div>
        </section>
      )}
      {(quote.status === 'sent' || quote.status === 'accepted') && paymentStatus === 'proposed' && (
        <ProposalSurface proposed className="space-y-2 p-3" data-testid="quote-payment-proposal">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 space-y-0.5">
              <p className="text-sm font-medium text-foreground">{t('payment.proposalTitle')}</p>
              <p className="text-xs text-muted-foreground">
                {t('payment.proposalHint', {
                  amount: formatMoney(quote.paymentProposedAmount ?? quote.total, locale, quote.currency ?? fallbackCurrency),
                  code: quote.paymentCode ?? '',
                  source: quote.paymentProposedSource === 'payment_collection' ? t('payment.sourceCollection') : t('payment.sourceBankFeed'),
                })}
              </p>
            </div>
            {canEdit && (
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  className={PHONE_TARGET}
                  loading={confirmPayment.isPending}
                  disabled={confirmPayment.isPending || dismissProposal.isPending}
                  onClick={() => confirmPayment.mutate({ quoteId: quote.id, version: quote.version, mode: 'confirm_proposal' })}
                  data-testid="quote-payment-confirm"
                >
                  {t('payment.confirmPaidButton')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  loading={dismissProposal.isPending}
                  disabled={confirmPayment.isPending || dismissProposal.isPending}
                  onClick={() => dismissProposal.mutate({ quoteId: quote.id, version: quote.version })}
                  data-testid="quote-payment-dismiss"
                >
                  {t('payment.dismissProposalButton')}
                </Button>
              </div>
            )}
          </div>
        </ProposalSurface>
      )}
      {signEnabled && (
        <QuoteSignedBanner
          quote={quote}
          canEdit={canEdit}
          signEnabled={signEnabled}
          envelope={signEnvelope}
          confirmedOrder={confirmedOrder}
          heldLines={heldLines}
          onAccepted={onAccepted}
          projectsEnabled={projectsEnabled}
          linkedProject={linkedProject}
          onCreateProject={onCreateProject}
        />
      )}
      {decision && canDecide && <QuoteDecisionPanel quote={quote} mode={decision} onDone={() => setDecision(null)} />}
    </li>
  );
}

// The deal's quotes tab: its quotes newest first, "Tạo báo giá" for those who write, and the editor of the one opened.
export function DealQuotes({
  deal,
  canEdit,
  initialQuoteId,
  onDismissInitialQuote,
  onClose,
}: {
  deal: Deal;
  canEdit: boolean;
  initialQuoteId?: string | null | undefined;
  onDismissInitialQuote?: (() => void) | undefined;
  onClose?: () => void;
}) {
  const t = useTranslations('quotes');
  const { locale } = useLocaleSetting();
  const validInitialQuoteId = normalizeQuoteId(initialQuoteId);
  const quotes = useQuery(orpc.crm.quotes.byDeal.queryOptions({ input: { dealId: deal.id } }));
  const orders = useQuery(orpc.crm.salesOrders.byDeal.queryOptions({ input: { dealId: deal.id } }));
  const [openId, setOpenId] = useState<string | null>(validInitialQuoteId);
  const [sentFor, setSentFor] = useState<({ quoteId: string } & SentState) | null>(null);
  const [previewQuote, setPreviewQuote] = useState<QuotePdfPreviewTarget | null>(null);
  useEffect(() => {
    setOpenId(validInitialQuoteId);
    setSentFor(null);
    setPreviewQuote(null);
  }, [deal.id, validInitialQuoteId]);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const [kickoffQuote, setKickoffQuote] = useState<QuoteKickoffSource | null>(null);
  const [recentAcceptedOrders, setRecentAcceptedOrders] = useState<Readonly<Record<string, { id: string; number: string }>>>({});
  const org = useQuery(orpc.org.get.queryOptions());
  const orgBaseCurrency = org.data?.baseCurrency ?? 'VND';
  const isGlobalOrg = org.data?.localizationPack === 'global';
  const rawDealCurrency: string | undefined = deal.currency?.trim().toUpperCase() || undefined;
  const dealCurrency = rawDealCurrency ?? orgBaseCurrency;
  const kpi = useMemo(() => summarizeDealQuotesByCurrency(quotes.data ?? [], dealCurrency), [quotes.data, dealCurrency]);
  const canManage = org.data?.role === 'owner' || org.data?.role === 'admin';
  const { slug } = useParams({ strict: false }) as { slug: string };
  useEffect(() => {
    setPreviewQuote(null);
  }, [slug]);
  // The letterhead is the org's, set once in Settings (#3645); here a hint while there is neither a logo nor a phone or email to print.
  const letterhead = useQuery({ ...orpc.crm.quotes.setting.queryOptions({ input: {} }), enabled: canManage });
  const bare = canManage && letterhead.data !== undefined && letterhead.data.logoFileId === null && !letterhead.data.phone && !letterhead.data.email;
  const signEnabled = useSignAppEnabled();
  const signQuoteIds = (quotes.data ?? []).map((q) => q.id);
  const signIdChunks: string[][] = [];
  for (let i = 0; i < signQuoteIds.length; i += SIGN_BY_SOURCE_MAX) {
    signIdChunks.push(signQuoteIds.slice(i, i + SIGN_BY_SOURCE_MAX));
  }
  const signEnvelopeQueries = useQueries({
    queries: signIdChunks.map((chunk) => ({
      ...orpc.sign.envelope.by_source.queryOptions({ input: { sourceKind: 'crm_quote', sourceIds: chunk } }),
      enabled: signEnabled && chunk.length > 0,
      retry: false,
      refetchInterval: (query: { state: { data: { items: SignEnvelopeBySourceItem[] } | undefined } }) =>
        signEnabled ? signEnvelopePollMs(query.state.data?.items) : false,
    })),
  });
  const signEnvelopesPending = signEnvelopeQueries.some((q) => q.isPending);
  const signEnvelopesError = signEnvelopeQueries.some((q) => q.isError);
  const signEnvelopeByQuote = new Map<string, SignEnvelopeBySourceItem>();
  for (const query of signEnvelopeQueries) {
    for (const item of query.data?.items ?? []) {
      signEnvelopeByQuote.set(item.sourceId, item);
    }
  }
  const projectsEnabled = useProjectsAppEnabled();
  const eligibleProjectQuoteIds = projectsEnabled
    ? (quotes.data ?? [])
        .filter(
          (q) =>
            q.status === 'accepted' ||
            isCompletedSignQuoteBannerVisible(q, signEnvelopeByQuote.get(q.id), signEnabled),
        )
        .map((q) => q.id)
    : [];
  const projectQuoteIdChunks: string[][] = [];
  for (let i = 0; i < eligibleProjectQuoteIds.length; i += PROJECT_CRM_SOURCE_LOOKUP_MAX) {
    projectQuoteIdChunks.push(
      eligibleProjectQuoteIds.slice(i, i + PROJECT_CRM_SOURCE_LOOKUP_MAX),
    );
  }
  const linkedProjectQueries = useQueries({
    queries: projectQuoteIdChunks.map((chunk) => ({
      ...orpc.projects.byCrmSource.queryOptions({ input: { quoteIds: chunk } }),
      enabled: projectsEnabled && chunk.length > 0,
      retry: false,
    })),
  });
  const linkedProjectByQuote = new Map<string, ProjectByCrmSourceItem>();
  for (const query of linkedProjectQueries) {
    for (const proj of query.data?.projects ?? []) {
      if (proj.crmQuoteId && !linkedProjectByQuote.has(proj.crmQuoteId)) {
        linkedProjectByQuote.set(proj.crmQuoteId, proj);
      }
    }
  }
  const withFinance = financeModuleInstalled();
  const confirmedOrderIds = (orders.data ?? [])
    .filter((o) => o.status === 'confirmed')
    .map((o) => o.id)
    .slice(0, ORDER_LINE_INVOICE_ORDERS_MAX);
  const invoiceStates = useQuery({
    ...orpc.einvoice.drafts.orderLines.queryOptions({ input: { orderIds: confirmedOrderIds } }),
    enabled: confirmedOrderIds.length > 0 && withFinance,
    retry: false,
  });
  const askedInvoiceOrderIds = new Set(confirmedOrderIds);
  const heldLinesForOrder = (
    order: Pick<SalesOrderSummary, 'id'> | null | undefined,
  ): ReadonlyMap<number, 'draft' | 'issued'> | null | undefined => {
    if (!order) return null;
    if (!askedInvoiceOrderIds.has(order.id)) {
      return new Map();
    }
    if (!invoiceStates.data) return null;
    return new Map(
      (invoiceStates.data.orders.find((x) => x.orderId === order.id)?.lines ?? []).map(
        (l) => [l.lineNo, l.state] as const,
      ),
    );
  };
  const handleQuoteAccepted = (decided: QuoteDecided) => {
    if (!decided.orderId) return;
    const orderId = decided.orderId;
    setRecentAcceptedOrders((prev) => ({
      ...prev,
      [decided.quoteId]: { id: orderId, number: decided.orderNumber ?? '' },
    }));
  };
  const confirmedOrderFor = (quoteId: string): Pick<SalesOrderSummary, 'id' | 'number'> | null | undefined => {
    const ordersForQuote = (orders.data ?? []).filter((o) => o.quoteId === quoteId);
    if (ordersForQuote.length > 0) {
      const confirmed = ordersForQuote.find((o) => o.status === 'confirmed');
      return confirmed ? { id: confirmed.id, number: confirmed.number } : null;
    }
    return recentAcceptedOrders[quoteId];
  };
  const opened = useQuery({
    ...orpc.crm.quotes.get.queryOptions({ input: { quoteId: openId ?? '' } }),
    enabled: openId !== null,
    // While a member waits for a discount approval (#11936) the answer comes from someone else's screen; the editor is keyed by version, so unsaved text stays.
    refetchInterval: (query) => (!canManage && query.state.data?.discountApproval?.state === 'requested' ? 30_000 : false),
  });
  const create = useMutation(
    orpc.crm.quotes.save.mutationOptions({
      onSuccess: (quote) => {
        refreshQuotes();
        setOpenId(quote.id);
      },
    }),
  );
  return (
    <section className="space-y-5" aria-label={t('title', { deal: deal.title })} data-testid="deal-quotes">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('title', { deal: deal.title })}</h3>
            {quotes.data && quotes.data.length > 0 && (
              <Badge variant="outline" className="tabular-nums">
                {quotes.data.length}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canEdit && (
              <Button size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setPresetsOpen(true)} data-testid="quote-presets-open">
                {t('presets.button')}
              </Button>
            )}
            {canEdit && (
              <Button
                size="sm"
                className={PHONE_TARGET}
                loading={create.isPending}
                onClick={() => {
                  const parsedCurrency = rawDealCurrency ? zBaseCurrency.safeParse(rawDealCurrency) : null;
                  create.mutate({
                    dealId: deal.id,
                    ...(parsedCurrency?.success ? { currency: parsedCurrency.data } : {}),
                    lines: [],
                  });
                }}
              >
                {t('create')}
              </Button>
            )}
            {onClose && (
              <Button size="sm" variant="ghost" className={PHONE_TARGET} onClick={onClose}>
                {t('editor.close')}
              </Button>
            )}
          </div>
        </div>
        {quotes.data && quotes.data.length > 0 && (
          <div role="group" className="grid grid-cols-2 gap-2 sm:grid-cols-4" aria-label={t('kpi.label')} data-testid="deal-quotes-kpi">
            <div className="rounded-lg border border-border bg-muted/20 px-3 py-2">
              <p className="text-xs text-muted-foreground">{t('kpi.draft')}</p>
              <p className="mt-0.5 text-sm font-semibold tabular-nums text-foreground" data-testid="deal-quotes-kpi-draft">
                {kpi.draftCount}
              </p>
            </div>
            <div className="rounded-lg border border-border bg-muted/20 px-3 py-2">
              <p className="text-xs text-muted-foreground">{t('kpi.sent')}</p>
              <p className="mt-0.5 text-sm font-semibold tabular-nums text-foreground" data-testid="deal-quotes-kpi-sent">
                {kpi.sentCount}
              </p>
            </div>
            <div className="rounded-lg border border-border bg-muted/20 px-3 py-2">
              <p className="text-xs text-muted-foreground">{t('kpi.accepted')}</p>
              <p className="mt-0.5 text-sm font-semibold tabular-nums text-foreground" data-testid="deal-quotes-kpi-accepted">
                {kpi.acceptedCount}
              </p>
            </div>
            <div className="rounded-lg border border-border bg-muted/20 px-3 py-2">
              <p className="text-xs text-muted-foreground">{t('kpi.acceptedTotal')}</p>
              <p className="mt-0.5 text-sm font-semibold text-foreground" data-testid="deal-quotes-kpi-accepted-total">
                <MoneyText>
                  {kpi.acceptedByCurrency.length > 0
                    ? kpi.acceptedByCurrency.map((b) => formatMoney(b.total, locale, b.currency)).join(' · ')
                    : formatMoney('0', locale, dealCurrency)}
                </MoneyText>
              </p>
            </div>
          </div>
        )}
      </div>
      <QuotePresetsDialog open={presetsOpen} onOpenChange={setPresetsOpen} canEdit={canEdit} currency={orgBaseCurrency} defaultVat={isGlobalOrg ? '0%' : '10%'} />
      {bare && (
        <p className="rounded-lg border border-border bg-muted/25 px-3 py-2 text-sm text-muted-foreground" data-testid="quote-letterhead-hint">
          {t('settings.bare')}{' '}
          <Link to="/$slug/settings/sales" params={{ slug }} hash={QUOTE_SETTINGS_ID} className="text-link underline">
            {t('settings.setUp')}
          </Link>
        </p>
      )}
      {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
      {quotes.data && <QuoteDealOffers dealId={deal.id} quotes={quotes.data} canEdit={canEdit} currency={dealCurrency} />}
      {quotes.error ? (
        <ErrorText>{errorMessage(quotes.error)}</ErrorText>
      ) : quotes.data?.length === 0 ? (
        <Empty compact title={t('empty')} hint={canEdit ? t('emptyHint') : undefined} />
      ) : (
        <ul className="space-y-2.5">
          {quotes.data?.map((q) => {
            const confirmedOrder = confirmedOrderFor(q.id);
            return (
              <QuoteRow
                key={q.id}
                quote={q}
                slug={slug ?? ''}
                canEdit={canEdit}
                isOpen={openId === q.id}
                fallbackCurrency={dealCurrency}
                isGlobal={isGlobalOrg}
                signEnabled={signEnabled}
                signEnvelope={signEnvelopesPending ? null : (signEnvelopeByQuote.get(q.id) ?? null)}
                signLoading={signEnvelopesPending || signEnvelopesError}
                withFinance={withFinance}
                projectsEnabled={projectsEnabled}
                linkedProject={linkedProjectByQuote.get(q.id) ?? null}
                onCreateProject={() => setKickoffQuote(q)}
                confirmedOrder={confirmedOrder}
                heldLines={heldLinesForOrder(confirmedOrder)}
                hasActiveRevision={quotes.data?.some((other) => other.revisesId === q.id && other.status !== 'superseded') ?? false}
                onAccepted={handleQuoteAccepted}
                onOpen={() => setOpenId(q.id)}
                onPreviewPdf={() => setPreviewQuote({ id: q.id, number: q.number, label: quoteLabel(q) })}
              />
            );
          })}
        </ul>
      )}
      {openId !== null && opened.isPending && !opened.data && (
        <div className="space-y-3 rounded-xl border border-border bg-card p-4" aria-busy="true" data-testid="quote-editor-loading">
          <p className="text-xs text-muted-foreground">{t('editor.loading')}</p>
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-24 w-full" />
        </div>
      )}
      {openId !== null && opened.error && <ErrorText>{errorMessage(opened.error)}</ErrorText>}
      {openId !== null && opened.data && opened.data.dealId === deal.id && (() => {
        const openedOrder = confirmedOrderFor(opened.data.id);
        return (
          <QuoteEditor
            key={`${opened.data.id}:${opened.data.version}`}
            quote={opened.data}
            canEdit={canEdit}
            canManage={canManage}
            sent={sentFor?.quoteId === opened.data.id ? sentFor : null}
            fallbackCurrency={dealCurrency}
            orgBaseCurrency={org.data?.baseCurrency}
            isGlobal={isGlobalOrg}
            signEnabled={signEnabled}
            signEnvelope={quotes.data ? (signEnvelopesPending ? null : (signEnvelopeByQuote.get(opened.data.id) ?? null)) : undefined}
            projectsEnabled={projectsEnabled}
            linkedProject={linkedProjectByQuote.get(opened.data.id) ?? null}
            onCreateProject={() => setKickoffQuote(opened.data)}
            confirmedOrder={openedOrder}
            heldLines={heldLinesForOrder(openedOrder)}
            onAccepted={handleQuoteAccepted}
            onSent={(done) => setSentFor({ quoteId: opened.data.id, ...done })}
            onClose={() => {
              if (openId === validInitialQuoteId) onDismissInitialQuote?.();
              setOpenId(null);
              setSentFor(null);
            }}
          />
        );
      })()}
      <DealOrders dealId={deal.id} canEdit={canEdit} fallbackCurrency={dealCurrency} quoteEnvelopesByQuoteId={signEnabled ? signEnvelopeByQuote : undefined} />
      <QuotePdfPreviewDialog
        open={previewQuote !== null}
        quote={previewQuote}
        orgSlug={slug}
        isGlobal={isGlobalOrg}
        onOpenChange={(open) => {
          if (!open) setPreviewQuote(null);
        }}
      />
      {projectsEnabled && kickoffQuote !== null && (
        <Suspense fallback={null}>
          <LazyQuoteProjectKickoffDialog
            open
            onOpenChange={(open) => {
              if (!open) setKickoffQuote(null);
            }}
            quote={kickoffQuote}
            slug={slug ?? ''}
            salesOrderId={confirmedOrderFor(kickoffQuote.id)?.id ?? null}
            onCreated={() => setKickoffQuote(null)}
          />
        </Suspense>
      )}
    </section>
  );
}
