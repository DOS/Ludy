// SPDX-License-Identifier: AGPL-3.0-only
// Regression & parity tests for Wave 19-5 (#12644): Global Risk Control Hub & Continuous Exception
// Audit parity (us_gaap/uk_gaap/ifrs_sme), zero VN crossAudit RPC calls on Global orgs, VN zero
// regression, fail-closed orgMatchesSlug & [slug, legalEntityId] state reset, formula-safe UTF-8
// BOM RFC 4180 CRLF CSV export, WCAG 2.5.3 Label-in-Name in EN & VI, >=44px touch targets, 1:1
// EN/VI key & ICU placeholder parity, and 100% AI-off / Vy-only compliance.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
  type FinanceRiskControlSummary,
  type FinanceUnusualEntries,
  type InternationalAccountingRegime,
  type TaxRiskAuditOut,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import { VN_ONLY_SHELL_ROUTES, isShellItemHidden, type NavItem } from '../src/lib/apps.ts';
import {
  RISK_CONTROL_CSV_REVOKE_DELAY_MS,
  RISK_CONTROL_CSV_UTF8_BOM,
  buildRiskControlExceptionsCsv,
  countRiskControlCsvExceptions,
  escapeRiskControlCsvCell,
  formatRiskControlDecimalCell,
  neutralizeRiskControlCsvFormula,
  riskControlExceptionsCsvFilename,
  sanitizeRiskControlCsvFilename,
  type RiskControlCsvLabels,
} from '../src/lib/risk-control-csv.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ENTITY_A = '0195c000-0000-7000-8000-0000000000a1';
const ENTITY_B = '0195c000-0000-7000-8000-0000000000b2';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  legalEntityId: '0195c000-0000-7000-8000-0000000000a1',
  aiStatus: 'off' as 'off' | 'ready',
  org: null as {
    slug?: string;
    localizationPack?: string;
    baseCurrency?: string;
    countryCode?: string;
    role?: string;
  } | null,
  summary: null as FinanceRiskControlSummary | null,
  audit: null as TaxRiskAuditOut | null,
  unusual: null as FinanceUnusualEntries | null,
  unusualError: null as Error | null,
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
    children: ReactNode;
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
  useParams: () => ({ slug: 'acme-us' }),
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: state.legalEntityId }),
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: state.aiStatus }),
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
            queryKey: opts?.input ? [...path, opts.input] : path,
            queryFn: async () => {
              const joined = path.join('.');
              state.calledEndpoints.push(joined);
              if (joined === 'org.get') return state.org;
              if (joined === 'financeRiskControl.summary') return state.summary;
              if (joined === 'financeMonthEnd.crossAudit') return state.audit;
              if (joined === 'financeUnusualEntries.get') {
                if (state.unusualError) throw state.unusualError;
                return state.unusual;
              }
              return null;
            },
            retryOnMount: false,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    uploadFiles: vi.fn(),
  };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { RiskControlView } = await import('../src/routes/risk-control.tsx');

function makeGlobalSummary(overrides: Partial<FinanceRiskControlSummary> = {}): FinanceRiskControlSummary {
  return {
    legalEntityId: ENTITY_A,
    month: '2026-11',
    staleDays: 7,
    highValueThresholdVnd: '0',
    thresholdCitation: '',
    status: 'critical',
    severityCounts: { high: 1, medium: 1, low: 0 },
    totalFindings: 2,
    truncated: false,
    purchaseInvoicesTruncated: false,
    scannedPurchaseInvoices: 18,
    totalPurchaseInvoices: 18,
    staleProposalsTruncated: false,
    scannedStaleProposals: 1,
    totalStaleProposals: 1,
    duplicateInvoices: [
      {
        partyId: '0195c000-0000-7000-8000-000000000101',
        partyName: 'Northwind Cloud Inc',
        normalizedInvoiceNumber: 'INV20261101',
        invoiceNumberDisplay: 'INV-2026-1101',
        count: 2,
        totalAmount: '4250.50',
        hasMissingExchangeRate: false,
        documentIds: [
          '0195c000-0000-7000-8000-000000000201',
          '0195c000-0000-7000-8000-000000000202',
        ],
        latestInvoiceDate: '2026-11-18',
        severity: 'high',
      },
    ],
    highValueMissingTaxCode: [],
    stalePendingProposals: [
      {
        proposalId: '0195c000-0000-7000-8000-000000000301',
        command: 'finance.purchase.record',
        title: 'Approve Q4 software subscription invoice',
        createdAt: '2026-11-02T08:00:00.000Z',
        ageDays: 12,
        severity: 'medium',
      },
    ],
    ...overrides,
  };
}

