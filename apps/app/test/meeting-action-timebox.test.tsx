// SPDX-License-Identifier: AGPL-3.0-only
// SSR & deep-link tests for MeetingActionTimebox and My Work Calendar URL helpers (#8659).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { buildMyWorkCalendarHref, parseMyWorkCalendarSearch } from '../src/lib/my-work-prefs.ts';

vi.mock('../src/lib/api.ts', () => ({
  errorMessage: (e: unknown) => String(e),
  queryClient: { invalidateQueries: vi.fn() },
  orpc: {
    calendar: {
      get: {
        queryOptions: () => ({ queryKey: ['calendar', 'get'], queryFn: async () => ({ events: [] }) }),
        key: () => ['calendar', 'get'],
      },
    },
    meetings: {
      agenda: {
        list: {
          queryOptions: () => ({ queryKey: ['meetings', 'agenda'], queryFn: async () => ({ events: [] }) }),
        },
      },
    },
    notes: {
      key: () => ['notes'],
      meetingHandoffState: { key: () => ['notes', 'meetingHandoffState'] },
      todos: {
        list: {
          queryOptions: () => ({ queryKey: ['notes', 'todos', 'list'], queryFn: async () => [] }),
        },
        fromMeetingActionItem: { call: vi.fn() },
        timeblock: { call: vi.fn() },
        untimeblock: { call: vi.fn() },
      },
    },
  },
}));

const { MeetingActionTimebox, formatScheduledTimeboxLabel } = await import('../src/components/meeting-action-timebox.tsx');

function renderBox(node: React.ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} timeZone="Asia/Ho_Chi_Minh" messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('My Work calendar deep-link helpers (#8659)', () => {
  it('builds and parses ?view=calendar&day=YYYY-MM-DD while rejecting malformed or impossible dates', () => {
    expect(buildMyWorkCalendarHref('cong-ty-dos', '2027-06-08')).toBe('/o/cong-ty-dos/my-work?view=calendar&day=2027-06-08');
    expect(buildMyWorkCalendarHref('cong-ty-dos', 'not-a-day')).toBe('/o/cong-ty-dos/my-work?view=calendar');
    expect(buildMyWorkCalendarHref('cong-ty-dos', '2027-02-30')).toBe('/o/cong-ty-dos/my-work?view=calendar');

    expect(parseMyWorkCalendarSearch('?view=calendar&day=2027-06-08')).toEqual({
      openCalendar: true,
      day: '2027-06-08',
    });
    expect(parseMyWorkCalendarSearch('?view=calendar&day=2027-02-30')).toEqual({
      openCalendar: true,
      day: null,
    });
    expect(parseMyWorkCalendarSearch('?bucket=today')).toEqual({
      openCalendar: false,
      day: null,
    });
  });
});

describe('MeetingActionTimebox SSR rendering (#8659)', () => {
  it('renders the Timebox trigger button for an unscheduled action item', () => {
    const html = renderBox(
      <MeetingActionTimebox
        meetingId="11111111-1111-4111-8111-111111111111"
        actionItemId="22222222-2222-4222-8222-222222222222"
        savedTodo={null}
        slug="cong-ty-dos"
      />,
      'vi',
    );
    expect(html).toContain('data-testid="timebox-action-item-trigger"');
    expect(html).toContain(viMessages.meetings.results.timebox.button);
    expect(html).not.toContain('data-testid="timebox-action-item-open-calendar"');
  });

  it('renders the scheduled badge and My Work Calendar deep-link when timeboxed', () => {
    const html = renderBox(
      <MeetingActionTimebox
        meetingId="11111111-1111-4111-8111-111111111111"
        actionItemId="22222222-2222-4222-8222-222222222222"
        savedTodo={{
          actionItemId: '22222222-2222-4222-8222-222222222222',
          todoId: '33333333-3333-4333-8333-333333333333',
          revision: 2,
          status: 'open',
          dueOn: '2027-06-08',
          dueTime: '09:30',
          durationMinutes: 60,
          timeZone: 'Asia/Ho_Chi_Minh',
          calendarEventId: '44444444-4444-4444-8444-444444444444',
        }}
        slug="cong-ty-dos"
      />,
      'vi',
    );
    expect(html).toContain('data-testid="timebox-action-item-badge"');
    expect(html).toContain(formatScheduledTimeboxLabel('2027-06-08', '09:30', 60, 'vi'));
    expect(html).toContain(`aria-label="${viMessages.meetings.results.timebox.rescheduleAria}: ${formatScheduledTimeboxLabel('2027-06-08', '09:30', 60, 'vi')}"`);
    // Base UI PopoverTrigger with render prop must produce a single button element (never nested <button><button>).
    expect(html.match(/<button\b/g)?.length).toBe(1);
    expect(html).toContain('data-testid="timebox-action-item-open-calendar"');
    expect(html).toContain('/o/cong-ty-dos/my-work?view=calendar&amp;day=2027-06-08');
  });

  it('renders a non-editable done badge when the linked personal to-do is done and hides controls for handed_over/cancelled', () => {
    const html = renderBox(
      <MeetingActionTimebox
        meetingId="11111111-1111-4111-8111-111111111111"
        actionItemId="22222222-2222-4222-8222-222222222222"
        savedTodo={{
          actionItemId: '22222222-2222-4222-8222-222222222222',
          todoId: '33333333-3333-4333-8333-333333333333',
          revision: 3,
          status: 'done',
          dueOn: '2027-06-08',
          dueTime: '09:30',
          durationMinutes: 60,
          timeZone: 'Asia/Ho_Chi_Minh',
          calendarEventId: '44444444-4444-4444-8444-444444444444',
        }}
        slug="cong-ty-dos"
      />,
      'en',
    );
    expect(html).toContain('data-testid="timebox-action-item-done"');
    expect(html).toContain(en.meetings.results.timebox.todoDone);
    expect(html).not.toContain('data-testid="timebox-action-item-trigger"');
    expect(html).not.toContain('data-testid="timebox-action-item-badge"');

    const handedOverHtml = renderBox(
      <MeetingActionTimebox
        meetingId="11111111-1111-4111-8111-111111111111"
        actionItemId="22222222-2222-4222-8222-222222222222"
        savedTodo={{
          actionItemId: '22222222-2222-4222-8222-222222222222',
          todoId: '33333333-3333-4333-8333-333333333333',
          revision: 3,
          status: 'handed_over',
          dueOn: null,
          dueTime: null,
          durationMinutes: null,
          timeZone: 'Asia/Ho_Chi_Minh',
          calendarEventId: null,
        }}
        slug="cong-ty-dos"
      />,
      'vi',
    );
    expect(handedOverHtml).toBe('');
  });

  it('keeps EN and VI timebox i18n keys in strict parity', () => {
    expect(Object.keys(en.meetings.results.timebox).sort()).toEqual(
      Object.keys(viMessages.meetings.results.timebox).sort(),
    );
  });
});
