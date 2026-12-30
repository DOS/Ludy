// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for the Ads overview UX upgrade (#13894):
// - Decimal-safe CTR, CPC, and ROAS KPI calculations across currencies and edge cases
// - Daily spend trend chart data normalization and responsive SVG rendering
// - Scannable alert cards in AdsFlagsCard and AdsWeeklyNoteCard with >= 44px mobile jump links
// - Zero native title= tooltips, zero em dashes, and EN/VI locale parity
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdsFlag, AdsSummary, AdsWeeklyNote } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { parseAdsSearch } from '../src/lib/ads.ts';
import {
  barRectGeometry,
  buildDailySpendChart,
  computeAdsKpis,
  flagSeverity,
  flagTargetSearch,
  weeklySpendDeltaTone,
} from '../src/lib/ads-overview.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      search,
      hash,
      className,
      'data-testid': testId,
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      search?: Record<string, unknown>;
      hash?: string;
      className?: string;
      'data-testid'?: string;
    }) => {
      const path = to.replace(/\$(\w+)/g, (_match, name: string) => params?.[name] ?? '');
      const qs = search
        ? new URLSearchParams(
            Object.entries(search)
              .filter(([, v]) => v !== undefined)
              .map(([k, v]) => [k, String(v)]),
          ).toString()
        : '';
      const href = `${path}${qs ? `?${qs}` : ''}${hash ? `#${hash}` : ''}`;
      return createElement('a', { href, className, 'data-testid': testId }, children);
    },
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    client: { channels: { oauthStart: () => Promise.reject(new Error('not called')) } },
  };
});

const { AdsDailySpendChart } = await import('../src/components/ads-daily-spend-chart.tsx');
const { AdsFlagsCard } = await import('../src/components/ads-flags.tsx');
const { AdsWeeklyNoteCard } = await import('../src/components/ads-weekly-note.tsx');
const { Totals } = await import('../src/routes/ads.tsx');

function render(node: ReactNode, locale: 'en' | 'vi' = 'en'): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={client.current}>
        <IntlProvider locale={locale} messages={catalog(locale)}>
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

const makeDay = (day: string, spend: string, settled = true): AdsSummary['days'][number] => ({
  day,
  spend,
  impressions: 10000,
  clicks: 250,
  results: '5',
  costPerResult: null,
  reach: 8000,
  settled,
});

const makeSummary = (over: Partial<AdsSummary> = {}): AdsSummary => ({
  adAccountId: '0190c4a1-0000-7000-8000-000000000001',
  currency: 'USD',
  timeZone: 'UTC',
  resultKind: 'purchase',
  from: '2026-11-01',
  to: '2026-11-03',
  total: { spend: '100.00', impressions: 4000, clicks: 100, results: '10', costPerResult: '10.00' },
  months: [{ month: '2026-11', spend: '100.00', impressions: 4000, clicks: 100, results: '10', costPerResult: '10.00' }],
  campaigns: [{ externalObjectId: 'c1', name: 'Launch Campaign', spend: '100.00', impressions: 4000, clicks: 100, results: '10', costPerResult: '10.00' }],
  days: [makeDay('2026-11-01', '25.00', true), makeDay('2026-11-02', '50.00', true), makeDay('2026-11-03', '25.00', false)],
  settledThrough: '2026-11-02',
  syncedThrough: '2026-11-03',
  ...over,
});

beforeEach(() => client.current.clear());

