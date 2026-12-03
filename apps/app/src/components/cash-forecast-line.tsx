// SPDX-License-Identifier: AGPL-3.0-only
// The daily balance of the cash forecast (#6194) as one thin line, with the lowest day marked and labelled and a dashed zero line only when the balance crosses zero. The amounts stay decimal strings: every comparison and the
// scale run through the money helpers (decimal.js); only the finished position on the chart (a percentage of its width and height) becomes a number. The line is drawn in a stretched box (the box keeps its shape
// at any width, the stroke does not scale), and the marker and its label are HTML on top of it so they keep their shape. The chart is an image with a caption (the card's own lowest-balance sentence); the checkpoints below it are the data.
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

export function CashForecastLine({ data }: { data: CashForecast }) {
  const t = useTranslations('financeCashForecast');
  const f = useFormat();
  const line = cashLine(data.series, data.low.date);
  if (!line) return null;
  const negative = money(data.low.balance).isNegative() && !money(data.low.balance).isZero();
  const first = data.series[0]!;
  const last = data.series[data.series.length - 1]!;
  const caption = `${t('chart.caption', { days: String(data.series.length - 1) })}. ${t('low', { date: f.date(data.low.date), amount: f.money(data.low.balance) })}`;
  // The label sits above the marker when the marker is in the lower half, and keeps inside the box at either end.
  const above = line.low.y > 50;
  // The "0" label is left out when the lowest label is that close to it (the two would overlap); the dashed line stays.
  const side = line.low.x < 25 ? 'left-0' : line.low.x > 75 ? 'right-0' : '-translate-x-1/2';
  return (
    <div className="mt-4" data-testid="cash-forecast-chart">
      <div role="img" aria-label={caption} className="relative h-32 w-full">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" className="absolute inset-0 h-full w-full text-chart-3" aria-hidden="true" focusable="false">
          {line.zeroY !== null && <line x1="0" x2="100" y1={line.zeroY} y2={line.zeroY} className="text-muted-foreground" stroke="currentColor" strokeWidth="1" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" data-testid="cash-forecast-zero" />}
          <polyline points={line.path} fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" data-testid="cash-forecast-line" />
        </svg>
        {line.zeroY !== null && Math.abs(line.zeroY - line.low.y) >= 20 && (
          <span className="absolute left-0 -translate-y-full text-xs text-muted-foreground tabular-nums" style={{ top: `${line.zeroY}%` }}>
            {f.money('0')}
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
          {t('chart.lowLabel', { amount: f.money(data.low.balance) })}
        </span>
      </div>
      <div className="mt-1 flex justify-between text-xs text-subtle-foreground" aria-hidden="true">
        <span>{f.date(first.date)}</span>
        <span>{f.date(last.date)}</span>
      </div>
    </div>
  );
}
