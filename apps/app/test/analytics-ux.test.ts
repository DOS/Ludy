// SPDX-License-Identifier: AGPL-3.0-only
// Focused unit tests for Analytics UX helpers (#13841):
// period-over-period % delta math (decimal-safe, zero/negative/missing/tiny),
// custom date validation & URL search sync, EN/VI metric label mapping + humanize fallback,
// multi-currency-safe series grouping, and SVG chart geometry (empty/single/flat/negative/multi-point).
import { describe, expect, it } from 'vitest';
import { ANALYTICS_SERIES_MAX_DAYS, type AnalyticsAlertListView, type AnalyticsDailyMetricPoint } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  KNOWN_METRIC_KEYS,
  alertToPeriodDelta,
  applyOptimisticAlertAcknowledge,
  buildAnalyticsUrlSearch,
  buildChartGeometry,
  comparisonValueForMetricCurrency,
  computePeriodDelta,
  deltaToneForMetric,
  formatCompactAxisValue,
  formatMetricLabel,
  groupSeriesByMetric,
  humanizeMetricKey,
  isImmediatelyPreviousMonth,
  isLastDayOfMonth,
  isMonetaryMetricKey,
  isUnacknowledgedOnlyAlertQueryKey,
  isValidCalendarDate,
  metricAggregationMode,
  periodDeltaFromKpiDelta,
  pickAuthoritativeAlertCount,
  previousPeriodRange,
  pruneAcknowledgeErrors,
  rangeForWindow,
  readAnalyticsUrlState,
  resolveNextAlertFocusTarget,
  resolveViewerTimeZone,
  revertOptimisticAlertAcknowledge,
  shouldSyncAnalyticsUrl,
  sumSeriesForMetricCurrency,
  todayInTimeZone,
  validateCustomDateRange,
} from '../src/lib/analytics-ux.ts';

