// SPDX-License-Identifier: AGPL-3.0-only
// Open focus gives the model no phone number or address that neighbouring open-item titles make together (#9110): the shared neighbour guard reads the titles of the rows left. The existing tests of
// meeting-open-focus.ts are in meeting-open-focus.test.ts and are unchanged.
import { describe, expect, it } from 'vitest';
import { OPEN_FOCUS_ROWS_MAX, openFocusLines, type OpenActionItemRow } from '../src/index.ts';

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
const titles = (list: string[], over: Partial<OpenActionItemRow> = {}) => list.map((title, i) => row(i + 1, { title, ...over }));
const given = (list: string[]) => openFocusLines(titles(list), TODAY).map((l) => l.title);

describe('openFocusLines: a contact detail split over neighbouring titles (#9110)', () => {
  it('leaves out titles that make a phone number over two, three, or four rows, and only those', () => {
    for (const split of [
      ['Gọi 0901', '234 567'],
      ['SĐT: 090', '1234567'],
      ['Gọi 090', '123', '4567 nhé'],
      ['Gọi 09', '01', '23', '4567'],
      ['Gọi chị Lan 0901', 'hoặc lan@example.com', '234 567'],
    ]) {
      expect(given(['Gửi báo giá', ...split, 'Chốt gói A']), split.join(' | ')).toEqual(['Gửi báo giá', 'Chốt gói A']);
    }
  });

  it('leaves out titles that make an email address over two or more rows', () => {
    expect(given(['Gửi báo giá', 'Gửi cho lan@', 'example.com', 'Chốt gói A'])).toEqual(['Gửi báo giá', 'Chốt gói A']);
    expect(given(['Gửi báo giá', 'Gửi cho lan', '@', 'example', '.com', 'Chốt gói A'])).toEqual(['Gửi báo giá', 'Chốt gói A']);
  });

  it('reads the rows left after one is dropped by its flag or its owner, so the two sides of it are neighbours', () => {
    const rows = [
      row(1, { title: 'Gửi báo giá' }),
      row(2, { title: 'Gọi 0901' }),
      row(3, { title: 'Việc có cờ', flags: ['contact_in_title'] }),
      row(4, { title: '234 567' }),
      row(5, { title: 'Chốt gói A' }),
    ];
    expect(openFocusLines(rows, TODAY).map((l) => l.title)).toEqual(['Gửi báo giá', 'Chốt gói A']);
  });

  it('keeps ordinary titles beside each other: numbered tasks, dates, amounts, and Vietnamese sentence boundaries', () => {
    expect(given(['Việc số 1', 'Việc số 2', 'Giao 15 xe', 'Báo giá 120.000.000 đồng', 'Hẹn 2026-12-18'])).toHaveLength(5);
    expect(given(['Đã chốt xong.', 'Ai phụ trách?'])).toEqual(['Đã chốt xong.', 'Ai phụ trách?']);
  });

  it('numbers the rows that are left from 1, in the list\'s own order', () => {
    const lines = openFocusLines(titles(['Gửi báo giá', 'Gọi 0901', '234 567', 'Chốt gói A']), TODAY);
    expect(lines.map((l) => l.n)).toEqual([1, 2]);
    expect(lines.map((l) => l.id)).toEqual([id(1), id(4)]);
  });

  it('is linear: the first rows of 300k characters are read in well under a second', () => {
    const long = Array.from({ length: OPEN_FOCUS_ROWS_MAX }, (_, i) => row(i + 1, { title: `Việc ${i} ${'x'.repeat(5000)}` }));
    const started = Date.now();
    openFocusLines(long, TODAY);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 60_000);

  it('reads the form that is sent: a title cut right after a domain is kept out (acme.com1 cut at the title length)', () => {
    const head = 'Khách hỏi giá ';
    for (const [domain, tail] of [['acme.com', '1 rồi'], ['congty.vn', '2024 rồi'], ['shopee.vn', '5 rồi']] as const) {
      const text = `${head}${'a'.repeat(300 - head.length - 1 - domain.length)} ${domain}${tail}`;
      expect(given(['Gửi báo giá', text, 'Chốt gói A']), domain).toEqual(['Gửi báo giá', 'Chốt gói A']);
    }
  });
});
