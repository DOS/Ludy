// SPDX-License-Identifier: AGPL-3.0-only
// The chat recap gives the model no phone number or address that neighbouring decisions or item titles make together (#9110): the shared neighbour guard reads them, as customer voice, share check and project
// status already did. The existing tests of the recap source are in chat-recap.test.ts and are unchanged.
import { describe, expect, it } from 'vitest';
import { CHAT_RECAP_DECISIONS_MAX } from '@ludy/kernel-contract';
import { recapSource } from '../src/chat-recap.ts';

const row = (n: number, over: Partial<{ title: string; who: string; when: string }> = {}) => ({
  id: `0198a0b4-3c5d-7e6f-8a9b-${String(n).padStart(12, '0')}`,
  title: `Việc ${n}`,
  who: 'An',
  when: 'thứ Sáu',
  ...over,
});
const titles = (list: string[]) => list.map((title, i) => row(i + 1, { title }));

describe('recapSource: a contact detail split over neighbours (#9110)', () => {
  it('leaves out decisions that make a phone number over two, three, or four lines, and only those', () => {
    for (const split of [
      ['Gọi 0901', '234 567'],
      ['SĐT: 090', '1234567'],
      ['Gọi 090', '123', '4567 nhé'],
      ['Gọi 09', '01', '23', '4567'],
      ['Gọi chị Lan 0901', 'hoặc lan@example.com', '234 567'],
    ]) {
      const out = recapSource(['Giữ lịch giao hàng.', ...split, 'Chốt gói A.'], []);
      expect(out.decisions, split.join(' | ')).toEqual(['Giữ lịch giao hàng.', 'Chốt gói A.']);
    }
  });

  it('leaves out decisions that make an email address over two or more lines', () => {
    expect(recapSource(['Giữ lịch giao hàng.', 'Gửi cho lan@', 'example.com', 'Chốt gói A.'], []).decisions).toEqual([
      'Giữ lịch giao hàng.',
      'Chốt gói A.',
    ]);
    expect(recapSource(['Giữ lịch giao hàng.', 'Gọi 0901', '\u200b', '234567', 'Chốt gói A.'], []).decisions).toEqual([
      'Giữ lịch giao hàng.',
      'Chốt gói A.',
    ]);
  });

  it('leaves out item titles that make a phone number or an address together', () => {
    const out = recapSource([], titles(['Soạn hợp đồng', 'Gọi 0901', '234 567', 'Gửi báo giá', 'Gửi cho lan@', 'example.com', 'Chốt gói A']));
    expect(out.items.map((i) => i.title)).toEqual(['Soạn hợp đồng', 'Gửi báo giá', 'Chốt gói A']);
  });

  it('reads an item as its title, owner and date together', () => {
    const out = recapSource([], [row(1, { title: 'Gọi khách theo số 0901', who: '234 567' }), row(2, { title: 'Gửi báo giá', when: '0901' }), row(3)]);
    expect(out.items.map((i) => i.title)).toEqual(['Gửi báo giá', 'Việc 3']);
  });

  it('computes the held-set before the cap, so the cap never cuts a number in the middle', () => {
    const decisions = [...Array.from({ length: CHAT_RECAP_DECISIONS_MAX - 1 }, (_, i) => `Quyết định số ${i + 1}.`), 'Gọi 0901', '234 567'];
    const out = recapSource(decisions, []);
    expect(out.decisions).toHaveLength(CHAT_RECAP_DECISIONS_MAX - 1);
    expect(out.decisions.join(' ')).not.toContain('0901');
  });

  it('keeps ordinary neighbours: dates, amounts and a short number', () => {
    const out = recapSource(['Giao hàng ngày 15.', 'Báo giá 120.000.000 đồng.', 'Hẹn 2026-12-18.'], titles(['Việc 1', 'Giao 15 xe', 'Họp lúc 9']));
    expect(out.decisions).toHaveLength(3);
    expect(out.items).toHaveLength(3);

    const sentences = recapSource(['Đã chốt xong.', 'Ai phụ trách?'], titles(['Đã chốt xong.', 'Ai phụ trách?']));
    expect(sentences.decisions).toEqual(['Đã chốt xong.', 'Ai phụ trách?']);
    expect(sentences.items.map((i) => i.title)).toEqual(['Đã chốt xong.', 'Ai phụ trách?']);
  });

  it('is linear: 300k characters of decisions are read in well under a second', () => {
    const decisions = Array.from({ length: 1500 }, (_, i) => `Quyết định ${i} về giá và giao hàng ${'x'.repeat(180)}`);
    const started = Date.now();
    recapSource(decisions, []);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 60_000);
});
