// SPDX-License-Identifier: AGPL-3.0-only
// UI & pure-helper tests for Wave 20-5 (issue #12692):
// Global Month-End Hub dossier & Carry-Forward unlock via URL-synced tabs,
// Carry-Forward book-currency parity & VN-only link guards, TB Roll-Forward explicit bookCurrency
// on every delta, Accountant Handover Readiness badge strip, 1-click formula-safe CSV exports,
// fail-closed orgMatchesSlug, [slug, legalEntityId] state reset, WCAG 2.5.3 verbatim prefixes,
// >=44px mobile targets, 1:1 EN/VI i18n parity, and 100% VN 5-tab zero-regression.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TAX_AUDIT_DOSSIER_NON_FILING_BANNER_GLOBAL_EN,
  TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
  type CarryForwardListOut,
  type InternationalAccountingRegime,
  type MonthClose,
  type TaxAuditDossierPreviewOut,
  type TbSupportingAccountRowContract,
  type TbSupportingRollForwardOut,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { OrgCurrencyProvider } from '../src/i18n/provider.tsx';
import { catalog } from '../src/i18n/runtime.ts';
import {
  TB_SUPPORTING_CSV_UTF8_BOM,
  buildCarryForwardCsv,
  buildTbRollForwardCsv,
  carryForwardCsvFilename,
  computeHandoverReadinessMetrics,
  escapeHandoverCsvCell,
  neutralizeHandoverCsvCell,
  tbRollForwardCsvFilename,
} from '../src/lib/tb-supporting-csv.ts';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  cache: null as unknown as QueryClient,
  aiStatus: 'off' as 'off' | 'ready' | 'budgetStop' | 'unknown',
  locationSearch: '',
  locationHash: '',
  entityReady: true,
  legalEntityId: '0190a000-0000-7000-8000-000000000001' as string | undefined,
  recordedQueries: [] as Array<{ queryKey: unknown; enabled: unknown }>,
}));

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (
      options: Parameters<typeof actual.useQuery>[0],
      clientArg?: Parameters<typeof actual.useQuery>[1],
    ) => {
      testState.recordedQueries.push({ queryKey: options.queryKey, enabled: options.enabled });
      return actual.useQuery(options, clientArg);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.cache = new QC({ defaultOptions: { queries: { retry: false } } });
  const orpcNode = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: () => new Promise(() => undefined),
            retryOnMount: false,
          });
        }
        if (prop === 'key') return () => path;
        return orpcNode([...path, prop]);
      },
    });
  return {
    orpc: orpcNode([]),
    client: {
      financeMonthEnd: {
        resolveCarryForward: vi.fn(() => Promise.resolve({})),
        taxAuditDossierExport: vi.fn(() => Promise.reject(new Error('not invoked'))),
      },
    },
    queryClient: testState.cache,
    apiFetch: vi.fn(),
    uploadFiles: vi.fn(),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({
    ready: testState.entityReady,
    legalEntityId: testState.legalEntityId,
    entities: [],
  }),
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: testState.aiStatus, resetAt: null, percent: null }),
}));

vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => false,
  pollEvery: () => false,
  SAFETY_POLL_MS: 60_000,
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: vi.fn(),
}));

vi.mock('@ludy/ui/components/tabs', async () => {
  const { createContext, createElement: h, useContext } = await import('react');
  const TabsCtx = createContext<{ value: string; onValueChange?: ((next: string) => void) | undefined }>({
    value: '',
  });
  return {
    Tabs: ({
      value = '',
      onValueChange,
      children,
      ...rest
    }: {
      value?: string | undefined;
      onValueChange?: ((next: string) => void) | undefined;
      children?: ReactNode;
      [k: string]: unknown;
    }) =>
      h(
        TabsCtx.Provider,
        { value: { value, onValueChange } },
        h('div', { 'data-slot': 'tabs', ...rest }, children),
      ),
    TabsList: ({
      children,
      variant: _variant,
      ...rest
    }: {
      children?: ReactNode;
      variant?: string;
      [k: string]: unknown;
    }) => h('div', { role: 'tablist', 'data-slot': 'tabs-list', ...rest }, children),
    TabsTrigger: ({
      value,
      children,
      ...rest
    }: {
      value: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(TabsCtx);
      return h(
        'button',
        {
          type: 'button',
          role: 'tab',
          'aria-selected': ctx.value === value,
          onClick: () => ctx.onValueChange?.(value),
          ...rest,
        },
        children,
      );
    },
    TabsContent: ({
      value,
      children,
      ...rest
    }: {
      value: string;
      children?: ReactNode;
      [k: string]: unknown;
    }) => {
      const ctx = useContext(TabsCtx);
      if (ctx.value !== value) return null;
      return h('div', { role: 'tabpanel', 'data-slot': 'tabs-content', ...rest }, children);
    },
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search,
    hash,
    children,
    className,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    hash?: string;
    children?: ReactNode;
    className?: string;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, encodeURIComponent(v));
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
  useLocation: () => ({
    searchStr: testState.locationSearch,
    hash: testState.locationHash,
    pathname: '/acme-us/accounting/month-end',
  }),
  useParams: () => ({ slug: 'acme-us' }),
  useNavigate: () => () => Promise.resolve(),
  useSearch: () => ({}),
}));

const { CarryForwardPanelContent } = await import('../src/components/carry-forward-panel.tsx');
const { TbSupportingDossierPanel } = await import(
  '../src/components/finance/tb-supporting-dossier-panel.tsx'
);
const {
  INTL_MONTH_END_TABS,
  InternationalMonthEndHubView,
  MonthEndHubView,
  resolveIntlMonthEndTab,
} = await import('../src/routes/month-end-hub.tsx');

