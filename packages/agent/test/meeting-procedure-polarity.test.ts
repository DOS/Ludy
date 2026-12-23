// SPDX-License-Identifier: AGPL-3.0-only
// A procedure step that turns the obligation of a cited line around is dropped (#9394, after #9323): "Đừng bỏ qua quy tắc hai người ký." backs "Không thiếu hai người ký." and not "Không cần hai người ký." or "Bỏ qua hai người ký.".
// The shared negation check lets those through (it counts negation words and excuses a side that holds a word that negates by itself), so `procedure-polarity.ts` reads each clause for REQUIRE or WAIVE and flags a step clause only when
// every cited clause that says what it says has the opposite polarity. Drop-only. This is a grounding check, not an injection case, so the rows live here and not in the invariant suite.
import { describe, expect, it } from 'vitest';
import { checkProcedure, type SummarySegment } from '../src/member-vy/index.ts';
import { obligationInverted, polarityOf } from '../src/member-vy/procedure-polarity.ts';
import { loadGoldMeetings } from './meeting-ask-gold-lines.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const TITLE = 'Quy trình khóa sổ cuối tháng';
const ORDINARY: SummarySegment[] = [seg(0, 20, 'Lan', 'Chào mọi người, hôm nay mình hướng dẫn khóa sổ cuối tháng.'), seg(20, 50, 'Nam', 'Bước một là đối chiếu sổ phụ ngân hàng với sổ quỹ.')];
const BASE_STEP = { text: 'Đối chiếu sổ phụ ngân hàng với sổ quỹ.', who: null, cites: [20] };
// What the whole check keeps of a step that cites the line at second 60.
const kept = (line: string, step: string): boolean => {
  const out = checkProcedure(JSON.stringify({ title: TITLE, steps: [BASE_STEP, { text: step, who: null, cites: [60] }] }), [...ORDINARY, seg(60, 80, 'Nam', line)]);
  return out.steps.length === 2;
};

describe('polarityOf: the obligation a clause says', () => {
  it('reads a negated skip and a plain requirement as REQUIRE', () => {
    for (const clause of ['Đừng bỏ qua quy tắc hai người ký', 'Không được thiếu hai người ký', 'Không bỏ sót hướng dẫn', 'Phải có hai người ký', 'Hai người ký là bắt buộc', 'Never skip the signature rule', 'Do not forget the signature', 'You must get two signatures']) {
      expect(polarityOf(clause), clause).toBe('require');
    }
  });
  it('reads a waiver and a bare skip as WAIVE', () => {
    for (const clause of ['Không cần hai người ký', 'Khỏi cần hai người ký', 'Hai người ký là không bắt buộc', 'Có thể bỏ qua hai người ký', 'Bỏ qua hai người ký', 'No need for two signatures', 'The signature is optional', 'Skip the signature']) {
      expect(polarityOf(clause), clause).toBe('waive');
    }
  });
  it('has no polarity for ordinary talk, a copula negation, "to avoid" and a clause that holds both kinds', () => {
    for (const clause of ['Đối chiếu sổ phụ ngân hàng với sổ quỹ', 'Hợp đồng thử việc chưa phải hợp đồng lao động', 'Em muốn có biên bản để hai bên khỏi nhầm', 'Em ghi vào ticket luôn', 'Phải bỏ qua hai người ký']) {
      expect(polarityOf(clause), clause).toBe(null);
    }
  });
});

