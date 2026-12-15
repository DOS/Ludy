// SPDX-License-Identifier: AGPL-3.0-only
// The next meeting card on the published minutes (Meetings #6186): the text the "copy the agenda" button puts on the clipboard, and that the button is off, like the add button, while the start time is not a valid
// time (#7565), so it never copies a made-up midnight.
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { NextMeetingStatus } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return () => ({ queryKey: path, queryFn: () => Promise.reject(new Error('not fetched')) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), queryClient: client.current, errorMessage: String };
});

const { MeetingNextMeeting, nextMeetingAgendaText, openItemsAgendaText } = await import('../src/components/meeting-next.tsx');

const wrap = (node: ReactNode) => (
  <QueryClientProvider client={client.current}>
    <IntlProvider locale="en" messages={catalog('en')}>
      {node}
    </IntlProvider>
  </QueryClientProvider>
);

const status = (over: Partial<NextMeetingStatus> = {}): NextMeetingStatus => ({
  meetingId: '11111111-1111-4111-8111-111111111111',
  candidates: [{ day: '2026-12-09', itemTitle: 'Họp lại với khách A', added: false }],
  suggestions: [],
  startMinute: 540,
  lengthMinutes: 60,
  title: 'Họp tiếp: Giao ban tuần',
  agenda: ['Chốt báo giá', 'Gửi hợp đồng cho khách'],
  ...over,
});
const tagOf = (html: string, testId: string): string => new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`, 'u').exec(html)?.[0] ?? '';
// The attribute itself: the class names of a button hold "disabled:" variants whatever its state.
const isDisabled = (tag: string): boolean => /\sdisabled(?:=""|\s|>)/u.test(tag);

describe('the next meeting card', () => {
  it('writes the agenda as text: the title, the day and the time, then the still-open items one to a line', () => {
    expect(nextMeetingAgendaText({ title: 'Họp tiếp: Giao ban tuần', dayText: 'Wednesday, December 9, 2026', minute: 540, agendaTitle: 'Agenda: what is still open', agenda: ['Chốt báo giá', 'Gửi hợp đồng'] })).toBe(
      'Họp tiếp: Giao ban tuần\nWednesday, December 9, 2026 09:00\n\nAgenda: what is still open\n- Chốt báo giá\n- Gửi hợp đồng',
    );
    // No open item: the heading and the list are left out, not an empty heading.
    expect(nextMeetingAgendaText({ title: 'Họp tiếp', dayText: 'Thursday, December 10, 2026', minute: 14 * 60 + 35, agendaTitle: 'Agenda', agenda: [] })).toBe('Họp tiếp\nThursday, December 10, 2026 14:35\n');
  });

  it('offers both buttons while the start time is valid', () => {
    client.current.setQueryData(['meetings', 'next', 'status'], status());
    const html = renderToStaticMarkup(wrap(<MeetingNextMeeting meetingId="m1" />));
    expect(tagOf(html, 'next-add')).not.toBe('');
    expect(tagOf(html, 'next-copy')).not.toBe('');
    expect(isDisabled(tagOf(html, 'next-add'))).toBe(false);
    expect(isDisabled(tagOf(html, 'next-copy'))).toBe(false);
    expect(html).not.toContain(en.meetings.next.needTime);
  });

  it('turns the copy button off with the add button, and says why, while the start time is not a valid time', () => {
    // A start that cannot be read as a time ("NaN:NaN" in the field) is what a cleared field amounts to.
    client.current.setQueryData(['meetings', 'next', 'status'], status({ startMinute: Number.NaN }));
    const html = renderToStaticMarkup(wrap(<MeetingNextMeeting meetingId="m1" />));
    expect(html).toContain(en.meetings.next.needTime);
    expect(isDisabled(tagOf(html, 'next-add'))).toBe(true);
    expect(isDisabled(tagOf(html, 'next-copy'))).toBe(true);
    expect(tagOf(html, 'next-copy')).toContain('aria-describedby');
  });

  it('shows no card when neither the minutes nor the calendar give a day', () => {
    client.current.setQueryData(['meetings', 'next', 'status'], status({ candidates: [], suggestions: [] }));
    expect(renderToStaticMarkup(wrap(<MeetingNextMeeting meetingId="m1" />))).toBe('');
  });

  it('offers the recorder\'s free days as suggestions when no item gave a day, each at the start of its own free slot, and says nothing is saved yet (#7679)', () => {
    client.current.setQueryData(
      ['meetings', 'next', 'status'],
      status({
        candidates: [],
        suggestions: [
          { day: '2026-12-08', startMinute: 12 * 60, added: false },
          { day: '2026-12-09', startMinute: 540, added: false },
        ],
      }),
    );
    const html = renderToStaticMarkup(wrap(<MeetingNextMeeting meetingId="m1" />));
    expect(html).toContain(en.meetings.next.descSuggested);
    expect(html).toContain('(suggestion)');
    expect(html).toContain(en.meetings.next.suggestedNote);
    // The time starts at the first suggestion's own free slot, not at the time of the meeting.
    expect(/<input[^>]*type="time"[^>]*>/u.exec(html)?.[0]).toContain('value="12:00"');
    // No item gave the day, so the card does not say it comes from one.
    expect(html).not.toContain('next-item');
    expect(isDisabled(tagOf(html, 'next-add'))).toBe(false);
  });

  it('does not call a day an agreement of the minutes when it came from the calendar, and keeps the plain card for the days of the minutes', () => {
    client.current.setQueryData(['meetings', 'next', 'status'], status());
    const html = renderToStaticMarkup(wrap(<MeetingNextMeeting meetingId="m1" />));
    expect(html).not.toContain('(suggestion)');
    expect(html).not.toContain(en.meetings.next.suggestedNote);
    expect(html).toContain('next-item');
  });

  it('formats open-items fallback text and renders graceful empty dialog fallback when no date or slot is proposed (#8981)', () => {
    expect(
      openItemsAgendaText({
        title: '  Weekly sync  ',
        agendaTitle: 'Agenda: what is still open',
        agenda: ['Send quote', ' ', 'Check invoice'],
      }),
    ).toBe('Weekly sync\n\nAgenda: what is still open\n- Send quote\n- Check invoice');
    expect(openItemsAgendaText({ title: 'Weekly sync', agendaTitle: 'Agenda', agenda: [] })).toBe('Weekly sync');
    expect(openItemsAgendaText({ title: '', agendaTitle: 'Agenda', agenda: ['Task A'] })).toBe('Agenda\n- Task A');
    expect(openItemsAgendaText({ title: '', agendaTitle: 'Agenda', agenda: [] })).toBe('');

    client.current.setQueryData(['meetings', 'next', 'status'], status({ candidates: [], suggestions: [], agenda: [] }));
    const html = renderToStaticMarkup(
      wrap(
        <MeetingNextMeeting
          meetingId="m1"
          inDialog
          fallbackTitle="Weekly sync"
          fallbackAgenda={['Send quote', 'Check invoice']}
        />,
      ),
    );
    expect(html).toContain('data-testid="meeting-next-empty"');
    expect(html).toContain(en.meetings.next.emptyTitle);
    expect(html).toContain('data-testid="next-copy-open-items"');
    expect(html).toContain('Send quote');
    expect(html).toContain('Check invoice');
  });
});
