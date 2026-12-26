// SPDX-License-Identifier: AGPL-3.0-only
// Searchable, keyboard-accessible Finance stock catalog picker for CRM Quote Editor (#11934, docs/plan/crm-quotes.md sections 2, 4.2, 5, 10).
// Consumes `crm.quotes.stockCatalog` (selling-side fields only; zero cost/margin/supplier data).
// Preserves decimal string money formatting and refuses silent cross-currency price overwrites.
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  QUOTE_STOCK_CATALOG_PAGE_SIZE,
  QUOTE_STOCK_CATALOG_SEARCH_MAX,
  zBaseCurrency,
  type QuoteStockCatalogItem,
  type QuoteStockWarningKind,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { cn } from '@ludy/ui/lib/utils';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import { ErrorText, RowsSkeleton } from './ui.tsx';

const SEARCH_DEBOUNCE_MS = 200;

export interface StockPriceMismatch {
  price: string;
  currency: string;
}

export interface StockLineDraftFields {
  kind: 'item';
  description: string;
  unit: string;
  quantity: string;
  unitPrice: string;
  discount: string;
  vatRate: string;
  stockItemId: string;
  optional: boolean;
  selected: boolean;
  stockSku: string;
  stockUnit: string | null;
  stockOnHand: string;
  stockWarning: QuoteStockWarningKind | null;
  stockPriceCurrency: string | null;
  stockPriceMismatch: StockPriceMismatch | null;
}

export function isStockOutOfStock(onHand: string): boolean {
  try {
    return money(onHand.trim()).lessThanOrEqualTo(0);
  } catch {
    return false;
  }
}

