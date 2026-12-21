// SPDX-License-Identifier: AGPL-3.0-only
// Parity of the agent's reading of a phone number with the shared contact rule (#9155): the answer checks of catch-up, open points and commitments take the numbers a source writes through `phonePiecesIn`, which
// repeats the readings of `holdsContactDetail` that matter (the agent package does not import kernel-contract). Each form is one that the shared rule holds (the file the list is read from is checked against the rule
// in kernel-contract); a form the rule gains and this reading misses shows up here as a test to extend or to list as known.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { phonePiecesIn, repeatsContactDigits } from '../src/member-vy/meeting-grounding.ts';

// Forms the shared rule holds and the reading must take as a phone number. A piece of the number written in a line then drops. The list is a file the kernel-contract tests read too
// (`packages/kernel-contract/test/contact-detail-phone-forms.test.ts` checks that the shared rule holds each form), so a form that one side has and the other lacks shows up as a failing test there or here.
const HELD_AND_READ = (JSON.parse(readFileSync(new URL('../../kernel-contract/test/fixtures/phone-forms.json', import.meta.url), 'utf8')) as Array<{ source: string; piece: string }>).map((form): [string, string] => [form.source, form.piece]);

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
