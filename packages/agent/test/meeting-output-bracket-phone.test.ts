// SPDX-License-Identifier: AGPL-3.0-only
// A phone number in brackets followed by a full stop and a figure ("(090) 123 4567. 70") was read by neither
// the shared contact rule (twelve digits) nor the runs of the agent (two spaces from the bracket ended the run), so
// no piece of it was kept and a line that repeated it was not held (#9235).
import { describe, expect, it } from 'vitest';
import { checkCatchUp } from '../src/member-vy/meeting-catch-up.ts';
import { phonePiecesIn, repeatsContactDigits } from '../src/member-vy/meeting-grounding.ts';

const PHONE = '0901234567';

describe('a bracketed phone number is read whatever follows it (#9235)', () => {
  it('keeps the number when a full stop and a figure, a figure, or a bracket follow it', () => {
    for (const source of [
      '(090) 123 4567.',
      '(090) 123 4567. 70 061 727 625 đồng',
      '(090) 123 4567. 70 061',
      'Gọi (090) 123 4567. 70',
      '(090) 123 4567 70 061',
      '[090] 123 4567. 70',
      '(090 ) 123 4567. 70',
      '( 090 ) 123 4567. 70',
      '(090) 123 456 7. 70',
      '(090)  123 4567) 12',
      '(090) ) 123 4567. 70',
      '(090)\t] 123 4567. 70',
      '(090) ) ) 123 4567. 70',
      '[(090) ]} 123 4567. 70',
      'Phòng 12 (090) 123 4567. 70',
    ]) {
      expect(phonePiecesIn([source]).has(PHONE), source).toBe(true);
    }
  });

  it('keeps the forms that were read before, with a comma, a new line, no bracket or a country code', () => {
    for (const source of [
      '(090) 123 4567, 70 061 727 625 đồng',
      'Gọi 0901 234 567. 70 061 727 625 đồng',
      '(090) 123 4567.\n70',
      '(090)123 4567. 70',
    ]) {
      expect(phonePiecesIn([source]).has(PHONE), source).toBe(true);
    }
    expect(phonePiecesIn(['(+84) 912 345 678. 70']).has('912345678')).toBe(true);
    expect(phonePiecesIn(['Tổng đài (1900) 6600. 70']).has('19006600')).toBe(true);
  });

  it('holds the line that repeats the number, whole or in pieces', () => {
    const pieces = phonePiecesIn(['Khách để lại số (090) 123 4567. 70 bộ đã giao']);
    expect(repeatsContactDigits('Liên hệ 0901234567 nhé', pieces)).toBe(true);
    expect(repeatsContactDigits('xác nhận 234567', pieces)).toBe(true);
    const kept = checkCatchUp(
      JSON.stringify({ lines: [{ text: 'Khách chờ gọi lại qua 0901234567', cite: { kind: 'decision', index: 1 } }, { text: 'Giao 70 bộ trong tuần', cite: { kind: 'decision', index: 1 } }] }),
      { decisions: ['Khách để lại số (090) 123 4567. 70 bộ đã giao'], items: [] },
    );
    expect(kept.lines.map((line) => line.text)).not.toContain('Khách chờ gọi lại qua 0901234567');
  });

  it('does not make a number of a figure after a bracket, or of two figures in brackets', () => {
    for (const source of ['Giao 12 bộ (15 phút)', 'Tổng (12) 345 (67) đơn', 'Họp (09) 30 (12) 05 2026', 'Doanh thu (1 050 123 456 đồng) 70']) {
      expect(phonePiecesIn([source]).size, source).toBe(0);
    }
  });

  it('stays linear on a long run of spaces or tabs with no bracket after it (the Codex review of #9239)', () => {
    for (const filler of [' ', '\t', ' \t', '1 ', ' ) ', ') ', ')   ']) {
      const source = `${filler.repeat(Math.ceil(60_000 / filler.length))}x`;
      const started = Date.now();
      phonePiecesIn([source]);
      expect(Date.now() - started, JSON.stringify(filler)).toBeLessThan(800);
    }
  });

  it('stays linear on a source of brackets and numbers', () => {
    const source = '(090) 123 4567. 70 ) ( '.repeat(3000);
    const started = Date.now();
    phonePiecesIn([source]);
    expect(Date.now() - started).toBeLessThan(800);
  });
});
