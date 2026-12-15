// SPDX-License-Identifier: AGPL-3.0-only
// "What to do first" on the Open actions tab (#8899): the pure code both sides use. The code order (overdue first, then the nearest due date, then the rows with no date; a row nobody holds before one somebody holds),
// where a row stands against today, which rows may be given to the model (never one that holds a contact detail), and the rows numbered for Vy.
import { describe, expect, it } from 'vitest';
import {
  OPEN_FOCUS_PICKS_MAX,
  OPEN_FOCUS_ROWS_MAX,
  openFocusDue,
  openFocusEligible,
  openFocusFallback,
  openFocusLines,
  openFocusRanked,
  zOpenFocusAnswer,
  zOpenFocusAsk,
  type OpenActionItemRow,
} from '../src/index.ts';

const TODAY = '2026-12-15';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const row = (n: number, over: Partial<OpenActionItemRow> = {}): OpenActionItemRow => ({
  id: id(n),
  meetingId: id(900 + n),
  meetingTitle: `Họp số ${n}`,
  heldAt: '2026-12-01T02:00:00.000Z',
  title: `Việc số ${n}`,
  who: '',
  whoUserId: null,
  assigneeSeat: null,
  when: '',
  whenDate: null,
  overdue: false,
  assigned: false,
  taskStatus: null,
  flags: [],
  clean: false,
  links: [],
  isRecorder: false,
  ...over,
});

describe('zOpenFocusAsk', () => {
  it('takes the tab\'s filters and nothing of its paging', () => {
    expect(zOpenFocusAsk.parse({})).toEqual({});
    expect(zOpenFocusAsk.parse({ ownerScope: 'mine', overdueOnly: true, q: 'báo giá' })).toEqual({ ownerScope: 'mine', overdueOnly: true, q: 'báo giá' });
    expect(zOpenFocusAsk.safeParse({ limit: 5 }).success).toBe(false);
    expect(zOpenFocusAsk.safeParse({ offset: 5 }).success).toBe(false);
    expect(zOpenFocusAsk.safeParse({ other: 1 }).success).toBe(false);
  });
});

describe('openFocusEligible', () => {
  it('keeps a row with no flag and no contact detail, and a date written in a due text', () => {
    expect(openFocusEligible(row(1))).toBe(true);
    expect(openFocusEligible(row(1, { who: 'Lan', when: 'hạn 2026-12-18' }))).toBe(true);
  });

  it('never offers a row with the contact flag, or a link, an address or a phone number in its title, owner or due text', () => {
    expect(openFocusEligible(row(1, { flags: ['contact_in_title'] }))).toBe(false);
    expect(openFocusEligible(row(1, { title: 'Gọi khách theo số 0901 234 567' }))).toBe(false);
    expect(openFocusEligible(row(1, { title: 'Gửi cho khach@example.com' }))).toBe(false);
    expect(openFocusEligible(row(1, { who: 'Lan 0901234567' }))).toBe(false);
    expect(openFocusEligible(row(1, { when: 'xem https://example.test/hạn' }))).toBe(false);
    // The other flag is not a contact detail.
    expect(openFocusEligible(row(1, { flags: ['asked_aloud'] }))).toBe(true);
  });

  it('reads a row as it would be sent: a number split by a no-break, narrow no-break, thin, ideographic or zero-width space, or written full-width, is still a phone number', () => {
    const number = '0901 234 567';
    for (const space of ['\u00A0', '\u202F', '\u2009', '\u2007', '\u3000', '\u2028', '\u00AD', '\u200B', '\u2060', '\uFEFF']) {
      const split = number.replaceAll(' ', space);
      expect(openFocusEligible(row(1, { title: `Gọi khách theo số ${split}` })), `title ${JSON.stringify(space)}`).toBe(false);
      expect(openFocusEligible(row(1, { who: `Lan ${split}` })), `who ${JSON.stringify(space)}`).toBe(false);
      expect(openFocusEligible(row(1, { when: `gọi ${split}` })), `when ${JSON.stringify(space)}`).toBe(false);
    }
    expect(openFocusEligible(row(1, { title: 'Gọi 0901234567' }))).toBe(false);
    expect(openFocusEligible(row(1, { title: 'Gửi cho khach＠example.com' }))).toBe(false);
    // A digit run with a zero-width space inside a plain figure that is not a phone number stays offered.
    expect(openFocusEligible(row(1, { title: 'Chốt 15\u00A0xe giao hàng' }))).toBe(true);
  });
});

describe('openFocusDue', () => {
  it('says overdue, this week (today and the next six days), later or none', () => {
    expect(openFocusDue({ overdue: true, whenDate: '2026-12-10' }, TODAY)).toBe('overdue');
    expect(openFocusDue({ overdue: false, whenDate: '2026-12-15' }, TODAY)).toBe('this_week');
    expect(openFocusDue({ overdue: false, whenDate: '2026-12-21' }, TODAY)).toBe('this_week');
    expect(openFocusDue({ overdue: false, whenDate: '2026-12-22' }, TODAY)).toBe('later');
    expect(openFocusDue({ overdue: false, whenDate: null }, TODAY)).toBe('none');
    // A list read a moment before midnight may call a row not overdue that is past today by the time of the answer.
    expect(openFocusDue({ overdue: false, whenDate: '2026-12-14' }, TODAY)).toBe('overdue');
    // The month and year turn.
    expect(openFocusDue({ overdue: false, whenDate: '2027-01-02' }, '2026-12-28')).toBe('this_week');
    expect(openFocusDue({ overdue: false, whenDate: '2027-01-05' }, '2026-12-28')).toBe('later');
  });
});

