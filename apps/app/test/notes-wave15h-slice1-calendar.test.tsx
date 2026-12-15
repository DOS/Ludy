// SPDX-License-Identifier: AGPL-3.0-only
// Wave 15H Slice 1 (#7761, Refs #7760): Zero-setup per-todo Google Calendar & .ics export helpers,
// Unified Google/Apple Calendar Sync Status Bar in My Work & Split Calendar Rail, and TodoDetailEditor export actions.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_TIME_ZONE,
  MODULE_SCREENS,
  type CalendarConnectionView,
  type Todo,
  type TodoFeedView,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildGoogleCalendarTodoUrl,
  buildSingleTodoIcs,
  type ExportableTodo,
  type TodoCalendarExportOptions,
} from '../src/lib/todo-calendar-export.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: Object.keys(MODULE_SCREENS),
    mcpEnabled: true,
    supportUrl: 'mailto:support@example.com',
    statusPage: true,
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts && 'input' in opts ? [...path, opts.input] : path,
            queryFn: () => Promise.reject(new Error('not fetched in SSR test')),
          });
        }
        if (prop === 'key') return (opts?: { input?: unknown }) => (opts && 'input' in opts ? [...path, opts.input] : path);
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    queryClient: state.client,
    errorMessage: String,
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    hash,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    hash?: string;
    children?: ReactNode;
  } & Record<string, unknown>) => {
    const { activeOptions: _a, search: _s, ...anchor } = rest;
    let href = to.replace('$slug', params?.slug ?? '');
    if (params?.id) href = href.replace('$id', params.id);
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} {...anchor}>
        {children}
      </a>
    );
  },
  useParams: () => ({ slug: 'demo' }),
}));

const { MyWorkCalendarSyncBar, MyWorkCalendarSyncDetails } = await import('../src/components/my-work-calendar-sync-bar.tsx');
const { MyWorkSplitCalendarRail } = await import('../src/components/my-work-split-calendar-rail.tsx');
const { TodoDetailEditor } = await import('../src/components/todo-detail-modal.tsx');

const NOW = new Date('2026-12-09T03:00:00Z');
const unfold = (ics: string) => ics.replace(/\r\n /g, '');
const utf8Octets = (line: string) => new TextEncoder().encode(line).length;

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} timeZone={DEFAULT_TIME_ZONE} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function makeConnection(over: Partial<CalendarConnectionView> = {}): CalendarConnectionView {
  return {
    id: 'conn-google-1',
    provider: 'google',
    displayName: 'founder@example.com',
    status: 'active',
    statusReason: null,
    lastSyncedAt: '2026-12-09T02:45:00.000Z',
    writeBack: true,
    canWriteBack: true,
    writeBackTodos: true,
    todoWriteBackTitles: false,
    readEvents: true,
    canReadEvents: true,
    connectedAt: '2026-12-01T01:00:00.000Z',
    ...over,
  };
}

function makeTodo(over: Partial<Todo> = {}): Todo {
  return {
    id: '0192f0a0-0000-7000-8000-000000000077',
    title: 'Rà soát báo giá khách hàng A; ký hợp đồng, gửi\\bản chốt',
    status: 'open',
    priority: 2,
    tags: [],
    listId: null,
    sectionId: null,
    dueOn: '2026-12-10',
    dueAt: '2026-12-10T02:00:00.000Z',
    dueTime: '09:00',
    deadlineDate: null,
    durationMinutes: 45,
    calendarEventId: null,
    timeZone: DEFAULT_TIME_ZONE,
    remindAt: null,
    group: 'today',
    overdue: false,
    steps: { done: 0, total: 0 },
    sourceNoteId: null,
    sourceNote: null,
    taskId: null,
    recurrence: null,
    seriesId: null,
    tainted: false,
    revision: 1,
    createdAt: '2026-12-09T01:00:00.000Z',
    updatedAt: '2026-12-09T01:00:00.000Z',
    doneAt: null,
    deletedAt: null,
    details: 'Gọi xác nhận điều khoản thanh toán\nGửi hợp đồng bản PDF',
    checklist: [],
    links: [],
    ...over,
  };
}

