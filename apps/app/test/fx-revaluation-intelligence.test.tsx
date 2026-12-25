// SPDX-License-Identifier: AGPL-3.0-only
// Tests for Wave 21-3 (#12741): Multi-Currency FX Exposure Summary, +/-2% & +/-5% Exchange-Rate Sensitivity Preview,
// Fiscal-Year-End Default Revaluation Date for Global Entities, and Formula-Safe UTF-8 BOM Revaluation CSV Export.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FxRevaluation } from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider, OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';
import {
  FX_CSV_UTF8_BOM,
  buildFxRevaluationCsv,
  computeFxExposureSummary,
  currencyMinorUnits,
  downloadFxRevaluationCsv,
  escapeFxCsvCell,
  formatFxDecimalCell,
  fxRevaluationCsvFilename,
  neutralizeFxCsvFormula,
  resolveFiscalYearEndMonth,
  resolveFxDefaultDate,
  type FxRevaluationCsvLabels,
} from '../src/lib/fx-revaluation-intelligence.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  org: null as Record<string, unknown> | null,
  booksEffective: null as Record<string, unknown> | null,
  booksEffectiveDeferred: null as (() => Promise<unknown>) | null,
  taxProfile: null as Record<string, unknown> | null,
  taxProfileError: null as Error | null,
  fxData: null as FxRevaluation | null,
  fxRequests: [] as Array<Record<string, unknown>>,
  journal: [] as unknown[],
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>();
  return {
    ...actual,
    Link: ({
      children,
      to,
      params,
      hash,
      className,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      to?: string;
      params?: Record<string, string>;
      hash?: string;
      className?: string;
      'data-testid'?: string;
    }) => {
      let href = to ?? '#';
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          href = href.replace(`$${k}`, encodeURIComponent(v));
        }
      }
      if (hash) href += `#${hash}`;
      return (
        <a href={href} className={className} data-testid={testId}>
          {children}
        </a>
      );
    },
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '0190a000-0000-7000-8000-000000000001', entities: [] }),
}));