function makeUnusualEntries(
  regime: InternationalAccountingRegime = 'us_gaap',
  overrides: Partial<FinanceUnusualEntries> = {},
): FinanceUnusualEntries {
  return {
    month: '2026-11',
    legalEntityId: ENTITY_A,
    regime,
    chartVersion: '1',
    thresholds: {
      amountFactor: 3,
      amountMinDiff: '500',
      madFactor: 5,
      historyMonths: 6,
      minHistory: 6,
      offDayMinAmount: '250',
    },
    historyFrom: '2026-05-01',
    empty: false,
    hits: [
      {
        rule: 'control_manual',
        entryId: '0195c000-0000-7000-8000-000000000401',
        entryDate: '2026-11-20',
        sourceKind: 'manual',
        description: 'Manual AP reclassification',
        amount: '3120.75',
        partyId: '0195c000-0000-7000-8000-000000000101',
        partyName: 'Northwind Cloud Inc',
        accountCode: '2000',
        accountName: 'Accounts Payable',
        groupAmount: null,
        usual: null,
        historyCount: null,
        ratio: null,
        direction: null,
        basis: null,
        day: null,
        control: 'payable',
        invoiceNumber: null,
        otherEntryId: null,
        otherEntryDate: null,
      },
      {
        rule: 'amount_outlier',
        entryId: '0195c000-0000-7000-8000-000000000402',
        entryDate: '2026-11-22',
        sourceKind: 'invoice',
        description: 'Annual hosting renewal',
        amount: '9600.00',
        partyId: '0195c000-0000-7000-8000-000000000102',
        partyName: 'Atlas Hosting LLC',
        accountCode: '6100',
        accountName: 'Software & Hosting',
        groupAmount: '9600.00',
        usual: '1200.00',
        historyCount: 8,
        ratio: '8.0',
        direction: 'high',
        basis: null,
        day: null,
        control: null,
        invoiceNumber: null,
        otherEntryId: null,
        otherEntryDate: null,
      },
    ],
    moreHits: 0,
    reviewed: 1,
    reviewedHits: [],
    ...overrides,
  };
}

const CLEAN_VN_AUDIT: TaxRiskAuditOut = {
  month: '2026-11',
  legalEntityId: ENTITY_A,
  regime: 'tt99',
  score: 95,
  riskBand: 'low_risk',
  counts: { high: 0, medium: 0, low: 0, hardBlockers: 0 },
  pairs: [
    { key: 'invoices_vat', status: 'clean', highestSeverity: null, findings: [] },
    { key: 'vat_ledger', status: 'clean', highestSeverity: null, findings: [] },
    { key: 'bank_cash_arap', status: 'clean', highestSeverity: null, findings: [] },
    { key: 'payroll_ledger', status: 'clean', highestSeverity: null, findings: [] },
    { key: 'stock_ledger', status: 'clean', highestSeverity: null, findings: [] },
    { key: 'cash_threshold_unusual', status: 'clean', highestSeverity: null, findings: [] },
    { key: 'cit_deductibility_provisional', status: 'clean', highestSeverity: null, findings: [] },
  ],
  findings: [],
};

function sampleCsvLabels(): RiskControlCsvLabels {
  return {
    headers: {
      period: 'Period',
      category: 'Category',
      severity: 'Severity',
      reference: 'Reference',
      date: 'Date',
      counterparty: 'Counterparty / Description',
      amount: 'Amount',
      currency: 'Currency',
      details: 'Details',
    },
    categories: {
      duplicateInvoice: 'Duplicate supplier invoice',
      missingTaxCode: 'High-value purchase missing tax code',
      staleProposal: 'Stale pending proposal',
      unusualEntry: 'Unusual posted entry',
      truncationNotice: 'Partial scan notice',
    },
    severities: { high: 'High', medium: 'Medium', low: 'Low' },
    unusualRules: {
      duplicate_invoice: 'Duplicate posted invoice',
      control_manual: 'Manual control-account entry',
      amount_outlier: 'Amount outlier',
      new_account: 'First-time account usage',
      off_day: 'Off-day manual posting',
    },
    duplicateDetail: (count, hasMissingFx) =>
      hasMissingFx ? `${count} invoices (missing FX)` : `${count} invoices`,
    missingTaxCodeDetail: ({ missingExchangeRate, bookEquivalent, bookCurrency, docCurrency }) =>
      missingExchangeRate
        ? `${docCurrency} missing ${bookCurrency} rate`
        : bookEquivalent !== null
          ? `${bookCurrency} equiv: ${bookEquivalent}`
          : 'Missing tax code',
    staleProposalDetail: (days) => `Pending ${days} days`,
    unusualEntryDetail: (hit) => `Rule ${hit.rule}`,
    truncationInvoicesDetail: (scanned, total) => `Scanned ${scanned}/${total} invoices`,
    truncationProposalsDetail: (scanned, total) => `Shown ${scanned}/${total} proposals`,
    truncationUnusualDetail: (shown, total) => `Shown ${shown}/${total} unusual entries`,
  };
}

