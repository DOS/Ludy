// SPDX-License-Identifier: AGPL-3.0-only
import { Check, Link2, Lock, Mic, Pin, Search, Sparkles, Users } from 'lucide-react';
import type { TeamworkCopy } from '../../content/teamwork-vi';
import type { Dictionary } from '../../content/vi';
import { NotesList, TodoList } from '../landing/notes-fragments';
import { Chip } from '../landing/ui';
import { BurndownChart, WindowChrome } from './product-charts';

// The pieces of Ludy Cộng tác the page draws, in HTML with the home page's sample company: each is something the
// product shows today. Panel titles are not headings, so the page's outline stays the section titles and feature groups.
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

// An open note as the Notes screen draws it: the write and preview tabs, the Markdown as it renders, its tags and the
// record it is attached to.
function NotePreview({ copy }: { copy: TeamworkCopy }) {
  const f = copy.fragments.note;
  return (
    <figure aria-label={f.label} className="flex min-w-0 flex-col rounded-md border border-line bg-bg">
      <figcaption className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2.5">
        <span className="min-w-0 text-sm font-semibold">{f.title}</span>
        <Chip tone="ok">
          <Check className="size-3" strokeWidth={3} aria-hidden="true" />
          {f.saved}
        </Chip>
      </figcaption>
      <div className="flex gap-4 border-b border-line px-3 pt-2 text-xs" aria-hidden="true">
        {f.tabs.map((tab, i) => (
          <span key={tab} className={`border-b-2 pb-1.5 ${i === f.current ? 'border-accent font-semibold text-fg' : 'border-transparent text-subtle'}`}>
            {tab}
          </span>
        ))}
      </div>
      <div className="flex flex-1 flex-col gap-3 px-3 py-3 text-[13px]">
        <p className="font-display text-base font-semibold">{f.heading}</p>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-muted">
          {f.bullets.map((bullet) => (
            <li key={bullet}>{bullet}</li>
          ))}
        </ul>
        <ul className="flex flex-col gap-1.5">
          {f.checks.map((check) => (
            <li key={check.text} className="flex items-start gap-2">
              <span
                className={`mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border ${check.done ? 'border-ok bg-ok text-bg' : 'border-line-strong/70 bg-surface'}`}
                aria-hidden="true"
              >
                {check.done ? <Check className="size-3" strokeWidth={3} /> : null}
              </span>
              <span className={check.done ? 'text-subtle line-through' : ''}>{check.text}</span>
            </li>
          ))}
        </ul>
        <p className="text-accent-ink underline">{f.linkText}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-line px-3 py-2.5 text-xs text-subtle">
        <Link2 className="size-3.5 shrink-0" aria-hidden="true" />
        <span>
          {f.attachedLabel}: <span className="text-muted">{f.attached}</span>
        </span>
        {f.tags.map((tag) => (
          <span key={tag} className="rounded-sm border border-line px-1.5 py-0.5 text-[11px] text-muted">
            {tag}
          </span>
        ))}
      </div>
    </figure>
  );
}