export function computeLineStockWarning(
  quantity: string,
  onHand: string | null | undefined,
): QuoteStockWarningKind | null {
  if (onHand == null || onHand.trim() === '') return null;
  try {
    const stock = money(onHand.trim());
    if (stock.lessThanOrEqualTo(0)) return 'out_of_stock';
    const trimmedQty = quantity.trim().replace(',', '.');
    if (trimmedQty !== '' && /^\d{1,12}(\.\d{1,6})?$/.test(trimmedQty)) {
      const qty = money(trimmedQty);
      if (qty.greaterThan(stock)) return 'low_stock';
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Pure helper mapping a Finance stock catalog item into QuoteEditor line draft fields.
 * Never copies a last-sold price whose currency differs from the active quote currency,
 * and records `stockPriceCurrency` when auto-filled so switching quote currency later clears it cleanly.
 */
export function buildStockLineDraft(
  item: QuoteStockCatalogItem,
  quoteCurrency: string,
  defaultVat: string,
): StockLineDraftFields {
  const normalizedQuoteCurrency = quoteCurrency.trim().toUpperCase();
  const normalizedItemCurrency = item.currency ? item.currency.trim().toUpperCase() : null;
  const hasPrice = item.lastSoldPrice !== null && item.lastSoldPrice.trim() !== '';
  const currencyMatches = hasPrice && normalizedItemCurrency !== null && normalizedItemCurrency === normalizedQuoteCurrency;
  const currencyMismatch =
    hasPrice && normalizedItemCurrency !== null && normalizedItemCurrency !== normalizedQuoteCurrency
      ? { price: item.lastSoldPrice as string, currency: normalizedItemCurrency }
      : null;

  return {
    kind: 'item',
    description: item.name,
    unit: item.unit ?? '',
    quantity: '1',
    unitPrice: currencyMatches ? (item.lastSoldPrice as string) : '',
    discount: '',
    vatRate: defaultVat,
    stockItemId: item.id,
    stockSku: item.sku,
    stockUnit: item.unit,
    stockOnHand: item.onHand,
    stockWarning: computeLineStockWarning('1', item.onHand),
    stockPriceCurrency: currencyMatches ? normalizedQuoteCurrency : null,
    stockPriceMismatch: currencyMismatch,
    optional: false,
    selected: true,
  };
}

export function QuoteStockPicker({
  quoteId,
  partyId,
  currency = 'VND',
  room,
  onInsert,
}: {
  quoteId?: string | undefined;
  partyId?: string | undefined;
  currency?: string | undefined;
  room: number;
  onInsert: (item: QuoteStockCatalogItem) => void;
}) {
  const t = useTranslations('quotes.stockPicker');
  const { locale } = useLocaleSetting();
  const listboxId = useId();
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [page, setPage] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const optionRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const normalizedCurrency = currency.trim().toUpperCase();
  const parsedCurrency = zBaseCurrency.safeParse(normalizedCurrency);

  useEffect(() => {
    const trimmed = search.trim();
    if (trimmed === '') {
      setDebouncedSearch('');
      return;
    }
    const timer = setTimeout(() => setDebouncedSearch(trimmed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search]);

  const catalog = useQuery({
    ...orpc.crm.quotes.stockCatalog.queryOptions({
      input: {
        ...(quoteId ? { quoteId } : {}),
        ...(partyId ? { partyId } : {}),
        ...(parsedCurrency.success ? { currency: parsedCurrency.data } : {}),
        ...(debouncedSearch ? { search: debouncedSearch } : {}),
        limit: QUOTE_STOCK_CATALOG_PAGE_SIZE,
        offset: page * QUOTE_STOCK_CATALOG_PAGE_SIZE,
      },
    }),
    placeholderData: keepPreviousData,
  });

  const items = catalog.data?.items ?? [];
  const hasMore = catalog.data?.hasMore ?? false;
  const financeEnabled = catalog.data?.financeEnabled ?? true;
  const isSearchPending = search.trim() !== debouncedSearch || catalog.isPlaceholderData;
  const listVisible = !catalog.isPending && !isSearchPending && !catalog.isError && items.length > 0;
  const activeItem = listVisible ? (items[activeIndex] ?? null) : null;

  useEffect(() => {
    setActiveIndex((prev) => {
      if (items.length === 0) return 0;
      return prev >= items.length ? 0 : prev;
    });
  }, [items.length, debouncedSearch, page]);

  useEffect(() => {
    if (!activeItem) return;
    optionRefs.current.get(activeItem.id)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeItem?.id]);

  if (!catalog.isPending && catalog.data && !financeEnabled) {
    return null;
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      if (!listVisible) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % items.length);
    } else if (e.key === 'ArrowUp') {
      if (!listVisible) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev - 1 + items.length) % items.length);
    } else if (e.key === 'Enter') {
      // Always prevent accidental parent quote form submission from the stock search input.
      e.preventDefault();
      if (isSearchPending || !activeItem || room <= 0) return;
      onInsert(activeItem);
    } else if (e.key === 'Escape') {
      if (search !== '') {
        e.preventDefault();
        setSearch('');
        setDebouncedSearch('');
        setPage(0);
      }
    }
  };

  const hasActiveFilter = debouncedSearch !== '' || search.trim() !== '' || page > 0;

  return (
    <div className="space-y-2 rounded-md border border-border bg-muted/40 p-3" data-testid="quote-stock-picker">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">{t('label')}</span>
        <span className="text-xs text-muted-foreground">{t('provisionalNote')}</span>
      </div>
      <Input
        type="search"
        role="combobox"
        aria-label={t('searchLabel')}
        aria-expanded={listVisible}
        aria-controls={listVisible ? listboxId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={activeItem ? `${listboxId}-${activeItem.id}` : undefined}
        value={search}
        maxLength={QUOTE_STOCK_CATALOG_SEARCH_MAX}
        disabled={room <= 0}
        onKeyDown={handleKeyDown}
        onChange={(e) => {
          setSearch(e.target.value);
          setPage(0);
          setActiveIndex(0);
        }}
        placeholder={t('searchPlaceholder')}
        className="w-full min-h-11 md:min-h-8"
        data-testid="quote-stock-picker-search"
      />
      {(catalog.isPending || isSearchPending) && <RowsSkeleton rows={2} />}
      {catalog.isError && <ErrorText>{errorMessage(catalog.error)}</ErrorText>}
      {!catalog.isPending && !isSearchPending && !catalog.isError && items.length === 0 && (
        <p className="text-xs text-muted-foreground" data-testid="quote-stock-picker-empty">
          {hasActiveFilter ? t('emptyFiltered') : t('emptyCatalog')}
        </p>
      )}
      {listVisible && (
        <ul
          id={listboxId}
          role="listbox"
          aria-label={t('listLabel')}
          className="max-h-56 space-y-1 overflow-y-auto"
          data-testid="quote-stock-picker-list"
        >
          {items.map((item, idx) => {
            const outOfStock = isStockOutOfStock(item.onHand);
            const isSelected = idx === activeIndex;
            const itemCurrency = item.currency ? item.currency.trim().toUpperCase() : null;
            const hasPrice = item.lastSoldPrice !== null;
            const priceMatchesCurrency = hasPrice && itemCurrency === normalizedCurrency;
            const priceDiffersCurrency = hasPrice && itemCurrency !== null && itemCurrency !== normalizedCurrency;
            return (
              <li key={item.id} role="none">
                <button
                  ref={(el) => {
                    if (el) optionRefs.current.set(item.id, el);
                    else optionRefs.current.delete(item.id);
                  }}
                  id={`${listboxId}-${item.id}`}
                  role="option"
                  aria-selected={isSelected}
                  type="button"
                  disabled={room <= 0}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onFocus={() => setActiveIndex(idx)}
                  onClick={() => onInsert(item)}
                  className={cn(
                    'flex min-h-11 w-full flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
                    isSelected
                      ? 'border-ring bg-accent text-accent-foreground'
                      : 'border-border bg-card text-foreground hover:bg-accent/60',
                  )}
                  data-testid="quote-stock-picker-option"
                  data-sku={item.sku}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge variant="outline" className="font-mono text-xs tabular-nums">
                        {item.sku}
                      </Badge>
                      <span className="truncate font-medium text-foreground">{item.name}</span>
                      {item.unit && <span className="text-muted-foreground">({item.unit})</span>}
                    </div>
                    {priceDiffersCurrency && (
                      <p className="text-xs text-muted-foreground" data-testid="quote-stock-picker-currency-mismatch">
                        {t('currencyMismatch', {
                          price: formatMoney(item.lastSoldPrice as string, locale, itemCurrency as string),
                          itemCurrency: itemCurrency as string,
                          quoteCurrency: normalizedCurrency,
                        })}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
                    <Badge variant={outOfStock ? 'destructive' : 'secondary'} data-testid="quote-stock-picker-onhand">
                      {outOfStock
                        ? t('outOfStockProvisional')
                        : item.unit
                          ? t('onHandWithUnit', { onHand: item.onHand, unit: item.unit })
                          : t('onHand', { onHand: item.onHand })}
                    </Badge>
                    {priceMatchesCurrency && (
                      <span className="font-medium text-foreground" data-testid="quote-stock-picker-price">
                        {formatMoney(item.lastSoldPrice as string, locale, normalizedCurrency)}
                      </span>
                    )}
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {!isSearchPending && (page > 0 || hasMore) && (
        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-8"
            disabled={page === 0 || isSearchPending}
            onClick={() => setPage((p) => Math.max(0, p - 1))}
            data-testid="quote-stock-picker-prev"
          >
            {t('prevPage')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-8"
            disabled={!hasMore || isSearchPending}
            onClick={() => setPage((p) => p + 1)}
            data-testid="quote-stock-picker-next"
          >
            {t('nextPage')}
          </Button>
        </div>
      )}
    </div>
  );
}
