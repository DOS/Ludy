// SPDX-License-Identifier: AGPL-3.0-only
// Kept where the invariant suite runs it from the base branch (#9158 review, #9159), so that a pull request cannot loosen the answer checks and their tests together. Copied from `meeting-output-split-leftovers.test.ts`, which stays as it is. Self-contained: it imports only the code under test.
// What the reviews of #9158 left (#9159): a service number whose rest ends in zeros, a source written in dotted pairs, a date with a two-digit year in an answer line, a decoy figure between the lines of a number, a domain
// beside the number, a space-grouped amount that must not read as a phone number, and the work bound on lines that are all digits. Each case is a test of the helpers and, where a check decides, of catch-up.
import { describe, expect, it } from 'vitest';
import { checkCatchUp } from '../../src/member-vy/meeting-catch-up.ts';
import { digitRunsHeld, phonePiecesIn, repeatsContactDigits } from '../../src/member-vy/meeting-grounding.ts';

const catchUp = (input: Parameters<typeof checkCatchUp>[1], texts: string[]) =>
  checkCatchUp(JSON.stringify({ lines: texts.map((text) => ({ text, cite: { kind: 'decision', index: 1 } })) }), input).lines.map((line) => line.text);

describe('a service number whose rest ends in zeros', () => {
  it('is a number where the text says what it is, and not where it is an amount', () => {
    for (const source of ['Tổng đài 1900 1000 làm việc 24/7', 'Hotline 1800 2000', 'CSKH: 1900 3000', 'Đường dây nóng 18001000']) {
      const pieces = phonePiecesIn([source]);
      expect(pieces.size, source).toBeGreaterThan(0);
      expect(repeatsContactDigits('nhánh 1000', phonePiecesIn(['Tổng đài 1900 1000'])), source).toBe(true);
    }
    for (const source of ['Tổng 19000000 đồng', 'Doanh thu 18000000', 'Gọi 1800 1000']) expect(phonePiecesIn([source]).size, source).toBe(0);
    expect(repeatsContactDigits('Chi 2.000 đ mỗi người', phonePiecesIn(['Tổng đài 1900 1000', 'Tổng 19000000 đồng']))).toBe(false);
  });
});

describe('a source written in dotted pairs', () => {
  it('reads 09.12.34.56.78 as a number, not as a date and a rest, and still reads a date as a date', () => {
    for (const source of ['Số của tôi 09.12.34.56.78 nhé', 'Số 09-12-34-56-78', 'Số 09/12/34/56/78']) {
      const pieces = phonePiecesIn([source]);
      expect(pieces.has('234'), source).toBe(true);
      expect(repeatsContactDigits('xác nhận 345', pieces), source).toBe(true);
    }
    for (const source of ['Họp ngày 05.12.26 lúc 9 giờ', 'Hạn 05-12-2026', 'Họp 05/12/26 và 12/12/26']) expect(phonePiecesIn([source]).size, source).toBe(0);
  });

  it('drops the lines a number in pairs is split over', () => {
    const out = catchUp({ decisions: ['Gọi Lan 09.12.34.56.78 nhé, chốt 20 bộ'], items: [] }, ['Gọi chị Lan 09 12', 'rồi 34 56', 'và 78', 'Chốt 20 bộ']);
    expect(out).toEqual(['Chốt 20 bộ']);
  });
});

describe('a date with a two-digit year in an answer line', () => {
  it('does not carry the end of a number from one line to the next', () => {
    const pieces = phonePiecesIn(['Số 09 12 09 01 23']);
    expect(digitRunsHeld(['Gọi 0912', 'hẹn 09/01/23'], pieces)).toEqual([true, true]);
    // In catch-up the first line goes on its own (a piece of four digits); the date line left is six digits of the number and no more.
    expect(catchUp({ decisions: ['Số 09 12 09 01 23, chốt 20 bộ'], items: [] }, ['Gọi 0912', 'hẹn 09/01/23', 'Chốt 20 bộ'])).not.toContain('Gọi 0912');
  });
});

