// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Finance 5-group collapsible sidebar preferences, active sub-item helpers, and URL tab deep-link resolution (#7886).
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FINANCE_SIDEBAR_EXPANDED_KEYS,
  activeFinanceBooksItem,
  activeFinanceDocumentsItem,
  activeFinanceSalesItem,
  activeFinanceStockItem,
  activeFinanceTaxItem,
  getFinanceSidebarGroupExpanded,
  resolveTabFromUrl,
  setFinanceSidebarGroupExpanded,
  syncTabToUrl,
  type FinanceSidebarGroup,
} from '../src/lib/finance-nav-prefs.ts';

function stubBrowserStorage(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const listeners = new Map<string, Set<EventListener>>();
  const replaceState = vi.fn();
  const win = {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
    },
    location: {
      href: 'https://app.ludy.vn/acme/vat?period=2026-09',
      pathname: '/acme/vat',
      search: '?period=2026-09',
      hash: '',
    },
    history: {
      state: null,
      replaceState,
    },
    addEventListener: (type: string, fn: EventListener) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (event: Event) => {
      listeners.get(event.type)?.forEach((fn) => fn(event));
      return true;
    },
  };
  vi.stubGlobal('window', win);
  return { store, win, replaceState };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Finance 5-group sidebar preferences', () => {
  const allGroups: readonly FinanceSidebarGroup[] = ['documents', 'sales', 'tax', 'stock', 'books'];

  it('defaults all 5 groups to collapsed and persists expand/collapse changes in localStorage', () => {
    const { store } = stubBrowserStorage();

    for (const group of allGroups) {
      expect(getFinanceSidebarGroupExpanded(group), group).toBe(false);
    }

    setFinanceSidebarGroupExpanded('documents', true);
    setFinanceSidebarGroupExpanded('tax', true);
    expect(store.get(FINANCE_SIDEBAR_EXPANDED_KEYS.documents)).toBe('true');
    expect(store.get(FINANCE_SIDEBAR_EXPANDED_KEYS.tax)).toBe('true');
    expect(getFinanceSidebarGroupExpanded('documents')).toBe(true);
    expect(getFinanceSidebarGroupExpanded('sales')).toBe(false);
    expect(getFinanceSidebarGroupExpanded('tax')).toBe(true);
    expect(getFinanceSidebarGroupExpanded('stock')).toBe(false);
    expect(getFinanceSidebarGroupExpanded('books')).toBe(false);

    setFinanceSidebarGroupExpanded('documents', false);
    expect(store.get(FINANCE_SIDEBAR_EXPANDED_KEYS.documents)).toBe('false');
    expect(getFinanceSidebarGroupExpanded('documents')).toBe(false);
  });

  it('falls back safely to collapsed when localStorage throws (private browsing)', () => {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => {
          throw new Error('SecurityError');
        },
        setItem: () => {
          throw new Error('SecurityError');
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    });

    for (const group of allGroups) {
      expect(getFinanceSidebarGroupExpanded(group)).toBe(false);
      expect(() => setFinanceSidebarGroupExpanded(group, true)).not.toThrow();
    }
  });
});