vi.mock('../src/components/form-panel.tsx', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    FormPanel: (p: { title: string; description?: ReactNode; footer: ReactNode | ((close: () => void) => ReactNode); children: ReactNode }) =>
      createElement(
        'form',
        { 'aria-label': p.title },
        p.description ? createElement('p', null, p.description) : null,
        p.children,
        typeof p.footer === 'function' ? p.footer(() => undefined) : p.footer,
      ),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.qc = new QC({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const resolveData = async (key: string, input?: unknown): Promise<unknown> => {
    switch (key) {
      case 'org.get':
        return testState.org;
      case 'booksRegime.effective':
        if (testState.booksEffectiveDeferred) {
          return testState.booksEffectiveDeferred();
        }
        return testState.booksEffective;
      case 'org.taxProfile':
        if (testState.taxProfileError) {
          throw testState.taxProfileError;
        }
        return testState.taxProfile;
      case 'financeFxRevaluation.get':
        if (input && typeof input === 'object') {
          testState.fxRequests.push(input as Record<string, unknown>);
        }
        return testState.fxData;
      case 'journal.list':
        return testState.journal;
      default:
        return null;
    }
  };
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => {
            const joined = path.join('.');
            return {
              queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
              queryFn: () => resolveData(joined, opts?.input),
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts?: object) => ({ mutationFn: () => Promise.reject(new Error('not mutated')), ...opts });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: testState.qc,
    errorMessage: String,
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { FxRevaluationCard } = await import('../src/components/fx-revaluation-card.tsx');

const DOC_1 = '0190a000-0000-7000-8000-000000000101';
const DOC_2 = '0190a000-0000-7000-8000-000000000102';
const DOC_3 = '0190a000-0000-7000-8000-000000000103';
const DOC_4 = '0190a000-0000-7000-8000-000000000104';
const DOC_5 = '0190a000-0000-7000-8000-000000000105';
const PARTY_1 = '0190a000-0000-7000-8000-000000000201';
const PARTY_2 = '0190a000-0000-7000-8000-000000000202';
const ENTITY_A = '0190a000-0000-7000-8000-000000000301';
const ENTITY_B = '0190a000-0000-7000-8000-000000000302';

const VN_MULTI_CURRENCY_FX: FxRevaluation = {
  asOf: '2026-12-31',
  legalEntityId: ENTITY_A,
  regime: 'tt133',
  destination: 'tt133_413_net',
  bankName: 'Vietcombank',
  currencies: [
    { currency: 'USD', rate: '25000' },
    { currency: 'EUR', rate: '27000' },
  ],
  rows: [
    {
      source: 'invoice',
      side: 'asset',
      account: '131',
      documentId: DOC_1,
      partyId: PARTY_1,
      label: 'Global Buyer · INV 001',
      currency: 'USD',
      foreignBalance: '1500',
      bookVnd: '36000000',
      bookSource: 'invoice',
      rate: '25000',
      revaluedVnd: '37500000',
      difference: '1500000',
      outcome: 'gain',
      excluded: false,
    },
    {
      source: 'typed',
      side: 'asset',
      account: '1122',
      documentId: null,
      partyId: null,
      label: 'Vietcombank USD',
      currency: 'USD',
      foreignBalance: '500',
      bookVnd: '12200000',
      bookSource: 'typed',
      rate: '25000',
      revaluedVnd: '12500000',
      difference: '300000',
      outcome: 'gain',
      excluded: false,
    },
    {
      source: 'invoice',
      side: 'liability',
      account: '331',
      documentId: DOC_2,
      partyId: PARTY_2,
      label: 'US Vendor · BILL 009',
      currency: 'USD',
      foreignBalance: '1000',
      bookVnd: '24500000',
      bookSource: 'invoice',
      rate: '25000',
      revaluedVnd: '25000000',
      difference: '-500000',
      outcome: 'loss',
      excluded: false,
    },
    {
      source: 'invoice',
      side: 'asset',
      account: '131',
      documentId: DOC_3,
      partyId: PARTY_1,
      label: 'EU Client · INV 002',
      currency: 'EUR',
      foreignBalance: '400',
      bookVnd: '10400000',
      bookSource: 'invoice',
      rate: '27000',
      revaluedVnd: '10800000',
      difference: '400000',
      outcome: 'gain',
      excluded: false,
    },
    {
      source: 'invoice',
      side: 'liability',
      account: '331',
      documentId: DOC_4,
      partyId: PARTY_2,
      label: 'EU Supplier · BILL 010',
      currency: 'EUR',
      foreignBalance: '1000',
      bookVnd: '26500000',
      bookSource: 'invoice',
      rate: '27000',
      revaluedVnd: '27000000',
      difference: '-500000',
      outcome: 'loss',
      excluded: false,
    },
    // Excluded doubtful receivable (must be excluded from exposure and sensitivity, retained in CSV details)
    {
      source: 'invoice',
      side: 'asset',
      account: '131',
      documentId: DOC_5,
      partyId: PARTY_1,
      label: 'Provisioned Debtor · INV 003',
      currency: 'USD',
      foreignBalance: '9000',
      bookVnd: '216000000',
      bookSource: 'invoice',
      rate: '25000',
      revaluedVnd: '225000000',
      difference: '9000000',
      outcome: 'gain',
      excluded: true,
    },
  ],
  byCurrency: [
    { currency: 'USD', gain: '1800000', loss: '500000', net: '1300000' },
    { currency: 'EUR', gain: '400000', loss: '500000', net: '-100000' },
  ],
  totals: { gain: '2200000', loss: '1000000', net: '1200000' },
  needsRate: 0,
  truncated: false,
  notRevalued: ['prepaid_to_suppliers', 'prepaid_expenses', 'advances_from_customers', 'deferred_revenue', 'provisioned_receivables'],
  provisional: true,
};

const GLOBAL_UK_GBP_FX: FxRevaluation = {
  asOf: '2026-03-31',
  legalEntityId: ENTITY_A,
  regime: 'uk_gaap',
  destination: 'intl_direct',
  bankName: 'Barclays',
  currencies: [
    { currency: 'USD', rate: '0.7912' },
    { currency: 'EUR', rate: '0.8545' },
  ],
  rows: [
    {
      source: 'invoice',
      side: 'asset',
      account: '1100',
      documentId: DOC_1,
      partyId: PARTY_1,
      label: 'US Customer · INV UK-101',
      currency: 'USD',
      foreignBalance: '1234.56',
      bookVnd: '960.10',
      bookSource: 'invoice',
      rate: '0.7912',
      revaluedVnd: '976.78',
      difference: '16.68',
      outcome: 'gain',
      excluded: false,
    },
    {
      source: 'invoice',
      side: 'liability',
      account: '2000',
      documentId: DOC_2,
      partyId: PARTY_2,
      label: 'EU Supplier · BILL UK-201',
      currency: 'EUR',
      foreignBalance: '800.40',
      bookVnd: '680.00',
      bookSource: 'invoice',
      rate: '0.8545',
      revaluedVnd: '683.94',
      difference: '-3.94',
      outcome: 'loss',
      excluded: false,
    },
  ],
  byCurrency: [
    { currency: 'USD', gain: '16.68', loss: '0', net: '16.68' },
    { currency: 'EUR', gain: '0', loss: '3.94', net: '-3.94' },
  ],
  totals: { gain: '16.68', loss: '3.94', net: '12.74' },
  needsRate: 0,
  truncated: false,
  notRevalued: ['prepaid_to_suppliers', 'prepaid_expenses', 'advances_from_customers', 'deferred_revenue'],
  provisional: true,
};

function makeCsvLabels(): FxRevaluationCsvLabels {
  return {
    sections: {
      exposureSummary: 'FX Exposure and Rate Sensitivity Summary',
      lineDetails: 'FX Revaluation Line Details',
    },
    summaryHeaders: {
      asOf: 'Reporting date',
      bookCurrency: 'Book currency',
      currency: 'Foreign currency',
      openAr: 'Open AR (foreign)',
      openAp: 'Open AP (foreign)',
      otherAssets: 'Other assets (foreign)',
      otherLiabilities: 'Other liabilities (foreign)',
      netPosition: 'Net position (foreign)',
      direction: 'Direction',
      carryingValue: 'Net carrying value',
      closingRate: 'Closing rate',
      unrealizedNet: 'Current unrealized net',
      shockMinus5: 'Shock -5% impact',
      shockMinus2: 'Shock -2% impact',
      shockPlus2: 'Shock +2% impact',
      shockPlus5: 'Shock +5% impact',
    },
    detailHeaders: {
      asOf: 'Reporting date',
      bank: 'Bank',
      regime: 'Accounting regime',
      source: 'Source',
      side: 'Side',
      account: 'Account',
      item: 'Item',
      currency: 'Currency',
      foreignBalance: 'Foreign balance',
      bookValue: 'Book value',
      closingRate: 'Closing rate',
      revaluedValue: 'Revalued value',
      difference: 'Difference',
      outcome: 'Result',
      excluded: 'Left out',
    },
    portfolioTotalLabel: 'Total portfolio',
    needsRateLabel: 'Needs rate',
    worksheetBadge: 'Worksheet, nothing posted',
    provisionalNotice: 'Provisional figures: the accountant has not confirmed the rule and the worksheet yet',
    truncatedNotice: 'There are more open invoices than the worksheet reads (500 on each side), so it is incomplete.',
    partialSensitivityNote: (currencies) => `Sensitivity totals exclude currencies waiting for a rate: ${currencies.join(', ')}.`,
    directionLabel: (dir) => (dir === 'long' ? 'Net long' : dir === 'short' ? 'Net short' : 'Balanced'),
    regimeLabel: (regime) => regime.toUpperCase(),
    sourceLabel: (source) => (source === 'invoice' ? 'Invoice' : 'Manual balance'),
    sideLabel: (side) => (side === 'asset' ? 'Asset' : 'Liability'),
    outcomeLabel: (row) => (row.excluded ? 'Left out' : row.outcome),
    booleanLabel: (flag) => (flag ? 'Yes' : 'No'),
  };
}

function collectLeafStrings(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, collectLeafStrings(v as Record<string, unknown>, path));
    } else if (typeof v === 'string') {
      out[path] = v;
    }
  }
  return out;
}

function extractPlaceholders(template: string): string[] {
  const matches = [...template.matchAll(/\{([a-zA-Z0-9_]+)(?:,|\})/g)].map((m) => m[1] as string);
  return [...new Set(matches)].sort();
}

function findNode(root: FakeDomNode, predicate: (node: FakeDomNode) => boolean): FakeDomNode | null {
  if (predicate(root)) return root;
  for (const child of root.childNodes) {
    if (child instanceof FakeDomNode) {
      const hit = findNode(child, predicate);
      if (hit) return hit;
    }
  }
  return null;
}

function renderCardSsr(options: {
  slug: string;
  locale: 'en' | 'vi';
  today: Date;
  legalEntityId?: string;
  org?: Record<string, unknown> | null;
  booksEffective?: Record<string, unknown> | null;
  taxProfile?: Record<string, unknown> | null;
  fxData?: FxRevaluation | null;
  orgCurrency?: string;
  fiscalYearEndMonth?: number;
}): string {
  testState.qc.clear();
  setActiveLocale(options.locale);
  testState.org = options.org ?? null;
  testState.booksEffective = options.booksEffective ?? null;
  testState.taxProfile = options.taxProfile ?? null;
  testState.fxData = options.fxData ?? null;
  testState.journal = [];

  if (options.org) {
    testState.qc.setQueryData(['org', 'get'], options.org, { updatedAt: 1000 });
  }
  if (options.booksEffective) {
    testState.qc.setQueryData(
      ['booksRegime', 'effective', options.legalEntityId ? { legalEntityId: options.legalEntityId } : {}],
      options.booksEffective,
      { updatedAt: 1000 },
    );
  }
  if (options.taxProfile) {
    testState.qc.setQueryData(['org', 'taxProfile'], options.taxProfile, { updatedAt: 1000 });
  }

  const effectiveFy = resolveFiscalYearEndMonth({
    orgMatchesSlug: options.org?.slug === options.slug,
    explicit: options.fiscalYearEndMonth,
    booksEffectiveMonth: options.booksEffective?.fiscalYearEndMonth as number | undefined,
    taxProfileMonth: options.taxProfile?.fiscalYearEndMonth as number | undefined,
    regime: options.booksEffective?.regime as FxRevaluation['regime'] | undefined,
  });
  const defaultAsOf = resolveFxDefaultDate(options.today, effectiveFy);
  if (options.fxData) {
    const input = {
      asOf: defaultAsOf,
      rates: [],
      items: [],
      excludedDocumentIds: [],
      ...(options.legalEntityId ? { legalEntityId: options.legalEntityId } : {}),
    };
    testState.qc.setQueryData(['financeFxRevaluation', 'get', input], options.fxData, { updatedAt: 1000 });
  }

  return renderToStaticMarkup(
    <QueryClientProvider client={testState.qc}>
      <I18nProvider>
        <OrgCurrencyProvider currency={options.orgCurrency ?? 'VND'}>
          <FxRevaluationCard
            slug={options.slug}
            legalEntityId={options.legalEntityId}
            ready
            today={options.today}
            fiscalYearEndMonth={options.fiscalYearEndMonth}
          />
        </OrgCurrencyProvider>
      </I18nProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  testState.qc.clear();
  testState.org = null;
  testState.booksEffective = null;
  testState.booksEffectiveDeferred = null;
  testState.taxProfile = null;
  testState.taxProfileError = null;
  testState.fxData = null;
  testState.fxRequests = [];
  testState.journal = [];
  setActiveLocale('en');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('fiscal-year-end default FX reporting date (#12741)', () => {
  it('resolves non-December FYE dates for UK (March 31), AU (June 30), leap-year Feb 29, and calendar Dec 31', () => {
    // UK FYE=3 (March 31)
    expect(resolveFxDefaultDate(new Date('2026-02-15T05:00:00Z'), 3)).toBe('2026-03-31');
    expect(resolveFxDefaultDate(new Date('2026-04-15T05:00:00Z'), 3)).toBe('2026-03-31');
    expect(resolveFxDefaultDate(new Date('2026-12-06T05:00:00Z'), 3)).toBe('2026-03-31');
    expect(resolveFxDefaultDate(new Date('2027-01-10T05:00:00Z'), 3)).toBe('2027-03-31');

    // Australia FYE=6 (June 30)
    expect(resolveFxDefaultDate(new Date('2026-05-10T05:00:00Z'), 6)).toBe('2026-06-30');
    expect(resolveFxDefaultDate(new Date('2026-12-06T05:00:00Z'), 6)).toBe('2026-06-30');

    // Leap year vs non-leap year February FYE=2
    expect(resolveFxDefaultDate(new Date('2028-01-15T05:00:00Z'), 2)).toBe('2028-02-29');
    expect(resolveFxDefaultDate(new Date('2027-01-15T05:00:00Z'), 2)).toBe('2027-02-28');

    // Calendar year default (VN & US/SG)
    expect(resolveFxDefaultDate(new Date('2026-12-06T05:00:00Z'), 12)).toBe('2026-12-31');
    expect(resolveFxDefaultDate(new Date('2026-06-30T05:00:00Z'), 12)).toBe('2025-12-31');

    // Out-of-range / invalid FYE falls back safely to December 31
    expect(resolveFxDefaultDate(new Date('2026-12-06T05:00:00Z'), 0)).toBe('2026-12-31');
    expect(resolveFxDefaultDate(new Date('2026-12-06T05:00:00Z'), 13)).toBe('2026-12-31');
    expect(resolveFxDefaultDate(new Date('2026-12-06T05:00:00Z'), Number.NaN)).toBe('2026-12-31');
  });

  it('prioritizes explicit > booksEffective > taxProfile > regime default and fails closed when org slug mismatches', () => {
    expect(
      resolveFiscalYearEndMonth({
        orgMatchesSlug: true,
        booksEffectiveMonth: 6,
        taxProfileMonth: 3,
        regime: 'uk_gaap',
      }),
    ).toBe(6);
    expect(
      resolveFiscalYearEndMonth({
        orgMatchesSlug: true,
        taxProfileMonth: 6,
        regime: 'ifrs_sme',
      }),
    ).toBe(6);
    expect(
      resolveFiscalYearEndMonth({
        orgMatchesSlug: true,
        regime: 'uk_gaap',
      }),
    ).toBe(3);
    expect(
      resolveFiscalYearEndMonth({
        orgMatchesSlug: false,
        explicit: 3,
        booksEffectiveMonth: 6,
        taxProfileMonth: 3,
        regime: 'uk_gaap',
      }),
    ).toBe(12);
  });
});

describe('exact decimal.js FX exposure summary and +/-2%, +/-5% rate sensitivity (#12741)', () => {
  it('computes VN VND base + USD (long) / EUR (short) exposure, excludes left-out rows, and reconciles portfolio shocks exactly', () => {
    const summary = computeFxExposureSummary(VN_MULTI_CURRENCY_FX, 'VND');
    expect(summary.bookCurrency).toBe('VND');
    expect(summary.bookMinorUnits).toBe(0);
    expect(summary.activeRowCount).toBe(5);
    expect(summary.excludedRowCount).toBe(1);
    expect(summary.ratedCurrencyCount).toBe(2);
    expect(summary.missingRateCurrencies).toEqual([]);

    // Sorted by largest gross carrying exposure first: USD (36M + 12.2M + 24.5M = 72.7M) > EUR (10.4M + 26.5M = 36.9M)
    expect(summary.currencies.map((c) => c.currency)).toEqual(['USD', 'EUR']);

    const usd = summary.currencies[0]!;
    // USD: AR 1500 + Bank 500 = 2000 asset, AP 1000 liability -> +1000 USD Net Long (excluded 9000 USD ignored)
    expect(usd.arForeign).toBe('1500');
    expect(usd.otherAssetForeign).toBe('500');
    expect(usd.apForeign).toBe('1000');
    expect(usd.netForeignPosition).toBe('1000');
    expect(usd.direction).toBe('long');
    expect(usd.netBookCarryingValue).toBe('23700000'); // (36M + 12.2M) - 24.5M
    expect(usd.currentUnrealizedNet).toBe('1300000'); // 1.5M + 0.3M - 0.5M
    // USD rate = 25,000 -> +1000 * 25,000 = 25,000,000 VND base revalued net
    // -5%: -1,250,000 | -2%: -500,000 | +2%: +500,000 | +5%: +1,250,000
    expect(usd.shocks).toEqual({
      minus5: '-1250000',
      minus2: '-500000',
      plus2: '500000',
      plus5: '1250000',
    });

    const eur = summary.currencies[1]!;
    // EUR: AR 400, AP 1000 -> -600 EUR Net Short
    expect(eur.arForeign).toBe('400');
    expect(eur.apForeign).toBe('1000');
    expect(eur.netForeignPosition).toBe('-600');
    expect(eur.direction).toBe('short');
    expect(eur.netBookCarryingValue).toBe('-16100000'); // 10.4M - 26.5M
    expect(eur.currentUnrealizedNet).toBe('-100000');
    // EUR rate = 27,000 -> -600 * 27,000 = -16,200,000 VND base revalued net
    // -5%: +810,000 | -2%: +324,000 | +2%: -324,000 | +5%: -810,000
    expect(eur.shocks).toEqual({
      minus5: '810000',
      minus2: '324000',
      plus2: '-324000',
      plus5: '-810000',
    });

    // Portfolio totals = exact sum of per-currency shocks
    expect(summary.portfolioNetBookCarryingValue).toBe('7600000'); // 23.7M - 16.1M
    expect(summary.portfolioCurrentUnrealizedNet).toBe('1200000');
    expect(summary.portfolioShocks).toEqual({
      minus5: '-440000', // -1,250,000 + 810,000
      minus2: '-176000', // -500,000 + 324,000
      plus2: '176000',   // 500,000 - 324,000
      plus5: '440000',   // 1,250,000 - 810,000
    });
  });

  it('computes fractional Global GBP and 3-decimal KWD sensitivity with zero float drift', () => {
    const gbp = computeFxExposureSummary(GLOBAL_UK_GBP_FX, 'GBP');
    expect(gbp.bookMinorUnits).toBe(2);
    expect(currencyMinorUnits('KWD')).toBe(3);
    expect(currencyMinorUnits('JPY')).toBe(0);

    const usd = gbp.currencies.find((c) => c.currency === 'USD')!;
    // 1234.56 * 0.7912 = 976.783872 -> +2%: 19.53567744 -> 19.54; +5%: 48.8391936 -> 48.84
    expect(usd.shocks).toEqual({
      minus5: '-48.84',
      minus2: '-19.54',
      plus2: '19.54',
      plus5: '48.84',
    });

    const eur = gbp.currencies.find((c) => c.currency === 'EUR')!;
    // -800.40 * 0.8545 = -683.9418 -> +2%: -13.678836 -> -13.68; +5%: -34.19709 -> -34.2
    expect(eur.shocks).toEqual({
      minus5: '34.2',
      minus2: '13.68',
      plus2: '-13.68',
      plus5: '-34.2',
    });

    expect(gbp.portfolioShocks).toEqual({
      minus5: '-14.64', // -48.84 + 34.20
      minus2: '-5.86',  // -19.54 + 13.68
      plus2: '5.86',
      plus5: '14.64',
    });

    // 3-decimal KWD precision
    const kwdSummary = computeFxExposureSummary(
      {
        ...GLOBAL_UK_GBP_FX,
        currencies: [{ currency: 'USD', rate: '0.3075' }],
        rows: [
          {
            source: 'invoice',
            side: 'asset',
            account: '1100',
            documentId: DOC_1,
            partyId: PARTY_1,
            label: 'US Invoice',
            currency: 'USD',
            foreignBalance: '100',
            bookVnd: '30.500',
            bookSource: 'invoice',
            rate: '0.3075',
            revaluedVnd: '30.750',
            difference: '0.250',
            outcome: 'gain',
            excluded: false,
          },
        ],
      },
      'KWD',
    );
    // 100 * 0.3075 * 0.05 = 1.5375 -> ROUND_HALF_UP to 3 decimals = 1.538
    expect(kwdSummary.currencies[0]!.shocks?.plus5).toBe('1.538');
  });

  it('handles naturally hedged (balanced) currencies and missing/partial rates safely without leaking rates across rows', () => {
    const hedged: FxRevaluation = {
      ...VN_MULTI_CURRENCY_FX,
      currencies: [
        { currency: 'USD', rate: '25000' },
        { currency: 'EUR', rate: null },
      ],
      rows: [
        {
          source: 'invoice',
          side: 'asset',
          account: '131',
          documentId: DOC_1,
          partyId: PARTY_1,
          label: 'AR USD',
          currency: 'USD',
          foreignBalance: '500',
          bookVnd: '12000000',
          bookSource: 'invoice',
          rate: '25000',
          revaluedVnd: '12500000',
          difference: '500000',
          outcome: 'gain',
          excluded: false,
        },
        {
          source: 'invoice',
          side: 'liability',
          account: '331',
          documentId: DOC_2,
          partyId: PARTY_2,
          label: 'AP USD',
          currency: 'USD',
          foreignBalance: '500',
          bookVnd: '12000000',
          bookSource: 'invoice',
          rate: '25000',
          revaluedVnd: '12500000',
          difference: '-500000',
          outcome: 'loss',
          excluded: false,
        },
        // EUR has row 1 rated and row 2 unrated with header rate null -> must NOT leak row 1's rate onto row 2!
        {
          source: 'invoice',
          side: 'asset',
          account: '131',
          documentId: DOC_3,
          partyId: PARTY_1,
          label: 'AR EUR 1',
          currency: 'EUR',
          foreignBalance: '100',
          bookVnd: '2600000',
          bookSource: 'invoice',
          rate: '27000',
          revaluedVnd: '2700000',
          difference: '100000',
          outcome: 'gain',
          excluded: false,
        },
        {
          source: 'invoice',
          side: 'liability',
          account: '331',
          documentId: DOC_4,
          partyId: PARTY_2,
          label: 'AP EUR 2',
          currency: 'EUR',
          foreignBalance: '200',
          bookVnd: '5200000',
          bookSource: 'invoice',
          rate: null,
          revaluedVnd: null,
          difference: null,
          outcome: 'needs_rate',
          excluded: false,
        },
      ],
    };
    const summary = computeFxExposureSummary(hedged, 'VND');
    const usd = summary.currencies.find((c) => c.currency === 'USD')!;
    expect(usd.direction).toBe('balanced');
    expect(usd.netForeignPosition).toBe('0');
    expect(usd.shocks).toEqual({ minus5: '0', minus2: '0', plus2: '0', plus5: '0' });

    const eur = summary.currencies.find((c) => c.currency === 'EUR')!;
    expect(eur.rateReady).toBe(false);
    expect(eur.appliedRate).toBeNull();
    expect(eur.shocks).toBeNull();
    expect(summary.missingRateCurrencies).toEqual(['EUR']);
    expect(summary.ratedCurrencyCount).toBe(1);

    // Row rate overriding header rate sets appliedRate to the actual row rate; distinct rates across rows sets appliedRate to null
    const overridden = computeFxExposureSummary(
      {
        ...VN_MULTI_CURRENCY_FX,
        currencies: [{ currency: 'USD', rate: '25000' }],
        rows: [
          { ...VN_MULTI_CURRENCY_FX.rows[0]!, rate: '25500' },
          { ...VN_MULTI_CURRENCY_FX.rows[2]!, rate: '25500' },
        ],
      },
      'VND',
    );
    expect(overridden.currencies[0]!.appliedRate).toBe('25500');

    const mixedRates = computeFxExposureSummary(
      {
        ...VN_MULTI_CURRENCY_FX,
        currencies: [{ currency: 'USD', rate: '25000' }],
        rows: [
          { ...VN_MULTI_CURRENCY_FX.rows[0]!, rate: '25000' },
          { ...VN_MULTI_CURRENCY_FX.rows[2]!, rate: '25500' },
        ],
      },
      'VND',
    );
    expect(mixedRates.currencies[0]!.rateReady).toBe(true);
    expect(mixedRates.currencies[0]!.appliedRate).toBeNull();

    // A non-null currency header rate must NEVER mask an individual unrated row (rate: null / needs_rate)
    const maskedUnrated = computeFxExposureSummary(
      {
        ...VN_MULTI_CURRENCY_FX,
        currencies: [{ currency: 'USD', rate: '25000' }],
        rows: [
          { ...VN_MULTI_CURRENCY_FX.rows[0]!, rate: '25000' },
          { ...VN_MULTI_CURRENCY_FX.rows[2]!, rate: null, revaluedVnd: null, difference: null, outcome: 'needs_rate' },
        ],
      },
      'VND',
    );
    expect(maskedUnrated.currencies[0]!.rateReady).toBe(false);
    expect(maskedUnrated.currencies[0]!.shocks).toBeNull();
    expect(maskedUnrated.missingRateCurrencies).toEqual(['USD']);
  });
});

describe('formula-safe FX Revaluation CSV export (#12741)', () => {
  it('neutralizes leading =, +, -, @, tab, CR, LF, whitespace, and invisible Unicode control/zero-width/format chars', () => {
    const vectors = [
      '=SUM(A1:A5)',
      '+cmd|"/C calc"!A0',
      '-1+1',
      '@HYPERLINK("https://evil.example","click")',
      '\t=1+1',
      '\r=1+1',
      '\n=1+1',
      '   =IMPORTXML("https://evil.example","//a")',
      '\u200B=1+1',
      '\uFEFF+cmd|test',
      '\u200D@SUM(1,2)',
      '\u00AD-2+3',
      '\u3164=HYPERLINK("https://evil.example")',
      '\u0007\u2060=1+1',
    ];
    for (const payload of vectors) {
      const neutralized = neutralizeFxCsvFormula(payload);
      expect(neutralized.startsWith("'")).toBe(true);
      expect(escapeFxCsvCell(payload).startsWith(`"'`)).toBe(true);
    }

    // Plain text stays untouched (still RFC 4180 quoted)
    expect(neutralizeFxCsvFormula('Vietcombank USD')).toBe('Vietcombank USD');
    expect(escapeFxCsvCell('Acme "Quote" Co')).toBe('"Acme ""Quote"" Co"');

    // Pure numeric decimal cells stay unquoted numeric; non-numeric formula-like payloads get neutralized
    expect(formatFxDecimalCell('-1250000')).toBe('-1250000');
    expect(formatFxDecimalCell('14.37')).toBe('14.37');
    expect(formatFxDecimalCell('+500')).toBe(`"'+500"`);
    expect(formatFxDecimalCell('-1+1')).toBe(`"'-1+1"`);
  });

  it('builds a UTF-8 BOM RFC 4180 CRLF CSV containing exposure summary, portfolio shocks, and neutralized line details', () => {
    const poisoned: FxRevaluation = {
      ...VN_MULTI_CURRENCY_FX,
      bankName: '=CMD|" /C calc"!A0',
      rows: VN_MULTI_CURRENCY_FX.rows.map((row, idx) =>
        idx === 0 ? { ...row, label: '\u200B=HYPERLINK("https://evil.example","Acme")' } : row,
      ),
    };
    const csv = buildFxRevaluationCsv(poisoned, {
      bookCurrency: 'VND',
      labels: makeCsvLabels(),
    });
    expect(csv.startsWith(FX_CSV_UTF8_BOM)).toBe(true);
    expect(csv.endsWith('\r\n')).toBe(true);
    expect(csv).toContain('"Worksheet, nothing posted"');
    expect(csv).toContain('"Provisional figures: the accountant has not confirmed the rule and the worksheet yet"');
    expect(csv).toContain('"FX Exposure and Rate Sensitivity Summary"');
    expect(csv).toContain('"FX Revaluation Line Details"');
    expect(csv).toContain('"Total portfolio"');
    expect(csv).toContain('-1250000,-500000,500000,1250000');
    expect(csv).toContain('-440000,-176000,176000,440000');
    // Formula payloads neutralized in both bank and item label
    expect(csv).toContain(`"'=CMD|"" /C calc""!A0"`);
    expect(csv).toContain(`"'\u200B=HYPERLINK(""https://evil.example"",""Acme"")"`);
    // Excluded row retained in details with audit flag "Yes"
    expect(csv).toContain('"Provisioned Debtor · INV 003"');
    expect(csv).toContain('"Left out","Yes"');

    // Truncated + partial-rate CSV embeds both the truncated warning and the missing-rate sensitivity note
    const partialTruncatedCsv = buildFxRevaluationCsv(
      {
        ...VN_MULTI_CURRENCY_FX,
        truncated: true,
        currencies: [
          { currency: 'USD', rate: '25000' },
          { currency: 'EUR', rate: null },
        ],
        rows: VN_MULTI_CURRENCY_FX.rows.map((r) =>
          r.currency === 'EUR' ? { ...r, rate: null, revaluedVnd: null, difference: null, outcome: 'needs_rate' } : r,
        ),
      },
      { bookCurrency: 'VND', labels: makeCsvLabels() },
    );
    expect(partialTruncatedCsv).toContain('"There are more open invoices than the worksheet reads (500 on each side), so it is incomplete."');
    expect(partialTruncatedCsv).toContain('"Sensitivity totals exclude currencies waiting for a rate: EUR."');
  });

  it('sanitizes filenames against traversal and invisible chars and triggers deferred blob revocation on download', () => {
    expect(
      fxRevaluationCsvFilename({
        orgSlug: '../ACME\u200B UK',
        asOf: '2026-03-31',
        partial: true,
      }),
    ).toBe('acme-uk-fx-revaluation-2026-03-31-partial.csv');

    const harness = createScopedDomHarness();
    harness.installScopedDom();
    try {
      const clickedAnchors: Array<{ href: string; download: string }> = [];
      const origCreate = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
        const el = origCreate(tag);
        if (tag === 'a') {
          (el as unknown as { click: () => void }).click = () => {
            clickedAnchors.push({
              href: (el as unknown as { href: string }).href,
              download: (el as unknown as { download: string }).download,
            });
          };
        }
        return el;
      });
      const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fx-test-1');
      const revokeUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
      vi.useFakeTimers();

      const ok = downloadFxRevaluationCsv('acme-uk-fx-revaluation-2026-03-31.csv', `${FX_CSV_UTF8_BOM}a,b\r\n`);
      expect(ok).toBe(true);
      expect(createUrl).toHaveBeenCalledTimes(1);
      expect(clickedAnchors).toEqual([
        { href: 'blob:fx-test-1', download: 'acme-uk-fx-revaluation-2026-03-31.csv' },
      ]);
      expect(revokeUrl).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1100);
      expect(revokeUrl).toHaveBeenCalledWith('blob:fx-test-1');
      vi.useRealTimers();
    } finally {
      void harness.teardownScopedDom();
    }
  });
});

