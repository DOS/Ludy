// SPDX-License-Identifier: AGPL-3.0-only
// Visual-first Server Component illustrations and SVG charts for the 6 Ludy Engage feature groups (/engage).
// Zero client JS; uses opaque semantic theme tokens and GPU-only CSS micro-motion.
import { ArrowRight, Bell, CalendarCheck2, Check, Clock, Landmark, Mail, Megaphone, ShieldCheck, Sparkles, TrendingUp, UsersRound } from 'lucide-react';
import type { EngageCopy } from '../../content/engage-vi';
import type { Dictionary } from '../../content/vi';
import { Chip } from '../landing/ui';
import { DonutChart, DualBarTrendChart, FunnelChart, KpiStrip, MiniBarStrip, MiniSparkline, WindowChrome } from './product-charts';

type Props = { dict: Dictionary; copy: EngageCopy };

const AVATARS = ['/avatars/lan.webp', '/avatars/minh.webp', '/avatars/tuan.webp'] as const;
const LEGEND_DOTS = ['bg-line-strong', 'bg-accent', 'bg-warn', 'bg-ok'] as const;
const STAGE_PROGRESS = [60, 85, 100] as const;
const BOOKING_DAYS = [
  { num: 9, open: false, selected: false },
  { num: 10, open: true, selected: false },
  { num: 11, open: true, selected: false },
  { num: 12, open: true, selected: true },
  { num: 13, open: true, selected: false },
  { num: 14, open: false, selected: false },
  { num: 15, open: false, selected: false },
] as const;
const BOOKING_SLOTS = ['09:00', '10:30', '14:00', '16:00'] as const;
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
  { value: 480, color: 'warn' as const },
  { value: 292, color: 'accent' as const },
  { value: 120, color: 'ok' as const },
  { value: 18, color: 'muted' as const },
] as const;

// 1. Inbox: 2-pane visual inbox with real avatars, live channel indicator, AI draft shimmer, and Finance sync footer.
export function InboxVisual({ dict, copy }: Props) {
  const f = copy.fragments.inbox;
  return (
    <WindowChrome
      title={f.label}
      subtitle={`${dict.shell.org} · ${f.channel}`}
      badge={f.tabs[0]}
      badgeTone="accent"
      ariaLabel={f.label}
    >
      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
        <ul className="flex flex-col gap-2">
          {f.rows.map((row, idx) => (
            <li
              key={row.who}
              className={`flex items-start gap-2.5 rounded-lg border p-2.5 text-xs ${
                idx === 0 ? 'border-accent bg-accent-soft' : 'border-line bg-bg'
              }`}
            >
              <div className="relative mt-0.5 shrink-0">
                <img
                  src={AVATARS[idx % AVATARS.length]}
                  alt=""
                  width={32}
                  height={32}
                  aria-hidden="true"
                  className="size-8 rounded-full border border-line object-cover"
                />
                {idx === 0 ? (
                  <span className="absolute -right-0.5 -bottom-0.5 flex size-2.5 items-center justify-center" aria-hidden="true">
                    <span className="engage-pulse-ring absolute inset-0 rounded-full bg-ok" />
                    <span className="relative size-2 rounded-full bg-ok" />
                  </span>
                ) : null}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <span className={`truncate font-semibold ${idx === 0 ? 'text-accent-ink' : 'text-fg'}`}>{row.who}</span>
                  <Chip tone={row.tone}>{row.state}</Chip>
                </div>
                <span className="mt-0.5 block truncate text-muted">{row.preview}</span>
              </div>
            </li>
          ))}
        </ul>

        <div className="flex flex-col justify-between gap-2.5 rounded-lg border border-line bg-bg p-3 text-xs">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-fg">{f.rows[0]!.who}</span>
              <span className="rounded-sm border border-line bg-surface px-1.5 py-0.5 text-[11px] font-medium text-muted">
                {f.channel}
              </span>
            </div>
            <div className="rounded-lg rounded-tl-xs border border-line bg-surface px-2.5 py-2 text-fg">
              {f.rows[0]!.preview}
            </div>
            <div className="relative overflow-hidden rounded-lg border border-dashed border-accent bg-surface px-2.5 pt-2.5 pb-2">
              <div
                aria-hidden="true"
                className="engage-shimmer pointer-events-none absolute top-0 left-0 h-0.5 w-1/3 bg-accent"
              />
              <span className="relative inline-flex items-center gap-1 font-semibold text-accent-ink">
                <Sparkles className="size-3" aria-hidden="true" />
                {f.intentLabel}: {f.rows[0]!.intent}
              </span>
              <span className="relative mt-1 block text-muted">{f.draftPreview}</span>
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2 text-[11px] text-muted">
            <span>{f.crmContext}</span>
            <Chip tone="ok">{f.syncedBadge}</Chip>
          </div>
        </div>
      </div>
    </WindowChrome>
  );
}