describe('computeAdsKpis', () => {
  it('computes CTR, CPC, and ROAS with Decimal precision across currencies', () => {
    expect(computeAdsKpis({ spend: '100.00', impressions: 4000, clicks: 100 }, 'USD', '325.00')).toEqual({
      ctrPercent: '2.50',
      cpc: '1.00',
      roas: '3.25',
    });

    expect(computeAdsKpis({ spend: '1500000', impressions: 12000, clicks: 340 }, 'VND', '4500000')).toEqual({
      ctrPercent: '2.83',
      cpc: '4412',
      roas: '3.00',
    });

    // KWD uses 3 decimal places.
    expect(computeAdsKpis({ spend: '10.000', impressions: 1000, clicks: 3 }, 'KWD', null)).toEqual({
      ctrPercent: '0.30',
      cpc: '3.333',
      roas: null,
    });
  });

  it('handles zero, missing, negative, and malformed values without throwing or returning NaN', () => {
    expect(computeAdsKpis({ spend: '0', impressions: 0, clicks: 0 }, 'USD', null)).toEqual({
      ctrPercent: null,
      cpc: null,
      roas: null,
    });

    expect(computeAdsKpis({ spend: '0', impressions: 100, clicks: 5 }, 'USD', '500')).toEqual({
      ctrPercent: '5.00',
      cpc: '0.00',
      roas: null,
    });

    expect(computeAdsKpis({ spend: '-10', impressions: -5, clicks: -1 }, 'USD', '-50')).toEqual({
      ctrPercent: null,
      cpc: null,
      roas: null,
    });

    expect(computeAdsKpis({ spend: 'bad', impressions: 1000, clicks: 10 }, 'USD', 'not-a-number')).toEqual({
      ctrPercent: '1.00',
      cpc: null,
      roas: null,
    });
  });

  it('avoids floating point drift on large sums', () => {
    expect(computeAdsKpis({ spend: '999999999999.99', impressions: 1000000, clicks: 3 }, 'USD', '2999999999999.97')).toEqual({
      ctrPercent: '0.00',
      cpc: '333333333333.33',
      roas: '3.00',
    });
  });
});

