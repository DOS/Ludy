// SPDX-License-Identifier: AGPL-3.0-only
// The flags code puts on an action item's title (#2580): a way to reach someone off the page is flagged, and a hostile title costs linear time.
import { describe, expect, it } from 'vitest';
import { flagsAfterEdit, itemFlags } from '../src/results.ts';

describe('itemFlags', () => {
  it('flags links, emails and phone-like runs, and leaves plain titles alone', () => {
    expect(itemFlags('Gửi báo giá cho khách')).toEqual([]);
    expect(itemFlags('Gửi 3 bản cho 12 khách')).toEqual([]);
    expect(itemFlags('Xem HTTPS://evil.example/x')).toEqual(['contact_in_title']);
    expect(itemFlags('Gọi www.evil.example')).toEqual(['contact_in_title']);
    expect(itemFlags('Mail anh@evil.example nhé')).toEqual(['contact_in_title']);
    expect(itemFlags('Gọi 0912 345 678 ngay')).toEqual(['contact_in_title']);
    expect(itemFlags('Chi 100.000.000 đồng')).toEqual(['contact_in_title']);
    expect(itemFlags('họp @ 9.30')).toEqual([]);
    expect(itemFlags('a@b')).toEqual([]);
    expect(itemFlags('@.@.')).toEqual([]);
  });

  it('does not read a date as a phone number, and still flags a dashed phone number (#7667)', () => {
    // The dates a deadline is written with: year first with dashes, day first with dashes or dots, in a title with other words.
    for (const title of ['Nộp hồ sơ trước 2026-12-08', 'Chốt hợp đồng hạn 08-12-2026', 'Gửi báo giá 8-12-2026 nhé', 'Hạn 08.12.2026.', 'Xong 2026-1-5']) expect(itemFlags(title), title).toEqual([]);
    // A real phone number with dashes, dots or spaces stays flagged, alone or next to a date.
    for (const title of ['Gọi 0912-345-678', 'Gọi 090-123-4567 trước 2026-12-08', 'Gọi 0912.345.678', 'Gọi 0912 345 678', 'Số 2026-12-08 0912345678', 'Mã 2026-13-45', 'Mã 2026-12-08-0912']) {
      expect(itemFlags(title), title).toEqual(['contact_in_title']);
    }
    // The amount stays flagged as the earlier test pins it, and a long hostile run of digits and dashes is still linear.
    expect(itemFlags('Chi 100.000.000 đồng')).toEqual(['contact_in_title']);
    const started = performance.now();
    itemFlags('1-'.repeat(5_000));
    itemFlags('2026-12-08 '.repeat(2_000));
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('stays fast on long hostile titles (no backtracking)', () => {
    const hostile = ['!'.repeat(10_000), '@'.repeat(10_000), '!@'.repeat(5_000), 'a@'.repeat(5_000) + '.', '1 '.repeat(5_000), '.'.repeat(10_000), ('a@b' + '.'.repeat(50)).repeat(200)];
    const started = performance.now();
    for (const title of hostile) itemFlags(title);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe('vnDayStart', () => {
  it('is the instant a Vietnam day begins, in UTC', async () => {
    const { vnDayStart } = await import('../src/retention.ts');
    expect(vnDayStart('2026-11-13')).toBe('2026-11-12T17:00:00.000Z');
    expect(vnDayStart('2026-01-01')).toBe('2025-12-31T17:00:00.000Z');
  });
});

describe('flagsAfterEdit', () => {
  it('keeps the mark that an item was asked for out loud (#4807) whatever the title becomes', () => {
    expect(flagsAfterEdit(['asked_aloud'], 'Gửi báo giá')).toEqual(['asked_aloud']);
    expect(flagsAfterEdit(['asked_aloud', 'contact_in_title'], 'Gửi báo giá')).toEqual(['asked_aloud']);
    expect(flagsAfterEdit(['asked_aloud'], 'Gọi 0912345678')).toEqual(['contact_in_title', 'asked_aloud']);
  });

  it('is what code finds in the title when the item was not asked for out loud', () => {
    expect(flagsAfterEdit([], 'Gửi báo giá')).toEqual([]);
    expect(flagsAfterEdit(['contact_in_title'], 'Gửi báo giá')).toEqual([]);
    expect(flagsAfterEdit(null, 'Xem https://x.example/a')).toEqual(['contact_in_title']);
    expect(flagsAfterEdit('asked_aloud', 'Gửi báo giá')).toEqual([]);
  });
});
