// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for the Unified Month-End Close Hub UI (Wave 64c, Refs #7891):
// covers KPI StatStrip, non-collapsible Hard Blocker strip, 6-pair Tax Risk Cross-Audit,
// Managerial P&L waterfall & breakdown, append-only Tax Filing Receipt archive permission gate,
// and Ly Month-End Summary card with full AI-off / budget-stop deterministic fallback.
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import { act, useState, type ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AiMeter,
  CapitalizationGuardReport,
  FinanceMonthEndSummaryOut,
  ManagerialPnlOut,
  MonthClose,
  TaxFilingReceiptListOut,
  TaxRiskAuditOut,
} from '@ludy/kernel-contract';
import {
  buildDeterministicMonthEndActions,
  filterManagerialPnlRows,
  pairTotalDiffAmount,
  resolveMonthEndHashTab,
  resolveMonthEndHubMonth,
  resolveMonthEndHubTab,
  resolveReceiptContentType,
  shortSha256,
  sortManagerialPnlRows,
  type MonthEndHubTab,
} from '../src/lib/month-end-hub.ts';
import { createScopedDomHarness, type FakeDomNode } from './fake-dom.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));
const recordedQueries = vi.hoisted(
  () => [] as Array<{ queryKey: unknown; enabled: unknown; refetchInterval: unknown; input?: unknown }>,
);
const capturedSheetProps = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
}));

vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQuery: (options: Parameters<typeof actual.useQuery>[0], clientArg?: Parameters<typeof actual.useQuery>[1]) => {
      recordedQueries.push({
        queryKey: options.queryKey,
        enabled: options.enabled,
        refetchInterval: options.refetchInterval,
        input: (options.meta as { input?: unknown } | undefined)?.input,
      });
      return actual.useQuery(options, clientArg);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: path,
            queryFn: () => Promise.reject(new Error('not fetched')),
            retryOnMount: false,
            meta: opts?.input !== undefined ? { input: opts.input } : undefined,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: cache.current,
    apiFetch: vi.fn(),
    errorMessage: String,
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '0190a000-0000-7000-8000-000000000001' }),
}));
vi.mock('../src/lib/stream-hook.ts', () => ({
  useStreamLive: () => false,
  pollEvery: () => 60_000,
  SAFETY_POLL_MS: 60_000,
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <>{children}</> : null),
  SheetContent: ({
    children,
    closeLabel,
    finalFocus,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    finalFocus?: unknown;
    [k: string]: unknown;
  }) => {
    capturedSheetProps.current = { closeLabel, finalFocus, ...rest };
    return (
      <div role="dialog" aria-label={closeLabel} {...rest}>
        {children}
      </div>
    );
  },
  SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <h2 {...rest}>{children}</h2>
  ),
  SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { CrossAuditPanel, MonthEndHubView } = await import('../src/routes/month-end-hub.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

const TODAY = new Date(2026, 10, 22);
const ENTITY_ID = '0190a000-0000-7000-8000-000000000001';

const SAMPLE_AUDIT: TaxRiskAuditOut = {
  month: '2026-10',
  legalEntityId: ENTITY_ID,
  regime: 'tt99',
  score: 75,
  riskBand: 'needs_review',
  counts: { high: 1, medium: 1, low: 0, hardBlockers: 1 },
  pairs: [
    {
      key: 'invoices_vat',
      status: 'finding',
      highestSeverity: 'high',
      findings: [
        {
          pair: 'invoices_vat',
          code: 'portal_invoice_mismatch',
          severity: 'high',
          hardBlocker: true,
          count: 2,
          amount: '15000000',
        },
      ],
    },
    {
      key: 'vat_ledger',
      status: 'clean',
      highestSeverity: null,
      findings: [],
    },
    {
      key: 'bank_cash_arap',
      status: 'finding',
      highestSeverity: 'medium',
      findings: [
        {
          pair: 'bank_cash_arap',
          code: 'unbooked_bank_lines',
          severity: 'medium',
          hardBlocker: false,
          count: 3,
          amount: '4200000',
        },
      ],
    },
    {
      key: 'payroll_ledger',
      status: 'clean',
      highestSeverity: null,
      findings: [],
    },
    {
      key: 'stock_ledger',
      status: 'not_applicable',
      highestSeverity: null,
      findings: [],
    },
    {
      key: 'cash_threshold_unusual',
      status: 'clean',
      highestSeverity: null,
      findings: [],
    },
  ],
  findings: [
    {
      pair: 'invoices_vat',
      code: 'portal_invoice_mismatch',
      severity: 'high',
      hardBlocker: true,
      count: 2,
      amount: '15000000',
    },
    {
      pair: 'bank_cash_arap',
      code: 'unbooked_bank_lines',
      severity: 'medium',
      hardBlocker: false,
      count: 3,
      amount: '4200000',
    },
  ],
};

const SAMPLE_PNL: ManagerialPnlOut = {
  month: '2026-10',
  legalEntityId: ENTITY_ID,
  regime: 'tt99',
  stockClosePending: false,
  summary: {
    grossRevenue: '520000000',
    revenueDeductions: '20000000',
    netRevenue: '500000000',
    cogs: '300000000',
    grossProfit: '200000000',
    grossMarginPct: '40.00',
    sellingExpenses: '50000000',
    adminExpenses: '30000000',
    operatingExpenses: '80000000',
    operatingContribution: '120000000',
    operatingContributionLabel: 'Operating Contribution (before financial income 515 / expense 635)',
    operatingContributionMarginPct: '24.00',
  },
  comparison: null,
  byChannel: [
    {
      channel: 'shopee',
      netRevenue: '300000000',
      cogs: '180000000',
      grossProfit: '120000000',
      grossMarginPct: '40.00',
      platformFees: '24000000',
      contributionAfterFees: '96000000',
      revenueSharePct: '60.00',
    },
    {
      channel: 'direct',
      netRevenue: '150000000',
      cogs: '90000000',
      grossProfit: '60000000',
      grossMarginPct: '40.00',
      platformFees: '0',
      contributionAfterFees: '60000000',
      revenueSharePct: '30.00',
    },
    {
      channel: 'unattributed',
      netRevenue: '50000000',
      cogs: '30000000',
      grossProfit: '20000000',
      grossMarginPct: '40.00',
      platformFees: '0',
      contributionAfterFees: '20000000',
      revenueSharePct: '10.00',
    },
  ],
  bySku: [
    {
      itemId: '0190a000-0000-7000-8000-000000000010',
      skuCode: 'SKU-01',
      itemName: 'Ca phe rang xay 500g',
      kind: 'item',
      netRevenue: '350000000',
      cogs: '210000000',
      grossProfit: '140000000',
      grossMarginPct: '40.00',
      revenueSharePct: '70.00',
    },
    {
      itemId: null,
      skuCode: null,
      itemName: 'Unattributed',
      kind: 'unattributed',
      netRevenue: '150000000',
      cogs: '90000000',
      grossProfit: '60000000',
      grossMarginPct: '40.00',
      revenueSharePct: '30.00',
    },
  ],
  byCustomer: [
    {
      partyId: '0190a000-0000-7000-8000-000000000020',
      customerName: 'Cong ty TNHH Minh Phat',
      kind: 'customer',
      netRevenue: '200000000',
      cogs: '120000000',
      grossProfit: '80000000',
      grossMarginPct: '40.00',
      revenueSharePct: '40.00',
    },
  ],
};

const SAMPLE_RECEIPTS: TaxFilingReceiptListOut = {
  legalEntityId: ENTITY_ID,
  period: '2026-10',
  filingStatus: 'receipt_stored',
  receipts: [
    {
      id: '0190a000-0000-7000-8000-000000000099',
      legalEntityId: ENTITY_ID,
      period: '2026-10',
      returnKind: 'vat_01_gtgt',
      fileId: '0190a000-0000-7000-8000-000000000088',
      fileSha256: 'a'.repeat(64),
      fileName: 'TB01-AC-2026-10.pdf',
      contentType: 'application/pdf',
      receiptNumber: '1102026000999',
      submittedOn: '2026-11-18',
      supersedesReceiptId: null,
      supersededByReceiptId: null,
      recordedBy: '0190a000-0000-7000-8000-000000000005',
      createdAt: '2026-11-18T10:00:00Z',
    },
  ],
};

const SAMPLE_CHECKLIST: MonthClose = {
  month: '2026-10',
  legalEntityId: ENTITY_ID,
  items: [
    { key: 'proposals', count: 0, period: null },
    { key: 'invoices', count: 2, period: '2026-10' },
    { key: 'bank', count: 3, period: null },
    { key: 'lock', count: 1, period: null },
  ],
};

const SAMPLE_LY_AI: FinanceMonthEndSummaryOut = {
  ai: 'used',
  summary: 'Resolve the 2 portal invoice mismatches first, then book the 3 remaining bank lines before locking October.',
  topActions: [
    { actionKey: 'invoices_vat', reason: 'Fix 2 tax portal invoice mismatches before locking.' },
    { actionKey: 'bank_cash_arap', reason: 'Book 3 remaining bank statement lines.' },
  ],
  fallback: false,
};

async function renderHub(opts: {
  locale?: 'vi' | 'en';
  initialTab?: MonthEndHubTab;
  initialEntry?: string;
  role?: 'owner' | 'admin' | 'member' | 'viewer';
  aiMeter?: Pick<AiMeter, 'aiOn' | 'state' | 'resetAt'>;
  summary?: FinanceMonthEndSummaryOut | null;
  capGuard?: CapitalizationGuardReport | null;
  localizationPack?: 'vn' | 'global' | undefined;
  today?: Date | undefined;
  audit?: TaxRiskAuditOut | undefined;
}): Promise<string> {
  recordedQueries.length = 0;
  capturedSheetProps.current = null;
  cache.current.clear();
  cache.current.setQueryData(['org', 'get'], {
    slug: 'demo',
    role: opts.role ?? 'owner',
    ...(opts.localizationPack ? { localizationPack: opts.localizationPack } : {}),
  });
  if (opts.localizationPack === 'global') {
    cache.current.setQueryData(['booksRegime', 'effective'], {
      regime: 'us_gaap',
      version: '2026.1',
      fiscalYearEndMonth: 12,
      countryPreset: { countryCode: 'US', defaultCurrency: 'USD' },
    });
  }
  cache.current.setQueryData(['financeMonthClose', 'get'], SAMPLE_CHECKLIST);
  cache.current.setQueryData(['financeMonthEnd', 'crossAudit'], opts.audit ?? SAMPLE_AUDIT);
  cache.current.setQueryData(['financeMonthEnd', 'managerialPnl'], SAMPLE_PNL);
  cache.current.setQueryData(['financeMonthEnd', 'taxFilingReceipts', 'list'], SAMPLE_RECEIPTS);
  if (opts.aiMeter) {
    cache.current.setQueryData(['ai', 'meter'], opts.aiMeter);
  }
  if (opts.summary) {
    cache.current.setQueryData(['financeMonthEnd', 'summary'], opts.summary);
  }
  if (opts.capGuard) {
    cache.current.setQueryData(['fixedAssets', 'capitalizationGuard'], opts.capGuard);
  }

  const locale = opts.locale ?? 'vi';
  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={cache.current}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <MonthEndHubView slug="demo" today={opts.today ?? TODAY} initialTab={opts.initialTab} />
        </IntlProvider>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: [opts.initialEntry ?? '/'] }),
  });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