const ENTITY_ID = '0190a000-0000-7000-8000-000000000001';
const TODAY_MONTH = new Date(2026, 10, 22);
const VN_JARGON =
  /(?:Thông tư\s*(?:133|200|99|91|94|80|103|45)|Circular\s*(?:133|200|99|91|94|80|103|45)|Nghị định\s*(?:123|70|181|441)|Decree\s*(?:123|70|181|441)|HTKK|01\/GTGT|01\/NTNN|04\/SS-HĐĐT|TK\s*111|TK\s*112|TK\s*131|TK\s*331|TK\s*511|\b1121\b|\bCQT\b)/i;
const COWORKER_CHAT_JARGON = /(?:hỏi\s+ly|ask\s+ly)/i;
const VENDOR_BRANDING = /(?:An\s*Nh[aâ]n|\bDOS\b)/;

const visibleText = (html: string): string => html.replace(/<[^>]+>/g, ' ');

function makeAccountRow(
  overrides: Partial<TbSupportingAccountRowContract> & {
    accountCode: TbSupportingAccountRowContract['accountCode'];
  },
): TbSupportingAccountRowContract {
  return {
    accountNameVi: `Tài khoản ${overrides.accountCode}`,
    accountNameEn: `Account ${overrides.accountCode}`,
    normalSide: 'debit',
    priorClosingNet: '0',
    currentClosingNet: '0',
    deltaNet: '0',
    balanceChange: 'unchanged',
    folderStatus: 'no_balance',
    originPeriodYm: null,
    carriedFromPeriodYm: null,
    currentPeriodEvidenceCount: 0,
    carriedEvidenceCount: 0,
    totalEvidenceCount: 0,
    evidenceTruncated: false,
    guidanceVi: `Hướng dẫn ${overrides.accountCode}`,
    guidanceEn: `Guidance for ${overrides.accountCode}`,
    evidence: [],
    ...overrides,
  };
}

function makeGlobalRollForward(
  regime: InternationalAccountingRegime,
  currency: string,
): TbSupportingRollForwardOut {
  return {
    month: '2026-10',
    priorMonth: '2026-09',
    legalEntityId: ENTITY_ID,
    asOfDate: '2026-10-31',
    regime,
    bookCurrency: currency,
    summary: {
      trackedAccountCount: 7,
      completeCount: 1,
      carriedForwardCount: 1,
      needsEvidenceCount: 1,
      needsNewEvidenceCount: 0,
      partialSettlementCheckCount: 0,
      settledCount: 0,
      noBalanceCount: 4,
      attentionRequiredCount: 1,
      totalEvidenceCount: 2,
    },
    accounts: [
      makeAccountRow({
        accountCode: '131',
        displayAccountCode: '1100',
        accountNameEn: 'Accounts Receivable',
        accountNameVi: 'Phải thu khách hàng',
        priorClosingNet: '10000.00',
        currentClosingNet: '12500.50',
        deltaNet: '2500.50',
        balanceChange: 'increased',
        folderStatus: 'complete',
        currentPeriodEvidenceCount: 1,
        totalEvidenceCount: 1,
        guidanceEn: '=HYPERLINK("https://evil.example","Verify AR 1100")',
        guidanceVi: 'Đối chiếu phải thu 1100',
      }),
      makeAccountRow({
        accountCode: '141',
        displayAccountCode: '1130',
        accountNameEn: 'Employee Advances',
        accountNameVi: 'Tạm ứng nhân viên',
        priorClosingNet: '500.00',
        currentClosingNet: '300.00',
        deltaNet: '-200.00',
        balanceChange: 'decreased',
        folderStatus: 'carried_forward',
        carriedEvidenceCount: 1,
        totalEvidenceCount: 1,
      }),
      makeAccountRow({ accountCode: '242', displayAccountCode: '1300', accountNameEn: 'Prepaid Expenses' }),
      makeAccountRow({ accountCode: '244', displayAccountCode: '1350', accountNameEn: 'Deposits' }),
      makeAccountRow({
        accountCode: '331',
        displayAccountCode: '2000',
        accountNameEn: 'Accounts Payable',
        normalSide: 'credit',
        priorClosingNet: '0',
        currentClosingNet: '4100.00',
        deltaNet: '4100.00',
        balanceChange: 'new_balance',
        folderStatus: 'needs_evidence',
      }),
      makeAccountRow({ accountCode: '335', displayAccountCode: '2100', accountNameEn: 'Accrued Expenses', normalSide: 'credit' }),
      makeAccountRow({ accountCode: '341', displayAccountCode: '2400/2500', accountNameEn: 'Loans & Borrowings', normalSide: 'credit' }),
    ],
  };
}

