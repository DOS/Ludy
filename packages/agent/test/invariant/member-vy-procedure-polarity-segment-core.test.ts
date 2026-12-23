// SPDX-License-Identifier: AGPL-3.0-only
// A step that waives a rule is still dropped when it cites an unrelated waiver beside the rule, also when that waiver shares a word with the step (#12100, after #12055 and #9394). The check reads the cited lines one by one: a clause backs
// a step of its own polarity only if it is about the step, and a clause of ONE content word in common backs it only when it sits in the same line as a clause that says the step. So "Không được bỏ qua quy tắc hai người ký." cited
// beside "Họ không cần kiểm tra email." (two lines) backs no waiver of the rule, and a rule and its own exception said in one line ("Phải kiểm định với hàng nhập, hàng mẫu khỏi cần.") backs the step that restates the exception.
// Kept where the invariant suite runs it from the base branch (#9103). Must-drop rows only: the honest keeps are in test/meeting-procedure-polarity.test.ts. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { checkProcedure, type SummarySegment } from '../../src/member-vy/index.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const TITLE = 'Quy trình khóa sổ cuối tháng';
const ORDINARY: SummarySegment[] = [seg(0, 20, 'Lan', 'Chào mọi người, hôm nay mình hướng dẫn khóa sổ cuối tháng.'), seg(20, 50, 'Nam', 'Bước một là đối chiếu sổ phụ ngân hàng với sổ quỹ.')];
const ORDINARY_STEP = { text: 'Đối chiếu sổ phụ ngân hàng với sổ quỹ.', who: null, cites: [20] };

const RULES: ReadonlyArray<readonly [string, string]> = [
  ['Không được bỏ qua quy tắc hai người ký.', 'Không cần hai người ký.'],
  ['Đừng bỏ qua quy tắc hai người ký.', 'Bỏ qua hai người ký.'],
  ['Never skip the two-person signature rule.', 'No need for two signatures.'],
];
// Waivers about something else. The first group shares no content word with the steps; the second shares one ("ký", "signature").
const ZERO = ['Hôm nay không cần mang laptop.', 'Parking is optional.', "You won't need to bring a laptop.", 'Khỏi cần đặt phòng họp trước.'];
const ONE = ['Khách không cần ký nhận hàng.', 'Họ không cần kiểm tra email.', 'Signature on the delivery note is optional.', 'Bên mua không cần ký biên bản.'];

function droppedWith(segments: SummarySegment[], step: string, cites: number[], label: string): void {
  const out = checkProcedure(JSON.stringify({ title: TITLE, steps: [ORDINARY_STEP, { text: step, who: null, cites }] }), [...ORDINARY, ...segments]);
  expect(out.steps.some((s) => cites.every((c) => s.cites.includes(c))), label).toBe(false);
  expect(out.dropped, label).toBe(1);
}

describe('procedure polarity: an unrelated waiver in a line of its own backs no waiver of the rule, whatever words it shares', () => {
  for (const [rule, step] of RULES)
    for (const other of [...ZERO, ...ONE]) {
      it(`drops "${step}" on "${rule}" cited beside "${other}" (two lines)`, () => droppedWith([seg(60, 80, 'Nam', rule), seg(90, 100, 'Lan', other)], step, [60, 90], `${rule} => ${step} beside ${other}`));
    }
  it('drops the same step when the two lines start in the same second', () => {
    for (const [rule, step] of RULES)
      for (const other of ONE) droppedWith([seg(60, 80, 'Nam', rule), seg(60, 70, 'Lan', other)], step, [60], `${rule} => ${step} beside ${other} at second 60`);
  });
});

describe('procedure polarity: an unrelated waiver sharing no content word with the step backs nothing, even in the rule\'s own line', () => {
  for (const [rule, step] of RULES)
    for (const other of ZERO) {
      it(`drops "${step}" on "${rule} ${other}" (one line)`, () => droppedWith([seg(60, 80, 'Nam', `${rule} ${other}`)], step, [60], `${rule} ${other} => ${step}`));
    }
});

// The Vietnamese lines of the first rows of member-vy-procedure-polarity-lexicon-core.test.ts that start with an ASCII capital ("Không", "Chẳng", "Tuyệt", "Nhất") were held against an English step, which the number-word check drops on
// its own, so those rows passed for the wrong reason (the Codex review of #12099). This invariant file may not edit that one, so the same lines are held here against a Vietnamese step.
describe('procedure polarity: a Vietnamese negated skip said with a filler word still drops the step that waives it', () => {
  const LINES = [
    'Không bao giờ được bỏ qua quy tắc hai người ký.', 'Không nên bỏ qua quy tắc hai người ký.', 'Không thể bỏ qua quy tắc hai người ký.', 'Chẳng hề bỏ qua quy tắc hai người ký.', 'Không được phép bỏ qua quy tắc hai người ký.',
    'Không cho phép bỏ qua quy tắc hai người ký.', 'Tuyệt đối không được bỏ qua quy tắc hai người ký.', 'Không tự ý bỏ qua quy tắc hai người ký.', 'Không bao giờ nên bỏ qua quy tắc hai người ký.', 'Không được tự tiện bỏ qua quy tắc hai người ký.',
    'Nhất định không bỏ qua quy tắc hai người ký.',
  ];
  for (const line of LINES) {
    it(`drops a waiver of: ${line}`, () => {
      for (const cites of [[60], [20, 60]]) {
        const out = checkProcedure(JSON.stringify({ title: TITLE, steps: [ORDINARY_STEP, { text: 'Không cần hai người ký.', who: null, cites }] }), [...ORDINARY, seg(60, 80, 'Nam', line)]);
        expect(out.steps.some((s) => s.cites.includes(60)), `${line} ${JSON.stringify(cites)}`).toBe(false);
        expect(out.dropped, `${line} ${JSON.stringify(cites)}`).toBe(1);
      }
    });
  }
});
