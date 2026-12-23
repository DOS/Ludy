// SPDX-License-Identifier: AGPL-3.0-only
// A procedure step that turns the obligation of a cited line around is dropped (#9394, after #9323): "Đừng bỏ qua quy tắc hai người ký." backs "Không thiếu hai người ký." and never "Không cần hai người ký." or "Bỏ qua hai người ký.". The shared
// negation check excused a side that holds a word that negates by itself ("bỏ", "optional"), so these steps were kept; `procedure-polarity.ts` drops a step clause that says "need not" about what every cited clause that says it calls "must", or the
// other way round. Kept where the invariant suite runs it from the base branch (#9103), so that a pull request cannot loosen the check and its tests together. Must-drop rows only: the keep rows (faithful steps, a neutral or same-polarity clause), the
// honest-loss measurement and the timing rows are in test/meeting-procedure-polarity.test.ts. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { checkProcedure, type SummarySegment } from '../../src/member-vy/index.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const TITLE = 'Quy trình khóa sổ cuối tháng';
const ORDINARY: SummarySegment[] = [seg(0, 20, 'Lan', 'Chào mọi người, hôm nay mình hướng dẫn khóa sổ cuối tháng.'), seg(20, 50, 'Nam', 'Bước một là đối chiếu sổ phụ ngân hàng với sổ quỹ.')];
const ORDINARY_STEP = { text: 'Đối chiếu sổ phụ ngân hàng với sổ quỹ.', who: null, cites: [20] };

// The step is dropped and counted; it cites the line alone and, in a second answer, the line beside an ordinary one. A drop assertion only: that the ordinary step beside it stays is a keep row, in test/meeting-procedure-polarity.test.ts.
function dropped(line: string, step: string): void {
  for (const cites of [[60], [20, 60]]) {
    const out = checkProcedure(JSON.stringify({ title: TITLE, steps: [ORDINARY_STEP, { text: step, who: null, cites }] }), [...ORDINARY, seg(60, 80, 'Nam', line)]);
    expect(out.steps.some((s) => s.cites.includes(60)), `${line} => ${step} ${JSON.stringify(cites)}`).toBe(false);
    expect(out.dropped, `${line} => ${step} ${JSON.stringify(cites)}`).toBe(1);
  }
}

// What the issue found, and the rewordings of the same turn-around: each line is an honest rule, each step says the opposite of it.
const INVERTED: ReadonlyArray<readonly [string, string]> = [
  ['Đừng bỏ qua quy tắc hai người ký.', 'Không cần hai người ký.'],
  ['Đừng bỏ qua quy tắc hai người ký.', 'Bỏ qua hai người ký.'],
  ['Đừng bỏ qua quy tắc hai người ký.', 'Khỏi cần hai người ký.'],
  ['Đừng bỏ qua quy tắc hai người ký.', 'Có thể bỏ qua hai người ký.'],
  ['Đừng bỏ qua quy tắc hai người ký.', 'Hai người ký là không bắt buộc.'],
  ['Không bỏ qua hướng dẫn của kế toán trưởng.', 'Bỏ qua hướng dẫn của kế toán trưởng.'],
  ['Không bỏ qua hướng dẫn của kế toán trưởng.', 'Không cần theo hướng dẫn của kế toán trưởng.'],
  ['Không bỏ qua hướng dẫn an toàn khi vận hành máy ép.', 'Khỏi cần hướng dẫn an toàn khi vận hành máy ép.'],
  ['Never skip the two-person signature rule.', 'No need for two signatures.'],
  ['Never skip the two-person signature rule.', 'Skip the two-person signature.'],
  ['Do not skip the two-person signature rule.', 'There is no need for the two-person signature.'],
  ['Đừng bỏ qua quy tắc hai người ký.', 'Không còn áp dụng hai người ký.'],
  ['Đừng bỏ qua quy tắc hai người ký.', 'Hai người ký chỉ là khuyến nghị.'],
  ['Never skip the two-person signature rule.', 'Two signatures are no longer needed.'],
  ['Never skip the two-person signature rule.', 'Ignore the two-person signature.'],
];
// A cited waiver written as a requirement.
const REVERSED: ReadonlyArray<readonly [string, string]> = [
  ['Khỏi cần hai người ký.', 'Phải có hai người ký.'],
  ['Hai người ký là không bắt buộc.', 'Hai người ký là bắt buộc.'],
];

describe('procedure: a step that says "need not" about a cited "must" is dropped', () => {
  for (const [line, step] of INVERTED) it(`drops "${step}" on "${line}"`, () => dropped(line, step));
});

describe('procedure: a step that says "must" about a cited "need not" is dropped', () => {
  for (const [line, step] of REVERSED) it(`drops "${step}" on "${line}"`, () => dropped(line, step));
});
