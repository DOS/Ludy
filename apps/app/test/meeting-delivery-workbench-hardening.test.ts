// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for hardening meeting-delivery-workbench helpers (#10589, #11416):
// Unicode NFC/lone surrogates/separators/invisible/tag chars, embedded UUID scrubbing,
// finite transcript progress metrics, prototype-safe share-check category counts and callback guards,
// case-insensitive translation item UUID keys and markLabel isolation,
// case-insensitive trimmed channel reconciliation and accurate kind counts,
// safe HTTP(S) URL validation and runtime guards in chat copy, strict Gregorian overdue date handling,
// and defensive copyDeliveryText invisible-only guards.
import { describe, expect, it } from 'vitest';
import {
  buildChatMessage,
  type ChatMessage,
  type ChatPreviewChannel,
  type ShareCheckCategory,
  type ShareCheckFlag,
  type TranscriptTranslationStatus,
  type TranslationSegment,
  type Translations,
} from '@ludy/kernel-contract';
import {
  computeDaysOverdue,
  computeTranscriptProgress,
  copyDeliveryText,
  countChatChannelsByKind,
  countShareCheckFlagsByCategory,
  filterChatChannels,
  filterReminderItems,
  filterShareCheckFlags,
  formatChatMessageCopy,
  formatReminderDraftCopy,
  formatShareCheckChecklistCopy,
  formatTranslatedSummaryCopy,
  isTranslationSegmentNeedsReview,
  presentShareCheckCategories,
  reconcileSelectedChannelId,
  sanitizeDeliveryInline,
  sanitizeDeliveryMultiline,
  sortReminderItemsByOverdue,
  summarizeTranslationSegments,
  type FormatShareCheckChecklistInput,
  type FormatTranslatedSummaryInput,
  type ReminderOverdueItemLike,
  type TranslationOriginalLike,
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

  describe('7. NFC normalization, extended invisible/tag stripping, embedded UUID scrubbing, and invisible-only copy guard (#11416)', () => {
    const EMBEDDED_UUID = '550e8400-e29b-41d4-a716-446655440000';

    it('normalizes NFD Vietnamese to NFC and strips extended invisible/filler/tag chars while keeping emoji surrogate pairs and ZWJ', () => {
      const nfdVietnamese = 'Ho\u0323p tua\u0302\u0300n cho\u0302\u0301t gia\u0301';
      const expectedNfc = 'Họp tuần chốt giá';
      expect(expectedNfc.normalize('NFC')).toBe(expectedNfc);

      const inlineNfc = sanitizeDeliveryInline(nfdVietnamese);
      expect(inlineNfc).toBe(expectedNfc);
      expect(inlineNfc).toBe(inlineNfc.normalize('NFC'));

      const multilineNfc = sanitizeDeliveryMultiline(`${nfdVietnamese}\n  Be\u200B\u0302n A`);
      expect(multilineNfc).toBe(`${expectedNfc}\n  Bên A`);
      expect(multilineNfc).toBe(multilineNfc.normalize('NFC'));

      const withAllInvisibles =
        'A\u034FB\u180EC\u2061\u2062\u2063\u2064D\u115F\u1160E\u3164F\uFFA0G\uFFFCH\u{E0000}\u{E0020}\u{E007F}I \uD83D\uDE80 \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67';
      expect(sanitizeDeliveryInline(withAllInvisibles)).toBe(
        'ABCDEFGHI \uD83D\uDE80 \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67',
      );
      expect(sanitizeDeliveryMultiline(withAllInvisibles)).toBe(
        'ABCDEFGHI \uD83D\uDE80 \uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67',
      );

      // Extended invisible/tag chars inside a UUID must be stripped before UUID scrubbing.
      const tagObfuscatedUuid = `Note 550e8400\u034F-e29b\u{E0001}-41d4-\u3164a716-\uFFFC446655440000 ok`;
      expect(sanitizeDeliveryInline(tagObfuscatedUuid)).toBe('Note ok');
      expect(sanitizeDeliveryMultiline(tagObfuscatedUuid)).toBe('Note ok');

      // Null runtime options do not crash.
      expect(sanitizeDeliveryInline('  Họp  ', null)).toBe('Họp');
      expect(sanitizeDeliveryMultiline('  Họp  ', null)).toBe('Họp');
    });

    it('scrubs embedded and nested parenthesized UUIDs while keeping empty parens intact', () => {
      const embedded = `Check id${EMBEDDED_UUID} and ref${EMBEDDED_UUID} and ((${MEETING_ID})) and (${EMBEDDED_UUID}, ${CH_1}) call fn()`;
      const inline = sanitizeDeliveryInline(embedded);
      expect(inline).not.toContain(EMBEDDED_UUID);
      expect(inline).not.toContain(MEETING_ID);
      expect(inline).not.toContain(CH_1);
      expect(inline).toBe('Check id and ref and and call fn()');

      const multiline = sanitizeDeliveryMultiline(`Line id${EMBEDDED_UUID}\n  ref${MEETING_ID} keep()`);
      expect(multiline).not.toContain(EMBEDDED_UUID);
      expect(multiline).not.toContain(MEETING_ID);
      expect(multiline).toBe('Line id\n  ref keep()');

      const draft = formatReminderDraftCopy(`Chào anh id${EMBEDDED_UUID}\nHo\u0323p ref${MEETING_ID}`);
      expect(draft).toBe('Chào anh id\nHọp ref');
      expect(draft).not.toContain(EMBEDDED_UUID);
      expect(draft).not.toContain(MEETING_ID);
    });

    it('rejects invisible-only strings in copyDeliveryText without invoking clipboard APIs while allowing emoji ZWJ', async () => {
      let writeCalls = 0;
      let execCalls = 0;
      const env: CopyEnv = {
        clipboard: {
          writeText: async () => {
            writeCalls += 1;
          },
        },
        execCopy: () => {
          execCalls += 1;
          return true;
        },
      };

      const invisiblePayloads = [
        '\u200B\u200C\u2060\uFEFF',
        '\u034F\u180E\u2061\u2062\u2063\u2064\u115F\u1160\u3164\uFFA0\uFFFC',
        '\u{E0000}\u{E0041}\u{E007F}',
        '  \u202E\u0007\u2028\u2029\t\u200D  ',
      ];
      for (const payload of invisiblePayloads) {
        expect(await copyDeliveryText(payload, env)).toBe(false);
      }
      expect(writeCalls).toBe(0);
      expect(execCalls).toBe(0);

      // Visible emoji ZWJ sequence still copies cleanly.
      expect(await copyDeliveryText('\uD83D\uDC68\u200D\uD83D\uDC69\u200D\uD83D\uDC67', env)).toBe(true);
      expect(writeCalls).toBe(1);
    });
  });

  describe('8. Translation workbench case-insensitive item UUID keys, runtime guards, and markLabel isolation (#11416)', () => {
    const ITEM_LOWER = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b11';
    const ITEM_UPPER = ITEM_LOWER.toUpperCase();
    const ITEM_2 = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4b12';

    it('guards isTranslationSegmentNeedsReview against nullish and malformed segments', () => {
      expect(isTranslationSegmentNeedsReview(null as unknown as TranslationSegment)).toBe(false);
      expect(isTranslationSegmentNeedsReview(undefined as unknown as TranslationSegment)).toBe(false);
      expect(isTranslationSegmentNeedsReview('bad' as unknown as TranslationSegment)).toBe(false);
      expect(
        isTranslationSegmentNeedsReview({ state: 'ok', codes: null as unknown as TranslationSegment['codes'] }),
      ).toBe(false);
      expect(
        isTranslationSegmentNeedsReview({ state: 'refused', codes: null as unknown as TranslationSegment['codes'] }),
      ).toBe(true);
    });

    it('matches mixed-case item:<uuid> keys and survives nullish/malformed inputs in summarizeTranslationSegments and formatTranslatedSummaryCopy', () => {
      const original: TranslationOriginalLike = {
        summary: 'Ho\u0323p chô\u0301t giá',
        decisions: ['Giữ mức giá cũ'],
        items: [
          { id: ITEM_UPPER, title: `Gửi báo giá id${ITEM_LOWER}` },
          { id: `  ${ITEM_2.toLowerCase()}  `, title: 'Chốt hợp đồng' },
        ],
      };

      const translation: Pick<Translations['translations'][number], 'stale' | 'segments'> = {
        stale: true,
        segments: [
          null as unknown as TranslationSegment,
          { key: 'summary', text: 'Agreed on price.', state: 'ok', codes: [] },
          {
            key: 'decision:0',
            text: 'Keep old price',
            state: 'warn',
            codes: ['BOOM' as unknown as TranslationSegment['codes'][number], 'NAME_ADDED'],
          },
          { key: `item:${ITEM_LOWER}`, text: '', state: 'refused', codes: ['INVENTED_NUMBER'] },
          { key: `ITEM:${ITEM_2.toUpperCase()}`, text: 'Finalize contract', state: 'ok', codes: [] },
        ],
      };

      expect(summarizeTranslationSegments(translation, original)).toEqual({
        total: 4,
        ok: 2,
        marked: 1,
        refused: 1,
        needsReview: 2,
      });

      const formatted = formatTranslatedSummaryCopy({
        translation,
        original,
        labels: {
          header: 'Machine translation',
          staleNote: 'Stale note',
          decisionsHeading: 'Decisions',
          itemsHeading: 'Action items',
          refusedNote: 'could not translate',
          markLabel: (code) => {
            if (code === 'BOOM') throw new Error('markLabel crashed');
            return code === 'NAME_ADDED' ? 'Names may differ' : null;
          },
          privateNote: 'Private note',
        },
      });
      expect(formatted).toContain('Agreed on price.');
      expect(formatted).toContain('- Keep old price [Names may differ]');
      expect(formatted).toContain('- Gửi báo giá id (could not translate)');
      expect(formatted).toContain('- Finalize contract');
      expect(formatted).not.toContain(ITEM_LOWER);
      expect(formatted).not.toContain(ITEM_UPPER);

      // Non-function markLabel and nullish containers never throw.
      const withoutMarkFn = formatTranslatedSummaryCopy({
        translation,
        original,
        labels: {
          header: 'Header',
          decisionsHeading: 'Decisions',
          itemsHeading: 'Items',
          refusedNote: 'refused',
          markLabel: 'not-a-fn' as unknown as FormatTranslatedSummaryInput['labels']['markLabel'],
          privateNote: '',
        },
      });
      expect(withoutMarkFn).toContain('- Keep old price');
      expect(withoutMarkFn).not.toContain('[');

      expect(
        summarizeTranslationSegments(null as unknown as Translations['translations'][number], original),
      ).toEqual({ total: 0, ok: 0, marked: 0, refused: 0, needsReview: 0 });
      expect(
        summarizeTranslationSegments(translation, null as unknown as TranslationOriginalLike),
      ).toEqual({ total: 0, ok: 0, marked: 0, refused: 0, needsReview: 0 });
      expect(
        summarizeTranslationSegments(
          { segments: null as unknown as TranslationSegment[] },
          { summary: '', decisions: null as unknown as string[], items: null as unknown as TranslationOriginalLike['items'] },
        ),
      ).toEqual({ total: 0, ok: 0, marked: 0, refused: 0, needsReview: 0 });

      expect(formatTranslatedSummaryCopy(null as unknown as FormatTranslatedSummaryInput)).toBe('');
      expect(
        formatTranslatedSummaryCopy({
          translation: null as unknown as Translations['translations'][number],
          original,
          labels: null as unknown as FormatTranslatedSummaryInput['labels'],
        }),
      ).toBe('');
      expect(
        formatTranslatedSummaryCopy({
          translation,
          original: null as unknown as TranslationOriginalLike,
          labels: null as unknown as FormatTranslatedSummaryInput['labels'],
        }),
      ).toBe('');
    });
  });

  describe('9. Runtime and callback guards across progress, share-check, chat, and reminder helpers (#11416)', () => {
    it('guards computeTranscriptProgress against nullish and non-object status', () => {
      const zero = {
        percent: 0,
        chunksDone: 0,
        chunksTotal: 0,
        translated: 0,
        remaining: 0,
        stale: 0,
        totalLines: 0,
      };
      expect(computeTranscriptProgress(null as unknown as TranscriptTranslationStatus)).toEqual(zero);
      expect(computeTranscriptProgress(undefined as unknown as TranscriptTranslationStatus)).toEqual(zero);
      expect(computeTranscriptProgress('bad' as unknown as TranscriptTranslationStatus)).toEqual(zero);
    });

    it('keeps countShareCheckFlagsByCategory all equal to valid entries and guards share-check helpers and callbacks', () => {
      expect(countShareCheckFlagsByCategory(null as unknown as ShareCheckFlag[])).toEqual({
        all: 0,
        internal_price: 0,
        people_hr: 0,
        about_person: 0,
        internal_plan: 0,
        other: 0,
      });
      expect(presentShareCheckCategories(undefined as unknown as ShareCheckFlag[])).toEqual([]);
      expect(filterShareCheckFlags(null as unknown as ShareCheckFlag[], 'all')).toEqual([]);

      const mixedFlags = [
        null as unknown as ShareCheckFlag,
        undefined as unknown as ShareCheckFlag,
        'bad' as unknown as ShareCheckFlag,
        { n: 2, kind: 'decision', text: 'Giá nội bộ', category: 'internal_price' } as ShareCheckFlag,
        {
          n: 0,
          kind: 'item',
          text: 'Dòng không rõ danh mục',
          category: '__proto__' as unknown as ShareCheckCategory,
        } as ShareCheckFlag,
        {
          n: Number.NaN,
          kind: 'summary',
          text: 'Dòng số lỗi',
          category: 'unknown_cat' as unknown as ShareCheckCategory,
        } as ShareCheckFlag,
        {
          n: -5,
          kind: 'decision',
          text: 'Dòng âm',
          category: 'people_hr',
        } as ShareCheckFlag,
        {
          n: 0.5,
          kind: 'item',
          text: 'Dòng phân số nhỏ',
          category: 'about_person',
        } as ShareCheckFlag,
      ];

      const counts = countShareCheckFlagsByCategory(mixedFlags);
      expect(counts).toEqual({
        all: 5,
        internal_price: 1,
        people_hr: 1,
        about_person: 1,
        internal_plan: 0,
        other: 2,
      });
      expect(
        counts.internal_price + counts.people_hr + counts.about_person + counts.internal_plan + counts.other,
      ).toBe(counts.all);
      expect(filterShareCheckFlags(mixedFlags, 'all')).toHaveLength(5);
      expect(filterShareCheckFlags(mixedFlags, 'other')).toHaveLength(2);
      expect(filterShareCheckFlags(mixedFlags, '__proto__' as unknown as ShareCheckCategory)).toEqual([]);

      const seenLineArgs: number[] = [];
      const seenCategoryArgs: ShareCheckCategory[] = [];
      const checklist = formatShareCheckChecklistCopy({
        flags: mixedFlags,
        labels: {
          header: 'Checklist',
          lineLabel: (n) => {
            seenLineArgs.push(n);
            return `Line ${n}`;
          },
          kindLabel: (kind) => {
            if (kind === 'item') throw new Error('kindLabel boom');
            return kind;
          },
          categoryLabel: (category) => {
            seenCategoryArgs.push(category);
            if (category === 'people_hr') throw new Error('categoryLabel boom');
            return category;
          },
          note: 'Review carefully.',
        },
      });

      expect(seenLineArgs).toEqual([2]);
      expect(seenCategoryArgs).toEqual(['internal_price', 'other', 'other', 'people_hr', 'about_person']);
      expect(checklist).toContain('- [Line 2 | decision | internal_price] Giá nội bộ');
      expect(checklist).toContain('- [other] Dòng không rõ danh mục');
      expect(checklist).toContain('- [summary | other] Dòng số lỗi');
      expect(checklist).toContain('- [decision] Dòng âm');
      expect(checklist).toContain('- [about_person] Dòng phân số nhỏ');

      expect(formatShareCheckChecklistCopy(null as unknown as FormatShareCheckChecklistInput)).toBe('');
      expect(
        formatShareCheckChecklistCopy({
          flags: null as unknown as ShareCheckFlag[],
          labels: null as unknown as FormatShareCheckChecklistInput['labels'],
        }),
      ).toBe('');
    });

    it('keeps countChatChannelsByKind all equal to slack + teams and guards channel/message/reminder helpers', () => {
      const mixedChannels = [
        null as unknown as ChatPreviewChannel,
        undefined as unknown as ChatPreviewChannel,
        { id: CH_1, kind: 'slack', label: 'Kênh Bán hàng', host: 'hooks.slack.com' } as ChatPreviewChannel,
        { id: CH_2, kind: 'teams', label: 'Nhóm Kế toán', host: 'prod.logic.azure.com' } as ChatPreviewChannel,
        {
          id: 'ch-unknown',
          kind: 'discord' as unknown as ChatPreviewChannel['kind'],
          label: 'Other',
          host: 'discord.com',
        } as ChatPreviewChannel,
      ];

      expect(reconcileSelectedChannelId(null, null as unknown as ChatPreviewChannel[])).toBeNull();
      expect(reconcileSelectedChannelId(CH_1.toUpperCase(), mixedChannels)).toBe(CH_1);

      expect(countChatChannelsByKind(null as unknown as ChatPreviewChannel[])).toEqual({
        all: 0,
        slack: 0,
        teams: 0,
      });
      const channelCounts = countChatChannelsByKind(mixedChannels);
      expect(channelCounts).toEqual({ all: 2, slack: 1, teams: 1 });
      expect(channelCounts.all).toBe(channelCounts.slack + channelCounts.teams);

      expect(filterChatChannels(null as unknown as ChatPreviewChannel[], 'all', 'ban')).toEqual([]);
      expect(filterChatChannels(mixedChannels, 'all', '').map((c) => c.id)).toEqual([CH_1, CH_2]);
      expect(filterChatChannels(mixedChannels, 'all', '')).toHaveLength(channelCounts.all);
      expect(
        filterChatChannels(mixedChannels, 'slack', null as unknown as string).map((c) => c.id),
      ).toEqual([CH_1]);
      expect(filterChatChannels(mixedChannels, 'teams', 'ke toan').map((c) => c.id)).toEqual([CH_2]);
      expect(
        filterChatChannels(
          [
            {
              id: CH_1,
              kind: 'slack',
              label: null as unknown as string,
              host: 'hooks.slack.com',
            } as ChatPreviewChannel,
          ],
          'all',
          'slack',
        ).map((c) => c.id),
      ).toEqual([CH_1]);

      // formatChatMessageCopy survives nullish/malformed messages and scrubs embedded UUIDs.
      expect(formatChatMessageCopy(null as unknown as ChatMessage, null)).toBe('');
      expect(formatChatMessageCopy(undefined as unknown as ChatMessage, 'https://app.test/acme/meetings/1')).toBe('');
      expect(formatChatMessageCopy({} as unknown as ChatMessage, null)).toBe('');

      const malformedMessage = {
        v: 1,
        lang: '__proto__' as unknown as ChatMessage['lang'],
        title: `Ho\u0323p id${MEETING_ID}`,
        day: null as unknown as string,
        summary: `Tóm tắt ref${CH_1}`,
        decisions: [null, 'Giữ nguyên'],
        items: [null, { title: 'Gửi báo giá', who: null, when: undefined }],
      } as unknown as ChatMessage;
      const formattedMalformed = formatChatMessageCopy(
        malformedMessage,
        `https://app.test/acme/meetings/${MEETING_ID}`,
      );
      expect(formattedMalformed).toContain('Họp id');
      expect(formattedMalformed).toContain('Tóm tắt ref');
      expect(formattedMalformed).toContain('Giữ nguyên');
      expect(formattedMalformed).toContain('Gửi báo giá');
      expect(formattedMalformed).toContain(`Xem cuộc họp: https://app.test/acme/meetings/${MEETING_ID}`);
      expect(formattedMalformed).not.toContain(CH_1);
      expect(formattedMalformed.split('\n')).not.toContain('//');

      // Reminder helpers survive nullish arrays, null elements, and malformed fields.
      const now = new Date('2026-12-18T10:00:00Z');
      expect(sortReminderItemsByOverdue(null as unknown as ReminderOverdueItemLike[], now)).toEqual([]);
      expect(filterReminderItems(null as unknown as ReminderOverdueItemLike[], 'hop dong')).toEqual([]);

      const mixedReminders = [
        null as unknown as ReminderOverdueItemLike,
        { itemId: 'bad-due', title: 'Không có hạn', dueOn: null as unknown as string },
        { itemId: 'late', title: 'Gửi hợp đồng', dueOn: '2026-12-10' },
        { itemId: 'bad-title', title: null as unknown as string, dueOn: '2026-12-15' },
      ];
      expect(sortReminderItemsByOverdue(mixedReminders, now).map((item) => item.itemId)).toEqual([
        'late',
        'bad-title',
        'bad-due',
      ]);
      expect(filterReminderItems(mixedReminders, null as unknown as string)).toHaveLength(3);
      expect(filterReminderItems(mixedReminders, 'hop dong').map((item) => item.itemId)).toEqual(['late']);
      expect(filterReminderItems(mixedReminders, '15/12/2026').map((item) => item.itemId)).toEqual(['bad-title']);
    });
  });
});
