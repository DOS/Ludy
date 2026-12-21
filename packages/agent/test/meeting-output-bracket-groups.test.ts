// SPDX-License-Identifier: AGPL-3.0-only
// An opening bracket between the digit groups of a phone number (#9254, item 1): "SĐT 0901 (234) 567. 70" was read as no number before #9239 added a second reading of the source (a run of brackets and the spaces
// around it is one space). These tests only lock that in; the code is #9239's.
import { describe, expect, it } from 'vitest';
import { phonePiecesIn } from '../src/member-vy/meeting-grounding.ts';

describe('a bracket between the digit groups of a phone number (#9254)', () => {
  it('keeps the number when an opening or closing bracket stands between its groups and a figure follows it', () => {
    for (const source of ['SĐT 0901 (234) 567. 70', '(090) (123) 4567. 70', 'Gọi 0901 [234] 567\t15 phút', 'SĐT 0901 {234} 567, 15 phút']) {
      const pieces = phonePiecesIn([source]);
      expect(pieces.has('0901234567'), source).toBe(true);
      expect(pieces.has('234567'), source).toBe(true);
    }
  });

  it('keeps a number with a bracket between its groups as a whole', () => {
    expect(phonePiecesIn(['SĐT 0901 (234) 567. 70']).has('0901234567')).toBe(true);
    expect(phonePiecesIn(['(090) (123) 4567. 70']).has('0901234567')).toBe(true);
  });

  it('reads a list of codes in brackets as it reads the same list without them (#9254, item 2: by design, the brackets change nothing)', () => {
    const same = (bracketed: string, plain: string): void => {
      const a = [...phonePiecesIn([bracketed])].sort();
      const b = [...phonePiecesIn([plain])].sort();
      expect(a, bracketed).toEqual(b);
    };
    same('Mã (9487) 058 799, [77] 034 3479', 'Mã 9487 058 799, 77 034 3479');
    same('Mã (9487) 058 799; [77] 034 3479', 'Mã 9487 058 799; 77 034 3479');
    same('Mã [9487] 058 799 (77) 034 3479', 'Mã 9487 058 799 77 034 3479');
    same('Đơn (4102) 058 799, (12) 034 3479', 'Đơn 4102 058 799, 12 034 3479');
  });

  it('reads no number in a figure or a date in brackets', () => {
    for (const source of ['Giao 12 bộ (15 phút)', 'Họp (09) 30 (12) 05 2026', 'Doanh thu (1 050 123 456 đồng) 70']) {
      expect(phonePiecesIn([source]).size, source).toBe(0);
    }
  });
});
