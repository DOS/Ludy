// SPDX-License-Identifier: AGPL-3.0-only
// The pure parts of picking a MISA item from the catalogue (#4153): the search over the entries held in the picker, without regard to case or Vietnamese marks.
import { describe, expect, it } from 'vitest';
import { filterItems, foldSearch, ITEM_PICK_POLL_MAX_MS, ITEM_PICK_POLL_MS } from '../src/lib/misa-amis-item-pick.ts';

const items = [
  { code: 'CA_PHE', name: 'Cà phê hạt' },
  { code: 'DV_TV', name: 'Dịch vụ tư vấn' },
  { code: 'KHONG_TEN', name: null },
];

describe('the item search', () => {
  it('folds case, tone and shape marks, đ and spaces', () => {
    expect(foldSearch('  Đường  CÀ   Phê ')).toBe('duong ca phe');
    expect(foldSearch('')).toBe('');
  });

  it('shows every entry while nothing is typed, in the order given', () => {
    expect(filterItems(items, '')).toEqual(items);
    expect(filterItems(items, '   ')).toEqual(items);
  });

  it('finds an entry by a part of its code or its name, and by an entry that has no name only through its code', () => {
    expect(filterItems(items, 'ca phe').map((i) => i.code)).toEqual(['CA_PHE']);
    expect(filterItems(items, 'TƯ VẤN').map((i) => i.code)).toEqual(['DV_TV']);
    expect(filterItems(items, 'dv_').map((i) => i.code)).toEqual(['DV_TV']);
    expect(filterItems(items, 'khong_').map((i) => i.code)).toEqual(['KHONG_TEN']);
    expect(filterItems(items, 'khong co gi')).toEqual([]);
  });

  it('polls every two seconds for a minute', () => {
    expect(ITEM_PICK_POLL_MS).toBe(2000);
    expect(ITEM_PICK_POLL_MAX_MS).toBe(60_000);
  });
});
