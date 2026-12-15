// SPDX-License-Identifier: AGPL-3.0-only
// The deal minutes give the sales coworker's model no phone number or address that neighbouring decisions or item titles make together (#9110): the shared neighbour guard reads them. The DB test of the query
// (apps/kernel/test/meetings-deal-minutes.db.test.ts) is unchanged.
import { describe, expect, it } from 'vitest';
import { DEAL_MINUTES_DECISIONS_MAX, DEAL_MINUTES_ITEMS_MAX, DEAL_MINUTES_LINE_CHARS } from '@ludy/kernel-contract';
import { dealMinutesLines } from '../src/deal-minutes.ts';

const kinds = (lines: ReturnType<typeof dealMinutesLines>, kind: string): string[] => lines.filter((l) => l.kind === kind).map((l) => l.text);

describe('dealMinutesLines (#9110)', () => {
  it('gives the summary, the decisions and the item titles in that order', () => {
    const lines = dealMinutesLines({ summary: 'Khách chốt đơn bộ quà Tết', decisions: ['Chốt 20 bộ', 'Giao trước 20 tháng 1'], titles: ['Gửi báo giá trong tuần'] });
    expect(lines).toEqual([
      { kind: 'summary', text: 'Khách chốt đơn bộ quà Tết' },
      { kind: 'decision', text: 'Chốt 20 bộ' },
      { kind: 'decision', text: 'Giao trước 20 tháng 1' },
      { kind: 'item', text: 'Gửi báo giá trong tuần' },
    ]);
  });

  it('leaves out decisions that make a phone number or an address together, and only those', () => {
    for (const split of [['Gọi 0901', '234 567'], ['SĐT: 090', '1234567'], ['Gọi 090', '123', '4567 nhé'], ['Gọi chị Lan 0901', 'hoặc lan@example.com', '234 567'], ['Gửi cho lan@', 'example.com']]) {
      const lines = dealMinutesLines({ summary: '', decisions: ['Chốt 20 bộ', ...split, 'Giao trước 20 tháng 1'], titles: [] });
      expect(kinds(lines, 'decision'), split.join(' | ')).toEqual(['Chốt 20 bộ', 'Giao trước 20 tháng 1']);
    }
  });

  it('leaves out a decision that holds a contact detail alone', () => {
    expect(kinds(dealMinutesLines({ summary: '', decisions: ['Gọi 0901234567 để chốt', 'Chốt 20 bộ'], titles: [] }), 'decision')).toEqual(['Chốt 20 bộ']);
  });

  it('leaves out item titles that make a phone number or an address together', () => {
    const lines = dealMinutesLines({ summary: '', decisions: [], titles: ['Soạn hợp đồng', 'Gọi 0901', '234 567', 'Gửi báo giá', 'Gửi cho lan@', 'example.com', 'Chốt gói A'] });
    expect(kinds(lines, 'item')).toEqual(['Soạn hợp đồng', 'Gửi báo giá', 'Chốt gói A']);
  });

  it('computes the held-set before the cap, so the cap never cuts a number in the middle, and a left-out line takes no place', () => {
    const decisions = [...Array.from({ length: DEAL_MINUTES_DECISIONS_MAX - 1 }, (_, i) => `Quyết định số ${i + 1}.`), 'Gọi 0901', '234 567'];
    const out = kinds(dealMinutesLines({ summary: '', decisions, titles: [] }), 'decision');
    expect(out).toHaveLength(DEAL_MINUTES_DECISIONS_MAX - 1);
    expect(out.join(' ')).not.toContain('0901');
    const titles = ['Gọi 0901234567', ...Array.from({ length: DEAL_MINUTES_ITEMS_MAX }, (_, i) => `Việc ${i + 1}`)];
    expect(kinds(dealMinutesLines({ summary: '', decisions: [], titles }), 'item')).toHaveLength(DEAL_MINUTES_ITEMS_MAX);
  });

  it('keeps ordinary neighbours and ignores a decision that is not a string', () => {
    const lines = dealMinutesLines({ summary: '', decisions: ['Giao hàng ngày 15.', 42, null, 'Báo giá 120.000.000 đồng.', 'Hẹn 2026-12-18.'], titles: ['Việc 1', 'Giao 15 xe', 'Họp lúc 9'] });
    expect(kinds(lines, 'decision')).toHaveLength(3);
    expect(kinds(lines, 'item')).toHaveLength(3);
  });

  it('reads the form that is sent: a line cut right after a domain is kept out (acme.com1 cut at the line length)', () => {
    const head = 'Khách hỏi giá ';
    for (const [domain, tail] of [['acme.com', '1 rồi'], ['congty.vn', '2024 rồi'], ['shopee.vn', '5 rồi']] as const) {
      const text = `${head}${'a'.repeat(DEAL_MINUTES_LINE_CHARS - head.length - 1 - domain.length)} ${domain}${tail}`;
      expect(kinds(dealMinutesLines({ summary: '', decisions: [text, 'Chốt 20 bộ'], titles: [text, 'Soạn hợp đồng'] }), 'decision'), domain).toEqual(['Chốt 20 bộ']);
      expect(kinds(dealMinutesLines({ summary: '', decisions: [], titles: [text, 'Soạn hợp đồng'] }), 'item'), domain).toEqual(['Soạn hợp đồng']);
    }
  });
});
