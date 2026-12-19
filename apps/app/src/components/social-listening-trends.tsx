// SPDX-License-Identifier: AGPL-3.0-only
// Sentiment trend stacked bar chart (7d/30d/90d), average star rating summary,
// clickable top matched keyword chips, and source/platform breakdown (#10168).
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  SOCIAL_LISTENING_TREND_RANGES,
  type SocialListeningItemsTrends,
  type SocialListeningTrendBucket,
  type SocialListeningTrendRange,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { LoadError } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';

function StarIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="currentColor"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-3.5 shrink-0', className)}
    >
      <polygon points="12 2.5 14.9 8.4 21.4 9.3 16.7 13.9 17.8 20.4 12 17.3 6.2 20.4 7.3 13.9 2.6 9.3 9.1 8.4 12 2.5" />
    </svg>
  );
}

const SEGMENTS = [
  { key: 'urgentComplaint', labelKey: 'urgent_complaint', className: 'bg-destructive' },
  { key: 'negative', labelKey: 'negative', className: 'bg-warning' },
  { key: 'positive', labelKey: 'positive', className: 'bg-success' },
  { key: 'neutral', labelKey: 'neutral', className: 'bg-chart-1' },
  { key: 'unclassified', labelKey: 'unclassified', className: 'bg-muted-foreground/30' },
] as const;

function pct(part: number, whole: number): number {
  if (whole <= 0 || part <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((part / whole) * 1000) / 10));
}

function formatBucketLabel(
  bucket: SocialListeningTrendBucket,
  granularity: SocialListeningItemsTrends['granularity'],
  formatDate: (value: string) => string,
  t: ReturnType<typeof useTranslations<'social.listening'>>,
): string {
  const dateText = granularity === 'week'
    ? t('trends.weekOf', { date: formatDate(bucket.bucketStart) })
    : formatDate(bucket.bucketStart);
  return t('trends.bucketAria', {
    date: dateText,
    total: bucket.total,
    positive: bucket.positive,
    neutral: bucket.neutral,
    negative: bucket.negative,
    urgent: bucket.urgentComplaint,
    unclassified: bucket.unclassified,
  });
}