describe('FxRevaluationCard UI, FYE defaults, tenant switch, WCAG 2.5.3, and i18n parity (#12741)', () => {
  it('defaults UK (FYE=3) to 31/03/2026, AU (FYE=6) to 30/06/2026, and VN (FYE=12) to 31/12/2026', () => {
    const today = new Date('2026-12-06T05:00:00Z');

    const ukHtml = renderCardSsr({
      slug: 'acme-uk',
      locale: 'en',
      today,
      legalEntityId: ENTITY_A,
      org: { slug: 'acme-uk', role: 'owner', baseCurrency: 'GBP', localizationPack: 'global' },
      booksEffective: { regime: 'uk_gaap', version: '2026.1', fiscalYearEndMonth: 3 },
      fxData: GLOBAL_UK_GBP_FX,
      orgCurrency: 'GBP',
    });
    expect(ukHtml).toMatch(/id="fx-date"[^>]*value="31\/03\/2026"/);
    expect(ukHtml).toContain('data-testid="fx-exposure-summary"');
    expect(ukHtml).toContain('data-testid="fx-exposure-card-USD"');
    expect(ukHtml).toContain('data-testid="fx-exposure-card-EUR"');
    expect(ukHtml).toContain('data-testid="fx-sensitivity-table"');
    expect(ukHtml).toContain('data-testid="fx-sensitivity-portfolio-row"');
    expect(ukHtml).toContain('data-testid="fx-export-csv"');
    expect(ukHtml).toContain('tabindex="0"');
    expect(ukHtml).toContain('role="region"');
    expect(ukHtml).toContain('tabular-nums');
    expect(ukHtml).toContain('min-h-11');
    // Zero coworker chat controls or DOS/An Nhan branding
    expect(ukHtml).not.toMatch(/Hỏi Ly|Ask Ly|An Nhân|An Nhan/i);

    const auHtml = renderCardSsr({
      slug: 'acme-au',
      locale: 'en',
      today,
      legalEntityId: ENTITY_A,
      org: { slug: 'acme-au', role: 'owner', baseCurrency: 'AUD', localizationPack: 'global' },
      taxProfile: { fiscalYearEndMonth: 6 },
      orgCurrency: 'AUD',
    });
    expect(auHtml).toMatch(/id="fx-date"[^>]*value="30\/06\/2026"/);

    const vnHtml = renderCardSsr({
      slug: 'viet-co',
      locale: 'vi',
      today,
      legalEntityId: ENTITY_A,
      org: { slug: 'viet-co', role: 'owner', baseCurrency: 'VND', localizationPack: 'vn' },
      taxProfile: { fiscalYearEndMonth: 12 },
      fxData: VN_MULTI_CURRENCY_FX,
      orgCurrency: 'VND',
    });
    expect(vnHtml).toMatch(/id="fx-date"[^>]*value="31\/12\/2026"/);
    expect(vnHtml).toContain('Thông tư 133 (Điều 52)');
    expect(vnHtml).toContain('Tóm tắt vị thế ngoại tệ');
    expect(vnHtml).toContain('Dự báo độ nhạy tỷ giá');
    expect(vnHtml).toContain('Dư mua ròng');
    expect(vnHtml).toContain('Dư bán ròng');
    expect(vnHtml).toContain('Xuất CSV');
  });

  it('satisfies WCAG 2.5.3 verbatim visible-text prefix on CSV export button in EN and VI (normal and truncated) and allows read-only viewer export while keeping voucher role-gated', () => {
    const checkWcagButton = (html: string, expectedVisible: string) => {
      const match = html.match(/<button[^>]*data-testid="fx-export-csv"[^>]*>([^<]+)<\/button>/);
      expect(match).not.toBeNull();
      const visible = match![1]!.trim();
      expect(visible).toBe(expectedVisible);
      const ariaMatch = match![0].match(/aria-label="([^"]+)"/);
      expect(ariaMatch).not.toBeNull();
      expect(ariaMatch![1]!.startsWith(visible)).toBe(true);
    };

    const enNormal = renderCardSsr({
      slug: 'acme-uk',
      locale: 'en',
      today: new Date('2026-12-06T05:00:00Z'),
      org: { slug: 'acme-uk', role: 'viewer', baseCurrency: 'GBP', localizationPack: 'global' },
      booksEffective: { regime: 'uk_gaap', version: '2026.1', fiscalYearEndMonth: 3 },
      fxData: GLOBAL_UK_GBP_FX,
      orgCurrency: 'GBP',
    });
    checkWcagButton(enNormal, 'Export CSV');
    // Viewer can export read-only worksheet CSV, but cannot propose a journal voucher
    expect(enNormal).not.toContain('data-testid="fx-propose-button"');

    const enTruncated = renderCardSsr({
      slug: 'acme-uk',
      locale: 'en',
      today: new Date('2026-12-06T05:00:00Z'),
      org: { slug: 'acme-uk', role: 'owner', baseCurrency: 'GBP', localizationPack: 'global' },
      booksEffective: { regime: 'uk_gaap', version: '2026.1', fiscalYearEndMonth: 3 },
      fxData: { ...GLOBAL_UK_GBP_FX, truncated: true },
      orgCurrency: 'GBP',
    });
    checkWcagButton(enTruncated, 'Export partial CSV');

    const viNormal = renderCardSsr({
      slug: 'viet-co',
      locale: 'vi',
      today: new Date('2026-12-06T05:00:00Z'),
      org: { slug: 'viet-co', role: 'owner', baseCurrency: 'VND', localizationPack: 'vn' },
      fxData: VN_MULTI_CURRENCY_FX,
      orgCurrency: 'VND',
    });
    checkWcagButton(viNormal, 'Xuất CSV');

    const viTruncated = renderCardSsr({
      slug: 'viet-co',
      locale: 'vi',
      today: new Date('2026-12-06T05:00:00Z'),
      org: { slug: 'viet-co', role: 'owner', baseCurrency: 'VND', localizationPack: 'vn' },
      fxData: { ...VN_MULTI_CURRENCY_FX, truncated: true },
      orgCurrency: 'VND',
    });
    checkWcagButton(viTruncated, 'Xuất CSV (chưa đủ)');
  });

  it('resets local state and fails closed across [slug, legalEntityId] tenant/entity switches', async () => {
    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const today = new Date('2026-12-06T05:00:00Z');

    try {
      // Mount Tenant A (UK FYE=3)
      testState.org = { slug: 'acme-uk', role: 'owner', baseCurrency: 'GBP', localizationPack: 'global' };
      testState.booksEffective = { regime: 'uk_gaap', version: '2026.1', fiscalYearEndMonth: 3 };
      testState.taxProfile = { fiscalYearEndMonth: 3 };
      testState.fxData = GLOBAL_UK_GBP_FX;
      testState.qc.setQueryData(['org', 'get'], testState.org, { updatedAt: 1000 });
      testState.qc.setQueryData(['booksRegime', 'effective', { legalEntityId: ENTITY_A }], testState.booksEffective, { updatedAt: 1000 });
      testState.qc.setQueryData(['org', 'taxProfile'], testState.taxProfile, { updatedAt: 1000 });
      testState.qc.setQueryData(
        ['financeFxRevaluation', 'get', { asOf: '2026-03-31', rates: [], items: [], excludedDocumentIds: [], legalEntityId: ENTITY_A }],
        GLOBAL_UK_GBP_FX,
        { updatedAt: 1000 },
      );

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <OrgCurrencyProvider currency="GBP">
                <FxRevaluationCard slug="acme-uk" legalEntityId={ENTITY_A} ready today={today} />
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      const rootNode = container as unknown as FakeDomNode;
      const dateInputA = findNode(rootNode, (n) => n.getAttribute('id') === 'fx-date');
      expect(dateInputA?.value).toBe('31/03/2026');
      expect(findNode(rootNode, (n) => n.getAttribute('data-testid') === 'fx-exposure-summary')).not.toBeNull();

      // Trigger CSV export on Tenant A and verify live status announces exported rows
      const exportedFiles: string[] = [];
      const origCreate = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
        const el = origCreate(tag);
        if (tag === 'a') {
          (el as unknown as { click: () => void }).click = () => {
            exportedFiles.push((el as unknown as { download: string }).download);
          };
        }
        return el;
      });
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fx-tenant-a');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

      const exportBtn = findNode(rootNode, (n) => n.getAttribute('data-testid') === 'fx-export-csv');
      expect(exportBtn).not.toBeNull();
      await act(async () => {
        exportBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      expect(exportedFiles).toEqual(['acme-uk-fx-revaluation-2026-03-31.csv']);
      const liveStatusA = findNode(rootNode, (n) => n.getAttribute('data-testid') === 'fx-live-status');
      expect(liveStatusA?.textContent).toContain('2');

      // Switch to Tenant B ('viet-co') while org.get cache STILL holds stale 'acme-uk' -> MUST FAIL CLOSED!
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <OrgCurrencyProvider currency="VND">
                <FxRevaluationCard slug="viet-co" legalEntityId={ENTITY_B} ready today={today} />
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      expect(findNode(rootNode, (n) => n.getAttribute('data-testid') === 'fx-exposure-summary')).toBeNull();
      expect(findNode(rootNode, (n) => n.getAttribute('data-testid') === 'fx-sensitivity-table')).toBeNull();
      expect(findNode(rootNode, (n) => n.getAttribute('data-testid') === 'fx-export-csv')).toBeNull();
      const liveStatusFailClosed = findNode(rootNode, (n) => n.getAttribute('data-testid') === 'fx-live-status');
      expect(liveStatusFailClosed?.textContent).toBe('');
      const dateInputFailClosed = findNode(rootNode, (n) => n.getAttribute('id') === 'fx-date');
      expect(dateInputFailClosed?.value).toBe('31/12/2026');

      // Once Tenant B org.get matches 'viet-co' (VN org), even if stale Global booksEffective (FYE=3) remains in cache,
      // VN org ignores stale booksEffective and renders cleanly with Dec 31 default!
      testState.qc.setQueryData(
        ['booksRegime', 'effective', { legalEntityId: ENTITY_B }],
        { regime: 'uk_gaap', version: '2026.1', fiscalYearEndMonth: 3 },
        { updatedAt: 1500 },
      );
      testState.org = { slug: 'viet-co', role: 'owner', baseCurrency: 'VND', localizationPack: 'vn' };
      testState.taxProfile = { fiscalYearEndMonth: 12 };
      testState.fxData = VN_MULTI_CURRENCY_FX;
      testState.qc.setQueryData(['org', 'get'], testState.org, { updatedAt: 2000 });
      testState.qc.setQueryData(['org', 'taxProfile'], testState.taxProfile, { updatedAt: 2000 });
      testState.qc.setQueryData(
        ['financeFxRevaluation', 'get', { asOf: '2026-12-31', rates: [], items: [], excludedDocumentIds: [], legalEntityId: ENTITY_B }],
        VN_MULTI_CURRENCY_FX,
        { updatedAt: 2000 },
      );

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <OrgCurrencyProvider currency="VND">
                <FxRevaluationCard slug="viet-co" legalEntityId={ENTITY_B} ready today={today} />
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      expect(findNode(rootNode, (n) => n.getAttribute('data-testid') === 'fx-exposure-summary')).not.toBeNull();
      expect(findNode(rootNode, (n) => n.getAttribute('data-testid') === 'fx-sensitivity-table')).not.toBeNull();
      const dateInputB = findNode(rootNode, (n) => n.getAttribute('id') === 'fx-date');
      expect(dateInputB?.value).toBe('31/12/2026');
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }
  });

  it('waits for async FYE resolution before issuing financeFxRevaluation.get (zero Dec 31 request) and surfaces FYE fetch failure', async () => {
    const harness = createScopedDomHarness();
    harness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const today = new Date('2026-12-06T05:00:00Z');

    try {
      let resolveBooks!: (value: Record<string, unknown>) => void;
      testState.booksEffectiveDeferred = () =>
        new Promise((resolve) => {
          resolveBooks = resolve;
        });
      testState.org = { slug: 'acme-uk', role: 'owner', baseCurrency: 'GBP', localizationPack: 'global' };
      testState.taxProfile = { fiscalYearEndMonth: 3 };
      testState.fxData = GLOBAL_UK_GBP_FX;
      // Seed org.get immediately, leave booksEffective pending
      testState.qc.setQueryData(['org', 'get'], testState.org, { updatedAt: 1000 });

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <OrgCurrencyProvider currency="GBP">
                <FxRevaluationCard slug="acme-uk" legalEntityId={ENTITY_A} ready today={today} />
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      // While booksEffective is pending, ZERO premature 2026-12-31 FX request is sent!
      expect(testState.fxRequests).toEqual([]);

      // Now resolve booksEffective with UK FYE=3
      await act(async () => {
        resolveBooks({ regime: 'uk_gaap', version: '2026.1', fiscalYearEndMonth: 3 });
        await Promise.resolve();
        await Promise.resolve();
      });

      // Wait a microtask tick for TanStack Query to settle and issue financeFxRevaluation.get
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });

      expect(testState.fxRequests.length).toBeGreaterThanOrEqual(1);
      expect(testState.fxRequests.every((req) => req.asOf === '2026-03-31')).toBe(true);
      const rootNode = container as unknown as FakeDomNode;
      const dateInput = findNode(rootNode, (n) => n.getAttribute('id') === 'fx-date');
      expect(dateInput?.value).toBe('31/03/2026');

      // Verify FYE query error shows inline warning instead of silently firing Dec 31
      testState.qc.clear();
      testState.fxRequests = [];
      testState.booksEffectiveDeferred = null;
      testState.org = { slug: 'vn-err', role: 'owner', baseCurrency: 'VND', localizationPack: 'vn' };
      testState.taxProfileError = new Error('tax profile unavailable');
      testState.qc.setQueryData(['org', 'get'], testState.org, { updatedAt: 3000 });

      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.qc}>
            <I18nProvider>
              <OrgCurrencyProvider currency="VND">
                <FxRevaluationCard slug="vn-err" legalEntityId={ENTITY_B} ready today={today} />
              </OrgCurrencyProvider>
            </I18nProvider>
          </QueryClientProvider>,
        );
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });

      expect(testState.fxRequests).toEqual([]);
      expect(findNode(rootNode, (n) => n.getAttribute('data-testid') === 'fx-fye-error')).not.toBeNull();

      // Typing a manual date clears the error and unlocks Work out WITHOUT firing a premature Dec 31 read
      const manualDateInput = findNode(rootNode, (n) => n.getAttribute('id') === 'fx-date');
      expect(manualDateInput).not.toBeNull();
      const fakeValueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
      await act(async () => {
        if (manualDateInput) {
          fakeValueSetter.call(manualDateInput, '31/03/2026');
          manualDateInput.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
        }
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(testState.fxRequests).toEqual([]);

      // Pressing Work out fires exactly one FX read with the manually chosen 2026-03-31 reporting date
      const workOutBtn = findNode(rootNode, (n) => n.getAttribute('data-testid') === 'fx-work-out');
      expect(workOutBtn).not.toBeNull();
      await act(async () => {
        workOutBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 10));
      });
      expect(testState.fxRequests).toHaveLength(1);
      expect(testState.fxRequests[0]!.asOf).toBe('2026-03-31');
    } finally {
      await act(async () => {
        root.unmount();
      });
      await harness.teardownScopedDom();
    }
  });

  it('maintains 1:1 EN/VI i18n key and placeholder parity for financeOverview.fx.{exposure,sensitivity,csv} with zero em dashes', () => {
    for (const section of ['exposure', 'sensitivity', 'csv'] as const) {
      const enLeaves = collectLeafStrings(
        (enMessages.financeOverview.fx as Record<string, unknown>)[section] as Record<string, unknown>,
      );
      const viLeaves = collectLeafStrings(
        (viMessages.financeOverview.fx as Record<string, unknown>)[section] as Record<string, unknown>,
      );
      expect(Object.keys(enLeaves).sort()).toEqual(Object.keys(viLeaves).sort());
      for (const [key, enVal] of Object.entries(enLeaves)) {
        const viVal = viLeaves[key]!;
        expect(extractPlaceholders(enVal)).toEqual(extractPlaceholders(viVal));
        expect(enVal).not.toContain('\u2014');
        expect(viVal).not.toContain('\u2014');
        expect(viVal.length).toBeLessThanOrEqual(140);
      }
    }
  });
});
