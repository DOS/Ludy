// SPDX-License-Identifier: AGPL-3.0-only
// The recurring-series workbench (#9743): overdue in Vietnam, the All / Mine / Overdue triage, the checklist and
// prior-context copies that leave out hidden tasks and raw ids, carrying every item into the notes in one body,
// the diacritic-insensitive picker search, and the card's markup for a recorder and a reader. Rendered on the server.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { MeetingContextHistoryMeeting, SeriesOpenItem, SeriesOpenItems } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  appendNoteLines,
  foldSearchText,
  formatContextHistory,
  formatSeriesChecklist,
  isSeriesItemMine,
  isSeriesItemOverdue,
  matchesSeriesTriage,
  scrubIds,
  searchEarlierMeetings,
  seriesChecklistLines,
  seriesItemDay,
  seriesTriageCounts,
} from '../src/lib/meeting-series-workbench.ts';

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

const { MeetingSeries } = await import('../src/components/meeting-series.tsx');

const ME = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const NAM = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const TODAY = '2026-12-18';

const item = (over: Partial<SeriesOpenItem>): SeriesOpenItem => ({
  id: 'i0',
  title: 'Việc',
  who: '',
  whoUserId: null,
  assigneeSeat: null,
  when: '',
  whenDate: null,
  assigned: true,
  taskStatus: 'todo',
  due: null,
  ...over,
});
const ITEMS: SeriesOpenItem[] = [
  // Due 17 December 18:00 UTC is 18 December 01:00 in Vietnam: today, not overdue.
  item({ id: 'i1', title: 'Gửi báo giá', who: 'Nam', whoUserId: NAM, due: '2026-12-17T18:00:00.000Z' }),
  item({ id: 'i2', title: 'Chốt hợp đồng', who: 'Tôi', whoUserId: ME, due: '2026-12-10T02:00:00.000Z' }),
  item({ id: 'i3', title: 'Gọi khách', assigned: false, taskStatus: null, whenDate: '2026-12-01' }),
  item({ id: 'i4', title: 'Việc kín', whoUserId: ME, taskStatus: null, due: '2026-12-01T00:00:00.000Z', taskHidden: true }),
];
const whoOf = (i: SeriesOpenItem) => (i.whoUserId === NAM ? 'Anh Nam' : i.who);

describe('overdue and triage', () => {
  it('reads the day in Vietnam, from the task due date else the spoken date, and none for a hidden task', () => {
    expect(seriesItemDay(ITEMS[0]!)).toBe('2026-12-18');
    expect(seriesItemDay(ITEMS[2]!)).toBe('2026-12-01');
    expect(seriesItemDay(ITEMS[3]!)).toBeNull();
    expect(ITEMS.map((i) => isSeriesItemOverdue(i, TODAY))).toEqual([false, true, true, false]);
  });

  it('counts mine and overdue, and filters each way', () => {
    expect(seriesTriageCounts(ITEMS, ME, TODAY)).toEqual({ all: 4, mine: 2, overdue: 2 });
    expect(seriesTriageCounts(ITEMS, null, TODAY).mine).toBe(0);
    expect(isSeriesItemMine(ITEMS[1]!, ME)).toBe(true);
    expect(ITEMS.filter((i) => matchesSeriesTriage(i, 'overdue', ME, TODAY)).map((i) => i.id)).toEqual(['i2', 'i3']);
    expect(ITEMS.filter((i) => matchesSeriesTriage(i, 'mine', ME, TODAY)).map((i) => i.id)).toEqual(['i2', 'i4']);
    expect(ITEMS.filter((i) => matchesSeriesTriage(i, 'all', ME, TODAY))).toHaveLength(4);
  });
});

