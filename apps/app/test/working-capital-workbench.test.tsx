// SPDX-License-Identifier: AGPL-3.0-only
// Component & unit tests for Working Capital (DSO/DPO), Live AR/AP Aging, Concentration Risk
// & Credit-Risk Watchlist Workbench (Wave 7C-2B, issue #10961).
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  FinanceWorkingCapitalCommentaryOut,
  FinanceWorkingCapitalOut,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import {
  CSV_UTF8_BOM,
  buildCreditWatchlistCsv,
  buildWorkingCapitalAgingCsv,
  buildWorkingCapitalExecutiveCsv,
  creditWatchlistCsvFilename,
  downloadWorkingCapitalCsv,
  formatWorkingCapitalDecimalCell,
  sanitizeCsvFilename,
  sanitizeCsvFilenameSegment,
  sanitizeWorkingCapitalCsvCell,
  workingCapitalAgingCsvFilename,
  workingCapitalExecutiveCsvFilename,
  type CreditWatchlistCsvLabels,
  type WorkingCapitalAgingCsvLabels,
  type WorkingCapitalExecutiveCsvLabels,
} from '../src/lib/working-capital-csv.ts';

const cache = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));
const aiState = vi.hoisted(() => ({
  status: 'off' as 'unknown' | 'ready' | 'off' | 'budgetStop',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => Promise.reject(new Error('not fetched')),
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
    queryClient: cache.current,
    errorMessage: String,
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: aiState.status, resetAt: null, percent: null }),
}));

