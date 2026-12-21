// SPDX-License-Identifier: AGPL-3.0-only
// Per-user Finance secondary sidebar expand/collapse preferences, active sub-item helpers, and URL tab deep-link helpers (#7886).
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

export type FinanceSidebarGroup = 'documents' | 'sales' | 'tax' | 'stock' | 'books';
export type FinanceDocumentsSubItem = 'inbox' | 'documents' | 'vouchers';
export type FinanceSalesSubItem = 'salesInvoices' | 'customers' | 'paymentReminders';
export type FinanceTaxSubItem = 'taxCalendar' | 'vat' | 'fct' | 'portalInvoices' | 'household';
export type FinanceStockSubItem = 'stock' | 'marketplace';
export type FinanceBooksSubItem = 'journal' | 'ledger' | 'fixedAssets' | 'budgets' | 'monthEnd' | 'riskControl';

export const FINANCE_SIDEBAR_EXPANDED_KEYS: Record<FinanceSidebarGroup, string> = {
  documents: 'ludy:finance:sidebar-documents-expanded',
  sales: 'ludy:finance:sidebar-sales-expanded',
  tax: 'ludy:finance:sidebar-tax-expanded',
  stock: 'ludy:finance:sidebar-stock-expanded',
  books: 'ludy:finance:sidebar-books-expanded',
};

const PREFS_EVENT = 'ludy:finance-nav-prefs';
const ALL_KEYS = new Set<string>(Object.values(FINANCE_SIDEBAR_EXPANDED_KEYS));

function emitPrefsChange(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  window.dispatchEvent(new Event(PREFS_EVENT));
}

function subscribePrefs(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || ALL_KEYS.has(event.key)) {
      onStoreChange();
    }
  };
  window.addEventListener(PREFS_EVENT, onStoreChange);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(PREFS_EVENT, onStoreChange);
    window.removeEventListener('storage', onStorage);
  };
}

export function getFinanceSidebarGroupExpanded(group: FinanceSidebarGroup): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const raw = window.localStorage.getItem(FINANCE_SIDEBAR_EXPANDED_KEYS[group]);
    return raw === 'true';
  } catch {
    return false;
  }
}

export function setFinanceSidebarGroupExpanded(group: FinanceSidebarGroup, expanded: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(FINANCE_SIDEBAR_EXPANDED_KEYS[group], expanded ? 'true' : 'false');
  } catch {
    // Private browsing or storage quota disabled: keep default fallback silent.
  }
  emitPrefsChange();
}

export function useFinanceSidebarGroupExpanded(
  group: FinanceSidebarGroup,
): readonly [boolean, (expanded: boolean) => void] {
  const getSnapshot = useCallback(() => getFinanceSidebarGroupExpanded(group), [group]);
  const expanded = useSyncExternalStore(subscribePrefs, getSnapshot, () => false);
  const update = useCallback(
    (next: boolean) => {
      setFinanceSidebarGroupExpanded(group, next);
    },
    [group],
  );
  return [expanded, update] as const;
}

function orgRelativePath(pathname: string): string | null {
  const match = /^(?:\/o)?\/[^/]+\/(.+)$/i.exec(pathname.replace(/\/+$/, ''));
  return match?.[1] ? match[1].toLowerCase() : null;
}

export function activeFinanceDocumentsItem(pathname: string): FinanceDocumentsSubItem | null {
  const rel = orgRelativePath(pathname);
  if (!rel) return null;
  if (rel === 'inbox' || rel.startsWith('inbox/')) return 'inbox';
  if (rel === 'documents' || rel.startsWith('documents/')) return 'documents';
  if (rel === 'vouchers' || rel.startsWith('vouchers/')) return 'vouchers';
  return null;
}

export function activeFinanceSalesItem(pathname: string): FinanceSalesSubItem | null {
  const rel = orgRelativePath(pathname);
  if (!rel) return null;
  if (rel === 'sales-invoices' || rel.startsWith('sales-invoices/')) return 'salesInvoices';
  if (rel === 'customers' || rel.startsWith('customers/')) return 'customers';
  if (rel === 'payment-reminders' || rel.startsWith('payment-reminders/')) return 'paymentReminders';
  return null;
}

export function activeFinanceTaxItem(pathname: string): FinanceTaxSubItem | null {
  const rel = orgRelativePath(pathname);
  if (!rel) return null;
  if (rel === 'accounting/tax-calendar' || rel.startsWith('accounting/tax-calendar/')) return 'taxCalendar';
  if (rel === 'vat' || rel.startsWith('vat/')) return 'vat';
  if (rel === 'accounting/fct' || rel.startsWith('accounting/fct/')) return 'fct';
  if (rel === 'portal-invoices' || rel.startsWith('portal-invoices/')) return 'portalInvoices';
  if (rel === 'household' || rel.startsWith('household/')) return 'household';
  return null;
}