beforeEach(() => {
  cache.current?.clear();
});

describe('month-end-hub pure helpers', () => {
  it('ranks deterministic fallback actions with hard blockers first, then severity and pair order', () => {
    const actions = buildDeterministicMonthEndActions(SAMPLE_AUDIT, 'not_filed');
    expect(actions.map((a) => a.actionKey)).toEqual(['invoices_vat', 'bank_cash_arap', 'file_vat_return']);
    expect(actions[0]?.hardBlocker).toBe(true);
  });

  it('returns lock_period fallback when all 6 pairs are clean and receipt is stored', () => {
    const cleanAudit: TaxRiskAuditOut = {
      ...SAMPLE_AUDIT,
      score: 100,
      riskBand: 'low_risk',
      counts: { high: 0, medium: 0, low: 0, hardBlockers: 0 },
      pairs: SAMPLE_AUDIT.pairs.map((p) => ({ ...p, status: 'clean', highestSeverity: null, findings: [] })),
      findings: [],
    };
    const actions = buildDeterministicMonthEndActions(cleanAudit, 'receipt_stored');
    expect(actions.map((a) => a.actionKey)).toEqual(['lock_period']);

    // Truncated Pair 7 scan must recommend manual CIT/Decree 441 review instead of locking the period (#12113).
    const truncatedCleanAudit: TaxRiskAuditOut = {
      ...cleanAudit,
      pairs: [
        ...cleanAudit.pairs,
        {
          key: 'cit_deductibility_provisional',
          status: 'clean',
          highestSeverity: null,
          findings: [],
        },
      ],
      decree441Truncated: true,
    };
    const truncatedActions = buildDeterministicMonthEndActions(truncatedCleanAudit, 'receipt_stored');
    expect(truncatedActions.map((a) => a.actionKey)).toEqual(['cit_deductibility_provisional']);

    const noDataAudit: TaxRiskAuditOut = {
      ...cleanAudit,
      hasData: false,
      score: 0,
      riskBand: 'no_data',
      pairs: cleanAudit.pairs.map((p) => ({ ...p, status: 'not_applicable', highestSeverity: null, findings: [] })),
    };
    expect(buildDeterministicMonthEndActions(noDataAudit, 'not_filed').map((a) => a.actionKey)).toEqual([
      'bank_cash_arap',
      'invoices_vat',
    ]);
    expect(
      buildDeterministicMonthEndActions(noDataAudit, 'not_filed', { isGlobalOrg: true }).map((a) => a.actionKey),
    ).toEqual(['bank_cash_arap']);
  });

  it('sums pair finding amounts with decimal.js precision and keeps unattributed rows pinned at bottom when sorting', () => {
    expect(pairTotalDiffAmount(SAMPLE_AUDIT.pairs[0]!)).toBe('15000000');
    expect(pairTotalDiffAmount(SAMPLE_AUDIT.pairs[1]!)).toBeNull();

    const sortedAsc = sortManagerialPnlRows(SAMPLE_PNL.byChannel, 'netRevenue', 'asc');
    expect(sortedAsc.map((r) => r.channel)).toEqual(['direct', 'shopee', 'unattributed']);

    const filtered = filterManagerialPnlRows(SAMPLE_PNL.byChannel, 'shopee');
    expect(filtered.map((r) => r.channel)).toEqual(['shopee']);
  });

  it('validates receipt MIME types and formats short SHA-256 hashes', () => {
    const pdf = new File(['%PDF-1.4'], 'receipt.pdf', { type: 'application/pdf' });
    const xml = new File(['<xml/>'], 'receipt.xml', { type: '' });
    const txt = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    expect(resolveReceiptContentType(pdf)).toBe('application/pdf');
    expect(resolveReceiptContentType(xml)).toBe('application/xml');
    expect(resolveReceiptContentType(txt)).toBeNull();
    expect(shortSha256('a'.repeat(64))).toBe('aaaaaaaa...aaaaaaaa');
  });
});

