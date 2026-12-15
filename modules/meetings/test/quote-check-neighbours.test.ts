// SPDX-License-Identifier: AGPL-3.0-only
// The quote check gives the model no phone number or address that neighbouring decisions or item titles make together (#9110): the shared neighbour guard reads them.
import { describe, expect, it } from 'vitest';
import { QUOTE_CHECK_DECISIONS_MAX, QUOTE_CHECK_ITEMS_MAX, QUOTE_CHECK_LINE_CHARS_MAX } from '@ludy/kernel-contract';
import { quoteMinutesOf } from '../src/quote-check.ts';

const item = (n: number, title: string) => ({ id: `0198a0b4-3c5d-7e6f-8a9b-${String(n).padStart(12, '0')}`, title, who_drafted: 'An', when_drafted: 'thứ Sáu' });
const items = (titles: string[]) => titles.map((title, i) => item(i + 1, title));

describe('quoteMinutesOf (#9110)', () => {
  it('gives the decisions with their place in the published list, and the item titles', () => {
    const out = quoteMinutesOf(['Chốt 20 bộ', 7, 'Giao trước 20 tháng 1'], items(['Gửi báo giá']));
    expect(out.decisions).toEqual([{ index: 1, text: 'Chốt 20 bộ' }, { index: 3, text: 'Giao trước 20 tháng 1' }]);
    expect(out.items.map((i) => i.title)).toEqual(['Gửi báo giá']);
    expect(out.cut).toBe(0);
  });

  it('leaves out decisions that make a phone number or an address together, and only those', () => {
    for (const split of [['Gọi 0901', '234 567'], ['SĐT: 090', '1234567'], ['Gọi 090', '123', '4567 nhé'], ['Gọi chị Lan 0901', 'hoặc lan@example.com', '234 567'], ['Gửi cho lan@', 'example.com']]) {
      const out = quoteMinutesOf(['Chốt 20 bộ', ...split, 'Giao trước 20 tháng 1'], []);
      expect(out.decisions.map((d) => d.text), split.join(' | ')).toEqual(['Chốt 20 bộ', 'Giao trước 20 tháng 1']);
    }
  });

  it('leaves out a decision that holds a contact detail alone', () => {
    expect(quoteMinutesOf(['Gọi 0901234567 để chốt', 'Chốt 20 bộ'], []).decisions.map((d) => d.text)).toEqual(['Chốt 20 bộ']);
  });

  it('leaves out item titles that make a phone number or an address together', () => {
    const out = quoteMinutesOf([], items(['Soạn hợp đồng', 'Gọi 0901', '234 567', 'Gửi báo giá', 'Gửi cho lan@', 'example.com', 'Chốt gói A']));
    expect(out.items.map((i) => i.title)).toEqual(['Soạn hợp đồng', 'Gửi báo giá', 'Chốt gói A']);
  });

  it('computes the held-set before the caps: a number is never cut in the middle, and a left-out line is not counted as cut', () => {
    const decisions = [...Array.from({ length: QUOTE_CHECK_DECISIONS_MAX - 1 }, (_, i) => `Quyết định số ${i + 1}.`), 'Gọi 0901', '234 567'];
    const out = quoteMinutesOf(decisions, []);
    expect(out.decisions).toHaveLength(QUOTE_CHECK_DECISIONS_MAX - 1);
    expect(JSON.stringify(out)).not.toContain('0901');
    expect(out.cut).toBe(0);
    const titles = ['Gọi 0901234567', ...Array.from({ length: QUOTE_CHECK_ITEMS_MAX + 1 }, (_, i) => `Việc ${i + 1}`)];
    const capped = quoteMinutesOf([], items(titles));
    expect(capped.items).toHaveLength(QUOTE_CHECK_ITEMS_MAX);
    expect(capped.cut).toBe(1);
  });

  it('keeps ordinary neighbours: dates, amounts and short numbers', () => {
    const out = quoteMinutesOf(['Giao hàng ngày 15.', 'Báo giá 120.000.000 đồng.', 'Hẹn 2026-12-18.'], items(['Việc 1', 'Giao 15 xe', 'Họp lúc 9']));
    expect(out.decisions).toHaveLength(3);
    expect(out.items).toHaveLength(3);
  });

  it('reads the form that is sent: a line cut right after a domain is kept out (acme.com1 cut at the line length)', () => {
    const head = 'Khách hỏi giá ';
    for (const [domain, tail] of [['acme.com', '1 rồi'], ['congty.vn', '2024 rồi'], ['shopee.vn', '5 rồi']] as const) {
      const text = `${head}${'a'.repeat(QUOTE_CHECK_LINE_CHARS_MAX - head.length - 1 - domain.length)} ${domain}${tail}`;
      const out = quoteMinutesOf([text, 'Chốt 20 bộ'], items([text, 'Soạn hợp đồng']));
      expect(out.decisions.map((d) => d.text), domain).toEqual(['Chốt 20 bộ']);
      expect(out.items.map((i) => i.title), domain).toEqual(['Soạn hợp đồng']);
    }
  });
});
