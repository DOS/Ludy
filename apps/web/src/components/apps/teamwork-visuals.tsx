// SPDX-License-Identifier: AGPL-3.0-only
import {
  BookOpen,
  Check,
  Clock,
  FileCheck2,
  Globe,
  Link2,
  Lock,
  Mic,
  Search,
  ShieldCheck,
  Smartphone,
  Sparkles,
  Target,
  TriangleAlert,
  WifiOff,
} from 'lucide-react';
import type { TeamworkCopy } from '../../content/teamwork-vi';
import type { Dictionary } from '../../content/vi';
import { NotesList, TodoList } from '../landing/notes-fragments';
import { Chip } from '../landing/ui';
import { BurndownChart, KpiStrip, VerticalBarChart, WindowChrome } from './product-charts';

// Pure Server Component visuals for the Ludy Teamwork page (/cong-tac and /en/teamwork).
// Panel titles stay plain elements (no h1..h6) so the document heading outline stays strictly section titles and groups.
type Props = { dict: Dictionary; copy: TeamworkCopy };

function FauxButton({ children, primary = false }: { children: string; primary?: boolean }) {
  return (
    <span
      className={`inline-flex h-9 items-center justify-center rounded-md border px-3 text-sm font-medium ${primary ? 'border-line-strong/70 bg-surface-2 text-fg' : 'border-line bg-surface text-muted'}`}
      aria-hidden="true"
    >
      {children}
    </span>
  );
}

