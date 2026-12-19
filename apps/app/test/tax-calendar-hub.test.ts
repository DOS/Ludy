// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Unified Tax Compliance Calendar & Filing Readiness Hub helpers, i18n parity,
// and #1210 no-Ly-chat guard (Wave 5A-2, #9887).
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  TAX_OBLIGATIONS,
  type TaxCalendarHubItem,
  type TaxCalendarHubSummary,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  buildTaxCalendarYearOptions,
  computeTaxCalendarKpis,
  filterTaxCalendarItems,
  formatTaxCalendarPeriod,
  isMarkableTaxObligation,
  readinessBadgeVariant,
  resolveObligationDeepLink,
  sortTaxCalendarItems,
} from '../src/lib/tax-calendar-hub.ts';

function makeItem(overrides: Partial<TaxCalendarHubItem>): TaxCalendarHubItem {
  return {
    id: 'vat:2026-11',
    obligation: 'vat_return',
    period: '2026-11',
    periodStart: '2026-11-01',
    periodEnd: '2026-11-30',
    dueDate: '2026-12-21',
    daysLeft: 5,
    overdue: false,
    legalBasis: 'Law 108/2025/QH15',
    confirmed: true,
    readiness: 'ready',
    filingStatus: 'not_filed',
    returnKind: 'vat_01_gtgt',
    doneMarked: false,
    canMark: true,
    receipt: null,
    estimatedAmountVnd: '12500000',
    blockerCount: 0,
    attentionCount: 0,
    readinessNotes: [],
    ...overrides,
  };
}

const SAMPLE_SUMMARY: TaxCalendarHubSummary = {
  totalItems: 4,
  overdueCount: 1,
  dueSoon7dCount: 2,
  dueSoon30dCount: 3,
  blockedCount: 1,
  attentionCount: 1,
  readyCount: 1,
  filedCount: 0,
  receiptStoredCount: 1,
  fctOpenCount: 1,
  estimatedOpenOutflowVnd: '16000000.00',
  estimatedFctOutflowVnd: '3500000.00',
};

