// SPDX-License-Identifier: AGPL-3.0-only
// A phone number or an email address broken over two, three, or four lines of published minutes does not reach the model through deal minutes, the quote check or the portal update (#9110): each fact is read
// alone, and with its neighbours, by the shared rule of the contract (#9072). Nothing here changes what a fact without a contact detail gives.
import { describe, expect, it } from 'vitest';
import { dealMinutesLines } from '../src/deal-minutes.ts';
import { minuteFactsHeldBack } from '../src/minute-facts.ts';
import { portalUpdateFacts } from '../src/portal-update.ts';
import { quoteCheckMeetingFacts } from '../src/quote-check.ts';

const item = (n: number, title: string) => ({
  id: `0198a0b4-3c5d-7e6f-8a9b-${String(n).padStart(12, '0')}`,
  title,
  who_drafted: 'An',
  when_drafted: 'thứ Sáu',
});

// A contact detail split over two, three, or four lines, each way the rule sees one.
const SPLITS: Record<string, string[]> = {
  'phone over 2 lines': ['SĐT khách: 0901', '234 567'],
  'phone over 3 lines': ['Gọi 0901', '234', '567 buổi sáng'],
  'phone over 4 lines': ['Gọi 09', '01', '23', '4567'],
  'email over 2 lines': ['Gửi về lan@', 'example.com'],
  'email over 3 lines': ['Gửi về lan', '@example', '.com'],
};