// The hero: polished window with project burndown SVG chart, member workload bars with avatars, and the Notes screen.
export function TeamworkHero({ dict, copy }: Props) {
  const isVi = dict.lang === 'vi';
  const workload = isVi
    ? [
        { name: 'Chị Lan', role: 'Kế toán trưởng', avatar: '/avatars/lan.webp', done: 9, total: 10, pct: 90, tone: 'bg-ok' },
        { name: 'Anh Minh', role: 'Marketing', avatar: '/avatars/minh.webp', done: 6, total: 8, pct: 75, tone: 'bg-accent' },
        { name: 'Anh Tuấn', role: 'Giám đốc', avatar: '/avatars/tuan.webp', done: 4, total: 6, pct: 67, tone: 'bg-brand-spark' },
      ]
    : [
        { name: 'Lan', role: 'Chief Accountant', avatar: '/avatars/lan.webp', done: 9, total: 10, pct: 90, tone: 'bg-ok' },
        { name: 'Minh', role: 'Marketing', avatar: '/avatars/minh.webp', done: 6, total: 8, pct: 75, tone: 'bg-accent' },
        { name: 'Tuan', role: 'Director', avatar: '/avatars/tuan.webp', done: 4, total: 6, pct: 67, tone: 'bg-brand-spark' },
      ];

  return (
    <WindowChrome
      title={`${dict.shell.org} · ${copy.appName}`}
      subtitle={isVi ? 'Tiến độ tuần 42 · T10/2026' : 'Week 42 progress · Oct 2026'}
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
      <div className="mb-4 grid gap-4 lg:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)]">
        <BurndownChart
          title={isVi ? 'Tiến độ đầu việc nhóm (việc còn lại)' : 'Team task burndown (remaining tasks)'}
          ariaLabel={isVi ? 'Biểu đồ đường tiến độ hoàn thành đầu việc của nhóm từ thứ 2 đến thứ 6' : 'Team task burndown chart from Monday to Friday'}
          idealLabel={isVi ? 'Kế hoạch' : 'Planned'}
          actualLabel={isVi ? 'Thực tế' : 'Actual'}
          labels={isVi ? ['T2', 'T3', 'T4', 'T5', 'T6'] : ['Mon', 'Tue', 'Wed', 'Thu', 'Fri']}
          ideal={[24, 18, 12, 6, 0]}
          actual={[24, 19, 13, 7, 3]}
        />
        <div className="min-w-0 rounded-lg border border-line bg-bg p-3.5">
          <div className="text-xs font-semibold text-fg">{isVi ? 'Khối lượng công việc theo thành viên' : 'Workload by team member'}</div>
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
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <NotesList notes={dict.modules.notes} />
        <NotePreview copy={copy} />
      </div>
    </WindowChrome>
  );
}

