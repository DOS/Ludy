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
    netArMinusAp: '105000000',
    periodRevenue: '150000000',
    periodCogs: '95000000',
    periodPurchases: '110000000',
    dpoDenominator: '95000000',
    dpoDenominatorSource: 'cogs',
    dsoDays: '34.2',
    dpoDays: '26.3',
    netWorkingCapitalGapDays: '7.9',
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
    netArMinusAp: '0',
    periodRevenue: '0',
    periodCogs: '0',
    periodPurchases: '0',
    dpoDenominator: '0',
    dpoDenominatorSource: 'none',
    dsoDays: null,
    dpoDays: null,
    netWorkingCapitalGapDays: null,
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
    expect(html).toContain('+7,9 ngày');
    expect(html).toContain('Cần tự tài trợ vốn lưu động');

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
        netWorkingCapitalGapDays: null,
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
        netWorkingCapitalGapDays: '-12.5',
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
});
