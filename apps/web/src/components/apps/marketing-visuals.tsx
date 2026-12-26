// SPDX-License-Identifier: AGPL-3.0-only
// Visual-first Server Component illustrations and SVG charts for the 3 Ludy Marketing feature groups (/marketing).
// Zero client JS; uses opaque semantic theme tokens and GPU-only CSS micro-motion.
import { Check, Mail, Megaphone, ShieldCheck, Sparkles, TrendingUp } from 'lucide-react';
import type { MarketingCopy } from '../../content/marketing-vi';
import type { Dictionary } from '../../content/vi';
import { Chip } from '../landing/ui';
import { DonutChart, DualBarTrendChart, FunnelChart, KpiStrip, MiniBarStrip, MiniSparkline, WindowChrome } from './product-charts';

type Props = { dict: Dictionary; copy: MarketingCopy };

const AVATARS = ['/avatars/lan.webp', '/avatars/minh.webp', '/avatars/tuan.webp'] as const;
const REPORT_TREND_NUMS = [
  { primary: 68, secondary: 8, trend: 60 },
  { primary: 74, secondary: 9, trend: 65 },
  { primary: 81, secondary: 10, trend: 71 },
  { primary: 79, secondary: 11, trend: 68 },
  { primary: 88, secondary: 12, trend: 76 },
  { primary: 96, secondary: 13, trend: 83 },
] as const;
const REPORT_FUNNEL_NUMS = [
  { value: 42, display: '42', rate: '100%' },
  { value: 16, display: '16', rate: '38%' },
  { value: 6, display: '6', rate: '14%' },
] as const;
const REPORT_DONUT_META = [
  { value: 68, color: 'accent' as const },
  { value: 36, color: 'warn' as const },
  { value: 21, color: 'ok' as const },
  { value: 7, color: 'muted' as const },
] as const;

