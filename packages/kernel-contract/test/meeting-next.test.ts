// SPDX-License-Identifier: AGPL-3.0-only
// The next meeting proposed from the published minutes (Meetings #6186): which items name a meeting, which days are worth proposing, the defaults of the card and the title of the block. The day comes only from an
// item's `whenDate`; the words only choose which of those items is about a meeting.
import { describe, expect, it } from 'vitest';
import {
  NEXT_MEETING_CANDIDATES_MAX,
  NEXT_MEETING_DAYS_MAX,
  nextMeetingCandidates,
  nextMeetingDefaults,
  nextMeetingTitle,
  nextMeetingWordIn,
  zNextMeetingConfirm,
} from '../src/index.ts';

const item = (title: string, whenDate: string | null, when = '') => ({ title, when, whenDate });
const ID = '11111111-1111-4111-8111-111111111111';

describe('nextMeetingWordIn', () => {
  it('finds the phrases that name a meeting, with or without accents and in any case', () => {
    for (const text of ['Họp lại với khách A', 'HỌP LẠI VỚI KHÁCH A', 'hop lai voi khach A', 'Cuộc họp giao ban tuần sau', 'Hẹn gặp anh Nam', 'Gặp lại chị Lan', 'Gặp khách hàng mới', 'Weekly meeting', 'Team standup', 'Họp với nhà cung cấp', 'Giao ban đầu tuần']) {
      expect(nextMeetingWordIn(text), text).toBe(true);
    }
  });

  it('does not take other uses of the same words for a meeting', () => {
    for (const text of ['Gặp khó khăn với nhà cung cấp', 'Gặp lỗi khi đăng nhập', 'Gặp vấn đề về giá', 'Review the code of the invoice module', 'Rà soát hợp đồng với khách', 'Hợp đồng số 12 cần ký', 'Hợp lý hóa chi phí', 'Hợp tác với đối tác', 'Sync data to the ERP', 'Check in the stock', 'Catch up on invoices', 'Gửi báo giá']) {
      expect(nextMeetingWordIn(text), text).toBe(false);
    }
  });
});

describe('nextMeetingCandidates', () => {
  const today = '2026-12-03';

  it('proposes the whenDate of an item that names a meeting, earliest first, one for each day', () => {
    const items = [item('Họp lại với khách A', '2026-12-10'), item('Gặp lại chị Lan', '2026-12-08'), item('Hẹn khách B', '2026-12-10'), item('Gửi báo giá', '2026-12-05')];
    expect(nextMeetingCandidates(items, today)).toEqual([
      { day: '2026-12-08', itemTitle: 'Gặp lại chị Lan' },
      { day: '2026-12-10', itemTitle: 'Họp lại với khách A' },
    ]);
  });

  it('reads the meeting word in the "when" words too, but the day only from whenDate', () => {
    expect(nextMeetingCandidates([item('Chuẩn bị báo cáo', '2026-12-09', 'họp giao ban sáng thứ Tư')], today)).toEqual([{ day: '2026-12-09', itemTitle: 'Chuẩn bị báo cáo' }]);
    // The words say a day and a meeting, but no whenDate was read from them: nothing is proposed, whatever the text says.
    expect(nextMeetingCandidates([item('Họp lại với khách A', null, 'thứ Ba tuần sau 10h')], today)).toEqual([]);
    expect(nextMeetingCandidates([item('Họp lại ngày 2026-12-09', null, '2026-12-09')], today)).toEqual([]);
  });

  it('gives nothing for a false friend without a day, and with a day only the item that names a meeting', () => {
    expect(nextMeetingCandidates([item('Gặp khó khăn với nhà cung cấp', null), item('Review the code', null)], today)).toEqual([]);
    expect(nextMeetingCandidates([item('Gặp khó khăn với nhà cung cấp', '2026-12-09'), item('Review the code', '2026-12-09')], today)).toEqual([]);
    expect(nextMeetingCandidates([item('Hợp đồng số 12', '2026-12-09')], today)).toEqual([]);
  });

  it('keeps to today and the next 180 days, and to well-formed days', () => {
    const days = ['2026-12-02', '2026-12-03', '2027-06-01', '2027-06-02', '2026-13-01', '2026-02-31', 'tomorrow', '2026-12-3'];
    const found = nextMeetingCandidates(days.map((d) => item('Họp lại', d)), today).map((c) => c.day);
    // 2026-12-03 + 180 days is 2027-06-01.
    expect(found).toEqual(['2026-12-03', '2027-06-01']);
    expect(NEXT_MEETING_DAYS_MAX).toBe(180);
    expect(nextMeetingCandidates([item('Họp lại', '2026-12-09')], 'not a day')).toEqual([]);
  });

  it('offers at most five days', () => {
    const items = Array.from({ length: 9 }, (_, i) => item('Họp lại', `2026-12-${String(10 + i).padStart(2, '0')}`));
    expect(nextMeetingCandidates(items, today)).toHaveLength(NEXT_MEETING_CANDIDATES_MAX);
  });
});

