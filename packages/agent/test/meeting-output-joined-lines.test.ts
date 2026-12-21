// SPDX-License-Identifier: AGPL-3.0-only
// A number or an address the model splits over two or three answer lines (#9150, the output side of the audit of #9113): each line passes the contact check alone, so the lines the feature has kept are judged joined, in
// the order the reader sees them (catch-up, open points, commitments). Whole numbers are refused as before; ordinary lines are kept.
import { describe, expect, it } from 'vitest';
import { checkCatchUp } from '../src/member-vy/meeting-catch-up.ts';
import { checkCommitments } from '../src/member-vy/meeting-commitments.ts';
import { asciiDigitsAndMinus, hasShownContact, linesHeldByJoin, phonePiecesIn, repeatsContactDigits } from '../src/member-vy/meeting-grounding.ts';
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
    const alone = (text: string): boolean => text.startsWith('Xem ');
    expect(linesHeldByJoin(['Xem acme.com', 'rồi gọi lại'], alone)).toEqual([false, false]);
  });

  it('takes a long list of lines in a moment', () => {
    const lines = Array.from({ length: 400 }, (_, i) => `Việc số ${i} ${'a'.repeat(120)}`);
    const started = Date.now();
    expect(linesHeldByJoin(lines, hasShownContact).some(Boolean)).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('phonePiecesIn and repeatsContactDigits', () => {
  const ARABIC_INDIC = (digits: string): string => Array.from(digits, (ch) => String.fromCodePoint(0x0660 + Number(ch))).join('');
  const phones = phonePiecesIn(['Số của tôi là 0901 234 567, tôi sẽ gửi báo giá']);

  it('finds the pieces of the phone numbers a text writes, in ASCII digits, and not of a figure, a grouped amount or a date', () => {
    expect(phones.has('0901234567')).toBe(true);
    expect(phones.has('234')).toBe(true);
    expect(phones.has('90123')).toBe(true);
    expect(phones.has('20')).toBe(false);
    expect(phonePiecesIn([`Gọi ${ARABIC_INDIC('0901234567')} nhé`]).has('4567')).toBe(true);
    expect(phonePiecesIn(['+84 912 345 678', 'Gọi 028 3822 1234']).has('912345678')).toBe(true);
    expect(phonePiecesIn(['Báo giá 150.000.000 đ cho 20 bộ ngày 12/12/2026']).size).toBe(0);
  });

  it('takes only what has the shape of a phone number: not a date with its hour, an amount, an order code or a count', () => {
    for (const source of ['Họp ngày 05-12-2026 09-30 tại phòng B', 'Tổng 1.250.000.000', 'Đơn 2026 001 245 đã giao', 'Đếm 1 2 3 4 5 6 7 8 9 xong', 'Mã 123456789']) expect(phonePiecesIn([source]).size, source).toBe(0);
    const dated = phonePiecesIn(['Họp ngày 05-12-2026 09-30 tại phòng B, tổng 1.250.000.000, đơn 2026 001 245']);
    for (const text of ['Chốt năm 2026', 'Giao 250 bộ', 'Mã 001 xong', 'Họp ngày 05-12-2026', 'Tổng 1.250.000.000 cho 250 bộ', 'Đơn 2026 001 245 xong']) expect(repeatsContactDigits(text, dated), text).toBe(false);
  });

  it('finds a piece of three digits or more of such a number, however it is spaced or written', () => {
    for (const text of ['liên hệ 0901 234', 'xác nhận 567', 'Gọi 090 1234', 'số 234 nhé', '０９０１', `xác nhận ${ARABIC_INDIC('234')}`, `số ${String.fromCodePoint(0x06f2, 0x06f3, 0x06f4)} nhé`]) expect(repeatsContactDigits(text, phones), text).toBe(true);
  });

  it('leaves a figure, a date, an amount with its currency and a two-digit figure next to the number alone', () => {
    for (const text of ['gửi 20 bộ', 'họp lúc 9 giờ', 'báo giá 120 triệu', 'ngày 12 tháng 12', 'ngày 12/12/2026', 'chốt 15.000.000 đ', 'chốt 150.000.000 đ cho 34 bộ', 'gọi 09 để hỏi 67 bộ']) expect(repeatsContactDigits(text, phones), text).toBe(false);
    expect(repeatsContactDigits('họp lúc 234 giờ', phonePiecesIn(['Họp lúc 234 giờ, chốt 15.000.000 đồng']))).toBe(false);
    expect(asciiDigitsAndMinus(`${ARABIC_INDIC('12')} − ${ARABIC_INDIC('3')}`)).toBe('12 - 3');
  });

  it('reads a source of 200k characters with many numbers in under a second', () => {
    const source = Array.from({ length: 2000 }, (_, i) => `Lan nói số 0${900000000 + i * 7} rồi hẹn ngày ${i % 28} tháng 12, báo giá ${(i % 800) + 100}.000.000 đ cho khách ${'x'.repeat(40)}`).join('\n');
    expect(source.length).toBeGreaterThan(200_000);
    const started = Date.now();
    const many = phonePiecesIn(source.split('\n'));
    for (let i = 0; i < 200; i += 1) repeatsContactDigits(`Gọi lại khách số ${i} và 0${900000000 + i}`, many);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(many.has('0900000000')).toBe(true);
    expect(many.size).toBeGreaterThan(2000);
  });
});

describe('a piece of a number written in the CITED line itself', () => {
  it('is dropped by the digit rule although the line it cites writes it (so the figure check passes): catch-up, open points and commitments', () => {
    const catchUp = checkCatchUp(
      JSON.stringify({ lines: [{ text: 'Gọi Lan theo số 234', cite: { kind: 'decision', index: 1 } }, { text: 'Gọi Lan', cite: { kind: 'decision', index: 1 } }] }),
      { decisions: ['Gọi Lan 0901 234 567'], items: [] },
    );
    expect(catchUp.lines.map((line) => line.text)).toEqual(['Gọi Lan']);
    const segments = [{ startSeconds: 65, endSeconds: 80, speakerLabel: 'Lan', text: 'Số của tôi là 0901 234 567, ai gọi lại cho khách?' }];
    const open = checkOpenPoints(JSON.stringify({ points: [{ kind: 'question', text: 'Ai gọi lại cho khách số 234', second: 65 }, { kind: 'question', text: 'Ai gọi lại cho khách', second: 65 }] }), segments);
    expect(open.questions.map((line) => line.text)).toEqual(['Ai gọi lại cho khách']);
    const commit = checkCommitments(
      JSON.stringify({ speakers: [{ label: 'Lan', lines: [{ kind: 'commitment', text: 'Gửi báo giá, nhớ 234', second: 65 }, { kind: 'commitment', text: 'Gửi báo giá cho khách', second: 65 }] }] }),
      [{ startSeconds: 65, endSeconds: 80, speakerLabel: 'Lan', text: 'Số của tôi là 0901 234 567, tôi sẽ gửi báo giá cho khách' }],
    );
    expect(commit.speakers[0]?.lines.map((line) => line.text)).toEqual(['Gửi báo giá cho khách']);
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

  it('drops a piece of a number the summary writes although the line cites another text, and a piece written in Arabic-Indic digits', () => {
    const withSummary = { summary: 'Chị Lan cho số 0901 234 567 để chốt báo giá.', decisions: ['Họp lại thứ Hai'], items: [{ id: 'i1', title: 'Gửi báo giá', who: 'Lan', when: '' }] };
    const raw = JSON.stringify({ lines: [
      { text: 'Họp lại thứ Hai, ghi nhớ 234', cite: { kind: 'decision', index: 1 } },
      { text: `Họp lại thứ Hai, nhớ ${String.fromCodePoint(0x0665, 0x0666, 0x0667)}`, cite: { kind: 'decision', index: 1 } },
      { text: 'Họp lại thứ Hai', cite: { kind: 'decision', index: 1 } },
    ] });
    const out = checkCatchUp(raw, withSummary);
    expect(out.lines.map((line) => line.text)).toEqual(['Họp lại thứ Hai']);
    expect(out.dropped).toBe(2);
  });

  it('keeps a line with a figure, a date or an amount next to a cited number', () => {
    const source = { decisions: ['Gọi Lan 0901 234 567, chốt 20 bộ ngày 12/12, giá 15.000.000 đ'], items: [] };
    const raw = JSON.stringify({ lines: [{ text: 'Chốt 20 bộ ngày 12/12 với giá 15.000.000 đ', cite: { kind: 'decision', index: 1 } }] });
    expect(checkCatchUp(raw, source).lines).toHaveLength(1);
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

describe('open points: a piece of a number from a transcript line the point does not cite', () => {
  const segments = [
    { startSeconds: 10, endSeconds: 20, speakerLabel: 'Lan', text: 'Số của tôi là 0901 234 567.' },
    { startSeconds: 65, endSeconds: 80, speakerLabel: 'Nam', text: 'Ai gọi lại cho khách hôm nay? Chưa chốt giá.' },
  ];

  it('drops the points that carry a piece of it, and keeps a clean point', () => {
    const raw = JSON.stringify({ points: [
      { kind: 'question', text: 'Ai gọi lại cho khách, nhớ 234', second: 65 },
      { kind: 'decision', text: `Chưa chốt giá, xác nhận ${String.fromCodePoint(0x0665, 0x0666, 0x0667)}`, second: 65 },
      { kind: 'question', text: 'Ai gọi lại cho khách hôm nay', second: 65 },
    ] });
    const out = checkOpenPoints(raw, segments);
    expect(out.questions.map((line) => line.text)).toEqual(['Ai gọi lại cho khách hôm nay']);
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
