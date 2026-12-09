// SPDX-License-Identifier: AGPL-3.0-only
// Personal to-do ICS feed renderer unit tests (#6752, ADR-0067 D-3, RFC 5545).
import { describe, expect, it } from 'vitest';
import { renderTodoFeedIcs, type NotesTodoFeed } from '../src/notes-todo-feed.ts';

const unfold = (text: string) => text.replace(/\r\n /g, '');
const octets = (line: string) => Buffer.byteLength(line, 'utf8');
const NOW = new Date('2026-12-06T03:00:00Z');

const baseFeed: NotesTodoFeed = {
  slug: 'van-phong',
  name: 'Văn phòng; Hà Nội',
  includeTitles: false,
  events: [
    {
      id: '0192f0a0-0000-7000-8000-000000000001',
      dueOn: '2026-12-08',
      dueAt: null,
      durationMinutes: null,
      revision: 1,
      title: 'Gọi khách hàng A; ký hợp đồng, gửi\r\nbản nháp',
    },
    {
      id: '0192f0a0-0000-7000-8000-000000000002',
      dueOn: '2026-12-09',
      dueAt: '2026-12-09T02:00:00.000Z',
      durationMinutes: 45,
      revision: 3,
      title: 'Soát sổ cái tháng 11, quý IV; kiểm tra \\ hóa đơn',
    },
  ],
};

describe('notes todo feed renderer (#6752)', () => {
  it('masks to-do titles by default and emits RFC 5545 all-day and timed VEVENTs with 15m refresh', () => {
    const ics = renderTodoFeedIcs(baseFeed, 'https://app.ludy.vn/', NOW, 'Ludy');
    expect(ics.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n')).toBe(true);
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    for (const line of ics.split('\r\n')) expect(octets(line)).toBeLessThanOrEqual(75);

    const lines = unfold(ics).split('\r\n');
    expect(lines).toContain('X-WR-CALNAME:Việc của tôi (Văn phòng\\; Hà Nội) - Ludy');
    expect(lines).toContain('REFRESH-INTERVAL;VALUE=DURATION:PT15M');
    expect(lines).toContain('X-PUBLISHED-TTL:PT15M');
    expect(lines.filter((l) => l === 'BEGIN:VEVENT')).toHaveLength(2);

    const firstStart = lines.indexOf('BEGIN:VEVENT');
    const firstEnd = lines.indexOf('END:VEVENT', firstStart);
    expect(lines.slice(firstStart, firstEnd + 1)).toEqual([
      'BEGIN:VEVENT',
      'UID:feed-todo-0192f0a0-0000-7000-8000-000000000001@ludy',
      'SEQUENCE:1',
      'DTSTAMP:20261206T030000Z',
      'DTSTART;VALUE=DATE:20261208',
      'DTEND;VALUE=DATE:20261209',
      'SUMMARY:Bận - Việc cá nhân',
      'DESCRIPTION:Mở trong Ludy: https://app.ludy.vn/o/van-phong/my-work',
      'STATUS:CONFIRMED',
      'URL:https://app.ludy.vn/o/van-phong/my-work',
      'END:VEVENT',
    ]);

    const secondStart = lines.indexOf('BEGIN:VEVENT', firstEnd + 1);
    const secondEnd = lines.indexOf('END:VEVENT', secondStart);
    expect(lines.slice(secondStart, secondEnd + 1)).toEqual([
      'BEGIN:VEVENT',
      'UID:feed-todo-0192f0a0-0000-7000-8000-000000000002@ludy',
      'SEQUENCE:3',
      'DTSTAMP:20261206T030000Z',
      'DTSTART:20261209T020000Z',
      'DTEND:20261209T024500Z',
      'SUMMARY:Bận - Việc cá nhân',
      'DESCRIPTION:Mở trong Ludy: https://app.ludy.vn/o/van-phong/my-work',
      'STATUS:CONFIRMED',
      'URL:https://app.ludy.vn/o/van-phong/my-work',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER:-PT10M',
      'DESCRIPTION:Bận - Việc cá nhân',
      'END:VALARM',
      'END:VEVENT',
    ]);
  });

  it('includes escaped single-line titles only when includeTitles is true and supports English fallback', () => {
    const ics = renderTodoFeedIcs({ ...baseFeed, includeTitles: true }, 'https://app.ludy.vn', NOW, 'Ludy');
    for (const line of ics.split('\r\n')) expect(octets(line)).toBeLessThanOrEqual(75);
    const lines = unfold(ics).split('\r\n');
    expect(lines).toContain('SUMMARY:Gọi khách hàng A\\; ký hợp đồng\\, gửi bản nháp');
    expect(lines).toContain('SUMMARY:Soát sổ cái tháng 11\\, quý IV\\; kiểm tra \\\\ hóa đơn');

    // Timed event emits VALARM with escaped title when includeTitles is true; all-day event emits no VALARM.
    expect(lines.filter((l) => l === 'BEGIN:VALARM')).toHaveLength(1);
    expect(lines).toContain('TRIGGER:-PT10M');
    expect(lines).toContain('DESCRIPTION:Soát sổ cái tháng 11\\, quý IV\\; kiểm tra \\\\ hóa đơn');

    const enMasked = renderTodoFeedIcs(
      { ...baseFeed, includeTitles: false },
      'https://app.ludy.vn',
      NOW,
      'Ludy',
      'en',
    );
    const enLines = unfold(enMasked).split('\r\n');
    expect(enLines).toContain('SUMMARY:Busy - Personal to-do');
    expect(enLines.filter((l) => l === 'BEGIN:VALARM')).toHaveLength(1);
    expect(enLines).toContain('DESCRIPTION:Busy - Personal to-do');
    expect(enMasked).not.toContain('Soát sổ cái');
    expect(enMasked).not.toContain('Gọi khách hàng');
  });

  it('skips events with malformed dueOn or dueAt values cleanly', () => {
    const ics = renderTodoFeedIcs(
      {
        ...baseFeed,
        events: [
          { ...baseFeed.events[0]!, dueOn: 'bad-date' },
          { ...baseFeed.events[1]!, dueAt: 'not-a-timestamp' },
        ],
      },
      'http://localhost:8080',
      NOW,
    );
    expect(ics.includes('BEGIN:VEVENT')).toBe(false);
  });
});