// My work and Team tasks: color-coded Kanban board with avatars, personal to-dos by due day, handing one over to a position, and the data download panel.
export function MyWorkVisual({ dict, copy }: Props) {
  const f = copy.fragments.handover;
  const d = copy.fragments.data;
  const isVi = dict.lang === 'vi';
  const kanban = isVi
    ? [
        { col: 'Cần làm', tone: 'neutral' as const, card: 'Bổ sung mã CQT phiếu Tân Hồng', due: '21/10', avatar: '/avatars/lan.webp' },
        { col: 'Đang làm', tone: 'accent' as const, card: 'Đối chiếu công nợ Phú Thịnh', due: '20/10', avatar: '/avatars/minh.webp' },
        { col: 'Đã xong', tone: 'ok' as const, card: 'Xuất sổ nhật ký tháng 9', due: '15/10', avatar: '/avatars/tuan.webp' },
      ]
    : [
        { col: 'To do', tone: 'neutral' as const, card: 'Add authority code for Tan Hong slip', due: '21/10', avatar: '/avatars/lan.webp' },
        { col: 'In progress', tone: 'accent' as const, card: 'Reconcile Phu Thinh payable', due: '20/10', avatar: '/avatars/minh.webp' },
        { col: 'Done', tone: 'ok' as const, card: 'Export September general journal', due: '15/10', avatar: '/avatars/tuan.webp' },
      ];
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <span className="sr-only">{copy.fragments.sample}</span>
      <figure aria-label={isVi ? 'Bảng Kanban việc nhóm theo trạng thái' : 'Team tasks Kanban board by status'} className="rounded-md border border-line bg-bg p-3.5">
        <div className="mb-2.5 text-xs font-semibold text-fg">{isVi ? 'Bảng Kanban việc nhóm' : 'Team Kanban board'}</div>
        <ul className="grid gap-2.5 sm:grid-cols-3">
          {kanban.map((item) => (
            <li key={item.col} className="flex min-w-0 flex-col gap-2 rounded-md border border-line bg-surface p-2.5 text-xs">
              <div className="flex items-center justify-between gap-1">
                <Chip tone={item.tone}>{item.col}</Chip>
                <span className="num text-[11px] text-muted">{item.due}</span>
              </div>
              <p className="font-medium text-fg">{item.card}</p>
              <div className="mt-auto flex items-center justify-end pt-1">
                <img src={item.avatar} alt="" width={20} height={20} aria-hidden="true" className="size-5 rounded-full border border-line object-cover" />
              </div>
            </li>
          ))}
        </ul>
      </figure>
      <TodoList notes={dict.modules.notes} />
      <figure className="rounded-md border border-line bg-bg p-4 text-sm">
        <figcaption className="font-semibold">{f.title}</figcaption>
        <p className="mt-2 text-xs text-muted">{f.hint}</p>
        <dl className="mt-3 flex flex-col gap-2.5 text-[13px]">
          <div>
            <dt className="text-xs text-subtle">{f.positionLabel}</dt>
            <dd className="mt-0.5 rounded-sm border border-line bg-surface px-2.5 py-1.5">{f.position}</dd>
          </div>
          <div>
            <dt className="text-xs text-subtle">{f.taskLabel}</dt>
            <dd className="mt-0.5 rounded-sm border border-line bg-surface px-2.5 py-1.5">{f.task}</dd>
          </div>
          <div>
            <dt className="text-xs text-subtle">{f.descLabel}</dt>
            <dd className="mt-0.5 rounded-sm border border-line bg-surface px-2.5 py-1.5">{f.desc}</dd>
          </div>
        </dl>
        <div className="mt-4 flex justify-end">
          <FauxButton primary>{f.button}</FauxButton>
        </div>
      </figure>
      <figure className="rounded-md border border-line bg-bg px-4 py-3">
        <figcaption className="text-sm font-semibold">{d.title}</figcaption>
        <p className="mt-1 text-xs text-subtle">{d.note}</p>
        <div className="mt-3 flex flex-wrap gap-2">
          <FauxButton primary>{d.markdown}</FauxButton>
          <FauxButton primary>{d.json}</FauxButton>
        </div>
      </figure>
    </div>
  );
}

// Notes: the confirmation before a private note becomes shared with the organization.
export function ShareVisual({ copy }: Props) {
  const f = copy.fragments.share;
  return (
    <figure className="rounded-md border border-line bg-bg p-4">
      <figcaption className="sr-only">{copy.fragments.sample}</figcaption>
      <div className="flex items-center gap-2 text-xs text-subtle">
        <Lock className="size-3.5" aria-hidden="true" />
        <Users className="size-3.5" aria-hidden="true" />
      </div>
      <p className="mt-2 text-sm font-semibold">{f.title}</p>
      <p className="mt-2 text-sm text-muted">{f.body}</p>
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <FauxButton>{f.cancel}</FauxButton>
        <FauxButton primary>{f.confirm}</FauxButton>
      </div>
    </figure>
  );
}

