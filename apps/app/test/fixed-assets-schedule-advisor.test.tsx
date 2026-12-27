// SPDX-License-Identifier: AGPL-3.0-only
// SSR component and CSV tests for the Ly Monthly Depreciation & Prepaid Schedule Advisor (#13048):
// verifies natural Vietnamese & English rendering (VN 214/242 and Global equivalents), anomaly badges,
// deterministic AI-off operation, zero coworker chat buttons, and formula-safe workpaper CSV export.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DepreciationPreflightReport } from '@ludy/kernel-contract';
import { buildDepreciationPreflightWorkpaperCsv } from '../src/lib/fixed-assets-csv.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')), retryOnMount: false });
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: cache.current, errorMessage: String, apiFetch: () => Promise.reject(new Error('not used')), getCurrentOrg: () => 'demo-org' };
});
vi.mock('../src/components/entity-switcher.tsx', () => ({ useChosenEntity: () => ({ ready: true, legalEntityId: undefined }) }));

const { DepreciationScheduleAdvisorCard } = await import('../src/routes/fixed-assets.tsx');
const { catalog } = await import('../src/i18n/runtime.ts');

const BASE_REPORT: DepreciationPreflightReport = {
  month: '2026-03',
  legalEntityId: '0190a000-0000-7000-8000-0000000000a0',
  regime: 'tt133',
  currency: 'VND',
  periodLocked: false,
  lockedThrough: null,
  totalCost: '48000000',
  openingAccumulated: '2000000',
  openingNbv: '46000000',
  dueMonthlyCharge: '2000000',
  postedThisMonthTotal: '0',
  closingAccumulated: '4000000',
  closingNbv: '44000000',
  dueCount: 2,
  postedCount: 0,
  fullyAmortizedCount: 0,
  heldBackCount: 0,
  fixedAssets: {
    assetCount: 1,
    dueCount: 1,
    postedCount: 0,
    fullyAmortizedCount: 0,
    totalCost: '36000000',
    openingAccumulated: '1000000',
    openingNbv: '35000000',
    dueMonthlyCharge: '1000000',
    postedThisMonthTotal: '0',
    closingAccumulated: '2000000',
    closingNbv: '34000000',
  },
  prepaidCosts: {
    assetCount: 1,
    dueCount: 1,
    postedCount: 0,
    fullyAmortizedCount: 0,
    totalCost: '12000000',
    openingAccumulated: '1000000',
    openingNbv: '11000000',
    dueMonthlyCharge: '1000000',
    postedThisMonthTotal: '0',
    closingAccumulated: '2000000',
    closingNbv: '10000000',
  },
  anomalies: [
    {
      code: 'unposted_prior_month_gap',
      severity: 'warning',
      assetId: '0190a000-0000-7000-8000-0000000000a1',
      assetName: 'Máy in văn phòng',
      kind: 'fixed_asset',
      account: '2141',
      missingMonths: ['2026-02'],
    },
    {
      code: 'mid_month_disposal_proration',
      severity: 'warning',
      assetId: '0190a000-0000-7000-8000-0000000000a2',
      assetName: 'Phần mềm kế toán 12 tháng',
      kind: 'prepaid_cost',
      account: '242',
    },
  ],
  items: [
    {
      assetId: '0190a000-0000-7000-8000-0000000000a1',
      kind: 'fixed_asset',
      name: '=HYPERLINK("https://evil.example")',
      assetAccount: '2111',
      accumulatedAccount: '2141',
      expenseAccount: '6422',
      startMonth: '2026-01',
      lastMonth: '2028-12',
      months: 36,
      endedMonth: null,
      cost: '36000000',
      openingAccumulated: '1000000',
      openingNbv: '35000000',
      monthlyCharge: '1000000',
      alreadyPostedThisMonth: false,
      postedThisMonthAmount: '0',
      closingAccumulated: '2000000',
      closingNbv: '34000000',
      status: 'due',
      anomalyCodes: ['unposted_prior_month_gap'],
    },
  ],
  canPrepareProposal: true,
  requiresHumanApproval: true,
  deterministicOnly: true,
};