const {
  WorkingCapitalWorkbench,
  buildPeriodOptions,
  clampBarWidthPct,
  isEmptyWorkingCapital,
  resolvePartyDisplayName,
  workingCapitalFingerprint,
} = await import('../src/components/finance/working-capital-workbench.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

const ENTITY_ID = '0190a000-0000-7000-8000-000000000001';
const OTHER_ENTITY_ID = '0190a000-0000-7000-8000-000000000002';
const CUSTOMER_A_ID = '0190a000-0000-7000-8000-000000000101';
const CUSTOMER_B_ID = '0190a000-0000-7000-8000-000000000102';
const SUPPLIER_A_ID = '0190a000-0000-7000-8000-000000000201';

const SAMPLE_WORKBENCH: FinanceWorkingCapitalOut = {
  period: '2026-11',
  from: '2026-11-01',
  to: '2026-11-30',
  flowTo: '2026-11-25',
  asOf: '2026-11-25',
  legalEntityId: ENTITY_ID,
  regime: 'tt99',
  arAging: {
    buckets: {
      not_due: '120000000',
      overdue_1_30: '30000000',
      overdue_31_60: '20000000',
      overdue_61_90: '15000000',
      overdue_over_90: '15000000',
    },
    bucketSharesPct: {
      not_due: '60.0',
      overdue_1_30: '15.0',
      overdue_31_60: '10.0',
      overdue_61_90: '7.5',
      overdue_over_90: '7.5',
    },
    undated: '5000000',
    advances: '10000000',
    datedTotal: '200000000',
    totalOpen: '205000000',
    overdueTotal: '80000000',
    overdueOver30Total: '50000000',
    overdueSharePct: '39.0',
    overdueOver30SharePct: '24.4',
    openPartyCount: 5,
    overduePartyCount: 3,
    estimatedDueDates: true,
    truncated: false,
  },
  apAging: {
    buckets: {
      not_due: '90000000',
      overdue_1_30: '10000000',
      overdue_31_60: '0',
      overdue_61_90: '0',
      overdue_over_90: '0',
    },
    bucketSharesPct: {
      not_due: '90.0',
      overdue_1_30: '10.0',
      overdue_31_60: '0.0',
      overdue_61_90: '0.0',
      overdue_over_90: '0.0',
    },
    undated: '0',
    advances: '0',
    datedTotal: '100000000',
    totalOpen: '100000000',
    overdueTotal: '10000000',
    overdueOver30Total: '0',
    overdueSharePct: '10.0',
    overdueOver30SharePct: '0.0',
    openPartyCount: 4,
    overduePartyCount: 1,
    estimatedDueDates: false,
    truncated: false,
  },
  ratios: {
    periodDays: 25,
    closingAr: '205000000',
    closingAp: '100000000',
    closingInventory: '38000000',
    netArMinusAp: '105000000',
    periodRevenue: '150000000',
    periodCogs: '95000000',
    periodPurchases: '110000000',
    dpoDenominator: '95000000',
    dpoDenominatorSource: 'cogs',
    dsoDays: '34.2',
    dpoDays: '26.3',
    dioDays: '10.0',
    netWorkingCapitalGapDays: '7.9',
    cashConversionCycleDays: '17.9',
    cccIncludesInventory: true,
  },
  concentration: {
    customerAr: {
      totalAmount: '205000000',
      partyCount: 5,
      topParties: [
        {
          partyId: CUSTOMER_A_ID,
          partyName: 'Công ty TNHH Minh Phát',
          amount: '112750000',
          sharePct: '55.0',
          highSingleParty: true,
        },
        {
          partyId: CUSTOMER_B_ID,
          partyName: 'Công ty CP Hòa Bình',
          amount: '51250000',
          sharePct: '25.0',
          highSingleParty: false,
        },
      ],
      top1SharePct: '55.0',
      top3SharePct: '80.0',
      highSingleParty: true,
      highTop3: true,
      highConcentration: true,
      flagReason: 'both',
    },
    customerRevenue: {
      totalAmount: '150000000',
      partyCount: 4,
      topParties: [
        {
          partyId: CUSTOMER_A_ID,
          partyName: 'Công ty TNHH Minh Phát',
          amount: '60000000',
          sharePct: '40.0',
          highSingleParty: false,
        },
      ],
      top1SharePct: '40.0',
      top3SharePct: '78.0',
      highSingleParty: false,
      highTop3: true,
      highConcentration: true,
      flagReason: 'top3_75pct',
    },
    supplierAp: {
      totalAmount: '100000000',
      partyCount: 4,
      topParties: [
        {
          partyId: SUPPLIER_A_ID,
          partyName: 'Nhà cung cấp Vật tư Việt',
          amount: '35000000',
          sharePct: '35.0',
          highSingleParty: false,
        },
      ],
      top1SharePct: '35.0',
      top3SharePct: '65.0',
      highSingleParty: false,
      highTop3: false,
      highConcentration: false,
      flagReason: 'none',
    },
    anyHighConcentration: true,
  },
  watchlist: [
    {
      partyId: CUSTOMER_A_ID,
      partyName: 'Công ty TNHH Minh Phát',
      totalOpenAr: '112750000',
      overdueTotal: '60000000',
      overdueOver30Total: '45000000',
      maxDaysOverdue: 95,
      overdueRatioPct: '53.2',
      periodRevenue: '60000000',
      periodCogs: '57000000',
      grossProfit: '3000000',
      grossMarginPct: '5.0',
      marginStatus: 'thin',
      hasMarginPressure: true,
      riskLevel: 'critical',
      reasons: ['overdue_over_30d', 'high_overdue_ratio', 'thin_margin'],
    },
    {
      partyId: CUSTOMER_B_ID,
      partyName: null,
      totalOpenAr: '20000000',
      overdueTotal: '20000000',
      overdueOver30Total: '5000000',
      maxDaysOverdue: 40,
      overdueRatioPct: '100.0',
      periodRevenue: null,
      periodCogs: null,
      grossProfit: null,
      grossMarginPct: null,
      marginStatus: 'unknown',
      hasMarginPressure: false,
      riskLevel: 'high',
      reasons: ['overdue_over_30d', 'high_overdue_ratio'],
    },
  ],
  watchlistSummary: {
    totalCount: 2,
    returnedCount: 2,
    truncated: false,
    totalOverdueVnd: '80000000',
    marginPressureCount: 1,
    criticalCount: 1,
  },
  topSlowPayingCustomers: [
    {
      partyId: CUSTOMER_A_ID,
      partyName: 'Công ty TNHH Minh Phát',
      totalOpenAr: '112750000',
      overdueTotal: '60000000',
      overdueSharePct: '53.22',
      maxDaysOverdue: 95,
      overdueInvoiceCount: 2,
    },
    {
      partyId: CUSTOMER_B_ID,
      partyName: null,
      totalOpenAr: '20000000',
      overdueTotal: '20000000',
      overdueSharePct: '100.00',
      maxDaysOverdue: 40,
      overdueInvoiceCount: 1,
    },
  ],
  topUpcomingSupplierPayables: [
    {
      partyId: SUPPLIER_A_ID,
      partyName: 'Nhà cung cấp Vật tư Việt',
      totalOpenAp: '35000000',
      dueSoonAmount: '25000000',
      overdueAmount: '10000000',
      earliestDueDate: '2026-11-20',
      daysUntilDue: -5,
      openInvoiceCount: 2,
      dueDateEstimated: false,
    },
  ],
  truncated: false,
};

const EMPTY_WORKBENCH: FinanceWorkingCapitalOut = {
  ...SAMPLE_WORKBENCH,
  arAging: {
    buckets: {
      not_due: '0',
      overdue_1_30: '0',
      overdue_31_60: '0',
      overdue_61_90: '0',
      overdue_over_90: '0',
    },
    bucketSharesPct: {
      not_due: '0.0',
      overdue_1_30: '0.0',
      overdue_31_60: '0.0',
      overdue_61_90: '0.0',
      overdue_over_90: '0.0',
    },
    undated: '0',
    advances: '0',
    datedTotal: '0',
    totalOpen: '0',
    overdueTotal: '0',
    overdueOver30Total: '0',
    overdueSharePct: '0.0',
    overdueOver30SharePct: '0.0',
    openPartyCount: 0,
    overduePartyCount: 0,
    estimatedDueDates: false,
    truncated: false,
  },
  apAging: {
    buckets: {
      not_due: '0',
      overdue_1_30: '0',
      overdue_31_60: '0',
      overdue_61_90: '0',
      overdue_over_90: '0',
    },
    bucketSharesPct: {
      not_due: '0.0',
      overdue_1_30: '0.0',
      overdue_31_60: '0.0',
      overdue_61_90: '0.0',
      overdue_over_90: '0.0',
    },
    undated: '0',
    advances: '0',
    datedTotal: '0',
    totalOpen: '0',
    overdueTotal: '0',
    overdueOver30Total: '0',
    overdueSharePct: '0.0',
    overdueOver30SharePct: '0.0',
    openPartyCount: 0,
    overduePartyCount: 0,
    estimatedDueDates: false,
    truncated: false,
  },
  ratios: {
    periodDays: 25,
    closingAr: '0',
    closingAp: '0',
    closingInventory: '0',
    netArMinusAp: '0',
    periodRevenue: '0',
    periodCogs: '0',
    periodPurchases: '0',
    dpoDenominator: '0',
    dpoDenominatorSource: 'none',
    dsoDays: null,
    dpoDays: null,
    dioDays: null,
    netWorkingCapitalGapDays: null,
    cashConversionCycleDays: null,
    cccIncludesInventory: false,
  },
  concentration: {
    customerAr: {
      totalAmount: '0',
      partyCount: 0,
      topParties: [],
      top1SharePct: '0.0',
      top3SharePct: '0.0',
      highSingleParty: false,
      highTop3: false,
      highConcentration: false,
      flagReason: 'none',
    },
    customerRevenue: {
      totalAmount: '0',
      partyCount: 0,
      topParties: [],
      top1SharePct: '0.0',
      top3SharePct: '0.0',
      highSingleParty: false,
      highTop3: false,
      highConcentration: false,
      flagReason: 'none',
    },
    supplierAp: {
      totalAmount: '0',
      partyCount: 0,
      topParties: [],
      top1SharePct: '0.0',
      top3SharePct: '0.0',
      highSingleParty: false,
      highTop3: false,
      highConcentration: false,
      flagReason: 'none',
    },
    anyHighConcentration: false,
  },
  watchlist: [],
  watchlistSummary: {
    totalCount: 0,
    returnedCount: 0,
    truncated: false,
    totalOverdueVnd: '0',
    marginPressureCount: 0,
    criticalCount: 0,
  },
  topSlowPayingCustomers: [],
  topUpcomingSupplierPayables: [],
};

function collectKeyPaths(node: unknown, prefix = ''): string[] {
  if (typeof node === 'string') return [prefix];
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node as Record<string, unknown>)
    .flatMap(([k, v]) => collectKeyPaths(v, prefix ? `${prefix}.${k}` : k))
    .sort();
}

