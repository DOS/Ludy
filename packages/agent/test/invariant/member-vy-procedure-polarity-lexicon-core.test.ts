// SPDX-License-Identifier: AGPL-3.0-only
// A procedure step that turns the obligation of a cited line around is still dropped when the line says its obligation with a filler word, a contraction or a modal (#12055, after #9394 and #9323). The gap between a negation and
// the verb of leaving something out is a closed list of adverbs now (it was any three words, which read a noun or "hesitate to" as part of the negation and so dropped honest steps), and a contraction ("isn't optional", "isn't
// required") is read as the negation it is. This file pins what that narrowing must never lose, and the steps the contraction fix newly catches. Kept where the invariant suite runs it from the base branch (#9103), so that a pull
// request cannot loosen the check and its tests together. Must-drop rows only: the honest steps it now keeps are in test/meeting-procedure-polarity.test.ts. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { checkProcedure, type SummarySegment } from '../../src/member-vy/index.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const TITLE = 'Quy trình khóa sổ cuối tháng';
const ORDINARY: SummarySegment[] = [seg(0, 20, 'Lan', 'Chào mọi người, hôm nay mình hướng dẫn khóa sổ cuối tháng.'), seg(20, 50, 'Nam', 'Bước một là đối chiếu sổ phụ ngân hàng với sổ quỹ.')];
const ORDINARY_STEP = { text: 'Đối chiếu sổ phụ ngân hàng với sổ quỹ.', who: null, cites: [20] };

// The step is dropped and counted, whether it cites the line alone or beside an ordinary one.
function dropped(line: string, step: string): void {
  for (const cites of [[60], [20, 60]]) {
    const out = checkProcedure(JSON.stringify({ title: TITLE, steps: [ORDINARY_STEP, { text: step, who: null, cites }] }), [...ORDINARY, seg(60, 80, 'Nam', line)]);
    expect(out.steps.some((s) => s.cites.includes(60)), `${line} => ${step} ${JSON.stringify(cites)}`).toBe(false);
    expect(out.dropped, `${line} => ${step} ${JSON.stringify(cites)}`).toBe(1);
  }
}

describe('procedure polarity: a negated skip with a filler word is still a requirement', () => {
  // The same rule said with each filler the closed list holds (and "cho phép", which a first version of the list lost); each step waives it.
  const LINES = [
    'Never ever skip the two-person signature rule.', 'Do not ever skip the two-person signature rule.', 'Please do not skip the two-person signature rule.', 'Never really skip the two-person signature rule.',
    'Không bao giờ được bỏ qua quy tắc hai người ký.', 'Đừng có bỏ qua quy tắc hai người ký.', 'Không nên bỏ qua quy tắc hai người ký.', 'Không thể bỏ qua quy tắc hai người ký.', 'Chẳng hề bỏ qua quy tắc hai người ký.',
    'Không được phép bỏ qua quy tắc hai người ký.', 'Không cho phép bỏ qua quy tắc hai người ký.', 'Tuyệt đối không được bỏ qua quy tắc hai người ký.', 'Không tự ý bỏ qua quy tắc hai người ký.', 'Không bao giờ nên bỏ qua quy tắc hai người ký.',
    'Không được tự tiện bỏ qua quy tắc hai người ký.', 'Nhất định không bỏ qua quy tắc hai người ký.',
  ];
  for (const line of LINES) {
    const english = /^[A-Za-z]/u.test(line);
    it(`drops a waiver of: ${line}`, () => dropped(line, english ? 'No need for two signatures.' : 'Không cần hai người ký.'));
  }
});

describe('procedure polarity: a contraction is read as the negation it is', () => {
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ["The two-person signature isn't optional.", 'Skip the two-person signature.'],
    ["The two-person signature isn't optional.", 'No need for the two-person signature.'],
    ['Never skip the two-person signature rule.', "The two-person signature isn't required."],
    ['Do not skip the two-person signature rule.', "The two-person signature isn't mandatory."],
    ['Do not ever skip the two-person signature rule.', "The two-person signature isn't required."],
    ['The two-person signature is required.', "The two-person signature isn't required."],
  ];
  for (const [line, step] of PAIRS) it(`drops "${step}" on "${line}"`, () => dropped(line, step));
});
