// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for typed-note line splitting, redaction detection, attendee sanitization, and Vy reason gating (#5129, L32, #10333).
import { describe, expect, it } from 'vitest';
import { ITEM_TEXT_MAX, NOTES_MINUTES_LINES_MAX, REDACTION_MARK_BY_KIND } from '@ludy/kernel-contract';
import {
  assertVyReasonAllowed,
  hasRedactedNotes,
  sanitizeAttendeeNames,
  splitNoteLines,
} from '../src/notes-minutes.ts';

describe('notes-minutes helpers (#5129, #10333)', () => {
  it('splits typed notes into trimmed non-empty lines and caps at NOTES_MINUTES_LINES_MAX', () => {
    expect(splitNoteLines('  \n\r\n  ')).toEqual([]);
    expect(splitNoteLines('Dong 1\r\n\n  Dong 2  \n\nDong 3')).toEqual(['Dong 1', 'Dong 2', 'Dong 3']);

    const many = Array.from({ length: NOTES_MINUTES_LINES_MAX + 10 }, (_, idx) => `Dong ${idx + 1}`).join('\n');
    expect(splitNoteLines(many)).toHaveLength(NOTES_MINUTES_LINES_MAX);
  });

  it('splits on CR and Unicode line breaks and ignores invisible, control, or bidi-only lines', () => {
    expect(splitNoteLines('\u200B\u202E\u200C')).toEqual([]);
    expect(splitNoteLines(' \u200B \r \u202E\u0007 \u2028 \uFEFF \u2029 ')).toEqual([]);
    expect(splitNoteLines('Dong 1\rDong 2\u2028Dong 3\u2029Dong 4')).toEqual(['Dong 1', 'Dong 2', 'Dong 3', 'Dong 4']);
    expect(splitNoteLines('  \u202EChot\tke hoach\u200B\u202C  ')).toEqual(['Chot ke hoach']);
  });

  it('detects every redaction marker and PDPL note erasure placeholder including NFD, uppercase, and format-obfuscated forms', () => {
    expect(hasRedactedNotes('Chot ke hoach ban hang quy 4.')).toBe(false);
    for (const mark of Object.values(REDACTION_MARK_BY_KIND)) {
      expect(hasRedactedNotes(`Goi cho khach qua ${mark}`)).toBe(true);
      expect(hasRedactedNotes(`Goi cho khach qua ${mark.normalize('NFD')}`)).toBe(true);
      expect(hasRedactedNotes(`Goi cho khach qua ${mark.toUpperCase()}`)).toBe(true);
    }
    expect(hasRedactedNotes('Ghi chu: [đã xóa]')).toBe(true);
    expect(hasRedactedNotes(`Ghi chu: ${'[đã xóa]'.normalize('NFD')}`)).toBe(true);
    expect(hasRedactedNotes('Ghi chu: [ĐÃ XÓA]')).toBe(true);
    expect(hasRedactedNotes(`Ghi chu: ${'[ĐÃ XÓA]'.normalize('NFD')}`)).toBe(true);
    expect(hasRedactedNotes('Ghi chu: [đã\u200B xóa]')).toBe(true);
    expect(hasRedactedNotes('Ghi chu: [đa\u200B\u0303 xóa]')).toBe(true);
    expect(hasRedactedNotes('Ghi chu: [đã\txóa]')).toBe(true);
    expect(hasRedactedNotes('Ghi chu: [đã\u00A0xóa]')).toBe(true);
    expect(hasRedactedNotes('Ghi chu: [đã\u0007 xóa]')).toBe(true);
  });

  it('sanitizes attendee names, truncates without splitting UTF-16 surrogates, and deduplicates case/NFC-insensitively before capping at 100', () => {
    const atBoundary = `${'a'.repeat(ITEM_TEXT_MAX - 1)}🚀tail`;
    const fitsEmoji = `${'a'.repeat(ITEM_TEXT_MAX - 2)}🚀tail`;
    const allEmoji = '🚀'.repeat(ITEM_TEXT_MAX);

    const cleaned = sanitizeAttendeeNames([
      '  \u202EThu\t  Lan\u202C  ',
      'THU LAN',
      'Va\u200B\u0306n Hu\u0300ng',
      'Văn Hùng',
      '\u200B\u202E\u0007   ',
      atBoundary,
      fitsEmoji,
      allEmoji,
    ]);

    expect(cleaned[0]).toBe('Thu Lan');
    expect(cleaned[1]).toBe('Văn Hùng');
    expect(cleaned[2]).toBe('a'.repeat(ITEM_TEXT_MAX - 1));
    expect(cleaned[3]).toBe(`${'a'.repeat(ITEM_TEXT_MAX - 2)}🚀`);
    expect(cleaned[4]).toBe('🚀'.repeat(ITEM_TEXT_MAX / 2));
    expect(cleaned).toHaveLength(5);
    expect(sanitizeAttendeeNames(['Thu Lan'], ITEM_TEXT_MAX, 0)).toEqual([]);

    const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    for (const name of cleaned) {
      expect(name.length).toBeLessThanOrEqual(ITEM_TEXT_MAX);
      expect(loneSurrogate.test(name)).toBe(false);
    }

    // Deduplication runs before the 100-attendee cap so earlier duplicates do not crowd out distinct attendees.
    const withDupes = [
      ...Array.from({ length: 40 }, () => 'Thu Lan'),
      ...Array.from({ length: 110 }, (_, idx) => `Member ${idx + 1}`),
    ];
    const capped = sanitizeAttendeeNames(withDupes);
    expect(capped).toHaveLength(100);
    expect(capped[0]).toBe('Thu Lan');
    expect(capped[99]).toBe('Member 99');
  });

  it('maps known vyReason values and fails closed on unknown non-null reasons', () => {
    const catchError = (fn: () => void): { code?: string; status?: number } | null => {
      try {
        fn();
        return null;
      } catch (err: unknown) {
        const e = err as { code?: string; status?: number };
        return { ...(e.code ? { code: e.code } : {}), ...(e.status !== undefined ? { status: e.status } : {}) };
      }
    };

    expect(catchError(() => assertVyReasonAllowed(null))).toBeNull();
    expect(catchError(() => assertVyReasonAllowed('off'))).toEqual({ code: 'NOTES_MINUTES_OFF', status: 422 });
    expect(catchError(() => assertVyReasonAllowed('forbidden'))).toEqual({ code: 'VY_NOT_ALLOWED', status: 403 });
    expect(catchError(() => assertVyReasonAllowed('paused'))).toEqual({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    expect(catchError(() => assertVyReasonAllowed('budget'))).toEqual({ code: 'AI_BUDGET_EXHAUSTED', status: 422 });
    expect(catchError(() => assertVyReasonAllowed('unexpected_reason'))).toEqual({ code: 'NOTES_MINUTES_OFF', status: 422 });
  });
});
