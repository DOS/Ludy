// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for hardening meeting-delivery-workbench helpers (#10589):
// Unicode lone surrogates/separators/invisible format chars, finite transcript progress metrics,
// prototype-safe share-check category counts, case-insensitive trimmed channel reconciliation,
// safe HTTP(S) URL validation in chat copy, strict Gregorian overdue date handling, and defensive copy.
import { describe, expect, it } from 'vitest';
import { buildChatMessage, type ShareCheckCategory, type ShareCheckFlag } from '@ludy/kernel-contract';
import {
  computeDaysOverdue,
  computeTranscriptProgress,
  copyDeliveryText,
  countShareCheckFlagsByCategory,
  filterReminderItems,
  filterShareCheckFlags,
  formatChatMessageCopy,
  presentShareCheckCategories,
  reconcileSelectedChannelId,
  sanitizeDeliveryInline,
  sanitizeDeliveryMultiline,
  sortReminderItemsByOverdue,
} from '../src/lib/meeting-delivery-workbench.ts';
import type { CopyEnv } from '../src/lib/minutes-link.ts';

const MEETING_ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b01';
const CH_1 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b21';
const CH_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b22';

describe('meeting-delivery-workbench hardening (#10589)', () => {
  describe('1. Unicode surrogate, separator, and invisible format sanitization', () => {
    it('normalizes lone UTF-16 surrogates via toWellFormed while keeping valid emoji surrogate pairs and ZWJ', () => {
      const input = `Start \uD800 mid \uDC00 rev \uDC00\uD800 team \uD83D\uDE80 \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67`;
      const inline = sanitizeDeliveryInline(input);
      expect(inline.isWellFormed()).toBe(true);
      expect(inline).toBe('Start \uFFFD mid \uFFFD rev \uFFFD\uFFFD team \uD83D\uDE80 \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67');

      const multiline = sanitizeDeliveryMultiline(`A\uD800\nB\uDC00`);
      expect(multiline.isWellFormed()).toBe(true);
      expect(multiline).toBe('A\uFFFD\nB\uFFFD');
    });

    it('converts U+2028 and U+2029 matching preserveNewline and strips soft hyphen and zero-width format chars', () => {
      const withSeparators = 'First\u2028  Second\u2029\u2029\u2029Third';
      expect(sanitizeDeliveryInline(withSeparators)).toBe('First Second Third');
      expect(sanitizeDeliveryInline(withSeparators, { stripUuids: false })).toBe('First Second Third');
      expect(sanitizeDeliveryMultiline(withSeparators)).toBe('First\n  Second\n\nThird');

      const withInvisibles = 'co\u00ADpy\u200Bte\u200Cxt\u2060ok\uFEFF!';
      expect(sanitizeDeliveryInline(withInvisibles)).toBe('copytextok!');
      expect(sanitizeDeliveryMultiline(withInvisibles)).toBe('copytextok!');

      // Zero-width chars injected inside a raw UUID must be stripped before UUID scrubbing.
      const obfuscatedUuid = `Ref 0198a0b4\u200B-3c5d-\u200C7e6f-8a9b-\u20600c1d2e3f4b01\uFEFF done`;
      expect(sanitizeDeliveryInline(obfuscatedUuid)).toBe('Ref done');
      expect(sanitizeDeliveryMultiline(obfuscatedUuid)).toBe('Ref done');
    });

    it('handles null, undefined, and non-string runtime inputs safely', () => {
      expect(sanitizeDeliveryInline(null)).toBe('');
      expect(sanitizeDeliveryInline(undefined)).toBe('');
      expect(sanitizeDeliveryInline(123 as unknown as string)).toBe('');
      expect(sanitizeDeliveryMultiline(null)).toBe('');
      expect(sanitizeDeliveryMultiline(undefined)).toBe('');
      expect(sanitizeDeliveryMultiline({} as unknown as string)).toBe('');
    });
  });

  describe('2. Finite non-negative transcript progress metrics', () => {
    it('normalizes NaN, Infinity, -Infinity, negative, and fractional counters without poisoning percent', () => {
      expect(
        computeTranscriptProgress({
          chunksDone: Number.NaN,
          chunksTotal: 10,
          translated: Number.POSITIVE_INFINITY,
          remaining: Number.NEGATIVE_INFINITY,
          stale: -4,
          lines: Number.NaN,
        }),
      ).toEqual({
        percent: 0,
        chunksDone: 0,
        chunksTotal: 10,
        translated: 0,
        remaining: 0,
        stale: 0,
        totalLines: 0,
      });

      expect(
        computeTranscriptProgress({
          chunksDone: Number.POSITIVE_INFINITY,
          chunksTotal: Number.POSITIVE_INFINITY,
          translated: 3.9,
          remaining: 1.2,
          stale: 0.8,
          lines: 5.7,
        }),
      ).toEqual({
        percent: 75,
        chunksDone: 0,
        chunksTotal: 0,
        translated: 3,
        remaining: 1,
        stale: 0,
        totalLines: 5,
      });

      const clamped = computeTranscriptProgress({
        chunksDone: 99,
        chunksTotal: 10,
        translated: 10,
        remaining: 1,
        stale: 0,
        lines: 11,
      });
      expect(clamped.percent).toBe(100);
      expect(Number.isFinite(clamped.percent)).toBe(true);

      const overflowFallback = computeTranscriptProgress({
        chunksDone: 0,
        chunksTotal: 0,
        translated: Number.MAX_VALUE,
        remaining: Number.MAX_VALUE,
        stale: 0,
        lines: Number.MAX_VALUE,
      });
      expect(overflowFallback.percent).toBe(50);
      expect(Number.isFinite(overflowFallback.percent)).toBe(true);
    });
  });

  describe('3. Prototype-safe share-check flag category counts', () => {
    it('routes prototype keys, all, unknown enum values, and non-strings to other without mutating prototypes', () => {
      const maliciousFlags: ReadonlyArray<Pick<ShareCheckFlag, 'category'>> = [
        { category: 'internal_price' },
        { category: '__proto__' as unknown as ShareCheckCategory },
        { category: 'constructor' as unknown as ShareCheckCategory },
        { category: 'toString' as unknown as ShareCheckCategory },
        { category: 'all' as unknown as ShareCheckCategory },
        { category: 'unknown_runtime_category' as unknown as ShareCheckCategory },
        { category: undefined as unknown as ShareCheckCategory },
      ];

      const counts = countShareCheckFlagsByCategory(maliciousFlags);
      expect(counts).toEqual({
        all: 7,
        internal_price: 1,
        people_hr: 0,
        about_person: 0,
        internal_plan: 0,
        other: 6,
      });
      expect(
        counts.internal_price + counts.people_hr + counts.about_person + counts.internal_plan + counts.other,
      ).toBe(counts.all);
      expect(Object.keys(counts).sort()).toEqual([
        'about_person',
        'all',
        'internal_plan',
        'internal_price',
        'other',
        'people_hr',
      ]);
      expect(Object.getPrototypeOf(counts)).toBe(Object.prototype);
      expect(presentShareCheckCategories(maliciousFlags)).toEqual(['internal_price', 'other']);
      expect(filterShareCheckFlags(maliciousFlags, 'other')).toHaveLength(6);
      expect(filterShareCheckFlags(maliciousFlags, 'internal_price')).toHaveLength(1);
    });
  });

  describe('4. Case-insensitive trimmed channel reconciliation', () => {
    it('trims currentId, matches case-insensitively returning canonical matched.id, and ignores blank channel IDs', () => {
      const channels = [{ id: CH_1 }, { id: CH_2 }];

      expect(reconcileSelectedChannelId(`  ${CH_2.toUpperCase()}  `, channels)).toBe(CH_2);
      expect(reconcileSelectedChannelId('   ', channels)).toBeNull();
      expect(reconcileSelectedChannelId('   ', [{ id: '   ' }, { id: CH_1 }])).toBe(CH_1);
      expect(reconcileSelectedChannelId(null, [{ id: '' }, { id: '  \t ' }])).toBeNull();
      expect(reconcileSelectedChannelId('   ', [{ id: '   ' }, { id: '  ' }])).toBeNull();
      expect(reconcileSelectedChannelId('cross-org-channel', channels)).toBeNull();
      expect(reconcileSelectedChannelId(` ${CH_1.toUpperCase()} `, [{ id: '  ' }, { id: CH_1 }, { id: CH_2 }])).toBe(
        CH_1,
      );
    });
  });

  describe('5. Safe URL scheme validation in formatChatMessageCopy', () => {
    const message = buildChatMessage({
      lang: 'vi',
      title: 'Họp tuần sản phẩm',
      day: '2026-12-10',
      facts: {
        summary: 'Chốt tiến độ quý 4.',
        decisions: [],
        items: [],
      },
    });

    it('keeps credential-free https and http URLs while stripping surrounding unsafe chars', () => {
      const httpsCopy = formatChatMessageCopy(message, `  https://app.test/acme/meetings/${MEETING_ID}\u202E\u200B  `);
      expect(httpsCopy).toContain('Họp tuần sản phẩm');
      expect(httpsCopy).toContain(`Xem cuộc họp: https://app.test/acme/meetings/${MEETING_ID}`);

      const httpCopy = formatChatMessageCopy(message, `http://localhost:3000/acme/meetings/${MEETING_ID}`);
      expect(httpCopy).toContain(`Xem cuộc họp: http://localhost:3000/acme/meetings/${MEETING_ID}`);
    });

    it('omits javascript, data, file, credentialed, malformed, and newline-injected links while keeping body', () => {
      const expectedBody = formatChatMessageCopy(message, null);
      const unsafeLinks = [
        'javascript:alert(1)',
        '  JaVaScRiPt:alert(1)  ',
        'java\u0000script:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'file:///etc/passwd',
        'ftp://files.example.com/minutes.pdf',
        'https://user:secret@app.test/acme/meetings/1',
        'https://user@app.test/acme/meetings/1',
        'https://:secret@app.test/acme/meetings/1',
        '/relative/meetings/1',
        'not a valid url',
        `https://app.test/acme/meetings/${MEETING_ID}\nFake injected line`,
      ];

      for (const unsafeLink of unsafeLinks) {
        const copied = formatChatMessageCopy(message, unsafeLink);
        expect(copied).toBe(expectedBody);
        expect(copied).not.toContain('Xem cuộc họp:');
      }
    });
  });

  describe('6. Strict Gregorian overdue dates and defensive copyDeliveryText', () => {
    const now = new Date('2026-12-18T10:00:00Z');

    it('validates real Gregorian dates including leap years and low years, and guards non-finite now', () => {
      expect(computeDaysOverdue('2026-02-31', now)).toBe(0);
      expect(computeDaysOverdue('2026-02-29', now)).toBe(0);
      expect(computeDaysOverdue('2026-04-31', now)).toBe(0);
      expect(computeDaysOverdue('1900-02-29', now)).toBe(0);
      expect(computeDaysOverdue('0000-01-01', now)).toBe(0);
      expect(computeDaysOverdue('2026-13-01', now)).toBe(0);
      expect(computeDaysOverdue(' 2026-12-01 ', now)).toBe(0);
      expect(computeDaysOverdue('2026-12-01T00:00:00Z', now)).toBe(0);
      expect(computeDaysOverdue('not-a-date', now)).toBe(0);

      // Valid leap day (2028-02-29) and century-400 leap day (2000-02-29).
      expect(computeDaysOverdue('2028-02-29', new Date('2028-03-02T00:00:00+07:00'))).toBe(2);
      expect(computeDaysOverdue('2000-02-29', new Date('2000-03-01T00:00:00+07:00'))).toBe(1);

      // Low year (< 100) must use setUTCFullYear rather than JS 1900+ rollover.
      expect(computeDaysOverdue('0050-01-01', new Date('0050-01-05T00:00:00+07:00'))).toBe(4);
      expect(computeDaysOverdue('0050-01-01', new Date('0050-01-01T00:00:00+07:00'))).toBe(0);

      // Future due date and invalid/non-finite now return 0 cleanly.
      expect(computeDaysOverdue('2026-12-25', now)).toBe(0);
      expect(computeDaysOverdue('2026-11-20', new Date('invalid'))).toBe(0);
      expect(computeDaysOverdue('2026-11-20', new Date(Number.NaN))).toBe(0);
      expect(computeDaysOverdue('2026-11-20', null as unknown as Date)).toBe(0);
    });

    it('keeps impossible dates out of overdue top positions in sortReminderItemsByOverdue', () => {
      const items = [
        { itemId: 'invalid-feb31', dueOn: '2026-02-31' },
        { itemId: 'due-today', dueOn: '2026-12-18' },
        { itemId: 'late-3d', dueOn: '2026-12-15' },
        { itemId: 'invalid-empty', dueOn: '' },
        { itemId: 'future', dueOn: '2026-12-20' },
      ];

      expect(sortReminderItemsByOverdue(items, now).map((item) => item.itemId)).toEqual([
        'late-3d',
        'due-today',
        'future',
        'invalid-feb31',
        'invalid-empty',
      ]);

      // Invalid now still orders valid dates deterministically ahead of invalid dates without NaN.
      expect(sortReminderItemsByOverdue(items, new Date('invalid')).map((item) => item.itemId)).toEqual([
        'late-3d',
        'due-today',
        'future',
        'invalid-feb31',
        'invalid-empty',
      ]);
    });

    it('only formats DD/MM/YYYY in filterReminderItems for valid Gregorian YYYY-MM-DD dates', () => {
      const items = [
        { itemId: 'leap', title: 'Báo cáo năm nhuận', dueOn: '2028-02-29' },
        { itemId: 'invalid-rollover', title: 'Gửi hợp đồng', dueOn: '2026-02-31' },
        { itemId: 'non-iso', title: 'Kiểm tra chứng từ', dueOn: 'foo-bar-baz' },
      ];

      expect(filterReminderItems(items, '29/02/2028').map((item) => item.itemId)).toEqual(['leap']);
      expect(filterReminderItems(items, '31/02/2026')).toEqual([]);
      expect(filterReminderItems(items, 'baz/bar/foo')).toEqual([]);
      // Title search still works even when dueOn is malformed.
      expect(filterReminderItems(items, 'hop dong').map((item) => item.itemId)).toEqual(['invalid-rollover']);
      expect(filterReminderItems(items, 'chung tu').map((item) => item.itemId)).toEqual(['non-iso']);
    });

    it('guards copyDeliveryText against non-string inputs and synchronous clipboard/env throws', async () => {
      expect(await copyDeliveryText(null as unknown as string)).toBe(false);
      expect(await copyDeliveryText(undefined as unknown as string)).toBe(false);
      expect(await copyDeliveryText(42 as unknown as string)).toBe(false);
      expect(await copyDeliveryText({} as unknown as string)).toBe(false);

      let fallbackRan = false;
      const syncWriteThrowWithFallback: CopyEnv = {
        clipboard: {
          writeText: () => {
            throw new Error('sync clipboard throw');
          },
        },
        execCopy: () => {
          fallbackRan = true;
          return true;
        },
      };
      expect(await copyDeliveryText('Valid payload', syncWriteThrowWithFallback)).toBe(true);
      expect(fallbackRan).toBe(true);

      const syncWriteThrowNoFallback: CopyEnv = {
        clipboard: {
          writeText: () => {
            throw new Error('sync clipboard throw');
          },
        },
      };
      expect(await copyDeliveryText('Valid payload', syncWriteThrowNoFallback)).toBe(false);

      const throwingGetterEnv: CopyEnv = {
        get clipboard(): CopyEnv['clipboard'] {
          throw new Error('blocked clipboard getter');
        },
      };
      expect(await copyDeliveryText('Valid payload', throwingGetterEnv)).toBe(false);

      const throwingExecCopyEnv: CopyEnv = {
        execCopy: () => {
          throw new Error('sync execCopy throw');
        },
      };
      expect(await copyDeliveryText('Valid payload', throwingExecCopyEnv)).toBe(false);
    });
  });
});