describe('analytics-ux helpers (#13841)', () => {
  describe('date range validation and previous period calculation', () => {
    it('validates real calendar dates and rejects impossible dates', () => {
      expect(isValidCalendarDate('2026-12-15')).toBe(true);
      expect(isValidCalendarDate('2024-02-29')).toBe(true);
      expect(isValidCalendarDate('2026-02-29')).toBe(false);
      expect(isValidCalendarDate('2026-13-01')).toBe(false);
      expect(isValidCalendarDate('2026-1-5')).toBe(false);
      expect(isValidCalendarDate('not-a-date')).toBe(false);
    });

    it('enforces start <= end and ANALYTICS_SERIES_MAX_DAYS', () => {
      expect(validateCustomDateRange('2026-12-01', '2026-12-15')).toEqual({
        ok: true,
        from: '2026-12-01',
        to: '2026-12-15',
        days: 15,
      });
      expect(validateCustomDateRange('2026-12-15', '2026-12-15')).toEqual({
        ok: true,
        from: '2026-12-15',
        to: '2026-12-15',
        days: 1,
      });
      expect(validateCustomDateRange('2026-12-20', '2026-12-15').ok).toBe(false);
      expect(validateCustomDateRange('2026-12-20', '2026-12-15')).toMatchObject({
        ok: false,
        error: 'inverted_range',
      });
      expect(validateCustomDateRange('2026-02-30', '2026-03-05')).toMatchObject({
        ok: false,
        error: 'invalid_date',
      });
      expect(validateCustomDateRange('2025-01-01', '2026-12-31', ANALYTICS_SERIES_MAX_DAYS)).toMatchObject({
        ok: false,
        error: 'span_too_large',
        maxDays: ANALYTICS_SERIES_MAX_DAYS,
      });
    });

    it('computes exact preceding equal-length periods', () => {
      expect(previousPeriodRange('2026-12-09', '2026-12-15')).toEqual({
        from: '2026-12-02',
        to: '2026-12-08',
      });
      expect(previousPeriodRange('2026-12-15', '2026-12-15')).toEqual({
        from: '2026-12-14',
        to: '2026-12-14',
      });
      expect(previousPeriodRange('2026-12-20', '2026-12-10')).toBeNull();
    });

    it('computes inclusive preset windows cleanly', () => {
      expect(rangeForWindow(7, '2026-12-15')).toEqual({ from: '2026-12-09', to: '2026-12-15' });
      expect(rangeForWindow(30, '2026-12-15')).toEqual({ from: '2026-11-16', to: '2026-12-15' });
      expect(rangeForWindow(90, '2026-12-15')).toEqual({ from: '2026-09-17', to: '2026-12-15' });
    });
  });

  describe('URL search parameter sync', () => {
    it('round-trips tab, custom range, metric filter, and view mode while preserving unrelated params', () => {
      const search = buildAnalyticsUrlSearch(
        {
          tab: 'sources',
          preset: 'custom',
          from: '2026-11-01',
          to: '2026-11-30',
          metric: 'revenue',
          view: 'table',
        },
        '?foo=bar',
      );
      expect(search).toContain('foo=bar');
      expect(search).toContain('tab=sources');
      expect(search).toContain('range=custom');
      expect(search).toContain('from=2026-11-01');
      expect(search).toContain('to=2026-11-30');
      expect(search).toContain('metric=revenue');
      expect(search).toContain('view=table');

      const parsed = readAnalyticsUrlState(search, '2026-12-15');
      expect(parsed).toEqual({
        tab: 'sources',
        preset: 'custom',
        from: '2026-11-01',
        to: '2026-11-30',
        metric: 'revenue',
        view: 'table',
      });
    });

    it('falls back safely on invalid tab, view, and inverted custom dates', () => {
      const parsed = readAnalyticsUrlState(
        '?tab=unknown&view=grid&range=custom&from=2026-12-20&to=2026-12-10',
        '2026-12-15',
      );
      expect(parsed).toEqual({
        tab: 'overview',
        preset: 30,
        from: '2026-11-16',
        to: '2026-12-15',
        metric: '',
        view: 'chart',
      });
    });

    it('clears default values and custom dates when switching back to preset', () => {
      const search = buildAnalyticsUrlSearch(
        {
          tab: 'overview',
          preset: 30,
          from: '2026-11-16',
          to: '2026-12-15',
          metric: '',
          view: 'chart',
        },
        '?tab=sources&range=custom&from=2026-11-01&to=2026-11-10&metric=revenue&view=table',
      );
      expect(search).toBe('');
    });
  });

  describe('period-over-period % delta math', () => {
    it('handles positive, negative, flat, zero-baseline, tiny, and missing baselines accurately', () => {
      expect(computePeriodDelta('120', '100')).toMatchObject({
        status: 'up',
        diff: '20',
        absPctRounded: '20',
        isTinyChange: false,
      });

      expect(computePeriodDelta('75.5', '100')).toMatchObject({
        status: 'down',
        diff: '-24.5',
        absPctRounded: '24.5',
      });

      expect(computePeriodDelta('100', '100')).toMatchObject({
        status: 'flat',
        diff: '0',
        absPctRounded: '0',
      });

      expect(computePeriodDelta('500', '0')).toMatchObject({
        status: 'new_from_zero',
        diff: '500',
        pct: null,
      });

      expect(computePeriodDelta('0', '0')).toMatchObject({
        status: 'zero_both',
        diff: '0',
        pct: '0',
      });

      expect(computePeriodDelta('1000000.5', '1000000')).toMatchObject({
        status: 'up',
        isTinyChange: true,
        absPctRounded: '0.1',
        pct: null,
      });

      expect(computePeriodDelta('999999.5', '1000000')).toMatchObject({
        status: 'down',
        isTinyChange: true,
        absPctRounded: '0.1',
        pct: null,
      });

      expect(computePeriodDelta('100', null)).toMatchObject({ status: 'unavailable', pct: null });
      expect(computePeriodDelta('abc', '100')).toMatchObject({ status: 'unavailable', pct: null });
    });

    it('uses abs(previous) for negative baselines', () => {
      expect(computePeriodDelta('-50', '-100')).toMatchObject({
        status: 'up',
        diff: '50',
        absPctRounded: '50',
      });
      expect(computePeriodDelta('-150', '-100')).toMatchObject({
        status: 'down',
        diff: '-50',
        absPctRounded: '50',
      });
      expect(computePeriodDelta('50', '-100')).toMatchObject({
        status: 'up',
        diff: '150',
        absPctRounded: '150',
      });
    });

    it('assigns semantic tones honestly for revenue, spend, and churn', () => {
      const up = computePeriodDelta('120', '100');
      const down = computePeriodDelta('80', '100');
      expect(deltaToneForMetric(up, 'revenue')).toBe('positive');
      expect(deltaToneForMetric(down, 'revenue')).toBe('negative');
      expect(deltaToneForMetric(up, 'ad_spend')).toBe('neutral');
      expect(deltaToneForMetric(down, 'ad_spend')).toBe('neutral');
      expect(deltaToneForMetric(up, 'facebook_ad_spend')).toBe('neutral');
      expect(deltaToneForMetric(up, 'marketing_cost')).toBe('neutral');
      expect(deltaToneForMetric(up, 'operating_expenses')).toBe('neutral');
      expect(deltaToneForMetric(up, 'cac')).toBe('negative');
      expect(deltaToneForMetric(down, 'cac')).toBe('positive');
      expect(deltaToneForMetric(up, 'churn_rate')).toBe('negative');
      expect(deltaToneForMetric(down, 'churn_rate')).toBe('positive');
      expect(deltaToneForMetric(computePeriodDelta('10', '0'), 'revenue')).toBe('neutral');
    });

    it('preserves decimal precision for large VND money totals', () => {
      const delta = computePeriodDelta('9999999999999999.1234', '9999999999999999.0000');
      expect(delta.status).toBe('up');
      expect(delta.diff).toBe('0.1234');
      expect(delta.isTinyChange).toBe(true);
      expect(delta.pct).toBeNull();
    });

    it('maps backend AnalyticsKpiDelta faithfully and honors deltaPct withholding (#13893)', () => {
      expect(
        periodDeltaFromKpiDelta({
          current: '125000000',
          previous: '100000000',
          delta: '25000000',
          deltaPct: '25',
        }),
      ).toMatchObject({
        status: 'up',
        absPctRounded: '25',
        isTinyChange: false,
      });

      expect(
        periodDeltaFromKpiDelta({
          current: '1000000.5',
          previous: '1000000',
          delta: '0.5',
          deltaPct: '0.00',
        }),
      ).toMatchObject({
        status: 'up',
        isTinyChange: true,
        absPctRounded: '0.1',
        pct: null,
      });

      expect(
        periodDeltaFromKpiDelta({
          current: '999999.5',
          previous: '1000000',
          delta: '-0.5',
          deltaPct: '-0.02',
        }),
      ).toMatchObject({
        status: 'down',
        isTinyChange: true,
        absPctRounded: '0.1',
        pct: null,
      });

      expect(
        periodDeltaFromKpiDelta({
          current: '1000000.6',
          previous: '1000000',
          delta: '0.6',
          deltaPct: '0.06',
        }),
      ).toMatchObject({
        status: 'up',
        isTinyChange: true,
        absPctRounded: '0.1',
        pct: null,
      });

      expect(
        periodDeltaFromKpiDelta({
          current: '500',
          previous: '0',
          delta: '500',
          deltaPct: null,
        }),
      ).toMatchObject({
        status: 'new_from_zero',
        pct: null,
      });

      expect(
        periodDeltaFromKpiDelta({
          current: '0',
          previous: '0',
          delta: '0',
          deltaPct: null,
        }),
      ).toMatchObject({
        status: 'zero_both',
        pct: '0',
      });

      // Backend explicitly withheld deltaPct despite non-zero baseline (incomplete month / truncated CRM).
      expect(
        periodDeltaFromKpiDelta({
          current: '120000000',
          previous: '100000000',
          delta: '20000000',
          deltaPct: null,
        }),
      ).toMatchObject({
        status: 'unavailable',
        pct: null,
      });

      // Explicit withheld flag overrides even a zero baseline.
      expect(
        periodDeltaFromKpiDelta(
          { current: '500', previous: '0', delta: '500', deltaPct: null },
          { withheld: true },
        ),
      ).toMatchObject({
        status: 'unavailable',
        pct: null,
      });
    });

    it('converts anomaly alerts to PeriodDelta with zero-baseline safety (#13893)', () => {
      expect(
        alertToPeriodDelta({
          actualValue: '600000',
          baselineValue: '1000000',
          deltaPct: '-40',
        }),
      ).toMatchObject({
        status: 'down',
        absPctRounded: '40',
      });

      expect(
        alertToPeriodDelta({
          actualValue: '500000',
          baselineValue: '0',
          deltaPct: '0',
        }),
      ).toMatchObject({
        status: 'new_from_zero',
        pct: null,
      });
    });

    it('applies and reverts optimistic alert acknowledge cache transforms safely (#13893)', () => {
      const alertA = {
        id: 'alert-a',
        sourceId: null,
        metricKey: 'revenue',
        metricDate: '2026-12-15',
        baselineValue: '100',
        actualValue: '50',
        deltaPct: '-50',
        currencyCode: 'USD',
        severity: 'critical' as const,
        aiSummary: null,
        acknowledgedAt: null,
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-15T00:00:00.000Z',
      };
      const alertB = { ...alertA, id: 'alert-b', metricKey: 'orders' };
      const initial: AnalyticsAlertListView = { items: [alertA, alertB], unacknowledgedCount: 2 };
      const t1 = '2026-12-15T01:00:00.000Z';

      // Detects unacknowledgedOnly query keys.
      expect(
        isUnacknowledgedOnlyAlertQueryKey([
          ['analytics', 'alert', 'list'],
          { input: { unacknowledgedOnly: true, limit: 50 } },
        ]),
      ).toBe(true);
      expect(
        isUnacknowledgedOnlyAlertQueryKey([
          ['analytics', 'alert', 'list'],
          { input: { limit: 50 } },
        ]),
      ).toBe(false);

      // All-filter cache marks item acknowledged without removing it.
      const appliedAll = applyOptimisticAlertAcknowledge(initial, 'alert-a', t1, {
        isUnackOnly: false,
        knownUnacknowledged: true,
      });
      expect(appliedAll?.next.unacknowledgedCount).toBe(1);
      expect(appliedAll?.next.items[0]?.acknowledgedAt).toBe(t1);
      expect(appliedAll?.next.items[1]?.acknowledgedAt).toBeNull();

      // Reverts cleanly when acknowledgedAt matches optimisticAt.
      const revertedAll = revertOptimisticAlertAcknowledge(
        appliedAll!.next,
        'alert-a',
        t1,
        appliedAll!.rollback,
      );
      expect(revertedAll?.unacknowledgedCount).toBe(2);
      expect(revertedAll?.items[0]?.acknowledgedAt).toBeNull();

      // Skips rollback when a newer server timestamp replaced optimisticAt.
      const serverUpdated = {
        ...appliedAll!.next,
        items: [{ ...alertA, acknowledgedAt: '2026-12-15T01:05:00.000Z' }, alertB],
      };
      expect(
        revertOptimisticAlertAcknowledge(serverUpdated, 'alert-a', t1, appliedAll!.rollback),
      ).toBe(serverUpdated);

      // Unacknowledged-only cache removes the item on apply and re-inserts at original index on revert.
      const appliedUnack = applyOptimisticAlertAcknowledge(initial, 'alert-a', t1, {
        isUnackOnly: true,
        knownUnacknowledged: true,
      });
      expect(appliedUnack?.next.items.map((i) => i.id)).toEqual(['alert-b']);
      expect(appliedUnack?.next.unacknowledgedCount).toBe(1);
      const revertedUnack = revertOptimisticAlertAcknowledge(
        appliedUnack!.next,
        'alert-a',
        t1,
        appliedUnack!.rollback,
      );
      expect(revertedUnack?.items.map((i) => i.id)).toEqual(['alert-a', 'alert-b']);
      expect(revertedUnack?.unacknowledgedCount).toBe(2);

      // Alternate cached filter missing the target alert still decrements/restores count when known unacknowledged.
      const otherCache: AnalyticsAlertListView = { items: [alertB], unacknowledgedCount: 2 };
      const appliedOther = applyOptimisticAlertAcknowledge(otherCache, 'alert-a', t1, {
        isUnackOnly: false,
        knownUnacknowledged: true,
      });
      expect(appliedOther?.next.unacknowledgedCount).toBe(1);
      expect(appliedOther?.next.items).toEqual([alertB]);
      const revertedOther = revertOptimisticAlertAcknowledge(
        appliedOther!.next,
        'alert-a',
        t1,
        appliedOther!.rollback,
      );
      expect(revertedOther?.unacknowledgedCount).toBe(2);
    });

    it('resolves next focus target after acknowledging an alert (#13898)', () => {
      // Prefers the next unacknowledged alert button forward.
      expect(
        resolveNextAlertFocusTarget(
          ['a', 'b', 'c'],
          'a',
          new Set(['b', 'c']),
          new Set(['b', 'c']),
        ),
      ).toEqual({ kind: 'button', id: 'b' });

      // Falls back backward to previous unacknowledged button when acknowledging the last alert.
      expect(
        resolveNextAlertFocusTarget(
          ['a', 'b', 'c'],
          'c',
          new Set(['a']),
          new Set(['a', 'b']),
        ),
      ).toEqual({ kind: 'button', id: 'a' });

      // Falls back to adjacent card in All view when no unacknowledged buttons remain.
      expect(
        resolveNextAlertFocusTarget(
          ['a', 'b'],
          'a',
          new Set(),
          new Set(['a', 'b']),
        ),
      ).toEqual({ kind: 'card', id: 'b' });

      // Falls back to the acknowledged card itself when it is the only card left in All view.
      expect(
        resolveNextAlertFocusTarget(
          ['a'],
          'a',
          new Set(),
          new Set(['a']),
        ),
      ).toEqual({ kind: 'card', id: 'a' });

      // Falls back to stable section container when all cards are removed in Unacknowledged view.
      expect(
        resolveNextAlertFocusTarget(
          ['a'],
          'a',
          new Set(),
          new Set(),
        ),
      ).toEqual({ kind: 'container' });
    });

    it('prunes stale acknowledge errors and picks only fresh authoritative alert counts (#13898)', () => {
      const initialErrors = new Map<string, string>([
        ['removed', 'Network error'],
        ['acked-elsewhere', 'Conflict'],
        ['still-open', 'Server error'],
        ['in-flight', 'Previous error'],
      ]);
      const items = [
        { id: 'acked-elsewhere', acknowledgedAt: '2026-12-15T02:00:00.000Z' },
        { id: 'still-open', acknowledgedAt: null },
      ];
      const pruned = pruneAcknowledgeErrors(initialErrors, items, new Set(['in-flight']));
      expect([...pruned.keys()]).toEqual(['still-open', 'in-flight']);

      // Returns same Map reference when nothing is pruned.
      const unchanged = pruneAcknowledgeErrors(pruned, items, new Set(['in-flight']));
      expect(unchanged).toBe(pruned);

      const empty = new Map<string, string>();
      expect(pruneAcknowledgeErrors(empty, items)).toBe(empty);

      // Only fresh server-verified alert list queries drive overview.series count reconciliation.
      expect(
        pickAuthoritativeAlertCount([
          { data: { items: [], unacknowledgedCount: 1 }, isFresh: false },
          { data: { items: [], unacknowledgedCount: 2 }, isFresh: true },
        ]),
      ).toBe(2);
      expect(
        pickAuthoritativeAlertCount([
          { data: { items: [], unacknowledgedCount: 1 }, isFresh: false },
        ]),
      ).toBeNull();
    });
  });

  describe('timezone helpers (#13893)', () => {
    it('formats today in explicit IANA timezones and falls back safely on invalid input', () => {
      const sampleInstant = new Date('2026-12-31T20:00:00Z');
      expect(todayInTimeZone('Asia/Ho_Chi_Minh', sampleInstant)).toBe('2027-01-01');
      expect(todayInTimeZone('America/New_York', sampleInstant)).toBe('2026-12-31');
      expect(todayInTimeZone('Invalid/Zone', sampleInstant)).toBe('2027-01-01');
      expect(resolveViewerTimeZone('UTC').length).toBeGreaterThan(0);
    });
  });

  describe('metric labels and EN/VI catalog parity', () => {
    it('keeps full EN/VI key parity with zero em dashes across analyticsPage (#13893)', () => {
      const collectLeaves = (obj: Record<string, unknown>, prefix = ''): Record<string, string> => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(obj)) {
          const path = prefix ? `${prefix}.${k}` : k;
          if (typeof v === 'string') {
            out[path] = v;
          } else if (v && typeof v === 'object') {
            Object.assign(out, collectLeaves(v as Record<string, unknown>, path));
          }
        }
        return out;
      };
      const enLeaves = collectLeaves((catalog('en') as { analyticsPage: Record<string, unknown> }).analyticsPage);
      const viLeaves = collectLeaves((catalog('vi') as { analyticsPage: Record<string, unknown> }).analyticsPage);
      expect(Object.keys(enLeaves).sort()).toEqual(Object.keys(viLeaves).sort());
      for (const [path, value] of Object.entries(enLeaves)) {
        expect(value, `EN em dash in ${path}`).not.toContain('\u2014');
      }
      for (const [path, value] of Object.entries(viLeaves)) {
        expect(value, `VI em dash in ${path}`).not.toContain('\u2014');
      }
    });
    it('defines every KNOWN_METRIC_KEYS entry in both EN and VI catalogs without em dashes', () => {
      const enMetrics = (catalog('en') as { analyticsPage: { metrics: Record<string, string> } }).analyticsPage.metrics;
      const viMetrics = (catalog('vi') as { analyticsPage: { metrics: Record<string, string> } }).analyticsPage.metrics;

      for (const key of KNOWN_METRIC_KEYS) {
        expect(enMetrics[key], `Missing EN label for ${key}`).toBeTruthy();
        expect(viMetrics[key], `Missing VI label for ${key}`).toBeTruthy();
        expect(enMetrics[key]).not.toContain('\u2014');
        expect(viMetrics[key]).not.toContain('\u2014');
      }
    });

    it('humanizes unknown user-defined snake_case keys cleanly', () => {
      expect(humanizeMetricKey('tiktok_shop_gmv_vn')).toBe('TikTok Shop GMV VN');
      expect(humanizeMetricKey('daily_active_shops')).toBe('Daily Active Shops');
      expect(humanizeMetricKey('cohort-d7-roi')).toBe('Cohort D7 ROI');

      const label = formatMetricLabel('custom_orders_total', () => 'SHOULD_NOT_BE_CALLED');
      expect(label).toBe('Custom Orders Total');
    });
  });

  describe('series grouping and chart geometry', () => {
    it('groups series separately by currency and sums duplicates via decimal.js', () => {
      const series: AnalyticsDailyMetricPoint[] = [
        { date: '2026-12-15', metricKey: 'revenue', currencyCode: 'VND', value: '100.1', sampleCount: 1, rowCount: 1 },
        { date: '2026-12-14', metricKey: 'revenue', currencyCode: 'VND', value: '200.2', sampleCount: 2, rowCount: 1 },
        { date: '2026-12-14', metricKey: 'revenue', currencyCode: 'VND', value: '0.3', sampleCount: 1, rowCount: 1 },
        { date: '2026-12-14', metricKey: 'revenue', currencyCode: 'USD', value: '50', sampleCount: 1, rowCount: 1 },
      ];
      const groups = groupSeriesByMetric(series);
      expect(groups).toHaveLength(2);
      const usd = groups.find((g) => g.currencyCode === 'USD');
      const vnd = groups.find((g) => g.currencyCode === 'VND');
      expect(usd?.total).toBe('50');
      expect(vnd?.total).toBe('300.6');
      expect(vnd?.points.map((p) => p.date)).toEqual(['2026-12-14', '2026-12-15']);
      expect(vnd?.points[0]?.value).toBe('200.5');
      expect(sumSeriesForMetricCurrency(series, 'revenue', 'VND')).toBe('300.6');
      expect(sumSeriesForMetricCurrency(series, 'revenue', 'USD')).toBe('50');
      expect(sumSeriesForMetricCurrency(series, 'revenue', 'EUR')).toBeNull();
      expect(sumSeriesForMetricCurrency(series, 'missing_metric', 'VND')).toBeNull();
    });

    it('uses latest aggregation for non-additive rates/snapshots and sum for flows', () => {
      expect(metricAggregationMode('conversion_rate')).toBe('latest');
      expect(metricAggregationMode('cash')).toBe('latest');
      expect(metricAggregationMode('cash_balance')).toBe('latest');
      expect(metricAggregationMode('bank_balance')).toBe('latest');
      expect(metricAggregationMode('net_mrr')).toBe('latest');
      expect(metricAggregationMode('total_arr')).toBe('latest');
      expect(metricAggregationMode('daily_active_users')).toBe('latest');
      expect(metricAggregationMode('average_order_value')).toBe('latest');
      expect(metricAggregationMode('avg_session_duration')).toBe('latest');
      expect(metricAggregationMode('profit_margin')).toBe('latest');
      expect(metricAggregationMode('discount_percent')).toBe('latest');
      expect(metricAggregationMode('tax_percentage')).toBe('latest');
      expect(metricAggregationMode('cost_per_click')).toBe('latest');
      expect(metricAggregationMode('cost_per_lead')).toBe('latest');
      expect(metricAggregationMode('cost_per_order')).toBe('latest');
      expect(metricAggregationMode('retention_d7')).toBe('latest');
      expect(metricAggregationMode('custom_bounce_pct')).toBe('latest');
      expect(metricAggregationMode('revenue')).toBe('sum');
      expect(metricAggregationMode('orders')).toBe('sum');
      expect(isMonetaryMetricKey('refund_rate')).toBe(false);
      expect(isMonetaryMetricKey('refund_count')).toBe(false);
      expect(isMonetaryMetricKey('revenue_ratio')).toBe(false);
      expect(isMonetaryMetricKey('profit_margin')).toBe(false);
      expect(isMonetaryMetricKey('refund_amount')).toBe(true);
      expect(isMonetaryMetricKey('revenue')).toBe(true);

      const rateSeries: AnalyticsDailyMetricPoint[] = [
        { date: '2026-12-14', metricKey: 'conversion_rate', currencyCode: 'VND', value: '2.5', sampleCount: 100, rowCount: 1 },
        { date: '2026-12-15', metricKey: 'conversion_rate', currencyCode: 'VND', value: '3.2', sampleCount: 120, rowCount: 1 },
      ];
      const groups = groupSeriesByMetric(rateSeries);
      expect(groups[0]?.aggregation).toBe('latest');
      expect(groups[0]?.summaryValue).toBe('3.2');
      expect(comparisonValueForMetricCurrency(rateSeries, 'conversion_rate', 'VND')).toBe('3.2');
      expect(comparisonValueForMetricCurrency(rateSeries, 'missing_rate', 'VND')).toBeNull();
    });

    it('detects month-end dates, adjacent months, pathname guard, and compact axis precision', () => {
      expect(isLastDayOfMonth('2026-11-30')).toBe(true);
      expect(isLastDayOfMonth('2026-12-31')).toBe(true);
      expect(isLastDayOfMonth('2026-12-15')).toBe(false);
      expect(isImmediatelyPreviousMonth('2026-11', '2026-12')).toBe(true);
      expect(isImmediatelyPreviousMonth('2025-12', '2026-01')).toBe(true);
      expect(isImmediatelyPreviousMonth('2026-10', '2026-12')).toBe(false);
      expect(shouldSyncAnalyticsUrl('/demo-org/analytics', '/demo-org/analytics')).toBe(true);
      expect(shouldSyncAnalyticsUrl('/demo-org/analytics', '/demo-org/vat')).toBe(false);
      expect(shouldSyncAnalyticsUrl(null, '/demo-org/analytics')).toBe(false);
      expect(formatCompactAxisValue(1_500_000, 'en')).toContain('1.5');
    });

    it('builds safe chart geometry for empty, single, all-zero, negative, and multi-point series', () => {
      const dims = { width: 600, height: 210, padLeft: 56, padRight: 16, padTop: 14, padBottom: 28 };

      expect(buildChartGeometry([], dims)).toBeNull();

      const single = buildChartGeometry(
        [{ date: '2026-12-15', value: '42', numericValue: 42, sampleCount: 1, rowCount: 1 }],
        dims,
      );
      expect(single).not.toBeNull();
      expect(single?.coords).toHaveLength(1);
      expect(single?.areaPath).toBe('');
      expect(Number.isFinite(single?.coords[0]?.x)).toBe(true);
      expect(Number.isFinite(single?.coords[0]?.y)).toBe(true);

      const zeros = buildChartGeometry(
        [
          { date: '2026-12-14', value: '0', numericValue: 0, sampleCount: 1, rowCount: 1 },
          { date: '2026-12-15', value: '0', numericValue: 0, sampleCount: 1, rowCount: 1 },
        ],
        dims,
      );
      expect(zeros?.coords.every((c) => c.barHeight === 0)).toBe(true);
      expect(Number.isFinite(zeros?.baselineY)).toBe(true);

      const mixed = buildChartGeometry(
        [
          { date: '2026-12-13', value: '-50', numericValue: -50, sampleCount: 1, rowCount: 1 },
          { date: '2026-12-14', value: '0', numericValue: 0, sampleCount: 1, rowCount: 1 },
          { date: '2026-12-15', value: '100', numericValue: 100, sampleCount: 1, rowCount: 1 },
        ],
        dims,
      );
      expect(mixed?.hasNegative).toBe(true);
      expect(mixed && mixed.coords[0]!.y > mixed.baselineY).toBe(true);
      expect(mixed && mixed.coords[2]!.y < mixed.baselineY).toBe(true);

      const sparse = buildChartGeometry(
        [
          { date: '2026-12-01', value: '10', numericValue: 10, sampleCount: 1, rowCount: 1 },
          { date: '2026-12-02', value: '20', numericValue: 20, sampleCount: 1, rowCount: 1 },
          { date: '2026-12-30', value: '30', numericValue: 30, sampleCount: 1, rowCount: 1 },
        ],
        dims,
      );
      expect(sparse).not.toBeNull();
      const gap1 = (sparse?.coords[1]?.x ?? 0) - (sparse?.coords[0]?.x ?? 0);
      const gap2 = (sparse?.coords[2]?.x ?? 0) - (sparse?.coords[1]?.x ?? 0);
      expect(gap2).toBeGreaterThan(gap1 * 20);
    });
  });
});