describe('todo-calendar-export helpers (#7761)', () => {
  it('builds Google Calendar TEMPLATE URLs for timed (dueAt and dueOn+dueTime), all-day, and undated to-dos', () => {
    const timedTodo: ExportableTodo = {
      id: 'todo-timed-1',
      title: 'Họp chốt kế hoạch tuần',
      dueOn: '2026-12-10',
      dueAt: '2026-12-10T02:00:00.000Z',
      durationMinutes: 45,
      details: 'Kiểm tra doanh thu tháng 12',
    };
    const opts: TodoCalendarExportOptions = {
      openUrl: 'https://app.ludy.vn/demo/my-work',
      now: NOW,
    };
    const timedUrl = buildGoogleCalendarTodoUrl(timedTodo, opts);
    expect(timedUrl).not.toBeNull();
    const parsedTimed = new URL(timedUrl as string);
    expect(parsedTimed.origin + parsedTimed.pathname).toBe('https://calendar.google.com/calendar/render');
    expect(parsedTimed.searchParams.get('action')).toBe('TEMPLATE');
    expect(parsedTimed.searchParams.get('text')).toBe('Họp chốt kế hoạch tuần');
    expect(parsedTimed.searchParams.get('dates')).toBe('20261210T020000Z/20261210T024500Z');
    expect(parsedTimed.searchParams.get('details')).toContain('Kiểm tra doanh thu tháng 12');
    expect(parsedTimed.searchParams.get('details')).toContain('https://app.ludy.vn/demo/my-work');

    // Timed via dueOn + dueTime + timeZone when dueAt is null (09:00 Asia/Ho_Chi_Minh = 02:00Z)
    const wallTimedUrl = buildGoogleCalendarTodoUrl({
      id: 'todo-wall-1',
      title: 'Khối giờ tập trung',
      dueOn: '2026-12-10',
      dueAt: null,
      dueTime: '09:00',
      durationMinutes: 60,
      timeZone: DEFAULT_TIME_ZONE,
    });
    expect(new URL(wallTimedUrl as string).searchParams.get('dates')).toBe('20261210T020000Z/20261210T030000Z');

    // Dated all-day to-do
    const allDayUrl = buildGoogleCalendarTodoUrl({
      id: 'todo-allday-1',
      title: 'Nộp tờ khai quý 4',
      dueOn: '2026-12-31',
      dueAt: null,
      dueTime: null,
      durationMinutes: null,
    });
    expect(new URL(allDayUrl as string).searchParams.get('dates')).toBe('20261231/20270101');

    // Undated to-do returns null
    expect(
      buildGoogleCalendarTodoUrl({
        id: 'todo-nodate',
        title: 'Việc chưa có hạn',
        dueOn: null,
        dueAt: null,
        durationMinutes: null,
      }),
    ).toBeNull();
  });

  it('builds RFC 5545 single-event .ics with VALARM for timed to-dos, no VALARM for all-day, and proper escaping', () => {
    const timedTodo = makeTodo();
    const timedIcs = buildSingleTodoIcs(timedTodo, {
      openUrl: 'https://app.ludy.vn/demo/my-work\r\nX-INJECT:bad',
      now: NOW,
    });
    expect(timedIcs).not.toBeNull();
    const text = timedIcs as string;
    expect(text.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(text.endsWith('END:VCALENDAR\r\n')).toBe(true);
    for (const line of text.split('\r\n')) {
      expect(utf8Octets(line)).toBeLessThanOrEqual(75);
    }

    const lines = unfold(text).split('\r\n');
    expect(lines).toContain('UID:ludy-todo-0192f0a0-0000-7000-8000-000000000077@ludy');
    expect(lines).toContain('DTSTAMP:20261209T030000Z');
    expect(lines).toContain('DTSTART:20261210T020000Z');
    expect(lines).toContain('DTEND:20261210T024500Z');
    expect(lines).toContain('SUMMARY:Rà soát báo giá khách hàng A\\; ký hợp đồng\\, gửi\\\\bản chốt');
    expect(lines).toContain('BEGIN:VALARM');
    expect(lines).toContain('ACTION:DISPLAY');
    expect(lines).toContain('TRIGGER:-PT10M');
    expect(lines).toContain('DESCRIPTION:Rà soát báo giá khách hàng A\\; ký hợp đồng\\, gửi\\\\bản chốt');
    expect(lines).toContain('END:VALARM');
    // CRLF injection must never produce an injected ICS property line.
    expect(lines.some((line) => line.startsWith('X-INJECT:'))).toBe(false);

    // All-day to-do uses VALUE=DATE and omits VALARM
    const allDayIcs = buildSingleTodoIcs(
      {
        id: 'todo-day-only',
        title: 'Đối chiếu sổ quỹ',
        dueOn: '2026-12-15',
        dueAt: null,
        dueTime: null,
        durationMinutes: null,
      },
      { now: NOW },
    );
    expect(allDayIcs).not.toBeNull();
    const allDayLines = unfold(allDayIcs as string).split('\r\n');
    expect(allDayLines).toContain('DTSTART;VALUE=DATE:20261215');
    expect(allDayLines).toContain('DTEND;VALUE=DATE:20261216');
    expect(allDayLines).not.toContain('BEGIN:VALARM');

    // Undated to-do returns null
    expect(
      buildSingleTodoIcs({
        id: 'todo-empty',
        title: 'Không hạn',
        dueOn: null,
        dueAt: null,
        durationMinutes: null,
      }),
    ).toBeNull();
  });
});

describe('MyWorkCalendarSyncBar & TodoDetailEditor quick export (#7761)', () => {
  it('collapses healthy or unconnected sync status into a compact pill trigger while MyWorkCalendarSyncDetails renders full connect and .ics controls in vi and en', () => {
    for (const locale of ['vi', 'en'] as const) {
      const messages = locale === 'vi' ? viMessages : en;
      const collapsedHtml = renderWithIntl(
        locale,
        <MyWorkCalendarSyncBar
          slug="demo"
          connections={[]}
          feed={null}
          writer={true}
          onOpenFeedDialog={() => {}}
        />,
      );
      expect(collapsedHtml).toContain('data-testid="my-work-calendar-sync-bar"');
      expect(collapsedHtml).toContain('data-testid="calendar-sync-status-trigger"');
      expect(collapsedHtml).toContain(messages.myWork.syncBar.compactNotConnected);

      const detailsHtml = renderWithIntl(
        locale,
        <MyWorkCalendarSyncDetails
          slug="demo"
          connections={[]}
          feed={null}
          writer={true}
          onOpenFeedDialog={() => {}}
        />,
      );
      expect(detailsHtml).toContain('data-testid="calendar-sync-bar-empty"');
      expect(detailsHtml).toContain(messages.myWork.syncBar.notConnected);
      expect(detailsHtml).toContain('href="/demo/settings/sales#booking-settings"');
      expect(detailsHtml).toContain('data-testid="calendar-sync-manage-link"');
      expect(detailsHtml).toContain(messages.myWork.syncBar.connectCalendars);
      expect(detailsHtml).toContain('data-testid="calendar-sync-feed-btn"');
      expect(detailsHtml).toContain(messages.myWork.syncBar.subscribeFeed);
      expect(detailsHtml).toContain('max-md:min-h-11');
    }

    // Viewers do not see connect/feed action buttons.
    const viewerHtml = renderWithIntl(
      'vi',
      <MyWorkCalendarSyncDetails
        slug="demo"
        connections={[]}
        feed={null}
        writer={false}
        onOpenFeedDialog={() => {}}
      />,
    );
    expect(viewerHtml).not.toContain('data-testid="calendar-sync-manage-link"');
    expect(viewerHtml).not.toContain('data-testid="calendar-sync-feed-btn"');
  });

  it('renders connected Google Calendar + Apple iCloud CalDAV + .ics feed + 2-way badge + last synced cleanly in compact pill and details in vi and en', () => {
    const connections: CalendarConnectionView[] = [
      makeConnection({
        id: 'c-google',
        provider: 'google',
        displayName: 'founder@example.com',
        writeBackTodos: true,
        lastSyncedAt: '2026-12-09T02:45:00.000Z',
      }),
      makeConnection({
        id: 'c-caldav',
        provider: 'caldav',
        displayName: 'iCloud Lịch',
        writeBackTodos: false,
        lastSyncedAt: '2026-12-09T02:30:00.000Z',
      }),
    ];
    const feed: TodoFeedView = {
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      includeTitles: false,
    };

    for (const locale of ['vi', 'en'] as const) {
      const messages = locale === 'vi' ? viMessages : en;
      const barHtml = renderWithIntl(
        locale,
        <MyWorkCalendarSyncBar
          slug="demo"
          connections={connections}
          feed={feed}
          writer={true}
          onOpenFeedDialog={() => {}}
        />,
      );
      expect(barHtml).toContain('data-testid="calendar-sync-status-trigger"');
      expect(barHtml).toContain(locale === 'vi' ? 'Đang đồng bộ 2 lịch' : '2 calendars synced');

      const detailsHtml = renderWithIntl(
        locale,
        <MyWorkCalendarSyncDetails
          slug="demo"
          connections={connections}
          feed={feed}
          writer={true}
          onOpenFeedDialog={() => {}}
        />,
      );
      expect(detailsHtml).toContain('data-testid="calendar-sync-conn-google"');
      expect(detailsHtml).toContain('data-testid="calendar-sync-conn-caldav"');
      expect(detailsHtml).toContain('Google Calendar: founder@example.com');
      expect(detailsHtml).toContain('Apple iCloud / CalDAV: iCloud Lịch');
      expect(detailsHtml).toContain('data-testid="calendar-sync-two-way-badge"');
      expect(detailsHtml).toContain(messages.myWork.syncBar.twoWayTodosBadge);
      expect(detailsHtml).toContain('data-testid="calendar-sync-feed-badge"');
      expect(detailsHtml).toContain(messages.myWork.syncBar.icsFeedActive);
      expect(detailsHtml).toContain('data-testid="calendar-sync-last-synced"');
      expect(detailsHtml).not.toContain('data-testid="calendar-sync-warning-badge"');
      expect(detailsHtml).toContain(messages.myWork.syncBar.manageCalendars);
      expect(detailsHtml).toContain(messages.myWork.syncBar.manageFeed);
    }
  });

  it('renders expired connection warning badge and reconnect call-to-action in vi and en, and works compact inside Split Calendar Rail', () => {
    const expiredConnections: CalendarConnectionView[] = [
      makeConnection({
        id: 'c-expired',
        provider: 'google',
        displayName: 'expired@example.com',
        status: 'expired',
        statusReason: 'Token revoked',
        writeBackTodos: true,
      }),
    ];

    for (const locale of ['vi', 'en'] as const) {
      const messages = locale === 'vi' ? viMessages : en;
      const html = renderWithIntl(
        locale,
        <MyWorkSplitCalendarRail
          day="2026-12-09"
          today="2026-12-09"
          dayHeading="09/12"
          items={[]}
          unscheduledTodos={[]}
          loading={false}
          error={null}
          writer={true}
          vyOpen={false}
          syncStatus={{
            slug: 'demo',
            connections: expiredConnections,
            feed: null,
            loading: false,
            onOpenFeedDialog: () => {},
          }}
          onDayChange={() => {}}
          onOpenFullCalendar={() => {}}
          onOpenTodo={() => {}}
          onOpenTimeblock={() => {}}
          onQuickSchedule={() => {}}
          onOpenVyPlanner={() => {}}
        />,
      );
      expect(html).toContain('data-testid="split-rail-calendar-sync-bar"');
      expect(html).toContain('data-testid="calendar-sync-warning-badge"');
      expect(html).toContain(messages.myWork.syncBar.fixConnection);
      expect(html).not.toContain('data-testid="calendar-sync-two-way-badge"');
    }
  });

  it('renders Google Calendar deep-link and .ics download button in TodoDetailEditor only for dated/timed to-dos', () => {
    const datedTodo = makeTodo();
    const undatedTodo = makeTodo({ id: 'todo-undated', dueOn: null, dueAt: null, dueTime: null, durationMinutes: null });

    for (const locale of ['vi', 'en'] as const) {
      const messages = locale === 'vi' ? viMessages : en;
      const datedHtml = renderWithIntl(
        locale,
        <TodoDetailEditor
          todo={datedTodo}
          lists={[]}
          writer={true}
          onClose={() => {}}
          onOpenTimeblock={() => {}}
          renderRecurrenceField={() => null}
          renderSourceDetail={() => null}
        />,
      );
      expect(datedHtml).toContain('data-testid="todo-editor-calendar-export"');
      expect(datedHtml).toContain('data-testid="todo-export-google-calendar"');
      expect(datedHtml).toContain('https://calendar.google.com/calendar/render?action=TEMPLATE');
      expect(datedHtml).toContain('target="_blank"');
      expect(datedHtml).toContain('rel="noopener noreferrer"');
      expect(datedHtml).toContain(messages.myWork.exportCalendar.google);
      expect(datedHtml).toContain('data-testid="todo-export-ics"');
      expect(datedHtml).toContain(messages.myWork.exportCalendar.downloadIcs);

      const undatedHtml = renderWithIntl(
        locale,
        <TodoDetailEditor
          todo={undatedTodo}
          lists={[]}
          writer={true}
          onClose={() => {}}
          onOpenTimeblock={() => {}}
          renderRecurrenceField={() => null}
          renderSourceDetail={() => null}
        />,
      );
      expect(undatedHtml).not.toContain('data-testid="todo-editor-calendar-export"');
    }
  });
});
