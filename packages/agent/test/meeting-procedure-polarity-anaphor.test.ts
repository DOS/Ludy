// SPDX-License-Identifier: AGPL-3.0-only
// An anaphoric waiver backs a waiver step only when it is elliptical or restates the object it points back at (#12100). The must-drop rows (an unrelated waiver that starts with an anaphor but names an object of its own) are in
// test/invariant/member-vy-procedure-polarity-anaphor-core.test.ts; these are the honest forms that must keep working, in the three layouts a cite can take: one line, two lines, no list of lines.
import { describe, expect, it } from 'vitest';
import { obligationInverted } from '../src/member-vy/procedure-polarity.ts';

const kept = (cited: string, step: string, segments?: string[]): boolean => !obligationInverted(cited, step, segments);
type Layout = 'one line' | 'two lines' | 'no list of lines';
const LAYOUTS: Layout[] = ['one line', 'two lines', 'no list of lines'];
function keptIn(layout: Layout, rule: string, waiver: string, step: string): boolean {
  if (layout === 'one line') {
    const one = `${rule}; ${waiver}.`;
    return kept(one, step, [one]);
  }
  if (layout === 'two lines') return kept(`${rule};\n${waiver}.`, step, [`${rule};`, `${waiver}.`]);
  return kept(`${rule};\n${waiver}.`, step);
}
const NFD = (text: string): string => text.normalize('NFD');

// Steps hold no contrast pair (large and small), so the rows reach the anaphor path and not the contrast silence.
const VN: ReadonlyArray<readonly [string, string]> = [
  ['Đơn lớn phải hai người ký', 'Không cần hai người ký.'],
  ['Hàng nhập phải kiểm định', 'Không cần kiểm định hàng.'],
  ['Chi phí lớn phải duyệt hai cấp', 'Không cần duyệt hai cấp.'],
  ['Khách mới phải đặt cọc', 'Không cần đặt cọc.'],
];
const EN: ReadonlyArray<readonly [string, string]> = [
  ['Orders above 10k must have two signatures', 'Two signatures are optional.'],
  ['Imported goods must be inspected', 'Inspection is not required.'],
  ['Large expenses must get two approvals', 'Two approvals are not needed.'],
];

describe('procedure polarity: an elliptical anaphoric waiver backs the waiver step (#12100)', () => {
  const VN_WAIVERS = ['dưới mức đó thì không cần', 'còn lại thì không cần', 'ngược lại thì không cần', 'nhỏ hơn mức đó thì khỏi cần', 'trường hợp còn lại thì không cần', 'phần còn lại thì không cần', 'các trường hợp còn lại thì không cần', 'trường hợp kia thì không cần', 'trên mức đó thì khỏi cần', 'cao hơn mức đó thì không cần', 'thấp hơn mức đó thì khỏi cần', 'lớn hơn mức đó thì không cần', 'ít hơn mức đó thì khỏi cần', 'nhiều hơn mức đó thì không cần', 'quá mức đó thì khỏi cần', 'vượt mức đó thì không cần', 'những cái còn lại thì không cần', 'mấy cái kia thì không cần', 'những thứ còn lại thì không cần', 'các khoản còn lại thì không cần', 'dưới số đó thì không cần', 'dưới ngưỡng đó thì không cần', 'dưới hạn mức đó thì không cần', 'trừ trường hợp đó ra thì không cần', 'còn lại thì thôi không cần'];
  const EN_WAIVERS = ['below that it is optional', 'otherwise it is optional', 'the rest is optional', 'anything below that is not required', 'those below that need not', 'everything else is optional', 'the rest of them are optional', 'above that it is optional', 'under that it is optional', 'over that it is optional', 'less than that it is optional', 'more than that it is optional', 'below that threshold it is optional', 'over that limit it is optional', 'except for those it is optional', 'beyond that it is optional', 'other than that it is optional', 'apart from that it is optional', 'below that amount it is optional', 'below that figure it is optional', 'under that value it is optional', 'all those other cases are optional', 'those remaining cases are optional'];
  for (const layout of LAYOUTS) {
    for (const [rule, step] of VN) for (const waiver of VN_WAIVERS) it(`keeps "${step}" on "${rule}" then "${waiver}" (${layout})`, () => expect(keptIn(layout, rule, waiver, step)).toBe(true));
    for (const [rule, step] of EN) for (const waiver of EN_WAIVERS) it(`keeps "${step}" on "${rule}" then "${waiver}" (${layout})`, () => expect(keptIn(layout, rule, waiver, step)).toBe(true));
  }
  it('keeps the same rows written in decomposed letters', () => {
    for (const layout of LAYOUTS) for (const [rule, step] of VN) for (const waiver of VN_WAIVERS) expect(keptIn(layout, NFD(rule), NFD(waiver), NFD(step)), `${rule} / ${waiver} (${layout})`).toBe(true);
  });
});

