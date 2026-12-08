// SPDX-License-Identifier: AGPL-3.0-only
// The next meeting proposed from the published minutes (Meetings #6186): which items name a meeting, which days are worth proposing, the defaults of the card and the title of the block. The day comes only from an
// item's `whenDate`; the words only choose which of those items is about a meeting.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKING_HOURS,
  NEXT_MEETING_CANDIDATES_MAX,
  NEXT_MEETING_DAYS_MAX,
  NEXT_MEETING_FREE_DAYS_AHEAD,
  NEXT_MEETING_FREE_DAYS_MAX,
  NEXT_MEETING_TIME_ZONE,
  nextMeetingCandidates,
  nextMeetingDefaults,
  nextMeetingFreeDays,
  nextMeetingFreeRange,
  nextMeetingTitle,
  nextMeetingWordIn,
  zNextMeetingConfirm,
  zNextMeetingStatus,
  zonedInstant,
  type WorkingHours,
} from '../src/index.ts';

const item = (title: string, whenDate: string | null, when = '') => ({ title, when, whenDate });
const ID = '11111111-1111-4111-8111-111111111111';

describe('nextMeetingWordIn', () => {
  it('finds the phrases that name a meeting, with or without accents, in any case, with any spacing', () => {
    for (const text of [
      'Họp lại với khách A',
      'HỌP LẠI VỚI KHÁCH A',
      'hop lai voi khach A',
      'Cuộc họp giao ban tuần sau',
      'Hẹn gặp anh Nam',
      'Gặp lại chị Lan',
      'Gặp khách hàng mới',
      'Weekly meeting',
      'Team standup',
      'Daily stand-up',
      'Họp  lại\u00a0với khách',
      'Họp triển khai',
      'Họp ban giám đốc',
      'Họp thứ Sáu',
      'họp lúc 9h với khách',
      'họp để chốt phương án',
      'Họp với nhà cung cấp',
      'Giao ban đầu tuần',
      'Call with client',
    ]) {
      expect(nextMeetingWordIn(text), text).toBe(true);
    }
  });

  it('does not take the other words that sound or fold the same for a meeting', () => {
    for (const text of [
      'Gặp khó khăn với nhà cung cấp',
      'Gặp lỗi khi đăng nhập',
      'Gặp vấn đề về giá',
      'Review the code of the invoice module',
      'Rà soát hợp đồng với khách',
      'Hợp đồng số 12 cần ký',
      'Hợp lý hóa chi phí',
      'Hợp tác với đối tác',
      'Kiểm tra giá phù hợp với ngân sách',
      'Phù hợp quy định mới',
      'Làm chứng nhận hợp quy',
      'phù hợp khách hàng',
      'phu hop voi ngan sach',
      'Mua hộp để quà',
      'Giao bản vẽ cho khách',
      'Giao bàn ghế mới',
      'Giao bán hàng cho đại lý',
      'Hợp lại hai bảng',
      'hop luc voi doi tac',
      'hop de thong nhat',
      'Hẹn trả lời khách',
      'Sync data to the ERP',
      'Check in the stock',
      'Catch up on invoices',
      'Gửi báo giá',
    ]) {
      expect(nextMeetingWordIn(text), text).toBe(false);
    }
  });

  it('does not take the paperwork of a meeting for the meeting: its due day is not the meeting\'s', () => {
    for (const text of ['Gửi biên bản cuộc họp cho khách', 'Chuẩn bị tài liệu cho cuộc họp', 'Chuẩn bị họp lại với khách A', 'Send meeting notes by Friday', 'Prepare the meeting with Acme', 'Meeting minutes for the board']) {
      expect(nextMeetingWordIn(text), text).toBe(false);
    }
  });

  it('reads the dot-below letter whatever the normalization of the text', () => {
    const decomposed = 'Ho' + String.fromCodePoint(0x0323) + 'p lại';
    expect(nextMeetingWordIn(decomposed)).toBe(true);
  });

  it('reads "giao ban" as a meeting however it is cased, spaced or hyphenated, and not "giao bản", "giao bàn" or "giao bán" (#7564)', () => {
    for (const text of ['Giao ban', 'GIAO BAN đầu tuần', 'giao-ban tuần', 'Giao  ban\u00a0sáng thứ Hai', 'Giao ban tuần sau', 'giao ban']) expect(nextMeetingWordIn(text), text).toBe(true);
    // The same words as NFD text keep their accents apart.
    for (const text of ['Giao ba\u0309n ve\u0303 cho khách', 'Giao ba\u0300n ghế', 'Giao ba\u0301n hàng']) expect(nextMeetingWordIn(text), text).toBe(false);
    // Upper case, decomposed: "GIAO BẢN" (a drawing) is not the meeting, and "GIAO BAN" is.
    expect(nextMeetingWordIn('GIAO BA\u0309N VE\u0303 CHO KHÁCH'), 'GIAO BẢN NFD').toBe(false);
    expect(nextMeetingWordIn('GIAO BAN ĐẦU TUẦN')).toBe(true);
    // A text typed with no accents at all cannot be told apart and is read as the meeting, as "hop lai" is.
    expect(nextMeetingWordIn('giao ban ve cho khach')).toBe(true);
  });

  it('does not read "giao ban" when a combining mark that cannot be composed follows "ban" (#7585)', () => {
    // "n" with a hook above has no precomposed letter, so after NFC the mark stays a separate character: it is part of the word, not a space.
    for (const text of ['Giao ban\u0309 tuần sau', 'giao ban\u0309', 'Giao ban\u0309\u0323 sáng']) expect(nextMeetingWordIn(text), text).toBe(false);
    // The plain words next to such a mark elsewhere in the text are still read.
    expect(nextMeetingWordIn('Giao ban sáng nay, ghi chu\u0309')).toBe(true);
  });
});