describe('copies and notes', () => {
  it('copies the visible checklist without a hidden task or a raw id', () => {
    const withId = item({ id: 'i5', title: `Xem lại ${ME}`, who: NAM });
    const text = formatSeriesChecklist([...ITEMS, withId], whoOf);
    expect(text.split('\n')).toEqual(['- Gửi báo giá (Anh Nam) · 2026-12-18', '- Chốt hợp đồng (Tôi) · 2026-12-10', '- Gọi khách · 2026-12-01', '- Xem lại']);
    expect(text).not.toContain('Việc kín');
    expect(text).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
    expect(scrubIds(`a (${NAM}) b`)).toBe('a b');
  });

  it('adds every new line in one body, skips the ones already there, and refuses past the limit', () => {
    const lines = seriesChecklistLines(ITEMS, whoOf);
    expect(lines).toEqual(['- Gửi báo giá (Anh Nam)', '- Chốt hợp đồng (Tôi)', '- Gọi khách']);
    expect(appendNoteLines('', lines)).toEqual({ kind: 'ok', body: lines.join('\n'), added: 3 });
    expect(appendNoteLines('ghi chú\n- Gọi khách\n', lines)).toEqual({ kind: 'ok', body: 'ghi chú\n- Gọi khách\n- Gửi báo giá (Anh Nam)\n- Chốt hợp đồng (Tôi)', added: 2 });
    expect(appendNoteLines(lines.join('\n'), lines)).toMatchObject({ kind: 'ok', added: 0 });
    expect(appendNoteLines('x', lines, 10)).toEqual({ kind: 'full' });
    // Code points: an emoji is one character.
    expect(appendNoteLines('😀', ['- a'], 5)).toEqual({ kind: 'ok', body: '😀\n- a', added: 1 });
  });

  it('copies prior context with decisions and visible open items, no hidden task and no raw id', () => {
    const meeting: MeetingContextHistoryMeeting = {
      meetingId: ME,
      title: 'Giao ban tuần',
      startedAt: '2026-12-10T02:00:00.000Z',
      matchedScopes: [{ kind: 'project', targetId: NAM, label: 'Dự án A' }],
      decisions: ['Tăng giá 5%'],
      openItems: [ITEMS[0]!, ITEMS[3]!],
    } as MeetingContextHistoryMeeting;
    const text = formatContextHistory([meeting], whoOf, { decisions: 'Quyết định', openItems: 'Việc còn mở' });
    expect(text).toBe('Giao ban tuần (2026-12-10)\nQuyết định:\n- Tăng giá 5%\nViệc còn mở:\n- Gửi báo giá (Anh Nam)');
    expect(text).not.toContain(ME);
  });
});

describe('the earlier-meetings search', () => {
  const list = [
    { id: 'a', title: 'Giao ban tuần 49', startedAt: '2026-12-03T02:00:00.000Z' },
    { id: 'b', title: 'Họp đối tác Đà Nẵng', startedAt: '2026-12-05T02:00:00.000Z' },
    // 18:00Z on Dec 4 is 01:00 on Dec 5 in Vietnam (+07:00).
    { id: 'c', title: 'Họp sáng sớm', startedAt: '2026-12-04T18:00:00.000Z' },
  ];
  it('ignores marks, case and đ, and matches every word or the Vietnam date', () => {
    expect(foldSearchText('  Đà   Nẵng ')).toBe('da nang');
    expect(searchEarlierMeetings(list, 'giao ban').map((m) => m.id)).toEqual(['a']);
    expect(searchEarlierMeetings(list, 'DOI TAC da nang').map((m) => m.id)).toEqual(['b']);
    expect(searchEarlierMeetings(list, '2026-12-05').map((m) => m.id)).toEqual(['b', 'c']);
    expect(searchEarlierMeetings(list, '   ')).toHaveLength(3);
    expect(searchEarlierMeetings(list, 'không có')).toEqual([]);
  });
});

