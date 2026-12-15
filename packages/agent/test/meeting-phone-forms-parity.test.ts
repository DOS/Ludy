// SPDX-License-Identifier: AGPL-3.0-only
// Parity of the agent's reading of a phone number with the shared contact rule (#9155): the answer checks of catch-up, open points and commitments take the numbers a source writes through `phonePiecesIn`, which
// repeats the readings of `holdsContactDetail` that matter (the agent package does not import kernel-contract). Each form below is one that the shared rule holds (the cases are copied from
// `packages/kernel-contract/test/contact-detail.test.ts`); a form the rule gains and this reading misses shows up here as a test to extend or to list as known.
import { describe, expect, it } from 'vitest';
import { phonePiecesIn, repeatsContactDigits } from '../src/member-vy/meeting-grounding.ts';

// Forms the shared rule holds and the reading must take as a phone number. A piece of the number written in a line then drops.
const HELD_AND_READ: Array<[string, string]> = [
  ['Gọi 0912 345 678 ngay', '345'],
  ['Gọi 0912.345.678', '345'],
  ['Gọi 0912-345-678', '345'],
  ['Gọi 0912345678', '345'],
  ['Gọi +84 912 345 678', '345'],
  ['Gọi 84.901.234.567', '234'],
  ['Gọi 090​1234567', '234'],
  ['Gọi 090‍123‌4567', '234'],
  ['Gọi 090 123 4567', '234'],
  ['Gọi 090 123 4567', '234'],
  ['Gọi 090­1234567', '234'],
  ['Gọi 090 123 4567', '234'],
  ['Gọi ０９０１２３４５６７', '234'],
  ['Gọi (090) 1234567', '234'],
  ['Gọi (090) 123 4567', '234'],
  ['Gọi (028) 3822 1234', '382'],
  ['Gọi (+84) 901234567', '234'],
  ['Gọi (84) 901 234 567', '234'],
  ['Gọi [028] 38221234', '382'],
  ['Gọi 0901–234–567', '234'],
  ['Gọi 0901—234—567', '234'],
  ['Gọi 0901.234.567', '234'],
  ['Gọi +84.901.234.567', '234'],
  ['Gọi 0912345678đ', '345'],
  // Forms the review of #9151 named.
  ['Gọi 0912/345/678', '345'],
  ['Gọi 0912:345:678', '345'],
  ['Gọi O9O1 234 567', '234'],
];

describe('the agent reads a phone number as the shared contact rule does', () => {
  it.each(HELD_AND_READ)('reads %s', (source, piece) => {
    const pieces = phonePiecesIn([source]);
    expect(pieces.size, source).toBeGreaterThan(0);
    expect(repeatsContactDigits(`xác nhận ${piece}`, pieces), source).toBe(true);
  });

  it('does not read as a number what the shared rule leaves alone: dates, amounts, counts', () => {
    for (const source of ['Báo giá 120.000.000 đồng', 'Họp ngày 05/12/2026', 'Chi 500.000 cho 20 bộ', 'Đơn 2026 001 245', 'Đếm 1 2 3 4 5 6 7 8 9']) expect(phonePiecesIn([source]).size, source).toBe(0);
  });
});
