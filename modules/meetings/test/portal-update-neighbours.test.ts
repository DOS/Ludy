// SPDX-License-Identifier: AGPL-3.0-only
// The portal update draws on no decision or item title that holds a phone number or address, alone or with its neighbours (#9110): the shared neighbour guard reads them before the caps.
import { describe, expect, it } from 'vitest';
import { MEETING_PORTAL_UPDATE_DECISIONS_MAX, MEETING_PORTAL_UPDATE_ITEMS_MAX } from '@ludy/kernel-contract';
import { portalMinutesOf } from '../src/portal-update.ts';

const rows = (titles: string[]) => titles.map((title, i) => ({ id: `0198a0b4-3c5d-7e6f-8a9b-${String(i + 1).padStart(12, '0')}`, title, when_parsed: i === 0 ? '2026-12-18' : null }));

describe('portalMinutesOf (#9110)', () => {
  it('gives the trimmed decisions and the item titles with their day, in order', () => {
    const out = portalMinutesOf(['  Chốt 20 bộ ', '', 3, 'Giao trước 20 tháng 1'], rows(['Gửi báo giá', 'Soạn hợp đồng']));
    expect(out.decisions).toEqual(['Chốt 20 bộ', 'Giao trước 20 tháng 1']);
    expect(out.items.map((i) => [i.title, i.whenDate])).toEqual([['Gửi báo giá', '2026-12-18'], ['Soạn hợp đồng', null]]);
  });

  it('leaves out decisions that make a phone number or an address together, and only those', () => {
    for (const split of [['Gọi 0901', '234 567'], ['SĐT: 090', '1234567'], ['Gọi 090', '123', '4567 nhé'], ['Gọi chị Lan 0901', 'hoặc lan@example.com', '234 567'], ['Gửi cho lan@', 'example.com']]) {
      expect(portalMinutesOf(['Chốt 20 bộ', ...split, 'Giao trước 20 tháng 1'], []).decisions, split.join(' | ')).toEqual(['Chốt 20 bộ', 'Giao trước 20 tháng 1']);
    }
  });

  it('leaves out a decision that holds a contact detail alone, and counts the decisions it kept out', () => {
    const out = portalMinutesOf(['Gọi 0901234567 để chốt', 'Chốt 20 bộ'], []);
    expect(out.decisions).toEqual(['Chốt 20 bộ']);
    expect(out.decisionsKeptOut).toBe(1);
    expect(portalMinutesOf(['Chốt 20 bộ', 'Gọi 0901', '234 567'], []).decisionsKeptOut).toBe(2);
    expect(portalMinutesOf(['Chốt 20 bộ', ''], []).decisionsKeptOut).toBe(0);
  });

  it('leaves out item titles that make a phone number or an address together', () => {
    const out = portalMinutesOf([], rows(['Soạn hợp đồng', 'Gọi 0901', '234 567', 'Gửi báo giá', 'Gửi cho lan@', 'example.com', 'Chốt gói A']));
    expect(out.items.map((i) => i.title)).toEqual(['Soạn hợp đồng', 'Gửi báo giá', 'Chốt gói A']);
  });

  it('computes the held-set before the caps: a number is never cut in the middle, and a left-out line takes no place', () => {
    const decisions = [...Array.from({ length: MEETING_PORTAL_UPDATE_DECISIONS_MAX - 1 }, (_, i) => `Quyết định số ${i + 1}.`), 'Gọi 0901', '234 567'];
    const out = portalMinutesOf(decisions, []);
    expect(out.decisions).toHaveLength(MEETING_PORTAL_UPDATE_DECISIONS_MAX - 1);
    expect(out.decisions.join(' ')).not.toContain('0901');
    // The query reads one item row more than the cap: the row after the last one kept is the second half of the number.
    const titles = [...Array.from({ length: MEETING_PORTAL_UPDATE_ITEMS_MAX - 1 }, (_, i) => `Việc ${i + 1}`), 'Gọi 0901', '234 567'];
    const items = portalMinutesOf([], rows(titles)).items;
    expect(items).toHaveLength(MEETING_PORTAL_UPDATE_ITEMS_MAX - 1);
    expect(JSON.stringify(items)).not.toContain('0901');
    expect(portalMinutesOf([], rows(['Gọi 0901234567', ...Array.from({ length: MEETING_PORTAL_UPDATE_ITEMS_MAX }, (_, i) => `Việc ${i + 1}`)])).items).toHaveLength(MEETING_PORTAL_UPDATE_ITEMS_MAX);
  });

  it('keeps ordinary neighbours: dates, amounts and short numbers', () => {
    const out = portalMinutesOf(['Giao hàng ngày 15.', 'Báo giá 120.000.000 đồng.', 'Hẹn 2026-12-18.'], rows(['Việc 1', 'Giao 15 xe', 'Họp lúc 9']));
    expect(out.decisions).toHaveLength(3);
    expect(out.items).toHaveLength(3);
  });
});