function render(data: SeriesOpenItems, opts: { isRecorder?: boolean; meetings?: { id: string; title: string; recorderUserId: string; startedAt: string }[] } = {}) {
  client.current.clear();
  client.current.setQueryData(['meetings', 'series', 'openItems'], data);
  client.current.setQueryData(['org', 'get'], { role: 'member', members: [{ userId: ME, email: 'me@example.com', displayName: 'Tôi', role: 'member' }, { userId: NAM, email: 'nam@example.com', displayName: 'Anh Nam', role: 'member' }] });
  client.current.setQueryData(['me', 'get'], { userId: ME });
  client.current.setQueryData(['meetings', 'list'], opts.meetings ?? []);
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale="en" messages={catalog('en')}>
        <MeetingSeries meetingId="m2" isRecorder={opts.isRecorder ?? false} startedAt="2026-12-17T02:00:00.000Z" today={TODAY} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}
const series = (over: Partial<SeriesOpenItems> = {}): SeriesOpenItems => ({
  meetingId: 'm2',
  inSeries: true,
  previous: { meetingId: 'm1', title: 'Giao ban tuần trước', startedAt: '2026-12-10T02:00:00.000Z' },
  items: ITEMS,
  ...over,
});

describe('the series card', () => {
  it('shows the overdue badges, the triage pills with counts and pressed state, and the copy with a polite live region', () => {
    const html = render(series());
    expect(html.match(/data-testid="series-overdue"/g)).toHaveLength(2);
    expect(html).toContain('role="group"');
    expect(html).toContain('All (4)');
    expect(html).toContain('Mine (2)');
    expect(html).toContain('Overdue (2)');
    expect(html).toMatch(/aria-pressed="true"[^>]*data-testid="series-triage-all"/);
    expect(html).toContain(en.meetings.series.copyOpen);
    expect(html).toMatch(/role="status" aria-live="polite"[^>]*data-testid="series-copy-status"/);
    expect(html).toContain('max-md:min-h-11');
  });

  it('gives the recorder "carry all" and a reader none', () => {
    expect(render(series(), { isRecorder: true })).toContain('data-testid="series-carry-all"');
    expect(render(series())).not.toContain('data-testid="series-carry-all"');
  });

  it('draws no pills or copy when there are no open items', () => {
    const html = render(series({ items: [] }));
    expect(html).toContain('data-testid="series-open-items"');
    expect(html).not.toContain('data-testid="series-triage"');
    expect(html).not.toContain('data-testid="series-copy"');
  });

  it('offers a search in the earlier-meetings picker when there is more than one, uses Vietnam dates, and enforces button types', () => {
    const meetings = [
      { id: 'a', title: 'Họp a', recorderUserId: ME, startedAt: '2026-12-01T02:00:00.000Z' },
      // 18:00Z on Dec 1 is 01:00 on Dec 2 in Vietnam (+07:00).
      { id: 'b', title: 'Họp b', recorderUserId: ME, startedAt: '2026-12-01T18:00:00.000Z' },
    ];
    const html = render(series({ inSeries: false, previous: null, items: [] }), { isRecorder: true, meetings });
    expect(html).toContain('data-testid="series-follow-search"');
    expect(html).toContain(`aria-label="${en.meetings.series.followSearch}"`);
    expect(html).toContain('Họp b (2026-12-02)');
    expect(html).not.toMatch(/<button(?![^>]*type="button")[^>]*>/);
  });
});

describe('the strings', () => {
  it('has every new key in Vietnamese and English', () => {
    const keys = ['overdue', 'triageLabel', 'triageEmpty', 'triageReset', 'copyOpen', 'copied', 'copyFailed', 'carryAll', 'carryAllDone', 'carryAllNone', 'carryAllFull', 'followSearch', 'followSearchNone'] as const;
    for (const key of keys) {
      expect(viMessages.meetings.series[key]).toBeTruthy();
      expect(en.meetings.series[key]).toBeTruthy();
    }
    expect(viMessages.meetings.series.triage.mine).toContain('Của tôi');
    expect(viMessages.meetings.contextHistory.copyContext).toBe('Sao chép ngữ cảnh trước đó');
    expect(en.meetings.contextHistory.copyContext).toBe('Copy prior context');
  });
});
