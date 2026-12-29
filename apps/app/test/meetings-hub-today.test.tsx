// SPDX-License-Identifier: AGPL-3.0-only
// The Meetings home "Today" panel and the AI Minutes tile (Epic #13354, Slice 3).
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { zCalendarUnifiedRangeInput, type CalendarGridItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { HUB_TODAY_LAYERS, buildHubTodayMeetings, hubTodayRange } from '../src/lib/meetings-hub-today.ts';

const state = vi.hoisted(() => ({ client: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ modules: ['kernel', 'meetings'], channels: { sandbox: false } }) }));
vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC({ defaultOptions: { queries: { retryOnMount: false, retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input === undefined ? path : [...path, opts.input],
            queryFn: () => new Promise(() => undefined),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.client,
    errorMessage: (e: unknown) => String(e),
    fetchStreamTicket: vi.fn(),
  };
});
vi.mock('../src/i18n/provider.tsx', () => ({ useFormat: () => ({ time: (v: string) => `t:${v.slice(11, 16)}` }) }));
vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string> } & Record<string, unknown>) =>
      createElement('a', { href: to.replace('$slug', params?.slug ?? ''), ...rest }, children),
  };
});

const { MeetingsHubTodayPanel } = await import('../src/components/meetings-hub-today.tsx');
const { MeetingsHubQuickActionsBar } = await import('../src/components/meetings-hub-actions.tsx');

// 09:00 in Vietnam on 2026-12-29.
const NOW = Date.parse('2026-12-29T02:00:00.000Z');

const item = (over: Partial<CalendarGridItem> = {}): CalendarGridItem => ({
  id: 'ev:1',
  layer: 'my_calendar',
  source: 'calendar_event',
  title: 'Họp giao ban',
  startsAt: '2026-12-29T03:00:00.000Z',
  endsAt: '2026-12-29T04:00:00.000Z',
  allDay: false,
  timeZone: 'Asia/Ho_Chi_Minh',
  status: 'confirmed',
  joinUrl: 'https://meet.google.com/abc-defg-hij',
  href: null,
  meta: { kind: 'manual' },
  ...over,
});

const seed = (items: CalendarGridItem[]) =>
  state.client.setQueryData(
    ['calendar', 'unifiedRange', { ...hubTodayRange(NOW), timeZone: 'Asia/Ho_Chi_Minh', layers: HUB_TODAY_LAYERS }],
    { items },
  );

const render = (node: ReactNode, locale: 'vi' | 'en' = 'vi') =>
  renderToStaticMarkup(
    <QueryClientProvider client={state.client}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );

