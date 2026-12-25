// SPDX-License-Identifier: AGPL-3.0-only
// Visual-first Server Component illustrations for the 3 Ludy CRM feature groups (/crm).
// Zero client JS; uses opaque semantic theme tokens and GPU-only CSS micro-motion.
import { ArrowRight, Bell, CalendarCheck2, Check, Clock, Landmark, Sparkles, UsersRound } from 'lucide-react';
import type { CrmCopy } from '../../content/crm-vi';
import type { Dictionary } from '../../content/vi';
import { Chip } from '../landing/ui';
import { MiniSparkline, WindowChrome } from './product-charts';

type Props = { dict: Dictionary; copy: CrmCopy };

const AVATARS = ['/avatars/lan.webp', '/avatars/minh.webp', '/avatars/tuan.webp'] as const;
const LEGEND_DOTS = ['bg-line-strong', 'bg-accent', 'bg-warn', 'bg-ok'] as const;
const BOARD_SEGMENT_MILLIONS = [18, 120, 480, 96] as const;
const BOARD_SEGMENT_TOTAL = BOARD_SEGMENT_MILLIONS.reduce((sum, value) => sum + value, 0);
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
        <div className="rounded-lg border border-line bg-bg p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <span className="block text-xs text-muted">{f.barLabel}</span>
              <span className="num text-base font-semibold text-fg">{f.totalValue}</span>
            </div>
            <MiniSparkline values={[28, 36, 33, 45, 52, 64]} tone="ok" />
          </div>
          <div className="mt-2.5 flex h-2.5 w-full overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
            {BOARD_SEGMENT_MILLIONS.map((value, i) => (
              <div
                key={f.legend[i] ?? i}
                className={`h-full ${LEGEND_DOTS[i] ?? 'bg-line-strong'}`}
                style={{ width: `${(value / BOARD_SEGMENT_TOTAL) * 100}%` }}
              />
            ))}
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

        <ul className="grid gap-2.5 sm:grid-cols-3">
          {f.stages.map((stage, idx) => (
            <li
              key={stage.name}
              className={`flex min-w-0 flex-col gap-2 rounded-lg border border-line bg-bg p-2.5 ${
                idx === 1 ? 'engage-deal-glide border-accent' : ''
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-0.5">
                <span className="inline-flex min-w-0 items-center gap-1.5 text-xs leading-snug font-semibold text-fg">
                  <span
                    className={`size-2 shrink-0 rounded-full ${
                      stage.tone === 'ok' ? 'bg-ok' : stage.tone === 'warn' ? 'bg-warn' : 'bg-accent'
                    }`}
                    aria-hidden="true"
                  />
                  <span className="break-words">{stage.name}</span>
                </span>
                <span className="num shrink-0 text-[11px] font-semibold text-muted">{stage.sum}</span>
              </div>
              <div className="flex flex-1 flex-col justify-between gap-2 rounded-md border border-line bg-surface p-2.5 text-xs shadow-xs">
                <div className="flex flex-col gap-1.5">
                  <div className="flex items-start gap-2">
                    <img
                      src={AVATARS[idx % AVATARS.length]}
                      alt=""
                      width={24}
                      height={24}
                      aria-hidden="true"
                      className="mt-0.5 size-6 shrink-0 rounded-full border border-line object-cover"
                    />
                    <span className="min-w-0 leading-snug break-words font-semibold text-fg">{stage.deal.title}</span>
                  </div>
                  <span className="leading-snug break-words text-[11px] text-muted">{stage.deal.party}</span>
                </div>
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center justify-between gap-1 pt-0.5">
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
              </div>
            </li>
          ))}
        </ul>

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

export function BookingVisual({ copy }: Props) {
  const f = copy.fragments.booking;
  return (
    <WindowChrome title={f.title} subtitle={f.timezone} badge={f.badge} badgeTone="ok" ariaLabel={f.label}>
      <div className="grid gap-3 sm:grid-cols-2">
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