async function renderWorkbench(
  workbench: FinanceWorkingCapitalOut,
  locale: 'vi' | 'en' = 'vi',
  options?: {
    legalEntityId?: string;
    initialPeriod?: string;
    aiStatus?: 'unknown' | 'ready' | 'off' | 'budgetStop';
    commentary?: FinanceWorkingCapitalCommentaryOut;
    commentaryKeyOverride?: string;
  },
): Promise<string> {
  cache.current.clear();
  aiState.status = options?.aiStatus ?? 'off';
  cache.current.setQueryData(['financeWorkingCapital', 'workbench'], workbench);
  if (options?.commentary) {
    const keyFingerprint = options.commentaryKeyOverride ?? workingCapitalFingerprint(workbench);
    cache.current.setQueryData(['financeWorkingCapital', 'commentary', keyFingerprint], options.commentary);
  }

  const root = createRootRoute({
    component: () => (
      <QueryClientProvider client={cache.current}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          <WorkingCapitalWorkbench
            slug="demo"
            legalEntityId={options?.legalEntityId ?? ENTITY_ID}
            ready
            initialPeriod={options?.initialPeriod ?? ''}
          />
        </IntlProvider>
      </QueryClientProvider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

beforeEach(() => {
  cache.current?.clear();
  aiState.status = 'off';
});

describe('WorkingCapitalWorkbench (#10961)', () => {
  it('renders KPI strip (DSO, DPO, Net Cash-Gap), 5 aging buckets, concentration warnings, watchlist deep-links, and zero raw UUIDs or Hoi Ly buttons', async () => {
    const html = await renderWorkbench(SAMPLE_WORKBENCH, 'vi');

    // KPI strip values
    expect(html).toContain('data-testid="working-capital-kpi-strip"');
    expect(html).toContain('34,2 ngày');
    expect(html).toContain('26,3 ngày');
    expect(html).toContain('+17,9 ngày');
    expect(html).toContain('Gồm tồn kho DIO 10,0 ngày (DIO + DSO - DPO)');

    // All 5 AR/AP aging buckets + undated/advances disclosures on AR
    expect(html).toContain('Chưa quá hạn');
    expect(html).toContain('1-30 ngày');
    expect(html).toContain('31-60 ngày');
    expect(html).toContain('61-90 ngày');
    expect(html).toContain('&gt;90 ngày');
    expect(html).toContain('data-testid="working-capital-aging-ar-disclosures"');
    expect(html).not.toContain('data-testid="working-capital-aging-ap-disclosures"');

    // Concentration warnings
    expect(html).toContain('Cảnh báo: 1 đối tác &gt;= 50% &amp; Top-3 &gt;= 75%');
    expect(html).toContain('Cảnh báo: Top-3 &gt;= 75%');
    expect(html).toContain('Phân bổ an toàn');
    expect(html).toContain('Nhà cung cấp Vật tư Việt');

    // Credit-Risk Watchlist human-readable names, margin badge, and 1-click links
    expect(html).toContain('Công ty TNHH Minh Phát');
    expect(html).toContain('Khách hàng chưa đặt tên');
    expect(html).toContain('data-testid="working-capital-watchlist-margin-0"');
    expect(html).toContain('Chưa có giá vốn');
    expect(html).toContain('href="/demo/payment-reminders"');
    expect(html).toContain('href="/demo/vendors"');
    expect(html).toContain('data-testid="working-capital-open-inventory-health"');
    expect(html).toContain('href="/demo/stock#health"');

    // NEVER leak raw Postgres UUIDs into rendered HTML
    expect(html).not.toContain(CUSTOMER_A_ID);
    expect(html).not.toContain(CUSTOMER_B_ID);
    expect(html).not.toContain(SUPPLIER_A_ID);

    // Autonomous Ly fallback commentary when AI is off, and ZERO "Hỏi Ly" / "Ask Ly" chat buttons
    expect(html).toContain('data-testid="working-capital-ly-commentary"');
    expect(html).toContain('data-ai-mode="fallback"');
    expect(html).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);

    // Estimated due dates disclosure shown when arAging.estimatedDueDates is true
    expect(html).toContain('data-testid="working-capital-estimated-due-dates"');
  });

  it('renders AI commentary only when AI is ready and fingerprint/scope match, and blocks stale commentary across entity or fingerprint changes', async () => {
    const aiCommentary: FinanceWorkingCapitalCommentaryOut = {
      ai: 'used',
      summary: 'Cần ưu tiên thu hồi 80.000.000 đ quá hạn để rút ngắn DSO về mức dưới 30 ngày.',
      fallback: false,
    };

    const htmlAiUsed = await renderWorkbench(SAMPLE_WORKBENCH, 'vi', {
      aiStatus: 'ready',
      commentary: aiCommentary,
    });
    expect(htmlAiUsed).toContain('data-ai-mode="ai"');
    expect(htmlAiUsed).toContain('Cần ưu tiên thu hồi 80.000.000 đ quá hạn');

    // Stale fingerprint: must fall back to deterministic rule summary, never stale AI text
    const htmlStaleFingerprint = await renderWorkbench(SAMPLE_WORKBENCH, 'vi', {
      aiStatus: 'ready',
      commentary: aiCommentary,
      commentaryKeyOverride: 'stale-previous-fingerprint',
    });
    expect(htmlStaleFingerprint).toContain('data-ai-mode="fallback"');
    expect(htmlStaleFingerprint).not.toContain('Cần ưu tiên thu hồi 80.000.000 đ quá hạn');

    // Switched legalEntityId mismatching cached workbench entity: must never display stale AI text
    const htmlEntityMismatch = await renderWorkbench(SAMPLE_WORKBENCH, 'vi', {
      legalEntityId: OTHER_ENTITY_ID,
      aiStatus: 'ready',
      commentary: aiCommentary,
    });
    expect(htmlEntityMismatch).toContain('data-ai-mode="fallback"');
    expect(htmlEntityMismatch).not.toContain('Cần ưu tiên thu hồi 80.000.000 đ quá hạn');

    // AI budgetStop: deterministic fallback with zero error states
    const htmlBudgetStop = await renderWorkbench(SAMPLE_WORKBENCH, 'vi', {
      aiStatus: 'budgetStop',
      commentary: aiCommentary,
    });
    expect(htmlBudgetStop).toContain('data-ai-mode="fallback"');
    expect(htmlBudgetStop).not.toContain('data-testid="load-error"');
  });

  it('renders clean OPC zero-state when no open AR/AP balances exist', async () => {
    const html = await renderWorkbench(EMPTY_WORKBENCH, 'vi');
    expect(html).toContain('data-testid="working-capital-empty"');
    expect(html).toContain('Chưa có công nợ phải thu hoặc phải trả đang mở');
    expect(html).toContain('href="/demo/sales-invoices"');
    expect(html).toContain('href="/demo/documents"');
    expect(html).not.toContain('data-testid="working-capital-kpi-strip"');
  });

  it('renders null DSO/DPO placeholders, supplier-funded float, and truncation banner in English', async () => {
    const partialWorkbench: FinanceWorkingCapitalOut = {
      ...SAMPLE_WORKBENCH,
      truncated: true,
      ratios: {
        ...SAMPLE_WORKBENCH.ratios,
        dsoDays: null,
        dpoDays: '42.5',
        dioDays: null,
        netWorkingCapitalGapDays: null,
        cashConversionCycleDays: null,
        cccIncludesInventory: false,
        dpoDenominatorSource: 'purchases',
      },
      watchlist: [],
      watchlistSummary: {
        totalCount: 0,
        returnedCount: 0,
        truncated: false,
        totalOverdueVnd: '0',
        marginPressureCount: 0,
        criticalCount: 0,
      },
    };
    const html = await renderWorkbench(partialWorkbench, 'en');
    expect(html).toContain('data-testid="working-capital-truncated-warning"');
    expect(html).toContain('Not enough data');
    expect(html).toContain('42.5 days');
    expect(html).toContain('data-testid="working-capital-watchlist-empty"');
    expect(html).not.toMatch(/Ask\s+Ly|Hỏi\s+Ly/i);

    const floatWorkbench: FinanceWorkingCapitalOut = {
      ...SAMPLE_WORKBENCH,
      ratios: {
        ...SAMPLE_WORKBENCH.ratios,
        dsoDays: '18.0',
        dpoDays: '30.5',
        dioDays: null,
        netWorkingCapitalGapDays: '-12.5',
        cashConversionCycleDays: '-12.5',
        cccIncludesInventory: false,
      },
    };
    const htmlFloat = await renderWorkbench(floatWorkbench, 'en');
    expect(htmlFloat).toContain('-12.5 days');
    expect(htmlFloat).toContain('Supplier-funded cash float');
  });

  it('sanitizes UUID party names, clamps visual bar percentages, and builds deterministic period options', () => {
    expect(resolvePartyDisplayName(CUSTOMER_A_ID, 'Unnamed customer')).toBe('Unnamed customer');
    expect(resolvePartyDisplayName('  ', 'Unnamed customer')).toBe('Unnamed customer');
    expect(resolvePartyDisplayName(null, 'Unnamed customer')).toBe('Unnamed customer');
    expect(resolvePartyDisplayName('Công ty ABC', 'Unnamed customer')).toBe('Công ty ABC');

    expect(clampBarWidthPct('-5')).toBe(0);
    expect(clampBarWidthPct('37.46')).toBe(37.5);
    expect(clampBarWidthPct('145')).toBe(100);
    expect(clampBarWidthPct('NaN')).toBe(0);

    expect(isEmptyWorkingCapital(EMPTY_WORKBENCH)).toBe(true);
    expect(isEmptyWorkingCapital(SAMPLE_WORKBENCH)).toBe(false);

    const opts = buildPeriodOptions('2026-01-15');
    expect(opts.map((o) => [o.key, o.value, o.periodLabel])).toEqual([
      ['currentMonth', '', '2026-01'],
      ['previousMonth', '2025-12', '2025-12'],
      ['currentQuarter', '2026-Q1', '2026-Q1'],
      ['previousQuarter', '2025-Q4', '2025-Q4'],
      ['currentYear', '2026', '2026'],
    ]);

    const fp1 = workingCapitalFingerprint(SAMPLE_WORKBENCH);
    const fp2 = workingCapitalFingerprint({ ...SAMPLE_WORKBENCH, legalEntityId: OTHER_ENTITY_ID });
    const fp3 = workingCapitalFingerprint({
      ...SAMPLE_WORKBENCH,
      arAging: {
        ...SAMPLE_WORKBENCH.arAging,
        buckets: {
          ...SAMPLE_WORKBENCH.arAging.buckets,
          overdue_1_30: '25000000',
          overdue_31_60: '25000000',
        },
      },
    });
    expect(fp1).not.toBe(fp2);
    expect(fp1).not.toBe(fp3);
  });

  it('keeps vi and en i18n keys in 100% parity for financeOverview.workingCapital', () => {
    expect(collectKeyPaths(viMessages.financeOverview.workingCapital)).toEqual(
      collectKeyPaths(en.financeOverview.workingCapital),
    );
  });

  it('renders 1-click aging and watchlist CSV export buttons with >=44px touch targets and disables watchlist export when empty', async () => {
    const htmlVi = await renderWorkbench(SAMPLE_WORKBENCH, 'vi');
    expect(htmlVi).toContain('data-testid="working-capital-export-aging-csv"');
    expect(htmlVi).toContain('Xuất CSV tuổi nợ');
    expect(htmlVi).toContain('data-testid="working-capital-export-watchlist-csv"');
    expect(htmlVi).toContain('Xuất CSV cảnh báo tín dụng');
    const agingBtnVi = /<button[^>]*data-testid="working-capital-export-aging-csv"[^>]*>/.exec(htmlVi)?.[0] ?? '';
    const watchlistBtnVi = /<button[^>]*data-testid="working-capital-export-watchlist-csv"[^>]*>/.exec(htmlVi)?.[0] ?? '';
    expect(agingBtnVi).not.toBe('');
    expect(agingBtnVi).toContain('min-h-11');
    expect(agingBtnVi).not.toMatch(/\sdisabled(?:=""|(?=[\s>]))/);
    expect(watchlistBtnVi).not.toBe('');
    expect(watchlistBtnVi).toContain('min-h-11');
    expect(watchlistBtnVi).not.toMatch(/\sdisabled(?:=""|(?=[\s>]))/);
    expect(htmlVi).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);

    const noWatchlist: FinanceWorkingCapitalOut = {
      ...SAMPLE_WORKBENCH,
      watchlist: [],
      watchlistSummary: {
        totalCount: 0,
        returnedCount: 0,
        truncated: false,
        totalOverdueVnd: '0',
        marginPressureCount: 0,
        criticalCount: 0,
      },
    };
    const htmlEn = await renderWorkbench(noWatchlist, 'en');
    expect(htmlEn).toContain('Export aging CSV');
    expect(htmlEn).toContain('Export watchlist CSV');
    const watchlistBtnEn = /<button[^>]*data-testid="working-capital-export-watchlist-csv"[^>]*>/.exec(htmlEn)?.[0] ?? '';
    expect(watchlistBtnEn).not.toBe('');
    expect(watchlistBtnEn).toMatch(/\sdisabled(?:=""|(?=[\s>]))/);
  });
});

const EN_AGING_LABELS: WorkingCapitalAgingCsvLabels = {
  headers: {
    period: en.financeOverview.workingCapital.export.agingCsv.colPeriod,
    asOf: en.financeOverview.workingCapital.export.agingCsv.colAsOf,
    currency: en.financeOverview.workingCapital.export.agingCsv.colCurrency,
    lineItem: en.financeOverview.workingCapital.export.agingCsv.colLineItem,
    arAmount: en.financeOverview.workingCapital.export.agingCsv.colArAmount,
    arSharePct: en.financeOverview.workingCapital.export.agingCsv.colArSharePct,
    apAmount: en.financeOverview.workingCapital.export.agingCsv.colApAmount,
    apSharePct: en.financeOverview.workingCapital.export.agingCsv.colApSharePct,
    notes: en.financeOverview.workingCapital.export.agingCsv.colNotes,
  },
  buckets: en.financeOverview.workingCapital.aging.buckets,
  rows: {
    datedSubtotal: en.financeOverview.workingCapital.export.agingCsv.rowDatedSubtotal,
    overdueTotal: en.financeOverview.workingCapital.export.agingCsv.rowOverdueTotal,
    undatedBalance: en.financeOverview.workingCapital.export.agingCsv.rowUndatedBalance,
    totalOpenBalance: en.financeOverview.workingCapital.export.agingCsv.rowTotalOpenBalance,
    advances: en.financeOverview.workingCapital.export.agingCsv.rowAdvances,
    metadataTruncated: en.financeOverview.workingCapital.export.agingCsv.rowMetadataTruncated,
    metadataEstimatedDueDates:
      en.financeOverview.workingCapital.export.agingCsv.rowMetadataEstimatedDueDates,
  },
  notes: {
    truncatedBody: en.financeOverview.workingCapital.export.agingCsv.truncatedBody,
    estimatedDueDatesBody: en.financeOverview.workingCapital.export.agingCsv.estimatedDueDatesBody,
    scopeAr: en.financeOverview.workingCapital.export.agingCsv.scopeAr,
    scopeAp: en.financeOverview.workingCapital.export.agingCsv.scopeAp,
    scopeBoth: en.financeOverview.workingCapital.export.agingCsv.scopeBoth,
  },
};

const EN_WATCHLIST_LABELS: CreditWatchlistCsvLabels = {
  headers: {
    period: en.financeOverview.workingCapital.export.watchlistCsv.colPeriod,
    asOf: en.financeOverview.workingCapital.export.watchlistCsv.colAsOf,
    customerName: en.financeOverview.workingCapital.export.watchlistCsv.colCustomer,
    riskLevel: en.financeOverview.workingCapital.export.watchlistCsv.colRiskLevel,
    overdueAmount: en.financeOverview.workingCapital.export.watchlistCsv.colOverdueAmount,
    openBalance: en.financeOverview.workingCapital.export.watchlistCsv.colOpenBalance,
    oldestOverdueDays: en.financeOverview.workingCapital.export.watchlistCsv.colOldestOverdueDays,
    grossMarginPct: en.financeOverview.workingCapital.export.watchlistCsv.colGrossMarginPct,
    riskReasons: en.financeOverview.workingCapital.export.watchlistCsv.colRiskReasons,
    currency: en.financeOverview.workingCapital.export.watchlistCsv.colCurrency,
  },
  unnamedCustomer: en.financeOverview.workingCapital.concentration.unnamedCustomer,
  riskLevels: en.financeOverview.workingCapital.watchlist.riskLevel,
  reasons: en.financeOverview.workingCapital.watchlist.reasons,
  truncatedRowLabel: en.financeOverview.workingCapital.export.watchlistCsv.rowMetadataTruncated,
  truncatedNotice: en.financeOverview.workingCapital.export.watchlistCsv.truncatedBody,
  arScanTruncatedRowLabel: en.financeOverview.workingCapital.export.watchlistCsv.rowMetadataArScanTruncated,
  arScanTruncatedNotice: en.financeOverview.workingCapital.export.watchlistCsv.arScanTruncatedBody,
};

describe('working-capital-csv (#12111)', () => {
  it('neutralizes spreadsheet formula injection raw and after leading whitespace and applies RFC 4180 quoting', () => {
    expect(sanitizeWorkingCapitalCsvCell('=SUM(A1:A2)')).toBe("'=SUM(A1:A2)");
    expect(sanitizeWorkingCapitalCsvCell('+1+1')).toBe("'+1+1");
    expect(sanitizeWorkingCapitalCsvCell('-2+3')).toBe("'-2+3");
    expect(sanitizeWorkingCapitalCsvCell('@CMD()')).toBe("'@CMD()");
    expect(sanitizeWorkingCapitalCsvCell('\t=1')).toBe("'\t=1");
    expect(sanitizeWorkingCapitalCsvCell('\r=1')).toBe('"\'\r=1"');
    expect(sanitizeWorkingCapitalCsvCell('   =HYPERLINK("https://evil.example")')).toBe(
      '"\'   =HYPERLINK(""https://evil.example"")"',
    );
    expect(sanitizeWorkingCapitalCsvCell(' \t +cmd|calc')).toBe("' \t +cmd|calc");
    expect(sanitizeWorkingCapitalCsvCell('Plain, "quoted" text')).toBe('"Plain, ""quoted"" text"');
  });

  it('preserves high-precision canonical decimal strings without JS float drift', () => {
    expect(formatWorkingCapitalDecimalCell('12345678901234567890.125')).toBe(
      '12345678901234567890.125',
    );
    expect(formatWorkingCapitalDecimalCell('-12.5')).toBe('-12.5');
    expect(formatWorkingCapitalDecimalCell('-0.0')).toBe('0.0');
    expect(formatWorkingCapitalDecimalCell('60.0')).toBe('60.0');
    expect(formatWorkingCapitalDecimalCell(null)).toBe('');
    expect(formatWorkingCapitalDecimalCell('=1+1')).toBe("'=1+1");
    expect(formatWorkingCapitalDecimalCell('  +SUM(A1)')).toBe("'  +SUM(A1)");
  });

  it('builds AR/AP Aging Summary CSV with UTF-8 BOM, buckets, undated/advances, and conditional metadata rows', () => {
    // Complete dataset (truncated=false, estimatedDueDates=false): zero metadata warning rows
    const completeData: FinanceWorkingCapitalOut = {
      ...SAMPLE_WORKBENCH,
      truncated: false,
      arAging: { ...SAMPLE_WORKBENCH.arAging, estimatedDueDates: false, truncated: false },
      apAging: { ...SAMPLE_WORKBENCH.apAging, estimatedDueDates: false, truncated: false },
    };
    const completeCsv = buildWorkingCapitalAgingCsv(completeData, 'VND', EN_AGING_LABELS);
    expect(completeCsv.startsWith(CSV_UTF8_BOM)).toBe(true);
    const completeLines = completeCsv.slice(1).split('\r\n');
    // 1 header + 5 buckets + 5 summary/disclosure lines (dated, overdue, undated, totalOpen, advances)
    expect(completeLines).toHaveLength(11);
    expect(completeLines[0]).toBe(
      'Period,As-of date,Currency,Line item,AR (131) amount,AR (131) share (%),AP (331) amount,AP (331) share (%),Notes',
    );
    expect(completeLines[1]).toBe('2026-11,2026-11-25,VND,Not due,120000000,60.0,90000000,90.0,');
    expect(completeLines[5]).toBe('2026-11,2026-11-25,VND,>90 days,15000000,7.5,0,0.0,');
    expect(completeLines[8]).toBe('2026-11,2026-11-25,VND,Undated balance,5000000,,0,,');
    expect(completeLines[10]).toBe(
      '2026-11,2026-11-25,VND,Advances (customer 131 / supplier 331),10000000,,0,,',
    );
    expect(completeCsv).not.toContain('Metadata:');

    // Watchlist-only truncation must NOT mark AR/AP aging summary as partial
    const watchlistOnlyTruncated: FinanceWorkingCapitalOut = {
      ...completeData,
      truncated: true,
      watchlistSummary: { ...completeData.watchlistSummary, truncated: true },
    };
    const watchlistOnlyAgingCsv = buildWorkingCapitalAgingCsv(
      watchlistOnlyTruncated,
      'VND',
      EN_AGING_LABELS,
    );
    expect(watchlistOnlyAgingCsv.slice(1).split('\r\n')).toHaveLength(11);
    expect(watchlistOnlyAgingCsv).not.toContain('Metadata:');

    // Partial & estimated dataset: explicit metadata rows appended for BOTH truncated and estimatedDueDates
    const partialData: FinanceWorkingCapitalOut = {
      ...SAMPLE_WORKBENCH,
      truncated: true,
      arAging: {
        ...SAMPLE_WORKBENCH.arAging,
        buckets: {
          ...SAMPLE_WORKBENCH.arAging.buckets,
          not_due: '99999999999999999999.75',
        },
        estimatedDueDates: true,
        truncated: true,
      },
      apAging: { ...SAMPLE_WORKBENCH.apAging, estimatedDueDates: true, truncated: false },
    };
    const partialCsv = buildWorkingCapitalAgingCsv(partialData, 'USD', EN_AGING_LABELS);
    const partialLines = partialCsv.slice(1).split('\r\n');
    expect(partialLines).toHaveLength(13);
    expect(partialLines[1]).toContain(',USD,Not due,99999999999999999999.75,');
    expect(partialLines[11]).toBe(
      '2026-11,2026-11-25,USD,Metadata: Partial data (truncated),,,,,Scan cap reached; totals may be partial. (AR 131)',
    );
    expect(partialLines[12]).toBe(
      '2026-11,2026-11-25,USD,Metadata: Estimated due dates,,,,,Missing invoice due dates were estimated as invoice date plus standard payment terms. (AR 131 & AP 331)',
    );
  });

  it('builds Credit Watchlist CSV with formula-safe names, UUID redaction, decimal precision, negative margins, and scoped truncation disclosures', () => {
    const watchlistData: FinanceWorkingCapitalOut = {
      ...SAMPLE_WORKBENCH,
      watchlist: [
        {
          ...SAMPLE_WORKBENCH.watchlist[0]!,
          partyName: '  =HYPERLINK("https://evil.example"), Inc.',
          overdueTotal: '12345678901234567890.50',
          totalOpenAr: '22345678901234567890.75',
          maxDaysOverdue: 120,
          grossMarginPct: '-12.5',
          marginStatus: 'loss',
          reasons: ['overdue_over_30d', 'negative_margin'],
        },
        {
          ...SAMPLE_WORKBENCH.watchlist[1]!,
          partyName: CUSTOMER_B_ID,
          grossMarginPct: null,
          marginStatus: 'unknown',
        },
      ],
      watchlistSummary: {
        ...SAMPLE_WORKBENCH.watchlistSummary,
        truncated: true,
      },
    };

    const csv = buildCreditWatchlistCsv(watchlistData, 'VND', EN_WATCHLIST_LABELS);
    expect(csv.startsWith(CSV_UTF8_BOM)).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(
      'Period,As-of date,Customer,Risk level,Overdue amount,Open balance,Oldest overdue days,Gross margin (%),Risk reasons,Currency',
    );
    expect(lines[1]).toBe(
      '2026-11,2026-11-25,"\'  =HYPERLINK(""https://evil.example""), Inc.",Critical,12345678901234567890.50,22345678901234567890.75,120,-12.5,Overdue >30d; Negative margin,VND',
    );
    // Raw UUID customer name must never leak into CSV
    expect(lines[2]).toContain(',Unnamed customer,High risk,20000000,20000000,40,,Overdue >30d; Overdue ratio >= 30%,VND');
    expect(csv).not.toContain(CUSTOMER_B_ID);
    // Display-limit-only watchlist disclosure row
    expect(lines[3]).toBe(
      '2026-11,2026-11-25,Metadata: Partial watchlist (display limit),,,,,,Watchlist capped at display limit; not all flagged customers are included.,VND',
    );

    // AP-only truncation must NOT label the customer watchlist as partial
    const apOnlyTruncated: FinanceWorkingCapitalOut = {
      ...SAMPLE_WORKBENCH,
      truncated: true,
      arAging: { ...SAMPLE_WORKBENCH.arAging, truncated: false },
      apAging: { ...SAMPLE_WORKBENCH.apAging, truncated: true },
      watchlistSummary: { ...SAMPLE_WORKBENCH.watchlistSummary, truncated: false },
    };
    const apOnlyCsv = buildCreditWatchlistCsv(apOnlyTruncated, 'VND', EN_WATCHLIST_LABELS);
    expect(apOnlyCsv.slice(1).split('\r\n')).toHaveLength(3);
    expect(apOnlyCsv).not.toContain('Metadata:');

    // AR-only scan truncation must report AR scan cap (not display limit)
    const arOnlyTruncated: FinanceWorkingCapitalOut = {
      ...SAMPLE_WORKBENCH,
      truncated: true,
      arAging: { ...SAMPLE_WORKBENCH.arAging, truncated: true },
      apAging: { ...SAMPLE_WORKBENCH.apAging, truncated: false },
      watchlistSummary: { ...SAMPLE_WORKBENCH.watchlistSummary, truncated: false },
    };
    const arOnlyLines = buildCreditWatchlistCsv(arOnlyTruncated, 'VND', EN_WATCHLIST_LABELS)
      .slice(1)
      .split('\r\n');
    expect(arOnlyLines).toHaveLength(4);
    expect(arOnlyLines[3]).toBe(
      '2026-11,2026-11-25,Metadata: Partial AR scan (truncated),,,,,,AR scan cap reached; exported overdue/open balances and flagged customers may be partial.,VND',
    );
  });

  it('sanitizes filenames against diacritics, path traversal, and unsafe characters and triggers safe Blob download', () => {
    expect(sanitizeCsvFilenameSegment('../../Công ty Đỏ/2026', 'fallback')).toBe('cong-ty-do-2026');
    expect(sanitizeCsvFilenameSegment('///', 'fallback')).toBe('fallback');
    expect(sanitizeCsvFilename('../evil\\name\r\n.csv')).toBe('evil-name.csv');
    expect(
      sanitizeCsvFilename(workingCapitalAgingCsvFilename('2026-11', '2026-11-25', 'Công ty ABC')),
    ).toBe('cong-ty-abc-working-capital-aging-2026-11-2026-11-25.csv');
    expect(workingCapitalAgingCsvFilename('2026-11', '2026-11-25', 'Công ty ABC')).toBe(
      'cong-ty-abc-working-capital-aging-2026-11-2026-11-25.csv',
    );
    expect(creditWatchlistCsvFilename('2026-Q4', '2026-12-23')).toBe(
      'working-capital-watchlist-2026-q4-2026-12-23.csv',
    );

    vi.useFakeTimers();
    const appended: unknown[] = [];
    const removed: unknown[] = [];
    const clicked: boolean[] = [];
    const createdBlobs: Blob[] = [];
    const revokedUrls: string[] = [];

    const fakeAnchor = {
      href: '',
      download: '',
      style: { display: '' },
      parentNode: {
        removeChild: (node: unknown) => {
          removed.push(node);
        },
      },
      click: () => {
        clicked.push(true);
      },
    };
    const origDocument = globalThis.document;
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;

    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: {
        createElement: (tag: string) => {
          expect(tag).toBe('a');
          return fakeAnchor;
        },
        body: {
          appendChild: (node: unknown) => {
            appended.push(node);
          },
        },
      },
    });
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      createdBlobs.push(blob as Blob);
      return 'blob:working-capital-test';
    };
    URL.revokeObjectURL = (url: string) => {
      revokedUrls.push(url);
    };

    try {
      downloadWorkingCapitalCsv('../unsafe/aging 2026.csv', `${CSV_UTF8_BOM}a,b\r\n1,2`);
      expect(fakeAnchor.download).toBe('unsafe-aging-2026.csv');
      expect(fakeAnchor.href).toBe('blob:working-capital-test');
      expect(appended).toHaveLength(1);
      expect(clicked).toHaveLength(1);
      expect(removed).toHaveLength(1);
      expect(createdBlobs).toHaveLength(1);
      expect(createdBlobs[0]?.type).toBe('text/csv;charset=utf-8');
      expect(revokedUrls).toHaveLength(0);
      vi.advanceTimersByTime(1000);
      expect(revokedUrls).toEqual(['blob:working-capital-test']);
    } finally {
      if (origDocument === undefined) {
        Reflect.deleteProperty(globalThis, 'document');
      } else {
        Object.defineProperty(globalThis, 'document', {
          configurable: true,
          value: origDocument,
        });
      }
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      vi.useRealTimers();
    }
  });

  it('renders CCC KPI, Top-5 slow payers & upcoming supplier payables with 1-click links and executive CSV export (#13050)', async () => {
    const html = await renderWorkbench(SAMPLE_WORKBENCH, 'vi');
    expect(html).toContain('data-testid="working-capital-kpi-ccc"');
    expect(html).toContain('data-testid="working-capital-export-executive-csv"');
    expect(html).toContain('data-testid="working-capital-cash-action-hub"');
    expect(html).toContain('data-testid="working-capital-top-slow-payers"');
    expect(html).toContain('data-testid="working-capital-top-upcoming-payables"');
    expect(html).toContain('data-testid="working-capital-slow-payer-remind-0"');
    expect(html).toContain('/demo/payment-reminders');
    expect(html).toContain('data-testid="working-capital-upcoming-payable-pay-0"');
    expect(html).toContain('/demo/vendors');
    expect(html).not.toContain(CUSTOMER_B_ID);
    expect(html).not.toMatch(/Ask\s+Ly|Hỏi\s+Ly/i);

    const execLabels: WorkingCapitalExecutiveCsvLabels = {
      headers: {
        section: 'Section',
        item: 'Metric / Party',
        amount: 'Amount',
        daysOrShare: 'Days / Share (%)',
        statusOrDue: 'Due date / Notes',
        currency: 'Currency',
      },
      sections: {
        kpi: 'Executive KPIs',
        slowPayers: 'Top-5 Slow-Paying Customers',
        upcomingPayables: 'Top-5 Upcoming Supplier Payables',
        metadata: 'Data Integrity',
      },
      kpis: {
        period: 'Analysis period',
        asOf: 'As-of date',
        openAr: 'Open AR',
        openAp: 'Open AP',
        netArMinusAp: 'Net AR - AP',
        closingInventory: 'Closing inventory',
        dsoDays: 'DSO',
        dpoDays: 'DPO',
        dioDays: 'DIO',
        cccDays: 'CCC',
        arOverdue: 'AR overdue',
        apOverdue: 'AP overdue',
      },
      unnamedCustomer: 'Unnamed customer',
      unnamedSupplier: 'Unnamed supplier',
      notAvailable: 'N/A',
      cccWithInventoryNote: 'DIO + DSO - DPO',
      cccServiceNote: 'DSO - DPO',
      truncatedNote: 'Partial data',
      estimatedDueDatesNote: 'Estimated due dates',
    };
    const csv = buildWorkingCapitalExecutiveCsv(
      {
        ...SAMPLE_WORKBENCH,
        topSlowPayingCustomers: [
          {
            partyId: CUSTOMER_A_ID,
            partyName: '=SUM(A1:A5)',
            totalOpenAr: '10000000',
            overdueTotal: '10000000',
            overdueSharePct: '100.00',
            maxDaysOverdue: 45,
            overdueInvoiceCount: 1,
          },
        ],
      },
      'VND',
      execLabels,
    );
    expect(csv.startsWith(CSV_UTF8_BOM)).toBe(true);
    expect(csv).toContain("'=SUM(A1:A5)");
    expect(csv).toContain('Executive KPIs,CCC,,17.9,DIO + DSO - DPO,');
    expect(workingCapitalExecutiveCsvFilename('2026-11', '2026-11-25', 'acme')).toBe(
      'acme-working-capital-executive-2026-11-2026-11-25.csv',
    );

    // Cash-only SME with inventory + live CCC is NOT treated as empty
    const cashOnlyInventory: FinanceWorkingCapitalOut = {
      ...EMPTY_WORKBENCH,
      ratios: {
        ...EMPTY_WORKBENCH.ratios,
        closingInventory: '50000000',
        dioDays: '15.0',
        cashConversionCycleDays: '15.0',
        cccIncludesInventory: true,
      },
    };
    expect(isEmptyWorkingCapital(EMPTY_WORKBENCH)).toBe(true);
    expect(isEmptyWorkingCapital(cashOnlyInventory)).toBe(false);
  });
});
