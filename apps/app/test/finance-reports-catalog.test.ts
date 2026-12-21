// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Unified SME Accounting Reports Hub catalog, Vietnamese diacritic-insensitive
// search, category filtering, org-scoped pinning, and valid route paths (Wave 69c, Refs #8104).
import { describe, expect, it } from 'vitest';
import { MODULE_SCREENS } from '@ludy/kernel-contract';
import {
  FINANCE_REPORTS_CATALOG,
  FINANCE_REPORT_CATEGORIES,
  FREQUENT_FINANCE_REPORT_IDS,
  filterFinanceReports,
  getFrequentFinanceReports,
  loadPinnedFinanceReports,
  normalizeVietnameseSearch,
  togglePinnedFinanceReport,
} from '../src/lib/finance-reports-catalog.ts';

function memoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()][index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe('finance-reports-catalog (Wave 69c, #8104)', () => {
  it('has all 23 MISA SME reports, zero duplicate IDs, and covers all 4 categories', () => {
    expect(FINANCE_REPORTS_CATALOG).toHaveLength(23);
    const ids = FINANCE_REPORTS_CATALOG.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain('working_capital');
    expect(ids).toContain('inventory_health');
    expect(ids).toContain('form_01_tndn');
    expect(ids).toContain('fct_01_ntnn');
    expect(ids).toContain('tax_calendar');
    expect(ids).toContain('account_detail_book');
    expect(ids).toContain('stock_item_detail');

    for (const cat of FINANCE_REPORT_CATEGORIES) {
      expect(FINANCE_REPORTS_CATALOG.some((r) => r.category === cat), cat).toBe(true);
    }

    const frequent = getFrequentFinanceReports();
    expect(frequent).toHaveLength(9);
    expect(new Set(frequent.map((r) => r.id)).size).toBe(FREQUENT_FINANCE_REPORT_IDS.length);
  });

  it('maps every report strictly to a declared finance module route', () => {
    const validFinancePaths = new Set(
      MODULE_SCREENS.finance.routes.map((r) => `/$slug/${r.path}`),
    );
    for (const report of FINANCE_REPORTS_CATALOG) {
      expect(validFinancePaths.has(report.to), `${report.id} -> ${report.to}`).toBe(true);
    }
    expect(validFinancePaths.has('/$slug/accounting/reports')).toBe(true);
  });

  it('normalizes Vietnamese diacritics and đ/Đ in linear time', () => {
    expect(normalizeVietnameseSearch('  Công nợ phải thu  ')).toBe('cong no phai thu');
    expect(normalizeVietnameseSearch('Tài sản cố định & ĐỐI CHIẾU')).toBe('tai san co dinh & doi chieu');
    expect(normalizeVietnameseSearch('Tồn   kho\tthẻ kho')).toBe('ton kho the kho');
  });

  it('supports diacritic-insensitive Vietnamese search queries', () => {
    expect(filterFinanceReports('b01').map((r) => r.id)).toContain('balance_sheet_b01');

    const arAp = filterFinanceReports('cong no').map((r) => r.id);
    expect(arAp).toContain('ar_customers');
    expect(arAp).toContain('ap_vendors');
    expect(arAp).toContain('payment_reminders');
    expect(filterFinanceReports('công nợ').map((r) => r.id)).toEqual(arAp);

    expect(filterFinanceReports('ton kho').map((r) => r.id)).toContain('stock_summary');
    expect(filterFinanceReports('vat').map((r) => r.id)).toContain('vat_return');
    expect(filterFinanceReports('tai san').map((r) => r.id)).toContain('fixed_assets_register');
    expect(filterFinanceReports('tài sản').map((r) => r.id)).toContain('fixed_assets_register');
    expect(filterFinanceReports('01/tndn').map((r) => r.id)).toContain('form_01_tndn');
    expect(filterFinanceReports('khong co hoa don').map((r) => r.id)).toContain('form_01_tndn');
    expect(filterFinanceReports('s38-dn').map((r) => r.id)).toContain('account_detail_book');
    expect(filterFinanceReports('vat tu hang hoa').map((r) => r.id)).toContain('stock_item_detail');
    expect(filterFinanceReports('lich thue').map((r) => r.id)).toContain('tax_calendar');
    expect(filterFinanceReports('lịch thuế').map((r) => r.id)).toContain('tax_calendar');
    expect(filterFinanceReports('von luu dong').map((r) => r.id)).toContain('working_capital');
    expect(filterFinanceReports('dso').map((r) => r.id)).toContain('working_capital');
    expect(filterFinanceReports('dpo').map((r) => r.id)).toContain('working_capital');
    expect(filterFinanceReports('tk-htk').map((r) => r.id)).toContain('inventory_health');
    expect(filterFinanceReports('suc khoe ton kho').map((r) => r.id)).toContain('inventory_health');
    expect(filterFinanceReports('sức khỏe tồn kho').map((r) => r.id)).toContain('inventory_health');
    expect(filterFinanceReports('2294').map((r) => r.id)).toContain('inventory_health');
    expect(filterFinanceReports('ton chet').map((r) => r.id)).toContain('inventory_health');
    const inventoryHealthEntry = FINANCE_REPORTS_CATALOG.find((r) => r.id === 'inventory_health');
    expect(inventoryHealthEntry).toMatchObject({
      code: 'TK-HTK',
      category: 'stock_assets',
      to: '/$slug/stock',
      stockTab: 'health',
    });
  });

  it('filters by category and combines category + search cleanly', () => {
    for (const cat of FINANCE_REPORT_CATEGORIES) {
      const results = filterFinanceReports('', cat);
      expect(results.length).toBeGreaterThan(0);
      expect(results.every((r) => r.category === cat)).toBe(true);
    }

    const taxVat = filterFinanceReports('vat', 'tax_invoices');
    expect(taxVat.map((r) => r.id)).toContain('vat_return');
    expect(taxVat.every((r) => r.category === 'tax_invoices')).toBe(true);

    expect(filterFinanceReports('ton kho', 'tax_invoices')).toEqual([]);
  });

  it('orders pinned reports first and isolates pinned storage per org slug', () => {
    const storage = memoryStorage();
    expect(loadPinnedFinanceReports('org-a', storage)).toEqual([]);

    const afterPin = togglePinnedFinanceReport('org-a', 'stock_summary', storage);
    expect(afterPin).toEqual(['stock_summary']);
    expect(loadPinnedFinanceReports('org-a', storage)).toEqual(['stock_summary']);
    expect(loadPinnedFinanceReports('org-b', storage)).toEqual([]);

    const ordered = filterFinanceReports('', 'all', afterPin);
    expect(ordered[0]?.id).toBe('stock_summary');

    const afterUnpin = togglePinnedFinanceReport('org-a', 'stock_summary', storage);
    expect(afterUnpin).toEqual([]);

    // Corrupt or unknown storage values are ignored safely.
    storage.setItem('ludy.finance.reports.pinned.org-a', 'not-json');
    expect(loadPinnedFinanceReports('org-a', storage)).toEqual([]);
    storage.setItem('ludy.finance.reports.pinned.org-a', JSON.stringify(['unknown_id', 'vat_return', 'vat_return']));
    expect(loadPinnedFinanceReports('org-a', storage)).toEqual(['vat_return']);
  });
});