// 2. CRM Pipeline: segmented proportional bar, 3 active visual Kanban columns with avatars & glide motion, Finance sync.
export function BoardVisual({ dict, copy }: Props) {
  const f = copy.fragments.board;
  return (
    <WindowChrome
      title={f.title}
      subtitle={dict.shell.org}
      badge={f.totalBadge}
      badgeTone="accent"
      ariaLabel={f.label}
    >
      <div className="flex flex-col gap-3.5">
        {/* Segmented proportional pipeline bar + velocity sparkline */}
        <div className="rounded-lg border border-line bg-bg p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <span className="block text-xs text-muted">{f.barLabel}</span>
              <span className="num text-base font-semibold text-fg">{f.totalValue}</span>
            </div>
            <MiniSparkline values={[28, 36, 33, 45, 52, 64]} tone="ok" />
          </div>
          <div className="mt-2.5 flex h-2.5 w-full overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
            <div className="h-full bg-line-strong" style={{ width: '16%' }} />
            <div className="h-full bg-accent" style={{ width: '24%' }} />
            <div className="h-full bg-warn" style={{ width: '42%' }} />
            <div className="h-full bg-ok" style={{ width: '18%' }} />
          </div>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted">
            {f.legend.map((label, i) => (
              <span key={label} className="inline-flex items-center gap-1.5">
                <span className={`size-2 rounded-full ${LEGEND_DOTS[i] ?? 'bg-line-strong'}`} aria-hidden="true" />
                <span>{label}</span>
              </span>
            ))}
          </div>
        </div>

        {/* 3 active Kanban columns */}
        <ul className="grid gap-2.5 sm:grid-cols-3">
          {f.stages.map((stage, idx) => (
            <li
              key={stage.name}
              className={`flex min-w-0 flex-col gap-2 rounded-lg border border-line bg-bg p-2.5 ${
                idx === 1 ? 'engage-deal-glide border-accent' : ''
              }`}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-xs font-semibold text-fg">
                  <span
                    className={`size-2 shrink-0 rounded-full ${
                      stage.tone === 'ok' ? 'bg-ok' : stage.tone === 'warn' ? 'bg-warn' : 'bg-accent'
                    }`}
                    aria-hidden="true"
                  />
                  <span className="truncate">{stage.name}</span>
                </span>
                <span className="num shrink-0 text-[11px] font-semibold text-muted">{stage.sum}</span>
              </div>
              <div className="flex flex-col gap-2 rounded-md border border-line bg-surface p-2.5 text-xs shadow-xs">
                <div className="flex items-center gap-2">
                  <img
                    src={AVATARS[idx % AVATARS.length]}
                    alt=""
                    width={24}
                    height={24}
                    aria-hidden="true"
                    className="size-6 shrink-0 rounded-full border border-line object-cover"
                  />
                  <span className="truncate font-semibold text-fg">{stage.deal.title}</span>
                </div>
                <span className="truncate text-[11px] text-muted">{stage.deal.party}</span>
                <div className="flex items-center justify-between gap-1 pt-0.5">
                  <span className="num text-xs font-semibold text-fg">{stage.deal.amount}</span>
                  {stage.tone === 'ok' ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-ok-soft px-2 py-0.5 text-[10px] font-semibold text-ok">
                      <Check className="size-3" strokeWidth={2.5} aria-hidden="true" />
                      {stage.deal.tag}
                    </span>
                  ) : (
                    <span className="num text-[11px] text-muted">{stage.deal.tag}</span>
                  )}
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
                  <div
                    className={`h-full rounded-full ${stage.tone === 'ok' ? 'bg-ok' : stage.tone === 'warn' ? 'bg-warn' : 'bg-accent'}`}
                    style={{ width: `${STAGE_PROGRESS[idx] ?? 100}%` }}
                  />
                </div>
              </div>
            </li>
          ))}
        </ul>

        {/* Animated CRM -> Finance sync strip */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line bg-bg px-3 py-2 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-fg">
            <UsersRound className="size-3.5 text-accent-ink" aria-hidden="true" />
            {f.syncFrom}
          </span>
          <div className="relative flex h-4 w-16 items-center justify-center" aria-hidden="true">
            <div className="h-0.5 w-full rounded-full bg-line" />
            <div className="engage-flow-dot absolute inset-0 flex items-center">
              <span className="size-2 rounded-full bg-ok" />
            </div>
            <ArrowRight className="absolute right-0 size-3.5 text-ok" />
          </div>
          <span className="inline-flex items-center gap-1.5 font-medium text-fg">
            <Landmark className="size-3.5 text-ok" aria-hidden="true" />
            {f.syncTo}
          </span>
        </div>
      </div>
    </WindowChrome>
  );
}

