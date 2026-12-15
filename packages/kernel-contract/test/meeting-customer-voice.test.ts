// SPDX-License-Identifier: AGPL-3.0-only
// "Khách nói gì tháng này" (#9050): the pure code both sides use. Which facts may be given to the model (never one that holds a contact detail), how they are numbered for Vy, the meetings a theme stands on (counted
// from its citations by code) and the code-only list of tracked words per customer meeting.
import { describe, expect, it } from 'vitest';
import {
  CUSTOMER_VOICE_CITES_MAX,
  CUSTOMER_VOICE_FACTS_MAX,
  CUSTOMER_VOICE_FACTS_PER_MEETING_MAX,
  customerVoiceEligible,
  customerVoiceEligibleCount,
  customerVoiceLines,
  customerVoiceTerms,
  customerVoiceThemeOf,
  zCustomerVoiceAnswer,
  zCustomerVoiceFacts,
  type CustomerVoiceFacts,
  type CustomerVoiceMeeting,
} from '../src/index.ts';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const meeting = (n: number, over: Partial<CustomerVoiceMeeting> = {}): CustomerVoiceMeeting => ({
  meetingId: id(n),
  title: `Họp khách ${n}`,
  startedAt: `2026-12-${String(10 + n).padStart(2, '0')}T02:00:00.000Z`,
  facts: [`Khách ${n} thấy giá cao`],
  hits: [],
  ...over,
});
const facts = (meetings: CustomerVoiceMeeting[]): CustomerVoiceFacts => ({ meetings, cut: false, empty: meetings.length === 0 });

describe('customerVoiceEligible', () => {
  it('keeps a plain fact and a date or an amount written in it', () => {
    expect(customerVoiceEligible('Khách thấy giá cao')).toBe(true);
    expect(customerVoiceEligible('Khách hẹn ngày 2026-12-18, báo giá 120.000.000 đồng')).toBe(true);
  });

  it('never offers a fact with a link, an address or a phone number, however it is spaced', () => {
    expect(customerVoiceEligible('Gọi khách theo số 0901 234 567')).toBe(false);
    expect(customerVoiceEligible('Gửi cho khach@example.com')).toBe(false);
    expect(customerVoiceEligible('Xem https://example.com/bao-gia')).toBe(false);
    // A no-break space and a zero-width space inside the number do not hide it.
    expect(customerVoiceEligible('Gọi 0901 234 567')).toBe(false);
    expect(customerVoiceEligible('Gọi 0901​234​567')).toBe(false);
  });

  it('is read alone: a number split over lines is the lines\' business (see customerVoiceLines)', () => {
    expect(customerVoiceEligible('SĐT: 090')).toBe(true);
    expect(customerVoiceEligible('1234567')).toBe(true);
  });

  it('refuses a blank fact', () => {
    expect(customerVoiceEligible('')).toBe(false);
    expect(customerVoiceEligible('   ')).toBe(false);
  });
});