describe('tax-calendar-hub helpers (Wave 5A-2, #9887)', () => {
  const overdueVat = makeItem({
    id: 'vat:2026-10',
    obligation: 'vat_return',
    period: '2026-10',
    dueDate: '2026-11-20',
    daysLeft: -10,
    overdue: true,
    readiness: 'blocked',
    blockerCount: 2,
  });
  const soonFct = makeItem({
    id: 'fct:2026-12-12',
    obligation: 'fct_withholding',
    period: '2026-12-12',
    dueDate: '2026-12-22',
    daysLeft: 6,
    overdue: false,
    readiness: 'attention',
    canMark: false,
    returnKind: 'fct_01_ntnn',
    estimatedAmountVnd: '3500000',
    attentionCount: 1,
    fctMeta: {
      cadence: 'per_occurrence',
      eventDate: '2026-12-12',
      eventDateSource: 'supplier_payment',
      assessmentIds: ['0192f0aa-1111-7222-8333-944445555111'],
      assessmentCount: 1,
      draftCount: 1,
      postedCount: 0,
    },
  });
  const laterCit = makeItem({
    id: 'cit:2026-Q4',
    obligation: 'cit_provisional',
    period: '2026-Q4',
    dueDate: '2027-01-30',
    daysLeft: 45,
    overdue: false,
    readiness: 'ready',
    returnKind: null,
    estimatedAmountVnd: '8000000',
  });
  const archivedPit = makeItem({
    id: 'pit:2026-10',
    obligation: 'pit_withholding',
    period: '2026-10',
    dueDate: '2026-11-20',
    daysLeft: -10,
    overdue: false,
    readiness: 'receipt_stored',
    filingStatus: 'receipt_stored',
    doneMarked: true,
    canMark: false,
    returnKind: 'pit_05_kk',
    estimatedAmountVnd: null,
    receipt: {
      id: '0192f0aa-1111-7222-8333-944445555222',
      fileId: '0192f0aa-1111-7222-8333-944445555333',
      receiptNumber: 'TB-2026-001',
      submittedOn: '2026-11-18',
    },
  });

  const allItems = [laterCit, archivedPit, soonFct, overdueVat];

  it('computes the 4 top KPIs accurately without float drift', () => {
    const kpis = computeTaxCalendarKpis(allItems, SAMPLE_SUMMARY);
    expect(kpis).toEqual({
      overdueCount: 1,
      dueWithin10dCount: 1,
      estimatedPayableVnd: '16000000',
      receiptsArchivedCount: 1,
    });
  });

  it('filters items by status and FCT category', () => {
    expect(filterTaxCalendarItems(allItems, 'all')).toHaveLength(4);
    expect(filterTaxCalendarItems(allItems, 'open').map((i) => i.id)).toEqual([
      'cit:2026-Q4',
      'fct:2026-12-12',
      'vat:2026-10',
    ]);
    expect(filterTaxCalendarItems(allItems, 'overdue').map((i) => i.id)).toEqual(['vat:2026-10']);
    expect(filterTaxCalendarItems(allItems, 'due_10d').map((i) => i.id)).toEqual(['fct:2026-12-12']);
    expect(filterTaxCalendarItems(allItems, 'fct').map((i) => i.id)).toEqual(['fct:2026-12-12']);
    expect(filterTaxCalendarItems(allItems, 'archived').map((i) => i.id)).toEqual(['pit:2026-10']);
  });

  it('sorts overdue open items first, then upcoming open asc, then archived/done', () => {
    const sorted = sortTaxCalendarItems(allItems);
    expect(sorted.map((i) => i.id)).toEqual([
      'vat:2026-10',
      'fct:2026-12-12',
      'cit:2026-Q4',
      'pit:2026-10',
    ]);
  });

  it('resolves domain deep links to /vat, /accounting/fct, /accounting/risk-control, and /accounting/month-end#receipts', () => {
    expect(resolveObligationDeepLink('vat_return')).toEqual({ kind: 'vat', to: '/$slug/vat' });
    expect(resolveObligationDeepLink('fct_withholding')).toEqual({ kind: 'fct', to: '/$slug/accounting/fct' });
    expect(resolveObligationDeepLink('cit_provisional', { blockerCount: 2 })).toEqual({
      kind: 'risk_control',
      to: '/$slug/accounting/risk-control',
    });
    expect(resolveObligationDeepLink('pit_withholding', { blockerCount: 0 })).toEqual({
      kind: 'month_end_receipts',
      to: '/$slug/accounting/month-end',
      hash: 'receipts',
    });
  });

  it('guards markTaxObligation strictly to statutory TAX_OBLIGATIONS (never fct_withholding)', () => {
    for (const ob of TAX_OBLIGATIONS) {
      expect(isMarkableTaxObligation(ob)).toBe(true);
    }
    expect(isMarkableTaxObligation('fct_withholding')).toBe(false);
  });

  it('formats monthly, quarterly, daily, and annual periods in VI and EN', () => {
    expect(formatTaxCalendarPeriod('2026-09', 'vi')).toBe('T9/2026');
    expect(formatTaxCalendarPeriod('2026-09', 'en')).toBe('09/2026');
    expect(formatTaxCalendarPeriod('2026-Q3', 'vi')).toBe('Q3/2026');
    expect(formatTaxCalendarPeriod('2026-Q3', 'en')).toBe('Q3 2026');
    expect(formatTaxCalendarPeriod('2026-12-15', 'vi')).toBe('15/12/2026');
    expect(formatTaxCalendarPeriod('2026', 'vi')).toBe('Năm 2026');
    expect(formatTaxCalendarPeriod('2026', 'en')).toBe('Year 2026');
  });

  it('builds 3-year options around today and maps readiness badge variants', () => {
    expect(buildTaxCalendarYearOptions('2026-12-18')).toEqual([2025, 2026, 2027]);
    expect(readinessBadgeVariant('blocked')).toBe('destructive');
    expect(readinessBadgeVariant('attention')).toBe('secondary');
    expect(readinessBadgeVariant('ready')).toBe('outline');
    expect(readinessBadgeVariant('filed')).toBe('default');
    expect(readinessBadgeVariant('receipt_stored')).toBe('default');
  });

  it('keeps VI and EN i18n keys 1:1 and forbids any Ask Ly / Hỏi Ly chat strings (#1210)', () => {
    expect(viMessages.nav.financeSidebar.taxCalendar).toBeTruthy();
    expect(en.nav.financeSidebar.taxCalendar).toBeTruthy();
    expect(viMessages.nav.taxCalendarHub).toBeTruthy();
    expect(en.nav.taxCalendarHub).toBeTruthy();

    expect(Object.keys(viMessages.financeTaxCalendar).sort()).toEqual(
      Object.keys(en.financeTaxCalendar).sort(),
    );
    expect(Object.keys(viMessages.financeTaxCalendar.obligations).sort()).toEqual(
      Object.keys(en.financeTaxCalendar.obligations).sort(),
    );
    expect(Object.keys(viMessages.financeTaxCalendar.filters).sort()).toEqual(
      Object.keys(en.financeTaxCalendar.filters).sort(),
    );

    const allStrings = [
      ...Object.values(viMessages.financeTaxCalendar),
      ...Object.values(en.financeTaxCalendar),
    ]
      .flatMap((v) => (typeof v === 'string' ? [v] : Object.values(v)))
      .join('\n');
    expect(allStrings).not.toMatch(/hỏi\s+(?:ly|\{finance\})|ask\s+(?:ly|\{finance\})/i);
    expect(allStrings).not.toMatch(/assistant|trợ lý/i);
  });

  it('configures staleTime on hubQuery and responsive mobile KPI sizing in tax-calendar.tsx (#9986)', () => {
    const testDir = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(resolve(testDir, '../src/routes/tax-calendar.tsx'), 'utf8');
    expect(source).toMatch(/taxCalendarHub\.queryOptions[\s\S]*?staleTime:\s*60_000/);
    expect(source).toContain('text-base sm:text-xl lg:text-2xl');
  });
});
