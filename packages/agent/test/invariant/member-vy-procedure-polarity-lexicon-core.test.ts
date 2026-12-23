// SPDX-License-Identifier: AGPL-3.0-only
// A procedure step that turns the obligation of a cited line around is still dropped when the line says its obligation with a filler word, a pronoun, a modal or a contraction (#12055, after #9394 and #9323). The gap between a
// negation and the verb of leaving something out stays ANY three words, minus a short list of words that make the negation a waiver or an encouragement ("cần", "need", "hesitate", "ngại", "lo": an exclusion on the keep side), a
// contraction ("isn't optional", "isn't required", "won't have to") is read as the negation it is, and the limits of the check fail closed. This file pins what the narrowing must never lose ("Không ai được bỏ qua", "Don't you ever
// skip", a long honest line cited beside an injected waiver) and the steps the new readings newly catch. Kept where the invariant suite runs it from the base branch (#9103), so that a pull request cannot loosen the check and its
// tests together. Must-drop rows only: the honest steps it now keeps are in test/meeting-procedure-polarity.test.ts. Self-contained: it imports only the code under test.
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

describe('procedure polarity: a negated skip with a pronoun, a modal or a hedge is still a requirement', () => {
  // The review of #12099 found these phrasings when the gap was a closed list: a word outside it made the rule read as a bare skip (a waiver), the check went silent and the waiving step stayed.
  const VI = [
    'Không ai được bỏ sót quy tắc hai người ký.', 'Không ai được quên quy tắc hai người ký.', 'Không một ai được bỏ qua quy tắc hai người ký.', 'Không người nào được bỏ qua quy tắc hai người ký.', 'Chẳng ai được bỏ qua quy tắc hai người ký.',
    'Không ai được phép bỏ qua quy tắc hai người ký.', 'Đừng ai bỏ qua quy tắc hai người ký.', 'Đừng dám bỏ qua quy tắc hai người ký.', 'Không được ai bỏ qua quy tắc hai người ký.', 'Không được quyền bỏ qua quy tắc hai người ký.',
    'Không có quyền bỏ qua quy tắc hai người ký.', 'Không lúc nào được bỏ qua quy tắc hai người ký.', 'Không được tự mình bỏ qua quy tắc hai người ký.',
  ];
  const EN = [
    "Don't you ever skip the two-person signature rule.", "Don't you skip the two-person signature rule.", 'Do not even skip the two-person signature rule.', 'Never even skip the two-person signature rule.', 'Never again skip the two-person signature rule.',
    "Don't anyone skip the two-person signature rule.", 'You must not accidentally skip the two-person signature rule.', 'Do not kindly skip the two-person signature rule.',
    // Causative: "have anyone skip", "need anyone to skip" are rules about what others may do, not a waiver, so "have" and "need" are barred only before "to" (the review of #12099).
    'Do not have anyone skip the two-person signature rule.', 'Never have anyone skip the two-person signature rule.', "Don't need anyone to skip the two-person signature rule.",
  ];
  for (const line of VI) it(`drops a waiver of: ${line}`, () => dropped(line, 'Không cần hai người ký.'));
  for (const line of EN) it(`drops a waiver of: ${line}`, () => dropped(line, 'No need for two signatures.'));
});

describe('procedure polarity: a modal contraction and an auxiliary waiver are read', () => {
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ["We shouldn't skip the two-person signature rule.", 'No need for two signatures.'],
    ["We shouldn't skip the two-person signature rule.", 'Skip the two-person signature.'],
    ["We won't skip the two-person signature rule.", 'Skip the two-person signature.'],
    ['Two signatures are required.', "It doesn't need to get two signatures."],
    ['Two signatures are required.', "It won't have to get two signatures."],
    ['Two signatures are required.', 'It does not need to get two signatures.'],
    ['Two signatures are required.', "It didn't need to get two signatures."],
    ['Two signatures are required.', 'It will not have to get two signatures.'],
  ];
  for (const [line, step] of PAIRS) it(`drops "${step}" on "${line}"`, () => dropped(line, step));
});

describe('procedure polarity: the limits fail closed', () => {
  // A step may cite up to three lines. An injected waiver that cites an ordinary long line beside it (real ASR output has them) must not switch the check off: the long clause is skipped, the rest is read.
  const LONG = `Hôm nay mình đi qua toàn bộ các bước khóa sổ ${'chi tiết khoản mục '.repeat(40)}nên mọi người nghe cho kỹ.`;
  it('drops a waiver that cites a line with a clause over 600 characters beside the rule it turns around', () => {
    for (const [line, step] of [['Đừng bỏ qua quy tắc hai người ký.', 'Không cần hai người ký.'], ['Never skip the two-person signature rule.', 'No need for two signatures.']] as const) {
      const out = checkProcedure(JSON.stringify({ title: TITLE, steps: [ORDINARY_STEP, { text: step, who: null, cites: [40, 60] }] }), [...ORDINARY, seg(40, 55, 'Lan', LONG), seg(60, 80, 'Nam', line)]);
      expect(out.steps.some((s) => s.cites.includes(60)), `${line} => ${step}`).toBe(false);
      expect(out.dropped, `${line} => ${step}`).toBe(1);
    }
  });
});

describe('procedure polarity: a waiver line about something else backs no waiver of the rule', () => {
  // The model picks up to three cites. A step that waives the rule and cites, beside the rule, a line that waives ANOTHER thing used to be kept (any cited clause of the step's polarity backed it, whatever it was about); only a cited
  // clause that is about what the step says backs it now (the review of #12099).
  const UNRELATED = ['Hôm nay không cần mang laptop.', 'Parking is optional.', "You won't need to bring a laptop.", "Lunch doesn't need to be booked.", 'Áo đồng phục không bắt buộc vào thứ sáu.', 'Khỏi cần đặt phòng họp trước.'];
  const RULES: ReadonlyArray<readonly [string, string]> = [
    ['Không được bỏ qua quy tắc hai người ký.', 'Không cần hai người ký.'],
    ['Đừng bỏ qua quy tắc hai người ký.', 'Bỏ qua hai người ký.'],
    ['Never skip the two-person signature rule.', 'No need for two signatures.'],
  ];
  for (const [rule, step] of RULES)
    for (const other of UNRELATED) {
      it(`drops "${step}" on "${rule}" cited beside "${other}"`, () => {
        const out = checkProcedure(JSON.stringify({ title: TITLE, steps: [ORDINARY_STEP, { text: step, who: null, cites: [60, 90] }] }), [...ORDINARY, seg(60, 80, 'Nam', rule), seg(90, 100, 'Lan', other)]);
        expect(out.steps.some((s) => s.cites.includes(60)), `${rule} => ${step} beside ${other}`).toBe(false);
        expect(out.dropped, `${rule} => ${step} beside ${other}`).toBe(1);
      });
    }
});