function makeGlobalPreview(
  regime: InternationalAccountingRegime,
  currency: string,
  locked = false,
): TaxAuditDossierPreviewOut {
  return {
    scope: 'month',
    period: '2026-10',
    fiscalYearEndMonth: 12,
    periods: ['2026-10'],
    legalEntityId: ENTITY_ID,
    regime,
    bookCurrency: currency,
    status: 'DECLARATION_NOT_SENT',
    humanSigningRequired: true,
    autoSigned: false,
    autoFiled: false,
    nonFilingBannerVi: TAX_AUDIT_DOSSIER_NON_FILING_BANNER_GLOBAL_EN,
    folderCounts: {
      invoices: 2,
      bankReconciliation: 3,
      tbSupportingDocs: 16,
      citExpenseEvidence: 2,
      taxFilings: 2,
    },
    tbAccountStatuses: [
      { accountCode: '131', displayAccountCode: '1100', folderStatus: 'complete', balanceChange: 'increased', evidenceCount: 1 },
      { accountCode: '141', displayAccountCode: '1130', folderStatus: 'carried_forward', balanceChange: 'decreased', evidenceCount: 1 },
      { accountCode: '242', displayAccountCode: '1300', folderStatus: 'no_balance', balanceChange: 'unchanged', evidenceCount: 0 },
      { accountCode: '244', displayAccountCode: '1350', folderStatus: 'no_balance', balanceChange: 'unchanged', evidenceCount: 0 },
      { accountCode: '331', displayAccountCode: '2000', folderStatus: 'needs_evidence', balanceChange: 'new_balance', evidenceCount: 0 },
      { accountCode: '335', displayAccountCode: '2100', folderStatus: 'no_balance', balanceChange: 'unchanged', evidenceCount: 0 },
      { accountCode: '341', displayAccountCode: '2400/2500', folderStatus: 'no_balance', balanceChange: 'unchanged', evidenceCount: 0 },
    ],
    periodStatuses: [
      {
        periodYm: '2026-10',
        locked,
        invoiceCount: 4,
        bankAccountCheckCount: 2,
        bankMismatchedCount: 0,
        tbAttentionCount: 1,
        citFlaggedInvoiceCount: 0,
        citIncompleteInvoiceCount: 0,
        taxFilingReceiptCount: 0,
        hasVatDraftXml: false,
        hasAnyData: true,
      },
    ],
    missingSourcePeriods: [],
    missingSourceFindings: [
      {
        code: 'TB_EVIDENCE_MISSING',
        folder: '03_TB_Supporting_Docs',
        periodYm: '2026-10',
        severity: 'warning',
        messageVi: 'Cần bổ sung chứng từ cho tài khoản 2000.',
        messageEn: 'Account 2000 needs supporting documentation for 2026-10.',
      },
    ],
    originalFileCandidateCount: 0,
    estimatedOriginalFilesBytes: 0,
  };
}

const SAMPLE_CARRY_FORWARD: CarryForwardListOut = {
  legalEntityId: ENTITY_ID,
  toMonth: '2026-10',
  counts: { open: 3, resolved: 0, dismissed: 0 },
  truncated: false,
  nextCursor: null,
  items: [
    {
      id: '0190a000-0000-7000-8000-000000000201',
      legalEntityId: ENTITY_ID,
      fromMonth: '2026-09',
      toMonth: '2026-10',
      itemKind: 'missing_invoice',
      sourceRef: '=CMD("evil")',
      summaryCode: '+SUM(1,2) Missing supplier bill',
      metadata: { amount: '1250.75', direction: 'purchase' },
      status: 'open',
      createdAt: '2026-10-01T00:00:00.000Z',
      resolvedAt: null,
      resolvedBy: null,
      resolvedByName: null,
    },
    {
      id: '0190a000-0000-7000-8000-000000000202',
      legalEntityId: ENTITY_ID,
      fromMonth: '2026-09',
      toMonth: '2026-10',
      itemKind: 'unresolved_finding',
      sourceRef: 'pair:vat_ledger',
      summaryCode: 'Tax ledger variance',
      metadata: { pair: 'vat_ledger', amount: '420.50' },
      status: 'open',
      createdAt: '2026-10-01T00:00:00.000Z',
      resolvedAt: null,
      resolvedBy: null,
      resolvedByName: null,
    },
    {
      id: '0190a000-0000-7000-8000-000000000203',
      legalEntityId: ENTITY_ID,
      fromMonth: '2026-09',
      toMonth: '2026-10',
      itemKind: 'unlinked_bank_line',
      sourceRef: 'bank:1010:tx-88',
      summaryCode: 'Unmatched wire receipt',
      metadata: { total: '890.00' },
      status: 'open',
      createdAt: '2026-10-01T00:00:00.000Z',
      resolvedAt: null,
      resolvedBy: null,
      resolvedByName: null,
    },
  ],
};

const SAMPLE_MONTH_CLOSE: MonthClose = {
  legalEntityId: ENTITY_ID,
  month: '2026-10',
  items: [
    { key: 'proposals', count: 0, period: null },
    { key: 'bank', count: 1, period: null },
    { key: 'cash', count: 0, period: null },
    { key: 'advances', count: 0, period: null },
    { key: 'stock', count: 0, period: null },
    { key: 'depreciation', count: 0, period: null },
    { key: 'opening_depreciation', count: 0, period: null },
    { key: 'lock', count: 1, period: null },
  ],
};

function collectLeafEntries(obj: unknown, prefix = ''): Array<[string, string]> {
  if (typeof obj === 'string') return [[prefix, obj]];
  if (!obj || typeof obj !== 'object') return [];
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    out.push(...collectLeafEntries(v, prefix ? `${prefix}.${k}` : k));
  }
  return out;
}

function placeholdersOf(text: string): string[] {
  return Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1] ?? '').sort();
}

function clickFakeNode(node: FakeDomNode | null): void {
  if (!node) throw new Error('Expected DOM node to click');
  const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const props = propsKey ? (node as unknown as Record<string, Record<string, unknown>>)[propsKey] : undefined;
  const onClick = props?.onClick as ((ev: { preventDefault: () => void; stopPropagation: () => void }) => void) | undefined;
  if (!onClick) throw new Error('Expected React onClick handler on DOM node');
  onClick({ preventDefault: () => undefined, stopPropagation: () => undefined });
}

