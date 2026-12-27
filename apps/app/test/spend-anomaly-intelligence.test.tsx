// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit, DOM lifecycle, accessibility, and i18n tests for Wave 20-3 (#12690):
// - Pure decimal.js vendor price-hike (>=15%), new recurring vendor, volume spike, one-off jump,
//   unusual entry exposure summary, and recurring fixed-expense drift classification across VND & Global currencies.
// - Formula-safe UTF-8 BOM RFC 4180 CRLF CSV builders and filename sanitization.
// - ExpenseVarianceCard, UnusualEntriesCard, and RecurringExpensesPanel interactive filtering,
//   1-click Ledger/Journal drilldowns, fail-closed orgMatchesSlug, [slug, legalEntityId] state reset,
//   synchronous live searchInputRef CSV export, WCAG 2.5.3 verbatim prefixes in EN & VI, >=44px targets,
//   1:1 EN/VI key & ICU placeholder parity, and 100% AI-off / Vy-only compliance.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExpenseBudgetCategoryRow,
  ExpenseVarianceContributor,
  ExpenseVarianceLine,
  FinanceExpenseBudgets,
  FinanceExpenseVariance,
  FinanceUnusualEntries,
  RecurringExpenseTemplateView,
  UnusualEntryHit,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { activeLocale, catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { formatMoney } from '../src/lib/format.ts';
import {
  SPEND_ANOMALY_CSV_REVOKE_DELAY_MS,
  SPEND_ANOMALY_CSV_UTF8_BOM,
  buildExpenseVarianceCsv,
  buildUnusualEntriesCsv,
  classifyRecurringCostDrift,
  classifyVarianceContributor,
  classifyVarianceLine,
  countExpenseVarianceLinesByFilter,
  countUnusualEntryItemsByRule,
  escapeSpendCsvCell,
  expenseVarianceCsvFilename,
  filterExpenseVarianceLines,
  filterUnusualEntryItems,
  formatSpendCsvDecimalCell,
  monthDateRange,
  neutralizeSpendCsvFormula,
  sumActiveRecurringByCategory,
  summarizeExpenseVarianceLines,
  summarizeRecurringCategoryDrifts,
  summarizeRecurringDriftPortfolio,
  summarizeUnusualEntryExposure,
  unusualEntriesCsvFilename,
  type ExpenseVarianceCsvLabels,
  type UnusualEntriesCsvLabels,
} from '../src/lib/spend-anomaly-intelligence.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '0195d000-0000-7000-8000-0000000000a1';
const ENTITY_B = '0195d000-0000-7000-8000-0000000000b2';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  routeSlug: 'acme-us',
  org: null as {
    slug?: string;
    localizationPack?: string;
    baseCurrency?: string;
    role?: string;
  } | null,
  variance: null as FinanceExpenseVariance | null,
  unusual: null as FinanceUnusualEntries | null,
  calledEndpoints: [] as string[],
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search,
    hash,
    className,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    hash?: string;
    className?: string;
    children?: ReactNode;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    if (search && Object.keys(search).length > 0) {
      const qs = new URLSearchParams(search).toString();
      if (qs) href = `${href}?${qs}`;
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} className={className} {...rest}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: state.routeSlug }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: async () => {
              const joined = path.join('.');
              state.calledEndpoints.push(joined);
              if (joined === 'org.get') return state.org;
              if (joined === 'financeExpenseVariance.get') return state.variance;
              if (joined === 'financeExpenseVariance.explain') return { ai: 'off', notes: [] };
              if (joined === 'financeUnusualEntries.get') return state.unusual;
              if (joined === 'financeUnusualEntries.explain') return { ai: 'off', notes: [] };
              return null;
            },
            retryOnMount: false,
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { ExpenseVarianceCard, VarianceTable } = await import('../src/routes/expense-variance-card.tsx');
const { UnusualEntriesCard, UnusualEntriesList } = await import('../src/routes/unusual-entries-card.tsx');
const { RecurringExpensesPanel } = await import('../src/components/finance-budgets-panels.tsx');

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function assertWcagLabelInName(html: string): void {
  const controlRe = /<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi;
  let match: RegExpExecArray | null;
  while ((match = controlRe.exec(html)) !== null) {
    const attrs = match[2] ?? '';
    const ariaMatch = /\baria-label="([^"]+)"/.exec(attrs);
    if (!ariaMatch) continue;
    const ariaLabel = ariaMatch[1]!.replace(/&amp;/g, '&').replace(/&quot;/g, '"').trim();
    const visibleText = (match[3] ?? '')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/\s+/g, ' ')
      .trim();
    if (!visibleText) continue;
    expect(
      ariaLabel.startsWith(visibleText),
      `WCAG 2.5.3 violation: aria-label="${ariaLabel}" must start verbatim with visible text "${visibleText}"`,
    ).toBe(true);
  }
}

function collectKeyPaths(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') out.push(path);
    else if (v && typeof v === 'object') out.push(...collectKeyPaths(v, path));
  }
  return out.sort();
}

function collectPlaceholders(obj: unknown, prefix = ''): Record<string, string[]> {
  if (!obj || typeof obj !== 'object') return {};
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      const names = [...v.matchAll(/\{([a-zA-Z0-9_]+)(?:,|\})/g)].map((m) => m[1]!).sort();
      out[path] = [...new Set(names)];
    } else if (v && typeof v === 'object') {
      Object.assign(out, collectPlaceholders(v, path));
    }
  }
  return out;
}

function makeContributor(overrides: Partial<ExpenseVarianceContributor>): ExpenseVarianceContributor {
  return {
    kind: 'supplier',
    partyId: '0195d000-0000-7000-8000-000000000101',
    name: 'Cloud Host Inc',
    entryId: null,
    entryDate: null,
    description: null,
    sourceKind: 'invoice',
    vouchers: 1,
    amount: '1200.00',
    basis: '1000.00',
    change: '200.00',
    ...overrides,
  };
}