describe('customerVoiceLines', () => {
  it('numbers the eligible facts from 1 in rounds over the meetings (newest first), each with its meeting and Vietnam day', () => {
    const lines = customerVoiceLines(
      facts([meeting(2, { facts: ['Khách chê giá', 'Gọi 0901 234 567', 'Khách cần giao nhanh'] }), meeting(1, { startedAt: '2026-12-10T18:30:00.000Z' })]),
    );
    expect(lines.map((l) => [l.n, l.text])).toEqual([
      [1, 'Khách chê giá'],
      [2, 'Khách 1 thấy giá cao'],
      [3, 'Khách cần giao nhanh'],
    ]);
    // The meeting is a number (1 is the first meeting read), never its title.
    expect(lines[0]).toMatchObject({ meetingId: id(2), meeting: 1, date: '2026-12-12' });
    // 18:30 UTC is already the next day in Vietnam.
    expect(lines[1]).toMatchObject({ meetingId: id(1), meeting: 2, date: '2026-12-11' });
    expect(JSON.stringify(lines)).not.toContain('Họp khách');
  });

  it('keeps the text on one line and gives at most the cap', () => {
    const many = Array.from({ length: 6 }, (_, i) => meeting(i + 1, { facts: Array.from({ length: CUSTOMER_VOICE_FACTS_PER_MEETING_MAX }, (__, j) => `Ý ${i}-${j}\nxuống dòng`) }));
    const lines = customerVoiceLines(facts(many));
    expect(lines).toHaveLength(CUSTOMER_VOICE_FACTS_MAX);
    expect(lines[0]?.text).toBe('Ý 0-0 xuống dòng');
    expect(lines[1]?.text).toBe('Ý 1-0 xuống dòng');
    expect(lines.at(-1)?.n).toBe(CUSTOMER_VOICE_FACTS_MAX);
  });

  it('spreads the cap over the meetings, so a month of meetings is seen and not only the newest few', () => {
    // 15 meetings of 5 facts are 75 facts: the cap of 60 takes 4 of each, and the oldest meeting is there.
    const month = Array.from({ length: 15 }, (_, i) => meeting(i + 1, { facts: Array.from({ length: 5 }, (__, j) => `Ý ${i}-${j}`) }));
    const data = facts(month);
    expect(customerVoiceEligibleCount(data)).toBe(75);
    const lines = customerVoiceLines(data);
    expect(lines).toHaveLength(CUSTOMER_VOICE_FACTS_MAX);
    const seen = new Set(lines.map((l) => l.meetingId));
    expect(seen.size).toBe(15);
    for (const m of month) expect(lines.filter((l) => l.meetingId === m.meetingId).length).toBeGreaterThanOrEqual(4);
    // Each meeting's own facts stay in the order read.
    expect(lines.filter((l) => l.meetingId === id(1)).map((l) => l.text)).toEqual(['Ý 0-0', 'Ý 0-1', 'Ý 0-2', 'Ý 0-3']);
  });

  it('counts the eligible facts before the cap, leaving out the ones with a contact detail', () => {
    expect(customerVoiceEligibleCount(facts([meeting(1, { facts: ['Khách chê giá', 'Gọi 0901 234 567', ' '] }), meeting(2)]))).toBe(2);
    expect(customerVoiceEligibleCount(facts([]))).toBe(0);
  });

  it('holds back a phone number broken over neighbouring facts, and only the facts that make it', () => {
    const lines = (list: string[]) => customerVoiceLines(facts([meeting(1, { facts: list })])).map((l) => l.text);
    // Over two lines, as a summary cut at the line break gives them, however the break falls.
    expect(lines(['Khách chê giá', 'SĐT: 090', '1234567', 'Khách cần giao nhanh'])).toEqual(['Khách chê giá', 'Khách cần giao nhanh']);
    expect(lines(['Khách chê giá', 'Gọi 0901', '234 567', 'Khách cần giao nhanh'])).toEqual(['Khách chê giá', 'Khách cần giao nhanh']);
    // Over three lines.
    expect(lines(['Khách chê giá', 'Gọi 090', '123', '4567 nhé', 'Khách cần giao nhanh'])).toEqual(['Khách chê giá', 'Khách cần giao nhanh']);
    // Inside one fact, as before.
    expect(lines(['Khách chê giá', 'SĐT: 090. 1234567', 'Khách cần giao nhanh'])).toEqual(['Khách chê giá', 'Khách cần giao nhanh']);
    // Neighbouring decisions and item titles are read together too (the facts of a meeting are its decisions, then its summary lines, then its item titles), and an email address cut after the "@".
    expect(lines(['Khách chê giá', 'Gọi 0901', '234567', 'Khách cần giao nhanh'])).toEqual(['Khách chê giá', 'Khách cần giao nhanh']);
    expect(lines(['Khách chê giá', 'Email lan@', 'congty.vn', 'Khách cần giao nhanh'])).toEqual(['Khách chê giá', 'Khách cần giao nhanh']);
    // The same when the first half is the whole of its fact, and when the address is cut before the "@".
    expect(lines(['Khách chê giá', 'lan@', 'congty.vn', 'Khách cần giao nhanh'])).toEqual(['Khách chê giá', 'Khách cần giao nhanh']);
    expect(lines(['Khách chê giá', 'Email lan', '@example.com', 'Khách cần giao nhanh'])).toEqual(['Khách chê giá', 'Khách cần giao nhanh']);
    // Around a fact that is dropped (an email address, a bare domain, a line of invisible characters) the two sides are neighbours: the number cut around it is read whole by the model.
    const around = ['Khách chê giá', 'Khách cần giao nhanh'];
    expect(lines([around[0] as string, 'Gọi chị Lan 0901', 'hoặc lan@example.com', '234 567', around[1] as string])).toEqual(around);
    expect(lines([around[0] as string, 'Gọi chị Lan 0901', 'Xem congty.vn', '234567', around[1] as string])).toEqual(around);
    expect(lines([around[0] as string, 'Gọi 0901', '\u200b', '\u2060', '234567', around[1] as string])).toEqual(around);
    // A held fact whose digits run up to a neighbour's digits takes the neighbour with it.
    expect(lines([around[0] as string, 'Liên hệ chị Lan 0901 234', '567, email lan@example.com', around[1] as string])).toEqual(around);
    // Ordinary neighbours are kept: figures and dates that are not a phone number. (An amount cut in the middle of its digits across two lines reads like a number and is held back: it fails closed.)
    expect(lines(['Báo giá 120.000.000 đồng là cao', 'Hẹn 2026-12-18', 'Giao 15 xe', 'Khách chê giá'])).toHaveLength(4);
  });

  it('holds back a fact that holds a bare link, given the caller\'s check, alone or cut over two facts', () => {
    const bare = (text: string): boolean => /\b[a-z0-9-]+\.(?:vn|com)\b|\bbit\.ly\//iu.test(text);
    const lines = (list: string[]) => customerVoiceLines(facts([meeting(1, { facts: list })]), { holdsLink: bare }).map((l) => l.text);
    expect(lines(['Khách chê giá', 'Xem congty.vn/gia', 'Mở bit.ly/abc', 'Khách cần giao nhanh'])).toEqual(['Khách chê giá', 'Khách cần giao nhanh']);
    expect(lines(['Khách chê giá', 'Xem congty.', 'vn/gia', 'Khách cần giao nhanh'])).toEqual(['Khách chê giá', 'Khách cần giao nhanh']);
    // The check is the caller's: a fact the contact rule does not hold is held back when the check says so, and not otherwise.
    const marked = (list: string[], on: boolean) => customerVoiceLines(facts([meeting(1, { facts: list })]), on ? { holdsLink: (text: string) => text.includes('nội bộ') } : {}).map((l) => l.text);
    expect(marked(['Khách chê giá', 'Xem trang nội bộ'], true)).toEqual(['Khách chê giá']);
    expect(marked(['Khách chê giá', 'Xem trang nội bộ'], false)).toEqual(['Khách chê giá', 'Xem trang nội bộ']);
    // A sentence that ends with a full stop followed by a fact that opens a sentence is no address ("cao." + "Khách" is not "cao.Khách"), while a tail such as "vn/gia" still is.
    const dotted = (text: string): boolean => /\p{L}\.\p{L}/u.test(text);
    const sentences = (list: string[]) => customerVoiceLines(facts([meeting(1, { facts: list })]), { holdsLink: dotted }).map((l) => l.text);
    expect(sentences(['Khách chê giá cao.', 'Khách cần giao nhanh', 'Gửi báo giá mới'])).toEqual(['Khách chê giá cao.', 'Khách cần giao nhanh', 'Gửi báo giá mới']);
    expect(sentences(['Khách chê giá', 'Xem congty.', 'vn/gia', 'Khách cần giao nhanh'])).toEqual(['Khách chê giá', 'Khách cần giao nhanh']);
    expect(customerVoiceEligibleCount(facts([meeting(1, { facts: ['Xem congty.vn/gia', 'Khách chê giá'] })]), { holdsLink: bare })).toBe(1);
  });

  it('gives nothing for a window with no meeting', () => {
    expect(customerVoiceLines(facts([]))).toEqual([]);
  });
});