function renderCard(
  report: DepreciationPreflightReport | undefined,
  locale: 'vi' | 'en',
  opts: { canEnter?: boolean; isGlobalOrg?: boolean } = {},
): string {
  cache.current.clear();
  if (report !== undefined) {
    cache.current.setQueryData(['fixedAssets', 'depreciationPreflight'], report, { updatedAt: 1000 });
  }
  return renderToString(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <DepreciationScheduleAdvisorCard
          canEnter={opts.canEnter ?? true}
          isGlobalOrg={opts.isGlobalOrg ?? false}
          bookCurrency={report?.currency ?? 'VND'}
          orgSlug="demo-org"
          onPrepareProposal={() => undefined}
        />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => cache.current?.clear());

describe('DepreciationScheduleAdvisorCard (#13048)', () => {
  it('renders Vietnamese VN 214/242 advisor card with anomalies, KPI roll-forward, and zero coworker chat controls', () => {
    const html = renderCard(BASE_REPORT, 'vi');
    expect(html).toContain('data-testid="depreciation-schedule-advisor"');
    expect(html).toContain('Lịch khấu hao 214 &amp; phân bổ 242 hằng tháng');
    expect(html).toContain('hoạt động đầy đủ khi tắt AI');
    expect(html).toContain('data-code="unposted_prior_month_gap"');
    expect(html).toContain('data-code="mid_month_disposal_proration"');
    expect(html).toContain('02/2026');
    expect(html).toContain('Lập đề xuất khấu hao tháng');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Ask Ly');
  });

  it('renders Global English copy cleanly without VN account numbers and respects locked period', () => {
    const lockedGlobal: DepreciationPreflightReport = {
      ...BASE_REPORT,
      regime: 'us_gaap',
      currency: 'USD',
      periodLocked: true,
      lockedThrough: '2026-03-31',
      canPrepareProposal: false,
      anomalies: [],
    };
    const html = renderCard(lockedGlobal, 'en', { isGlobalOrg: true });
    expect(html).toContain('Monthly depreciation &amp; prepaid schedule advisor');
    expect(html).toContain('data-testid="schedule-advisor-locked"');
    expect(html).toContain('disabled=""');
    expect(html).not.toContain('(214)');
    expect(html).not.toContain('(242)');
  });

  it('neutralizes spreadsheet formula prefixes in workpaper CSV output', () => {
    const csv = buildDepreciationPreflightWorkpaperCsv(BASE_REPORT, {
      headers: {
        month: 'Month',
        name: 'Name',
        kind: 'Kind',
        assetAccount: 'Asset',
        accumulatedAccount: 'Accumulated',
        expenseAccount: 'Expense',
        startMonth: 'Start',
        lastMonth: 'Last',
        months: 'Months',
        status: 'Status',
        cost: 'Cost',
        openingAccumulated: 'Opening Accum',
        openingNbv: 'Opening NBV',
        monthlyCharge: 'Monthly Charge',
        postedThisMonth: 'Posted',
        closingAccumulated: 'Closing Accum',
        closingNbv: 'Closing NBV',
        currency: 'Currency',
        anomalies: 'Anomalies',
      },
      kinds: { fixed_asset: 'Fixed asset', prepaid_cost: 'Prepaid cost' },
      statuses: {
        due: 'Due',
        posted: 'Posted',
        fully_amortized: 'Fully amortized',
        held_back: 'Held back',
        not_due: 'Not due',
      },
      anomalies: {
        missing_useful_life: 'Missing useful life',
        already_fully_amortized: 'Already fully amortized',
        unposted_prior_month_gap: 'Unposted prior-month gap',
        mid_month_disposal_proration: 'Disposal in target month',
      },
      totalRowLabel: 'TOTAL',
    });

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('"\'=HYPERLINK(""https://evil.example"")"');
    expect(csv).toContain('2026-03,TOTAL,,,,,,,,,48000000,2000000,46000000,2000000,0,4000000,44000000,VND,');
  });
});