describe('Meetings home Today helpers', () => {
  it('asks for one Vietnam calendar day, on both sides of midnight, with an input the contract accepts', () => {
    expect(hubTodayRange(NOW)).toEqual({ from: '2026-12-28T17:00:00.000Z', to: '2026-12-29T17:00:00.000Z' });
    expect(hubTodayRange(Date.parse('2026-12-29T16:59:59.999Z')).from).toBe('2026-12-28T17:00:00.000Z');
    expect(hubTodayRange(Date.parse('2026-12-29T17:00:00.000Z')).from).toBe('2026-12-29T17:00:00.000Z');
    expect(zCalendarUnifiedRangeInput.safeParse({ ...hubTodayRange(NOW), layers: HUB_TODAY_LAYERS }).success).toBe(true);
  });

  it('never asks for the org-wide bookings layer', () => {
    expect(HUB_TODAY_LAYERS).not.toContain('crm_bookings');
  });

  it('keeps the meetings to attend and leaves out what is over, declined, all-day, busy, time off or a recording', () => {
    const { meetings } = buildHubTodayMeetings(
      [
        item({ id: 'later', startsAt: '2026-12-29T08:00:00.000Z', endsAt: '2026-12-29T09:00:00.000Z' }),
        item({ id: 'running', startsAt: '2026-12-29T01:30:00.000Z', endsAt: '2026-12-29T02:30:00.000Z' }),
        item({
          id: 'outside',
          source: 'external_agenda',
          layer: 'meetings',
          meta: { invitees: 2 },
          startsAt: '2026-12-29T02:10:00.000Z',
          joinUrl: 'https://meet.google.com/xyz-abcd-efg',
        }),
        item({ id: 'booking', meta: { kind: 'booking' }, joinUrl: null }),
        item({ id: 'over', startsAt: '2026-12-29T01:00:00.000Z', endsAt: '2026-12-29T02:00:00.000Z' }),
        item({ id: 'declined', myRsvpStatus: 'declined' }),
        item({ id: 'declined-outside', source: 'external_agenda', rsvpStatus: 'declined' }),
        item({ id: 'all-day', allDay: true }),
        item({ id: 'busy', source: 'external_busy', meta: { kind: 'google' } }),
        item({ id: 'off', meta: { kind: 'time_off' } }),
        item({ id: 'recording', source: 'meeting', layer: 'meetings' }),
      ],
      NOW,
    );
    expect(meetings.map((m) => [m.id, m.status, m.booking])).toEqual([
      ['running', 'in_progress', false],
      ['outside', 'starting_soon', false],
      ['booking', null, true],
      ['later', null, false],
    ]);
  });

  it('caps the list and counts the rest, drops an unsafe link, and reads a malformed answer as empty', () => {
    const many = Array.from({ length: 7 }, (_, i) => item({ id: `m${i}` }));
    const capped = buildHubTodayMeetings(many, NOW);
    expect(capped.meetings).toHaveLength(5);
    expect(capped.more).toBe(2);
    expect(buildHubTodayMeetings([item({ joinUrl: 'javascript:alert(1)' })], NOW).meetings[0]?.joinUrl).toBeNull();
    expect(buildHubTodayMeetings([item({ title: 'Sự kiện cá nhân', meta: { kind: 'manual', untitled: true } })], NOW).meetings[0]?.title).toBe('');
    expect(buildHubTodayMeetings([item({ startsAt: 'not-a-date' })], NOW).meetings).toHaveLength(0);
    expect(buildHubTodayMeetings([item({ startsAt: '2026-12-29T05:00:00.000Z', endsAt: '2026-12-29T04:00:00.000Z' })], NOW).meetings).toHaveLength(0);
    expect(buildHubTodayMeetings(undefined, NOW)).toEqual({ meetings: [], more: 0 });
  });

  it('collapses overlapping calendar_event duplicates of external_agenda calls (including query-string variants and after the outside event ends) while keeping non-overlapping meetings on the same room', () => {
    const shared = 'https://meet.google.com/abc-defg-hij';
    const result = buildHubTodayMeetings(
      [
        item({
          id: 'ext:1',
          source: 'external_agenda',
          layer: 'meetings',
          startsAt: '2026-12-29T03:00:00.000Z',
          endsAt: '2026-12-29T03:30:00.000Z',
          joinUrl: shared,
        }),
        item({
          id: 'ev:dup',
          source: 'calendar_event',
          startsAt: '2026-12-29T03:00:00.000Z',
          endsAt: '2026-12-29T04:00:00.000Z',
          joinUrl: `${shared}?authuser=0`,
        }),
        item({
          id: 'ev:later-same-room',
          source: 'calendar_event',
          startsAt: '2026-12-29T06:00:00.000Z',
          endsAt: '2026-12-29T07:00:00.000Z',
          joinUrl: shared,
        }),
      ],
      NOW,
    );
    expect(result.meetings.map((m) => m.id)).toEqual(['ext:1', 'ev:later-same-room']);
    expect(result.more).toBe(0);

    // After the 30-minute external event ends (03:35Z), the 1-hour join-by-link duplicate (until 04:00Z) must stay hidden.
    const afterExternalEnded = buildHubTodayMeetings(
      [
        item({
          id: 'ext:1',
          source: 'external_agenda',
          layer: 'meetings',
          startsAt: '2026-12-29T03:00:00.000Z',
          endsAt: '2026-12-29T03:30:00.000Z',
          joinUrl: shared,
        }),
        item({
          id: 'ev:dup',
          source: 'calendar_event',
          startsAt: '2026-12-29T03:00:00.000Z',
          endsAt: '2026-12-29T04:00:00.000Z',
          joinUrl: `${shared}?authuser=0`,
        }),
      ],
      Date.parse('2026-12-29T03:35:00.000Z'),
    );
    expect(afterExternalEnded.meetings).toEqual([]);
    expect(afterExternalEnded.more).toBe(0);
  });
});

