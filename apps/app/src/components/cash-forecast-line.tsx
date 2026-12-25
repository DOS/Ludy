// SPDX-License-Identifier: AGPL-3.0-only
// The daily balance of the cash forecast (#6194, #12642) as one thin line (plus an optional dashed What-If scenario curve on a unified decimal.js y-scale), with the lowest day marked and labelled and a dashed
// zero line only when the balance crosses zero. The amounts stay decimal strings: every comparison and the scale run through the money helpers (decimal.js); only the finished position on the chart (a percentage
// of its width and height) becomes a number. The line is drawn in a stretched box (the box keeps its shape at any width, the stroke does not scale), and the marker and its label are HTML on top of it so they
// keep their shape. The chart is an image with a caption (the card's own lowest-balance sentence, extended when a scenario overlay is active); the checkpoints below it are the data.
import { useTranslations } from 'use-intl';
import type { CashForecast, CashForecastDay } from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';

// The line keeps off the edges of the box so its stroke and the marker are never cut.
const TOP = 6;
const HEIGHT = 88;

export type CashLine = {
  // Polyline points as "x y" pairs in a 0..100 by 0..100 box.
  path: string;
  // The lowest day: its position in percent of the width and of the height.
  low: { x: number; y: number };
  // The zero line's height in percent, or null when the balance never crosses zero.
  zeroY: number | null;
};

export type DualCashLines = {
  baseline: CashLine;
  scenario: {
    path: string;
    low: { x: number; y: number };
  } | null;
  zeroY: number | null;
};

const at = (n: number): number => Number(n.toFixed(2));

// The line of a daily series, or null when there is no line to draw (fewer than two days). `lowDate` is the day the card names as the lowest; when the series has no such day the earliest minimum is marked.
export function cashLine(series: readonly CashForecastDay[], lowDate: string): CashLine | null {
  if (series.length < 2) return null;
  const values = series.map((day) => money(day.balance));
  let lowest = 0;
  let min = values[0]!;
  let max = values[0]!;
  values.forEach((value, i) => {
    if (value.lessThan(min)) {
      min = value;
      lowest = i;
    }
    if (value.greaterThan(max)) max = value;
  });
  const named = series.findIndex((day) => day.date === lowDate);
  const marked = named === -1 ? lowest : named;
  const range = max.minus(min);
  const y = (value: ReturnType<typeof money>): number => (range.isZero() ? 50 : at(TOP + HEIGHT - value.minus(min).div(range).times(HEIGHT).toNumber()));
  const x = (i: number): number => at((i / (series.length - 1)) * 100);
  return {
    path: values.map((value, i) => `${x(i)} ${y(value)}`).join(' '),
    low: { x: x(marked), y: y(values[marked]!) },
    zeroY: min.lessThan(0) && max.greaterThan(0) ? y(money('0')) : null,
  };
}

