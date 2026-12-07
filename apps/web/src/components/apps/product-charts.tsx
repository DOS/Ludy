// SPDX-License-Identifier: AGPL-3.0-only
// Reusable, zero-dependency, theme-aware SVG charts and product window frames for all 6 ludy.vn landing pages.
// Pure Server Components using only semantic CSS variables so light and dark modes stay crisp and WCAG AA compliant.
import type { ReactNode } from 'react';
import type { Tone } from '../../content/vi';
import { Chip } from '../landing/ui';

export interface WindowChromeProps {
  title: string;
  subtitle?: string;
  badge?: string;
  badgeTone?: Tone;
  children: ReactNode;
  className?: string;
  ariaLabel?: string;
}

export function WindowChrome({ title, subtitle, badge, badgeTone = 'neutral', children, className = '', ariaLabel }: WindowChromeProps) {
  return (
    <figure aria-label={ariaLabel} className={`overflow-hidden rounded-xl border border-line bg-surface ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-surface-2 px-3.5 py-2.5 text-xs">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="inline-flex items-center gap-1.5" aria-hidden="true">
            <span className="size-2.5 rounded-full bg-bad/60" />
            <span className="size-2.5 rounded-full bg-warn/70" />
            <span className="size-2.5 rounded-full bg-ok/70" />
          </span>
          <span className="truncate font-semibold text-fg">{title}</span>
          {subtitle ? <span className="hidden truncate text-muted sm:inline">{subtitle}</span> : null}
        </div>
        {badge ? <Chip tone={badgeTone}>{badge}</Chip> : null}
      </div>
      <div className="p-4 sm:p-5">{children}</div>
    </figure>
  );
}

export interface KpiItem {
  label: string;
  value: string;
  delta?: string;
  tone?: Tone;
}

export function KpiStrip({ items }: { items: readonly KpiItem[] }) {
  return (
    <dl className="grid gap-2.5 sm:grid-cols-3">
      {items.map((item) => (
        <div key={item.label} className="min-w-0 rounded-lg border border-line bg-bg px-3 py-2.5">
          <dt className="truncate text-xs text-muted">{item.label}</dt>
          <dd className="mt-1 flex flex-wrap items-baseline justify-between gap-2">
            <span className="num text-base font-semibold text-fg">{item.value}</span>
            {item.delta ? <Chip tone={item.tone ?? 'ok'}>{item.delta}</Chip> : null}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export interface DualBarPoint {
  label: string;
  primary: number;
  secondary: number;
  trend?: number;
}

export function DualBarTrendChart({
  title,
  ariaLabel,
  primaryLabel,
  secondaryLabel,
  trendLabel,
  data,
  unit = '',
}: {
  title: string;
  ariaLabel: string;
  primaryLabel: string;
  secondaryLabel: string;
  trendLabel?: string;
  data: readonly DualBarPoint[];
  unit?: string;
}) {
  const maxVal = Math.max(...data.flatMap((d) => [d.primary, d.secondary, d.trend ?? 0]), 1);
  const w = 440;
  const h = 176;
  const padL = 34;
  const padR = 12;
  const padT = 14;
  const padB = 26;
  const chartW = w - padL - padR;
  const chartH = h - padT - padB;
  const step = chartW / Math.max(data.length, 1);
  const barW = Math.min(16, step * 0.28);

  const yOf = (val: number) => padT + chartH - (val / maxVal) * chartH;
  const trendPoints = data
    .map((d, i) => (d.trend !== undefined ? `${(padL + step * i + step / 2).toFixed(1)},${yOf(d.trend).toFixed(1)}` : null))
    .filter((pt): pt is string => pt !== null)
    .join(' ');

  return (
    <div className="min-w-0 rounded-lg border border-line bg-bg p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-fg">{title}</span>
        <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted">
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-xs bg-accent" aria-hidden="true" />
            {primaryLabel}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-xs bg-line-strong" aria-hidden="true" />
            {secondaryLabel}
          </span>
          {trendLabel ? (
            <span className="inline-flex items-center gap-1.5">
              <span className="h-0.5 w-3 rounded-full bg-ok" aria-hidden="true" />
              {trendLabel}
            </span>
          ) : null}
        </div>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={ariaLabel} className="mt-2 h-auto w-full">
        {[0.25, 0.5, 0.75, 1].map((ratio) => {
          const y = padT + chartH * (1 - ratio);
          return (
            <g key={ratio}>
              <line x1={padL} y1={y} x2={w - padR} y2={y} stroke="var(--line)" strokeWidth={1} strokeDasharray="3 3" />
              <text x={padL - 6} y={y + 3} textAnchor="end" fontSize="9.5" fill="var(--muted)">
                {Math.round(maxVal * ratio)}
                {unit}
              </text>
            </g>
          );
        })}
        <line x1={padL} y1={padT + chartH} x2={w - padR} y2={padT + chartH} stroke="var(--line-strong)" strokeWidth={1} />
        {data.map((d, i) => {
          const cx = padL + step * i + step / 2;
          const h1 = (d.primary / maxVal) * chartH;
          const h2 = (d.secondary / maxVal) * chartH;
          return (
            <g key={d.label}>
              <rect x={cx - barW - 2} y={padT + chartH - h1} width={barW} height={h1} rx={3} fill="var(--accent)" />
              <rect x={cx + 2} y={padT + chartH - h2} width={barW} height={h2} rx={3} fill="var(--line-strong)" />
              <text x={cx} y={h - 8} textAnchor="middle" fontSize="10" fill="var(--muted)">
                {d.label}
              </text>
            </g>
          );
        })}
        {trendPoints ? (
          <>
            <polyline fill="none" stroke="var(--ok)" strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" points={trendPoints} />
            {data.map((d, i) =>
              d.trend !== undefined ? (
                <circle
                  key={`pt-${d.label}`}
                  cx={padL + step * i + step / 2}
                  cy={yOf(d.trend)}
                  r={3.2}
                  fill="var(--surface)"
                  stroke="var(--ok)"
                  strokeWidth={2.25}
                />
              ) : null,
            )}
          </>
        ) : null}
      </svg>
    </div>
  );
}

export interface DonutSegment {
  label: string;
  value: number;
  display: string;
  color: 'accent' | 'ok' | 'warn' | 'brand-spark' | 'muted';
}

const SEGMENT_VARS: Record<DonutSegment['color'], { stroke: string; dot: string }> = {
  accent: { stroke: 'var(--accent)', dot: 'bg-accent' },
  ok: { stroke: 'var(--ok)', dot: 'bg-ok' },
  warn: { stroke: 'var(--warn)', dot: 'bg-warn' },
  'brand-spark': { stroke: 'var(--brand-spark)', dot: 'bg-brand-spark' },
  muted: { stroke: 'var(--line-strong)', dot: 'bg-line-strong' },
};

export function DonutChart({
  title,
  ariaLabel,
  centerValue,
  centerSub,
  segments,
}: {
  title: string;
  ariaLabel: string;
  centerValue: string;
  centerSub: string;
  segments: readonly DonutSegment[];
}) {
  const total = Math.max(segments.reduce((acc, s) => acc + s.value, 0), 1);
  const r = 44;
  const c = 2 * Math.PI * r;
  let offset = 0;

  return (
    <div className="min-w-0 rounded-lg border border-line bg-bg p-3.5">
      <div className="text-xs font-semibold text-fg">{title}</div>
      <div className="mt-3 flex flex-col items-center gap-4 sm:flex-row">
        <svg viewBox="0 0 120 120" role="img" aria-label={ariaLabel} className="size-28 shrink-0">
          <circle cx={60} cy={60} r={r} fill="none" stroke="var(--surface-2)" strokeWidth={14} />
          {segments.map((seg) => {
            const len = (seg.value / total) * c;
            const dashOffset = -offset;
            offset += len;
            return (
              <circle
                key={seg.label}
                cx={60}
                cy={60}
                r={r}
                fill="none"
                stroke={SEGMENT_VARS[seg.color].stroke}
                strokeWidth={14}
                strokeDasharray={`${Math.max(len - 2, 1)} ${c}`}
                strokeDashoffset={dashOffset}
                transform="rotate(-90 60 60)"
              />
            );
          })}
          <text x={60} y={57} textAnchor="middle" fontSize="14" fontWeight="700" fill="var(--fg)">
            {centerValue}
          </text>
          <text x={60} y={71} textAnchor="middle" fontSize="9.5" fill="var(--muted)">
            {centerSub}
          </text>
        </svg>
        <ul className="flex w-full min-w-0 flex-1 flex-col gap-2 text-xs">
          {segments.map((seg) => (
            <li key={seg.label} className="flex items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-2 text-muted">
                <span className={`size-2.5 shrink-0 rounded-xs ${SEGMENT_VARS[seg.color].dot}`} aria-hidden="true" />
                <span className="truncate">{seg.label}</span>
              </span>
              <span className="num shrink-0 font-semibold text-fg">{seg.display}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

export interface FunnelStage {
  label: string;
  value: number;
  display: string;
  rate: string;
}

export function FunnelChart({
  title,
  subtitle,
  ariaLabel,
  stages,
}: {
  title: string;
  subtitle?: string;
  ariaLabel: string;
  stages: readonly FunnelStage[];
}) {
  const maxVal = Math.max(...stages.map((s) => s.value), 1);
  const w = 400;
  const rowH = 32;
  const h = stages.length * rowH + 8;

  return (
    <div className="min-w-0 rounded-lg border border-line bg-bg p-3.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-xs font-semibold text-fg">{title}</span>
        {subtitle ? <span className="text-[11px] text-muted">{subtitle}</span> : null}
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={ariaLabel} className="mt-2.5 h-auto w-full">
        {stages.map((stage, i) => {
          const y = i * rowH + 4;
          const barMaxW = 190;
          const barW = Math.max((stage.value / maxVal) * barMaxW, 24);
          const fill = i === stages.length - 1 ? 'var(--ok)' : i === 0 ? 'var(--accent)' : 'var(--brand-spark)';
          return (
            <g key={stage.label}>
              <text x={0} y={y + 15} fontSize="11" fontWeight="500" fill="var(--fg)">
                {stage.label}
              </text>
              <rect x={110} y={y + 3} width={barMaxW} height={18} rx={4} fill="var(--surface-2)" />
              <rect x={110} y={y + 3} width={barW} height={18} rx={4} fill={fill} />
              <text x={308} y={y + 15} fontSize="10.5" fontWeight="600" fill="var(--fg)">
                {stage.display}
              </text>
              <text x={398} y={y + 15} textAnchor="end" fontSize="10" fill="var(--muted)">
                {stage.rate}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export interface VerticalBarItem {
  label: string;
  value: number;
  highlight?: 'ok' | 'warn' | 'accent';
}

export function VerticalBarChart({
  title,
  subtitle,
  ariaLabel,
  data,
  capValue,
  capLabel,
  unit = '',
}: {
  title: string;
  subtitle?: string;
  ariaLabel: string;
  data: readonly VerticalBarItem[];
  capValue?: number;
  capLabel?: string;
  unit?: string;
}) {
  const maxVal = Math.max(...data.map((d) => d.value), capValue ?? 0, 1) * 1.15;
  const w = 400;
  const h = 152;
  const padL = 30;
  const padR = 10;
  const padT = 16;
  const padB = 24;
  const chartW = w - padL - padR;
  const chartH = h - padT - padB;
  const step = chartW / Math.max(data.length, 1);
  const barW = Math.min(24, step * 0.52);
  const yOf = (val: number) => padT + chartH - (val / maxVal) * chartH;

  return (
    <div className="min-w-0 rounded-lg border border-line bg-bg p-3.5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-xs font-semibold text-fg">{title}</span>
        {subtitle ? <span className="text-[11px] text-muted">{subtitle}</span> : null}
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={ariaLabel} className="mt-2 h-auto w-full">
        <line x1={padL} y1={padT + chartH} x2={w - padR} y2={padT + chartH} stroke="var(--line-strong)" strokeWidth={1} />
        {capValue !== undefined ? (
          <g>
            <line x1={padL} y1={yOf(capValue)} x2={w - padR} y2={yOf(capValue)} stroke="var(--warn)" strokeWidth={1.25} strokeDasharray="4 3" />
            {capLabel ? (
              <text x={w - padR} y={yOf(capValue) - 4} textAnchor="end" fontSize="9.5" fontWeight="600" fill="var(--warn)">
                {capLabel}
              </text>
            ) : null}
          </g>
        ) : null}
        {data.map((d, i) => {
          const cx = padL + step * i + step / 2;
          const barH = (d.value / maxVal) * chartH;
          const fill = d.highlight === 'warn' ? 'var(--warn)' : d.highlight === 'ok' ? 'var(--ok)' : 'var(--accent)';
          return (
            <g key={d.label}>
              <rect x={cx - barW / 2} y={padT + chartH - barH} width={barW} height={barH} rx={4} fill={fill} />
              <text x={cx} y={padT + chartH - barH - 4} textAnchor="middle" fontSize="9.5" fontWeight="600" fill="var(--fg)">
                {d.value}
                {unit}
              </text>
              <text x={cx} y={h - 6} textAnchor="middle" fontSize="10" fill="var(--muted)">
                {d.label}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function BurndownChart({
  title,
  ariaLabel,
  idealLabel,
  actualLabel,
  labels,
  ideal,
  actual,
}: {
  title: string;
  ariaLabel: string;
  idealLabel: string;
  actualLabel: string;
  labels: readonly string[];
  ideal: readonly number[];
  actual: readonly number[];
}) {
  const maxVal = Math.max(...ideal, ...actual, 1);
  const w = 400;
  const h = 152;
  const padL = 28;
  const padR = 14;
  const padT = 14;
  const padB = 24;
  const chartW = w - padL - padR;
  const chartH = h - padT - padB;
  const xOf = (i: number) => padL + (i / Math.max(labels.length - 1, 1)) * chartW;
  const yOf = (v: number) => padT + chartH - (v / maxVal) * chartH;

  const idealPts = ideal.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ');
  const actualPts = actual.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ');
  const areaPath = `M ${xOf(0).toFixed(1)} ${(padT + chartH).toFixed(1)} ${actual.map((v, i) => `L ${xOf(i).toFixed(1)} ${yOf(v).toFixed(1)}`).join(' ')} L ${xOf(actual.length - 1).toFixed(1)} ${(padT + chartH).toFixed(1)} Z`;

  return (
    <div className="min-w-0 rounded-lg border border-line bg-bg p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-semibold text-fg">{title}</span>
        <div className="flex items-center gap-3 text-[11px] text-muted">
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-3 bg-line-strong" aria-hidden="true" />
            {idealLabel}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-0.5 w-3 bg-accent" aria-hidden="true" />
            {actualLabel}
          </span>
        </div>
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={ariaLabel} className="mt-2 h-auto w-full">
        <line x1={padL} y1={padT + chartH} x2={w - padR} y2={padT + chartH} stroke="var(--line-strong)" strokeWidth={1} />
        <path d={areaPath} fill="var(--accent-soft)" opacity={0.65} />
        <polyline fill="none" stroke="var(--line-strong)" strokeWidth={1.5} strokeDasharray="4 3" points={idealPts} />
        <polyline fill="none" stroke="var(--accent)" strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round" points={actualPts} />
        {actual.map((v, i) => (
          <circle key={labels[i] ?? i} cx={xOf(i)} cy={yOf(v)} r={3} fill="var(--surface)" stroke="var(--accent)" strokeWidth={2.25} />
        ))}
        {labels.map((label, i) => (
          <text key={label} x={xOf(i)} y={h - 6} textAnchor="middle" fontSize="10" fill="var(--muted)">
            {label}
          </text>
        ))}
      </svg>
    </div>
  );
}

export function MiniSparkline({ values, tone = 'accent' }: { values: readonly number[]; tone?: 'accent' | 'ok' | 'warn' }) {
  const maxVal = Math.max(...values, 1);
  const minVal = Math.min(...values, 0);
  const range = Math.max(maxVal - minVal, 1);
  const w = 120;
  const h = 32;
  const pts = values.map((v, i) => {
    const x = 3 + (i / Math.max(values.length - 1, 1)) * (w - 6);
    const y = h - 4 - ((v - minVal) / range) * (h - 8);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const stroke = tone === 'ok' ? 'var(--ok)' : tone === 'warn' ? 'var(--warn)' : 'var(--accent)';
  const fill = tone === 'ok' ? 'var(--ok-soft)' : tone === 'warn' ? 'var(--warn-soft)' : 'var(--accent-soft)';
  const area = `M 3 ${h - 2} L ${pts.join(' L ')} L ${w - 3} ${h - 2} Z`;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} aria-hidden="true" className="h-8 w-28 shrink-0">
      <path d={area} fill={fill} opacity={0.7} />
      <polyline fill="none" stroke={stroke} strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" points={pts.join(' ')} />
    </svg>
  );
}

export function MiniBarStrip({ values, tone = 'accent' }: { values: readonly number[]; tone?: 'accent' | 'ok' | 'warn' }) {
  const maxVal = Math.max(...values, 1);
  const w = 108;
  const h = 28;
  const step = w / Math.max(values.length, 1);
  const fill = tone === 'ok' ? 'var(--ok)' : tone === 'warn' ? 'var(--warn)' : 'var(--accent)';
  return (
    <svg viewBox={`0 0 ${w} ${h}`} aria-hidden="true" className="h-7 w-24 shrink-0">
      {values.map((v, i) => {
        const barH = Math.max((v / maxVal) * (h - 4), 4);
        return <rect key={i} x={i * step + 2} y={h - barH} width={Math.max(step - 4, 4)} height={barH} rx={2} fill={fill} opacity={0.4 + (i / values.length) * 0.6} />;
      })}
    </svg>
  );
}

export function SignatureSealSvg({ signerLabel, stampLabel, ariaLabel }: { signerLabel: string; stampLabel: string; ariaLabel: string }) {
  return (
    <svg viewBox="0 0 280 84" role="img" aria-label={ariaLabel} className="h-auto w-full max-w-[280px]">
      <rect x={1} y={1} width={278} height={82} rx={6} fill="var(--surface)" stroke="var(--line)" strokeWidth={1} />
      <path
        d="M 18 54 C 28 24, 44 22, 46 46 C 48 64, 62 28, 76 34 C 86 38, 82 54, 96 48 C 112 42, 124 28, 136 44 C 144 54, 154 44, 168 42"
        fill="none"
        stroke="var(--fg)"
        strokeWidth={2.25}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <line x1={16} y1={64} x2={172} y2={64} stroke="var(--line-strong)" strokeWidth={1} />
      <text x={16} y={76} fontSize="9.5" fill="var(--muted)">
        {signerLabel}
      </text>
      <g transform="translate(226, 42)">
        <circle cx={0} cy={0} r={30} fill="none" stroke="var(--bad)" strokeWidth={1.75} />
        <circle cx={0} cy={0} r={24} fill="none" stroke="var(--bad)" strokeWidth={1} strokeDasharray="3 2" />
        <text x={0} y={-3} textAnchor="middle" fontSize="8" fontWeight="700" fill="var(--bad)">
          {stampLabel}
        </text>
        <text x={0} y={9} textAnchor="middle" fontSize="7" fontWeight="600" fill="var(--bad)">
          LUDY SEAL
        </text>
      </g>
    </svg>
  );
}

export function QrCodeSvg({ ariaLabel }: { ariaLabel: string }) {
  const cells: ReadonlyArray<readonly [number, number]> = [
    [4, 0], [5, 0], [4, 1], [6, 1], [4, 2], [5, 2],
    [0, 4], [2, 4], [4, 4], [6, 4], [8, 4], [10, 4],
    [1, 5], [3, 5], [5, 5], [7, 5], [9, 5],
    [0, 6], [4, 6], [6, 6], [8, 6], [10, 6],
    [4, 7], [5, 7], [7, 7], [9, 7],
    [4, 8], [6, 8], [8, 8], [10, 8],
    [5, 9], [7, 9], [9, 9],
    [4, 10], [6, 10], [8, 10], [10, 10],
  ];
  return (
    <svg viewBox="0 0 88 88" role="img" aria-label={ariaLabel} className="size-20 shrink-0 rounded-md border border-line bg-surface p-1.5">
      {/* Three finder squares */}
      {[
        [0, 0],
        [56, 0],
        [0, 56],
      ].map(([x, y]) => (
        <g key={`${x}-${y}`}>
          <rect x={x} y={y} width={24} height={24} rx={2} fill="none" stroke="var(--fg)" strokeWidth={3} />
          <rect x={x + 6} y={y + 6} width={12} height={12} rx={1} fill="var(--fg)" />
        </g>
      ))}
      {cells.map(([cx, cy]) => (
        <rect key={`${cx}-${cy}`} x={cx * 7 + 4} y={cy * 7 + 4} width={5} height={5} rx={1} fill="var(--fg)" />
      ))}
    </svg>
  );
}