describe('minuteFactsHeldBack (#9110)', () => {
  it('holds a fact that holds a contact detail alone, read as stored and as shown', () => {
    const held = minuteFactsHeldBack([
      { raw: 'Giữ lịch giao hàng', shown: 'Giữ lịch giao hàng' },
      { raw: 'Gọi 0901234567 chốt', shown: 'Gọi 0901234567 chốt' },
      { raw: 'Giao trước thứ Sáu', shown: 'Giao trước thứ Sáu http://example.com' },
    ]);
    expect(held).toEqual([false, true, true]);
  });

  it('holds a duplicate raw string whose second shown form exposes a domain after truncation', () => {
    const raw = 'Khách hỏi giá acme.com1 rồi chốt';
    const held = minuteFactsHeldBack([
      { raw, shown: raw },
      { raw, shown: 'Khách hỏi giá acme.com' },
    ]);
    expect(held).toEqual([false, true]);
  });

  it('is linear: 300k characters of facts are read at once', () => {
    const facts = Array.from({ length: 1000 }, (_, i) => ({ raw: `Việc số ${i} ${'a'.repeat(280)}`, shown: `Việc ${i}` }));
    const started = Date.now();
    expect(minuteFactsHeldBack(facts).every((value) => !value)).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 60_000);
});

describe.each(Object.entries(SPLITS))('a contact detail split as %s', (_name, parts) => {
  it('is kept out of the deal minutes, the pieces and no other line', () => {
    const lines = dealMinutesLines({
      summary: 'Khách chốt đơn bộ quà Tết.',
      decisions: ['Giao trước 20 tháng 1'],
      items: ['Gửi lịch giao hàng', ...parts, 'Soạn lại hợp đồng'],
    });
    const texts = lines.map((line) => line.text);
    expect(texts).toEqual(['Khách chốt đơn bộ quà Tết.', 'Giao trước 20 tháng 1', 'Gửi lịch giao hàng', 'Soạn lại hợp đồng']);
    expect(lines.map((line) => line.kind)).toEqual(['summary', 'decision', 'item', 'item']);
  });
  it('is kept out of the quote check, as a held fact and not as a capped one', () => {
    const got = quoteCheckMeetingFacts(
      ['Chốt giảm giá 10% cho gói tiêu chuẩn.'],
      [item(1, 'Gửi lịch giao hàng'), ...parts.map((title, i) => item(i + 2, title)), item(9, 'Soạn lại hợp đồng')],
    );
    expect(got.decisions.map((d) => d.text)).toEqual(['Chốt giảm giá 10% cho gói tiêu chuẩn.']);
    expect(got.items.map((i) => i.title)).toEqual(['Gửi lịch giao hàng', 'Soạn lại hợp đồng']);
    expect(got.cut).toBe(0);
  });
  it('is kept out of the portal update', () => {
    const got = portalUpdateFacts({
      summary: 'Nhóm đã thống nhất giao diện trang chủ.',
      decisions: ['Chốt giao diện trang chủ'],
      items: [item(1, 'Hoàn thiện màn hình thanh toán'), ...parts.map((title, i) => item(i + 2, title)), item(9, 'Soạn lại hợp đồng')].map((row) => ({
        id: row.id,
        title: row.title,
        whenDate: null,
      })),
    });
    expect(got.summary).toBe('Nhóm đã thống nhất giao diện trang chủ.');
    expect(got.decisions).toEqual(['Chốt giao diện trang chủ']);
    expect(got.items.map((i) => i.title)).toEqual(['Hoàn thiện màn hình thanh toán', 'Soạn lại hợp đồng']);
  });
});

describe('a contact detail split between a decision and an item, or ending a summary', () => {
  it('is held in the deal minutes and the quote check across the kinds of line', () => {
    const lines = dealMinutesLines({ summary: 'Khách chốt đơn.', decisions: ['Liên hệ lan@'], items: ['example.com', 'Soạn hợp đồng'] });
    expect(lines.map((line) => line.text)).toEqual(['Khách chốt đơn.', 'Soạn hợp đồng']);
    const got = quoteCheckMeetingFacts(['Liên hệ lan@'], [item(1, 'example.com'), item(2, 'Soạn hợp đồng')]);
    expect(got.decisions).toEqual([]);
    expect(got.items.map((i) => i.title)).toEqual(['Soạn hợp đồng']);
  });
  it('holds a summary that ends on the first half of a number in the portal update', () => {
    const got = portalUpdateFacts({
      summary: 'Gọi khách theo số 0901',
      decisions: ['234 567'],
      items: [{ id: 'a', title: 'Soạn hợp đồng', whenDate: null }],
    });
    expect(got.summary).toBe('');
    expect(got.decisions).toEqual([]);
    expect(got.items.map((i) => i.title)).toEqual(['Soạn hợp đồng']);
    expect(got.decisionsHeld).toBe(1);
  });
  it('counts the decisions it holds back, so the screen can still say how many lines were left out of the draft', () => {
    const got = portalUpdateFacts({
      summary: '',
      decisions: ['Chốt giao diện', 'Liên hệ anh Tuấn qua số 0912345678', 'Gọi 0901', '234 567'],
      items: [],
    });
    expect(got.decisions).toEqual(['Chốt giao diện']);
    expect(got.decisionsHeld).toBe(3);
  });
});

describe('what stays the same', () => {
  it('keeps ordinary numbers, dates and prices, and the caps still count only the lines that are given', () => {
    const lines = dealMinutesLines({
      summary: 'Giá 1.500.000 đồng, giao ngày 20/10.',
      decisions: ['Giao trước 20 tháng 1', 'Chốt 20 bộ'],
      items: ['Việc 1', 'Việc 2', 'Việc 3'],
    });
    expect(lines).toHaveLength(6);
    const got = quoteCheckMeetingFacts(
      ['Quyết định số 1 về giá.', 12, 'Quyết định số 2 về giá.'],
      [item(1, 'Giao trong 7 ngày'), item(2, '  ')],
    );
    expect(got.decisions).toEqual([
      { index: 1, text: 'Quyết định số 1 về giá.' },
      { index: 3, text: 'Quyết định số 2 về giá.' },
    ]);
    expect(got.items.map((i) => i.title)).toEqual(['Giao trong 7 ngày']);
  });
  it('lets a left-out item keep its place for the next one before the cap', () => {
    const items = ['Gọi 0901234567 chốt', ...Array.from({ length: 40 }, (_, i) => `Việc số ${i + 1}`)];
    const lines = dealMinutesLines({ summary: '', decisions: [], items });
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.some((line) => line.text.includes('0901234567'))).toBe(false);
    expect(lines[0]?.text).toBe('Việc số 1');
  });
  it('reads 300k characters of lines in linear time', () => {
    const items = Array.from({ length: 1000 }, (_, i) => `Việc số ${i} ${'a'.repeat(280)}`);
    const started = Date.now();
    expect(dealMinutesLines({ summary: '', decisions: [], items }).length).toBeGreaterThan(0);
    expect(portalUpdateFacts({ summary: '', decisions: [], items: items.map((title, i) => ({ id: String(i), title, whenDate: null })) }).items.length).toBe(1000);
    expect(quoteCheckMeetingFacts([], items.map((title, i) => item(i, title))).items.length).toBeGreaterThan(0);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 60_000);
});