// Unified decimal.js y-scale for baseline + optional What-If scenario curve (#12642).
// When `scenarioSeries` is absent or has fewer than 2 points, delegates cleanly to `cashLine`.
export function dualCashLines(
  baselineSeries: readonly CashForecastDay[],
  baselineLowDate: string,
  scenarioSeries?: readonly CashForecastDay[],
  scenarioLowDate?: string,
): DualCashLines | null {
  if (baselineSeries.length < 2) return null;
  if (!scenarioSeries || scenarioSeries.length < 2) {
    const single = cashLine(baselineSeries, baselineLowDate);
    if (!single) return null;
    return { baseline: single, scenario: null, zeroY: single.zeroY };
  }

  const baseValues = baselineSeries.map((day) => money(day.balance));
  const scenValues = scenarioSeries.map((day) => money(day.balance));

  let baseLowestIdx = 0;
  let baseLowestVal = baseValues[0]!;
  let min = baseValues[0]!;
  let max = baseValues[0]!;

  baseValues.forEach((value, i) => {
    if (value.lessThan(baseLowestVal)) {
      baseLowestVal = value;
      baseLowestIdx = i;
    }
    if (value.lessThan(min)) min = value;
    if (value.greaterThan(max)) max = value;
  });

  let scenLowestIdx = 0;
  let scenLowestVal = scenValues[0]!;
  scenValues.forEach((value, i) => {
    if (value.lessThan(scenLowestVal)) {
      scenLowestVal = value;
      scenLowestIdx = i;
    }
    if (value.lessThan(min)) min = value;
    if (value.greaterThan(max)) max = value;
  });

  const baseNamed = baselineSeries.findIndex((day) => day.date === baselineLowDate);
  const baseMarked = baseNamed === -1 ? baseLowestIdx : baseNamed;
  const scenNamed = scenarioLowDate ? scenarioSeries.findIndex((day) => day.date === scenarioLowDate) : -1;
  const scenMarked = scenNamed === -1 ? scenLowestIdx : scenNamed;

  const range = max.minus(min);
  const y = (value: ReturnType<typeof money>): number =>
    range.isZero() ? 50 : at(TOP + HEIGHT - value.minus(min).div(range).times(HEIGHT).toNumber());
  const xBase = (i: number): number => at((i / (baselineSeries.length - 1)) * 100);
  const xScen = (i: number): number => at((i / (scenarioSeries.length - 1)) * 100);
  const zeroY = min.lessThan(0) && max.greaterThan(0) ? y(money('0')) : null;

  return {
    baseline: {
      path: baseValues.map((value, i) => `${xBase(i)} ${y(value)}`).join(' '),
      low: { x: xBase(baseMarked), y: y(baseValues[baseMarked]!) },
      zeroY,
    },
    scenario: {
      path: scenValues.map((value, i) => `${xScen(i)} ${y(value)}`).join(' '),
      low: { x: xScen(scenMarked), y: y(scenValues[scenMarked]!) },
    },
    zeroY,
  };
}

