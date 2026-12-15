// SPDX-License-Identifier: AGPL-3.0-only
// What the chat recap of published minutes draws from (#8896): at most the caps of each, and no decision, owner, date or title that carries a phone number, an email address or a link; a redaction mark
// stops the recap.
import { describe, expect, it } from 'vitest';
import { CHAT_RECAP_DECISIONS_MAX, CHAT_RECAP_ITEMS_MAX, REDACTION_MARK_BY_KIND } from '@ludy/kernel-contract';
import { recapRedacted, recapSource } from '../src/chat-recap.ts';

const row = (n: number, over: Partial<{ title: string; who: string; when: string }> = {}) => ({
  id: `0198a0b4-3c5d-7e6f-8a9b-${String(n).padStart(12, '0')}`,
  title: `Việc ${n}`,
  who: 'An',
  when: 'thứ Sáu',
  ...over,
});

describe('recapSource (#8896)', () => {
  it('keeps a decision or item without a contact detail, in order', () => {
    const out = recapSource(['Giữ lịch giao hàng ngày 15.'], [row(1), row(2)]);
    expect(out.decisions).toEqual(['Giữ lịch giao hàng ngày 15.']);
    expect(out.items.map((i) => i.title)).toEqual(['Việc 1', 'Việc 2']);
  });

  it('leaves out a decision with a phone number, an address or a link', () => {
    const out = recapSource(['Gọi 0901234567 để chốt.', 'Xem https://example.com/bao-gia.', 'Gửi về an@example.com.', 'Giữ lịch giao hàng ngày 15.', '   '], []);
    expect(out.decisions).toEqual(['Giữ lịch giao hàng ngày 15.']);
  });

  it('does not read a grouped amount in money as a phone number, but still leaves out a dotted phone number', () => {
    const out = recapSource(['Chốt ngân sách 15.000.000 đ cho tháng 12.', 'Gọi 090.123.456.789 để chốt.', 'Giảm 1.500.000 đồng mỗi đơn.'], [row(1, { title: 'Gửi báo giá 15.000.000 đ' })]);
    expect(out.decisions).toEqual(['Chốt ngân sách 15.000.000 đ cho tháng 12.', 'Giảm 1.500.000 đồng mỗi đơn.']);
    expect(out.items.map((i) => i.title)).toEqual(['Gửi báo giá 15.000.000 đ']);
  });

  it('leaves out an item whose title, owner or date carries a contact detail, or whose title is empty', () => {
    const out = recapSource(
      [],
      [
        row(1, { title: 'Gọi 0901234567 cho khách' }),
        row(2, { who: 'An 0901234567' }),
        row(3, { when: 'xem https://example.com' }),
        row(4, { title: '   ' }),
        row(5, { who: 'an@example.com' }),
        row(6),
      ],
    );
    expect(out.items.map((i) => i.title)).toEqual(['Việc 6']);
  });

  it('keeps at most the cap of decisions and of items', () => {
    const decisions = Array.from({ length: CHAT_RECAP_DECISIONS_MAX + 5 }, (_, i) => `Quyết định số ${i + 1}.`);
    const items = Array.from({ length: CHAT_RECAP_ITEMS_MAX + 5 }, (_, i) => row(i + 1));
    const out = recapSource(decisions, items);
    expect(out.decisions).toHaveLength(CHAT_RECAP_DECISIONS_MAX);
    expect(out.items).toHaveLength(CHAT_RECAP_ITEMS_MAX);
    expect(out.decisions[0]).toBe('Quyết định số 1.');
  });
});

describe('recapRedacted (#8896)', () => {
  it('sees a redaction mark of any kind in a published text, and nothing else', () => {
    for (const mark of Object.values(REDACTION_MARK_BY_KIND)) expect(recapRedacted(['Giữ lịch.', `Gọi ${mark} sau.`])).toBe(true);
    expect(recapRedacted(['Giữ lịch giao hàng ngày 15.'])).toBe(false);
    expect(recapRedacted([])).toBe(false);
  });
});