describe('Finance active sub-item helpers', () => {
  it('matches Documents sub-routes (inbox, documents, vouchers)', () => {
    expect(activeFinanceDocumentsItem('/acme/inbox')).toBe('inbox');
    expect(activeFinanceDocumentsItem('/acme/inbox/0190-abc')).toBe('inbox');
    expect(activeFinanceDocumentsItem('/acme/documents')).toBe('documents');
    expect(activeFinanceDocumentsItem('/acme/vouchers')).toBe('vouchers');
    expect(activeFinanceDocumentsItem('/acme/vouchers/0190-abc/print')).toBe('vouchers');
    expect(activeFinanceDocumentsItem('/acme/bank')).toBeNull();
  });

  it('matches Sales sub-routes (sales-invoices, customers, payment-reminders)', () => {
    expect(activeFinanceSalesItem('/acme/sales-invoices')).toBe('salesInvoices');
    expect(activeFinanceSalesItem('/acme/sales-invoices/0190-abc')).toBe('salesInvoices');
    expect(activeFinanceSalesItem('/acme/customers')).toBe('customers');
    expect(activeFinanceSalesItem('/acme/customers/0190-abc')).toBe('customers');
    expect(activeFinanceSalesItem('/acme/payment-reminders')).toBe('paymentReminders');
    expect(activeFinanceSalesItem('/acme/vendors')).toBeNull();
  });

  it('matches Tax sub-routes (tax-calendar, vat, fct, portal-invoices, household)', () => {
    expect(activeFinanceTaxItem('/acme/accounting/tax-calendar')).toBe('taxCalendar');
    expect(activeFinanceTaxItem('/acme/vat')).toBe('vat');
    expect(activeFinanceTaxItem('/acme/accounting/fct')).toBe('fct');
    expect(activeFinanceTaxItem('/acme/portal-invoices')).toBe('portalInvoices');
    expect(activeFinanceTaxItem('/acme/household')).toBe('household');
    expect(activeFinanceTaxItem('/acme/accounting')).toBeNull();
  });

  it('matches Stock & Marketplace sub-routes (stock, marketplace)', () => {
    expect(activeFinanceStockItem('/acme/stock')).toBe('stock');
    expect(activeFinanceStockItem('/acme/marketplace')).toBe('marketplace');
    expect(activeFinanceStockItem('/acme/journal')).toBeNull();
  });

  it('matches Books sub-routes (journal, ledger, fixed-assets, budgets)', () => {
    expect(activeFinanceBooksItem('/acme/journal')).toBe('journal');
    expect(activeFinanceBooksItem('/acme/journal/opening-balances')).toBe('journal');
    expect(activeFinanceBooksItem('/acme/ledger')).toBe('ledger');
    expect(activeFinanceBooksItem('/acme/fixed-assets')).toBe('fixedAssets');
    expect(activeFinanceBooksItem('/acme/budgets')).toBe('budgets');
    expect(activeFinanceBooksItem('/acme/stock')).toBeNull();
  });
});

describe('URL tab deep-link helpers', () => {
  it('gives explicit valid #hash precedence over ?tab=, falls back to query param, and ignores unknown values (#11233)', () => {
    const allowed = ['return', 'invoices', 'rules'] as const;
    expect(resolveTabFromUrl(allowed, 'return', '?period=2026-09&tab=rules', '')).toBe('rules');
    expect(resolveTabFromUrl(allowed, 'return', '?period=2026-09', '#invoices')).toBe('invoices');
    expect(resolveTabFromUrl(allowed, 'return', '?tab=rules', '#invoices')).toBe('invoices');
    expect(resolveTabFromUrl(allowed, 'return', '?tab=rules', '#unrelated-anchor')).toBe('rules');
    expect(resolveTabFromUrl(allowed, 'return', '?tab=invalid', '#also-invalid')).toBe('return');
    expect(resolveTabFromUrl(allowed, 'return', '', '')).toBe('return');
  });

  it('syncs tab selection into URL while preserving existing query parameters and unrelated hashes', () => {
    const allowed = ['return', 'invoices', 'rules'] as const;
    const { win, replaceState } = stubBrowserStorage();
    win.location.href = 'https://app.ludy.vn/acme/vat?period=2026-09#S2b';
    win.location.hash = '#S2b';
    syncTabToUrl('rules', 'return', allowed);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/acme/vat?period=2026-09&tab=rules#S2b');
  });

  it('clears a stale tab hash when it belongs to allowed tabs and differs from the active tab', () => {
    const allowed = ['return', 'invoices', 'rules'] as const;
    const { win, replaceState } = stubBrowserStorage();
    win.location.href = 'https://app.ludy.vn/acme/vat?period=2026-09#invoices';
    win.location.hash = '#invoices';
    syncTabToUrl('rules', 'return', allowed);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/acme/vat?period=2026-09&tab=rules');
  });
});