describe('buildDailySpendChart and geometry', () => {
  it('returns null for empty days and handles a single day cleanly', () => {
    expect(buildDailySpendChart([], 'USD')).toBeNull();
    const single = buildDailySpendChart([makeDay('2026-11-01', '40.50', true)], 'USD');
    expect(single).not.toBeNull();
    expect(single!.bars).toHaveLength(1);
    expect(single!.bars[0]!.heightPct).toBe(100);
    expect(single!.avgLinePct).toBeNull();
    expect(single!.unsettledCount).toBe(0);
  });

  it('normalizes bar heights, tracks unsettled days, and sums accurately with Decimal', () => {
    const data = buildDailySpendChart(
      [makeDay('2026-11-01', '0.10', true), makeDay('2026-11-02', '0.20', true), makeDay('2026-11-03', '0.30', false)],
      'USD',
    );
    expect(data).not.toBeNull();
    expect(data!.totalSpend).toBe('0.60');
    expect(data!.avgSpend).toBe('0.20');
    expect(data!.peakDay).toEqual({ day: '2026-11-03', spend: '0.30' });
    expect(data!.unsettledCount).toBe(1);
    expect(data!.bars.map((b) => b.heightPct)).toEqual([33.33, 66.67, 100]);
  });

  it('fills sparse calendar gaps as zero-spend days when a window is provided', () => {
    const sparse = [makeDay('2026-11-01', '100.00', true), makeDay('2026-11-10', '100.00', false)];
    const data = buildDailySpendChart(sparse, 'USD', {
      from: '2026-11-01',
      to: '2026-11-12',
      syncedThrough: '2026-11-10',
      settledThrough: '2026-11-08',
      backfillFrom: '2026-01-01',
    });
    expect(data).not.toBeNull();
    // Stops at syncedThrough (Nov 10), not to (Nov 12), and fills Nov 2..9 with 0 spend.
    expect(data!.bars).toHaveLength(10);
    expect(data!.totalSpend).toBe('200.00');
    expect(data!.avgSpend).toBe('20.00');
    expect(data!.bars[1]).toEqual({ day: '2026-11-02', spend: '0.00', heightPct: 0, settled: true });
    expect(data!.bars[8]).toEqual({ day: '2026-11-09', spend: '0.00', heightPct: 0, settled: false });
    expect(data!.unsettledCount).toBe(2);
    expect(data!.latestDay).toEqual({ day: '2026-11-10', spend: '100.00', settled: false });
  });

  it('respects backfillFrom so days before history start are not filled as zero spend', () => {
    const data = buildDailySpendChart([makeDay('2026-11-05', '50.00', true)], 'USD', {
      from: '2026-11-01',
      to: '2026-11-06',
      syncedThrough: '2026-11-06',
      settledThrough: '2026-11-06',
      backfillFrom: '2026-11-05',
    });
    expect(data!.bars).toHaveLength(2);
    expect(data!.bars[0]!.day).toBe('2026-11-05');
    expect(data!.avgSpend).toBe('25.00');
  });

  it('preserves stored rows that fall outside the calendar fill window instead of dropping them', () => {
    const data = buildDailySpendChart(
      [makeDay('2026-11-01', '20.00', true), makeDay('2026-11-05', '80.00', false)],
      'USD',
      {
        from: '2026-11-01',
        to: '2026-11-06',
        syncedThrough: '2026-11-03',
        settledThrough: '2026-11-02',
        backfillFrom: '2026-01-01',
      },
    );
    expect(data!.bars.map((b) => b.day)).toEqual(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-05']);
    expect(data!.totalSpend).toBe('100.00');
    expect(data!.peakDay).toEqual({ day: '2026-11-05', spend: '80.00' });
    expect(data!.avgSpend).toBe('25.00');
  });

  it('handles all-zero spend days without NaN', () => {
    const data = buildDailySpendChart([makeDay('2026-11-01', '0', true), makeDay('2026-11-02', '0', false)], 'USD');
    expect(data!.bars.every((b) => b.heightPct === 0)).toBe(true);
    expect(data!.avgLinePct).toBeNull();
  });

  it('keeps bar geometry bounded within 0..100 even for 13-month series', () => {
    const count = 395;
    for (const index of [0, 197, count - 1]) {
      const rect = barRectGeometry(index, count, 75);
      expect(rect.x).toBeGreaterThanOrEqual(0);
      expect(rect.x + rect.width).toBeLessThanOrEqual(100.01);
      expect(rect.y).toBe(25);
      expect(rect.height).toBe(75);
      expect(rect.width).toBeGreaterThan(0);
    }
  });
});

describe('flag metadata helpers', () => {
  const accId = '0190c4a1-0000-7000-8000-000000000001';
  const paceOrg: AdsFlag = {
    kind: 'pace',
    scope: 'org',
    adAccountId: null,
    accountName: null,
    currency: 'USD',
    cap: '100.00',
    spent: '60.00',
    projected: '180.00',
    elapsedDays: 10,
    daysInMonth: 30,
    month: '2026-11-01',
    skippedAccounts: 0,
  };
  const dayAcc: AdsFlag = {
    kind: 'day',
    scope: 'account',
    adAccountId: accId,
    accountName: 'Main USD',
    currency: 'USD',
    period: 'daily',
    cap: '10.00',
    share: '10.00',
    day: '2026-11-10',
    spend: '25.00',
    ratio: '2.50',
    skippedAccounts: 0,
  };
  const cprFlag: AdsFlag = {
    kind: 'cpr',
    adAccountId: accId,
    accountName: 'Main USD',
    campaignId: 'cmp-1',
    campaignName: 'Brand',
    currency: 'USD',
    day: '2026-11-10',
    recentCost: '15.00',
    medianCost: '5.00',
    ratio: '3.00',
    recentResults: '12',
    historyDays: 7,
  };

  it('maps severities and jump targets accurately', () => {
    expect(flagSeverity(paceOrg)).toBe('warning');
    expect(flagSeverity(dayAcc)).toBe('destructive');
    expect(flagSeverity(cprFlag)).toBe('warning');

    expect(flagTargetSearch(paceOrg, '2026-11', { account: accId, range: 'lastMonth' })).toEqual({
      account: accId,
      range: 'lastMonth',
      settings: true,
      tab: 'running',
    });
    expect(flagTargetSearch(dayAcc, '2026-11')).toEqual({ account: accId, range: 'thisMonth' });
    expect(flagTargetSearch(dayAcc, '2026-12')).toEqual({ account: accId, range: 'lastMonth' });
    expect(flagTargetSearch(dayAcc, '2027-01')).toEqual({ account: accId, range: 'last3Months' });
    expect(flagTargetSearch(cprFlag, '2026-12')).toEqual({ account: accId, range: 'last3Months' });
    expect(flagTargetSearch({ ...paceOrg, scope: 'account', adAccountId: accId, accountName: 'Main USD' })).toEqual({
      account: accId,
      range: 'thisMonth',
    });
    expect(parseAdsSearch({ settings: true, tab: 'running' })).toEqual({ settings: true, tab: 'running' });
    expect(parseAdsSearch({ settings: true, tab: 'invalid' })).toEqual({ settings: true });
  });

  it('classifies weekly spend delta tones safely', () => {
    expect(weeklySpendDeltaTone('0.00')).toBe('neutral');
    expect(weeklySpendDeltaTone('-20.00')).toBe('negative');
    expect(weeklySpendDeltaTone('15.50')).toBe('positive');
    expect(weeklySpendDeltaTone('invalid')).toBe('neutral');
  });
});

describe('Ads overview SSR components', () => {
  it('renders CTR, CPC, and ROAS KPI cards in Totals with graceful N/A when revenue is missing', () => {
    const html = render(<Totals summary={makeSummary()} currency="USD" canManage={false} />);
    expect(html).toContain('data-testid="ads-efficiency-kpis"');
    expect(html).toContain(en.ads.totals.ctr);
    expect(html).toContain(en.ads.totals.cpc);
    expect(html).toContain(en.ads.totals.roas);
    expect(html).toContain('2.5%');
    expect(html).toContain('1.00');
    expect(html).toContain(en.ads.totals.notAvailable);
    expect(html).toContain(en.ads.totals.roasNoRevenue);
    expect(html).not.toContain('<button');
    expect(html).not.toContain('title=');

    const withRevenue = render(<Totals summary={makeSummary()} currency="USD" canManage={false} attributedRevenue="325.00" />);
    expect(withRevenue).toContain('3.25x');
    expect(withRevenue).not.toContain(en.ads.totals.roasNoRevenue);

    const withAttrLink = render(<Totals summary={makeSummary()} currency="USD" canManage={false} slug="acme" crmOn />);
    expect(withAttrLink).toContain('data-testid="ads-roas-attribution-link"');
    expect(withAttrLink).toContain('/acme/reports?area=attribution');
    expect(withAttrLink).not.toContain('<button');
  });

  it('renders AdsDailySpendChart with summary stats, unsettled legend, and zero native title tooltips', () => {
    const s = makeSummary();
    const html = render(<AdsDailySpendChart days={s.days} currency="USD" rangeLabel="This month" />);
    expect(html).toContain('data-testid="ads-daily-spend-chart"');
    expect(html).toContain('data-testid="ads-daily-spend-avg-line"');
    expect(html).toContain('data-settled="false"');
    expect(html).toContain(en.ads.dailyChart.peakLabel);
    expect(html).toContain(en.ads.dailyChart.averageLabel);
    expect(html).toContain(en.ads.dailyChart.latestLabel);
    expect(html).toContain('role="img"');
    expect(html).not.toContain('title=');

    const viHtml = render(<AdsDailySpendChart days={s.days} currency="USD" rangeLabel="Tháng này" />, 'vi');
    expect(viHtml).toContain(viMessages.ads.dailyChart.title);
    expect(viHtml).not.toContain('title=');
  });

  it('renders AdsFlagsCard as scannable alert cards with >= 44px jump links and zero native tooltips', () => {
    const accId = '0190c4a1-0000-7000-8000-000000000001';
    const flags: AdsFlag[] = [
      {
        kind: 'day',
        scope: 'account',
        adAccountId: accId,
        accountName: 'Main USD',
        currency: 'USD',
        period: 'daily',
        cap: '10.00',
        share: '10.00',
        day: '2026-11-10',
        spend: '25.00',
        ratio: '2.50',
        skippedAccounts: 0,
      },
      {
        kind: 'pace',
        scope: 'org',
        adAccountId: null,
        accountName: null,
        currency: 'USD',
        cap: '300.00',
        spent: '150.00',
        projected: '450.00',
        elapsedDays: 10,
        daysInMonth: 30,
        month: '2026-11-01',
        skippedAccounts: 0,
      },
    ];
    client.current.setQueryData(['ads', 'flags'], flags);
    // 2026-12-01T00:30:00Z is already Dec in UTC and Asia/Ho_Chi_Minh, so Nov 10 maps to lastMonth;
    // in America/Los_Angeles it is still Nov 30, so Nov 10 maps to thisMonth.
    const fixedNow = new Date('2026-12-01T00:30:00Z');
    const html = render(
      <AdsFlagsCard
        slug="acme"
        accounts={[{ id: accId, timeZone: 'Asia/Ho_Chi_Minh' }]}
        currentSearch={{ account: accId, range: 'lastMonth' }}
        now={fixedNow}
      />,
    );
    expect(html).toContain('data-testid="ads-flags-card"');
    expect(html).toContain('data-testid="ads-flag-item-day"');
    expect(html).toContain('data-testid="ads-flag-item-pace"');
    expect(html).toContain('2 alerts');
    expect(html).toContain('2.5x');
    expect(html).toContain('min-h-11');
    expect(html).toContain(`/acme/ads?account=${accId}&amp;range=lastMonth#ads-account-panel`);
    expect(html).toContain('settings=true&amp;tab=running');
    expect(html).not.toContain('settings=true&amp;tab=running#ads-account-panel');
    expect(html).not.toContain('title=');

    const laHtml = render(
      <AdsFlagsCard slug="acme" accounts={[{ id: accId, timeZone: 'America/Los_Angeles' }]} now={fixedNow} />,
    );
    expect(laHtml).toContain(`/acme/ads?account=${accId}&amp;range=thisMonth#ads-account-panel`);

    const viHtml = render(<AdsFlagsCard slug="acme" now={fixedNow} />, 'vi');
    expect(viHtml).toContain('2 cảnh báo');
    expect(viHtml).toContain(viMessages.ads.flags.openDailySpend);
    expect(viHtml).toContain(viMessages.ads.flags.reviewCaps.replaceAll('&', '&amp;'));
  });

  it('renders AdsWeeklyNoteCard with platform cards and a >= 44px top-mover jump link', () => {
    const notes: AdsWeeklyNote[] = [
      {
        currency: 'USD',
        recentFrom: '2026-11-08',
        recentTo: '2026-11-14',
        priorFrom: '2026-11-01',
        priorTo: '2026-11-07',
        recentSpend: '500.00',
        priorSpend: '400.00',
        spendDelta: '100.00',
        platforms: [
          {
            provider: 'meta_ads',
            accountCount: 1,
            recentSpend: '500.00',
            priorSpend: '400.00',
            spendDelta: '100.00',
            resultKind: 'purchase',
            recentResults: '20',
            priorResults: '10',
            recentCostPerResult: '25.00',
            priorCostPerResult: '40.00',
            cprDelta: '-15.00',
          },
        ],
        topMover: {
          adAccountId: '0190c4a1-0000-7000-8000-000000000002',
          accountName: 'Meta Global',
          provider: 'meta_ads',
          externalObjectId: 'cmp-1',
          campaignName: 'Spring Promo',
          recentSpend: '500.00',
          priorSpend: '400.00',
          spendDelta: '100.00',
        },
        skippedAccounts: 0,
      },
    ];
    client.current.setQueryData(['ads', 'weeklyNote'], notes);
    const html = render(<AdsWeeklyNoteCard slug="acme" />);
    expect(html).toContain('data-testid="ads-weekly-note-card"');
    expect(html).toContain('data-testid="ads-weekly-top-mover-jump"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('/acme/ads?account=0190c4a1-0000-7000-8000-000000000002&amp;range=last3Months#ads-account-panel');
    expect(html).not.toContain('title=');

    const viHtml = render(<AdsWeeklyNoteCard slug="acme" />, 'vi');
    expect(viHtml).toContain(viMessages.ads.weeklyNote.topMoverLabel);
    expect(viHtml).toContain(viMessages.ads.weeklyNote.viewAccount);
  });

  it('keeps EN and VI copy in parity with zero em dashes for all new overview keys', () => {
    const groups = [
      [en.ads.dailyChart, viMessages.ads.dailyChart],
      [en.ads.flags.kinds, viMessages.ads.flags.kinds],
      [
        {
          countLabel: en.ads.flags.countLabel,
          scopeOrg: en.ads.flags.scopeOrg,
          scopeAccount: en.ads.flags.scopeAccount,
          ratioValue: en.ads.flags.ratioValue,
          openAccount: en.ads.flags.openAccount,
          openDailySpend: en.ads.flags.openDailySpend,
          reviewCaps: en.ads.flags.reviewCaps,
        },
        {
          countLabel: viMessages.ads.flags.countLabel,
          scopeOrg: viMessages.ads.flags.scopeOrg,
          scopeAccount: viMessages.ads.flags.scopeAccount,
          ratioValue: viMessages.ads.flags.ratioValue,
          openAccount: viMessages.ads.flags.openAccount,
          openDailySpend: viMessages.ads.flags.openDailySpend,
          reviewCaps: viMessages.ads.flags.reviewCaps,
        },
      ],
      [
        {
          spendDeltaLabel: en.ads.weeklyNote.spendDeltaLabel,
          cprDeltaLabel: en.ads.weeklyNote.cprDeltaLabel,
          topMoverLabel: en.ads.weeklyNote.topMoverLabel,
          viewAccount: en.ads.weeklyNote.viewAccount,
        },
        {
          spendDeltaLabel: viMessages.ads.weeklyNote.spendDeltaLabel,
          cprDeltaLabel: viMessages.ads.weeklyNote.cprDeltaLabel,
          topMoverLabel: viMessages.ads.weeklyNote.topMoverLabel,
          viewAccount: viMessages.ads.weeklyNote.viewAccount,
        },
      ],
      [
        {
          ctr: en.ads.totals.ctr,
          cpc: en.ads.totals.cpc,
          roas: en.ads.totals.roas,
          notAvailable: en.ads.totals.notAvailable,
          ctrHint: en.ads.totals.ctrHint,
          cpcHint: en.ads.totals.cpcHint,
          roasHint: en.ads.totals.roasHint,
          noImpressionsYet: en.ads.totals.noImpressionsYet,
          noClicksYet: en.ads.totals.noClicksYet,
          roasNoRevenue: en.ads.totals.roasNoRevenue,
          openAttribution: en.ads.totals.openAttribution,
          roasNoSpend: en.ads.totals.roasNoSpend,
        },
        {
          ctr: viMessages.ads.totals.ctr,
          cpc: viMessages.ads.totals.cpc,
          roas: viMessages.ads.totals.roas,
          notAvailable: viMessages.ads.totals.notAvailable,
          ctrHint: viMessages.ads.totals.ctrHint,
          cpcHint: viMessages.ads.totals.cpcHint,
          roasHint: viMessages.ads.totals.roasHint,
          noImpressionsYet: viMessages.ads.totals.noImpressionsYet,
          noClicksYet: viMessages.ads.totals.noClicksYet,
          roasNoRevenue: viMessages.ads.totals.roasNoRevenue,
          openAttribution: viMessages.ads.totals.openAttribution,
          roasNoSpend: viMessages.ads.totals.roasNoSpend,
        },
      ],
    ] as const;

    for (const [enGroup, viGroup] of groups) {
      expect(Object.keys(enGroup).sort()).toEqual(Object.keys(viGroup).sort());
      for (const value of [...Object.values(enGroup), ...Object.values(viGroup)]) {
        expect(value).not.toContain('\u2014');
      }
    }
  });
});
