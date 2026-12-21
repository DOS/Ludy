// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for notes-meeting-bridge sanitization, Unicode NFC/surrogate handling,
// Gregorian date validation, midnight formatting, recap hygiene, and defensive guards (#10535).
import { describe, expect, it } from 'vitest';
import { NOTE_TITLE_MAX, TODO_TITLE_MAX } from '@ludy/kernel-contract';
import {
  buildDeterministicMeetingRecap,
  buildMeetingPrepNoteDraft,
  extractUncheckedChecklistItems,
  findExistingMeetingPrepNote,
  isMeetingNoteStale,
} from '../src/lib/notes-meeting-bridge.ts';

const BIDI_CHARS = '\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069';

describe('notes-meeting-bridge hardening (#10535)', () => {
  describe('inline text sanitization (newlines, controls, bidi, lone surrogates)', () => {
    it('prevents Markdown heading injection and strips control/bidi/separator chars in prep note titles', () => {
      const injectedTitle = `Q4 Sync\n## Fake Decision\r\n\u2028LineSep\u2029ParaSep\u0000\u0007\u001B\u007F\u009F${BIDI_CHARS}\uFEFF\uD800End`;
      const draft = buildMeetingPrepNoteDraft({ title: injectedTitle }, 'en');

      expect(draft.title).not.toContain('\n');
      expect(draft.title).not.toContain('\r');
      expect(draft.title).not.toContain('\u2028');
      expect(draft.title).not.toContain('\u2029');
      expect(draft.title).not.toMatch(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u);
      expect(draft.title).toBe(draft.title.toWellFormed());
      expect(draft.title).toBe('Meeting prep: Q4 Sync ## Fake Decision LineSep ParaSep\uFFFDEnd');
      expect(draft.body).not.toContain('Fake Decision');
    });

    it('sanitizes checklist items against control chars, bidi overrides, separators, and lone surrogates', () => {
      const body = [
        `- [ ] \uFEFFSend\u0000 \u202Equote\u2069\u2028today\u2029\uD83D`,
        `\u200E- [ ] Keep family emoji 👨‍👩‍👧‍👦 intact`,
      ].join('\n');

      const items = extractUncheckedChecklistItems(body);
      expect(items).toHaveLength(2);
      expect(items[0]).toBe('Send quote today \uFFFD');
      expect(items[0]).toBe(items[0]!.toWellFormed());
      expect(items[0]).not.toMatch(/[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/u);
      expect(items[1]).toBe('Keep family emoji 👨‍👩‍👧‍👦 intact');
    });

    it('preserves tab-delimited checklist markers, bullet markers, and words inside lines', () => {
      const body = [
        '-\t[ ] Tab after dash',
        '- [ ]\tTab after checkbox',
        '- [ ] Word1\tWord2',
        '- [x]\tTab checked item',
        '- [  ] Two spaces inside brackets is not a checklist',
        '## Decisions',
        '-\tDecision\tAlpha',
      ].join('\n');

      const items = extractUncheckedChecklistItems(body);
      expect(items).toEqual(['Tab after dash', 'Tab after checkbox', 'Word1 Word2']);

      const recap = buildDeterministicMeetingRecap({ title: 'Tab sync', body }, 'en');
      expect(recap).not.toContain('Tab checked item');
      expect(recap).toContain('Decisions:\n- Decision Alpha');
      expect(recap).toContain('Next action items:\n- Tab after dash\n- Tab after checkbox\n- Word1 Word2');
    });

    it('sanitizes recap title, decisions, summary lines, and tainted Vy output', () => {
      const recap = buildDeterministicMeetingRecap(
        {
          title: 'Weekly\n## Injected\u202E\u0007',
          body: [
            '## Decisions',
            `- Ship v2\u202E\u0000\u2028next week\uDFFF`,
          ].join('\n'),
        },
        'en',
        {
          summary: 'Line one\n## Fake heading\r\n\u202E\u0007Line two\uD800',
          bullets: ['Bullet\n## Fake\u2066\u001Bitem\uDC00'],
        },
      );

      expect(recap).toBe(recap.toWellFormed());
      expect(recap).not.toMatch(/(?!\n)[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029\uFEFF]/u);
      expect(recap).toContain('Hi team, here is a quick recap from "Weekly ## Injected":');
      expect(recap).toContain('Line one ## Fake heading Line two\uFFFD');
      expect(recap).toContain('- Bullet ## Fakeitem\uFFFD');
      expect(recap).toContain('- Ship v2 next week\uFFFD');
      // Ensure no line in the recap starts with an injected Markdown heading.
      for (const line of recap.split('\n')) {
        expect(line.startsWith('## ')).toBe(false);
      }

      const leadingHeadingRecap = buildDeterministicMeetingRecap(
        { title: 'Heading guard', body: '' },
        'en',
        { summary: '## > Leading heading injected', bullets: [] },
      );
      expect(leadingHeadingRecap).toContain('Key summary (Vy draft):\nLeading heading injected');
      for (const line of leadingHeadingRecap.split('\n')) {
        expect(line.startsWith('#')).toBe(false);
        expect(line.startsWith('>')).toBe(false);
      }
    });
  });

  describe('well-formed code-point slicing (no broken UTF-16 surrogates)', () => {
    it('never splits a straddling emoji when truncating prep note titles at NOTE_TITLE_MAX', () => {
      const prefixLen = 'Meeting prep: '.length;
      const padLen = NOTE_TITLE_MAX - prefixLen - 1;
      const boundaryTitle = `${'a'.repeat(padLen)}😀extra`;
      const draft = buildMeetingPrepNoteDraft({ title: boundaryTitle }, 'en');

      expect(draft.title.length).toBeLessThanOrEqual(NOTE_TITLE_MAX);
      expect(draft.title).toBe(draft.title.toWellFormed());
      expect(draft.title).toBe(`Meeting prep: ${'a'.repeat(padLen)}`);
    });

    it('keeps all-emoji prep note titles well-formed and within NOTE_TITLE_MAX UTF-16 units', () => {
      const draft = buildMeetingPrepNoteDraft({ title: '🚀'.repeat(150) }, 'vi');

      expect(draft.title.length).toBeLessThanOrEqual(NOTE_TITLE_MAX);
      expect(draft.title).toBe(draft.title.toWellFormed());
      expect(draft.title.startsWith('Chuẩn bị họp: 🚀')).toBe(true);
    });

    it('never splits a straddling emoji when truncating checklist items at TODO_TITLE_MAX', () => {
      const boundaryItem = `${'x'.repeat(TODO_TITLE_MAX - 1)}🎉overflow`;
      const items = extractUncheckedChecklistItems(`- [ ] ${boundaryItem}`);

      expect(items).toHaveLength(1);
      expect(items[0]!.length).toBeLessThanOrEqual(TODO_TITLE_MAX);
      expect(items[0]).toBe(items[0]!.toWellFormed());
      expect(items[0]).toBe('x'.repeat(TODO_TITLE_MAX - 1));
    });
  });

  describe('formatPrepMeetingDate hardening', () => {
    it('rejects invalid Gregorian calendar rollovers instead of rolling into the next month', () => {
      for (const invalidDate of [
        '2026-02-30',
        '2026-02-30T10:00:00.000Z',
        '2026-02-29',
        '2026-04-31',
        '2026/02/30',
        '2026-13-01',
        '2026-12-10T25:00:00Z',
        '2026-12-10 25:00:00',
      ]) {
        const viDraft = buildMeetingPrepNoteDraft({ title: 'Họp kế hoạch', startAt: invalidDate }, 'vi');
        const enDraft = buildMeetingPrepNoteDraft({ title: 'Planning', startAt: invalidDate }, 'en');
        expect(viDraft.body).not.toContain('_Thời gian họp:');
        expect(viDraft.body).not.toContain('02/03/2026');
        expect(viDraft.body).not.toContain('01/03/2026');
        expect(viDraft.body).not.toContain('01/05/2026');
        expect(enDraft.body).not.toContain('_Meeting time:');
      }
    });

    it('accepts valid leap-day timestamps', () => {
      const draft = buildMeetingPrepNoteDraft(
        { title: 'Leap sync', startAt: '2024-02-29T02:00:00.000Z' },
        'vi',
      );
      expect(draft.body).toContain('_Thời gian họp: 29/02/2024 09:00_');
    });

    it('formats midnight in Asia/Ho_Chi_Minh as 00:00 rather than 24:00 in both vi and en', () => {
      // 17:00 UTC == 00:00 next day in Asia/Ho_Chi_Minh (+07:00).
      const midnightUtc = '2026-12-10T17:00:00.000Z';
      const viDraft = buildMeetingPrepNoteDraft({ title: 'Họp nửa đêm', startAt: midnightUtc }, 'vi');
      const enDraft = buildMeetingPrepNoteDraft({ title: 'Midnight sync', startAt: midnightUtc }, 'en');

      expect(viDraft.body).toContain('_Thời gian họp: 11/12/2026 00:00_');
      expect(viDraft.body).not.toContain('24:00');
      expect(enDraft.body).toContain('_Meeting time: 11/12/2026 00:00_');
      expect(enDraft.body).not.toContain('24:00');

      const explicitOffset = '2026-12-10T00:00:00+07:00';
      const offsetDraft = buildMeetingPrepNoteDraft({ title: 'Offset midnight', startAt: explicitOffset }, 'en');
      expect(offsetDraft.body).toContain('_Meeting time: 10/12/2026 00:00_');
      expect(offsetDraft.body).not.toContain('24:00');
    });

    it('sanitizes and bounds non-parseable fallback date strings and omits empty/unsafe ones', () => {
      const cleanFallback = buildMeetingPrepNoteDraft(
        { title: 'Họp tuần', startAt: '15/12/2026 10:00' },
        'vi',
      );
      expect(cleanFallback.body).toContain('_Thời gian họp: 15/12/2026 10:00_');

      // Ambiguous DD/MM/YYYY slash dates are not misinterpreted as US MM/DD/YYYY or rolled over.
      const vnSlashFallback = buildMeetingPrepNoteDraft(
        { title: 'Họp tháng 2', startAt: '01/02/2026' },
        'vi',
      );
      expect(vnSlashFallback.body).toContain('_Thời gian họp: 01/02/2026_');
      expect(vnSlashFallback.body).not.toContain('02/01/2026');

      const nonRolloverSlash = buildMeetingPrepNoteDraft(
        { title: 'Slash rollover check', startAt: '02/30/2026' },
        'en',
      );
      expect(nonRolloverSlash.body).not.toContain('01/03/2026');
      expect(nonRolloverSlash.body).not.toContain('02/03/2026');

      const injectedFallback = buildMeetingPrepNoteDraft(
        { title: 'Sync', startAt: 'Tomorrow _10:00_\n## Fake\u202E*bold*' },
        'en',
      );
      const firstLine = injectedFallback.body.split('\n')[0]!;
      expect(firstLine).toBe('_Meeting time: Tomorrow 10:00 ## Fake bold_');
      // Only the opening and closing italic underscores should exist.
      expect(firstLine.match(/_/g)).toHaveLength(2);

      const longFallback = buildMeetingPrepNoteDraft(
        { title: 'Long', startAt: `Next ${'🚀'.repeat(60)}` },
        'en',
      );
      const longLine = longFallback.body.split('\n')[0]!;
      expect(longLine).toBe(longLine.toWellFormed());
      expect(longLine.length).toBeLessThanOrEqual('_Meeting time: _'.length + 80);

      const unsafeOnly = buildMeetingPrepNoteDraft(
        { title: 'Unsafe', startAt: '___***\n\u202E\u0000' },
        'vi',
      );
      expect(unsafeOnly.body).not.toContain('_Thời gian họp:');
    });
  });

  describe('Vietnamese Unicode NFC/NFD normalization', () => {
    it('deduplicates NFC and NFD Vietnamese checklist items identically', () => {
      const nfc = 'Gửi báo giá khách hàng';
      const nfd = nfc.normalize('NFD');
      expect(nfc).not.toBe(nfd);

      const items = extractUncheckedChecklistItems([
        `- [ ] ${nfc}`,
        `* [ ] ${nfd}`,
        `- [ ] ${nfd.toUpperCase()}`,
      ].join('\n'));

      expect(items).toEqual([nfc]);
    });

    it('classifies macOS NFD Vietnamese recap headings and skips NFD metadata time lines', () => {
      const body = [
        '_Thời gian họp: 10/12/2026 09:00_'.normalize('NFD'),
        'Nội dung tóm tắt chính.',
        '',
        `## ${'Quyết định'.normalize('NFD')}`,
        '- Chốt lịch bàn giao',
        '',
        `## ${'Công việc cần làm'.normalize('NFD')}`,
        '- [ ] Gửi hợp đồng',
        '',
        `## ${'Hành động'.normalize('NFD')}`,
        '- [ ] Xác nhận thanh toán',
        '',
        `## ${'Mục lục cuộc họp'.normalize('NFD')}`,
        '- 00:00 Giới thiệu',
      ].join('\n');

      const recap = buildDeterministicMeetingRecap({ title: 'Họp Q4', body }, 'vi');
      expect(recap).not.toContain('09:00');
      expect(recap).toContain('Tóm tắt chính:\nNội dung tóm tắt chính.');
      expect(recap).not.toContain('00:00 Giới thiệu');
      expect(recap).toContain('Quyết định đã chốt:\n- Chốt lịch bàn giao');
      expect(recap).toContain('Việc cần làm tiếp theo:\n- Gửi hợp đồng\n- Xác nhận thanh toán');
    });

    it('avoids false staleness alerts when comparing NFC and NFD Vietnamese bodies', () => {
      const nfcBody = 'Tóm tắt chính.\n\n## Quyết định\n- Gửi báo giá';
      const nfdBody = nfcBody.normalize('NFD');
      expect(nfcBody).not.toBe(nfdBody);

      expect(isMeetingNoteStale(nfdBody, nfcBody)).toBe(false);
      expect(isMeetingNoteStale(nfcBody, nfdBody)).toBe(false);
      expect(isMeetingNoteStale('Tóm tắt cũ.', nfcBody)).toBe(true);
    });

    it('matches existing prep notes across NFC/NFD titles and skips trashed notes', () => {
      const meetingTitleNfc = 'Họp chốt giá Q4';
      const noteTitleNfd = 'Chuẩn bị họp: Họp chốt giá Q4'.normalize('NFD');

      const match = findExistingMeetingPrepNote(
        [
          { id: 'trashed', title: noteTitleNfd, deletedAt: '2026-12-09T00:00:00.000Z' },
          { id: 'active', title: noteTitleNfd, deletedAt: null },
        ],
        meetingTitleNfc,
      );
      expect(match?.id).toBe('active');
    });
  });

  describe('recap list hygiene, checked-item filtering, and Vy summary bounds', () => {
    it('excludes checked and empty checklist lines from leaking into Key summary', () => {
      const recap = buildDeterministicMeetingRecap(
        {
          title: 'Sprint Review',
          body: [
            'Overall launch is on track.',
            '- [x] Completed design review',
            '- [X] Approved budget',
            '* [x] Sent deck',
            '- [ ] ',
            '- [x] ',
            '## Notes',
            '- [x] Checked item in other section',
            '- [ ] Open follow-up item',
            'Risk register updated.',
          ].join('\n'),
        },
        'en',
      );

      expect(recap).toContain('Key summary:\nOverall launch is on track.\nRisk register updated.');
      expect(recap).not.toContain('[x]');
      expect(recap).not.toContain('[X]');
      expect(recap).not.toContain('[ ]');
      expect(recap).not.toContain('Completed design review');
      expect(recap).not.toContain('Approved budget');
      expect(recap).not.toContain('Sent deck');
      expect(recap).not.toContain('Checked item in other section');
      expect(recap).toContain('Next action items:\n- Open follow-up item');
    });

    it('deduplicates decisions case- and NFC-insensitively, skips empty bullets, and caps at 10', () => {
      const decisionNfc = 'Chốt giá gói Pro';
      const decisionNfd = decisionNfc.normalize('NFD');
      const extraDecisions = Array.from({ length: 12 }, (_, idx) => `- Decision ${idx + 1}`);
      const recap = buildDeterministicMeetingRecap(
        {
          title: 'Họp giá',
          body: [
            '## Quyết định',
            '- ',
            '* ',
            `- ${decisionNfc}`,
            `* ${decisionNfd}`,
            `- ${decisionNfc.toUpperCase()}`,
            ...extraDecisions,
          ].join('\n'),
        },
        'vi',
      );

      const decisionBlock = recap.split('Quyết định đã chốt:\n')[1] ?? '';
      const decisionLines = decisionBlock.split('\n').filter((line) => line.startsWith('- '));
      expect(decisionLines).toHaveLength(10);
      expect(decisionLines[0]).toBe(`- ${decisionNfc}`);
      expect(decisionLines.filter((line) => line.toLowerCase().normalize('NFC').includes('chốt giá'))).toHaveLength(1);
      expect(decisionLines).not.toContain('- -');
    });

    it('caps Vy bullets at 6, deduplicates them, and bounds tainted Vy summary and bullets without splitting surrogates', () => {
      const longSummary = `${'a'.repeat(999)}😀${'b'.repeat(500)}`;
      const longBullet = `${'z'.repeat(399)}🚀${'y'.repeat(200)}`;
      const bullets = [
        'Chốt tiến độ',
        'chốt tiến độ'.normalize('NFD'),
        'CHỐT TIẾN ĐỘ',
        longBullet,
        'Bullet 3',
        'Bullet 4',
        'Bullet 5',
        'Bullet 6',
        'Bullet 7 should be dropped',
        'Bullet 8 should be dropped',
      ];

      const recap = buildDeterministicMeetingRecap(
        { title: 'Họp tuần', body: 'Bản nháp cũ.' },
        'vi',
        { summary: longSummary, bullets },
      );

      expect(recap).toBe(recap.toWellFormed());
      const vySection = recap.split('Tóm tắt chính (bản nháp Vy):\n')[1] ?? '';
      const vyLines = vySection.split('\n');
      const summaryLine = vyLines[0]!;
      const bulletLines = vyLines.slice(1);

      expect(summaryLine.length).toBeLessThanOrEqual(1_000);
      expect(summaryLine).toBe('a'.repeat(999));
      expect(bulletLines).toHaveLength(6);
      expect(bulletLines[0]).toBe('- Chốt tiến độ');
      expect(bulletLines[1]).toBe(`- ${'z'.repeat(399)}`);
      expect(recap).not.toContain('Bullet 7 should be dropped');
      expect(recap).not.toContain('Bullet 8 should be dropped');
    });
  });

  describe('defensive runtime input guards', () => {
    it('handles nullish, non-string, non-array, and unknown-locale inputs without throwing', () => {
      expect(extractUncheckedChecklistItems(null as unknown as string)).toEqual([]);
      expect(extractUncheckedChecklistItems(undefined as unknown as string)).toEqual([]);
      expect(extractUncheckedChecklistItems(123 as unknown as string)).toEqual([]);

      const fallbackDraft = buildMeetingPrepNoteDraft(
        null as unknown as { title: string },
        'fr' as unknown as 'vi',
      );
      expect(fallbackDraft.title).toBe('Chuẩn bị họp: Cuộc họp sắp tới');
      expect(fallbackDraft.body).toContain('## Mục tiêu');

      const nonStringFieldsDraft = buildMeetingPrepNoteDraft(
        { title: 42 as unknown as string, startAt: 99 as unknown as string },
        'en',
      );
      expect(nonStringFieldsDraft.title).toBe('Meeting prep: Upcoming meeting');
      expect(nonStringFieldsDraft.body).not.toContain('_Meeting time:');

      expect(
        findExistingMeetingPrepNote(
          null as unknown as readonly { id: string; title: string; deletedAt: string | null }[],
          'Sync',
        ),
      ).toBeNull();
      expect(
        findExistingMeetingPrepNote(
          [
            null as unknown as { id: string; title: string; deletedAt: string | null },
            { id: 'bad', title: 123 as unknown as string, deletedAt: null },
          ],
          'Sync',
        ),
      ).toBeNull();
      expect(findExistingMeetingPrepNote([], null as unknown as string)).toBeNull();

      const safeRecap = buildDeterministicMeetingRecap(
        null as unknown as { title: string; body: string },
        undefined as unknown as 'vi',
        {
          summary: 123 as unknown as string,
          bullets: 'not-an-array' as unknown as readonly string[],
        },
      );
      expect(safeRecap).toBe('Chào cả nhà, gửi nhanh tổng kết cuộc họp "Cuộc họp":');

      const safeRecapBadBulletItem = buildDeterministicMeetingRecap(
        { title: 'Sync', body: '' },
        'en',
        {
          summary: undefined,
          bullets: [null as unknown as string, 123 as unknown as string, 'Valid bullet'],
        },
      );
      expect(safeRecapBadBulletItem).toContain('- Valid bullet');

      expect(isMeetingNoteStale(null as unknown as string, null as unknown as string)).toBe(false);
      expect(isMeetingNoteStale('Some content', undefined as unknown as string)).toBe(false);
      expect(isMeetingNoteStale(null as unknown as string, 'Expected content')).toBe(true);
    });
  });
});