export function CashForecastLine({
  data,
  currency,
  scenarioSeries,
  scenarioLow,
}: {
  data: CashForecast;
  currency?: string | undefined;
  scenarioSeries?: readonly CashForecastDay[] | undefined;
  scenarioLow?: CashForecastDay | undefined;
}) {
  const t = useTranslations('financeCashForecast');
  const f = useFormat();
  const hasScenarioInput = Boolean(scenarioSeries && scenarioSeries.length >= 2 && scenarioLow);
  const lines = dualCashLines(
    data.series,
    data.low.date,
    hasScenarioInput ? scenarioSeries : undefined,
    hasScenarioInput ? scenarioLow?.date : undefined,
  );
  if (!lines) return null;
  const line = lines.baseline;
  const scenarioLine = lines.scenario;
  const negative = money(data.low.balance).isNegative() && !money(data.low.balance).isZero();
  const scenarioNegative =
    scenarioLow !== undefined && money(scenarioLow.balance).isNegative() && !money(scenarioLow.balance).isZero();
  const first = data.series[0]!;
  const last = data.series[data.series.length - 1]!;
  const baseCaption = `${t('chart.caption', { days: String(data.series.length - 1) })}. ${t('low', { date: f.date(data.low.date), amount: f.money(data.low.balance, currency) })}`;
  const caption =
    scenarioLine && scenarioLow
      ? `${baseCaption}. ${t('scenario.chartCaption', { date: f.date(scenarioLow.date), amount: f.money(scenarioLow.balance, currency) })}`
      : baseCaption;
  // The label sits above the marker when the marker is in the lower half, and keeps inside the box at either end.
  const above = line.low.y > 50;
  // The "0" label is left out when the lowest label is that close to it (the two would overlap); the dashed line stays.
  const side = line.low.x < 25 ? 'left-0' : line.low.x > 75 ? 'right-0' : '-translate-x-1/2';
  const scenarioAbove = scenarioLine ? scenarioLine.low.y > 50 : true;
  const scenarioSide = scenarioLine
    ? scenarioLine.low.x < 25
      ? 'left-0'
      : scenarioLine.low.x > 75
        ? 'right-0'
        : '-translate-x-1/2'
    : '-translate-x-1/2';
  const baseLabelY = line.low.y + (above ? -12 : 12);
  const scenarioLabelY = scenarioLine ? scenarioLine.low.y + (scenarioAbove ? -12 : 12) : 0;
  const horizontallyClose =
    scenarioLine !== null &&
    ((side !== '-translate-x-1/2' && side === scenarioSide) || Math.abs(scenarioLine.low.x - line.low.x) < 22);
  const labelsCollide =
    scenarioLine !== null && horizontallyClose && Math.abs(scenarioLabelY - baseLabelY) < 18;
  const zeroCollidesWithLow =
    lines.zeroY !== null &&
    (Math.abs(lines.zeroY - line.low.y) < 20 ||
      (scenarioLine !== null && Math.abs(lines.zeroY - scenarioLine.low.y) < 20));
  return (
    <div className="mt-4" data-testid="cash-forecast-chart">
      <div role="img" aria-label={caption} className="relative h-32 w-full">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 h-full w-full text-chart-3" aria-hidden="true" focusable="false">
          {lines.zeroY !== null && (
            <line
              x1="0"
              x2="100"
              y1={lines.zeroY}
              y2={lines.zeroY}
              className="text-muted-foreground"
              stroke="currentColor"
              strokeWidth="1"
              strokeDasharray="3 3"
              vectorEffect="non-scaling-stroke"
              data-testid="cash-forecast-zero"
            />
          )}
          <polyline
            points={line.path}
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
            data-testid="cash-forecast-line"
          />
          {scenarioLine && (
            <polyline
              points={scenarioLine.path}
              fill="none"
              className={scenarioNegative ? 'text-destructive' : 'text-brand-spark'}
              stroke="currentColor"
              strokeWidth="2"
              strokeDasharray="5 3"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
              data-testid="cash-forecast-scenario-line"
            />
          )}
        </svg>
        {lines.zeroY !== null && !zeroCollidesWithLow && (
          <span className="absolute left-0 -translate-y-full text-xs text-muted-foreground tabular-nums" style={{ top: `${lines.zeroY}%` }}>
            {f.money('0', currency)}
          </span>
        )}
        <span
          className={cn('absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-card', negative ? 'bg-destructive' : 'bg-chart-3')}
          style={{ left: `${line.low.x}%`, top: `${line.low.y}%` }}
          data-testid="cash-forecast-low-marker"
        />
        <span
          className={cn('absolute whitespace-nowrap rounded bg-card px-1 text-xs font-medium tabular-nums', side, above ? '-translate-y-[145%]' : 'translate-y-[45%]', negative ? 'text-destructive' : 'text-foreground')}
          style={{ left: side === '-translate-x-1/2' ? `${line.low.x}%` : undefined, top: `${line.low.y}%` }}
          data-testid="cash-forecast-low-label"
        >
          {t('chart.lowLabel', { amount: f.money(data.low.balance, currency) })}
        </span>
        {scenarioLine && scenarioLow && (
          <>
            <span
              className={cn(
                'absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-card',
                scenarioNegative ? 'bg-destructive' : 'bg-brand-spark',
              )}
              style={{ left: `${scenarioLine.low.x}%`, top: `${scenarioLine.low.y}%` }}
              data-testid="cash-forecast-scenario-low-marker"
            />
            {!labelsCollide && (
              <span
                className={cn(
                  'absolute whitespace-nowrap rounded bg-card px-1 text-xs font-medium tabular-nums',
                  scenarioSide,
                  scenarioAbove ? '-translate-y-[145%]' : 'translate-y-[45%]',
                  scenarioNegative ? 'text-destructive' : 'text-success',
                )}
                style={{
                  left: scenarioSide === '-translate-x-1/2' ? `${scenarioLine.low.x}%` : undefined,
                  top: `${scenarioLine.low.y}%`,
                }}
                data-testid="cash-forecast-scenario-low-label"
              >
                {t('scenario.chartLowLabel', { amount: f.money(scenarioLow.balance, currency) })}
              </span>
            )}
          </>
        )}
      </div>
      <div className="mt-1 flex justify-between text-xs text-subtle-foreground" aria-hidden="true">
        <span>{f.date(first.date)}</span>
        <span>{f.date(last.date)}</span>
      </div>
      {scenarioLine && (
        <div
          className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground"
          data-testid="cash-forecast-chart-legend"
        >
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-0.5 w-4 rounded-full bg-chart-3" aria-hidden="true" />
            <span>{t('scenario.legendBaseline')}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span
              className={cn(
                'inline-block h-0 w-4 border-t-2 border-dashed',
                scenarioNegative ? 'border-destructive' : 'border-brand-spark',
              )}
              aria-hidden="true"
            />
            <span>{t('scenario.legendScenario')}</span>
          </span>
        </div>
      )}
    </div>
  );
}