describe('nextMeetingCandidates', () => {
  const today = '2026-12-03';

  it('does not propose a day for a "giao bản" or "giao bàn" item (#7564)', () => {
    expect(nextMeetingCandidates([item('Giao bản vẽ cho khách', '2026-12-09'), item('Giao bàn ghế', '2026-12-09')], today)).toEqual([]);
  });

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

  it('proposes the day of a paperwork item whose "when" words name a meeting, and none for one whose words name no meeting (#7563)', () => {
    // "Prepare the report" for "the Wednesday giao ban": that meeting exists on that day, so the day is right to offer.
    expect(nextMeetingCandidates([item('Gửi biên bản cuộc họp', '2026-12-12', 'sau cuộc họp thứ Sáu')], today)).toEqual([{ day: '2026-12-12', itemTitle: 'Gửi biên bản cuộc họp' }]);
    // The paperwork alone, with no meeting named anywhere, is not a meeting.
    expect(nextMeetingCandidates([item('Gửi biên bản', '2026-12-12', 'thứ Sáu')], today)).toEqual([]);
    expect(nextMeetingCandidates([item('Chuẩn bị tài liệu', '2026-12-12', 'trước thứ Sáu'), item('Send the minutes', '2026-12-12', 'by Friday')], today)).toEqual([]);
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
    // A day that is not on the calendar is not a day, whatever today is (2026-02-31 would read as 2026-03-03).
    expect(nextMeetingCandidates([item('Họp lại', '2026-02-31')], '2026-02-01')).toEqual([]);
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
    expect(long).toHaveLength(200);
    // Counted in UTF-16 units, as the calendar's own limit is, and never cut inside an emoji.
    const emoji = nextMeetingTitle({ visibility: 'org', language: 'vi', title: '\u{1f600}'.repeat(300) });
    expect(emoji.length).toBeLessThanOrEqual(200);
    expect(/[\ud800-\udbff]$/u.test(emoji)).toBe(false);
  });
});

