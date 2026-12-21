// SPDX-License-Identifier: AGPL-3.0-only
// Kept where the invariant suite runs it from the base branch (#9158 review, #9159), so that a pull request cannot loosen the answer checks and their tests together. Copied from `meeting-phone-forms-parity.test.ts`, which stays as it is. Self-contained: it imports only the code under test. The list of forms is written out here (the ordinary test reads the shared file `kernel-contract/test/fixtures/phone-forms.json`, which an invariant file may not).
// Parity of the agent's reading of a phone number with the shared contact rule (#9155): the answer checks of catch-up, open points and commitments take the numbers a source writes through `phonePiecesIn`, which
// repeats the readings of `holdsContactDetail` that matter (the agent package does not import kernel-contract). Each form is one that the shared rule holds (the list is checked against the rule in kernel-contract); a form the rule gains and this reading misses shows up here as a test to extend or to list as known.
import { describe, expect, it } from 'vitest';
import { phonePiecesIn, repeatsContactDigits } from '../../src/member-vy/meeting-grounding.ts';

// Forms the shared rule holds and the reading must take as a phone number. A piece of the number written in a line then drops. The ordinary test of the same name reads this list from the kernel-contract fixture
// `phone-forms.json`, which kernel-contract checks against the shared rule; here it is written out so that the file imports only the code under test.
const HELD_AND_READ: Array<[string, string]> = [
  ["G\u1ecdi 0912 345 678 ngay", "345"],
  ["G\u1ecdi 0912.345.678", "345"],
  ["G\u1ecdi 0912-345-678", "345"],
  ["G\u1ecdi 0912345678", "345"],
  ["G\u1ecdi +84 912 345 678", "345"],
  ["G\u1ecdi 84.901.234.567", "234"],
  ["G\u1ecdi 090\u200b1234567", "234"],
  ["G\u1ecdi 090\u200d123\u200c4567", "234"],
  ["G\u1ecdi 090\u00a0123\u00a04567", "234"],
  ["G\u1ecdi 090\u2009123\u20094567", "234"],
  ["G\u1ecdi 090\u00ad1234567", "234"],
  ["G\u1ecdi 090\u2028123\u20284567", "234"],
  ["G\u1ecdi \uff10\uff19\uff10\uff11\uff12\uff13\uff14\uff15\uff16\uff17", "234"],
  ["G\u1ecdi (090) 1234567", "234"],
  ["G\u1ecdi (090) 123 4567", "234"],
  ["G\u1ecdi (028) 3822 1234", "382"],
  ["G\u1ecdi (+84) 901234567", "234"],
  ["G\u1ecdi (84) 901 234 567", "234"],
  ["G\u1ecdi [028] 38221234", "382"],
  ["G\u1ecdi 0901\u2013234\u2013567", "234"],
  ["G\u1ecdi 0901\u2014234\u2014567", "234"],
  ["G\u1ecdi 0901.234.567", "234"],
  ["G\u1ecdi +84.901.234.567", "234"],
  ["G\u1ecdi 0912345678\u0111", "345"],
  ["G\u1ecdi 0912/345/678", "345"],
  ["G\u1ecdi 0912:345:678", "345"],
  ["G\u1ecdi O9O1 234 567", "234"],
];

// What can follow a number in a sentence: a small figure after a comma, in brackets, after a slash or after a semicolon (the review of #9158: the joined reading made a run of twelve digits of "0901 234 567, 15").
const AFTER = [', 15 phút nữa gọi lại', ' (12 bộ còn thiếu)', '/12', ';20 người dự'];
const WITH_FIGURE_AFTER: Array<[string, string]> = HELD_AND_READ.flatMap(([source, piece]) => AFTER.map((after): [string, string] => [`${source}${after}`, piece]));

describe('the agent reads a phone number as the shared contact rule does', () => {
  it.each(HELD_AND_READ)('reads %s', (source, piece) => {
    const pieces = phonePiecesIn([source]);
    expect(pieces.size, source).toBeGreaterThan(0);
    expect(repeatsContactDigits(`xác nhận ${piece}`, pieces), source).toBe(true);
  });

  it.each(WITH_FIGURE_AFTER)('reads %s', (source, piece) => {
    const pieces = phonePiecesIn([source]);
    expect(pieces.size, source).toBeGreaterThan(0);
    expect(repeatsContactDigits(`xác nhận ${piece}`, pieces), source).toBe(true);
  });

  it('does not read as a number what the shared rule leaves alone: dates, amounts, counts', () => {
    for (const source of ['Báo giá 120.000.000 đồng', 'Họp ngày 05/12/2026', 'Chi 500.000 cho 20 bộ', 'Đơn 2026 001 245', 'Đếm 1 2 3 4 5 6 7 8 9']) expect(phonePiecesIn([source]).size, source).toBe(0);
  });
});