export function activeFinanceStockItem(pathname: string): FinanceStockSubItem | null {
  const rel = orgRelativePath(pathname);
  if (!rel) return null;
  if (rel === 'stock' || rel.startsWith('stock/')) return 'stock';
  if (rel === 'marketplace' || rel.startsWith('marketplace/')) return 'marketplace';
  return null;
}

export function activeFinanceBooksItem(pathname: string): FinanceBooksSubItem | null {
  const rel = orgRelativePath(pathname);
  if (!rel) return null;
  if (rel === 'journal' || rel.startsWith('journal/')) return 'journal';
  if (rel === 'ledger' || rel.startsWith('ledger/')) return 'ledger';
  if (rel === 'fixed-assets' || rel.startsWith('fixed-assets/')) return 'fixedAssets';
  if (rel === 'budgets' || rel.startsWith('budgets/')) return 'budgets';
  if (rel === 'accounting/month-end' || rel.startsWith('accounting/month-end/')) return 'monthEnd';
  if (rel === 'accounting/risk-control' || rel.startsWith('accounting/risk-control/')) return 'riskControl';
  return null;
}

// Resolves a tab value from URL hash (#...) or query (?tab=...) while keeping fallback safe on SSR.
// An explicit valid #hash takes precedence over ?tab= so deep links like /stock#health override stale ?tab= params.
export function resolveTabFromUrl<T extends string>(
  allowed: readonly T[],
  fallback: T,
  searchStr?: string,
  hashStr?: string,
  paramName = 'tab',
): T {
  const search = searchStr ?? (typeof window !== 'undefined' ? window.location.search : '');
  const hash = hashStr ?? (typeof window !== 'undefined' ? window.location.hash : '');
  if (hash) {
    const clean = hash.replace(/^#/, '');
    if (clean && (allowed as readonly string[]).includes(clean)) return clean as T;
  }
  if (search) {
    const candidate = new URLSearchParams(search).get(paramName);
    if (candidate && (allowed as readonly string[]).includes(candidate)) return candidate as T;
  }
  return fallback;
}

export function syncTabToUrl(
  tab: string,
  fallback: string,
  allowed: readonly string[] = [],
  paramName = 'tab',
): void {
  if (typeof window === 'undefined' || typeof window.history?.replaceState !== 'function') return;
  try {
    const url = new URL(window.location.href);
    if (tab === fallback) url.searchParams.delete(paramName);
    else url.searchParams.set(paramName, tab);
    const cleanHash = url.hash.replace(/^#/, '');
    if (cleanHash && allowed.includes(cleanHash) && cleanHash !== tab) url.hash = '';
    const next = `${url.pathname}${url.search}${url.hash}`;
    if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) {
      window.history.replaceState(window.history.state, '', next);
    }
  } catch {
    // Ignore history API restrictions in non-standard environments.
  }
}

export interface UrlTabLocation {
  readonly searchStr?: string | undefined;
  readonly hash?: string | undefined;
  readonly state?: { readonly __TSR_key?: string | undefined } | undefined;
}

export function useUrlTab<T extends string>(
  allowed: readonly T[],
  fallback: T,
  paramName = 'tab',
  location?: UrlTabLocation | undefined,
): readonly [T, (next: T) => void] {
  const hasLocation = location !== undefined;
  const locationSearch = location?.searchStr ?? '';
  const locationHash = location?.hash ?? '';
  const locationKey = location?.state?.__TSR_key ?? '';

  const [tab, setTabState] = useState<T>(() =>
    resolveTabFromUrl(
      allowed,
      fallback,
      hasLocation ? locationSearch : undefined,
      hasLocation ? locationHash : undefined,
      paramName,
    ),
  );

  // Sync with TanStack Router useLocation() on SPA pushState navigations (e.g. /$slug/stock#health -> /$slug/stock).
  const prevLocationSigRef = useRef<string | null>(
    hasLocation ? `${locationSearch}\0${locationHash}\0${locationKey}` : null,
  );
  useEffect(() => {
    if (!hasLocation) return;
    const nextSig = `${locationSearch}\0${locationHash}\0${locationKey}`;
    if (prevLocationSigRef.current === nextSig) return;
    prevLocationSigRef.current = nextSig;
    setTabState(resolveTabFromUrl(allowed, fallback, locationSearch, locationHash, paramName));
  }, [hasLocation, locationSearch, locationHash, locationKey, allowed, fallback, paramName]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const syncFromLocation = () => {
      setTabState(resolveTabFromUrl(allowed, fallback, window.location.search, window.location.hash, paramName));
    };
    window.addEventListener('popstate', syncFromLocation);
    window.addEventListener('hashchange', syncFromLocation);
    return () => {
      window.removeEventListener('popstate', syncFromLocation);
      window.removeEventListener('hashchange', syncFromLocation);
    };
  }, [allowed, fallback, paramName]);
  const setTab = useCallback(
    (next: T) => {
      if (!(allowed as readonly string[]).includes(next)) return;
      setTabState(next);
      syncTabToUrl(next, fallback, allowed, paramName);
    },
    [allowed, fallback, paramName],
  );
  return [tab, setTab] as const;
}