function collectKeyPaths(node: unknown, prefix = ''): string[] {
  if (typeof node === 'string') return [prefix];
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node as Record<string, unknown>)
    .flatMap(([k, v]) => collectKeyPaths(v, prefix ? `${prefix}.${k}` : k))
    .sort();
}

function collectPlaceholderMap(node: unknown, prefix = ''): Record<string, string[]> {
  if (typeof node === 'string') {
    const vars = [...node.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
    return { [prefix]: [...new Set(vars)] };
  }
  if (!node || typeof node !== 'object') return {};
  const acc: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    Object.assign(acc, collectPlaceholderMap(v, prefix ? `${prefix}.${k}` : k));
  }
  return acc;
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#x27;', "'")
    .replaceAll('&#39;', "'");
}

function assertWcagLabelInName(html: string): void {
  const controlMatches = [...html.matchAll(/<(button|a)\b([^>]*)>([\s\S]*?)<\/\1>/gi)];
  for (const match of controlMatches) {
    const attrs = match[2] ?? '';
    const ariaMatch = /\baria-label="([^"]+)"/i.exec(attrs);
    if (!ariaMatch) continue;
    const ariaLabel = decodeHtmlEntities(ariaMatch[1] ?? '').trim();
    const visibleText = decodeHtmlEntities((match[3] ?? '').replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    if (!visibleText) continue;
    expect(ariaLabel.startsWith(visibleText)).toBe(true);
  }
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

