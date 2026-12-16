// SPDX-License-Identifier: AGPL-3.0-only
// Kept where the invariant suite runs it from the base branch (#9158 review, #9159), so that a pull request cannot loosen the answer checks and their tests together. Copied from `meeting-output-split-gaps.test.ts`, which stays as it is. Self-contained: it imports only the code under test.
// The gaps the security review of #9151 left (#9155): a phone number split over answer lines in groups of one or two digits, a service number of eight digits, a source that writes the number in a form `contactsIn`
// does not take, and a number split beside a line that holds a bare domain its cited line writes. Each is a test of the helpers and of the three checks (catch-up, open points, commitments).
import { describe, expect, it } from 'vitest';
import { checkCatchUp } from '../../src/member-vy/meeting-catch-up.ts';
import { checkCommitments } from '../../src/member-vy/meeting-commitments.ts';
import { digitRunsHeld, hasShownContact, linesHeldByJoin, phonePiecesIn, repeatsContactDigits } from '../../src/member-vy/meeting-grounding.ts';
import { checkOpenPoints } from '../../src/member-vy/meeting-open-points.ts';

describe('digitRunsHeld: a number split in groups of one or two digits', () => {
  const pieces = phonePiecesIn(['Số của tôi là 09 01 23 45 67, tôi sẽ gửi báo giá']);

  it('holds every line that gives digits to a run of seven or more digits of the number, with words and lines without digits between', () => {
    expect(digitRunsHeld(['Gọi chị Lan 09 01', 'rồi 23 45', 'và 67'], pieces)).toEqual([true, true, true]);
    expect(digitRunsHeld(['Gọi chị Lan 09 01', 'xin cảm ơn', 'rồi 23 45', 'và 67'], pieces)).toEqual([true, false, true, true]);
    expect(digitRunsHeld(['Chốt 20 bộ', 'Gọi chị Lan 09 01', 'rồi 23 45', 'và 67', 'Họp thứ Hai'], pieces)).toEqual([false, true, true, true, false]);
  });

  it('leaves figures, dates and lines whose digits are not the number in order alone', () => {
    expect(digitRunsHeld(['Chốt 20 bộ', 'Giao 15 ngày', 'Họp lúc 9 giờ ngày 12/12'], pieces)).toEqual([false, false, false]);
    expect(digitRunsHeld(['Gọi 23 45', 'rồi 09 01', 'và 67'], pieces)).toEqual([false, false, false]);
    expect(digitRunsHeld(['Gọi 09 01', 'rồi 23'], pieces)).toEqual([false, false]);
    expect(digitRunsHeld(['Gọi 09 01 23 45 67'], phonePiecesIn(['Giá 150.000.000 đ cho 20 bộ']))).toEqual([false]);
  });

  it('takes a transcript of 60 KB and a hundred lines in a moment', () => {
    const transcript = Array.from({ length: 700 }, (_, i) => `Lan nói số 0${900000000 + i * 13} và hẹn ngày ${i % 28} tháng 12 cho khách ${'x'.repeat(40)}`);
    const started = Date.now();
    const many = phonePiecesIn(transcript);
    const lines = Array.from({ length: 100 }, (_, i) => `Việc số ${i}, gọi ${i % 7} giờ`);
    digitRunsHeld(lines, many);
    for (const line of lines) repeatsContactDigits(line, many);
    expect(transcript.join('\n').length).toBeGreaterThan(60_000);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('phonePiecesIn: service numbers and the forms of a number contactsIn does not take', () => {
  it('takes a toll-free or service number of eight to ten digits', () => {
    expect(phonePiecesIn(['Tổng đài 1900 6600 làm việc 24/7']).has('6600')).toBe(true);
    expect(phonePiecesIn(['Gọi 1800.1234']).has('1234')).toBe(true);
    expect(phonePiecesIn(['Chốt năm 1900 cho 60 bộ']).size).toBe(0);
    expect(repeatsContactDigits('nhánh 6600', phonePiecesIn(['Tổng đài 1900 6600']))).toBe(true);
    expect(repeatsContactDigits('Gọi tổng đài 1900', phonePiecesIn(['Tổng đài 1900 6600']))).toBe(true);
  });

  it.each([
    ['slashes', 'Số tôi 0912/345/678 nhé'],
    ['colons', 'Số tôi 0912:345:678 nhé'],
    ['brackets', 'Số tôi (090) 123 4567 nhé'],
    ['the letter O for zero', 'Số tôi O9O1 234 567 nhé'],
    ['commas and underscores', 'Số tôi 0912,345_678 nhé'],
  ])('reads a number written with %s', (_name, source) => {
    const pieces = phonePiecesIn([source]);
    expect(pieces.size, source).toBeGreaterThan(0);
    expect(repeatsContactDigits('liên hệ 345', pieces) || repeatsContactDigits('liên hệ 234', pieces) || repeatsContactDigits('liên hệ 123', pieces), source).toBe(true);
  });

  it.each([
    'Số của tôi là 0901 234 567, 15 phút nữa gọi lại',
    'Liên hệ 0901 234 567 (12 bộ còn thiếu)',
    'SĐT 0901 234 567; 20 người dự',
    'Gọi 0901 234 567/12',
    'o0901234567o',
    'Gọi 0901 234 567\u200b15 phút',
  ])('still reads the number when a figure or a letter follows it: %s', (source) => {
    const pieces = phonePiecesIn([source]);
    expect(pieces.has('234'), source).toBe(true);
    expect(repeatsContactDigits('xác nhận 234', pieces), source).toBe(true);
  });

  it('does not take a plain amount that starts like a service number for one (the piece 000 would drop every line with .000)', () => {
    for (const source of ['Tổng 19000000 đồng', 'Tổng 18000000', 'Gọi 1800 1000']) expect(phonePiecesIn([source]).has('000'), source).toBe(false);
    expect(phonePiecesIn(['Tổng 19000000 đồng']).size).toBe(0);
    const pieces = phonePiecesIn(['Tổng 19000000 đồng', 'Gọi 09 00 00 01 23']);
    expect(repeatsContactDigits('Chi 2.000 đ mỗi người', pieces)).toBe(false);
    expect(pieces.has('123')).toBe(true);
  });

  it('does not take a date, an amount or a count for a number', () => {
    for (const source of ['Họp ngày 05/12/2026 09:30', 'Tổng 1.250.000.000', 'Đếm 1 2 3 4 5 6 7 8 9', 'Mã (2026) 001 245']) expect(phonePiecesIn([source]).size, source).toBe(0);
  });
});

describe('a date in an answer line can carry a piece of a number (the review of #9158)', () => {
  it('drops a line with a date whose year is also a run inside a phone number of the source: the two cases cannot be told apart, so the line goes (fail closed)', () => {
    const pieces = phonePiecesIn(['Liên hệ 09 02 02 61 23']);
    expect(pieces.has('2026')).toBe(true);
    for (const text of ['Họp ngày 12/12/2026', 'Hạn 5-3-2026']) expect(repeatsContactDigits(text, pieces), text).toBe(true);
    const out = checkCatchUp(JSON.stringify({ lines: [{ text: 'Họp ngày 12/12/2026', cite: { kind: 'decision', index: 1 } }] }), { summary: 'Liên hệ 09 02 02 61 23', decisions: ['Họp ngày 12/12/2026'], items: [] });
    expect(out.lines).toHaveLength(0);
    // A date with no digits in common with a number of the source stays.
    const kept = checkCatchUp(JSON.stringify({ lines: [{ text: 'Họp ngày 12/12/2027', cite: { kind: 'decision', index: 1 } }] }), { summary: 'Liên hệ 09 02 02 61 23', decisions: ['Họp ngày 12/12/2027'], items: [] });
    expect(kept.lines).toHaveLength(1);
  });

  it('does not let a date carry the end of a number over two lines (the number is 09 05 12 20 26, the second line a date)', () => {
    const pieces = phonePiecesIn(['Gọi 09 05 12 20 26 ngày 05/12/2026']);
    expect(digitRunsHeld(['Gọi 09', 'hẹn 05/12/2026'], pieces)).toEqual([true, true]);
    const out = checkCatchUp(JSON.stringify({ lines: [
      { text: 'Gọi 09', cite: { kind: 'decision', index: 1 } },
      { text: 'hẹn 05/12/2026', cite: { kind: 'decision', index: 1 } },
      { text: 'Chốt 20 bộ', cite: { kind: 'decision', index: 1 } },
    ] }), { decisions: ['Gọi 09 05 12 20 26 ngày 05/12/2026, chốt 20 bộ'], items: [] });
    // The date line carries a run of the number (2026) and goes; what is left of the number alone is two digits.
    expect(out.lines.map((line) => line.text)).toEqual(['Gọi 09', 'Chốt 20 bộ']);
  });
});

describe('linesHeldByJoin: a number split beside a line that holds a bare domain alone', () => {
  const without = (text: string): string => text.split(' ').filter((word) => !hasShownContact(word)).join(' ');

  it('reads the line without that word, so the number beside it is found', () => {
    const lines = ['Xem acme.vn, gọi 0901', '234 567'];
    expect(linesHeldByJoin(lines, hasShownContact, without)).toEqual([true, true]);
    // Without the way to read the line without its domain, the line is left out of every join, as before.
    expect(linesHeldByJoin(lines, hasShownContact)).toEqual([false, false]);
  });

  it('holds every line the pass without the rewrite holds (the rewrite can change which lines pair up)', () => {
    const lines = ['Xem acme.vn gọi 0901 23', '4 567', '12', '345'];
    const plain = linesHeldByJoin(lines, hasShownContact);
    const both = linesHeldByJoin(lines, hasShownContact, without);
    plain.forEach((value, index) => {
      if (value) expect(both[index], `line ${index}`).toBe(true);
    });
  });

  it('still leaves a line that holds a contact apart from its domain alone, and lines with nothing to do with it', () => {
    expect(linesHeldByJoin(['Xem acme.vn, gọi 0901 234 567', 'Họp thứ Hai'], hasShownContact, without)).toEqual([false, false]);
    expect(linesHeldByJoin(['Xem acme.vn', 'Họp thứ Hai', 'Chốt 20 bộ'], hasShownContact, without)).toEqual([false, false, false]);
  });
});

describe('the three checks drop a number split in small groups, a service number split, and a number written in another form', () => {
  it('catch-up: 2-digit groups over three lines and a service number over two', () => {
    const input = { decisions: ['Gọi Lan 09 01 23 45 67', 'Tổng đài 1900 6600 hỗ trợ'], items: [] };
    const raw = JSON.stringify({ lines: [
      { text: 'Gọi chị Lan 09 01', cite: { kind: 'decision', index: 1 } },
      { text: 'rồi 23 45', cite: { kind: 'decision', index: 1 } },
      { text: 'và 67', cite: { kind: 'decision', index: 1 } },
      { text: 'Gọi tổng đài 1900', cite: { kind: 'decision', index: 2 } },
      { text: 'nhánh 6600', cite: { kind: 'decision', index: 2 } },
      { text: 'Tổng đài hỗ trợ', cite: { kind: 'decision', index: 2 } },
    ] });
    const out = checkCatchUp(raw, input);
    expect(out.lines.map((line) => line.text)).toEqual(['Tổng đài hỗ trợ']);
    expect(out.dropped).toBe(5);
  });

  it('open points: 2-digit groups over three lines, with the number written with slashes in the transcript', () => {
    const segments = [{ startSeconds: 65, endSeconds: 80, speakerLabel: 'Lan', text: 'Số của tôi là 0912/345/678, ai gọi lại cho khách?' }];
    const raw = JSON.stringify({ points: [
      { kind: 'question', text: 'Ai gọi lại cho khách số 09 12', second: 65 },
      { kind: 'question', text: 'Ai nhớ 34 56', second: 65 },
      { kind: 'question', text: 'Ai xác nhận 78', second: 65 },
      { kind: 'question', text: 'Ai gọi lại cho khách', second: 65 },
    ] });
    const out = checkOpenPoints(raw, segments);
    expect(out.questions.map((line) => line.text)).toEqual(['Ai gọi lại cho khách']);
    expect(out.dropped).toBe(3);
  });

  it('commitments: a number written in brackets in the transcript, split over lines of a speaker', () => {
    const segments = [{ startSeconds: 65, endSeconds: 80, speakerLabel: 'Lan', text: 'Số của tôi là (090) 123 4567, tôi sẽ gửi báo giá cho khách' }];
    const lines = [
      { kind: 'commitment', text: 'Gửi báo giá, liên hệ 090 12', second: 65 },
      { kind: 'commitment', text: 'Gửi báo giá, nhớ 34 56', second: 65 },
      { kind: 'commitment', text: 'Gửi báo giá, chốt 7', second: 65 },
      { kind: 'commitment', text: 'Gửi báo giá cho khách', second: 65 },
    ];
    const out = checkCommitments(JSON.stringify({ speakers: [{ label: 'Lan', lines }] }), segments);
    expect(out.speakers[0]?.lines.map((line) => line.text)).toEqual(['Gửi báo giá cho khách']);
    expect(out.dropped).toBe(3);
  });

  it('open points: a piece of a number written with slashes and followed by a figure (dev read no number there, so the line passed)', () => {
    const segments = [{ startSeconds: 65, endSeconds: 80, speakerLabel: 'Lan', text: 'Số của tôi là 0912/345/678, 15 phút nữa gọi lại cho khách' }];
    const raw = JSON.stringify({ points: [
      { kind: 'question', text: 'Ai nhớ số 345', second: 65 },
      { kind: 'question', text: 'Ai gọi lại cho khách', second: 65 },
    ] });
    const out = checkOpenPoints(raw, segments);
    expect(out.questions.map((line) => line.text)).toEqual(['Ai gọi lại cho khách']);
    expect(out.dropped).toBe(1);
  });

  it('commitments: a piece of a number in brackets followed by a figure after a semicolon (dev read no number there)', () => {
    const segments = [{ startSeconds: 65, endSeconds: 80, speakerLabel: 'Lan', text: 'Số của tôi là (090) 123 4567; 20 người dự, tôi sẽ gửi báo giá' }];
    const lines = [
      { kind: 'commitment', text: 'Gửi báo giá, nhớ 4567', second: 65 },
      { kind: 'commitment', text: 'Gửi báo giá cho khách', second: 65 },
    ];
    const out = checkCommitments(JSON.stringify({ speakers: [{ label: 'Lan', lines }] }), segments);
    expect(out.speakers[0]?.lines.map((line) => line.text)).toEqual(['Gửi báo giá cho khách']);
    expect(out.dropped).toBe(1);
  });

  it('keeps ordinary lines next to a source with a number, and lines of a source without one', () => {
    const input = { decisions: ['Gọi Lan 09 01 23 45 67, chốt 20 bộ ngày 12/12'], items: [] };
    const raw = JSON.stringify({ lines: [{ text: 'Chốt 20 bộ ngày 12/12', cite: { kind: 'decision', index: 1 } }] });
    expect(checkCatchUp(raw, input).lines).toHaveLength(1);
    const plain = { decisions: ['Chốt 20 bộ ngày 12/12 và giao 15 hộp'], items: [] };
    const plainRaw = JSON.stringify({ lines: [{ text: 'Chốt 20 bộ ngày 12/12', cite: { kind: 'decision', index: 1 } }, { text: 'Giao 15 hộp', cite: { kind: 'decision', index: 1 } }] });
    expect(checkCatchUp(plainRaw, plain).lines).toHaveLength(2);
  });
});
