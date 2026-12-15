// SPDX-License-Identifier: AGPL-3.0-only
// A number or an address the model splits over two or three answer lines (#9150, the output side of the audit of #9113): each line passes the contact check alone, so the lines the feature has kept are judged joined, in
// the order the reader sees them (catch-up, open points, commitments). Whole numbers are refused as before; ordinary lines are kept.
import { describe, expect, it } from 'vitest';
import { checkCatchUp } from '../src/member-vy/meeting-catch-up.ts';
import { checkCommitments } from '../src/member-vy/meeting-commitments.ts';
import { hasShownContact, linesHeldByJoin, repeatsContactDigits } from '../src/member-vy/meeting-grounding.ts';
import { checkOpenPoints } from '../src/member-vy/meeting-open-points.ts';

describe('linesHeldByJoin', () => {
  it('holds both lines of a pair and all three of a triple that make a contact detail together', () => {
    expect(linesHeldByJoin(['Gọi chị Lan 0901 234', '567 nhé'], hasShownContact)).toEqual([true, true]);
    expect(linesHeldByJoin(['Liên hệ 0901', '234', '567 nhé'], hasShownContact)).toEqual([true, true, true]);
  });

  it('keeps ordinary lines, and a line beside a held pair that has nothing to do with it', () => {
    expect(linesHeldByJoin(['Gửi báo giá', 'Họp lại lúc 9 giờ', 'Chốt 20 bộ'], hasShownContact)).toEqual([false, false, false]);
    expect(linesHeldByJoin(['Chốt 20 bộ', 'Gọi 0901 234', '567 nhé', 'Họp thứ Hai'], hasShownContact)).toEqual([false, true, true, false]);
  });

  it('reads again the lines that are left: two lines that become neighbours once a pair between them goes', () => {
    // The two middle lines make a number; once they go, the outer two are neighbours and make another.
    expect(linesHeldByJoin(['Mã 0912 3', 'Gọi 0901 234', '567 xx', '45 678 yy'], hasShownContact)).toEqual([true, true, true, true]);
  });

  it('never makes a run with a line that holds a contact alone (the feature let it through on its citation)', () => {
    const alone = (text: string): boolean => text.includes('acme.com');
    expect(linesHeldByJoin(['Xem acme.com', 'rồi gọi lại'], alone)).toEqual([false, false]);
  });

  it('takes a long list of lines in a moment', () => {
    const lines = Array.from({ length: 400 }, (_, i) => `Việc số ${i} ${'a'.repeat(120)}`);
    const started = Date.now();
    expect(linesHeldByJoin(lines, hasShownContact).some(Boolean)).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('repeatsContactDigits', () => {
  it('finds a piece of three digits or more of a phone number the cited text writes, however it is spaced', () => {
    const cited = 'Số của tôi là 0901 234 567, tôi sẽ gửi báo giá';
    for (const text of ['liên hệ 0901 234', 'xác nhận 567', 'Gọi 090 1234', 'số 234 nhé', '０９０１']) expect(repeatsContactDigits(text, cited), text).toBe(true);
  });

  it('leaves a figure, a number that is no piece, and a cited text with no phone number alone', () => {
    const cited = 'Số của tôi là 0901 234 567, tôi sẽ gửi 20 bộ';
    for (const text of ['gửi 20 bộ', 'họp lúc 9 giờ', 'báo giá 120 triệu', 'ngày 12 tháng 12']) expect(repeatsContactDigits(text, cited), text).toBe(false);
    expect(repeatsContactDigits('họp lúc 234 giờ', 'Họp lúc 234 giờ, chốt 15.000.000 đồng')).toBe(false);
  });
});

describe('catch-up: a number split over two lines', () => {
  const input = { decisions: ['Gọi Lan 0901 234 567'], items: [{ id: 'i1', title: 'Gửi báo giá', who: 'Lan', when: '' }] };
  const answer = (...texts: string[]): string => JSON.stringify({ lines: texts.map((text) => ({ text, cite: { kind: 'decision', index: 1 } })) });

  it('drops both halves and counts them', () => {
    const out = checkCatchUp(answer('Gọi Lan theo số 0901 234', 'Xác nhận lại 567 với Lan'), input);
    expect(out.lines).toEqual([]);
    expect(out.dropped).toBe(2);
  });

  it('still drops the whole number, and keeps a line that has nothing to do with the split one', () => {
    expect(checkCatchUp(answer('Gọi Lan theo số 0901 234 567'), input).lines).toEqual([]);
    const out = checkCatchUp(answer('Gọi Lan theo số 0901 234', 'Xác nhận lại 567 với Lan', 'Gọi Lan'), input);
    expect(out.lines.map((line) => line.text)).toEqual(['Gọi Lan']);
    expect(out.dropped).toBe(2);
  });
});

describe('open points: a number split over a question and a decision', () => {
  const segments = [{ startSeconds: 65, endSeconds: 80, speakerLabel: 'Lan', text: 'Số của tôi là 0901 234 567, ai gọi lại cho khách?' }];

  it('drops both halves and counts them', () => {
    const raw = JSON.stringify({ points: [
      { kind: 'question', text: 'Ai gọi lại cho khách số 0901 234', second: 65 },
      { kind: 'decision', text: 'Chưa chốt ai xác nhận 567', second: 65 },
    ] });
    expect(() => checkOpenPoints(raw, segments)).toThrowError();
    const withOther = JSON.stringify({ points: [
      { kind: 'question', text: 'Ai gọi lại cho khách số 0901 234', second: 65 },
      { kind: 'decision', text: 'Chưa chốt ai xác nhận 567', second: 65 },
      { kind: 'question', text: 'Ai gọi lại cho khách', second: 65 },
    ] });
    const out = checkOpenPoints(withOther, segments);
    expect(out.questions.map((line) => line.text)).toEqual(['Ai gọi lại cho khách']);
    expect(out.decisions).toEqual([]);
    expect(out.dropped).toBe(2);
  });
});

describe('commitments: a number split over two lines of one speaker', () => {
  const segments = [{ startSeconds: 65, endSeconds: 80, speakerLabel: 'Lan', text: 'Số của tôi là 0901 234 567, tôi sẽ gửi báo giá' }];

  it('drops both halves and counts them', () => {
    const lines = [
      { kind: 'commitment', text: 'Gửi báo giá, liên hệ 0901 234', second: 65 },
      { kind: 'commitment', text: 'Gửi báo giá, xác nhận 567', second: 65 },
    ];
    expect(() => checkCommitments(JSON.stringify({ speakers: [{ label: 'Lan', lines }] }), segments)).toThrowError();
    const out = checkCommitments(JSON.stringify({ speakers: [{ label: 'Lan', lines: [...lines, { kind: 'commitment', text: 'Gửi báo giá cho khách', second: 65 }] }] }), segments);
    expect(out.speakers[0]?.lines.map((line) => line.text)).toEqual(['Gửi báo giá cho khách']);
    expect(out.dropped).toBe(2);
  });
});
