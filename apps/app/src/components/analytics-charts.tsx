// SPDX-License-Identifier: AGPL-3.0-only
// Accessible, responsive, semantic-token SVG charts and delta badges for Analytics (#13841).
// Zero external chart dependencies, zero hardcoded hex colors, zero native title= tooltips.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import {
  buildChartGeometry,
  deltaToneForMetric,
  formatCompactAxisValue,
  formatShortAxisDate,
  type AggregatedMetricPoint,
  type AnalyticsChartKind,
  type MetricSeriesGroup,
  type PeriodDelta,
} from '../lib/analytics-ux.ts';

function DeltaIcon({ status }: { status: PeriodDelta['status'] }) {
  if (status === 'up') {
    return (
      <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3 shrink-0" fill="none">
        <path
          d="M6 9.5V2.5M6 2.5L2.75 5.75M6 2.5L9.25 5.75"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (status === 'down') {
    return (
      <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3 shrink-0" fill="none">
        <path
          d="M6 2.5V9.5M6 9.5L2.75 6.25M6 9.5L9.25 6.25"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" viewBox="0 0 12 12" className="size-3 shrink-0" fill="none">
      <path d="M2.5 6H9.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function formatDeltaShortText(
  delta: PeriodDelta,
  t: ReturnType<typeof useTranslations<'analyticsPage'>>,
  formatNum: (value: string) => string = (v) => v,
): string {
  switch (delta.status) {
    case 'up':
      return delta.isTinyChange ? t('delta.tinyUp') : `+${formatNum(delta.absPctRounded ?? '0')}%`;
    case 'down':
      return delta.isTinyChange ? t('delta.tinyDown') : `-${formatNum(delta.absPctRounded ?? '0')}%`;
    case 'flat':
    case 'zero_both':
      return '0%';
    case 'new_from_zero':
      return t('delta.newFromZero');
    case 'unavailable':
      return t('delta.unavailable');
  }
}

export function formatDeltaAriaText(
  delta: PeriodDelta,
  t: ReturnType<typeof useTranslations<'analyticsPage'>>,
  formatNum: (value: string) => string = (v) => v,
): string {
  switch (delta.status) {
    case 'up':
      return t('delta.ariaUp', {
        pct: delta.isTinyChange ? t('delta.tinyValue') : formatNum(delta.absPctRounded ?? '0'),
      });
    case 'down':
      return t('delta.ariaDown', {
        pct: delta.isTinyChange ? t('delta.tinyValue') : formatNum(delta.absPctRounded ?? '0'),
      });
    case 'flat':
      return t('delta.ariaFlat');
    case 'zero_both':
      return t('delta.ariaZeroBoth');
    case 'new_from_zero':
      return t('delta.ariaNewFromZero');
    case 'unavailable':
      return t('delta.ariaUnavailable');
  }
}

export function AnalyticsDeltaBadge({
  delta,
  metricKey,
  comparisonLabel,
  className,
}: {
  delta: PeriodDelta;
  metricKey?: string | undefined;
  comparisonLabel?: string | undefined;
  className?: string | undefined;
}) {
  const t = useTranslations('analyticsPage');
  const f = useFormat();
  if (delta.status === 'unavailable') return null;

  const tone = deltaToneForMetric(delta, metricKey);
  const shortText = formatDeltaShortText(delta, t, f.number);
  const ariaText = formatDeltaAriaText(delta, t, f.number);

  return (
    <span
      data-slot="analytics-delta-badge"
      data-status={delta.status}
      data-tone={tone}
      className={cn(
        'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium tabular-nums whitespace-nowrap',
        tone === 'positive' && 'border-success/30 bg-success/10 text-success',
        tone === 'negative' && 'border-destructive/30 bg-destructive/10 text-destructive',
        tone === 'neutral' && 'border-border bg-muted/60 text-muted-foreground',
        className,
      )}
    >
      <DeltaIcon status={delta.status} />
      <span aria-hidden="true">{shortText}</span>
      <span className="sr-only">
        {comparisonLabel ? `${ariaText} (${comparisonLabel})` : ariaText}
      </span>
    </span>
  );
}

export function AnalyticsSparkline({
  points,
  className,
}: {
  points: readonly AggregatedMetricPoint[];
  className?: string | undefined;
}) {
  const geometry = buildChartGeometry(points, {
    width: 96,
    height: 28,
    padLeft: 3,
    padRight: 3,
    padTop: 3,
    padBottom: 3,
  });

  if (!geometry) return null;

  const single = geometry.coords.length === 1 ? geometry.coords[0] : undefined;

  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 96 28"
      className={cn('h-7 w-24 shrink-0 overflow-visible text-chart-2', className)}
      data-testid="analytics-sparkline"
    >
      {geometry.hasNegative && (
        <line
          x1={geometry.plotLeft}
          y1={geometry.baselineY}
          x2={geometry.plotRight}
          y2={geometry.baselineY}
          stroke="currentColor"
          strokeWidth="1"
          strokeDasharray="2 2"
          className="text-border"
        />
      )}
      {single ? (
        <circle cx={single.x} cy={single.y} r="2.75" fill="currentColor" />
      ) : (
        <>
          <path d={geometry.areaPath} fill="currentColor" className="opacity-15" />
          <polyline
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            points={geometry.polyline}
          />
        </>
      )}
    </svg>
  );
}

const CHART_HEIGHT = 188;
const DEFAULT_CHART_WIDTH = 480;
const CHART_PAD_LEFT = 54;
const CHART_PAD_RIGHT = 16;
const CHART_PAD_TOP = 14;
const CHART_PAD_BOTTOM = 14;

export function AnalyticsSeriesChart({
  label,
  points,
  chartKind,
  isMonetary,
  currencyCode,
}: {
  label: string;
  points: readonly AggregatedMetricPoint[];
  chartKind: AnalyticsChartKind;
  isMonetary: boolean;
  currencyCode: string;
}) {
  const t = useTranslations('analyticsPage');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const [rovingIndex, setRovingIndex] = useState<number>(Math.max(0, points.length - 1));
  const [containerWidth, setContainerWidth] = useState<number>(DEFAULT_CHART_WIDTH);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pointRefs = useRef<Array<SVGGElement | null>>([]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateWidth = (raw: number) => {
      const next = Math.max(220, Math.round(raw));
      setContainerWidth((prev) => (prev === next ? prev : next));
    };
    const initial = el.getBoundingClientRect().width;
    if (initial > 0) updateWidth(initial);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry && entry.contentRect.width > 0) {
        updateWidth(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const chartDims = {
    width: containerWidth,
    height: CHART_HEIGHT,
    padLeft: CHART_PAD_LEFT,
    padRight: CHART_PAD_RIGHT,
    padTop: CHART_PAD_TOP,
    padBottom: CHART_PAD_BOTTOM,
  };

  const geometry = buildChartGeometry(points, chartDims);
  if (!geometry) return null;

  const formatVal = (raw: string): string =>
    isMonetary ? f.money(raw, currencyCode) : f.number(raw);

  const clampedRoving =
    rovingIndex >= 0 && rovingIndex < geometry.coords.length
      ? rovingIndex
      : geometry.coords.length - 1;

  const activeCoord =
    activeIndex !== null && activeIndex >= 0 && activeIndex < geometry.coords.length
      ? geometry.coords[activeIndex]
      : undefined;

  const midDomain = (geometry.maxDomain + geometry.minDomain) / 2;
  const yTicks = geometry.hasNegative
    ? [
        { value: geometry.maxDomain, y: geometry.plotTop },
        { value: 0, y: geometry.baselineY },
        { value: geometry.minDomain, y: geometry.plotBottom },
      ]
    : [
        { value: geometry.maxDomain, y: geometry.plotTop },
        { value: midDomain, y: (geometry.plotTop + geometry.plotBottom) / 2 },
        { value: geometry.minDomain, y: geometry.plotBottom },
      ];

  const firstCoord = geometry.coords[0];
  const lastCoord = geometry.coords[geometry.coords.length - 1];
  const plotMidX = (geometry.plotLeft + geometry.plotRight) / 2;
  const MIN_LABEL_GAP = 64;
  const midCoord =
    geometry.coords.length >= 3 && firstCoord && lastCoord
      ? geometry.coords
          .slice(1, -1)
          .filter(
            (c) =>
              Math.abs(c.x - firstCoord.x) >= MIN_LABEL_GAP &&
              Math.abs(lastCoord.x - c.x) >= MIN_LABEL_GAP,
          )
          .reduce<typeof firstCoord | undefined>((best, curr) => {
            if (!best) return curr;
            return Math.abs(curr.x - plotMidX) < Math.abs(best.x - plotMidX) ? curr : best;
          }, undefined)
      : undefined;

  const hitBandForIndex = (index: number): { left: number; width: number } => {
    const curr = geometry.coords[index];
    if (!curr) return { left: geometry.plotLeft, width: geometry.plotWidth };
    const prev = index > 0 ? geometry.coords[index - 1] : undefined;
    const next = index < geometry.coords.length - 1 ? geometry.coords[index + 1] : undefined;
    const left = prev ? (prev.x + curr.x) / 2 : Math.max(0, geometry.plotLeft - geometry.barWidth / 2);
    const right = next
      ? (curr.x + next.x) / 2
      : Math.min(containerWidth, geometry.plotRight + geometry.barWidth / 2);
    return { left, width: Math.max(8, right - left) };
  };

  const labelPercent = (x: number): string => `${((x / containerWidth) * 100).toFixed(2)}%`;

  const moveFocus = (nextIdx: number) => {
    const clamped = Math.max(0, Math.min(geometry.coords.length - 1, nextIdx));
    setRovingIndex(clamped);
    setActiveIndex(clamped);
    pointRefs.current[clamped]?.focus();
  };

  const handlePointKeyDown = (event: KeyboardEvent<SVGGElement>, index: number) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      moveFocus(index + 1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      moveFocus(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      moveFocus(geometry.coords.length - 1);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      setRovingIndex(index);
      setActiveIndex(index);
    }
  };

  const chartAriaLabel = t('series.chartAriaLabel', {
    metric: label,
    count: f.number(points.length),
  });

  return (
    <div className="space-y-1.5" data-testid="analytics-series-chart" data-chart-kind={chartKind}>
      <div
        className="flex min-h-7 flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-2.5 py-1 text-xs"
        aria-live="polite"
      >
        {activeCoord ? (
          <>
            <span className="font-medium text-foreground tabular-nums">
              {f.date(activeCoord.point.date)}
            </span>
            <span className="font-semibold text-foreground tabular-nums">
              {formatVal(activeCoord.point.value)}
            </span>
          </>
        ) : points.length === 1 && firstCoord ? (
          <>
            <span className="text-muted-foreground">{t('series.singlePointHint')}</span>
            <span className="font-medium text-foreground tabular-nums">
              {f.date(firstCoord.point.date)}: {formatVal(firstCoord.point.value)}
            </span>
          </>
        ) : (
          <span className="text-muted-foreground">{t('series.inspectPoint')}</span>
        )}
      </div>

      <div ref={containerRef} className="w-full overflow-hidden">
        <svg
          role="group"
          aria-label={chartAriaLabel}
          viewBox={`0 0 ${chartDims.width} ${chartDims.height}`}
          width={chartDims.width}
          height={chartDims.height}
          className="block h-[188px] w-full select-none"
          onMouseLeave={() => setActiveIndex(focusedIndex)}
        >
          {/* Horizontal grid lines and Y-axis ticks (1 SVG unit == 1 CSS pixel) */}
          {yTicks.map((tick, idx) => (
            <g key={idx}>
              <line
                x1={geometry.plotLeft}
                y1={tick.y}
                x2={geometry.plotRight}
                y2={tick.y}
                stroke="currentColor"
                strokeWidth={tick.value === 0 ? '1.25' : '1'}
                strokeDasharray={tick.value === 0 ? undefined : '3 3'}
                className="text-border"
              />
              <text
                x={geometry.plotLeft - 8}
                y={tick.y + 4}
                textAnchor="end"
                fontSize="11"
                fill="currentColor"
                className="text-muted-foreground tabular-nums"
              >
                {formatCompactAxisValue(tick.value, locale)}
              </text>
            </g>
          ))}

          {/* Active crosshair guide */}
          {activeCoord && (
            <line
              x1={activeCoord.x}
              y1={geometry.plotTop}
              x2={activeCoord.x}
              y2={geometry.plotBottom}
              stroke="currentColor"
              strokeWidth="1"
              strokeDasharray="2 2"
              className="text-muted-foreground"
            />
          )}

          {/* Chart marks with roving tabindex and midpoint-bounded full-height hit columns */}
          {chartKind === 'bar' ? (
            geometry.coords.map((coord) => {
              const isActive = activeIndex === coord.index;
              const isNeg = coord.point.numericValue < 0;
              const barColorClass = isNeg ? 'text-destructive' : 'text-chart-2';
              const x = coord.x - geometry.barWidth / 2;
              const band = hitBandForIndex(coord.index);
              return (
                <g
                  key={coord.point.date}
                  ref={(el) => {
                    pointRefs.current[coord.index] = el;
                  }}
                  tabIndex={clampedRoving === coord.index ? 0 : -1}
                  role="button"
                  aria-label={`${f.date(coord.point.date)}: ${formatVal(coord.point.value)}`}
                  className="cursor-pointer outline-none"
                  onMouseEnter={() => setActiveIndex(coord.index)}
                  onFocus={() => {
                    setRovingIndex(coord.index);
                    setFocusedIndex(coord.index);
                    setActiveIndex(coord.index);
                  }}
                  onBlur={() => {
                    setFocusedIndex((prev) => (prev === coord.index ? null : prev));
                    setActiveIndex((prev) => (prev === coord.index ? null : prev));
                  }}
                  onClick={() => {
                    setRovingIndex(coord.index);
                    setActiveIndex(coord.index);
                  }}
                  onKeyDown={(e) => handlePointKeyDown(e, coord.index)}
                >
                  <rect
                    x={band.left}
                    y={geometry.plotTop}
                    width={band.width}
                    height={geometry.plotHeight}
                    fill="transparent"
                  />
                  {coord.barHeight > 0 && (
                    <rect
                      x={x}
                      y={coord.barY}
                      width={geometry.barWidth}
                      height={coord.barHeight}
                      rx="3"
                      fill="currentColor"
                      className={cn(barColorClass, isActive ? 'opacity-100' : 'opacity-85')}
                    />
                  )}
                  {isActive && (
                    <rect
                      x={x - 1}
                      y={coord.barY - 1}
                      width={geometry.barWidth + 2}
                      height={Math.max(2, coord.barHeight) + 2}
                      rx="4"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                      className="text-foreground"
                    />
                  )}
                </g>
              );
            })
          ) : (
            <g>
              {geometry.areaPath && (
                <path
                  d={geometry.areaPath}
                  fill="currentColor"
                  className="text-chart-2 opacity-15"
                />
              )}
              {geometry.coords.length >= 2 && (
                <polyline
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="text-chart-2"
                  points={geometry.polyline}
                />
              )}
              {geometry.coords.map((coord) => {
                const isActive = activeIndex === coord.index;
                const isNeg = coord.point.numericValue < 0;
                const showVisibleDot = isActive || geometry.coords.length <= 14;
                const band = hitBandForIndex(coord.index);
                return (
                  <g
                    key={coord.point.date}
                    ref={(el) => {
                      pointRefs.current[coord.index] = el;
                    }}
                    tabIndex={clampedRoving === coord.index ? 0 : -1}
                    role="button"
                    aria-label={`${f.date(coord.point.date)}: ${formatVal(coord.point.value)}`}
                    className="cursor-pointer outline-none"
                    onMouseEnter={() => setActiveIndex(coord.index)}
                    onFocus={() => {
                      setRovingIndex(coord.index);
                      setFocusedIndex(coord.index);
                      setActiveIndex(coord.index);
                    }}
                    onBlur={() => {
                      setFocusedIndex((prev) => (prev === coord.index ? null : prev));
                      setActiveIndex((prev) => (prev === coord.index ? null : prev));
                    }}
                    onClick={() => {
                      setRovingIndex(coord.index);
                      setActiveIndex(coord.index);
                    }}
                    onKeyDown={(e) => handlePointKeyDown(e, coord.index)}
                  >
                    <rect
                      x={band.left}
                      y={geometry.plotTop}
                      width={band.width}
                      height={geometry.plotHeight}
                      fill="transparent"
                    />
                    {showVisibleDot && (
                      <circle
                        cx={coord.x}
                        cy={coord.y}
                        r={isActive ? 5.5 : geometry.coords.length === 1 ? 5 : 3.5}
                        fill="currentColor"
                        stroke="currentColor"
                        strokeWidth={isActive ? 2 : 0}
                        className={cn(
                          isNeg ? 'text-destructive' : 'text-chart-2',
                          isActive && 'stroke-background',
                        )}
                      />
                    )}
                  </g>
                );
              })}
            </g>
          )}
        </svg>
      </div>

      {/* Exact coordinate-aligned HTML X-axis labels */}
      {firstCoord && (
        <div
          aria-hidden="true"
          className="relative h-4 w-full text-xs leading-none text-muted-foreground tabular-nums"
        >
          <span
            className="absolute top-0 whitespace-nowrap"
            style={{
              left: labelPercent(firstCoord.x),
              transform: geometry.coords.length === 1 ? 'translateX(-50%)' : 'translateX(0)',
            }}
          >
            {formatShortAxisDate(firstCoord.point.date, locale)}
          </span>
          {midCoord && (
            <span
              className="absolute top-0 whitespace-nowrap -translate-x-1/2"
              style={{ left: labelPercent(midCoord.x) }}
            >
              {formatShortAxisDate(midCoord.point.date, locale)}
            </span>
          )}
          {lastCoord && geometry.coords.length >= 2 && (
            <span
              className="absolute top-0 whitespace-nowrap -translate-x-full"
              style={{ left: labelPercent(lastCoord.x) }}
            >
              {formatShortAxisDate(lastCoord.point.date, locale)}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

export function AnalyticsMetricCard({
  group,
  label,
  delta,
  hasPreviousBaseline = false,
  showCurrencyBadge = false,
  comparisonLabel,
  chartKind,
  extra,
}: {
  group: MetricSeriesGroup;
  label: string;
  delta: PeriodDelta;
  hasPreviousBaseline?: boolean | undefined;
  showCurrencyBadge?: boolean | undefined;
  comparisonLabel?: string | undefined;
  chartKind: AnalyticsChartKind;
  extra?: ReactNode;
}) {
  const t = useTranslations('analyticsPage');
  const f = useFormat();

  const summaryFormatted = group.isMonetary
    ? f.money(group.summaryValue, group.currencyCode)
    : f.number(group.summaryValue);

  const summaryLabel =
    group.aggregation === 'latest' ? t('series.latestLabel') : t('series.totalLabel');

  const metaParts = [summaryLabel, t('series.pointsCount', { count: f.number(group.points.length) })];
  if (delta.status !== 'unavailable' && comparisonLabel) {
    metaParts.push(comparisonLabel);
  } else if (hasPreviousBaseline && delta.status === 'unavailable') {
    metaParts.push(t('series.noPreviousBaseline'));
  }

  return (
    <Card className="min-w-0" data-testid={`analytics-metric-card-${group.metricKey}`}>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 pb-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base">{label}</CardTitle>
            {(group.isMonetary || showCurrencyBadge) && (
              <Badge variant="outline">{group.currencyCode}</Badge>
            )}
          </div>
          <div className="flex flex-wrap items-baseline gap-2">
            <span className="text-2xl font-semibold tracking-tight text-foreground tabular-nums">
              {summaryFormatted}
            </span>
            <AnalyticsDeltaBadge
              delta={delta}
              metricKey={group.metricKey}
              comparisonLabel={comparisonLabel}
            />
          </div>
          <p className="text-xs text-muted-foreground">{metaParts.join(' · ')}</p>
        </div>
        <div className="flex items-center gap-2">
          <AnalyticsSparkline points={group.points} />
          {extra}
        </div>
      </CardHeader>
      <CardContent className="pt-0">
        <AnalyticsSeriesChart
          label={label}
          points={group.points}
          chartKind={chartKind}
          isMonetary={group.isMonetary}
          currencyCode={group.currencyCode}
        />
      </CardContent>
    </Card>
  );
}