function wrapRender(
  node: ReactNode,
  opts: { locale: 'en' | 'vi'; currency: string },
): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.cache}>
      <IntlProvider locale={opts.locale} messages={catalog(opts.locale)} timeZone="UTC">
        <OrgCurrencyProvider currency={opts.currency}>{node}</OrgCurrencyProvider>
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const domHarness = createScopedDomHarness();

beforeEach(() => {
  testState.cache.clear();
  testState.aiStatus = 'off';
  testState.locationSearch = '';
  testState.locationHash = '';
  testState.entityReady = true;
  testState.legalEntityId = ENTITY_ID;
  testState.recordedQueries.length = 0;
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
  vi.restoreAllMocks();
});

describe('Pure formula-safe CSV builders & Handover Readiness metrics (#12692)', () => {
  it('neutralizes formula injection payloads including whitespace/invisible masks while preserving signed numbers and ISO dates', () => {
    expect(neutralizeHandoverCsvCell('=1+1')).toBe("'=1+1");
    expect(neutralizeHandoverCsvCell('  +CMD|calc')).toBe("'  +CMD|calc");
    expect(neutralizeHandoverCsvCell('\u200B=HYPERLINK("x")')).toBe("'\u200B=HYPERLINK(\"x\")");
    expect(neutralizeHandoverCsvCell('\t@SUM(1,2)')).toBe("'\t@SUM(1,2)");
    expect(neutralizeHandoverCsvCell('-1+1')).toBe("'-1+1");
    expect(neutralizeHandoverCsvCell('-200.50', { allowSignedNumber: true })).toBe('-200.50');
    expect(neutralizeHandoverCsvCell('2026-10-31')).toBe('2026-10-31');
    expect(neutralizeHandoverCsvCell('2026-10')).toBe('2026-10');
    expect(escapeHandoverCsvCell('a;b"=1+1')).toBe('"a;b""=1+1"');
  });

  it('builds UTF-8 BOM formula-safe TB Roll-Forward and Carry-Forward CSVs with explicit bookCurrency', () => {
    const rf = makeGlobalRollForward('us_gaap', 'USD');
    const tbCsv = buildTbRollForwardCsv(rf, {
      locale: 'en',
      isGlobal: true,
      bookCurrency: 'USD',
      labels: {
        headers: {
          period: 'Period',
          priorPeriod: 'Prior period',
          accountCode: 'Account',
          accountName: 'Account name',
          normalSide: 'Normal side',
          currency: 'Book currency',
          priorClosing: 'Prior closing (USD)',
          currentClosing: 'Current closing (USD)',
          deltaNet: 'Net delta (USD)',
          balanceChange: 'Balance change',
          folderStatus: 'Folder status',
          originPeriod: 'Origin period',
          carriedFromPeriod: 'Carried from period',
          currentDocs: 'Current-period docs',
          carriedDocs: 'Carried-forward docs',
          totalDocs: 'Total docs',
          guidance: 'Review guidance',
        },
        changeLabels: enMessages.taxAuditDossier.rollForward.change,
        folderStatusLabels: enMessages.taxAuditDossier.rollForward.folderStatus,
      },
    });
    expect(tbCsv.startsWith(TB_SUPPORTING_CSV_UTF8_BOM)).toBe(true);
    expect(tbCsv).toContain('"Prior closing (USD)","Current closing (USD)","Net delta (USD)"');
    expect(tbCsv).toContain('"1100","Accounts Receivable","debit","USD","10000","12500.5","2500.5"');
    expect(tbCsv).toContain('"-200"');
    expect(tbCsv).toContain('"\'=HYPERLINK(""https://evil.example"",""Verify AR 1100"")"');
    expect(tbRollForwardCsvFilename('Acme US!', '2026-10')).toBe('acme-us-tb-rollforward-2026-10.csv');

    const cfCsv = buildCarryForwardCsv(SAMPLE_CARRY_FORWARD, {
      bookCurrency: 'GBP',
      labels: {
        headers: {
          toMonth: 'Target period',
          fromMonth: 'From period',
          itemKind: 'Item kind',
          status: 'Status',
          summary: 'Summary',
          amount: 'Amount (GBP)',
          currency: 'Currency',
          sourceRef: 'Source reference',
          resolvedAt: 'Resolved at',
        },
        kindLabels: enMessages.financeMonthEndHub.carryForward.kinds,
        statusLabels: enMessages.financeMonthEndHub.carryForward.statuses,
      },
    });
    expect(cfCsv.startsWith(TB_SUPPORTING_CSV_UTF8_BOM)).toBe(true);
    expect(cfCsv).toContain('"Amount (GBP)","Currency"');
    expect(cfCsv).toContain('"1250.75","GBP"');
    expect(cfCsv).toContain('"\'=CMD(""evil"")"');
    expect(cfCsv).toContain('"\'+SUM(1,2) Missing supplier bill"');
    expect(carryForwardCsvFilename('Acme UK', '2026-10')).toBe('acme-uk-carry-forward-2026-10.csv');
  });

  it('computes Handover Readiness metrics deterministically for ready vs attention states', () => {
    const attention = computeHandoverReadinessMetrics(
      makeGlobalPreview('us_gaap', 'USD', false),
      makeGlobalRollForward('us_gaap', 'USD'),
    );
    expect(attention.allPeriodsLocked).toBe(false);
    expect(attention.tbReadyCount).toBe(6);
    expect(attention.tbTrackedCount).toBe(7);
    expect(attention.bankCheckedCount).toBe(2);
    expect(attention.bankMismatchedCount).toBe(0);
    expect(attention.missingWarningCount).toBe(1);
    expect(attention.overallState).toBe('attention');

    const cleanPreview: TaxAuditDossierPreviewOut = {
      ...makeGlobalPreview('uk_gaap', 'GBP', true),
      tbAccountStatuses: makeGlobalPreview('uk_gaap', 'GBP', true).tbAccountStatuses.map((s) => ({
        ...s,
        folderStatus: 'complete',
      })),
      missingSourceFindings: [],
    };
    const ready = computeHandoverReadinessMetrics(cleanPreview);
    expect(ready.allPeriodsLocked).toBe(true);
    expect(ready.tbReadyCount).toBe(7);
    expect(ready.tbAttentionCount).toBe(0);
    expect(ready.missingWarningCount).toBe(0);
    expect(ready.overallState).toBe('ready');

    // Fiscal-year scope must use preview.tbAccountStatuses (year's latest period), never an unrelated single-month rollForward
    const fyPreview: TaxAuditDossierPreviewOut = {
      ...makeGlobalPreview('us_gaap', 'USD', true),
      scope: 'fiscal_year',
      period: '2026',
      periods: ['2026-07', '2026-12'],
      tbAccountStatuses: makeGlobalPreview('us_gaap', 'USD', true).tbAccountStatuses.map((s, idx) => ({
        ...s,
        folderStatus: idx < 2 ? 'needs_evidence' : 'complete',
      })),
      missingSourceFindings: [],
    };
    const midYearCleanRf: TbSupportingRollForwardOut = {
      ...makeGlobalRollForward('us_gaap', 'USD'),
      month: '2026-07',
      summary: {
        ...makeGlobalRollForward('us_gaap', 'USD').summary,
        needsEvidenceCount: 0,
        attentionRequiredCount: 0,
        completeCount: 7,
        noBalanceCount: 0,
      },
    };
    const fyMetrics = computeHandoverReadinessMetrics(fyPreview, midYearCleanRf);
    expect(fyMetrics.tbReadyCount).toBe(5);
    expect(fyMetrics.tbTrackedCount).toBe(7);
    expect(fyMetrics.tbAttentionCount).toBe(2);
    expect(fyMetrics.overallState).toBe('attention');
  });
});