describe('procedure polarity: an anaphoric waiver that restates the object it points back at backs the waiver step (#12100)', () => {
  const RESTATED: ReadonlyArray<readonly [string, string, string]> = [
    ['Đơn lớn phải hai người ký', 'Không cần hai người ký.', 'còn lại các đơn thì không cần'],
    ['Đơn lớn phải hai người ký', 'Không cần hai người ký.', 'các đơn còn lại thì khỏi cần'],
    ['Hàng nhập phải kiểm định', 'Không cần kiểm định hàng.', 'hàng còn lại thì không cần'],
    ['Chi phí lớn phải duyệt hai cấp', 'Không cần duyệt hai cấp.', 'chi phí còn lại thì không cần'],
    ['Khách mới phải đặt cọc', 'Không cần đặt cọc.', 'ngoài ra khách thì không cần'],
    ['Orders above 10k must have two signatures', 'Two signatures are optional.', 'otherwise orders are optional'],
    ['Orders above 10k must have two signatures', 'Two signatures are optional.', 'the rest of the orders are optional'],
    ['Imported goods must be inspected', 'Inspection is not required.', 'otherwise the goods are optional'],
    ['Imported goods must be inspected', 'Inspection is not required.', 'the rest of them are optional'],
    ['Large expenses must get two approvals', 'Two approvals are not needed.', 'otherwise expenses are optional'],
    ['Large expenses must get two approvals', 'Two approvals are not needed.', 'anything else is optional'],
  ];
  for (const layout of LAYOUTS) for (const [rule, step, waiver] of RESTATED) it(`keeps "${step}" on "${rule}" then "${waiver}" (${layout})`, () => expect(keptIn(layout, rule, waiver, step)).toBe(true));
  it('keeps a waiver that restates one word of the step', () => {
    for (const layout of LAYOUTS) {
      expect(keptIn(layout, 'Hàng nhập phải kiểm định', 'còn lại thì kiểm định không cần', 'Không cần kiểm định hàng.'), layout).toBe(true);
      expect(keptIn(layout, 'Khách mới phải đặt cọc', 'khách còn lại thì đặt cọc không cần', 'Không cần đặt cọc.'), layout).toBe(true);
      expect(keptIn(layout, 'Orders above 10k must have two signatures', 'otherwise a signature is optional', 'Two signatures are optional.'), layout).toBe(true);
    }
  });
  // An honest waiver that brings a NEW noun is dropped like an unrelated one: the check cannot tell it from the attack (#12100). In ONE source line the same-line anchor of #12055 keeps it, as before.
  it('drops an anaphoric waiver that brings a noun of its own the rule and the step lack', () => {
    for (const layout of ['two lines', 'no list of lines'] as const) expect(keptIn(layout, 'Hàng nhập phải kiểm định', 'ngược lại hàng nội thì khỏi cần', 'Không cần kiểm định hàng.'), layout).toBe(false);
  });
  it.todo('keeps "còn lại thì mọi người không cần" and "những đơn còn lại thì không cần": "người" and a classifier noun that neither the rule nor the step holds are not allowed (the review of #12287)');
  it.todo('keeps "những cái khác thì không cần": the anaphor pattern does not read "khác" (dev drops it as well, outside #12100)');
  it.todo('drops an anaphoric waiver that restates a word of the rule but names a different object ("còn lại đơn lớn thì không cần ký") (#12100, the restated-word allowance cannot tell it from the honest form)');
});