function makeGlobalVariance(overrides: Partial<FinanceExpenseVariance> = {}): FinanceExpenseVariance {
  const lines: ExpenseVarianceLine[] = [
    {
      code: '6200',
      name: 'Software & Subscriptions',
      amount: '4600.50',
      previous: { basis: '3000.00', change: '1600.50', percent: '53.4', flagged: true },
      average: { basis: '3100.00', change: '1500.50', percent: '48.4', flagged: true },
      direction: 'up',
      against: 'previous',
      isNew: false,
      vouchers: 3,
      contributors: [
        makeContributor({
          partyId: '0195d000-0000-7000-8000-000000000101',
          name: '=CMD|calc Cloud Suite',
          vouchers: 1,
          amount: '2300.50',
          basis: '1800.00',
          change: '500.50',
        }),
        makeContributor({
          partyId: '0195d000-0000-7000-8000-000000000102',
          name: 'Fresh Analytics Ltd',
          vouchers: 1,
          amount: '1200.00',
          basis: '0',
          change: '1200.00',
        }),
        makeContributor({
          kind: 'voucher',
          partyId: null,
          name: null,
          entryId: '0195d000-0000-7000-8000-000000000201',
          entryDate: '2026-11-18',
          description: 'Urgent seat expansion',
          sourceKind: 'manual',
          vouchers: 1,
          amount: '1100.00',
          basis: '0',
          change: '1100.00',
        }),
      ],
    },
    {
      code: '6100',
      name: 'Marketing & Advertising',
      amount: '1200.00',
      previous: { basis: '2400.00', change: '-1200.00', percent: '50.0', flagged: true },
      average: { basis: '2200.00', change: '-1000.00', percent: '45.5', flagged: true },
      direction: 'down',
      against: 'previous',
      isNew: false,
      vouchers: 2,
      contributors: [
        makeContributor({
          partyId: '0195d000-0000-7000-8000-000000000103',
          name: 'Paid Media Co',
          vouchers: 2,
          amount: '1200.00',
          basis: '2400.00',
          change: '-1200.00',
        }),
      ],
    },
  ];
  return {
    month: '2026-11',
    legalEntityId: ENTITY_A,
    regime: 'us_gaap',
    chartVersion: '2026.1',
    thresholds: { amount: '200', percent: '30' },
    booksStart: null,
    previousMonth: '2026-10',
    averageMonths: ['2026-08', '2026-09', '2026-10'],
    missing: { previous: false, average: false },
    empty: false,
    lines,
    moreFlagged: 0,
    ...overrides,
  };
}

function makeUnusualData(overrides: Partial<FinanceUnusualEntries> = {}): FinanceUnusualEntries {
  const baseHit: UnusualEntryHit = {
    rule: 'amount_outlier',
    entryId: '0195d000-0000-7000-8000-000000000301',
    entryDate: '2026-11-12',
    sourceKind: 'invoice',
    description: 'Cloud infrastructure spike',
    amount: '4250.50',
    partyId: '0195d000-0000-7000-8000-000000000101',
    partyName: 'Northwind Cloud Inc',
    accountCode: '6200',
    accountName: 'Software & Subscriptions',
    groupAmount: '4250.50',
    usual: '1000.00',
    historyCount: 6,
    ratio: '4.3',
    direction: 'high',
    basis: null,
    day: null,
    control: null,
    invoiceNumber: null,
    otherEntryId: null,
    otherEntryDate: null,
  };
  const reviewedHit: UnusualEntryHit = {
    ...baseHit,
    rule: 'off_day',
    entryId: '0195d000-0000-7000-8000-000000000303',
    entryDate: '2026-11-15',
    description: 'Sunday emergency transfer',
    amount: '950.25',
    partyName: 'Weekend Ops LLC',
    accountCode: '6300',
    accountName: 'General Admin',
    groupAmount: null,
    usual: null,
    historyCount: null,
    ratio: null,
    direction: null,
    day: 'weekend',
  };
  return {
    month: '2026-11',
    legalEntityId: ENTITY_A,
    regime: 'us_gaap',
    chartVersion: '2026.1',
    thresholds: {
      amountFactor: 3,
      amountMinDiff: '200',
      madFactor: 5,
      historyMonths: 6,
      minHistory: 6,
      offDayMinAmount: '200',
    },
    historyFrom: '2026-05-01',
    empty: false,
    hits: [
      {
        ...baseHit,
        rule: 'duplicate_invoice',
        entryId: '0195d000-0000-7000-8000-000000000302',
        entryDate: '2026-11-20',
        description: '\u200B=SUM(A1:A5) duplicate bill',
        amount: '1850.75',
        partyName: 'Atlas Vendor Corp',
        accountCode: '6100',
        accountName: 'Marketing',
        groupAmount: null,
        usual: null,
        historyCount: null,
        ratio: null,
        direction: null,
        invoiceNumber: 'INV-2026-88',
        otherEntryId: '0195d000-0000-7000-8000-000000000399',
        otherEntryDate: '2026-11-05',
      },
      baseHit,
    ],
    moreHits: 0,
    reviewed: 1,
    reviewedHits: [
      {
        hit: reviewedHit,
        reviewedByName: 'Alex Morgan',
        reviewedAt: '2026-11-25',
      },
    ],
    ...overrides,
  };
}