export function SocialListeningTrends({
  range,
  onRangeChange,
  activeKeyword,
  onSelectKeyword,
  trends,
  isLoading,
  error,
  onRetry,
  isFetching,
}: {
  range: SocialListeningTrendRange;
  onRangeChange: (next: SocialListeningTrendRange) => void;
  activeKeyword: string;
  onSelectKeyword: (keyword: string) => void;
  trends: SocialListeningItemsTrends | undefined;
  isLoading: boolean;
  error: unknown;
  onRetry: () => void;
  isFetching: boolean;
}) {
  const t = useTranslations('social.listening');
  const f = useFormat();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  const buckets = trends?.buckets ?? [];
  const totals = trends?.totals ?? {
    total: 0,
    positive: 0,
    neutral: 0,
    negative: 0,
    urgentComplaint: 0,
    unclassified: 0,
  };
  const negativeTotal = totals.negative + totals.urgentComplaint;
  const negativeShare = totals.total > 0 ? Math.round((negativeTotal / totals.total) * 100) : 0;
  const maxBucketTotal = Math.max(1, ...buckets.map((b) => b.total));
  const maxPlatformCount = Math.max(1, ...(trends?.topPlatforms ?? []).map((p) => p.count));
  const activeBucket = hoveredIndex !== null ? buckets[hoveredIndex] ?? null : null;

  const firstBucket = buckets[0];
  const midBucket = buckets.length > 2 ? buckets[Math.floor(buckets.length / 2)] : undefined;
  const lastBucket = buckets.length > 1 ? buckets[buckets.length - 1] : undefined;

  const chartAriaLabel = t('trends.chartAria', {
    range: t(`trends.ranges.${range}`),
    total: totals.total,
    positive: totals.positive,
    negative: negativeTotal,
  });

  return (
    <Card className="block space-y-4 p-4" data-testid="listening-trends-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold text-foreground">{t('trends.heading')}</h2>
          <p className="text-xs text-muted-foreground">{t('trends.subtitle')}</p>
        </div>
        <div
          role="group"
          aria-label={t('trends.rangeGroupLabel')}
          className="flex flex-wrap items-center gap-1.5"
          data-testid="listening-trends-range-switcher"
        >
          {SOCIAL_LISTENING_TREND_RANGES.map((opt) => {
            const active = range === opt;
            return (
              <Button
                key={opt}
                type="button"
                size="sm"
                variant={active ? 'secondary' : 'outline'}
                aria-pressed={active}
                className="max-md:min-h-11"
                data-testid={`listening-trends-range-${opt}`}
                onClick={() => {
                  setHoveredIndex(null);
                  onRangeChange(opt);
                }}
              >
                {t(`trends.ranges.${opt}`)}
              </Button>
            );
          })}
        </div>
      </div>

      {isLoading ? (
        <div className="space-y-3" data-testid="listening-trends-loading">
          <div className="grid gap-3 sm:grid-cols-3">
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
            <Skeleton className="h-14 w-full" />
          </div>
          <Skeleton className="h-36 w-full" />
        </div>
      ) : error ? (
        <LoadError error={error} refetch={onRetry} isFetching={isFetching} />
      ) : (
        <>
          {/* Concise trend summary strip */}
          <div className="grid gap-2.5 sm:grid-cols-3" data-testid="listening-trends-summary">
            <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5">
              <p className="text-xs text-muted-foreground">{t('trends.totalMentions')}</p>
              <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground" data-testid="listening-trends-total">
                {f.number(totals.total)}
              </p>
            </div>
            <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5">
              <p className="text-xs text-muted-foreground">{t('trends.negativeShare')}</p>
              <p
                className={cn(
                  'mt-0.5 text-lg font-semibold tabular-nums',
                  negativeTotal > 0 ? 'text-destructive' : 'text-foreground',
                )}
                data-testid="listening-trends-negative-share"
              >
                {negativeShare}%{' '}
                <span className="text-xs font-normal text-muted-foreground">
                  ({f.number(negativeTotal)})
                </span>
              </p>
            </div>
            <div className="rounded-lg border border-border bg-muted/30 px-3 py-2.5">
              <p className="text-xs text-muted-foreground">{t('trends.averageRating')}</p>
              {trends && trends.ratings.average !== null && trends.ratings.count > 0 ? (
                <p
                  className="mt-0.5 flex items-center gap-1.5 text-lg font-semibold tabular-nums text-foreground"
                  data-testid="listening-trends-rating"
                >
                  <StarIcon className="text-warning" />
                  <span>{trends.ratings.average.toFixed(1)} / 5</span>
                  <span className="text-xs font-normal text-muted-foreground">
                    ({t('trends.ratedCount', { count: trends.ratings.count })})
                  </span>
                </p>
              ) : (
                <p className="mt-0.5 text-sm text-muted-foreground" data-testid="listening-trends-rating-empty">
                  {t('trends.noRatings')}
                </p>
              )}
            </div>
          </div>

          {/* Stacked sentiment bar chart or empty state */}
          {totals.total === 0 ? (
            <div
              className="rounded-lg border border-dashed border-border bg-muted/20 px-4 py-6 text-center"
              data-testid="listening-trends-empty"
            >
              <p className="text-sm font-medium text-foreground">{t('trends.emptyTitle')}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t('trends.emptyHint')}</p>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-3" aria-hidden="true">
                  {SEGMENTS.map((seg) => (
                    <span key={seg.key} className="inline-flex items-center gap-1.5 text-muted-foreground">
                      <span className={cn('size-2.5 shrink-0 rounded-xs', seg.className)} />
                      <span>{t(`sentiments.${seg.labelKey}`)}</span>
                    </span>
                  ))}
                </div>
                <span className="text-xs text-muted-foreground" aria-live="polite" data-testid="listening-trends-caption">
                  {activeBucket && trends
                    ? formatBucketLabel(activeBucket, trends.granularity, f.date, t)
                    : t('trends.hoverHint')}
                </span>
              </div>

              <div
                role="img"
                aria-label={chartAriaLabel}
                data-testid="listening-trends-chart"
                className="flex h-36 items-end gap-1 rounded-lg border border-border bg-muted/20 px-2.5 pt-3 pb-2"
                onMouseLeave={() => setHoveredIndex(null)}
              >
                {buckets.map((bucket, idx) => {
                  const label = trends
                    ? formatBucketLabel(bucket, trends.granularity, f.date, t)
                    : '';
                  return (
                    <div
                      key={bucket.bucketStart}
                      aria-label={label}
                      data-testid="listening-trend-bar"
                      onMouseEnter={() => setHoveredIndex(idx)}
                      className="flex h-full min-w-0 flex-1 flex-col-reverse justify-start gap-px rounded-xs transition-opacity hover:opacity-85"
                    >
                      {bucket.total === 0 ? (
                        <span className="block h-0.5 w-full rounded-full bg-border" />
                      ) : (
                        SEGMENTS.map((seg) => {
                          const value = bucket[seg.key];
                          if (value <= 0) return null;
                          const heightPct = pct(value, maxBucketTotal);
                          return (
                            <span
                              key={seg.key}
                              className={cn('block w-full rounded-xs', seg.className)}
                              style={{ height: `${heightPct}%`, minHeight: '3px' }}
                            />
                          );
                        })
                      )}
                    </div>
                  );
                })}
              </div>

              {firstBucket && (
                <div className="flex items-center justify-between text-xs text-subtle-foreground" aria-hidden="true">
                  <span>{f.date(firstBucket.bucketStart)}</span>
                  {midBucket && <span>{f.date(midBucket.bucketStart)}</span>}
                  {lastBucket && <span>{f.date(lastBucket.bucketStart)}</span>}
                </div>
              )}

              {/* Screen-reader data table for full keyboard / assistive tech access */}
              <ul className="sr-only">
                {buckets
                  .filter((b) => b.total > 0)
                  .map((b) => (
                    <li key={b.bucketStart}>
                      {trends ? formatBucketLabel(b, trends.granularity, f.date, t) : ''}
                    </li>
                  ))}
              </ul>
            </div>
          )}

          {/* Top Matched Keywords & Source/Platform Breakdown */}
          <div className="grid gap-4 border-t border-border pt-3 lg:grid-cols-2">
            <div className="space-y-2" data-testid="listening-trends-keywords">
              <div className="space-y-0.5">
                <h3 className="text-xs font-semibold text-foreground">{t('trends.topKeywordsHeading')}</h3>
                <p className="text-xs text-muted-foreground">{t('trends.topKeywordsHint')}</p>
              </div>
              {trends && trends.topKeywords.length > 0 ? (
                <div className="flex flex-wrap gap-1.5">
                  {trends.topKeywords.map((entry) => {
                    const isActive = activeKeyword.trim().toLowerCase() === entry.keyword.trim().toLowerCase();
                    return (
                      <Button
                        key={entry.keyword}
                        type="button"
                        size="sm"
                        variant={isActive ? 'secondary' : 'outline'}
                        aria-pressed={isActive}
                        className="max-md:min-h-11 gap-1.5"
                        data-testid={`listening-keyword-chip-${entry.keyword}`}
                        onClick={() => onSelectKeyword(entry.keyword)}
                      >
                        <span>{entry.keyword}</span>
                        <Badge variant={isActive ? 'brand' : 'secondary'} className="tabular-nums">
                          {f.number(entry.count)}
                        </Badge>
                      </Button>
                    );
                  })}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">{t('trends.noKeywords')}</p>
              )}
            </div>

            <div className="space-y-2" data-testid="listening-trends-platforms">
              <h3 className="text-xs font-semibold text-foreground">{t('trends.topPlatformsHeading')}</h3>
              {trends && trends.topPlatforms.length > 0 ? (
                <ul className="space-y-2">
                  {trends.topPlatforms.map((entry) => {
                    const barWidth = pct(entry.count, maxPlatformCount);
                    return (
                      <li key={entry.platform} className="space-y-1" data-testid={`listening-platform-row-${entry.platform}`}>
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="truncate font-medium text-foreground">{entry.platform}</span>
                          <span className="flex shrink-0 items-center gap-2 tabular-nums text-muted-foreground">
                            <span>{t('trends.platformTotal', { count: entry.count })}</span>
                            {entry.negativeCount > 0 && (
                              <Badge variant="warning">
                                {t('trends.platformNegative', { count: entry.negativeCount })}
                              </Badge>
                            )}
                          </span>
                        </div>
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                          <div
                            className="h-full rounded-full bg-primary"
                            style={{ width: `${barWidth}%` }}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-xs text-muted-foreground">{t('trends.noPlatforms')}</p>
              )}
            </div>
          </div>
        </>
      )}
    </Card>
  );
}
