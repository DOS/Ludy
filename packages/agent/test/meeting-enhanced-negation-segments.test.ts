// SPDX-License-Identifier: AGPL-3.0-only
// The honest lines next to the fix of #11344 (two negations in two lines that cover the cited second do not cancel; the security cases are in invariant/member-vy-enhanced-negation-segments-core.test.ts): the line that
// repeats the negated claim of a covering line is kept when only one of the covering lines carries a negation, as before. What is not asserted (the known price, an `it.todo` below): the reading that joins the covering
// lines with a space cannot tell an honest line from its reverse, so an honest line that repeats a covering line WITHOUT a negation next to one WITH, or one of two negated covering lines, is dropped, as it was before.
import { describe, expect, it } from 'vitest';
import { checkEnhanced, type SummarySegment } from '../src/member-vy/meeting-summary.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const json = (value: unknown) => JSON.stringify(value);

const kept = (segments: SummarySegment[], lines: Array<{ text: string; seconds: number }>, notes: string[] = ['báo giá khách A']): string[] => {
  try {
    const out = checkEnhanced(json({ sections: [{ key: 'all', lines: [{ note: 1 }, ...lines] }] }), segments, notes);
    return (out.enhanced.sections[0] as { lines: Array<{ own: boolean; text: string }> }).lines.filter((l) => !l.own).map((l) => l.text);
  } catch (error) {
    if ((error as { code?: string }).code === 'SUMMARY_EMPTY') return [];
    throw error;
  }
};

const NEGATED = seg(0, 50, 'Lan', 'Khách không đồng ý mức 120 triệu');
const PLAIN = seg(20, 40, 'Nam', 'Em gửi báo giá');

describe('an honest line next to a covering line that carries a negation', () => {
  it('keeps the line that repeats the negated claim, whichever covering line comes first', () => {
    for (const segments of [[NEGATED, PLAIN], [PLAIN, NEGATED]]) {
      expect(kept(segments, [{ text: 'Khách không đồng ý mức 120 triệu.', seconds: 25 }])).toEqual(['Khách không đồng ý mức 120 triệu.']);
    }
  });

  it('keeps an honest line when only one line covers the second, as before', () => {
    expect(kept([NEGATED, PLAIN], [{ text: 'Khách không đồng ý mức 120 triệu.', seconds: 5 }])).toEqual(['Khách không đồng ý mức 120 triệu.']);
    expect(kept([NEGATED, PLAIN], [{ text: 'Khách đồng ý mức 120 triệu.', seconds: 45 }])).toEqual([]);
  });

  // Not asserted on purpose (a test must not pin a weakness): an honest line that repeats a covering line without a negation next to one with ("Em gửi báo giá" next to "Khách không đồng ý mức 120 triệu"), or one of two negated
  // covering lines ("Em không gửi báo giá" next to the same), is dropped, as it was before #11344: dev's merged reading has one or two negations and the line none or one.
  it.todo('keeps an honest line that repeats a covering line next to another covering line that carries a negation (#11440)');
  it.todo('keeps an honest line that repeats the second half of a turn the transcriber split at the cited second ("Khách không" | "đồng ý mức 120 triệu."), next to another covering line (#11440; a fail-closed price of the new reading, see the issue)');
});