// Hero: workspace window with Wave 15-34 KPI strip, BurndownChart, team workload with avatars, NotesList and project pulse.
export function TeamworkHero({ dict, copy }: Props) {
  const isVi = dict.lang === 'vi';
  const h = copy.fragments.hero;
  const workload = isVi
    ? [
        { name: 'Chị Lan', avatar: '/avatars/lan.webp', done: 9, total: 10, pct: 90, tone: 'bg-ok' },
        { name: 'Anh Minh', avatar: '/avatars/minh.webp', done: 6, total: 8, pct: 75, tone: 'bg-accent' },
        { name: 'Anh Tuấn', avatar: '/avatars/tuan.webp', done: 4, total: 6, pct: 67, tone: 'bg-brand-spark' },
      ]
    : [
        { name: 'Lan', avatar: '/avatars/lan.webp', done: 9, total: 10, pct: 90, tone: 'bg-ok' },
        { name: 'Minh', avatar: '/avatars/minh.webp', done: 6, total: 8, pct: 75, tone: 'bg-accent' },
        { name: 'Tuan', avatar: '/avatars/tuan.webp', done: 4, total: 6, pct: 67, tone: 'bg-brand-spark' },
      ];

  return (
    <WindowChrome
      title={`${dict.shell.org} · ${copy.appName}`}
      subtitle={h.subtitle}
      badge={copy.fragments.sample}
      ariaLabel={copy.fragments.screenLabel}
    >
      <ul className="mb-4 flex flex-wrap gap-1.5 border-b border-line pb-3 text-xs" aria-hidden="true">
        {copy.fragments.menuItems.map((item, i) => (
          <li
            key={item}
            className={`rounded-md px-2.5 py-1.5 font-medium ${i === copy.fragments.activeMenuItem ? 'bg-accent-soft text-accent-ink' : 'bg-surface-2 text-muted'}`}
          >
            {item}
          </li>
        ))}
      </ul>

      <div className="mb-4">
        <KpiStrip items={h.kpis} />
      </div>

      <div className="mb-4 grid gap-4 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
        <BurndownChart
          title={h.burndownTitle}
          ariaLabel={h.burndownAria}
          idealLabel={h.idealLabel}
          actualLabel={h.actualLabel}
          labels={h.days}
          ideal={[24, 18, 12, 6, 0]}
          actual={[24, 19, 13, 7, 3]}
        />
        <div className="min-w-0 rounded-lg border border-line bg-bg p-3.5">
          <div className="text-xs font-semibold text-fg">{h.workloadTitle}</div>
          <ul className="mt-3 flex flex-col gap-3">
            {workload.map((m) => (
              <li key={m.name} className="flex items-center gap-2.5 text-xs">
                <img
                  src={m.avatar}
                  alt=""
                  width={28}
                  height={28}
                  aria-hidden="true"
                  className="size-7 shrink-0 rounded-full border border-line object-cover"
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="truncate font-medium text-fg">{m.name}</span>
                    <span className="num shrink-0 text-[11px] text-muted">
                      {m.done}/{m.total}
                    </span>
                  </div>
                  <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
                    <div className={`h-full rounded-full ${m.tone}`} style={{ width: `${m.pct}%` }} />
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
        <NotesList notes={dict.modules.notes} />
        <div className="flex min-w-0 flex-col gap-3 rounded-md border border-line bg-bg p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
            <span className="text-sm font-semibold text-fg">{h.pulseTitle}</span>
            <Chip tone="accent" wrap>
              <Sparkles className="size-3 shrink-0" aria-hidden="true" />
              {h.aiNote}
            </Chip>
          </div>
          <ul className="flex flex-col gap-2.5 text-xs">
            {h.pulseItems.map((item) => (
              <li key={item.name} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface px-3 py-2.5">
                <div className="min-w-0">
                  <div className="font-semibold text-fg">{item.name}</div>
                  <div className="mt-0.5 text-muted">{item.client}</div>
                </div>
                <Chip tone={item.tone} wrap>
                  {item.status}
                </Chip>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </WindowChrome>
  );
}

// Group 1: Projects, private My Work (TodoList), zero-login Client Portal, Public Multi-Page Wiki & Org Onboarding SOP packs.
export function ProjectsPortalWikiVisual({ dict, copy }: Props) {
  const f = copy.fragments.portalWiki;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <span className="sr-only">{copy.fragments.sample}</span>
      <figure aria-label={f.portalLabel} className="min-w-0 rounded-md border border-line bg-bg">
        <figcaption className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <span className="block text-sm font-semibold text-fg">{f.portalTitle}</span>
            <span className="block text-xs text-muted">{f.client}</span>
          </div>
          <Chip tone="ok" wrap>
            <Globe className="size-3 shrink-0" aria-hidden="true" />
            {f.portalBadge}
          </Chip>
        </figcaption>
        <div className="flex flex-col gap-3 px-4 py-3 text-xs">
          <ul className="flex flex-col gap-2">
            {f.milestones.map((m) => (
              <li key={m.title} className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line bg-surface px-3 py-2">
                <span className="min-w-0 font-medium text-fg">{m.title}</span>
                <div className="flex items-center gap-2">
                  <span className="num text-muted">{m.due}</span>
                  <Chip tone={m.tone}>{m.status}</Chip>
                </div>
              </li>
            ))}
          </ul>
          <div className="rounded-sm border border-line bg-surface px-3 py-2.5">
            <div className="flex items-center gap-1.5 font-semibold text-fg">
              <BookOpen className="size-3.5 shrink-0 text-accent-ink" aria-hidden="true" />
              <span>{f.wikiTitle}</span>
            </div>
            <ul className="mt-2 flex flex-wrap gap-1.5">
              {f.wikiPages.map((page) => (
                <li key={page} className="rounded-sm border border-line bg-bg px-2 py-1 text-muted">
                  {page}
                </li>
              ))}
            </ul>
          </div>
        </div>
      </figure>

      <figure aria-label={f.sopLabel} className="min-w-0 rounded-md border border-line bg-bg px-4 py-3">
        <figcaption className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-sm font-semibold text-fg">{f.sopTitle}</span>
          <Chip tone="accent" wrap>
            <Check className="size-3 shrink-0" strokeWidth={3} aria-hidden="true" />
            {f.sopBadge}
          </Chip>
        </figcaption>
        <ul className="mt-3 flex flex-col divide-y divide-line text-xs">
          {f.sopItems.map((item) => (
            <li key={item.title} className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
              <span className="flex min-w-0 items-center gap-2 font-medium text-fg">
                <span
                  className={`inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border ${item.done ? 'border-ok bg-ok text-bg' : 'border-line-strong/70 bg-surface'}`}
                  aria-hidden="true"
                >
                  {item.done ? <Check className="size-3" strokeWidth={3} /> : null}
                </span>
                <span className="min-w-0">{item.title}</span>
              </span>
              <span className="num shrink-0 text-muted">{item.reads}</span>
            </li>
          ))}
        </ul>
      </figure>

      <TodoList notes={dict.modules.notes} />
    </div>
  );
}

// Group 2: Scope Creep Change Orders and 1-Click eSign Contract Addendum & Handover Acceptance PDFs.
export function ChangeOrderEsignVisual({ copy }: Props) {
  const f = copy.fragments.changeOrder;
  return (
    <figure aria-label={f.label} className="min-w-0 rounded-md border border-line bg-bg">
      <figcaption className="flex flex-wrap items-start justify-between gap-2 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <span className="sr-only">{copy.fragments.sample}: </span>
          <div className="flex flex-wrap items-center gap-2">
            <Chip tone="accent">{f.code}</Chip>
            <span className="text-sm font-semibold text-fg">{f.title}</span>
          </div>
          <span className="mt-1 block text-xs text-muted">{f.client}</span>
        </div>
        <Chip tone="warn" wrap>
          {f.statusBadge}
        </Chip>
      </figcaption>

      <div className="flex flex-col gap-3 px-4 py-3 text-xs">
        <dl className="grid gap-2 sm:grid-cols-2">
          <div className="min-w-0 rounded-sm border border-line bg-surface px-3 py-2">
            <dt className="text-muted">{f.deltaLabel}</dt>
            <dd className="num mt-0.5 text-sm font-semibold text-fg">{f.deltaValue}</dd>
          </div>
          <div className="min-w-0 rounded-sm border border-line bg-surface px-3 py-2">
            <dt className="text-muted">{f.shiftLabel}</dt>
            <dd className="num mt-0.5 text-sm font-semibold text-fg">{f.shiftValue}</dd>
          </div>
        </dl>

        <ul className="flex flex-col divide-y divide-line rounded-sm border border-line bg-surface px-3 py-2">
          {f.items.map((item) => (
            <li key={item.name} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5 first:pt-0 last:pb-0">
              <span className="min-w-0 text-fg">{item.name}</span>
              <span className="num shrink-0 font-semibold text-fg">{item.amount}</span>
            </li>
          ))}
        </ul>

        <div>
          <div className="flex items-center gap-1.5 font-semibold text-fg">
            <FileCheck2 className="size-3.5 shrink-0 text-accent-ink" aria-hidden="true" />
            <span>{f.esignTitle}</span>
          </div>
          <ul className="mt-2 flex flex-col gap-2">
            {f.docs.map((doc) => (
              <li key={doc.name} className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line bg-surface px-3 py-2">
                <div className="min-w-0">
                  <div className="font-medium text-fg">{doc.name}</div>
                  <div className="mt-0.5 flex items-center gap-1 text-muted">
                    <ShieldCheck className="size-3 shrink-0 text-ok" aria-hidden="true" />
                    <span>{doc.verify}</span>
                  </div>
                </div>
                <Chip tone={doc.tone} wrap>
                  {doc.status}
                </Chip>
              </li>
            ))}
          </ul>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line bg-warn-soft px-3 py-2">
          <div className="flex min-w-0 items-center gap-2 text-warn">
            <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="font-medium">
              {f.todayBadge}: {f.todayText}
            </span>
          </div>
          <FauxButton primary>{f.sendButton}</FauxButton>
        </div>
      </div>
    </figure>
  );
}

// Group 3: Cross-Project Profitability, Client Margin, Team Utilization Hub, Timesheets/Expenses & Company OKRs.
export function ProfitabilityUtilizationVisual({ copy }: Props) {
  const f = copy.fragments.profitability;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <span className="sr-only">{copy.fragments.sample}</span>
      <figure aria-label={f.label} className="min-w-0 rounded-md border border-line bg-bg">
        <figcaption className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
          <span className="text-sm font-semibold text-fg">{f.title}</span>
          <FauxButton>{f.exportButton}</FauxButton>
        </figcaption>
        <div className="flex flex-col gap-3 px-4 py-3 text-xs">
          <ul className="flex flex-col gap-2">
            {f.rows.map((row) => (
              <li key={row.project} className="flex flex-wrap items-center justify-between gap-2 rounded-sm border border-line bg-surface px-3 py-2">
                <div className="min-w-0">
                  <div className="font-semibold text-fg">{row.project}</div>
                  <div className="text-muted">{row.client}</div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="num font-medium text-fg">{row.revenue}</span>
                  <Chip tone={row.tone}>{row.margin}</Chip>
                </div>
              </li>
            ))}
          </ul>
          <div className="flex items-center gap-2 rounded-sm border border-line bg-warn-soft px-3 py-2 text-warn">
            <TriangleAlert className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="font-medium">
              {f.alertBadge}: {f.alertText}
            </span>
          </div>
        </div>
      </figure>

      <VerticalBarChart
        title={f.utilTitle}
        ariaLabel={f.utilAria}
        capValue={85}
        capLabel={f.utilCap}
        unit="%"
        data={f.utilBars}
      />

      <div className="min-w-0 rounded-md border border-line bg-bg px-4 py-3 text-xs">
        <div className="font-semibold text-fg">{f.syncTitle}</div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {f.syncTags.map((tag) => (
            <Chip key={tag} tone="neutral" wrap>
              {tag}
            </Chip>
          ))}
        </div>
        <div className="mt-3 rounded-sm border border-line bg-surface px-3 py-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-1.5 font-medium text-fg">
              <Target className="size-3.5 shrink-0 text-ok" aria-hidden="true" />
              <span>{f.okrLabel}</span>
            </span>
            <span className="num font-semibold text-fg">{f.okrValue}</span>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
            <div className="h-full rounded-full bg-ok" style={{ width: f.okrValue }} />
          </div>
        </div>
      </div>
    </div>
  );
}

// Group 4: Mobile Teamwork (Active Projects Pulse, Start/Stop Timer & Offline Time Queue, SOP Reader & metered 30s catch-up).
export function MobileTeamworkVisual({ copy }: Props) {
  const f = copy.fragments.mobile;
  return (
    <figure aria-label={f.label} className="mx-auto w-full max-w-[380px] min-w-0 rounded-2xl border border-line-strong/70 bg-bg p-4">
      <figcaption className="flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3">
        <span className="sr-only">{copy.fragments.sample}: </span>
        <span className="flex items-center gap-1.5 text-sm font-semibold text-fg">
          <Smartphone className="size-4 shrink-0 text-accent-ink" aria-hidden="true" />
          {f.header}
        </span>
        <Chip tone="accent">{f.pulseBadge}</Chip>
      </figcaption>

      <div className="mt-3 flex flex-col gap-3 text-xs">
        <ul className="flex flex-col gap-2">
          {f.pulseItems.map((item) => (
            <li key={item.title} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface px-3 py-2">
              <span className="min-w-0 font-medium text-fg">{item.title}</span>
              <Chip tone={item.tone} wrap>
                {item.meta}
              </Chip>
            </li>
          ))}
        </ul>

        <div className="rounded-md border border-line bg-surface p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-semibold text-fg">
              <Clock className="size-3.5 shrink-0 text-accent-ink" aria-hidden="true" />
              {f.timerTitle}
            </span>
            <Chip tone="warn" wrap>
              <WifiOff className="size-3 shrink-0" aria-hidden="true" />
              {f.offlineBadge}
            </Chip>
          </div>
          <div className="mt-1.5 text-muted">{f.timerTask}</div>
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
            <span className="num text-lg font-semibold text-fg">{f.timerElapsed}</span>
            <FauxButton primary>{f.timerButton}</FauxButton>
          </div>
          <div className="mt-2 border-t border-line pt-2 text-muted">{f.queueNote}</div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-surface px-3 py-2.5">
          <span className="flex min-w-0 items-center gap-1.5 font-medium text-fg">
            <BookOpen className="size-3.5 shrink-0 text-ok" aria-hidden="true" />
            <span className="min-w-0">{f.sopTitle}</span>
          </span>
          <Chip tone="ok">
            <Check className="size-3 shrink-0" strokeWidth={3} aria-hidden="true" />
            {f.sopConfirm}
          </Chip>
        </div>

        <div className="rounded-md border border-dashed border-accent/60 bg-surface p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 font-semibold text-fg">
              <Sparkles className="size-3.5 shrink-0 text-accent-ink" aria-hidden="true" />
              {f.catchupTitle}
            </span>
            <Chip tone="accent">{f.catchupBadge}</Chip>
          </div>
          <ul className="mt-2 flex list-disc flex-col gap-1 pl-4 text-muted">
            {f.catchupPoints.map((pt) => (
              <li key={pt}>{pt}</li>
            ))}
          </ul>
        </div>
      </div>
    </figure>
  );
}

// Group 5: Record-linked Markdown Notes with Ctrl K search and Consent-First Meetings with private AI draft & A4 minutes.
export function NotesMeetingsVisual({ copy }: Props) {
  const f = copy.fragments.notesMeetings;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <span className="sr-only">{copy.fragments.sample}</span>
      <figure aria-label={f.noteLabel} className="min-w-0 rounded-md border border-line bg-bg">
        <figcaption className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <span className="min-w-0 text-sm font-semibold text-fg">{f.noteTitle}</span>
          <div className="flex items-center gap-1.5">
            <Chip tone="accent">
              <Lock className="size-3 shrink-0" aria-hidden="true" />
              {f.notePrivate}
            </Chip>
            <Chip tone="ok">
              <Check className="size-3 shrink-0" strokeWidth={3} aria-hidden="true" />
              {f.noteSaved}
            </Chip>
          </div>
        </figcaption>
        <div className="flex flex-col gap-2.5 px-4 py-3 text-xs">
          <ul className="flex flex-col gap-1.5">
            {f.noteChecks.map((check) => (
              <li key={check.text} className="flex items-start gap-2">
                <span
                  className={`mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border ${check.done ? 'border-ok bg-ok text-bg' : 'border-line-strong/70 bg-surface'}`}
                  aria-hidden="true"
                >
                  {check.done ? <Check className="size-3" strokeWidth={3} /> : null}
                </span>
                <span className={check.done ? 'text-muted line-through' : 'text-fg'}>{check.text}</span>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5 text-muted">
            <span className="flex items-center gap-1.5">
              <Link2 className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{f.noteLinked}</span>
            </span>
            <span className="flex items-center gap-1.5 rounded-sm border border-line bg-surface px-2 py-1 text-fg">
              <Search className="size-3 shrink-0 text-muted" aria-hidden="true" />
              <span>{f.searchQuery}</span>
            </span>
          </div>
          <div className="rounded-sm bg-accent-soft px-2.5 py-1.5 font-medium text-accent-ink">{f.searchResult}</div>
        </div>
      </figure>

      <figure aria-label={f.meetingLabel} className="min-w-0 rounded-md border border-line bg-bg">
        <figcaption className="border-b border-line px-4 py-3">
          <span className="block text-sm font-semibold text-fg">{f.meetingTitle}</span>
          <span className="num mt-0.5 block text-xs text-muted">{f.meetingWhen}</span>
          <div className="mt-2 flex flex-wrap gap-1.5">
            <Chip tone="ok" wrap>
              <Mic className="size-3 shrink-0" aria-hidden="true" />
              {f.consentBadge}
            </Chip>
            <Chip tone="neutral" wrap>
              {f.retentionBadge}
            </Chip>
          </div>
        </figcaption>
        <div className="flex flex-col gap-3 px-4 py-3 text-xs">
          <div className="rounded-md border border-dashed border-accent/60 bg-surface p-3">
            <Chip tone="accent" wrap>
              <Sparkles className="size-3 shrink-0" aria-hidden="true" />
              {f.draftBadge}
            </Chip>
            <ul className="mt-2 flex list-disc flex-col gap-1 pl-4 text-muted">
              {f.summaryPoints.map((pt) => (
                <li key={pt}>{pt}</li>
              ))}
            </ul>
          </div>
          <ul className="flex flex-col divide-y divide-line">
            {f.actions.map((action) => (
              <li key={action.text} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5 first:pt-0 last:pb-0">
                <span className="min-w-0 font-medium text-fg">{action.text}</span>
                <span className="num text-muted">{action.who}</span>
              </li>
            ))}
          </ul>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-2.5 text-xs text-muted">
          <span className="flex items-center gap-1.5">
            <Link2 className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{f.meetingLinked}</span>
          </span>
          <div className="flex flex-wrap gap-2">
            <FauxButton>{f.minutesButton}</FauxButton>
            <FauxButton primary>{f.publishButton}</FauxButton>
          </div>
        </div>
      </figure>
    </div>
  );
}