function changeSelect(node: FakeDomNode, value: string): void {
  const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const reactProps = propsKey
    ? ((node as unknown as Record<string, unknown>)[propsKey] as {
        onChange?: (e: { target: { value: string }; currentTarget: { value: string } }) => void;
      })
    : undefined;
  if (reactProps?.onChange) {
    reactProps.onChange({ target: { value }, currentTarget: { value } });
    return;
  }
  (node as unknown as { value: string }).value = value;
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

beforeEach(() => {
  state.qc?.clear();
  state.legalEntityId = ENTITY_A;
  state.aiStatus = 'off';
  state.org = null;
  state.summary = null;
  state.audit = null;
  state.unusual = null;
  state.unusualError = null;
  state.calledEndpoints.length = 0;
});

describe('risk-control-csv.ts formula-safe UTF-8 BOM RFC 4180 export (#12644)', () => {
  it('neutralizes raw, whitespace-prefixed, control-prefixed, and invisible-Unicode-prefixed formulas', () => {
    expect(neutralizeRiskControlCsvFormula('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(neutralizeRiskControlCsvFormula('+cmd|\' /C calc\'!A0')).toBe("'+cmd|' /C calc'!A0");
    expect(neutralizeRiskControlCsvFormula('-2+3')).toBe("'-2+3");
    expect(neutralizeRiskControlCsvFormula('@SUM(1,2)')).toBe("'@SUM(1,2)");
    expect(neutralizeRiskControlCsvFormula('  =HYPERLINK("http://evil.example","x")')).toBe(
      '\'  =HYPERLINK("http://evil.example","x")',
    );
    expect(neutralizeRiskControlCsvFormula('\t=1+1')).toBe("'\t=1+1");
    expect(neutralizeRiskControlCsvFormula('\r\n+1+1')).toBe("'\r\n+1+1");
    expect(neutralizeRiskControlCsvFormula('\u200B=1+1')).toBe("'\u200B=1+1");
    expect(neutralizeRiskControlCsvFormula('\uFEFF\u200C@evil()')).toBe("'\uFEFF\u200C@evil()");
    expect(neutralizeRiskControlCsvFormula('\u0007-1+1')).toBe("'\u0007-1+1");
    expect(escapeRiskControlCsvCell('=1+1,"quoted"')).toBe('"\'=1+1,""quoted"""');
  });

  it('formats decimal.js amounts canonically and falls back to escaped cells on formula strings', () => {
    expect(formatRiskControlDecimalCell('4250.50')).toBe('4250.5');
    expect(formatRiskControlDecimalCell('-0.00')).toBe('0');
    expect(formatRiskControlDecimalCell('0.00')).toBe('0');
    expect(formatRiskControlDecimalCell('=SUM(1,2)')).toBe('"\'=SUM(1,2)"');
    expect(formatRiskControlDecimalCell('+123.45')).toBe('"\'+123.45"');
    expect(formatRiskControlDecimalCell('\u200B=1+1')).toBe('"\'\u200B=1+1"');
  });

  it('sanitizes filenames against path traversal, diacritics, and invisible characters', () => {
    expect(
      riskControlExceptionsCsvFilename({
        orgSlug: '../Công Ty\u200B ABC',
        month: '2026-11',
        isGlobalPack: true,
        partial: true,
      }),
    ).toBe('cong-ty-abc-risk-control-exceptions-global-2026-11-partial.csv');
    expect(
      riskControlExceptionsCsvFilename({
        orgSlug: 'vn-co',
        month: '2026-11',
        isGlobalPack: false,
      }),
    ).toBe('vn-co-risk-control-exceptions-vn-2026-11.csv');
    expect(sanitizeRiskControlCsvFilename('../../CON.csv')).toBe('_con.csv');
  });

  it('builds Global CSV (duplicates + stale proposals + unusual entries, zero missing-MST) and VN CSV (with missing-MST)', () => {
    const rawUuid = '550e8400-e29b-41d4-a716-446655440000';
    const summaryWithAll: FinanceRiskControlSummary = makeGlobalSummary({
      truncated: true,
      purchaseInvoicesTruncated: true,
      scannedPurchaseInvoices: 200,
      totalPurchaseInvoices: 245,
      duplicateInvoices: [
        {
          partyId: rawUuid,
          partyName: '=Evil Supplier, LLC',
          normalizedInvoiceNumber: 'INV1',
          invoiceNumberDisplay: '+INV-1',
          count: 2,
          totalAmount: '4250.50',
          hasMissingExchangeRate: false,
          documentIds: [rawUuid],
          latestInvoiceDate: '2026-11-18',
          severity: 'high',
        },
      ],
      highValueMissingTaxCode: [
        {
          documentId: rawUuid,
          partyId: rawUuid,
          partyName: '@Missing MST Vendor',
          invoiceNumber: 'MST-99',
          invoiceDate: '2026-11-15',
          total: '8000000',
          foreignTotal: null,
          currency: 'VND',
          totalVnd: '8000000',
          exchangeRate: null,
          missingExchangeRate: false,
          appliedThresholdVnd: '5000000',
          thresholdCitation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
          severity: 'high',
        },
      ],
    });
    const unusual = makeUnusualEntries('us_gaap', { moreHits: 4 });

    expect(
      countRiskControlCsvExceptions({
        summary: summaryWithAll,
        unusualEntries: unusual,
        isGlobalPack: true,
      }),
    ).toBe(4);
    expect(
      countRiskControlCsvExceptions({
        summary: summaryWithAll,
        unusualEntries: null,
        isGlobalPack: false,
      }),
    ).toBe(3);

    const globalCsv = buildRiskControlExceptionsCsv({
      summary: summaryWithAll,
      unusualEntries: unusual,
      bookCurrency: 'USD',
      isGlobalPack: true,
      labels: sampleCsvLabels(),
    });
    expect(globalCsv.startsWith(RISK_CONTROL_CSV_UTF8_BOM)).toBe(true);
    expect(globalCsv.endsWith('\r\n')).toBe(true);
    expect(globalCsv).not.toContain(rawUuid);
    expect(globalCsv).toContain('"\'=Evil Supplier, LLC"');
    expect(globalCsv).toContain('"\'+INV-1"');
    expect(globalCsv).toContain(',4250.5,"USD",');
    expect(globalCsv).toContain('Unusual posted entry');
    expect(globalCsv).toContain(',3120.75,"USD",');
    expect(globalCsv).toContain('purchase_invoices_truncated');
    expect(globalCsv).toContain('unusual_entries_truncated');
    expect(globalCsv).not.toContain('High-value purchase missing tax code');
    expect(globalCsv).not.toContain('MST-99');

    const vnCsv = buildRiskControlExceptionsCsv({
      summary: summaryWithAll,
      unusualEntries: null,
      bookCurrency: 'VND',
      isGlobalPack: false,
      labels: sampleCsvLabels(),
    });
    expect(vnCsv.startsWith(RISK_CONTROL_CSV_UTF8_BOM)).toBe(true);
    expect(vnCsv).toContain('High-value purchase missing tax code');
    expect(vnCsv).toContain('"\'@Missing MST Vendor"');
    expect(vnCsv).toContain(',8000000,"VND",');
  });
});

describe('RiskControlView Global route reachability & nav exposure (#12644)', () => {
  it('exposes /$slug/accounting/risk-control in Global shell nav, sidebar, and router without VnOnlyRouteGuard', () => {
    expect(VN_ONLY_SHELL_ROUTES.has('/$slug/accounting/risk-control')).toBe(false);
    const riskControlNavItem = {
      to: '/$slug/accounting/risk-control' as NavItem['to'],
      label: 'riskControl',
      module: 'finance',
    } as NavItem;
    expect(
      isShellItemHidden(riskControlNavItem, {
        manager: true,
        hrMember: true,
        showAiConnections: true,
        isGlobalPack: true,
      }),
    ).toBe(false);

    const routerSrc = readFileSync(resolve(import.meta.dirname, '../src/router.tsx'), 'utf8');
    const routeBlock = /const riskControlRoute = createRoute\(\{[\s\S]*?\}\);/.exec(routerSrc)?.[0] ?? '';
    expect(routeBlock).toContain("path: 'accounting/risk-control'");
    expect(routeBlock).toContain('component: RiskControlPage');
    expect(routeBlock).not.toContain('VnOnlyRouteGuard');

    const navSrc = readFileSync(resolve(import.meta.dirname, '../src/components/app-nav.tsx'), 'utf8');
    const riskControlEntryLine = navSrc
      .split('\n')
      .find((line) => line.includes("testId: 'sidebar-finance-books-risk-control'"));
    expect(riskControlEntryLine).toBeTruthy();
    const entryIndex = navSrc.indexOf(riskControlEntryLine!);
    const surrounding = navSrc.slice(Math.max(0, entryIndex - 160), entryIndex);
    expect(surrounding).not.toContain('!isGlobalPack');
  });
});

describe('RiskControlView i18n parity & hygiene (#12644)', () => {
  it('maintains 1:1 EN/VI key & ICU placeholder parity and zero em dashes under riskControl.*', () => {
    expect(collectKeyPaths(viMessages.riskControl)).toEqual(collectKeyPaths(en.riskControl));
    expect(collectPlaceholderMap(viMessages.riskControl)).toEqual(
      collectPlaceholderMap(en.riskControl),
    );
    expect(JSON.stringify(en.riskControl)).not.toContain('\u2014');
    expect(JSON.stringify(viMessages.riskControl)).not.toContain('\u2014');
  });
});

describe('RiskControlView Global parity, VN zero-regression, fail-closed slug guard & DOM lifecycle (#12644)', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;

  beforeEach(() => {
    harness = createScopedDomHarness();
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('renders clean Global hub across us_gaap (USD), uk_gaap (GBP), and ifrs_sme (EUR) in EN & VI with zero VN leaks and WCAG 2.5.3 compliance', async () => {
    const cases: Array<{ regime: InternationalAccountingRegime; label: string; currency: string; slug: string }> = [
      { regime: 'us_gaap', label: 'US GAAP', currency: 'USD', slug: 'acme-us' },
      { regime: 'uk_gaap', label: 'UK GAAP', currency: 'GBP', slug: 'acme-uk' },
      { regime: 'ifrs_sme', label: 'IFRS for SMEs', currency: 'EUR', slug: 'acme-eu' },
    ];

    for (const c of cases) {
      for (const locale of ['en', 'vi'] as const) {
        state.qc.clear();
        state.calledEndpoints.length = 0;
        state.org = {
          slug: c.slug,
          localizationPack: 'global',
          baseCurrency: c.currency,
          role: 'owner',
        };
        state.summary = makeGlobalSummary();
        state.unusual = makeUnusualEntries(c.regime);

        const container = document.createElement('div') as unknown as FakeDomNode;
        document.body.appendChild(container as unknown as Node);
        const root = createRoot(container as unknown as Element);
        harness.setMountedRoot(root);

        await act(async () => {
          root.render(
            <QueryClientProvider client={state.qc}>
              <OrgCurrencyProvider currency={c.currency}>
                <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
                  <RiskControlView slug={c.slug} />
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

        // Zero VN-only crossAudit RPC calls on Global orgs
        expect(state.calledEndpoints).not.toContain('financeMonthEnd.crossAudit');
        expect(state.calledEndpoints).toContain('financeRiskControl.summary');
        expect(state.calledEndpoints).toContain('financeUnusualEntries.get');

        // Verify SSR markup with seeded cache for complete HTML assertions + WCAG 2.5.3 check
        const html = renderToStaticMarkup(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency={c.currency}>
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
                <RiskControlView slug={c.slug} />
              </IntlProvider>
            </OrgCurrencyProvider>
          </QueryClientProvider>,
        );

        expect(html).toContain('data-testid="risk-control-stat-strip"');
        expect(html).toContain('data-testid="risk-control-export-csv"');
        expect(html).toContain('data-testid="risk-control-duplicates-card"');
        expect(html).toContain('data-testid="risk-control-stale-proposals-card"');
        expect(html).toContain('data-testid="risk-control-unusual-entries-card"');
        expect(html).toContain('data-testid="risk-control-unusual-entries-table"');
        expect(html).toContain(c.label);
        expect(html).toContain('Northwind Cloud Inc');
        expect(html).toContain('Approve Q4 software subscription invoice');
        expect(html).toContain(`/${c.slug}/documents`);
        expect(html).toContain(`/${c.slug}/inbox?status=pending`);
        expect(html).toContain(`/${c.slug}/journal?from=2026-11-20&amp;to=2026-11-20#entry-0195c000-0000-7000-8000-000000000401`);

        // Zero VN-only panels or statutory leakage
        expect(html).not.toContain('data-testid="supplier-risk-panel"');
        expect(html).not.toContain('data-testid="risk-control-missing-mst-card"');
        expect(html).not.toContain('data-testid="risk-control-cross-audit-card"');
        expect(html).not.toContain('data-testid="risk-control-threshold-citation"');
        expect(html).not.toMatch(/Decree\s*181|Nghị định\s*181|181\/2025|Decree\s*441|441\/2026|TT\s*96|TT96|5\.000\.000|5,000,000|VND|GDT|mã số thuế|\bMST\b/i);

        // AI-off works 100% cleanly; zero "Hỏi Ly" / coworker chat controls
        expect(html).not.toContain('data-testid="risk-control-ask-vy"');
        expect(html).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);

        // WCAG 2.5.3 Label-in-Name verbatim visible-text prefix on every button/link with aria-label
        assertWcagLabelInName(html);

        // >=44px touch targets & focus-visible rings
        expect(html).toContain('min-h-11');
        expect(html).toContain('focus-visible:ring-2');

        await act(async () => {
          root.unmount();
        });
        harness.setMountedRoot(null);
        container.parentNode?.removeChild(container);
      }
    }
  });

  it('preserves 100% VN panels & crossAudit RPC on VN orgs without calling Global unusualEntries query', async () => {
    state.org = {
      slug: 'vn-co',
      localizationPack: 'vn',
      baseCurrency: 'VND',
      role: 'owner',
    };
    state.summary = makeGlobalSummary({
      highValueThresholdVnd: '5000000',
      thresholdCitation: RISK_CONTROL_CURRENT_THRESHOLD_CITATION,
    });
    state.audit = CLEAN_VN_AUDIT;

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="VND">
            <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
              <RiskControlView slug="vn-co" />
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

    expect(state.calledEndpoints).toContain('financeRiskControl.summary');
    expect(state.calledEndpoints).toContain('financeMonthEnd.crossAudit');
    expect(state.calledEndpoints).not.toContain('financeUnusualEntries.get');

    const html = renderToStaticMarkup(
      <QueryClientProvider client={state.qc}>
        <OrgCurrencyProvider currency="VND">
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <RiskControlView slug="vn-co" />
          </IntlProvider>
        </OrgCurrencyProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="risk-control-missing-mst-card"');
    expect(html).toContain('data-testid="risk-control-cross-audit-card"');
    expect(html).toContain('data-testid="risk-control-export-csv"');
    expect(html).not.toContain('data-testid="risk-control-unusual-entries-card"');
    assertWcagLabelInName(html);
  });

  it('fails closed when cached org slug mismatches active route slug and resets period cleanly on [slug, legalEntityId] changes', async () => {
    state.org = {
      slug: 'vn-co',
      localizationPack: 'vn',
      baseCurrency: 'VND',
      role: 'owner',
    };
    state.summary = makeGlobalSummary();
    state.audit = CLEAN_VN_AUDIT;

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    // Mount on route slug "acme-us" while org.get returns stale "vn-co"
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="USD">
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <RiskControlView slug="acme-us" />
            </IntlProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(state.calledEndpoints).not.toContain('financeRiskControl.summary');
    expect(state.calledEndpoints).not.toContain('financeMonthEnd.crossAudit');
    expect(state.calledEndpoints).not.toContain('financeUnusualEntries.get');
    expect(container.querySelector('[data-testid="risk-control-scope-loading"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="risk-control-missing-mst-card"]')).toBeNull();
    expect(container.querySelector('[data-testid="risk-control-cross-audit-card"]')).toBeNull();
    const disabledExportBtn = container.querySelector('[data-testid="risk-control-export-csv"]');
    expect(disabledExportBtn?.getAttribute('disabled')).not.toBeNull();

    // Now resolve org.get for "acme-us" Global org, change period, and switch legalEntityId -> period must reset
    state.qc.clear();
    state.org = {
      slug: 'acme-us',
      localizationPack: 'global',
      baseCurrency: 'USD',
      role: 'owner',
    };
    state.unusual = makeUnusualEntries('us_gaap');

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="USD">
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <RiskControlView slug="acme-us" />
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

    const periodSelect = container.querySelector('[data-testid="risk-control-period-select"]') as unknown as FakeDomNode & {
      value?: string;
    };
    const defaultPeriod = periodSelect.value ?? '';
    const options = container.querySelectorAll('option');
    const alternatePeriod = options
      .map((opt) => opt.getAttribute('value') ?? '')
      .find((val) => val && val !== defaultPeriod);
    expect(alternatePeriod).toBeTruthy();

    await act(async () => {
      changeSelect(periodSelect, alternatePeriod!);
      await Promise.resolve();
    });
    expect(
      (container.querySelector('[data-testid="risk-control-period-select"]') as unknown as { value?: string })?.value,
    ).toBe(alternatePeriod);

    // Switch legalEntityId -> month resets back to defaultPeriod
    state.legalEntityId = ENTITY_B;
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="USD">
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <RiskControlView slug="acme-us" />
            </IntlProvider>
          </OrgCurrencyProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(
      (container.querySelector('[data-testid="risk-control-period-select"]') as unknown as { value?: string })?.value,
    ).toBe(defaultPeriod);
  });

  it('downloads formula-safe CSV on click and announces export status via aria-live region', async () => {
    state.org = {
      slug: 'acme-us',
      localizationPack: 'global',
      baseCurrency: 'USD',
      role: 'owner',
    };
    state.summary = makeGlobalSummary();
    state.unusual = makeUnusualEntries('us_gaap');

    vi.useFakeTimers();
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origCreateElement = document.createElement.bind(document);
    const capturedBlobs: Blob[] = [];
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const downloadedNames: string[] = [];
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(((tag: string) => {
      const node = origCreateElement(tag) as unknown as FakeDomNode & {
        download?: string;
        click?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        node.click = () => {
          downloadedNames.push(node.download ?? '');
        };
      }
      return node as unknown as HTMLElement;
    }) as typeof document.createElement);
    URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
      capturedBlobs.push(blob as Blob);
      const url = `blob:test-${createdUrls.length}`;
      createdUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((u: string) => {
      revokedUrls.push(u);
    });

    try {
      const container = document.createElement('div') as unknown as FakeDomNode;
      document.body.appendChild(container as unknown as Node);
      const root = createRoot(container as unknown as Element);
      harness.setMountedRoot(root);

      await act(async () => {
        root.render(
          <QueryClientProvider client={state.qc}>
            <OrgCurrencyProvider currency="USD">
              <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
                <RiskControlView slug="acme-us" />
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

      const exportBtn = container.querySelector('[data-testid="risk-control-export-csv"]')!;
      expect(exportBtn.getAttribute('disabled')).toBeNull();

      await act(async () => {
        clickNode(exportBtn);
        await Promise.resolve();
      });

      expect(downloadedNames).toEqual(['acme-us-risk-control-exceptions-global-2026-11.csv']);
      expect(capturedBlobs).toHaveLength(1);
      expect(revokedUrls).toEqual([]);
      vi.advanceTimersByTime(RISK_CONTROL_CSV_REVOKE_DELAY_MS);
      expect(revokedUrls).toEqual(['blob:test-0']);

      const rawBytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
      expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = new TextDecoder('utf-8', { ignoreBOM: true }).decode(rawBytes);
      expect(csvText.startsWith(RISK_CONTROL_CSV_UTF8_BOM)).toBe(true);
      expect(csvText).toContain('Northwind Cloud Inc');
      expect(csvText).toContain('4250.5');
      expect(csvText).toContain('3120.75');
      expect(csvText).not.toMatch(/Decree 181|5,000,000|MST/i);

      const liveStatus = container.querySelector('[data-testid="risk-control-live-status"]');
      expect(liveStatus?.textContent).toBe('High alert');
      const exportStatus = container.querySelector('[data-testid="risk-control-export-status"]');
      expect(exportStatus?.textContent).toContain('Exported 4 risk control exception(s)');
    } finally {
      createElementSpy.mockRestore();
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      vi.useRealTimers();
    }
  });

  it('never reports clean or enables incomplete CSV when unusualEntries fails on an ended month (#12644)', async () => {
    state.org = {
      slug: 'acme-us',
      localizationPack: 'global',
      baseCurrency: 'USD',
      role: 'owner',
    };
    state.summary = makeGlobalSummary({
      status: 'clean',
      severityCounts: { high: 0, medium: 0, low: 0 },
      totalFindings: 0,
      duplicateInvoices: [],
      stalePendingProposals: [],
    });
    state.unusualError = new Error('unusual scan unavailable');

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="USD">
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <RiskControlView slug="acme-us" />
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

    const statStrip = container.querySelector('[data-testid="risk-control-stat-strip"]');
    expect(statStrip?.textContent).not.toContain('Clean');
    expect(statStrip?.textContent).toContain('Load error');
    const liveStatus = container.querySelector('[data-testid="risk-control-live-status"]');
    expect(liveStatus?.textContent).not.toContain('Clean');
    const exportBtnClean = container.querySelector('[data-testid="risk-control-export-csv"]');
    expect(exportBtnClean?.getAttribute('disabled')).not.toBeNull();

    // Even when summary has findings, CSV export stays disabled while unusualEntries errored
    state.qc.clear();
    state.summary = makeGlobalSummary();
    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="USD">
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <RiskControlView slug="acme-us" />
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
    const exportBtnFindings = container.querySelector('[data-testid="risk-control-export-csv"]');
    expect(exportBtnFindings?.getAttribute('disabled')).not.toBeNull();
  });

  it('skips unusualEntries RPC on the current in-progress month and renders localized after-month-end state (#12644)', async () => {
    state.org = {
      slug: 'acme-us',
      localizationPack: 'global',
      baseCurrency: 'USD',
      role: 'owner',
    };
    state.summary = makeGlobalSummary();
    state.unusual = makeUnusualEntries('us_gaap');

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <OrgCurrencyProvider currency="USD">
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <RiskControlView slug="acme-us" />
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

    const periodSelect = container.querySelector('[data-testid="risk-control-period-select"]')!;
    const currentMonthOption = container.querySelectorAll('option')[0]?.getAttribute('value') ?? '';
    expect(currentMonthOption).toMatch(/^\d{4}-\d{2}$/);

    state.calledEndpoints.length = 0;
    await act(async () => {
      changeSelect(periodSelect, currentMonthOption);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Must NOT fire financeUnusualEntries.get for the current in-progress month
    expect(state.calledEndpoints).not.toContain('financeUnusualEntries.get');
    expect(
      container.querySelector('[data-testid="risk-control-unusual-in-progress-badge"]')?.textContent,
    ).toContain('Month in progress');
    const unusualCard = container.querySelector('[data-testid="risk-control-unusual-entries-card"]');
    expect(unusualCard?.textContent).toContain('Reviewed after month end');
    expect(unusualCard?.textContent).not.toContain('Load error');
    const partialExportBtn = container.querySelector('[data-testid="risk-control-export-csv"]');
    expect(partialExportBtn?.textContent).toContain('Export partial exceptions (CSV)');
    expect(partialExportBtn?.getAttribute('aria-label')).toMatch(/^Export partial exceptions \(CSV\)/);

    // CSV builder appends an explicit month-in-progress disclosure row when requested
    const inProgressCsv = buildRiskControlExceptionsCsv({
      summary: makeGlobalSummary({ month: currentMonthOption }),
      unusualEntries: null,
      unusualEntriesMonthInProgress: true,
      bookCurrency: 'USD',
      isGlobalPack: true,
      labels: {
        ...sampleCsvLabels(),
        unusualMonthInProgressDetail: (m) => `Unusual entries audit for ${m} runs after month end`,
      },
    });
    expect(inProgressCsv).toContain('unusual_entries_month_in_progress');
    expect(inProgressCsv).toContain(`Unusual entries audit for ${currentMonthOption} runs after month end`);
  });
});