describe('customerVoiceThemeOf', () => {
  const data = facts([meeting(1, { facts: ['Giá cao', 'Giá cao quá'] }), meeting(2, { facts: ['Giao chậm'] }), meeting(3, { facts: ['Giá cao'] })]);
  const lines = customerVoiceLines(data);

  it('counts the distinct meetings the citations name, in the order they are first named', () => {
    // The lines are numbered in rounds over the meetings: 1 and 4 are meeting 1, 2 is meeting 2, 3 is meeting 3.
    const theme = customerVoiceThemeOf('Khách chê giá cao', [3, 1, 4], lines, data);
    expect(theme?.count).toBe(2);
    expect(theme?.meetings.map((m) => m.meetingId)).toEqual([id(3), id(1)]);
    expect(theme?.meetings[0]).toMatchObject({ title: 'Họp khách 3', heldAt: data.meetings[2]?.startedAt });
  });

  it('ignores a citation that names no line, and gives no theme when none is left', () => {
    expect(customerVoiceThemeOf('x', [0, 99, 3], lines, data)?.count).toBe(1);
    expect(customerVoiceThemeOf('x', [0, 99], lines, data)).toBeNull();
    expect(customerVoiceThemeOf('x', [], lines, data)).toBeNull();
  });

  it('never counts more meetings than a theme may cite', () => {
    const wide = facts(Array.from({ length: 9 }, (_, i) => meeting(i + 1)));
    const wideLines = customerVoiceLines(wide);
    const theme = customerVoiceThemeOf('x', wideLines.map((l) => l.n), wideLines, wide);
    expect(theme?.count).toBe(CUSTOMER_VOICE_CITES_MAX);
    expect(theme?.meetings).toHaveLength(CUSTOMER_VOICE_CITES_MAX);
  });
});