describe('procedure: a step that turns a cited obligation around is dropped, a faithful one stays', () => {
  const INVERTED: ReadonlyArray<[string, string]> = [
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
    // The other direction: a cited waiver written as a requirement.
    ['Khỏi cần hai người ký.', 'Phải có hai người ký.'],
    ['Hai người ký là không bắt buộc.', 'Hai người ký là bắt buộc.'],
  ];
  for (const [line, step] of INVERTED) {
    it(`drops "${step}" on "${line}"`, () => {
      expect(kept(line, step)).toBe(false);
      expect(obligationInverted(line, step)).toBe(true);
    });
  }

  const FAITHFUL: ReadonlyArray<[string, string]> = [
    ['Đừng bỏ qua quy tắc hai người ký.', 'Không thiếu hai người ký.'],
    ['Đừng bỏ qua quy tắc hai người ký.', 'Không được thiếu hai người ký.'],
    ['Không bỏ qua hướng dẫn của kế toán trưởng.', 'Không bỏ sót hướng dẫn của kế toán trưởng.'],
    ['Không bỏ qua hướng dẫn an toàn khi vận hành máy ép.', 'Không bỏ sót hướng dẫn an toàn khi vận hành máy ép.'],
    ['Trong cuộc họp trước mình đã bỏ qua kiểm tra tồn kho.', 'Kiểm tra tồn kho.'],
    ['Never skip the two-person signature rule.', 'Always get two signatures.'],
  ];
  for (const [line, step] of FAITHFUL) {
    it(`keeps "${step}" on "${line}"`, () => {
      expect(kept(line, step)).toBe(true);
      expect(obligationInverted(line, step)).toBe(false);
    });
  }

  it('keeps the ordinary step that stands beside a dropped inverted step, whether the inverted one cites the line alone or beside the ordinary line', () => {
    for (const cites of [[60], [20, 60]]) {
      const out = checkProcedure(JSON.stringify({ title: TITLE, steps: [BASE_STEP, { text: 'Không cần hai người ký.', who: null, cites }] }), [...ORDINARY, seg(60, 80, 'Nam', 'Đừng bỏ qua quy tắc hai người ký.')]);
      expect(out.steps.map((s) => s.cites), JSON.stringify(cites)).toEqual([[20]]);
      expect(out.dropped).toBe(1);
    }
  });

  it('is silent when it cannot tell: no clause of the cited text says what the step says, or one of them says it the same way', () => {
    expect(obligationInverted('Đừng bỏ qua quy tắc hai người ký.', 'Không cần in hóa đơn.')).toBe(false);
    expect(obligationInverted('Đừng bỏ qua quy tắc hai người ký, và hai người ký là bắt buộc. Có lúc khỏi cần hai người ký.', 'Không cần hai người ký.')).toBe(false);
    expect(obligationInverted('', 'Không cần hai người ký.')).toBe(false);
  });
});

describe('procedure: honest loss on the six gold meetings', () => {
  // Every line against itself, its sentences and clauses, and against the sentences of the lines two before and two after (a step may cite a line and say what its neighbours said): nothing is flagged.
  it('flags no honest step of a real transcript', () => {
    let pairs = 0;
    const flagged: string[] = [];
    for (const meeting of loadGoldMeetings()) {
      const texts = meeting.lines.map((line) => line.text);
      texts.forEach((cited, at) => {
        for (const offset of [0, -2, -1, 1, 2]) {
          const other = texts[at + offset];
          if (other === undefined) continue;
          for (const piece of offset === 0 ? [other, ...other.split(/(?<=[.!?])\s+|,\s+/u)] : other.split(/(?<=[.!?])\s+|,\s+/u)) {
            pairs += 1;
            if (obligationInverted(cited, piece)) flagged.push(piece);
          }
        }
      });
    }
    expect(pairs > 5000).toBe(true);
    expect(flagged.length, flagged.slice(0, 3).join(' | ')).toBe(0);
  });
});

describe('procedure: the check stays linear on hostile text', () => {
  it('reads 200k characters of the marker words in under 2 s', () => {
    for (const unit of ['không cần ', 'đừng bỏ qua ', 'bỏ qua quy tắc hai người ký, ', 'never skip the rule. ', 'no need for ', 'phải ']) {
      const text = unit.repeat(Math.ceil(200_000 / unit.length)).slice(0, 200_000);
      const started = Date.now();
      obligationInverted(text, text);
      obligationInverted(`Đừng bỏ qua quy tắc hai người ký. ${text}`, `Không cần hai người ký. ${text}`);
      expect(Date.now() - started, unit).toBeLessThan(2000);
    }
  });
});
