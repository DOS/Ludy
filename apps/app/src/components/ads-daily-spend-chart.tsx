// SPDX-License-Identifier: AGPL-3.0-only
// Responsive daily spend bar chart for the Ads overview screen (#13894).
// Reuses the repo's stretched SVG pattern (like cash-forecast-line.tsx): bars live in a 0..100 box
// while labels stay HTML so typography never distorts, with zero native tooltips and zero horizontal overflow.
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import type { AdsSummary } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Card } from '@ludy/ui/components/card';
import { useFormat } from '../i18n/provider.tsx';
import { barRectGeometry, buildDailySpendChart } from '../lib/ads-overview.ts';

export function AdsDailySpendChart({
  days,
  currency,
  rangeLabel,
  from,
  to,
  syncedThrough,
  settledThrough,
  backfillFrom,
}: {
  days: AdsSummary['days'];
  currency: string;
  rangeLabel?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  syncedThrough?: string | null | undefined;
  settledThrough?: string | null | undefined;
  backfillFrom?: string | null | undefined;
}) {
  const t = useTranslations('ads.dailyChart');
  const f = useFormat();
  const headingId = useId();
  const data = buildDailySpendChart(
    days,
    currency,
    from && to ? { from, to, syncedThrough, settledThrough, backfillFrom } : undefined,
  );
  if (!data) return null;

  const firstDay = data.bars[0]!;
  const lastDay = data.bars[data.bars.length - 1]!;
  const avgY = data.avgLinePct === null ? null : Number((100 - data.avgLinePct).toFixed(2));
  const ariaLabel = t('ariaLabel', {
    days: f.number(data.bars.length),
    total: f.money(data.totalSpend, currency),
    peak: f.money(data.peakDay.spend, currency),
    peakDate: f.date(data.peakDay.day),
    average: f.money(data.avgSpend, currency),
  });

  return (
    <section aria-labelledby={headingId} className="min-w-0" data-testid="ads-daily-spend-chart">
      <Card className="block min-w-0 space-y-4 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <h3 id={headingId} className="text-base font-semibold text-foreground">
              {t('title')}
            </h3>
            <p className="text-xs text-subtle-foreground">
              {rangeLabel
                ? t('subtitle', { range: rangeLabel, from: f.date(firstDay.day), to: f.date(lastDay.day) })
                : `${f.date(firstDay.day)} - ${f.date(lastDay.day)}`}
            </p>
          </div>
          {data.unsettledCount > 0 && (
            <Badge variant="outline" className="gap-1.5 font-normal text-muted-foreground">
              <span className="inline-block size-2 rounded-sm bg-chart-3/45" aria-hidden="true" />
              <span>{t('unsettledLegend', { count: f.number(data.unsettledCount) })}</span>
            </Badge>
          )}
        </div>

        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
          <div className="min-w-0">
            <dt className="text-xs text-subtle-foreground">{t('peakLabel')}</dt>
            <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums [overflow-wrap:anywhere]">
              {f.money(data.peakDay.spend, currency)}
            </dd>
            <dd className="text-xs text-subtle-foreground tabular-nums">{f.date(data.peakDay.day)}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs text-subtle-foreground">{t('averageLabel')}</dt>
            <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums [overflow-wrap:anywhere]">
              {f.money(data.avgSpend, currency)}
            </dd>
            <dd className="text-xs text-subtle-foreground tabular-nums">{t('totalLabel', { amount: f.money(data.totalSpend, currency) })}</dd>
          </div>
          <div className="col-span-2 min-w-0 sm:col-span-1">
            <dt className="flex flex-wrap items-center gap-1.5 text-xs text-subtle-foreground">
              <span>{t('latestLabel')}</span>
              {!data.latestDay.settled && (
                <Badge variant="secondary" className="px-1.5 py-0 text-xs font-normal">
                  {t('notFinalBadge')}
                </Badge>
              )}
            </dt>
            <dd className="mt-0.5 text-sm font-semibold text-foreground tabular-nums [overflow-wrap:anywhere]">
              {f.money(data.latestDay.spend, currency)}
            </dd>
            <dd className="text-xs text-subtle-foreground tabular-nums">{f.date(data.latestDay.day)}</dd>
          </div>
        </dl>

        <div className="min-w-0 space-y-1.5">
          <div role="img" aria-label={ariaLabel} className="relative h-32 w-full overflow-hidden rounded-md border border-border/60 bg-muted/20 px-1 pt-2 pb-0">
            <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="block h-full w-full text-chart-3" aria-hidden="true" focusable="false">
              {avgY !== null && (
                <line
                  x1="0"
                  x2="100"
                  y1={avgY}
                  y2={avgY}
                  className="text-muted-foreground/60"
                  stroke="currentColor"
                  strokeWidth="1"
                  strokeDasharray="3 3"
                  vectorEffect="non-scaling-stroke"
                  data-testid="ads-daily-spend-avg-line"
                />
              )}
              {data.bars.map((bar, index) => {
                if (bar.heightPct <= 0) return null;
                const rect = barRectGeometry(index, data.bars.length, bar.heightPct);
                return (
                  <rect
                    key={bar.day}
                    x={rect.x}
                    y={rect.y}
                    width={rect.width}
                    height={rect.height}
                    fill="currentColor"
                    fillOpacity={bar.settled ? 0.9 : 0.45}
                    data-day={bar.day}
                    data-settled={bar.settled ? 'true' : 'false'}
                  />
                );
              })}
            </svg>
          </div>
          <div className="flex items-center justify-between gap-2 text-xs text-subtle-foreground tabular-nums" aria-hidden="true">
            <span>{f.date(firstDay.day)}</span>
            {data.bars.length > 1 && <span>{f.date(lastDay.day)}</span>}
          </div>
        </div>
      </Card>
    </section>
  );
}