describe('nextMeetingDefaults', () => {
  it('starts at the time of day of this meeting in Vietnam, to five minutes, and lasts as long as it did, to half an hour', () => {
    // 02:03 UTC is 09:03 in Vietnam.
    expect(nextMeetingDefaults(new Date('2026-12-03T02:03:00.000Z'), 47 * 60)).toEqual({ startMinute: 9 * 60 + 5, lengthMinutes: 60 });
    expect(nextMeetingDefaults(new Date('2026-12-03T07:30:00.000Z'), 20 * 60)).toEqual({ startMinute: 14 * 60 + 30, lengthMinutes: 30 });
    expect(nextMeetingDefaults(new Date('2026-12-03T07:30:00.000Z'), 5 * 3600)).toEqual({ startMinute: 14 * 60 + 30, lengthMinutes: 120 });
  });

  it('falls back to nine o\'clock and an hour when the meeting has neither, and never starts past the last slot of the day', () => {
    expect(nextMeetingDefaults(null, null)).toEqual({ startMinute: 540, lengthMinutes: 60 });
    expect(nextMeetingDefaults(new Date('nope'), Number.NaN)).toEqual({ startMinute: 540, lengthMinutes: 60 });
    // 16:58 UTC is 23:58 in Vietnam: rounded up it would be midnight, which is the next day.
    expect(nextMeetingDefaults(new Date('2026-12-03T16:58:00.000Z'), null).startMinute).toBe(24 * 60 - 5);
  });
});

describe('nextMeetingTitle', () => {
  it('uses the meeting\'s own title only when the whole organization reads the meeting', () => {
    expect(nextMeetingTitle({ visibility: 'org', language: 'vi', title: 'Họp giao ban' })).toBe('Họp tiếp: Họp giao ban');
    expect(nextMeetingTitle({ visibility: 'org', language: 'en', title: 'Weekly sync' })).toBe('Next meeting: Weekly sync');
    expect(nextMeetingTitle({ visibility: 'attendees', language: 'vi', title: 'Họp lương thưởng riêng' })).toBe('Họp tiếp');
    expect(nextMeetingTitle({ visibility: 'attendees', language: 'en', title: 'Salary talk' })).toBe('Next meeting');
    expect(nextMeetingTitle({ visibility: 'anything else', language: 'vi', title: 'Một tiêu đề' })).toBe('Họp tiếp');
  });

  it('cleans the spaces and cuts a long title to what a calendar title holds', () => {
    expect(nextMeetingTitle({ visibility: 'org', language: 'vi', title: '  Họp   giao\n ban  ' })).toBe('Họp tiếp: Họp giao ban');
    expect(nextMeetingTitle({ visibility: 'org', language: 'vi', title: '   ' })).toBe('Họp tiếp');
    const long = nextMeetingTitle({ visibility: 'org', language: 'vi', title: 'x'.repeat(500) });
    expect(Array.from(long)).toHaveLength(200);
  });
});

describe('zNextMeetingConfirm', () => {
  const base = { meetingId: ID, day: '2026-12-10', startMinute: 540, lengthMinutes: 60, confirmed: true } as const;

  it('takes a day, a start and a length in steps of five minutes, and the recorder\'s own confirmation', () => {
    expect(zNextMeetingConfirm.safeParse(base).success).toBe(true);
    expect(zNextMeetingConfirm.safeParse({ ...base, confirmed: false }).success).toBe(false);
    const { confirmed: _omit, ...unconfirmed } = base;
    expect(zNextMeetingConfirm.safeParse(unconfirmed).success).toBe(false);
    expect(zNextMeetingConfirm.safeParse({ ...base, startMinute: 541 }).success).toBe(false);
    expect(zNextMeetingConfirm.safeParse({ ...base, startMinute: 1440 }).success).toBe(false);
    expect(zNextMeetingConfirm.safeParse({ ...base, lengthMinutes: 10 }).success).toBe(false);
    expect(zNextMeetingConfirm.safeParse({ ...base, lengthMinutes: 245 }).success).toBe(false);
    expect(zNextMeetingConfirm.safeParse({ ...base, day: '10/12/2026' }).success).toBe(false);
    expect(zNextMeetingConfirm.safeParse({ ...base, title: 'Một tiêu đề tự đặt' }).success).toBe(false);
  });
});