// Free days of the recorder's own calendar (#7679). 2026-12-07 is a Monday; the default hours are Monday to Friday, 8:00 to 17:00, Vietnam time.
describe('nextMeetingFreeDays', () => {
  const vn = (day: string, minute: number): number => zonedInstant(NEXT_MEETING_TIME_ZONE, day, minute);
  const monday = vn('2026-12-07', 10 * 60);
  const base = { hours: DEFAULT_WORKING_HOURS, busy: [], now: monday, lengthMinutes: 60, preferredStartMinute: 9 * 60 } as const;
  const free = (over: Partial<Parameters<typeof nextMeetingFreeDays>[0]> = {}, max?: number) => nextMeetingFreeDays({ ...base, ...over }, max);

  it('offers the next three working days of an empty calendar, each at the time of the meeting, and never today', () => {
    expect(free()).toEqual([
      { day: '2026-12-08', startMinute: 540 },
      { day: '2026-12-09', startMinute: 540 },
      { day: '2026-12-10', startMinute: 540 },
    ]);
    expect(NEXT_MEETING_FREE_DAYS_MAX).toBe(3);
    // Free later today, but a next meeting is offered from tomorrow.
    expect(free().some((d) => d.day === '2026-12-07')).toBe(false);
  });

  it('takes the free slot nearest the time of the meeting on a busy day, and skips a day with none', () => {
    const busy = [
      { start: vn('2026-12-08', 8 * 60), end: vn('2026-12-08', 12 * 60) },
      { start: vn('2026-12-09', 0), end: vn('2026-12-10', 0) },
      // A day that is busy but for the last hour of the working day.
      { start: vn('2026-12-10', 8 * 60), end: vn('2026-12-10', 16 * 60) },
    ];
    expect(free({ busy })).toEqual([
      { day: '2026-12-08', startMinute: 12 * 60 },
      { day: '2026-12-10', startMinute: 16 * 60 },
      { day: '2026-12-11', startMinute: 540 },
    ]);
  });

  it('puts a slot that only touches a busy block still free, and one that overlaps it by a minute not', () => {
    // A block from 10:00: the slot 9:00 to 10:00 only touches it, so nine o'clock is offered as it is.
    const touching = [{ start: vn('2026-12-08', 10 * 60), end: vn('2026-12-08', 11 * 60) }];
    expect(free({ busy: touching })[0]).toEqual({ day: '2026-12-08', startMinute: 9 * 60 });
    // A block from 9:59 overlaps that slot by a minute: the latest start that still ends by 9:59 is 8:55.
    const overlapping = [{ start: vn('2026-12-08', 9 * 60 + 59), end: vn('2026-12-08', 11 * 60) }];
    expect(free({ busy: overlapping })[0]).toEqual({ day: '2026-12-08', startMinute: 8 * 60 + 55 });
  });

  it('keeps to working days: no Saturday, no Sunday, no public holiday', () => {
    // Thursday 2026-12-10: the next days are Friday, then Monday and Tuesday.
    expect(free({ now: vn('2026-12-10', 10 * 60) }).map((d) => d.day)).toEqual(['2026-12-11', '2026-12-14', '2026-12-15']);
    // Wednesday 2026-12-30: 1 January is a public holiday.
    expect(free({ now: vn('2026-12-30', 10 * 60) }).map((d) => d.day)).toEqual(['2026-12-31', '2027-01-04', '2027-01-05']);
  });

  it('follows the saved working hours of the recorder, in any zone, and reads the day and the start in Vietnam', () => {
    const wednesdays: WorkingHours = { timeZone: NEXT_MEETING_TIME_ZONE, windows: [{ weekday: 3, start: 14 * 60, end: 16 * 60 }] };
    expect(free({ hours: wednesdays })).toEqual([
      { day: '2026-12-09', startMinute: 14 * 60 },
      { day: '2026-12-16', startMinute: 14 * 60 },
    ]);
    // Paris 9:00 to 17:00 in winter is 15:00 to 23:00 in Vietnam.
    const paris: WorkingHours = { timeZone: 'Europe/Paris', windows: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, start: 9 * 60, end: 17 * 60 })) };
    expect(free({ hours: paris })[0]).toEqual({ day: '2026-12-08', startMinute: 15 * 60 });
  });

  it('gives none when the length does not fit a window, when a window is off the five-minute step, and when the whole range is busy', () => {
    expect(free({ lengthMinutes: 240, hours: { timeZone: NEXT_MEETING_TIME_ZONE, windows: [{ weekday: 2, start: 8 * 60, end: 11 * 60 }] } })).toEqual([]);
    // 8:03 to 10:00: every slot starts at 8:03 plus five minutes, never on the step the confirm takes.
    expect(free({ hours: { timeZone: NEXT_MEETING_TIME_ZONE, windows: [{ weekday: 2, start: 8 * 60 + 3, end: 10 * 60 }] } })).toEqual([]);
    const range = nextMeetingFreeRange(monday);
    expect(free({ busy: [{ start: range.from - 1_000, end: range.to + 1_000 }] })).toEqual([]);
    expect(free({ hours: { timeZone: NEXT_MEETING_TIME_ZONE, windows: [] } })).toEqual([]);
  });

  it('looks from tomorrow for fourteen days, and gives at most the asked number of days', () => {
    expect(NEXT_MEETING_FREE_DAYS_AHEAD).toBe(14);
    const range = nextMeetingFreeRange(monday);
    expect(range.from).toBe(vn('2026-12-08', 0));
    expect(range.to).toBe(vn('2026-12-22', 0));
    // The fourteen days hold ten working days.
    expect(free({}, NEXT_MEETING_FREE_DAYS_AHEAD).map((d) => d.day)).toEqual([
      '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-21',
    ]);
    expect(free({}, 1)).toHaveLength(1);
    expect(free({}, 0)).toEqual([]);
  });

  it('takes the Vietnam day at 17:30 UTC, when it is already tomorrow there', () => {
    // 2026-12-07 17:30 UTC is 2026-12-08 00:30 in Vietnam: "tomorrow" is 2026-12-09.
    expect(free({ now: Date.UTC(2026, 11, 7, 17, 30) }).map((d) => d.day)).toEqual(['2026-12-09', '2026-12-10', '2026-12-11']);
  });
});

describe('zNextMeetingStatus', () => {
  const status = { meetingId: ID, candidates: [], suggestions: [], startMinute: 540, lengthMinutes: 60, title: 'Họp tiếp', agenda: [] };

  it('holds at most three suggestions, each a day with the start of its slot', () => {
    const one = { day: '2026-12-08', startMinute: 540, added: false };
    expect(zNextMeetingStatus.safeParse({ ...status, suggestions: [one, one, one] }).success).toBe(true);
    expect(zNextMeetingStatus.safeParse({ ...status, suggestions: [one, one, one, one] }).success).toBe(false);
    expect(zNextMeetingStatus.safeParse({ ...status, suggestions: [{ ...one, startMinute: 1440 }] }).success).toBe(false);
    expect(zNextMeetingStatus.safeParse({ ...status, suggestions: [{ ...one, itemTitle: 'x' }] }).success).toBe(false);
    const { suggestions: _omit, ...without } = status;
    expect(zNextMeetingStatus.safeParse(without).success).toBe(false);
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