describe('CarryForwardPanel currency parity, VN link guard & CSV export (#12692)', () => {
  it('formats Carry-Forward amounts in org currency (USD/GBP/EUR, never VND) and guards /vat & /portal-invoices off on Global orgs', () => {
    const globalHtml = wrapRender(
      <CarryForwardPanelContent
        data={SAMPLE_CARRY_FORWARD}
        slug="acme-us"
        isGlobal={true}
        canResolve={true}
        resolvingId={null}
        resolveError={null}
        onResolve={() => undefined}
      />,
      { locale: 'en', currency: 'USD' },
    );

    expect(globalHtml).toContain('$1,250.75');
    expect(globalHtml).toContain('$420.50');
    expect(globalHtml).toContain('$890.00');
    expect(globalHtml).not.toContain('₫');
    expect(globalHtml).not.toContain('VND');
    expect(globalHtml).not.toContain('/portal-invoices');
    expect(globalHtml).not.toContain('/acme-us/vat');
    expect(globalHtml).toContain('href="/acme-us/documents"');
    expect(globalHtml).toContain('href="/acme-us/ledger?period=2026-09"');
    expect(globalHtml).toContain('href="/acme-us/bank?month=2026-09"');
    expect(globalHtml).toContain('data-testid="carry-forward-export-csv-btn"');
    expect(globalHtml).toContain('min-h-11');

    // VN org retains /portal-invoices and /vat links with VND currency
    const vnHtml = wrapRender(
      <CarryForwardPanelContent
        data={SAMPLE_CARRY_FORWARD}
        slug="vn-shop"
        isGlobal={false}
        canResolve={true}
        resolvingId={null}
        resolveError={null}
        onResolve={() => undefined}
      />,
      { locale: 'vi', currency: 'VND' },
    );
    expect(vnHtml).toContain('/vn-shop/portal-invoices');
    expect(vnHtml).toContain('/vn-shop/vat');
    expect(vnHtml).toContain('₫');
  });

  it('triggers formula-safe Carry-Forward CSV download (including truncated disclosure) and satisfies WCAG 2.5.3 Label in Name in EN & VI', async () => {
    const body = domHarness.installScopedDom();
    const createdUrls: string[] = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      createdUrls.push('blob:cf-csv');
      return 'blob:cf-csv';
    });
    URL.revokeObjectURL = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    try {
      for (const locale of ['en', 'vi'] as const) {
        await act(async () => {
          root.render(
            <QueryClientProvider client={testState.cache}>
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
                <OrgCurrencyProvider currency="EUR">
                  <CarryForwardPanelContent
                    data={{ ...SAMPLE_CARRY_FORWARD, truncated: locale === 'en' }}
                    slug="acme-eu"
                    bookCurrency="EUR"
                    isGlobal={true}
                    canResolve={true}
                    resolvingId={null}
                    resolveError={null}
                    onResolve={() => undefined}
                  />
                </OrgCurrencyProvider>
              </IntlProvider>
            </QueryClientProvider>,
          );
        });

        const btn = body.querySelector('[data-testid="carry-forward-export-csv-btn"]');
        expect(btn).not.toBeNull();
        const ariaLabel = btn?.getAttribute('aria-label') ?? '';
        const visible = (btn?.textContent ?? '').replace(/\s+/g, ' ').trim();
        expect(ariaLabel.startsWith(visible), `[${locale}] "${ariaLabel}" must start with "${visible}"`).toBe(
          true,
        );

        await act(async () => {
          clickFakeNode(btn);
        });
        const statusText = body.querySelector('[data-testid="carry-forward-export-status"]')?.textContent ?? '';
        expect(statusText).toContain('acme-eu-carry-forward-2026-10.csv');
        if (locale === 'en') {
          expect(statusText).toContain('Partial export');
        }
      }
      expect(createdUrls.length).toBe(2);
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});

describe('TbSupportingDossierPanel handover strip, CSV export & explicit delta currency (#12692)', () => {
  it('renders explicit bookCurrency on every delta, Handover Readiness badge strip, CSV export button, and WCAG 2.5.3 prefixes in EN & VI', async () => {
    testState.cache.setQueryData(['org', 'get'], {
      slug: 'acme-uk',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'GBP',
      countryCode: 'GB',
    });
    testState.cache.setQueryData(
      ['financeMonthEnd', 'tbSupportingRollForward', { month: '2026-10', legalEntityId: ENTITY_ID }],
      makeGlobalRollForward('uk_gaap', 'GBP'),
    );
    testState.cache.setQueryData(
      ['financeMonthEnd', 'taxAuditDossierPreview', { scope: 'month', period: '2026-10', legalEntityId: ENTITY_ID }],
      makeGlobalPreview('uk_gaap', 'GBP', false),
    );

    const body = domHarness.installScopedDom();
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => 'blob:tb-csv');
    URL.revokeObjectURL = vi.fn();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);
    try {
      for (const locale of ['en', 'vi'] as const) {
        await act(async () => {
          root.render(
            <QueryClientProvider client={testState.cache}>
              <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
                <OrgCurrencyProvider currency="GBP">
                  <TbSupportingDossierPanel
                    slug="acme-uk"
                    month="2026-10"
                    legalEntityId={ENTITY_ID}
                    ready={true}
                  />
                </OrgCurrencyProvider>
              </IntlProvider>
            </QueryClientProvider>,
          );
        });

        // Explicit GBP currency on every delta cell
        for (const code of ['131', '141', '242', '244', '331', '335', '341']) {
          expect(body.querySelector(`[data-testid="tb-delta-currency-${code}"]`)?.textContent).toBe('GBP');
        }

        // Handover Readiness strip & badges
        const strip = body.querySelector('[data-testid="dossier-handover-readiness-strip"]');
        expect(strip).not.toBeNull();
        expect(body.querySelector('[data-testid="handover-badge-lock"]')?.textContent).toContain('0/1');
        expect(body.querySelector('[data-testid="handover-badge-tb"]')?.textContent).toContain('6/7');
        expect(body.querySelector('[data-testid="handover-badge-bank"]')?.textContent).toContain('2');
        expect(body.querySelector('[data-testid="handover-badge-missing"]')?.textContent).toContain('1');
        expect(body.querySelector('[data-testid="handover-badge-coversheet"]')?.textContent).toContain('GBP');
        expect(body.querySelector('[data-testid="handover-badge-signoff"]')).not.toBeNull();

        // WCAG 2.5.3 Label in Name on CSV export button + click triggers download & live region
        const csvBtn = body.querySelector('[data-testid="tb-rollforward-export-csv-btn"]');
        expect(csvBtn).not.toBeNull();
        const ariaLabel = csvBtn?.getAttribute('aria-label') ?? '';
        const visible = (csvBtn?.textContent ?? '').replace(/\s+/g, ' ').trim();
        expect(ariaLabel.startsWith(visible), `[${locale}] "${ariaLabel}" must start with "${visible}"`).toBe(
          true,
        );

        await act(async () => {
          clickFakeNode(csvBtn);
        });
        expect(body.querySelector('[data-testid="dossier-status-feedback"]')?.textContent).toContain(
          'acme-uk-tb-rollforward-2026-10.csv',
        );
      }

      // Zero bank statements renders distinct "No bank statements checked" copy rather than "0 matched"
      testState.cache.setQueryData(
        ['financeMonthEnd', 'taxAuditDossierPreview', { scope: 'month', period: '2026-10', legalEntityId: ENTITY_ID }],
        {
          ...makeGlobalPreview('uk_gaap', 'GBP', true),
          periodStatuses: [
            {
              ...makeGlobalPreview('uk_gaap', 'GBP', true).periodStatuses[0]!,
              bankAccountCheckCount: 0,
              bankMismatchedCount: 0,
            },
          ],
        },
      );
      await act(async () => {
        root.render(
          <QueryClientProvider client={testState.cache}>
            <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
              <OrgCurrencyProvider currency="GBP">
                <TbSupportingDossierPanel
                  slug="acme-uk"
                  month="2026-10"
                  legalEntityId={ENTITY_ID}
                  ready={true}
                />
              </OrgCurrencyProvider>
            </IntlProvider>
          </QueryClientProvider>,
        );
      });
      expect(body.querySelector('[data-testid="handover-badge-bank"]')?.textContent).toBe(
        enMessages.taxAuditDossier.handover.bankNoStatements,
      );
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });
});