describe('MeetingsHubTodayPanel', () => {
  beforeEach(() => {
    state.client.clear();
  });

  it('lists a meeting scheduled in Ludy with a one-click Join that opens safely in a new tab', () => {
    seed([item(), item({ id: 'ev:2', title: 'Họp không liên kết', joinUrl: null }), item({ id: 'ev:3', title: 'Khách hẹn', joinUrl: null, meta: { kind: 'booking' } })]);
    const html = render(<MeetingsHubTodayPanel slug="acme" onSchedule={() => undefined} nowMs={NOW} />);
    expect(html.match(/data-testid="meetings-hub-today-item"/g)).toHaveLength(3);
    expect(html).toContain('Họp giao ban');
    const join = /<a\b[^>]*data-testid="meetings-hub-today-join"[^>]*>/.exec(html)?.[0] ?? '';
    expect(join).toContain('href="https://meet.google.com/abc-defg-hij"');
    expect(join).toContain('rel="noopener noreferrer"');
    expect(html.match(/data-testid="meetings-hub-today-join"/g)).toHaveLength(1);
    expect(html.split(viMessages.meetings.hub.today.noLink)).toHaveLength(2);
    expect(html).toContain('href="/acme/bookings"');
    expect(html).not.toContain('bg-primary');
    const calendarLink = /<a\b[^>]*data-testid="meetings-hub-today-calendar"[^>]*>/.exec(html)?.[0] ?? '';
    expect(calendarLink).toContain('max-md:min-h-11');
    expect(calendarLink).toContain('max-md:min-w-11');
    expect(calendarLink).toContain('max-md:justify-end');
  });

  it('offers to schedule or to record AI Minutes when the day is clear, and neither to a viewer', () => {
    seed([]);
    const html = render(<MeetingsHubTodayPanel slug="acme" onSchedule={() => undefined} nowMs={NOW} />, 'en');
    expect(html).toContain(en.meetings.hub.today.empty);
    expect(html).toContain('data-testid="meetings-hub-today-schedule"');
    expect(html).toContain('href="/acme/meetings/record"');

    const viewer = render(<MeetingsHubTodayPanel slug="acme" onSchedule={null} nowMs={NOW} />, 'en');
    expect(viewer).toContain(en.meetings.hub.today.emptyReadOnly);
    expect(viewer).not.toContain('data-testid="meetings-hub-today-schedule"');
    expect(viewer).not.toContain('href="/acme/meetings/record"');
  });

  it('says it is loading rather than that the day is clear', () => {
    const html = render(<MeetingsHubTodayPanel slug="acme" onSchedule={null} nowMs={NOW} />);
    expect(html).toContain('data-testid="meetings-hub-today-loading"');
    expect(html).not.toContain(viMessages.meetings.hub.today.emptyReadOnly);
  });

  it('shows the overflow count when more than five meetings remain today', () => {
    seed(Array.from({ length: 7 }, (_, i) => item({ id: `ev:overflow-${i}` })));
    const html = render(<MeetingsHubTodayPanel slug="acme" onSchedule={() => undefined} nowMs={NOW} />, 'en');
    expect(html.match(/data-testid="meetings-hub-today-item"/g)).toHaveLength(5);
    expect(html).toContain('data-testid="meetings-hub-today-more"');
    expect(html).toContain('2 more meetings today');
  });
});

describe('MeetingsHubQuickActionsBar grid', () => {
  it('has the AI Minutes tile and hands the aside the schedule opener, or null for a viewer', () => {
    const aside = vi.fn((open: (() => void) | null) => <p>{open ? 'can schedule' : 'read only'}</p>);
    const member = render(<MeetingsHubQuickActionsBar slug="acme" orgRole="member" aside={aside} />);
    expect(member).toContain('data-testid="meetings-hub-ai-minutes"');
    expect(member).toContain('href="/acme/meetings/record"');
    expect(member).toContain('can schedule');
    // Tiles rely on native text content for their accessible name so WCAG 2.5.3 label-content-name-mismatch never fires.
    expect(member).not.toContain('aria-labelledby');
    expect(member).toContain(viMessages.meetings.hub.tileHints.startInstant);
    expect(member).toContain(viMessages.meetings.hub.tileHints.joinByLink);
    expect(member).toContain(viMessages.meetings.hub.tileHints.scheduleMeeting);
    expect(member).toContain(viMessages.meetings.hub.tileHints.aiMinutes);

    const viewer = render(<MeetingsHubQuickActionsBar slug="acme" orgRole="viewer" aside={aside} />);
    expect(viewer).toContain('read only');
    expect(viewer).not.toContain('data-testid="meetings-hub-quick-actions"');

    // The role is still loading: no read-only panel flashes before the grid.
    expect(render(<MeetingsHubQuickActionsBar slug="acme" aside={aside} />)).toBe('');
  });
});