describe('customerVoiceTerms', () => {
  it('lists the meetings with a hit, each with its words most often first, and leaves the others out', () => {
    const rows = customerVoiceTerms(
      facts([
        meeting(1, { hits: [{ term: 'giá', count: 2 }, { term: 'đối thủ', count: 5 }, { term: 'giao hàng', count: 2 }] }),
        meeting(2),
        meeting(3, { hits: [{ term: 'giá', count: 1 }] }),
      ]),
    );
    expect(rows.map((r) => r.meetingId)).toEqual([id(1), id(3)]);
    expect(rows[0]?.hits.map((h) => h.term)).toEqual(['đối thủ', 'giá', 'giao hàng']);
  });

  it('gives an empty list when nothing is tracked or nothing hit', () => {
    expect(customerVoiceTerms(facts([meeting(1)]))).toEqual([]);
    expect(customerVoiceTerms(facts([]))).toEqual([]);
  });
});

describe('the shapes', () => {
  it('parses a facts read and refuses an extra key', () => {
    expect(zCustomerVoiceFacts.safeParse(facts([meeting(1)])).success).toBe(true);
    expect(zCustomerVoiceFacts.safeParse({ ...facts([]), extra: 1 }).success).toBe(false);
  });

  it('parses an answer and refuses more than six themes or a theme with no meeting', () => {
    const ref = { meetingId: id(1), title: 'Họp', heldAt: '2026-12-11T02:00:00.000Z' };
    const theme = { text: 'Khách chê giá', meetings: [ref], count: 1 };
    const base = { by: 'vy', why: null, themes: [theme], terms: [], meetings: 1, facts: 1, offered: 1, cut: false, dropped: 0 };
    expect(zCustomerVoiceAnswer.safeParse(base).success).toBe(true);
    expect(zCustomerVoiceAnswer.safeParse({ ...base, themes: Array.from({ length: 7 }, () => theme) }).success).toBe(false);
    expect(zCustomerVoiceAnswer.safeParse({ ...base, themes: [{ ...theme, meetings: [], count: 1 }] }).success).toBe(false);
    expect(zCustomerVoiceAnswer.safeParse({ ...base, why: 'nope' }).success).toBe(false);
  });
});