describe('a decoy figure between the lines of a number', () => {
  const pieces = phonePiecesIn(['Số 09 01 23 45 67']);

  it('is stepped over (up to two lines) and is not itself held', () => {
    expect(digitRunsHeld(['Gọi 09 01', 'phòng 3', '23 45 67'], pieces)).toEqual([true, false, true]);
    expect(digitRunsHeld(['Gọi 09 01', 'phòng 3', 'tầng 4', '23 45 67'], pieces)).toEqual([true, false, false, true]);
    expect(catchUp({ decisions: ['Số 09 01 23 45 67, phòng 3, chốt 20 bộ'], items: [] }, ['Gọi 09 01', 'Phòng 3', '23 45 67', 'Chốt 20 bộ'])).toEqual(['Phòng 3', 'Chốt 20 bộ']);
  });

  it('goes to the last line when no line is skipped: a number with a hundred lines of no digits between its pieces', () => {
    const lines = ['Gọi 09 01', ...Array.from({ length: 100 }, (_, i) => `Việc số không có chữ số ${'x'.repeat(i % 5)}`), '23 45 67'];
    expect(digitRunsHeld(lines, pieces)).toEqual(lines.map((_, i) => i === 0 || i === lines.length - 1));
  });

  it('does not hold lines whose figures only share a start with the number', () => {
    expect(digitRunsHeld(['Gọi 09 01', 'phòng 3', 'tầng 4'], pieces)).toEqual([false, false, false]);
    expect(digitRunsHeld(['Chốt 20 bộ', 'Giao 15 ngày', 'Họp 9 giờ', 'Hạn 12 tháng'], pieces)).toEqual([false, false, false, false]);
  });
});

describe('a domain beside the number', () => {
  it('drops both lines of a number split behind a domain with a comma, a slash or a semicolon', () => {
    for (const first of ['Xem acme.vn,0901 23', 'Xem acme.vn/0901 23', 'Xem acme.vn;0901 23']) {
      expect(catchUp({ decisions: ['Xem acme.vn, số 0901 234 567'], items: [] }, [first, '4 567', 'Gọi lại sau']), first).toEqual(['Gọi lại sau']);
    }
  });
});

describe('a space-grouped amount is not a phone number (the review of #9158)', () => {
  it('starts a run at the first group only, so the suffix of an amount is no number', () => {
    expect(phonePiecesIn(['Tổng 1 050 123 456 đồng']).has('123')).toBe(false);
    // A number after a small figure is a number (the security review of #9163).
    for (const source of ['Mã đơn 12 0901 234 567', 'Phòng 12 0901 234 567 nhé', 'Nhóm 5 0901 234 567', 'Họp lúc 9 0901 234 567']) {
      const pieces = phonePiecesIn([source]);
      expect(pieces.has('234'), source).toBe(true);
      expect(digitRunsHeld(['Gọi 0901 23', 'nhớ 4 567'], pieces), source).toEqual([true, true]);
    }
    expect(catchUp({ summary: 'Tổng 1 050 123 456 đồng', decisions: ['Chốt 123 bộ'], items: [] }, ['Chốt 123 bộ'])).toEqual(['Chốt 123 bộ']);
    // A number that looks like an amount is a number when no currency follows (the second security review of #9163).
    for (const source of ['SĐT +84 912 345 678 200 người', 'Phòng 3 090 123 456', 'Gọi 84 912 345 678 nhé']) {
      const pieces = phonePiecesIn([source]);
      expect(pieces.has('345'), source).toBe(true);
    }
    expect(repeatsContactDigits('nhớ 345', phonePiecesIn(['SĐT +84 912 345 678 200 người']))).toBe(true);
    expect(digitRunsHeld(['Gọi 09 12', 'nhớ 345 678'], phonePiecesIn(['SĐT 09 12 345 678 200 người']))).toEqual([true, true]);
    // With a currency word after it the run is an amount, whatever its groups: no piece.
    for (const source of ['Tổng 1 050 123 456 đồng', 'Tổng 1 050 123 456 đ', 'Giá 3 090 123 456 vnd']) expect(phonePiecesIn([source]).size, source).toBe(0);
    // The currency word must follow this run: the word after a later amount is not borrowed (the PO's review of #9163).
    for (const source of ['Gọi 1 090 123 456 1.500.000 đ', 'Gọi 3 090 123 456 và 2.000.000 đồng']) expect(phonePiecesIn([source]).has('123'), source).toBe(true);
    // The numbers the run scan exists for still read.
    expect(phonePiecesIn(['Gọi 0912/345/678/12']).has('345')).toBe(true);
  });
});

describe('the work is bounded on lines that are all digits', () => {
  it('takes a hundred lines of digit groups of a number in a moment', () => {
    const pieces = phonePiecesIn(['Số 09 01 23 45 67 89']);
    const lines = Array.from({ length: 100 }, (_, i) => (i % 3 === 0 ? '09 01' : i % 3 === 1 ? '23' : `phòng ${i % 9}`));
    const started = Date.now();
    digitRunsHeld(lines, pieces);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
