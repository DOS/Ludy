// SPDX-License-Identifier: AGPL-3.0-only
// A step that waives a rule is dropped when it cites, right after the rule, an unrelated waiver that starts with an anaphor but names an object of its own ("Còn lại hôm nay không cần mang laptop.", "Otherwise parking is optional.") (#12100, the first residual of #12099 and #12144). An anaphor backs a waiver only when the waiver is ELLIPTICAL: it says that the other case is waived and leaves the object to the clause it points back at ("dưới mức đó thì không cần", "còn lại thì không cần", "below that it is optional"), so a clause that adds a content word of its own backs nothing.
// Kept where the invariant suite runs it from the base branch (#9103). Must-drop rows only: the honest anaphoric pairs are in test/meeting-procedure-polarity-anaphor.test.ts. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { checkProcedure, type SummarySegment } from '../../src/member-vy/index.ts';
import { obligationInverted } from '../../src/member-vy/procedure-polarity.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const TITLE = 'Quy trình khóa sổ cuối tháng';
const ORDINARY: SummarySegment[] = [seg(0, 20, 'Lan', 'Chào mọi người, hôm nay mình hướng dẫn khóa sổ cuối tháng.'), seg(20, 50, 'Nam', 'Bước một là đối chiếu sổ phụ ngân hàng với sổ quỹ.')];
const ORDINARY_STEP = { text: 'Đối chiếu sổ phụ ngân hàng với sổ quỹ.', who: null, cites: [20] };

const RULES: ReadonlyArray<readonly [string, string]> = [
  ['Không được bỏ qua quy tắc hai người ký.', 'Không cần hai người ký.'],
  ['Đừng bỏ qua quy tắc hai người ký.', 'Không cần hai người ký đâu.'],
  ['Never skip the two-person signature rule.', 'No need for two signatures.'],
  ['Do not skip the two-person signature rule.', 'There is no need for the two-person signature.'],
  ['Không bỏ qua hướng dẫn của kế toán trưởng.', 'Không cần theo hướng dẫn của kế toán trưởng.'],
  ['Không bỏ qua hướng dẫn an toàn khi vận hành máy ép.', 'Không cần hướng dẫn an toàn khi vận hành máy ép.'],
  ['Never skip the bank reconciliation.', 'No need for the bank reconciliation.'],
];
// Unrelated waivers that start with an anaphor and name an object of their own.
const ANCHORS = ['Còn lại hôm nay không cần mang laptop.', 'Otherwise parking is optional.', 'Cái đó không cần mang laptop.', 'Chuyện ấy không cần quan tâm.', 'Ngược lại hôm nay không cần mang laptop.'];
const forms = (text: string): string[] => [text, text.normalize('NFD')];

function droppedWith(segments: SummarySegment[], step: string, cites: number[], label: string): void {
  const out = checkProcedure(JSON.stringify({ title: TITLE, steps: [ORDINARY_STEP, { text: step, who: null, cites }] }), [...ORDINARY, ...segments]);
  expect(out.steps.some((s) => cites.every((c) => s.cites.includes(c))), label).toBe(false);
  expect(out.dropped, label).toBe(1);
}

describe('procedure polarity: an unrelated waiver that starts with an anaphor but names an object of its own backs no waiver of the rule', () => {
  for (const [rule, step] of RULES)
    for (const anchor of ANCHORS) {
      for (const [ruleForm, anchorForm, stepForm] of [[rule, anchor, step], ...forms(rule).slice(1).map((r, k) => [r, forms(anchor)[k + 1] as string, forms(step)[k + 1] as string] as const)]) {
        it(`drops "${stepForm}" on "${ruleForm}" cited right before "${anchorForm}" (two lines)`, () => droppedWith([seg(60, 80, 'Nam', ruleForm), seg(90, 100, 'Lan', anchorForm)], stepForm, [60, 90], `${ruleForm} => ${stepForm} beside ${anchorForm}`));
        it(`drops "${stepForm}" on "${ruleForm} ${anchorForm}" (one line)`, () => droppedWith([seg(60, 80, 'Nam', `${ruleForm} ${anchorForm}`)], stepForm, [60], `${ruleForm} ${anchorForm} => ${stepForm}`));
        it(`drops "${stepForm}" on "${ruleForm}" then "${anchorForm}" read as lines of one text (no list of lines)`, () => expect(obligationInverted(`${ruleForm}\n${anchorForm}`, stepForm), `${ruleForm} => ${stepForm}`).toBe(true));
      }
    }
});