describe('Pure decimal.js spend anomaly & cost-drift engine (#12690)', () => {
  it('classifies vendor_price_hike (>=15% same/fewer vouchers), new_recurring_vendor, volume_spike, and one_off_jump strictly via decimal.js', () => {
    // Exact 15.0% boundary on non-VND decimal currency (tricky float 0.30 -> 0.345 = exact 15%)
    const exactBoundary = classifyVarianceContributor(
      makeContributor({ amount: '0.345', basis: '0.30', change: '0.045', vouchers: 1 }),
    );
    expect(exactBoundary).toEqual({ kind: 'vendor_price_hike', percent: '15.0', change: '0.045' });

    // Same or fewer vouchers with explicit priorVouchers >= vouchers
    const fewerVouchers = classifyVarianceContributor(
      makeContributor({ amount: '11500000', basis: '10000000', change: '1500000', vouchers: 2 }),
      { priorVouchers: 3 },
    );
    expect(fewerVouchers).toEqual({ kind: 'vendor_price_hike', percent: '15.0', change: '1500000' });

    // Strictly below 15% (14.99%) must NOT trigger vendor_price_hike
    const belowBoundary = classifyVarianceContributor(
      makeContributor({ amount: '114.99', basis: '100.00', change: '14.99', vouchers: 1 }),
    );
    expect(belowBoundary?.kind).toBe('one_off_jump');

    // Prior basis = 0 for supplier -> new_recurring_vendor
    const newVendor = classifyVarianceContributor(
      makeContributor({ amount: '5000000', basis: '0', change: '5000000', vouchers: 1 }),
    );
    expect(newVendor).toEqual({ kind: 'new_recurring_vendor', percent: null, change: '5000000' });

    // Voucher count increased -> volume_spike
    const volumeSpike = classifyVarianceContributor(
      makeContributor({ amount: '2500.00', basis: '1000.00', change: '1500.00', vouchers: 4 }),
      { priorVouchers: 2 },
    );
    expect(volumeSpike).toEqual({ kind: 'volume_spike', percent: '150.0', change: '1500' });

    // Unlinked voucher contributor -> one_off_jump
    const voucherJump = classifyVarianceContributor(
      makeContributor({ kind: 'voucher', partyId: null, name: null, amount: '9000000', basis: '0', change: '9000000', vouchers: 1 }),
    );
    expect(voucherJump).toEqual({ kind: 'one_off_jump', percent: null, change: '9000000' });

    // 4 vouchers in both periods with +40% increase -> vendor_price_hike
    const multiVoucherHike = classifyVarianceContributor(
      makeContributor({ amount: '1400.00', basis: '1000.00', change: '400.00', vouchers: 4 }),
      { priorVouchers: 4 },
    );
    expect(multiVoucherHike).toEqual({ kind: 'vendor_price_hike', percent: '40.0', change: '400' });

    // Multi-voucher contributor without known priorVouchers must NOT be falsely labeled volume_spike
    const unknownPriorMulti = classifyVarianceContributor(
      makeContributor({ amount: '1400.00', basis: '1000.00', change: '400.00', vouchers: 4 }),
      { against: 'previous' },
    );
    expect(unknownPriorMulti).toEqual({ kind: 'one_off_jump', percent: '40.0', change: '400' });

    // 3-month average basis without known priorVouchers must NOT falsely assume 1 voucher/month
    const averageBasisUnknown = classifyVarianceContributor(
      makeContributor({ amount: '1400.00', basis: '1000.00', change: '400.00', vouchers: 1 }),
      { against: 'average' },
    );
    expect(averageBasisUnknown).toEqual({ kind: 'one_off_jump', percent: '40.0', change: '400' });

    // Decreasing or flat contributor -> null
    expect(
      classifyVarianceContributor(makeContributor({ amount: '800', basis: '1000', change: '-200', vouchers: 1 })),
    ).toBeNull();
    expect(
      classifyVarianceContributor(makeContributor({ amount: '1000', basis: '1000', change: '0', vouchers: 1 })),
    ).toBeNull();
  });

  it('filters, counts, and summarizes expense variance lines with diacritic-folded search and exact decimal.js totals', () => {
    const data = makeGlobalVariance();
    expect(countExpenseVarianceLinesByFilter(data.lines)).toEqual({
      all: 2,
      up: 1,
      down: 1,
      vendor_price_hike: 1,
    });
    expect(classifyVarianceLine(data.lines[0]!).primaryDrift).toBe('vendor_price_hike');
    expect(classifyVarianceLine(data.lines[1]!).primaryDrift).toBeNull();

    // A down line that contains a supplier with vendor_price_hike keeps primaryDrift consistent with hasVendorPriceHike
    const mixedDownLine: ExpenseVarianceLine = {
      ...data.lines[1]!,
      contributors: [
        ...data.lines[1]!.contributors,
        makeContributor({ partyId: 'p-hike', name: 'Hike Vendor', vouchers: 1, amount: '1200.00', basis: '1000.00', change: '200.00' }),
      ],
    };
    expect(classifyVarianceLine(mixedDownLine)).toMatchObject({
      hasVendorPriceHike: true,
      primaryDrift: 'vendor_price_hike',
    });

    expect(filterExpenseVarianceLines(data.lines, { filter: 'vendor_price_hike', query: '' })).toHaveLength(1);
    expect(filterExpenseVarianceLines(data.lines, { filter: 'down', query: 'paid media' })).toHaveLength(1);
    expect(filterExpenseVarianceLines(data.lines, { filter: 'all', query: 'fresh analytics' })).toHaveLength(1);

    const summary = summarizeExpenseVarianceLines(data.lines);
    expect(summary.totalCurrentAmount).toBe('5800.5');
    expect(summary.totalIncreaseAmount).toBe('1600.5');
    expect(summary.totalDecreaseAmount).toBe('1200');
    expect(summary.vendorPriceHikeContributorCount).toBe(1);
  });

  it('summarizes unusual entry hits by rule with deduplicated entryId decimal.js exposure in bookCurrency', () => {
    const data = makeUnusualData();
    const duplicatedEntryHit: UnusualEntryHit = {
      ...data.hits[1]!,
      rule: 'off_day',
      day: 'holiday',
    };
    const withDup: FinanceUnusualEntries = {
      ...data,
      hits: [...data.hits, duplicatedEntryHit],
    };

    const unreviewedOnly = filterUnusualEntryItems(withDup, {
      ruleFilter: 'all',
      query: '',
      unreviewedOnly: true,
    });
    expect(unreviewedOnly).toHaveLength(3);
    expect(countUnusualEntryItemsByRule(unreviewedOnly).duplicate_invoice).toBe(1);

    const summary = summarizeUnusualEntryExposure(unreviewedOnly, 'usd');
    expect(summary.bookCurrency).toBe('USD');
    expect(summary.totalCount).toBe(3);
    expect(summary.uniqueEntryCount).toBe(2);
    // 1850.75 + 4250.50 = 6101.25 (entryId 0301 not double-counted across amount_outlier + off_day)
    expect(summary.totalExposure).toBe('6101.25');
    expect(summary.grossExposure).toBe('10351.75');
    expect(summary.byRule.duplicate_invoice).toEqual({ count: 1, exposure: '1850.75' });
    expect(summary.byRule.amount_outlier).toEqual({ count: 1, exposure: '4250.5' });

    const includingReviewed = filterUnusualEntryItems(data, {
      ruleFilter: 'all',
      query: '',
      unreviewedOnly: false,
    });
    expect(includingReviewed).toHaveLength(3);
    expect(summarizeUnusualEntryExposure(includingReviewed, 'EUR').reviewedCount).toBe(1);
  });

  it('classifies recurring-cost drift strictly via decimal.js without false Cost-down or default_3m_avg Over-cap alerts', () => {
    const categories: readonly ExpenseBudgetCategoryRow[] = [
      {
        category: 'saas_software',
        budget: '1000.00',
        actual: '1250.50',
        remaining: '-250.50',
        percentUsed: '125.1',
        status: 'over',
        source: 'default_3m_avg',
        defaultBudget: '1000.00',
        accountPrefixes: ['6200'],
      },
      {
        category: 'rent',
        budget: '1500.00',
        actual: '1800.00',
        remaining: '-300.00',
        percentUsed: '120.0',
        status: 'over',
        source: 'manual',
        defaultBudget: '1500.00',
        accountPrefixes: ['6200'],
      },
      {
        category: 'office_other',
        budget: '10000000',
        actual: '10000001',
        remaining: '-1',
        percentUsed: '100.0',
        status: 'over',
        source: 'default_3m_avg',
        defaultBudget: '10000000',
        accountPrefixes: ['6422'],
      },
      {
        category: 'ads',
        budget: '10000000',
        actual: '10000000',
        remaining: '0',
        percentUsed: '100.0',
        status: 'ok',
        source: 'default_3m_avg',
        defaultBudget: '10000000',
        accountPrefixes: ['6421'],
      },
      {
        category: 'logistics',
        budget: '2000.00',
        actual: '2400.00',
        remaining: '-400.00',
        percentUsed: '120.0',
        status: 'over',
        source: 'manual',
        defaultBudget: '1800.00',
        accountPrefixes: ['6100'],
      },
    ];
    const templates: readonly RecurringExpenseTemplateView[] = [
      {
        id: 't-1',
        legalEntityId: ENTITY_A,
        label: 'Cloud ERP',
        category: 'saas_software',
        voucherType: 'bank_debit',
        amount: '1250.50',
        partyId: null,
        partyName: 'SaaS Co',
        expenseAccount: '6200',
        cashAccount: '1010',
        dayOfMonth: 5,
        active: true,
        generationStatus: 'not_generated',
        proposalId: null,
        voucherDate: '2026-11-05',
      },
      {
        id: 't-2',
        legalEntityId: ENTITY_A,
        label: 'Office lease',
        category: 'rent',
        voucherType: 'bank_debit',
        amount: '1800.00',
        partyId: null,
        partyName: 'Landlord LLC',
        expenseAccount: '6200',
        cashAccount: '1010',
        dayOfMonth: 1,
        active: true,
        generationStatus: 'pending_approval',
        proposalId: 'p-1',
        voucherDate: '2026-11-01',
      },
      {
        id: 't-3',
        legalEntityId: ENTITY_A,
        label: 'Barely above 3m avg',
        category: 'office_other',
        voucherType: 'bank_debit',
        amount: '10000001',
        partyId: null,
        partyName: null,
        expenseAccount: '6422',
        cashAccount: '1121',
        dayOfMonth: 10,
        active: true,
        generationStatus: 'not_generated',
        proposalId: null,
        voucherDate: '2026-11-10',
      },
      {
        id: 't-4',
        legalEntityId: ENTITY_A,
        label: 'Steady 2M subscription in 10M mixed category',
        category: 'ads',
        voucherType: 'bank_debit',
        amount: '2000000',
        partyId: null,
        partyName: null,
        expenseAccount: '6421',
        cashAccount: '1121',
        dayOfMonth: 12,
        active: true,
        generationStatus: 'not_generated',
        proposalId: null,
        voucherDate: '2026-11-12',
      },
      {
        id: 't-5a',
        legalEntityId: ENTITY_A,
        label: 'Carrier A',
        category: 'logistics',
        voucherType: 'bank_debit',
        amount: '1300.00',
        partyId: null,
        partyName: null,
        expenseAccount: '6100',
        cashAccount: '1010',
        dayOfMonth: 14,
        active: true,
        generationStatus: 'not_generated',
        proposalId: null,
        voucherDate: '2026-11-14',
      },
      {
        id: 't-5b',
        legalEntityId: ENTITY_A,
        label: 'Carrier B',
        category: 'logistics',
        voucherType: 'bank_debit',
        amount: '1100.00',
        partyId: null,
        partyName: null,
        expenseAccount: '6100',
        cashAccount: '1010',
        dayOfMonth: 15,
        active: true,
        generationStatus: 'not_generated',
        proposalId: null,
        voucherDate: '2026-11-15',
      },
      {
        id: 't-paused',
        legalEntityId: ENTITY_A,
        label: 'Paused tool',
        category: 'saas_software',
        voucherType: 'bank_debit',
        amount: '500.00',
        partyId: null,
        partyName: null,
        expenseAccount: '6200',
        cashAccount: '1010',
        dayOfMonth: 15,
        active: false,
        generationStatus: 'not_generated',
        proposalId: null,
        voucherDate: '2026-11-15',
      },
    ];

    const totals = sumActiveRecurringByCategory(templates);
    expect(totals.saas_software).toBe('1250.5');
    expect(totals.logistics).toBe('2400');

    // Single template exceeding default_3m_avg by >= 15% -> drift_up (NOT over_budget since source !== 'manual')
    const driftSaas = classifyRecurringCostDrift(templates[0]!, { categoryRow: categories[0] });
    expect(driftSaas).toMatchObject({
      kind: 'drift_up',
      baselineSource: 'avg_3m',
      delta: '250.5',
      percent: '25.1',
    });

    // Single template exceeding manual cap -> over_budget
    const driftRent = classifyRecurringCostDrift(templates[1]!, { categoryRow: categories[1] });
    expect(driftRent).toMatchObject({
      kind: 'over_budget',
      baselineSource: 'budget_cap',
      delta: '300',
      percent: '20.0',
    });

    // default_3m_avg with 10,000,001 vs 10,000,000 (+0.00001%) must NOT fire over_budget or drift_up
    expect(classifyRecurringCostDrift(templates[2]!, { categoryRow: categories[2] })).toBeNull();

    // Unchanged 2M recurring template in a 10M mixed category must NOT emit false "Cost down"
    expect(classifyRecurringCostDrift(templates[3]!, { categoryRow: categories[3] })).toBeNull();

    // Individual templates under manual cap show steady shareOfCapPercent (category sum overage reported once at category level)
    expect(classifyRecurringCostDrift(templates[4]!, { categoryRow: categories[4] })).toMatchObject({
      kind: 'steady',
      shareOfCapPercent: '65.0',
    });

    // Category-level summary reports each drifting/over-cap category ONCE (saas_software + rent + logistics = 3, never multiplying Carrier A & B)
    const categoryAlerts = summarizeRecurringCategoryDrifts(templates, categories);
    expect(categoryAlerts.map((a) => `${a.category}:${a.kind}`)).toEqual([
      'saas_software:drift_up',
      'rent:over_budget',
      'logistics:over_budget',
    ]);
    expect(categoryAlerts.find((a) => a.category === 'logistics')).toMatchObject({
      delta: '400',
      percent: '20.0',
      templateCount: 2,
    });

    // Paused template returns null
    expect(classifyRecurringCostDrift(templates[6]!, { categoryRow: categories[0] })).toBeNull();

    // Explicit per-template priorAmount decrease >= 15% -> drift_down; prior = 0 -> new_recurring
    const driftDown = classifyRecurringCostDrift(templates[0]!, { priorAmount: '2000.00' });
    expect(driftDown).toMatchObject({
      kind: 'drift_down',
      baselineSource: 'prior',
      delta: '-749.5',
      absDelta: '749.5',
      percent: '37.5',
    });
    expect(classifyRecurringCostDrift(templates[0]!, { priorAmount: '0' })?.kind).toBe('new_recurring');

    // Manual cap = '0' with positive recurring spend must still flag over_budget without dividing by zero
    const zeroManualCap: ExpenseBudgetCategoryRow = {
      category: 'utilities',
      budget: '0',
      actual: '150.00',
      remaining: '-150.00',
      percentUsed: null,
      status: 'over',
      source: 'manual',
      defaultBudget: '0',
      accountPrefixes: ['6200'],
    };
    const zeroCapTemplate: RecurringExpenseTemplateView = {
      ...templates[0]!,
      id: 't-zero-cap',
      category: 'utilities',
      amount: '150.00',
    };
    expect(classifyRecurringCostDrift(zeroCapTemplate, { categoryRow: zeroManualCap })).toMatchObject({
      kind: 'over_budget',
      baselineSource: 'budget_cap',
      baseline: '0',
      delta: '150',
      percent: null,
      shareOfCapPercent: null,
    });
    expect(summarizeRecurringCategoryDrifts([zeroCapTemplate], [zeroManualCap])).toEqual([
      {
        category: 'utilities',
        kind: 'over_budget',
        commitment: '150',
        baseline: '0',
        delta: '150',
        percent: null,
        templateCount: 1,
      },
    ]);

    const map = new Map([
      ['t-1', driftSaas!],
      ['t-2', driftRent!],
    ]);
    const portfolio = summarizeRecurringDriftPortfolio(templates.slice(0, 2), map, categoryAlerts.slice(0, 2));
    expect(portfolio).toEqual({
      activeCount: 2,
      driftingTemplateCount: 2,
      driftingCategoryCount: 2,
      activeMonthlyTotal: '3050.5',
    });
  });

  it('builds formula-safe UTF-8 BOM RFC 4180 CRLF CSVs and neutralizes every dangerous prefix + invisible Unicode', () => {
    const payloads = [
      '=SUM(A1:A5)',
      '+cmd|calc',
      '-2+3',
      '@SUM(1+1)',
      '\t=1+1',
      '\r=1+1',
      '\n=1+1',
      '   =HYPERLINK("https://evil.example")',
      '\u200B=1+1',
      '\uFEFF+100',
      '\u034F-cmd',
      '\u2800@evil',
      '\u3164=2+2',
      '\u200B\tfoo',
      ' \tfoo',
      '\u200B\rfoo',
      '\u{E0001}=1+1',
    ];
    for (const payload of payloads) {
      const neutralized = neutralizeSpendCsvFormula(payload);
      expect(neutralized.startsWith("'"), `neutralize ${JSON.stringify(payload)}`).toBe(true);
      expect(escapeSpendCsvCell(payload)).toMatch(/^"'/);
    }

    // Signed canonical decimals remain numeric; formula-like values are neutralized
    expect(formatSpendCsvDecimalCell('-30000000')).toBe('-30000000');
    expect(formatSpendCsvDecimalCell('1250.50')).toBe('1250.5');
    expect(formatSpendCsvDecimalCell('-2+3')).toBe(`"'-2+3"`);
    expect(formatSpendCsvDecimalCell('=1+1')).toBe(`"'=1+1"`);

    const variance = makeGlobalVariance();
    const varianceLabels: ExpenseVarianceCsvLabels = {
      headers: {
        period: 'Month',
        accountCode: 'Account code',
        accountName: 'Account name',
        direction: 'Direction',
        currency: 'Currency',
        currentAmount: 'This month',
        previousBasis: 'Last month',
        previousChange: 'Change vs last month',
        previousPercent: 'Percent vs last month',
        averageBasis: '3-month average',
        averageChange: 'Change vs average',
        averagePercent: 'Percent vs average',
        vouchers: 'Vouchers',
        driftClassification: 'Spend drift',
        topContributors: 'Top contributors',
      },
      directionLabel: (line) => line.direction,
      driftLabel: (kind, pct) => (pct ? `${kind} (+${pct}%)` : kind),
      contributorSummary: (c) => c.name ?? c.description ?? '',
    };
    const varCsv = buildExpenseVarianceCsv({
      month: '2026-11',
      bookCurrency: 'USD',
      lines: variance.lines,
      labels: varianceLabels,
    });
    expect(varCsv.startsWith(SPEND_ANOMALY_CSV_UTF8_BOM)).toBe(true);
    expect(varCsv.endsWith('\r\n')).toBe(true);
    expect(varCsv).toContain(`"'=CMD|calc Cloud Suite; Fresh Analytics Ltd; Urgent seat expansion"`);
    expect(varCsv).toContain(',"USD",4600.5,3000,1600.5,53.4,');

    const unusual = makeUnusualData();
    const unusualLabels: UnusualEntriesCsvLabels = {
      headers: {
        period: 'Month',
        rule: 'Rule',
        status: 'Status',
        entryDate: 'Entry date',
        sourceKind: 'Source',
        account: 'Account',
        counterparty: 'Counterparty',
        description: 'Description',
        currency: 'Currency',
        amount: 'Amount',
        detail: 'Detail',
        reviewedBy: 'Reviewed by',
        reviewedAt: 'Reviewed at',
      },
      ruleLabel: (r) => r,
      sourceKindLabel: (s) => s,
      statusLabel: (rev) => (rev ? 'Reviewed' : 'Unreviewed'),
      detailText: (h) => h.description ?? '',
    };
    const unusualItems = filterUnusualEntryItems(unusual, {
      ruleFilter: 'all',
      query: '',
      unreviewedOnly: false,
    });
    const unusualCsv = buildUnusualEntriesCsv({
      month: '2026-11',
      bookCurrency: 'USD',
      items: unusualItems,
      labels: unusualLabels,
    });
    expect(unusualCsv.startsWith(SPEND_ANOMALY_CSV_UTF8_BOM)).toBe(true);
    expect(unusualCsv.endsWith('\r\n')).toBe(true);
    expect(unusualCsv).toContain(`"'\u200B=SUM(A1:A5) duplicate bill"`);
    expect(unusualCsv).toContain('"Alex Morgan","2026-11-25"');

    // Filename sanitization & date range helper
    expect(
      expenseVarianceCsvFilename({
        orgSlug: '../Công Ty Đẹp\u202E/evil',
        month: '2026-11',
        filter: 'vendor_price_hike',
        partial: true,
      }),
    ).toBe('cong-ty-dep-evil-expense-variance-2026-11-vendor-price-hike-partial.csv');
    expect(
      unusualEntriesCsvFilename({
        orgSlug: 'acme-us',
        month: '2026-11',
        ruleFilter: 'duplicate_invoice',
      }),
    ).toBe('acme-us-unusual-entries-2026-11-duplicate-invoice.csv');
    expect(monthDateRange('2028-02')).toEqual({ from: '2028-02-01', to: '2028-02-29' });
    expect(monthDateRange('invalid')).toBeNull();
  });
});

describe('UI rendering, WCAG 2.5.3, Global/VN parity, fail-closed guard, live CSV & reset (#12690)', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;

  beforeEach(() => {
    state.qc.clear();
    state.calledEndpoints.length = 0;
    state.routeSlug = 'acme-us';
    state.org = null;
    state.variance = null;
    state.unusual = null;
    harness = createScopedDomHarness();
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('renders ExpenseVarianceTable & UnusualEntriesList with WCAG 2.5.3 verbatim prefixes in EN & VI, 1-click drilldowns, Global currency & VN zero-regression', () => {
    const variance = makeGlobalVariance();
    const unusual = makeUnusualData();

    for (const locale of ['en', 'vi'] as const) {
      const prevLocale = activeLocale();
      setActiveLocale(locale);
      try {
        const varHtml = renderToStaticMarkup(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="USD">
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
                <VarianceTable
                  data={variance}
                  notes={[]}
                  slug="acme-us"
                  bookCurrency="USD"
                  onExportCsv={() => {}}
                />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );

        expect(varHtml).toContain('data-testid="variance-kpi-strip"');
        expect(varHtml).toContain('data-testid="variance-drift-vendor_price_hike"');
        expect(varHtml).toContain('data-testid="variance-drift-new_recurring_vendor"');
        expect(varHtml).toContain('data-testid="variance-drift-one_off_jump"');
        expect(varHtml).toContain('/acme-us/ledger?period=2026-11&amp;report=generalLedger&amp;account=6200');
        expect(varHtml).toContain('/acme-us/journal?from=2026-11-01&amp;to=2026-11-30');
        expect(varHtml).toContain('/acme-us/journal?from=2026-11-18&amp;to=2026-11-18#entry-0195d000-0000-7000-8000-000000000201');
        expect(varHtml).toContain('min-h-11');
        expect(varHtml).toContain('focus-visible:ring-2');
        expect(varHtml).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);
        assertWcagLabelInName(varHtml);

        const unusualHtml = renderToStaticMarkup(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="USD">
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
                <UnusualEntriesList
                  data={unusual}
                  notes={[]}
                  slug="acme-us"
                  canMark
                  bookCurrency="USD"
                  onExportCsv={() => {}}
                />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );

        expect(unusualHtml).toContain('data-testid="unusual-exposure-summary"');
        expect(unusualHtml).toContain('USD');
        expect(unusualHtml).toContain('/acme-us/ledger?period=2026-11&amp;report=generalLedger&amp;account=6200');
        expect(unusualHtml).toContain('/acme-us/journal?from=2026-11-12&amp;to=2026-11-12#entry-0195d000-0000-7000-8000-000000000301');
        expect(unusualHtml).toContain('min-h-11');
        expect(unusualHtml).toContain('focus-visible:ring-2');
        expect(unusualHtml).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);
        assertWcagLabelInName(unusualHtml);

        // Partial export aria-label announces full total including omitted rows (moreFlagged / omittedReviewed)
        const partialVarHtml = renderToStaticMarkup(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="USD">
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
                <VarianceTable
                  data={{ ...variance, moreFlagged: 5 }}
                  notes={[]}
                  slug="acme-us"
                  bookCurrency="USD"
                  onExportCsv={() => {}}
                />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
        expect(partialVarHtml).toContain(locale === 'en' ? 'Export CSV (partial) (2 of 7 shown)' : 'Xuất CSV (một phần) (2 trên 7 dòng hiển thị)');
        assertWcagLabelInName(partialVarHtml);

        const partialUnusualHtml = renderToStaticMarkup(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="USD">
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
                <UnusualEntriesList
                  data={{ ...unusual, reviewed: 15 }}
                  notes={[]}
                  slug="acme-us"
                  canMark
                  bookCurrency="USD"
                  unreviewedOnly={false}
                  onExportCsv={() => {}}
                />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
        expect(partialUnusualHtml).toContain(locale === 'en' ? 'Export CSV (partial) (3 of 17 shown)' : 'Xuất CSV (một phần) (3 trên 17 mục hiển thị)');
        assertWcagLabelInName(partialUnusualHtml);
      } finally {
        setActiveLocale(prevLocale);
      }
    }
  });

  it('fails closed on mismatched org slug, exports synchronous live searchInputRef CSV, and resets on [slug, legalEntityId] switch for ExpenseVarianceCard', async () => {
    vi.useFakeTimers();
    state.org = { slug: 'other-org', localizationPack: 'vn', baseCurrency: 'VND', role: 'owner' };
    state.variance = makeGlobalVariance();

    const capturedBlobs: Blob[] = [];
    const downloadedNames: string[] = [];
    const revokedUrls: string[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origCreateElement = document.createElement.bind(document);
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          downloadedNames.push(node.download ?? '');
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob);
      return `blob:var-${capturedBlobs.length}`;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    try {
      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      harness.setMountedRoot(root);

      // 1. Mismatched slug fails closed -> skeleton shown, variance endpoint NOT fetched.
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="USD">
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <ExpenseVarianceCard slug="acme-us" legalEntityId={ENTITY_A} ready />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(state.calledEndpoints).not.toContain('financeExpenseVariance.get');
      expect(container.querySelector('[data-testid="expense-variance-skeleton"]')).not.toBeNull();

      // 2. Matching Global USD org loads and renders live search + synchronous CSV export.
      state.qc.clear();
      state.org = { slug: 'acme-us', localizationPack: 'global', baseCurrency: 'USD', role: 'owner' };
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="USD">
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <ExpenseVarianceCard slug="acme-us" legalEntityId={ENTITY_A} ready />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const searchInput = container.querySelector('[data-testid="variance-search-input"]');
      const exportBtn = container.querySelector('[data-testid="variance-export-csv"]');
      expect(searchInput).not.toBeNull();
      expect(exportBtn).not.toBeNull();

      // Mutate DOM input directly without waiting for React state commit, then click Export CSV.
      (searchInput as unknown as { value: string }).value = 'Paid Media';
      await act(async () => {
        clickNode(exportBtn!);
        await Promise.resolve();
      });

      expect(downloadedNames).toEqual(['acme-us-expense-variance-2026-11.csv']);
      expect(capturedBlobs).toHaveLength(1);
      const rawBytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
      expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(rawBytes);
      expect(csvText).toContain('Paid Media Co');
      expect(csvText).not.toContain('Fresh Analytics Ltd');
      expect(revokedUrls).toEqual([]);
      vi.advanceTimersByTime(SPEND_ANOMALY_CSV_REVOKE_DELAY_MS);
      expect(revokedUrls).toEqual(['blob:var-1']);

      // 3. Switch legalEntityId -> filter chip & DOM search input reset cleanly.
      const hikeChip = container.querySelector('[data-testid="variance-chip-vendor_price_hike"]');
      await act(async () => {
        clickNode(hikeChip!);
        await Promise.resolve();
      });
      expect(hikeChip?.getAttribute('aria-pressed')).toBe('true');

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="USD">
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <ExpenseVarianceCard slug="acme-us" legalEntityId={ENTITY_B} ready />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const resetAllChip = container.querySelector('[data-testid="variance-chip-all"]');
      const resetInput = container.querySelector('[data-testid="variance-search-input"]');
      expect(resetAllChip?.getAttribute('aria-pressed')).toBe('true');
      expect((resetInput as unknown as { value: string }).value).toBe('');
    } finally {
      createElementSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      vi.useRealTimers();
    }
  });

  it('fails closed on mismatched slug, toggles unreviewed-only, exports synchronous live searchInputRef CSV, and resets on [slug, legalEntityId] switch for UnusualEntriesCard', async () => {
    vi.useFakeTimers();
    state.org = { slug: 'stale-org', localizationPack: 'vn', baseCurrency: 'VND', role: 'viewer' };
    state.unusual = makeUnusualData();

    const capturedBlobs: Blob[] = [];
    const downloadedNames: string[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origCreateElement = document.createElement.bind(document);
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & { download?: string; click?: () => void };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          downloadedNames.push(node.download ?? '');
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob);
      return `blob:unusual-${capturedBlobs.length}`;
    });
    URL.revokeObjectURL = vi.fn();

    try {
      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      harness.setMountedRoot(root);

      // 1. Mismatched slug fails closed.
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="USD">
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <UnusualEntriesCard slug="acme-us" legalEntityId={ENTITY_A} ready />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(state.calledEndpoints).not.toContain('financeUnusualEntries.get');
      expect(container.querySelector('[data-testid="unusual-entries-skeleton"]')).not.toBeNull();

      // 2. Matching org loads, toggle unreviewed-only off to reveal reviewed hit, then export synchronously with live search.
      state.qc.clear();
      state.org = { slug: 'acme-us', localizationPack: 'global', baseCurrency: 'USD', role: 'owner' };
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="USD">
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <UnusualEntriesCard slug="acme-us" legalEntityId={ENTITY_A} ready />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const unreviewedBtn = container.querySelector('[data-testid="unusual-unreviewed-only"]');
      expect(unreviewedBtn?.getAttribute('aria-pressed')).toBe('true');
      expect(container.querySelector('[data-testid="unusual-exposure-count"]')?.textContent).toBe('2');

      await act(async () => {
        clickNode(unreviewedBtn!);
        await Promise.resolve();
      });
      expect(unreviewedBtn?.getAttribute('aria-pressed')).toBe('false');
      expect(container.querySelector('[data-testid="unusual-exposure-count"]')?.textContent).toBe('3');

      const searchInput = container.querySelector('[data-testid="unusual-search-input"]');
      const exportBtn = container.querySelector('[data-testid="unusual-export-csv"]');
      (searchInput as unknown as { value: string }).value = 'Weekend Ops';
      await act(async () => {
        clickNode(exportBtn!);
        await Promise.resolve();
      });

      expect(downloadedNames).toEqual(['acme-us-unusual-entries-2026-11.csv']);
      expect(capturedBlobs).toHaveLength(1);
      const rawBytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
      expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(rawBytes);
      expect(csvText).toContain('Weekend Ops LLC');
      expect(csvText).not.toContain('Northwind Cloud Inc');

      // 3. Switch legalEntityId -> unreviewedOnly resets to true and DOM input clears.
      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="USD">
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <UnusualEntriesCard slug="acme-us" legalEntityId={ENTITY_B} ready />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(container.querySelector('[data-testid="unusual-unreviewed-only"]')?.getAttribute('aria-pressed')).toBe('true');
      expect((container.querySelector('[data-testid="unusual-search-input"]') as unknown as { value: string }).value).toBe('');
    } finally {
      createElementSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      vi.useRealTimers();
    }
  });

  it('renders RecurringExpensesPanel decimal.js drift indicators in USD & VND and reads cached budgets with zero extra DB queries', () => {
    const budgetData: FinanceExpenseBudgets = {
      legalEntityId: ENTITY_A,
      month: '2026-11',
      regime: 'us_gaap',
      chartVersion: '2026.1',
      kpis: {
        totalBudget: '3000.00',
        totalActual: '2100.00',
        totalRemaining: '900.00',
        percentUsed: '70.0',
        warningCount: 0,
        overCount: 0,
        flaggedCount: 0,
        manualCount: 1,
        defaultCount: 1,
      },
      categories: [
        {
          category: 'saas_software',
          budget: '1000.00',
          actual: '1250.50',
          remaining: '-250.50',
          percentUsed: '125.1',
          status: 'over',
          source: 'default_3m_avg',
          defaultBudget: '1000.00',
          accountPrefixes: ['6200'],
        },
      ],
      defaultMonthsUsed: ['2026-08', '2026-09', '2026-10'],
    };

    // Pre-populate query cache (simulating FinanceBudgetsPage's existing budgetsQuery) with zero new fetches.
    state.qc.setQueryData(['org', 'get'], { slug: 'acme-us', baseCurrency: 'USD', role: 'owner' });
    state.qc.setQueryData(
      ['financeExpenseBudgets', 'get', { month: '2026-11', legalEntityId: ENTITY_A }],
      budgetData,
    );

    const templates: readonly RecurringExpenseTemplateView[] = [
      {
        id: 't-usd-1',
        legalEntityId: ENTITY_A,
        label: 'Enterprise SaaS',
        category: 'saas_software',
        voucherType: 'bank_debit',
        amount: '1250.50',
        partyId: null,
        partyName: 'Northwind SaaS',
        expenseAccount: '6200',
        cashAccount: '1010',
        dayOfMonth: 5,
        active: true,
        generationStatus: 'not_generated',
        proposalId: null,
        voucherDate: '2026-11-05',
      },
    ];

    const prevLocale = activeLocale();
    setActiveLocale('en');
    let html = '';
    try {
      html = renderToStaticMarkup(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="USD">
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <RecurringExpensesPanel
                slug="acme-us"
                month="2026-11"
                templates={templates}
                canManage
                canGenerate
                isGenerating={false}
                lastResult={null}
                generateError={null}
                onAddTemplate={() => {}}
                onEditTemplate={() => {}}
                onToggleActive={() => {}}
                onRemoveTemplate={() => {}}
                onGenerateDrafts={() => {}}
              />
            </IntlProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    } finally {
      setActiveLocale(prevLocale);
    }

    expect(state.calledEndpoints).toEqual([]);
    expect(html).toContain('data-testid="recurring-drift-summary"');
    expect(html).toContain('data-testid="recurring-drift-t-usd-1"');
    expect(html).toContain('data-testid="recurring-category-drift-saas_software"');
    expect(html).toContain(formatMoney('1250.50', 'en', 'USD'));
    expect(html).toContain('Cost drift (+25.1%)');
    expect(html).toContain(`+${formatMoney('250.5', 'en', 'USD')} vs 3m avg`);

    // Fail-closed: mismatched cached org slug ignores stale cached budget & currency
    state.qc.setQueryData(['org', 'get'], { slug: 'other-tenant', baseCurrency: 'EUR', role: 'owner' });
    const prevLocale2 = activeLocale();
    setActiveLocale('en');
    let failClosedHtml = '';
    try {
      failClosedHtml = renderToStaticMarkup(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="VND">
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <RecurringExpensesPanel
                slug="acme-us"
                month="2026-11"
                templates={templates}
                canManage
                canGenerate
                isGenerating={false}
                lastResult={null}
                generateError={null}
                onAddTemplate={() => {}}
                onEditTemplate={() => {}}
                onToggleActive={() => {}}
                onRemoveTemplate={() => {}}
                onGenerateDrafts={() => {}}
              />
            </IntlProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    } finally {
      setActiveLocale(prevLocale2);
    }
    expect(failClosedHtml).not.toContain('data-testid="recurring-drift-summary"');
    expect(failClosedHtml).not.toContain('EUR');
  });
});

describe('i18n parity, inline copy budget, and source hygiene (#12690)', () => {
  it('maintains 1:1 EN/VI key & ICU placeholder parity and zero em dashes across all three namespaces', () => {
    const pairs = [
      ['financeOverview.variance.intelligence', en.financeOverview.variance.intelligence, viMessages.financeOverview.variance.intelligence],
      ['financeOverview.unusual.intelligence', en.financeOverview.unusual.intelligence, viMessages.financeOverview.unusual.intelligence],
      ['financeBudgets.recurring.drift', en.financeBudgets.recurring.drift, viMessages.financeBudgets.recurring.drift],
    ] as const;

    for (const [name, enObj, viObj] of pairs) {
      expect(collectKeyPaths(viObj), `${name} keys`).toEqual(collectKeyPaths(enObj));
      expect(collectPlaceholders(viObj), `${name} placeholders`).toEqual(collectPlaceholders(enObj));
      expect(JSON.stringify(enObj), `${name} en em dash`).not.toContain('\u2014');
      expect(JSON.stringify(viObj), `${name} vi em dash`).not.toContain('\u2014');
    }

    // financeBudgets VI inline <= 140-char copy budget
    for (const [k, v] of Object.entries(viMessages.financeBudgets.recurring.drift)) {
      expect(v.length, `vi financeBudgets.recurring.drift.${k}`).toBeLessThanOrEqual(140);
    }
  });

  it('keeps SPDX line-1 headers, zero em dashes, zero coworker chat controls, and zero DOS/An Nhan branding', () => {
    const files = [
      '../src/lib/spend-anomaly-intelligence.ts',
      '../src/routes/expense-variance-card.tsx',
      '../src/routes/unusual-entries-card.tsx',
      '../src/components/finance-budgets-panels.tsx',
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(import.meta.dirname, rel), 'utf8');
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only'), rel).toBe(true);
      expect(src, `${rel} em dash`).not.toContain('\u2014');
      expect(src, `${rel} coworker chat`).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)\b|Ask\s+(Ly|Uy|Dy|My|Ty)\b/i);
      expect(src, `${rel} private branding`).not.toMatch(/An\s+Nh[âa]n/i);
    }
  });
});