export function PostsVisual({ dict, copy }: Props) {
  const f = copy.fragments.posts;
  return (
    <WindowChrome title={f.title} subtitle={dict.shell.org} badge={f.badge} badgeTone="accent" ariaLabel={f.label}>
      <div className="flex flex-col gap-3">
        <div className="rounded-lg border border-line bg-bg p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-fg">{f.weekTitle}</span>
            <MiniBarStrip values={[6, 9, 8, 12, 14]} tone="accent" />
          </div>
          <ul className="mt-2.5 grid grid-cols-5 gap-1.5 text-center text-xs">
            {f.weekDays.map((d) => (
              <li
                key={d.day}
                className={`rounded-md border px-1.5 py-2 ${
                  d.tone === 'ok'
                    ? 'border-ok bg-ok-soft'
                    : d.tone === 'warn'
                      ? 'border-warn bg-warn-soft'
                      : 'border-line bg-surface'
                }`}
              >
                <span className="block text-[11px] font-semibold text-fg">{d.day}</span>
                <span className="mt-0.5 block leading-tight break-words text-[10px] text-muted">{d.channel}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="grid items-stretch gap-2 rounded-lg border border-line bg-bg p-3 text-xs sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto_minmax(0,1fr)]">
          <div className="flex items-center gap-2 rounded-md border border-dashed border-accent bg-surface px-2.5 py-2">
            <Sparkles className="size-3.5 shrink-0 text-accent-ink" aria-hidden="true" />
            <span className="min-w-0 leading-snug break-words font-medium text-fg">{f.steps[0]}</span>
          </div>
          <div className="hidden items-center justify-center self-center sm:flex" aria-hidden="true">
            <div className="relative flex h-4 w-5 items-center">
              <div className="h-0.5 w-full bg-line" />
              <div className="engage-flow-dot absolute inset-0 flex items-center">
                <span className="size-1.5 rounded-full bg-accent" />
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 rounded-md border border-line bg-surface px-2.5 py-2">
            <img
              src={AVATARS[2]}
              alt=""
              width={20}
              height={20}
              aria-hidden="true"
              className="size-5 shrink-0 rounded-full border border-line object-cover"
            />
            <span className="min-w-0 leading-snug break-words font-medium text-fg">{f.steps[1]}</span>
          </div>
          <div className="hidden items-center justify-center self-center sm:flex" aria-hidden="true">
            <div className="relative flex h-4 w-5 items-center">
              <div className="h-0.5 w-full bg-line" />
              <div className="engage-flow-dot absolute inset-0 flex items-center">
                <span className="size-1.5 rounded-full bg-ok" />
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 rounded-md border border-ok bg-ok-soft px-2.5 py-2">
            <Check className="size-3.5 shrink-0 text-ok" strokeWidth={2.5} aria-hidden="true" />
            <span className="min-w-0 leading-snug break-words font-semibold text-ok">{f.steps[2]}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-bg px-3 py-2.5 text-xs">
          <div className="flex items-center gap-2">
            <Megaphone className="size-4 shrink-0 text-accent-ink" aria-hidden="true" />
            <div>
              <span className="block font-semibold text-fg">{f.adsTitle}</span>
              <span className="num text-muted">{f.adsMetric}</span>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <MiniSparkline values={[18, 22, 20, 29, 34, 41]} tone="accent" />
            <Chip tone="ok">{f.adsDelta}</Chip>
          </div>
        </div>
      </div>
    </WindowChrome>
  );
}

export function EmailVisual({ dict, copy }: Props) {
  const f = copy.fragments.email;
  return (
    <WindowChrome
      title={f.title}
      subtitle={`${dict.shell.org} · ${f.domain}`}
      badge={f.badge}
      badgeTone="ok"
      ariaLabel={f.label}
    >
      <div className="flex flex-col gap-3">
        <div className="rounded-lg border border-line bg-bg p-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Mail className="size-4 shrink-0 text-accent-ink" aria-hidden="true" />
            <span className="rounded-sm bg-accent-soft px-1.5 py-0.5 font-mono text-[11px] font-semibold text-accent-ink">
              {f.subjectTag}
            </span>
            <span className="min-w-0 flex-1 leading-snug break-words font-semibold text-fg">{f.subjectLine}</span>
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <Chip tone="accent">{f.audienceChip}</Chip>
            <span className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2 py-0.5 text-[11px] font-medium text-muted">
              <ShieldCheck className="size-3 text-ok" aria-hidden="true" />
              {f.complianceChip}
            </span>
          </div>
        </div>

        <div className="grid items-stretch gap-2 rounded-lg border border-line bg-bg p-3 text-xs sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto_minmax(0,1fr)]">
          <div className="flex items-center gap-2 rounded-md border border-dashed border-accent bg-surface px-2.5 py-2">
            <Sparkles className="size-3.5 shrink-0 text-accent-ink" aria-hidden="true" />
            <span className="min-w-0 leading-snug break-words font-medium text-fg">{f.steps[0]}</span>
          </div>
          <div className="hidden items-center justify-center self-center sm:flex" aria-hidden="true">
            <div className="relative flex h-4 w-5 items-center">
              <div className="h-0.5 w-full bg-line" />
              <div className="engage-flow-dot absolute inset-0 flex items-center">
                <span className="size-1.5 rounded-full bg-accent" />
              </div>
            </div>
          </div>
          <div className="flex items-center gap-2 rounded-md border border-line bg-surface px-2.5 py-2">
            <img
              src={AVATARS[1]}
              alt=""
              width={20}
              height={20}
              aria-hidden="true"
              className="size-5 shrink-0 rounded-full border border-line object-cover"
            />
            <span className="min-w-0 leading-snug break-words font-medium text-fg">{f.steps[1]}</span>
          </div>
          <div className="hidden items-center justify-center self-center sm:flex" aria-hidden="true">
            <div className="relative flex h-4 w-5 items-center">
              <div className="h-0.5 w-full bg-line" />
              <div className="engage-flow-dot absolute inset-0 flex items-center">
                <span className="size-1.5 rounded-full bg-ok" />
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 rounded-md border border-ok bg-ok-soft px-2.5 py-2">
            <Check className="size-3.5 shrink-0 text-ok" strokeWidth={2.5} aria-hidden="true" />
            <span className="min-w-0 leading-snug break-words font-semibold text-ok">{f.steps[2]}</span>
          </div>
        </div>

        <div className="grid gap-2.5 sm:grid-cols-2">
          <div className="flex flex-col justify-between gap-2 rounded-lg border border-line bg-bg px-3 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 leading-snug break-words font-semibold text-fg">{f.formTitle}</span>
              <MiniBarStrip values={[5, 8, 7, 11, 14]} tone="accent" />
            </div>
            <span className="num leading-snug break-words text-[11px] text-muted">{f.formMeta}</span>
          </div>
          <div className="flex flex-col justify-between gap-2 rounded-lg border border-line bg-bg px-3 py-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="block leading-snug break-words text-[11px] text-muted">{f.deliveryTitle}</span>
                <span className="num block text-base font-semibold text-ok">{f.deliveryValue}</span>
              </div>
              <MiniSparkline values={[96, 97, 98, 98.5, 99, 99.4]} tone="ok" />
            </div>
            <span className="leading-snug break-words text-[11px] text-muted">{f.deliveryNote}</span>
          </div>
        </div>
      </div>
    </WindowChrome>
  );
}

export function ReportsVisual({ dict, copy }: Props) {
  const f = copy.fragments.reports;
  return (
    <WindowChrome title={f.title} subtitle={dict.shell.org} badge={f.badge} badgeTone="ok" ariaLabel={f.label}>
      <div className="flex flex-col gap-3.5">
        <KpiStrip items={f.kpis} />
        <DualBarTrendChart
          title={f.trendTitle}
          ariaLabel={f.trendAria}
          primaryLabel={f.primaryLabel}
          secondaryLabel={f.secondaryLabel}
          trendLabel={f.trendLabel}
          data={REPORT_TREND_NUMS.map((num, i) => ({
            ...num,
            label: copy.fragments.months[i] ?? '',
          }))}
        />
        <div className="grid gap-3 sm:grid-cols-2">
          <FunnelChart
            title={f.funnelTitle}
            ariaLabel={f.funnelAria}
            stages={REPORT_FUNNEL_NUMS.map((num, i) => ({
              ...num,
              label: f.funnelLabels[i] ?? '',
            }))}
          />
          <DonutChart
            title={f.donutTitle}
            ariaLabel={f.donutAria}
            centerValue={f.donutCenter}
            centerSub={f.donutSub}
            segments={REPORT_DONUT_META.map((meta, i) => ({
              ...meta,
              label: f.donutLabels[i]?.label ?? '',
              display: f.donutLabels[i]?.display ?? '',
            }))}
          />
        </div>
        <div className="flex items-center justify-between gap-2 text-xs text-muted">
          <span className="inline-flex items-center gap-1.5">
            <TrendingUp className="size-3.5 text-ok" aria-hidden="true" />
            {f.readOnly}
          </span>
        </div>
      </div>
    </WindowChrome>
  );
}