// Notes where you work: the Notes panel on a vendor's screen, and the same notes found from the command palette.
export function WorkplaceVisual({ copy }: Props) {
  const f = copy.fragments.panel;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <span className="sr-only">{copy.fragments.sample}</span>
      <figure className="rounded-md border border-line bg-bg">
        <figcaption className="border-b border-line px-4 py-3">
          <span className="block text-sm font-semibold">{f.screen}</span>
          <span className="block text-xs text-subtle">{f.sub}</span>
        </figcaption>
        <div className="px-4 py-3">
          <div className="text-xs font-semibold text-subtle">{f.title}</div>
          <ul className="mt-2 flex flex-col divide-y divide-line">
            {f.notes.map((note) => (
              <li key={note.title} className="flex min-w-0 flex-col gap-1.5 py-2.5 text-[13px] first:pt-0">
                <span className="flex items-start gap-1.5">
                  {note.pinned ? (
                    <>
                      <Pin className="mt-0.5 size-3.5 shrink-0 text-accent-ink" aria-hidden="true" />
                      <span className="sr-only">{f.pinned}: </span>
                    </>
                  ) : null}
                  <span className="min-w-0 font-medium">{note.title}</span>
                </span>
                <span>
                  <Chip tone={note.shared ? 'neutral' : 'accent'}>
                    {note.shared ? <Users className="size-3" aria-hidden="true" /> : <Lock className="size-3" aria-hidden="true" />}
                    {note.shared ? f.shared : f.private}
                  </Chip>
                </span>
              </li>
            ))}
          </ul>
        </div>
      </figure>
      <figure className="rounded-md border border-line bg-bg">
        <figcaption className="sr-only">{f.paletteLabel}</figcaption>
        <div className="flex items-center gap-2 border-b border-line px-4 py-3 text-sm">
          <Search className="size-4 shrink-0 text-subtle" aria-hidden="true" />
          <span>{f.query}</span>
        </div>
        <div className="px-4 py-3">
          <div className="text-xs font-semibold text-subtle">{f.group}</div>
          <ul className="mt-2 flex flex-col gap-1.5 text-[13px]">
            {f.results.map((result, i) => (
              <li key={result} className={`rounded-sm px-2 py-1.5 ${i === 0 ? 'bg-accent-soft font-medium' : ''}`}>
                {result}
              </li>
            ))}
          </ul>
        </div>
      </figure>
    </div>
  );
}

// Meetings: consent-confirmed recording, private AI draft summary and action items for the recorder, and minutes view.
export function MeetingsVisual({ copy }: Props) {
  const m = copy.fragments.meeting;
  return (
    <figure aria-label={m.label} className="rounded-md border border-line bg-bg">
      <figcaption className="border-b border-line px-4 py-3">
        <span className="sr-only">{copy.fragments.sample}: </span>
        <span className="block text-sm font-semibold">{m.title}</span>
        <span className="num mt-0.5 block text-xs text-subtle">{m.when}</span>
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Chip tone="ok">
            <Mic className="size-3" aria-hidden="true" />
            {m.consentBadge}
          </Chip>
          <Chip tone="neutral">{m.retention}</Chip>
        </div>
      </figcaption>
      <div className="flex flex-col gap-3 px-4 py-3 text-[13px]">
        <div className="rounded-md border border-dashed border-accent/60 bg-surface p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-semibold">{m.summaryTitle}</span>
            <Chip tone="accent" wrap>
              <Sparkles className="size-3" aria-hidden="true" />
              {m.draftBadge}
            </Chip>
          </div>
          <ul className="mt-2 flex list-disc flex-col gap-1 pl-5 text-muted">
            {m.summaryPoints.map((point) => (
              <li key={point}>{point}</li>
            ))}
          </ul>
        </div>
        <div>
          <div className="text-xs font-semibold text-subtle">{m.actionsTitle}</div>
          <ul className="mt-2 flex flex-col divide-y divide-line">
            {m.actions.map((action) => (
              <li key={action.text} className="flex flex-wrap items-baseline justify-between gap-2 py-2 first:pt-0">
                <span className="min-w-0 font-medium">{action.text}</span>
                <span className="num text-xs text-subtle">{action.who}</span>
              </li>
            ))}
          </ul>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-3 text-xs text-subtle">
        <span className="flex items-center gap-1.5">
          <Link2 className="size-3.5 shrink-0" aria-hidden="true" />
          <span>
            {m.linkedLabel}: <span className="text-muted">{m.linked}</span>
          </span>
        </span>
        <div className="flex flex-wrap gap-2">
          <FauxButton>{m.minutesButton}</FauxButton>
          <FauxButton primary>{m.publishButton}</FauxButton>
        </div>
      </div>
    </figure>
  );
}
