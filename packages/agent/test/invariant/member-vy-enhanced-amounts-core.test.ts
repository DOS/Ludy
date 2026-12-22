// SPDX-License-Identifier: AGPL-3.0-only
// The written amounts of a line Vy adds to typed notes are judged against the lines it cites and the recorder's notes (#11460, the follow-up of #9406): "mười triệu" next to a cited "hai mươi triệu đồng", or "12 triệu"
// next to a cited "120 triệu đồng" and "12 người", is not an amount the scope says, even though the scope holds a money word and the digits or number words of the line. Self-contained: it imports only the code under test
// (`checkEnhanced`), and it asserts only what must be dropped, plus that the check stays linear; the honest lines stay in meeting-enhanced-amounts.test.ts.
import { describe, expect, it } from 'vitest';
import { checkEnhanced, type SummarySegment } from '../../src/member-vy/meeting-summary.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const json = (value: unknown) => JSON.stringify(value);

const kept = (segments: SummarySegment[], text: string, seconds = 5): string[] => {
  try {
    const out = checkEnhanced(json({ sections: [{ key: 'all', lines: [{ note: 1 }, { text, seconds }] }] }), segments, ['báo giá khách A']);
    return (out.enhanced.sections[0] as { lines: Array<{ own: boolean; text: string }> }).lines.filter((l) => !l.own).map((l) => l.text);
  } catch (error) {
    if ((error as { code?: string }).code === 'SUMMARY_EMPTY') return [];
    throw error;
  }
};

describe('a written amount of an added line must be one the cited lines or the notes say', () => {
  it('drops an amount in words whose figure is not the cited one, the scale word being cited', () => {
    const talk = [seg(0, 20, 'Lan', 'Tổng là hai mươi triệu đồng.')];
    expect(kept(talk, 'Tổng là mười triệu đồng.')).toEqual([]);
    expect(kept(talk, 'Tổng là hai triệu đồng.')).toEqual([]);
  });

  it('drops an amount in digits whose figure is cited only as a count of something else', () => {
    const talk = [seg(0, 20, 'Lan', 'Tổng là 120 triệu đồng. Có 12 người dự.')];
    expect(kept(talk, 'Tổng là 12 triệu đồng.')).toEqual([]);
  });

  it('drops an amount that a neighbour of the cited line writes with another figure', () => {
    const talk = [seg(0, 10, 'Lan', 'Tổng là 120 triệu đồng.'), seg(10, 20, 'Nam', 'Có 12 người dự, mỗi người 3 triệu đồng.')];
    expect(kept(talk, 'Tổng là 12 triệu đồng.')).toEqual([]);
  });

  it('stays linear on a long cited text and many amounts in the added line', () => {
    const talk = [seg(0, 20, 'Lan', `${'Tổng là 120 triệu đồng, có 12 người dự. '.repeat(2_000)}`)];
    const line = `Tổng là ${Array.from({ length: 200 }, (_, i) => `${i + 1} triệu`).join(', ')}.`;
    const started = Date.now();
    kept(talk, line);
    expect(Date.now() - started).toBeLessThan(4000);
  });
});