// 3. Booking: compact visual calendar + time slots paired with two-way Google Calendar sync & confirmation card.
export function BookingVisual({ copy }: Props) {
  const f = copy.fragments.booking;
  return (
    <WindowChrome title={f.title} subtitle={f.timezone} badge={f.badge} badgeTone="ok" ariaLabel={f.label}>
      <div className="grid gap-3 sm:grid-cols-2">
        {/* Mini visual calendar + slot pills */}
        <div className="flex flex-col gap-3 rounded-lg border border-line bg-bg p-3 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-fg">{f.monthLabel}</span>
            <span className="inline-flex items-center gap-1 text-[11px] text-muted">
              <Clock className="size-3" aria-hidden="true" />
              {f.duration}
            </span>
          </div>
          <div className="grid grid-cols-7 gap-1 text-center text-[11px]">
            {f.weekdays.map((day) => (
              <span key={day} className="font-medium text-muted">
                {day}
              </span>
            ))}
            {BOOKING_DAYS.map((d) => (
              <span
                key={d.num}
                className={`num flex size-7 items-center justify-center rounded-md text-xs ${
                  d.selected
                    ? 'bg-accent font-semibold text-accent-fg'
                    : d.open
                      ? 'bg-surface font-medium text-fg'
                      : 'text-muted'
                }`}
              >
                {d.num}
              </span>
            ))}
          </div>
          <div className="grid grid-cols-2 gap-1.5 pt-1">
            {BOOKING_SLOTS.map((slot, i) => (
              <span
                key={slot}
                className={`num rounded-md border px-2 py-1.5 text-center text-xs font-medium ${
                  i === 1 ? 'border-accent bg-accent text-accent-fg' : 'border-line bg-surface text-fg'
                }`}
              >
                {slot}
              </span>
            ))}
          </div>
        </div>

        {/* Two-way Google Calendar sync + confirmed booking */}
        <div className="flex flex-col justify-between gap-3 rounded-lg border border-line bg-bg p-3 text-xs">
          <div className="rounded-md border border-line bg-surface p-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2 font-semibold text-fg">
                <span className="relative flex size-2.5 items-center justify-center" aria-hidden="true">
                  <span className="engage-pulse-ring absolute inset-0 rounded-full bg-ok" />
                  <span className="relative size-2 rounded-full bg-ok" />
                </span>
                {f.syncTitle}
              </span>
              <Chip tone="ok">{f.syncStatus}</Chip>
            </div>
            <div className="mt-2.5 flex items-center justify-between gap-2 text-[11px] text-muted">
              <span>Google Calendar</span>
              <div className="relative flex h-4 w-14 items-center justify-center" aria-hidden="true">
                <div className="h-0.5 w-full rounded-full bg-line" />
                <div className="engage-flow-dot absolute inset-0 flex items-center">
                  <span className="size-2 rounded-full bg-accent" />
                </div>
              </div>
              <span>Ludy CRM</span>
            </div>
          </div>

          <div className="rounded-md border border-ok bg-ok-soft p-3">
            <div className="flex items-center gap-2.5">
              <img
                src={AVATARS[0]}
                alt=""
                width={32}
                height={32}
                aria-hidden="true"
                className="size-8 shrink-0 rounded-full border border-line object-cover"
              />
              <div className="min-w-0 flex-1">
                <span className="block truncate font-semibold text-fg">{f.confirmedParty}</span>
                <span className="num block text-[11px] text-ok">{f.confirmedTime}</span>
              </div>
              <CalendarCheck2 className="size-4 shrink-0 text-ok" aria-hidden="true" />
            </div>
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              {f.reminders.map((rem) => (
                <span
                  key={rem}
                  className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2 py-0.5 text-[11px] font-medium text-fg"
                >
                  <Bell className="size-3 text-accent-ink" aria-hidden="true" />
                  {rem}
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>
    </WindowChrome>
  );
}

// 4. Marketing: 5-day calendar strip, animated 3-step approval flow, and Ads spend sparkline card.
export function PostsVisual({ dict, copy }: Props) {
  const f = copy.fragments.posts;
  return (
    <WindowChrome title={f.title} subtitle={dict.shell.org} badge={f.badge} badgeTone="accent" ariaLabel={f.label}>
      <div className="flex flex-col gap-3">
        {/* 5-day week strip + MiniBarStrip */}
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
                <span className="mt-0.5 block truncate text-[10px] text-muted">{d.channel}</span>
              </li>
            ))}
          </ul>
        </div>

        {/* Animated 3-step approval pipeline */}
        <div className="grid items-center gap-2 rounded-lg border border-line bg-bg p-3 text-xs sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto_minmax(0,1fr)]">
          <div className="flex items-center gap-2 rounded-md border border-dashed border-accent bg-surface px-2.5 py-2">
            <Sparkles className="size-3.5 shrink-0 text-accent-ink" aria-hidden="true" />
            <span className="truncate font-medium text-fg">{f.steps[0]}</span>
          </div>
          <div className="hidden items-center justify-center sm:flex" aria-hidden="true">
            <div className="relative flex h-4 w-8 items-center">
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
            <span className="truncate font-medium text-fg">{f.steps[1]}</span>
          </div>
          <div className="hidden items-center justify-center sm:flex" aria-hidden="true">
            <div className="relative flex h-4 w-8 items-center">
              <div className="h-0.5 w-full bg-line" />
              <div className="engage-flow-dot absolute inset-0 flex items-center">
                <span className="size-1.5 rounded-full bg-ok" />
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 rounded-md border border-ok bg-ok-soft px-2.5 py-2">
            <Check className="size-3.5 shrink-0 text-ok" strokeWidth={2.5} aria-hidden="true" />
            <span className="truncate font-semibold text-ok">{f.steps[2]}</span>
          </div>
        </div>

        {/* Ads spend mini card */}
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

// 5. Email Marketing: verified sender card, [QC] campaign preview, 3-step AI-draft/approval strip, and signup form + delivery cards.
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
        {/* Campaign subject preview with locked [QC] compliance badge */}
        <div className="rounded-lg border border-line bg-bg p-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <Mail className="size-4 shrink-0 text-accent-ink" aria-hidden="true" />
            <span className="rounded-sm bg-accent-soft px-1.5 py-0.5 font-mono text-[11px] font-semibold text-accent-ink">
              {f.subjectTag}
            </span>
            <span className="min-w-0 flex-1 truncate font-semibold text-fg">{f.subjectLine}</span>
          </div>
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <Chip tone="accent">{f.audienceChip}</Chip>
            <span className="inline-flex items-center gap-1 rounded-full border border-line bg-surface px-2 py-0.5 text-[11px] font-medium text-muted">
              <ShieldCheck className="size-3 text-ok" aria-hidden="true" />
              {f.complianceChip}
            </span>
          </div>
        </div>

        {/* 3-step human approval pipeline */}
        <div className="grid items-center gap-2 rounded-lg border border-line bg-bg p-3 text-xs sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto_minmax(0,1fr)]">
          <div className="flex items-center gap-2 rounded-md border border-dashed border-accent bg-surface px-2.5 py-2">
            <Sparkles className="size-3.5 shrink-0 text-accent-ink" aria-hidden="true" />
            <span className="truncate font-medium text-fg">{f.steps[0]}</span>
          </div>
          <div className="hidden items-center justify-center sm:flex" aria-hidden="true">
            <div className="relative flex h-4 w-8 items-center">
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
            <span className="truncate font-medium text-fg">{f.steps[1]}</span>
          </div>
          <div className="hidden items-center justify-center sm:flex" aria-hidden="true">
            <div className="relative flex h-4 w-8 items-center">
              <div className="h-0.5 w-full bg-line" />
              <div className="engage-flow-dot absolute inset-0 flex items-center">
                <span className="size-1.5 rounded-full bg-ok" />
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5 rounded-md border border-ok bg-ok-soft px-2.5 py-2">
            <Check className="size-3.5 shrink-0 text-ok" strokeWidth={2.5} aria-hidden="true" />
            <span className="truncate font-semibold text-ok">{f.steps[2]}</span>
          </div>
        </div>

        {/* Hosted signup form growth + delivery metric */}
        <div className="grid gap-2.5 sm:grid-cols-2">
          <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-bg px-3 py-2.5 text-xs">
            <div className="min-w-0">
              <span className="block truncate font-semibold text-fg">{f.formTitle}</span>
              <span className="num block truncate text-[11px] text-muted">{f.formMeta}</span>
            </div>
            <MiniBarStrip values={[5, 8, 7, 11, 14]} tone="accent" />
          </div>
          <div className="flex items-center justify-between gap-2 rounded-lg border border-line bg-bg px-3 py-2.5 text-xs">
            <div className="min-w-0">
              <span className="block truncate text-[11px] text-muted">{f.deliveryTitle}</span>
              <span className="num text-base font-semibold text-ok">{f.deliveryValue}</span>
              <span className="block truncate text-[11px] text-muted">{f.deliveryNote}</span>
            </div>
            <MiniSparkline values={[96, 97, 98, 98.5, 99, 99.4]} tone="ok" />
          </div>
        </div>
      </div>
    </WindowChrome>
  );
}

// 6. Reports: KPI strip + DualBarTrendChart + FunnelChart + DonutChart (pure data-viz, zero plain tables).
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