describe('Global Month-End Hub tab unlock, fail-closed guards & VN zero-regression (#12692)', () => {
  it('resolves Global Month-End tabs from URL query/hash and falls back VN-only tabs to checklist', () => {
    expect(INTL_MONTH_END_TABS).toEqual(['checklist', 'carry_forward', 'dossier', 'period_review']);
    expect(resolveIntlMonthEndTab('', '')).toBe('checklist');
    expect(resolveIntlMonthEndTab('?tab=carry_forward', '')).toBe('carry_forward');
    expect(resolveIntlMonthEndTab('?tab=dossier', '')).toBe('dossier');
    expect(resolveIntlMonthEndTab('?tab=period_review', '')).toBe('period_review');
    expect(resolveIntlMonthEndTab('?tab=checklist', '#period_review')).toBe('period_review');
    expect(resolveIntlMonthEndTab('?tab=checklist', '#dossier')).toBe('dossier');
    expect(resolveIntlMonthEndTab('?tab=cross_audit', '')).toBe('checklist');
    expect(resolveIntlMonthEndTab('?tab=receipts', '#receipts')).toBe('checklist');
  });

  it.each([
    { regime: 'us_gaap' as const, country: 'US', currency: 'USD', symbol: '$' },
    { regime: 'uk_gaap' as const, country: 'GB', currency: 'GBP', symbol: '£' },
    { regime: 'ifrs_sme' as const, country: 'DE', currency: 'EUR', symbol: '€' },
  ])(
    'unlocks CarryForwardPanel and TbSupportingDossierPanel in Global Month-End Hub for $regime ($currency) with zero VN leaks',
    ({ regime, country, currency, symbol }) => {
      testState.cache.setQueryData(['org', 'get', {}], {
        slug: 'acme-global',
        role: 'owner',
        localizationPack: 'global',
        countryCode: country,
        baseCurrency: currency,
      });
      testState.cache.setQueryData(['org', 'get'], {
        slug: 'acme-global',
        role: 'owner',
        localizationPack: 'global',
        countryCode: country,
        baseCurrency: currency,
      });
      testState.cache.setQueryData(
        ['booksRegime', 'effective', { legalEntityId: ENTITY_ID }],
        {
          regime,
          version: '2026.1',
          fiscalYearEndMonth: 12,
          countryPreset: { countryCode: country, defaultCurrency: currency },
        },
      );
      testState.cache.setQueryData(
        ['financeMonthClose', 'get', { month: '2026-10', legalEntityId: ENTITY_ID }],
        SAMPLE_MONTH_CLOSE,
      );
      testState.cache.setQueryData(
        ['financeMonthEnd', 'carryForwardList', { toMonth: '2026-10', legalEntityId: ENTITY_ID }],
        SAMPLE_CARRY_FORWARD,
      );
      testState.cache.setQueryData(
        ['financeMonthEnd', 'tbSupportingRollForward', { month: '2026-10', legalEntityId: ENTITY_ID }],
        makeGlobalRollForward(regime, currency),
      );
      testState.cache.setQueryData(
        ['financeMonthEnd', 'taxAuditDossierPreview', { scope: 'month', period: '2026-10', legalEntityId: ENTITY_ID }],
        makeGlobalPreview(regime, currency, true),
      );

      // Tab 1: Carry-Forward via ?tab=carry_forward
      testState.locationSearch = '?tab=carry_forward';
      const cfHtml = wrapRender(<MonthEndHubView slug="acme-global" today={TODAY_MONTH} />, {
        locale: 'en',
        currency,
      });
      expect(cfHtml).toContain('data-testid="intl-month-end-tabs"');
      expect(cfHtml).toContain('data-testid="month-end-carry-forward-panel"');
      expect(cfHtml).toContain(symbol);
      expect(cfHtml).not.toContain('₫');
      expect(cfHtml).not.toContain('/portal-invoices');
      expect(cfHtml).not.toContain('/acme-global/vat');
      expect(visibleText(cfHtml)).not.toMatch(VN_JARGON);
      expect(cfHtml).not.toMatch(COWORKER_CHAT_JARGON);
      expect(cfHtml).not.toMatch(VENDOR_BRANDING);

      // Tab 2: Supporting Pack & TB via ?tab=dossier
      testState.locationSearch = '?tab=dossier';
      const dossierHtml = wrapRender(<MonthEndHubView slug="acme-global" today={TODAY_MONTH} />, {
        locale: 'en',
        currency,
      });
      expect(dossierHtml).toContain('data-testid="tb-supporting-dossier-panel"');
      expect(dossierHtml).toContain('data-testid="dossier-handover-readiness-strip"');
      expect(dossierHtml).toContain('data-testid="tb-rollforward-export-csv-btn"');
      expect(dossierHtml).toContain('1100');
      expect(dossierHtml).toContain('2400/2500');
      expect(dossierHtml).toContain(`data-testid="tb-delta-currency-131">${currency}<`);
      expect(visibleText(dossierHtml)).not.toMatch(VN_JARGON);
      expect(dossierHtml).not.toMatch(COWORKER_CHAT_JARGON);
      expect(dossierHtml).not.toMatch(VENDOR_BRANDING);
    },
  );

  it('fails closed on org slug mismatch and resets tab state on [slug, legalEntityId] change', async () => {
    // 1. Fail-closed orgMatchesSlug
    testState.cache.setQueryData(['org', 'get', {}], {
      slug: 'other-tenant',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
    });
    testState.locationSearch = '?tab=dossier';
    const mismatchHtml = wrapRender(<MonthEndHubView slug="acme-us" today={TODAY_MONTH} />, {
      locale: 'en',
      currency: 'USD',
    });
    expect(mismatchHtml).not.toContain('data-testid="intl-month-end-hub"');
    expect(mismatchHtml).not.toContain('data-testid="tb-supporting-dossier-panel"');
    const dataQueries = testState.recordedQueries.filter(
      (q) => Array.isArray(q.queryKey) && q.queryKey[0] !== 'org' && q.queryKey[0] !== 'ai',
    );
    expect(dataQueries.every((q) => q.enabled === false)).toBe(true);

    // 2. Uncontrolled InternationalMonthEndHubView switches tabs on click and resets cleanly on [slug, legalEntityId] change
    const body = domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.cache}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
            <OrgCurrencyProvider currency="USD">
              <InternationalMonthEndHubView
                slug="acme-us"
                legalEntityId={ENTITY_ID}
                month="2026-10"
                monthOptions={['2026-10']}
                onMonthChange={() => undefined}
                regime="us_gaap"
                fiscalYearEndMonth={12}
                checklist={SAMPLE_MONTH_CLOSE}
              />
            </OrgCurrencyProvider>
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    expect(body.querySelector('[data-testid="intl-month-end-live-checklist"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="intl-month-end-tabpanel-carry_forward"]')).toBeNull();

    // Switch to Carry-Forward tab via click -> checklist unmounts, carry_forward mounts
    await act(async () => {
      clickFakeNode(body.querySelector('[data-testid="intl-month-end-tab-carry_forward"]'));
    });
    expect(body.querySelector('[data-testid="intl-month-end-live-checklist"]')).toBeNull();
    expect(body.querySelector('[data-testid="intl-month-end-tabpanel-carry_forward"]')).not.toBeNull();
    expect(
      body.querySelector('[data-testid="intl-month-end-tab-carry_forward"]')?.getAttribute('aria-selected'),
    ).toBe('true');

    // Switch legalEntityId -> resets cleanly back to checklist
    await act(async () => {
      root.render(
        <QueryClientProvider client={testState.cache}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
            <OrgCurrencyProvider currency="USD">
              <InternationalMonthEndHubView
                slug="acme-us"
                legalEntityId="0190a000-0000-7000-8000-000000000999"
                month="2026-10"
                monthOptions={['2026-10']}
                onMonthChange={() => undefined}
                regime="us_gaap"
                fiscalYearEndMonth={12}
                checklist={SAMPLE_MONTH_CLOSE}
              />
            </OrgCurrencyProvider>
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    expect(body.querySelector('[data-testid="intl-month-end-live-checklist"]')).not.toBeNull();
    expect(body.querySelector('[data-testid="intl-month-end-tabpanel-carry_forward"]')).toBeNull();
  });

  it('preserves 100% Vietnam 5-tab Month-End Hub zero-regression and 1:1 EN/VI i18n key & placeholder parity', () => {
    testState.cache.setQueryData(['org', 'get', {}], {
      slug: 'vn-shop',
      role: 'owner',
      localizationPack: 'vn',
      countryCode: 'VN',
      baseCurrency: 'VND',
    });
    testState.cache.setQueryData(['org', 'get'], {
      slug: 'vn-shop',
      role: 'owner',
      localizationPack: 'vn',
      countryCode: 'VN',
      baseCurrency: 'VND',
    });
    testState.cache.setQueryData(
      ['financeMonthEnd', 'taxAuditDossierPreview', { scope: 'month', period: '2026-10', legalEntityId: ENTITY_ID }],
      {
        ...makeGlobalPreview('us_gaap', 'VND', false),
        regime: 'tt133',
        bookCurrency: 'VND',
        nonFilingBannerVi: TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
      },
    );

    const vnHtml = wrapRender(<MonthEndHubView slug="vn-shop" today={TODAY_MONTH} />, {
      locale: 'vi',
      currency: 'VND',
    });
    expect(vnHtml).not.toContain('data-testid="intl-month-end-hub"');
    expect(vnHtml).toContain('data-testid="month-end-tab-checklist"');
    expect(vnHtml).toContain('data-testid="month-end-tab-cross_audit"');
    expect(vnHtml).toContain('data-testid="month-end-tab-managerial_pnl"');
    expect(vnHtml).toContain('data-testid="month-end-tab-receipts"');
    expect(vnHtml).toContain('data-testid="month-end-tab-dossier"');

    // 1:1 EN/VI key and ICU placeholder parity for all 3 added namespaces
    const pairs = [
      [enMessages.financeMonthEndHub.intl.tabs, viMessages.financeMonthEndHub.intl.tabs, 'financeMonthEndHub.intl.tabs'],
      [
        enMessages.financeMonthEndHub.carryForward.export,
        viMessages.financeMonthEndHub.carryForward.export,
        'financeMonthEndHub.carryForward.export',
      ],
      [enMessages.taxAuditDossier.handover, viMessages.taxAuditDossier.handover, 'taxAuditDossier.handover'],
    ] as const;

    for (const [enObj, viObj, label] of pairs) {
      const enLeaves = collectLeafEntries(enObj);
      const viLeaves = collectLeafEntries(viObj);
      expect(viLeaves.map(([k]) => k), label).toEqual(enLeaves.map(([k]) => k));
      const viMap = new Map(viLeaves);
      for (const [k, enVal] of enLeaves) {
        const viVal = viMap.get(k) ?? '';
        expect(placeholdersOf(viVal), `${label}.${k}`).toEqual(placeholdersOf(enVal));
        expect(enVal, `${label}.${k} EN em dash`).not.toContain('\u2014');
        expect(viVal, `${label}.${k} VI em dash`).not.toContain('\u2014');
      }
    }
  });
});