describe('MonthEndHubView rendering', () => {
  it('renders StatStrip, non-collapsible Hard Blocker Strip, and 6-pair Cross-Audit with drill-down links', async () => {
    const html = await renderHub({
      locale: 'en',
      initialTab: 'cross_audit',
      aiMeter: { aiOn: true, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
      summary: SAMPLE_LY_AI,
    });

    expect(html).toContain('data-testid="month-end-stat-strip"');
    expect(html).toContain('75/100');
    expect(html).toContain('40.00%');
    expect(html).toContain('1 receipts');
    expect(html).toContain('1/4 done');
    expect(html).toContain('TT99');

    // Non-collapsible hard blocker strip is visible.
    expect(html).toContain('data-testid="month-end-hard-blockers"');
    expect(html).toContain('data-testid="hard-blocker-portal_invoice_mismatch"');

    // All 6 pairs render with direct fix links.
    expect(html).toContain('data-testid="cross-audit-pair-invoices_vat"');
    expect(html).toContain('data-testid="cross-audit-pair-vat_ledger"');
    expect(html).toContain('data-testid="cross-audit-pair-bank_cash_arap"');
    expect(html).toContain('data-testid="cross-audit-pair-payroll_ledger"');
    expect(html).toContain('data-testid="cross-audit-pair-stock_ledger"');
    expect(html).toContain('data-testid="cross-audit-pair-cash_threshold_unusual"');
    expect(html).toContain('href="/demo/portal-invoices?period=2026-10"');

    // Ly AI summary rendered in AI mode.
    expect(html).toContain('data-testid="month-end-ly-summary"');
    expect(html).toContain('data-ai-mode="ai"');
    expect(html).toContain('Resolve the 2 portal invoice mismatches first');
    expect(html.toLowerCase()).not.toContain('assistant');
  });

  it('renders deterministic fallback summary when AI is off and never calls Ly an assistant', async () => {
    const viHtml = await renderHub({
      locale: 'vi',
      initialTab: 'cross_audit',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
      summary: null,
    });

    expect(viHtml).toContain('data-ai-mode="fallback"');
    expect(viHtml).toContain('AI đang tắt');
    expect(viHtml).toContain('data-testid="month-end-top-action-invoices_vat"');
    expect(viHtml).toContain('data-testid="month-end-top-action-bank_cash_arap"');
    expect(viHtml.toLowerCase()).not.toContain('trợ lý');
  });

  it('renders Managerial P&L waterfall, FilterBar, and channel reconciliation table', async () => {
    const html = await renderHub({
      locale: 'vi',
      initialTab: 'managerial_pnl',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
    });

    expect(html).toContain('data-testid="month-end-managerial-pnl-panel"');
    expect(html).toContain('data-testid="managerial-pnl-search"');
    expect(html).toContain('data-testid="managerial-pnl-table-channel"');
    expect(html).toContain('data-testid="pnl-channel-row-shopee"');
    expect(html).toContain('data-testid="pnl-channel-row-unattributed"');
  });

  it('gates Tax Filing Receipt upload on finance.vat.file permission and shows SHA-256 & immutable badge', async () => {
    const ownerHtml = await renderHub({
      locale: 'vi',
      initialTab: 'receipts',
      role: 'owner',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
    });

    expect(ownerHtml).toContain('data-testid="receipt-upload-form"');
    expect(ownerHtml).toContain('data-testid="receipt-immutable-badge"');
    expect(ownerHtml).toContain('TB01-AC-2026-10.pdf');
    expect(ownerHtml).toContain('aaaaaaaa...aaaaaaaa');
    expect(ownerHtml).toContain('data-testid="receipt-download-0190a000-0000-7000-8000-000000000099"');

    const viewerHtml = await renderHub({
      locale: 'vi',
      initialTab: 'receipts',
      role: 'viewer',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
    });

    expect(viewerHtml).not.toContain('data-testid="receipt-upload-form"');
    expect(viewerHtml).toContain('data-testid="receipt-no-permission"');
    expect(viewerHtml).toContain('TB01-AC-2026-10.pdf');
  });

  it('defaults submittedOn to Asia/Ho_Chi_Minh calendar date across the 00:00-06:59 VN timezone boundary', async () => {
    const extractSubmittedOnValue = (html: string): string | null => {
      const match = /<input[^>]*data-testid="receipt-submitted-on"[^>]*>/i.exec(html);
      const valueMatch = match?.[0] ? /value="([^"]+)"/.exec(match[0]) : null;
      return valueMatch?.[1] ?? null;
    };

    // 2026-11-18T17:00:00Z is 2026-11-19 00:00:00 Asia/Ho_Chi_Minh (previous day in UTC).
    const vnMidnight = await renderHub({
      locale: 'vi',
      initialTab: 'receipts',
      role: 'owner',
      today: new Date('2026-11-18T17:00:00.000Z'),
    });
    expect(extractSubmittedOnValue(vnMidnight)).toBe('19/11/2026');

    // 2026-11-18T23:59:59Z is 2026-11-19 06:59:59 Asia/Ho_Chi_Minh (still previous day in UTC).
    const vnEarlyMorning = await renderHub({
      locale: 'vi',
      initialTab: 'receipts',
      role: 'owner',
      today: new Date('2026-11-18T23:59:59.000Z'),
    });
    expect(extractSubmittedOnValue(vnEarlyMorning)).toBe('19/11/2026');

    // 2026-11-18T16:59:59Z is 2026-11-18 23:59:59 Asia/Ho_Chi_Minh (same calendar day).
    const vnLateNight = await renderHub({
      locale: 'vi',
      initialTab: 'receipts',
      role: 'owner',
      today: new Date('2026-11-18T16:59:59.000Z'),
    });
    expect(extractSubmittedOnValue(vnLateNight)).toBe('18/11/2026');

    // 2026-11-19T00:00:00Z is 2026-11-19 07:00:00 Asia/Ho_Chi_Minh.
    const vnSevenAm = await renderHub({
      locale: 'vi',
      initialTab: 'receipts',
      role: 'owner',
      today: new Date('2026-11-19T00:00:00.000Z'),
    });
    expect(extractSubmittedOnValue(vnSevenAm)).toBe('19/11/2026');
  });

  it('uses plain Vietnamese and consistent approval-queue and month-close copy across Accounting (#8290)', async () => {
    const viMessages = catalog('vi') as {
      financeMonthEndHub: Record<string, unknown>;
      inbox: { queueRegion: string };
      salesInvoices: { issueAwaiting: string };
      vouchers: { form: { intro: string } };
      stock: { closeMonth: string; closeSubmit: string; closeDirectSubmit: string };
      financeCosting: { stockClosePendingNotice: string; stats: { stockPendingHint: string } };
    };

    const hubCopy = JSON.stringify(viMessages.financeMonthEndHub);
    expect(hubCopy).not.toContain('Hộp duyệt');
    expect(hubCopy).not.toContain('Hộp thư');
    expect(hubCopy).not.toContain('Tóm tắt xác định');
    expect(hubCopy).not.toContain('Lưu trữ bất biến');
    expect(hubCopy).not.toContain('finance.vat.file');
    expect(hubCopy).not.toContain('Chốt kỳ kho');
    expect(hubCopy).not.toContain('khóa sổ kỳ');
    expect(hubCopy.toLowerCase()).not.toContain('biên nhận nộp thuế');
    expect(hubCopy).toContain('Chứng từ chờ duyệt');
    expect(hubCopy).toContain('Tóm tắt tự động');
    expect(hubCopy).toContain('Lưu trữ không thể sửa xóa');
    expect(hubCopy).toContain('Trạng thái nộp tờ khai tháng này');
    expect(hubCopy).toContain('đạt hoặc vượt ngưỡng');
    expect(hubCopy).toContain('số tiền bất thường');
    expect(hubCopy).toContain('Bút toán lương đã đảo');

    expect(viMessages.inbox.queueRegion).toBe('Danh sách chứng từ chờ duyệt');
    expect(viMessages.salesInvoices.issueAwaiting).toContain('Chứng từ chờ duyệt');
    expect(viMessages.salesInvoices.issueAwaiting).not.toContain('Hộp thư');
    expect(viMessages.vouchers.form.intro).toContain('Chứng từ chờ duyệt');
    expect(viMessages.vouchers.form.intro).not.toContain('Hộp duyệt');

    expect(viMessages.stock.closeMonth).toContain('Chốt sổ kho');
    expect(viMessages.stock.closeSubmit).toContain('chốt sổ kho');
    expect(viMessages.stock.closeDirectSubmit).toContain('Chốt sổ kho');
    expect(viMessages.financeCosting.stockClosePendingNotice).toContain('chốt sổ kho');
    expect(viMessages.financeCosting.stockClosePendingNotice).not.toContain('Đóng kỳ kho');
    expect(viMessages.financeCosting.stats.stockPendingHint).toBe('Chưa chốt sổ kho');

    const viHtml = await renderHub({
      locale: 'vi',
      initialTab: 'receipts',
      role: 'viewer',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
    });
    expect(viHtml).toContain('Lưu trữ không thể sửa xóa');
    expect(viHtml).toContain('Trạng thái nộp tờ khai tháng này');
    expect(viHtml).not.toContain('finance.vat.file');
    expect(viHtml).not.toContain('Tóm tắt xác định');
  });

  it('resolves #receipts hash and wires matching id, aria-controls, and aria-labelledby on tabs (#8356)', async () => {
    expect(resolveMonthEndHashTab('#receipts')).toBe('receipts');
    expect(resolveMonthEndHashTab('receipts')).toBe('receipts');
    expect(resolveMonthEndHashTab('#unknown')).toBeNull();
    expect(resolveMonthEndHubTab('?tab=cross_audit', '#receipts')).toBe('receipts');
    expect(resolveMonthEndHubTab('?tab=managerial_pnl', '')).toBe('managerial_pnl');
    expect(resolveMonthEndHubTab('', '')).toBe('cross_audit');

    const receiptsHtml = await renderHub({
      locale: 'vi',
      initialEntry: '/#receipts',
      role: 'owner',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
    });

    expect(receiptsHtml).toContain('data-slot="tabs"');
    expect(receiptsHtml).toContain('data-slot="tabs-list"');
    expect(receiptsHtml).toContain('data-slot="tabs-trigger"');
    expect(receiptsHtml).toContain('data-slot="tabs-content"');
    expect(receiptsHtml).toContain('id="month-end-tab-receipts"');
    expect(receiptsHtml).toContain('aria-controls="month-end-tabpanel-receipts"');
    expect(receiptsHtml).toContain('id="month-end-tabpanel-receipts"');
    expect(receiptsHtml).toContain('aria-labelledby="month-end-tab-receipts"');
    expect(receiptsHtml).not.toContain('aria-controls="month-end-tabpanel-cross_audit"');
  });

  it('gates inactive tab queries and 60s polling on activeTab (#8356)', async () => {
    await renderHub({
      locale: 'vi',
      initialTab: 'cross_audit',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
    });

    const findQuery = (prefix: string[]) =>
      recordedQueries.find((q) => {
        const key = q.queryKey;
        return Array.isArray(key) && prefix.every((p, idx) => key[idx] === p);
      });

    expect(findQuery(['financeMonthEnd', 'crossAudit'])).toMatchObject({ enabled: true, refetchInterval: 60_000 });
    expect(findQuery(['financeMonthEnd', 'managerialPnl'])).toMatchObject({ enabled: false, refetchInterval: false });
    expect(findQuery(['financeMonthEnd', 'taxFilingReceipts', 'list'])).toMatchObject({ enabled: false, refetchInterval: false });
    expect(findQuery(['financeMonthClose', 'get'])).toMatchObject({ enabled: false, refetchInterval: false });

    await renderHub({
      locale: 'vi',
      initialTab: 'managerial_pnl',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
    });

    expect(findQuery(['financeMonthEnd', 'managerialPnl'])).toMatchObject({ enabled: true, refetchInterval: 60_000 });
    expect(findQuery(['financeMonthEnd', 'crossAudit'])).toMatchObject({ enabled: true, refetchInterval: false });
    expect(findQuery(['financeMonthEnd', 'taxFilingReceipts', 'list'])).toMatchObject({ enabled: false, refetchInterval: false });
    expect(findQuery(['financeMonthClose', 'get'])).toMatchObject({ enabled: false, refetchInterval: false });
  });

  it('resolves valid ?month=YYYY-MM query param and rejects invalid values (#9672)', () => {
    expect(resolveMonthEndHubMonth('?tab=cross_audit&month=2026-12')).toBe('2026-12');
    expect(resolveMonthEndHubMonth('?month=2026-01')).toBe('2026-01');
    expect(resolveMonthEndHubMonth('?month=2026-13')).toBeNull();
    expect(resolveMonthEndHubMonth('?month=not-a-month')).toBeNull();
    expect(resolveMonthEndHubMonth('')).toBeNull();
  });

  it('surfaces compact TT45 capitalization guard alert badge with includeAi:false and Fixed Assets deep-link (#10817)', async () => {
    const capGuard: CapitalizationGuardReport = {
      legalEntityId: ENTITY_ID,
      regime: 'tt99',
      chartVersion: 'tt99-v1',
      fromDate: '2026-10-01',
      toDate: '2026-10-31',
      thresholds: { tscdMinVnd: '30000000', prepaidMinVnd: '10000000', prepaidMaxVnd: '29999999' },
      summary: {
        totalCandidates: 2,
        tscdCount: 1,
        prepaidCount: 1,
        totalAtRiskVnd: '63000000',
        tscdExposureVnd: '45000000',
        prepaidExposureVnd: '18000000',
        truncated: false,
      },
      ai: 'off',
      fallback: true,
      candidates: [],
    };
    const html = await renderHub({
      locale: 'vi',
      initialTab: 'cross_audit',
      aiMeter: { aiOn: true, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
      capGuard,
    });
    expect(html).toContain('data-testid="month-end-cap-guard-alert"');
    expect(html).toContain('data-testid="month-end-cap-guard-link"');
    expect(html).toContain('href="/demo/fixed-assets?period=2026-10#capitalization-guard"');
    expect(html).toMatch(/63[.,\s]000[.,\s]000/);

    const capQuery = recordedQueries.find(
      (q) => Array.isArray(q.queryKey) && q.queryKey[0] === 'fixedAssets' && q.queryKey[1] === 'capitalizationGuard',
    );
    expect(capQuery?.enabled).toBe(true);
    expect((capQuery?.input as { includeAi?: boolean; period?: string } | undefined)?.includeAi).toBe(false);
    expect((capQuery?.input as { includeAi?: boolean; period?: string } | undefined)?.period).toBe('2026-10');

    // Hidden cleanly when 0 candidates exist.
    const cleanHtml = await renderHub({
      locale: 'vi',
      initialTab: 'cross_audit',
      capGuard: {
        ...capGuard,
        summary: {
          totalCandidates: 0,
          tscdCount: 0,
          prepaidCount: 0,
          totalAtRiskVnd: '0',
          tscdExposureVnd: '0',
          prepaidExposureVnd: '0',
          truncated: false,
        },
      },
    });
    expect(cleanHtml).not.toContain('data-testid="month-end-cap-guard-alert"');
  });

  it('registers the dossier tab in MONTH_END_HUB_TABS and mounts TbSupportingDossierPanel only when active (#11097)', async () => {
    expect(resolveMonthEndHubTab('?tab=dossier', '')).toBe('dossier');
    expect(resolveMonthEndHashTab('#dossier')).toBe('dossier');

    const dossierHtml = await renderHub({
      locale: 'vi',
      initialTab: 'dossier',
      role: 'owner',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
    });
    expect(dossierHtml).toContain('id="month-end-tab-dossier"');
    expect(dossierHtml).toContain('aria-controls="month-end-tabpanel-dossier"');
    expect(dossierHtml).toContain('data-testid="tb-supporting-dossier-panel"');

    const crossAuditHtml = await renderHub({
      locale: 'vi',
      initialTab: 'cross_audit',
      role: 'owner',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
    });
    expect(crossAuditHtml).toContain('id="month-end-tab-dossier"');
    expect(crossAuditHtml).not.toContain('data-testid="tb-supporting-dossier-panel"');
  });

  it('renders International Period-Close Hub for Global orgs without firing VN HTKK/CIT queries while keeping Vietnam orgs unchanged (#11156, #12017)', async () => {
    const globalHtml = await renderHub({
      locale: 'en',
      initialTab: 'cross_audit',
      localizationPack: 'global',
      aiMeter: { aiOn: true, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
      summary: SAMPLE_LY_AI,
    });
    expect(globalHtml).toContain('data-testid="intl-month-end-hub"');
    expect(globalHtml).toContain('US GAAP');
    expect(globalHtml).toContain('1000/1010');
    expect(globalHtml).not.toContain('data-testid="month-end-stat-strip"');
    expect(globalHtml).not.toContain('data-testid="month-end-hard-blockers"');

    // Live deterministic financeMonthClose powers the Global hub; VN HTKK/CIT queries stay gated off.
    const monthCloseQueries = recordedQueries.filter(
      (q) => Array.isArray(q.queryKey) && q.queryKey[0] === 'financeMonthClose',
    );
    expect(monthCloseQueries.length).toBeGreaterThan(0);
    for (const q of monthCloseQueries) {
      expect(q.enabled).toBe(true);
    }

    // Periodic Operations is not country-specific and is on the Global checklist tab too (#12743).
    const periodicQueries = recordedQueries.filter(
      (q) => Array.isArray(q.queryKey) && q.queryKey[0] === 'financePeriodic',
    );
    expect(periodicQueries.length).toBeGreaterThan(0);
    for (const q of periodicQueries) {
      expect(q.enabled).toBe(true);
    }

    // No Vietnam HTKK/CIT queries fire for Global orgs.
    const gatedQueries = recordedQueries.filter(
      (q) =>
        Array.isArray(q.queryKey) &&
        q.queryKey[0] !== 'org' &&
        q.queryKey[0] !== 'ai' &&
        q.queryKey[0] !== 'booksRegime' &&
        q.queryKey[0] !== 'financeMonthClose' &&
        q.queryKey[0] !== 'financePeriodic',
    );
    expect(gatedQueries.length).toBeGreaterThan(0);
    for (const q of gatedQueries) {
      expect(q.enabled).toBe(false);
    }

    const vnHtml = await renderHub({
      locale: 'en',
      initialTab: 'cross_audit',
      localizationPack: 'vn',
      aiMeter: { aiOn: true, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
      summary: SAMPLE_LY_AI,
    });
    expect(vnHtml).not.toContain('data-testid="intl-month-end-hub"');
    expect(vnHtml).toContain('data-testid="month-end-stat-strip"');
  });

  it('suppresses cached AI summary and top actions when AI is off or budget-stopped (#11233)', async () => {
    const aiOffHtml = await renderHub({
      locale: 'en',
      initialTab: 'cross_audit',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
      summary: SAMPLE_LY_AI,
    });
    expect(aiOffHtml).toContain('data-ai-mode="fallback"');
    expect(aiOffHtml).not.toContain(SAMPLE_LY_AI.summary);
    expect(aiOffHtml).not.toContain('Fix 2 tax portal invoice mismatches before locking.');
    expect(aiOffHtml).toContain('data-testid="month-end-top-action-invoices_vat"');
    expect(aiOffHtml).toContain('data-testid="month-end-top-action-bank_cash_arap"');

    const budgetStopHtml = await renderHub({
      locale: 'en',
      initialTab: 'cross_audit',
      aiMeter: { aiOn: true, state: 'stop', resetAt: '2026-12-01T00:00:00Z' },
      summary: SAMPLE_LY_AI,
    });
    expect(budgetStopHtml).toContain('data-ai-mode="fallback"');
    expect(budgetStopHtml).not.toContain(SAMPLE_LY_AI.summary);
    expect(budgetStopHtml).not.toContain('Book 3 remaining bank statement lines.');
    expect(budgetStopHtml).toContain('data-testid="month-end-top-action-invoices_vat"');
  });

  it('renders keyboard-focusable table scroll region and sr-only caption on Managerial P&L table (#11233)', async () => {
    const html = await renderHub({
      locale: 'vi',
      initialTab: 'managerial_pnl',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
    });
    const regionMatch = /<div[^>]*data-slot="table-container"[^>]*>/i.exec(html);
    expect(regionMatch?.[0]).toBeTruthy();
    expect(regionMatch?.[0]).toContain('tabindex="0"');
    expect(regionMatch?.[0]).toContain('role="region"');
    const labelledBy = /aria-labelledby="([^"]+)"/.exec(regionMatch?.[0] ?? '')?.[1];
    expect(labelledBy).toBeTruthy();
    expect(html).toContain(`id="${labelledBy}"`);
    expect(html).toMatch(/<caption[^>]*data-slot="table-caption"[^>]*class="[^"]*sr-only[^"]*"[^>]*>/);
  });

  it('shows honest no_data state in LySummaryCard, StatStrip, and CrossAuditPanel when AI is off (#13707)', async () => {
    const noDataAudit: TaxRiskAuditOut = {
      ...SAMPLE_AUDIT,
      month: '2026-12',
      hasData: false,
      score: 0,
      riskBand: 'no_data',
      counts: { high: 0, medium: 0, low: 0, hardBlockers: 0 },
      pairs: SAMPLE_AUDIT.pairs.map((p) => ({
        ...p,
        status: 'not_applicable' as const,
        highestSeverity: null,
        findings: [],
      })),
      findings: [],
    };

    const viHtml = await renderHub({
      locale: 'vi',
      initialTab: 'cross_audit',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
      audit: noDataAudit,
    });
    expect(viHtml).toContain('--/100');
    expect(viHtml).toContain('Chưa có dữ liệu');
    const summaryVi = /<p[^>]*data-testid="month-end-ly-summary-text"[^>]*>[\s\S]*?<\/p>/.exec(viHtml)?.[0] ?? '';
    expect(summaryVi).toContain('Chưa có dữ liệu kế toán');
    expect(summaryVi).not.toContain('Tất cả 7 nhóm kiểm tra đều khớp');
    expect(viHtml).toContain('data-testid="month-end-top-action-bank_cash_arap"');
    expect(viHtml).toContain('data-testid="month-end-top-action-invoices_vat"');
    expect(viHtml).not.toContain('data-testid="month-end-top-action-lock_period"');
    expect(viHtml).not.toContain('data-testid="month-end-top-action-file_vat_return"');
    expect(viHtml).toContain('data-testid="cross-audit-no-data"');
    expect(viHtml).toContain('data-testid="cross-audit-cta-inbox"');
    expect(viHtml).toContain('data-testid="cross-audit-cta-bank"');
    expect(viHtml).toContain('data-testid="cross-audit-cta-portal-invoices"');
  });

  it('discloses truncated Decree 441 scans on Pair 7 without rendering a green Clean badge (#12113)', async () => {
    const baseCleanAudit: TaxRiskAuditOut = {
      ...SAMPLE_AUDIT,
      month: '2026-12',
      score: 100,
      riskBand: 'low_risk',
      counts: { high: 0, medium: 0, low: 0, hardBlockers: 0 },
      pairs: [
        ...SAMPLE_AUDIT.pairs.map((p) => ({ ...p, status: 'clean' as const, highestSeverity: null, findings: [] })),
        {
          key: 'cit_deductibility_provisional',
          status: 'clean',
          highestSeverity: null,
          findings: [],
        },
      ],
      findings: [],
    };

    const truncatedByFlag: TaxRiskAuditOut = {
      ...baseCleanAudit,
      decree441Truncated: true,
    };

    const truncatedByScanObj: TaxRiskAuditOut = {
      ...baseCleanAudit,
      decree441Scan: {
        vouchersScanned: 10_000,
        purchaseDocumentsScanned: 10_000,
        vouchersTruncated: true,
        purchaseDocumentsTruncated: false,
        truncated: true,
      },
    };

    for (const auditVariant of [truncatedByFlag, truncatedByScanObj]) {
      const viHtml = await renderHub({
        locale: 'vi',
        initialTab: 'cross_audit',
        aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
        audit: auditVariant,
      });
      const pair7Vi = viHtml.slice(viHtml.indexOf('data-testid="cross-audit-pair-cit_deductibility_provisional"'));
      expect(pair7Vi).toContain('data-testid="pair-status-cit_deductibility_provisional"');
      expect(pair7Vi).toContain('data-partial-scan="true"');
      expect(pair7Vi).toContain('Quét chưa đủ');
      expect(pair7Vi).not.toContain('Đã khớp');
      expect(pair7Vi).toContain('data-testid="cross-audit-decree441-truncated-note"');
      expect(pair7Vi).toContain('role="status"');
      expect(pair7Vi).toContain('data-testid="cross-audit-decree441-risk-control-link"');
      expect(pair7Vi).toContain('href="/demo/accounting/risk-control"');
      expect(pair7Vi).toContain('min-h-11');
      // StatStrip also avoids showing a misleading green low_risk badge when Pair 7 Decree 441 scan is truncated
      const statBandVi = /<[^>]*data-testid="stat-risk-band"[^>]*>[^<]*</.exec(viHtml)?.[0] ?? '';
      expect(statBandVi).toContain('data-partial-scan="true"');
      expect(statBandVi).toContain('Quét chưa đủ');
      // LySummaryCard never contradicts Pair 7 by claiming all pairs are clean or recommending lock_period
      const summaryVi = /<p[^>]*data-testid="month-end-ly-summary-text"[^>]*>[\s\S]*?<\/p>/.exec(viHtml)?.[0] ?? '';
      expect(summaryVi).toContain('Quét NĐ 441 chạm giới hạn 10.000 chứng từ');
      expect(summaryVi).not.toContain('Tất cả 7 nhóm kiểm tra đều khớp');
      expect(viHtml).toContain('data-testid="month-end-top-action-cit_deductibility_provisional"');
      expect(viHtml).not.toContain('data-testid="month-end-top-action-lock_period"');
      expect(viHtml).not.toContain('data-testid="cross-audit-decree441-export-csv"');
      expect(viHtml).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);

      const enHtml = await renderHub({
        locale: 'en',
        initialTab: 'cross_audit',
        aiMeter: { aiOn: true, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
        summary: {
          ai: 'used',
          summary: 'All 7 cross-audit pairs are clean.',
          topActions: [{ actionKey: 'lock_period', reason: 'Lock period now.' }],
          fallback: false,
        },
        audit: auditVariant,
      });
      const pair7En = enHtml.slice(enHtml.indexOf('data-testid="cross-audit-pair-cit_deductibility_provisional"'));
      expect(pair7En).toContain('Partial scan');
      expect(pair7En).not.toContain('>Clean<');
      expect(pair7En).toContain('Open Tax Risk Control');
      const statBandEn = /<[^>]*data-testid="stat-risk-band"[^>]*>[^<]*</.exec(enHtml)?.[0] ?? '';
      expect(statBandEn).toContain('data-partial-scan="true"');
      expect(statBandEn).toContain('Partial scan');
      const summaryEn = /<p[^>]*data-testid="month-end-ly-summary-text"[^>]*>[\s\S]*?<\/p>/.exec(enHtml)?.[0] ?? '';
      expect(summaryEn).toContain('Decree 441 scan hit the 10,000-record cap');
      expect(summaryEn).not.toContain('All 7 cross-audit pairs are clean');
      expect(enHtml).toContain('data-testid="month-end-top-action-cit_deductibility_provisional"');
      expect(enHtml).not.toContain('data-testid="month-end-top-action-lock_period"');
      expect(enHtml).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);
    }

    // Household not_applicable Pair 7 never shows CIT Decree 441 truncation disclosure, and Global org hides all VN Decree 441 UI.
    const householdTruncated: TaxRiskAuditOut = {
      ...truncatedByFlag,
      pairs: [
        {
          key: 'cit_deductibility_provisional',
          status: 'not_applicable',
          highestSeverity: null,
          findings: [],
        },
      ],
    };
    const rootHousehold = createRootRoute({
      component: () => (
        <QueryClientProvider client={cache.current}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <CrossAuditPanel audit={householdTruncated} month="2026-12" slug="demo" legalEntityId={ENTITY_ID} />
          </IntlProvider>
        </QueryClientProvider>
      ),
    });
    const householdRouter = createRouter({
      routeTree: rootHousehold,
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    await householdRouter.load();
    const householdHtml = renderToString(<RouterProvider router={householdRouter} />);
    expect(householdHtml).toContain('Không phát sinh');
    expect(householdHtml).not.toContain('data-testid="cross-audit-decree441-truncated-note"');

    const rootGlobal = createRootRoute({
      component: () => (
        <QueryClientProvider client={cache.current}>
          <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
            <CrossAuditPanel audit={truncatedByFlag} month="2026-12" slug="demo" legalEntityId={ENTITY_ID} isGlobalOrg />
          </IntlProvider>
        </QueryClientProvider>
      ),
    });
    const globalRouter = createRouter({
      routeTree: rootGlobal,
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    await globalRouter.load();
    const globalHtml = renderToString(<RouterProvider router={globalRouter} />);
    expect(globalHtml).not.toContain('data-testid="cross-audit-decree441-truncated-note"');
    expect(globalHtml).not.toContain('data-partial-scan="true"');

    // Mixed case: truncated Pair 7 (0 Pair 7 findings) + a non-Pair-7 finding with server topActions including lock_period
    // must reject lock_period, inject CIT/Decree 441 action linking to Risk Control, and disclose the partial scan in both AI and fallback modes.
    const mixedFinding = {
      pair: 'vat_ledger' as const,
      code: 'vat_133_input_mismatch',
      severity: 'medium' as const,
      hardBlocker: false,
      count: 1,
      amount: '1500000',
    };
    const mixedTruncatedAudit: TaxRiskAuditOut = {
      ...baseCleanAudit,
      score: 90,
      riskBand: 'needs_review',
      counts: { high: 0, medium: 1, low: 0, hardBlockers: 0 },
      pairs: baseCleanAudit.pairs.map((p) =>
        p.key === 'vat_ledger'
          ? { ...p, status: 'finding' as const, highestSeverity: 'medium' as const, findings: [mixedFinding] }
          : p,
      ),
      findings: [mixedFinding],
      decree441Truncated: true,
    };
    const mixedSummaries: FinanceMonthEndSummaryOut[] = [
      {
        ai: 'used',
        summary: 'Resolve the VAT 133 mismatch, then lock the period.',
        topActions: [
          { actionKey: 'vat_ledger', reason: 'Tie VAT 133 mismatch.' },
          { actionKey: 'lock_period', reason: 'Lock the accounting period.' },
        ],
        fallback: false,
      },
      {
        ai: 'off',
        summary: 'Found 1 medium-risk item on VAT ledger.',
        topActions: [
          { actionKey: 'vat_ledger', reason: 'Tie VAT 133 mismatch.' },
          { actionKey: 'lock_period', reason: 'Lock the accounting period.' },
        ],
        fallback: true,
      },
    ];
    for (const mixedSummary of mixedSummaries) {
      const mixedHtml = await renderHub({
        locale: 'en',
        initialTab: 'cross_audit',
        aiMeter: { aiOn: true, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
        summary: mixedSummary,
        audit: mixedTruncatedAudit,
      });
      const mixedSummaryText =
        /<p[^>]*data-testid="month-end-ly-summary-text"[^>]*>[\s\S]*?<\/p>/.exec(mixedHtml)?.[0] ?? '';
      expect(mixedSummaryText).toContain('Decree 441 scan hit the 10,000-record cap');
      expect(mixedHtml).toContain('data-testid="month-end-top-action-vat_ledger"');
      expect(mixedHtml).toContain('data-testid="month-end-top-action-cit_deductibility_provisional"');
      expect(mixedHtml).not.toContain('data-testid="month-end-top-action-lock_period"');
      const citActionItem =
        /<li[^>]*data-testid="month-end-top-action-cit_deductibility_provisional"[\s\S]*?<\/li>/.exec(mixedHtml)?.[0] ??
        '';
      expect(citActionItem).toContain('href="/demo/accounting/risk-control"');
      expect(mixedHtml).toContain('data-testid="stat-risk-partial-scan"');
    }
  });
});

describe('CrossAuditPanel Pair 7 Decree 441 checklist drawer & CSV export parity (#12113)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
    vi.unstubAllGlobals();
    capturedSheetProps.current = null;
  });

  it('opens/closes Decree441ChecklistDialog with focus ref, resets on month/entity switch, and exports truncated CSV', async () => {
    const body = domHarness.installScopedDom();
    vi.stubGlobal('self', {});
    vi.stubGlobal('scrollTo', () => undefined);

    const purchaseFinding = {
      pair: 'cit_deductibility_provisional' as const,
      code: 'cit_decree441_cash_purchase_review',
      severity: 'medium' as const,
      hardBlocker: false,
      count: 2,
      amount: '5500000',
      legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
      asOfDate: '2026-12-31',
    };
    const payrollFinding = {
      pair: 'cit_deductibility_provisional' as const,
      code: 'cit_decree441_cash_payroll_review',
      severity: 'medium' as const,
      hardBlocker: false,
      count: 1,
      amount: '7500000',
      legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
      asOfDate: '2026-12-31',
    };
    const auditWithDecree441: TaxRiskAuditOut = {
      ...SAMPLE_AUDIT,
      month: '2026-12',
      score: 70,
      riskBand: 'needs_review',
      counts: { high: 0, medium: 2, low: 0, hardBlockers: 0 },
      pairs: [
        {
          key: 'cit_deductibility_provisional',
          status: 'finding',
          highestSeverity: 'medium',
          findings: [purchaseFinding, payrollFinding],
        },
      ],
      findings: [purchaseFinding, payrollFinding],
      decree441Scan: {
        vouchersScanned: 10_000,
        purchaseDocumentsScanned: 50,
        vouchersTruncated: true,
        purchaseDocumentsTruncated: false,
        truncated: true,
      },
      decree441Candidates: [
        {
          id: '0190a000-0000-7000-8000-000000000441',
          findingCode: 'cit_decree441_cash_purchase_review',
          sourceKind: 'cash_voucher',
          reference: '=PC00001',
          transactionDate: '2026-12-15',
          counterparty: 'Nguyen Van Nong Dan',
          amount: '5500000',
          groupDayTotal: '5500000',
          category: 'agricultural_or_01_tndn_cash_purchase',
          triggerReason: 'single',
          legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
        },
      ],
    };

    const harnessControl: {
      setSwitchState: ((next: { month: string; legalEntityId: string }) => void) | null;
    } = { setSwitchState: null };
    function PanelHarness() {
      const [switchState, setState] = useState({ month: '2026-12', legalEntityId: ENTITY_ID });
      harnessControl.setSwitchState = setState;
      return (
        <QueryClientProvider client={cache.current}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <CrossAuditPanel
              audit={auditWithDecree441}
              month={switchState.month}
              slug="demo"
              legalEntityId={switchState.legalEntityId}
              initialExpanded={{ cit_deductibility_provisional: true }}
            />
          </IntlProvider>
        </QueryClientProvider>
      );
    }

    const rootRoute = createRootRoute({ component: PanelHarness });
    const router = createRouter({
      routeTree: rootRoute,
      history: createMemoryHistory({ initialEntries: ['/'] }),
    });
    await router.load();

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const origCreateElement = document.createElement.bind(document);
    const createdAnchors: Array<{ href: string; download: string; clicked: boolean; removed: boolean }> = [];
    (document as unknown as { createElement: (tag: string) => FakeDomNode }).createElement = (tag: string) => {
      const el = origCreateElement(tag) as unknown as FakeDomNode & {
        href?: string;
        download?: string;
        click?: () => void;
        remove?: () => void;
      };
      if (tag.toLowerCase() === 'a') {
        const record = { href: '', download: '', clicked: false, removed: false };
        createdAnchors.push(record);
        el.click = () => {
          record.href = el.href ?? '';
          record.download = el.download ?? '';
          record.clicked = true;
        };
        el.remove = () => {
          record.removed = true;
          el.parentNode?.removeChild(el);
        };
      }
      return el;
    };

    const capturedBlobs: Blob[] = [];
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
      capturedBlobs.push(obj as Blob);
      return 'blob:mock-decree-441';
    });
    const revokeObjectUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

    try {
      await act(async () => {
        root.render(<RouterProvider router={router} />);
      });

      // Partial-scan warning badge + disclosure note + both Decree 441 trigger buttons + CSV export button
      expect(body.querySelector('[data-testid="cross-audit-decree441-partial-badge"]')?.textContent).toContain('Quét chưa đủ');
      expect(body.querySelector('[data-testid="cross-audit-decree441-truncated-note"]')?.getAttribute('role')).toBe('status');
      expect(body.querySelector('[data-testid="cross-audit-decree441-verify-badge"]')?.textContent).toContain(
        'Cần kế toán xác minh ngoại lệ Nghị định 441/2026/NĐ-CP',
      );
      expect(body.textContent).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);

      const purchaseBtn = body.querySelector('[data-testid="cross-audit-decree441-checklist-btn-cit_decree441_cash_purchase_review"]');
      const payrollBtn = body.querySelector('[data-testid="cross-audit-decree441-checklist-btn-cit_decree441_cash_payroll_review"]');
      const exportBtn = body.querySelector('[data-testid="cross-audit-decree441-export-csv"]');
      expect(purchaseBtn).not.toBeNull();
      expect(payrollBtn).not.toBeNull();
      expect(exportBtn).not.toBeNull();
      expect(purchaseBtn?.className).toContain('min-h-11');
      expect(payrollBtn?.className).toContain('min-h-11');
      expect(exportBtn?.className).toContain('min-h-11');
      expect(purchaseBtn?.getAttribute('aria-expanded')).toBe('false');

      // Open checklist drawer for purchase finding and verify focus restoration ref + aria-controls
      await act(async () => {
        purchaseBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      const drawer = body.querySelector('[data-testid="month-end-decree441-drawer"]');
      expect(drawer).not.toBeNull();
      expect(drawer?.textContent).toContain('PC00001');
      expect(body.querySelector('[data-testid="decree441-drawer-truncated-warning"]')).not.toBeNull();
      expect(purchaseBtn?.getAttribute('aria-expanded')).toBe('true');
      expect(purchaseBtn?.getAttribute('aria-controls')).toBe(capturedSheetProps.current?.id);
      const focusRef = capturedSheetProps.current?.finalFocus as { current: unknown } | undefined;
      expect(focusRef?.current).toBe(purchaseBtn);

      // Close checklist drawer via close button
      const closeBtn = body.querySelector('[data-testid="decree441-drawer-close-btn"]');
      expect(closeBtn).not.toBeNull();
      await act(async () => {
        closeBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      expect(body.querySelector('[data-testid="month-end-decree441-drawer"]')).toBeNull();
      expect(purchaseBtn?.getAttribute('aria-expanded')).toBe('false');

      // Re-open on payroll finding, then switch month -> drawer closes and trigger ref clears
      await act(async () => {
        payrollBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      expect(body.querySelector('[data-testid="month-end-decree441-drawer"]')).not.toBeNull();
      await act(async () => {
        harnessControl.setSwitchState?.({ month: '2026-11', legalEntityId: ENTITY_ID });
      });
      expect(body.querySelector('[data-testid="month-end-decree441-drawer"]')).toBeNull();
      expect(focusRef?.current).toBeNull();

      // Re-open on purchase finding, then switch legalEntityId -> drawer closes and trigger ref clears
      await act(async () => {
        purchaseBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      expect(body.querySelector('[data-testid="month-end-decree441-drawer"]')).not.toBeNull();
      await act(async () => {
        harnessControl.setSwitchState?.({ month: '2026-11', legalEntityId: '0190a000-0000-7000-8000-000000000099' });
      });
      expect(body.querySelector('[data-testid="month-end-decree441-drawer"]')).toBeNull();
      expect(focusRef?.current).toBeNull();

      // 1-click CSV export carries UTF-8 BOM, formula neutralization, and truncated flag
      createdAnchors.length = 0;
      await act(async () => {
        exportBtn!.dispatchEvent({ type: 'click', bubbles: true });
      });
      expect(createdAnchors).toHaveLength(1);
      expect(createdAnchors[0]?.download).toBe('decree-441-review-2026-12.csv');
      expect(createdAnchors[0]?.clicked).toBe(true);
      expect(createdAnchors[0]?.removed).toBe(true);
      expect(capturedBlobs).toHaveLength(1);
      const csvBytes = new Uint8Array(await capturedBlobs[0]!.arrayBuffer());
      expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = await capturedBlobs[0]!.text();
      expect(csvText).toContain("'=PC00001");
      expect(csvText).toContain('Nguyen Van Nong Dan');
      expect(csvText).toContain('decree441_scan_truncated');
      expect(csvText).toContain('Cần kế toán xác minh ngoại lệ Nghị định 441/2026/NĐ-CP');
    } finally {
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
    }
  });

  it('uses 7-pair copy across finance namespaces and pluralizes EN crossAudit.findingsCount (#13621)', async () => {
    const enCat = catalog('en');
    const viCat = catalog('vi');
    const enSlices = [
      JSON.stringify(enCat.financeMonthEndHub),
      JSON.stringify(enCat.riskControl),
      enCat.commands.finance.tax_risk_audit.period,
    ];
    const viSlices = [
      JSON.stringify(viCat.financeMonthEndHub),
      JSON.stringify(viCat.riskControl),
      viCat.commands.finance.tax_risk_audit.period,
    ];
    for (const slice of enSlices) {
      expect(slice).not.toMatch(/6-pair|All 6 cross-audit pairs/i);
    }
    for (const slice of viSlices) {
      expect(slice).not.toMatch(/6 cặp|Tất cả 6 nhóm kiểm tra/i);
    }
    expect(enCat.financeMonthEndHub.tabs.crossAudit).toContain('7-pair');
    expect(enCat.riskControl.sections.crossAudit.title).toContain('7-pair');
    expect(viCat.riskControl.sections.crossAudit.title).toContain('7 cặp');

    const twoFindingAudit: TaxRiskAuditOut = {
      ...SAMPLE_AUDIT,
      pairs: SAMPLE_AUDIT.pairs.map((p) =>
        p.key === 'invoices_vat'
          ? {
              ...p,
              findings: [
                ...p.findings,
                {
                  pair: 'invoices_vat',
                  code: 'sales_number_gaps',
                  severity: 'high',
                  hardBlocker: true,
                  count: 1,
                  amount: '1000000',
                },
              ],
            }
          : p,
      ),
    };

    const oneEnHtml = await renderHub({
      locale: 'en',
      initialTab: 'cross_audit',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
      summary: null,
      audit: SAMPLE_AUDIT,
    });
    expect(oneEnHtml).toContain('1 finding');
    expect(oneEnHtml).not.toContain('1 findings');

    const twoEnHtml = await renderHub({
      locale: 'en',
      initialTab: 'cross_audit',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
      summary: null,
      audit: twoFindingAudit,
    });
    expect(twoEnHtml).toContain('2 findings');

    const oneViHtml = await renderHub({
      locale: 'vi',
      initialTab: 'cross_audit',
      aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
      summary: null,
      audit: SAMPLE_AUDIT,
    });
    expect(oneViHtml).toContain('1 phát hiện');
  });
});