describe('openFocusRanked and openFocusFallback', () => {
  const rows = [
    row(1, { whenDate: '2026-12-30', assigned: true }),
    row(2, { whenDate: '2026-12-10', overdue: true, assigned: true }),
    row(3, { whenDate: '2026-12-05', overdue: true }),
    row(4, {}),
    row(5, { assigned: true }),
    row(6, { whenDate: '2026-12-16' }),
    row(7, { whenDate: '2026-12-16', assigned: true }),
  ];

  it('puts overdue first (the longest overdue first), then the nearest due date, then the rows with no date, a row nobody holds before one somebody holds', () => {
    expect(openFocusRanked(rows, TODAY).map((r) => r.id)).toEqual([id(3), id(2), id(6), id(7), id(1), id(4), id(5)]);
  });

  it('keeps the list\'s own order for rows that still tie, and changes nothing it was given', () => {
    const tied = [row(1), row(2), row(3)];
    const before = JSON.stringify(tied);
    expect(openFocusRanked(tied, TODAY).map((r) => r.id)).toEqual([id(1), id(2), id(3)]);
    expect(JSON.stringify(tied)).toBe(before);
  });

  it('shows the first five with no reason, and a row that holds a contact detail may be among them (it is code, nothing goes to the model)', () => {
    const many = [...rows, row(8, { whenDate: '2026-12-01', overdue: true, flags: ['contact_in_title'], title: 'Gọi 0901234567' })];
    const picks = openFocusFallback(many, TODAY);
    expect(picks).toHaveLength(OPEN_FOCUS_PICKS_MAX);
    expect(picks.map((p) => p.id)).toEqual([id(8), id(3), id(2), id(6), id(7)]);
    for (const pick of picks) expect(pick.reason).toBeNull();
    expect(picks[1]).toMatchObject({ id: id(3), meetingId: id(903), meetingTitle: 'Họp số 3', title: 'Việc số 3', whenDate: '2026-12-05', overdue: true, assigned: false });
    expect(openFocusFallback([], TODAY)).toEqual([]);
  });

  it('reads only the first rows of the list', () => {
    const long = Array.from({ length: OPEN_FOCUS_ROWS_MAX + 5 }, (_, i) => row(i + 1, i === OPEN_FOCUS_ROWS_MAX + 1 ? { whenDate: '2026-12-01', overdue: true } : {}));
    expect(openFocusRanked(long, TODAY)).toHaveLength(OPEN_FOCUS_ROWS_MAX);
    expect(openFocusFallback(long, TODAY).some((p) => p.id === id(OPEN_FOCUS_ROWS_MAX + 2))).toBe(false);
  });
});

describe('openFocusLines', () => {
  it('numbers from 1 in the list\'s own order, leaves out a row that holds a contact detail, and gives no owner, due text or meeting', () => {
    const lines = openFocusLines(
      [
        row(1, { title: 'Gửi báo giá\n bản cuối', whenDate: '2026-12-10', overdue: true, who: 'Lan', when: 'thứ sáu' }),
        row(2, { title: 'Gọi 0901234567', flags: ['contact_in_title'] }),
        row(3, { whenDate: '2026-12-18', assigned: true }),
        row(4, { who: 'Nam 0901234567' }),
        row(5, {}),
      ],
      TODAY,
    );
    expect(lines).toEqual([
      { n: 1, id: id(1), title: 'Gửi báo giá bản cuối', due: '2026-12-10', state: 'overdue', assigned: false },
      { n: 2, id: id(3), title: 'Việc số 3', due: '2026-12-18', state: 'this_week', assigned: true },
      { n: 3, id: id(5), title: 'Việc số 5', due: null, state: 'none', assigned: false },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/Lan|thứ sáu|Họp số/u);
  });

  it('reads only the first rows: a row past the fiftieth is never numbered', () => {
    const long = Array.from({ length: OPEN_FOCUS_ROWS_MAX + 3 }, (_, i) => row(i + 1));
    const lines = openFocusLines(long, TODAY);
    expect(lines).toHaveLength(OPEN_FOCUS_ROWS_MAX);
    expect(lines[OPEN_FOCUS_ROWS_MAX - 1]?.n).toBe(OPEN_FOCUS_ROWS_MAX);
  });
});

describe('zOpenFocusAnswer', () => {
  it('holds picks as the panel shows them and counts, nothing else', () => {
    const answer = { by: 'rules', why: 'off', picks: openFocusFallback([row(1, { whenDate: '2026-12-16' })], TODAY), rows: 1, offered: 1, more: false, dropped: 0 };
    expect(zOpenFocusAnswer.parse(answer)).toEqual(answer);
    expect(zOpenFocusAnswer.safeParse({ ...answer, extra: 1 }).success).toBe(false);
    expect(zOpenFocusAnswer.safeParse({ ...answer, picks: Array.from({ length: 6 }, () => answer.picks[0]) }).success).toBe(false);
    expect(zOpenFocusAnswer.safeParse({ ...answer, why: 'other' }).success).toBe(false);
  });
});
