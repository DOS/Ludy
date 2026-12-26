// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for meeting-record-workbench.ts (#10799):
// Unicode/NFC/lone-surrogate/filler scrubbing, strict Gregorian date and ISO-8601 countdown validation,
// prototype-safe quick-tag tokens, NaN/non-finite/surrogate-pair selection and code-point bounds,
// invisible-only start blockers, strict consent fail-closed checks, and live search immutability.
import { describe, expect, it } from 'vitest';
import { NOTES_BODY_MAX, type MeetingConsentPolicy } from '@ludy/kernel-contract';
import {
  countCodePoints,
  extractRunningVyNotes,
  filterLiveTranscriptLines,
  formatLiveTranscriptPlainText,
  formatQuickTagToken,
  formatRecordUpcomingCountdown,
  formatRunningVyNotesPlainText,
  getRecordingStartBlocker,
  insertScratchpadQuickTag,
  matchesLiveLineQuery,
  sanitizeScratchpadForCopy,
  type RecordingStartReadinessInput,
  type RunningVyNotesSnapshot,
  type ScratchpadQuickTag,
} from '../src/lib/meeting-record-workbench.ts';

function makeVyNotesWithDue(whenDate: string | null, when = ''): RunningVyNotesSnapshot {
  return {
    summary: '',
    decisions: [],
    items: [
      {
        title: 'Gửi hợp đồng',
        who: 'Chị Lan',
        when,
        whenDate,
        stage: 'draft',
        status: 'suggested',
      },
    ],
  };
}

function makeStartInput(over: Partial<RecordingStartReadinessInput> = {}): RecordingStartReadinessInput {
  return {
    mode: 'live',
    title: 'Họp giao ban',
    consentPolicy: 'standard',
    consentMethod: '',
    consentAgreed: false,
    unsupported: false,
    hasUploadAudioFile: false,
    uploadingFile: false,
    phase: 'idle',
    ...over,
  };
}

describe('meeting-record-workbench hardening (#10799)', () => {
  describe('Unicode/NFC, lone surrogates, and filler scrubbing', () => {
    it('strips lone surrogates before invisible/filler chars (no surrogate smuggling) and normalizes NFD to NFC in inline and multiline text', () => {
      // Surrogate smuggling: high + ZWSP + low must NOT fuse into U+1F600 after stripping ZWSP.
      const smuggled = `A\uD83D\u200B\uDE00B`;
      expect(sanitizeScratchpadForCopy(smuggled)).toBe('AB');
      expect(formatLiveTranscriptPlainText([{ startSeconds: 10, text: smuggled }])).toBe('[0:10] AB');

      // Valid surrogate pairs (emoji) are preserved while lone surrogates around them are removed.
      const mixedSurrogates = `\uD800Chốt 🎯\uDC00`;
      expect(sanitizeScratchpadForCopy(mixedSurrogates)).toBe('Chốt 🎯');
      expect(formatLiveTranscriptPlainText([{ startSeconds: 10, text: mixedSurrogates }])).toBe('[0:10] Chốt 🎯');

      // All required Unicode fillers, Cc, Cf, and tag characters are scrubbed.
      const allFillers =
        '\u0000\u0007\u001B\u007F\u00AD\u034F\u061C\u115F\u1160\u180E\u200B\u200C\u200D\u200E\u200F\u202A\u202E\u2060\u2069\u2800\u3164\uFEFF\uFFA0\uFFF9\uFFFA\uFFFB\u{E0001}\u{E0041}\u{E007F}';
      expect(sanitizeScratchpadForCopy(allFillers)).toBe('');
      expect(formatLiveTranscriptPlainText([{ startSeconds: 5, text: allFillers }])).toBe('');

      // Preserves intentional newlines when adjacent to invisible/control chars in multiline scrubbing.
      expect(sanitizeScratchpadForCopy('Dòng 1\u200B\u0007\n\u3164Dòng\t2\u2028Dòng 3\u2029Dòng 4\u0085Dòng 5')).toBe(
        'Dòng 1\nDòng 2\nDòng 3\nDòng 4\nDòng 5',
      );

      // NFD Vietnamese normalizes to NFC in both inline and multiline outputs.
      const nfd = 'Tiếng Việt'.normalize('NFD');
      const nfc = 'Tiếng Việt'.normalize('NFC');
      expect(nfd).not.toBe(nfc);
      expect(sanitizeScratchpadForCopy(nfd)).toBe(nfc);
      expect(formatLiveTranscriptPlainText([{ startSeconds: 0, text: nfd }])).toBe(`[0:00] ${nfc}`);
      expect(
        extractRunningVyNotes({
          draft: { id: 'd1', feature: 'meetings.summary', stage: 'draft', summary: allFillers, decisions: [allFillers], tainted: true },
          items: [],
        }),
      ).toBeNull();
    });

    it('rejects impossible Gregorian dates and years < 100 in formatDueDay via formatRunningVyNotesPlainText', () => {
      // Impossible calendar dates are rejected in both VI and EN (never formatted as 31/02/2026).
      for (const badDate of [
        '2026-02-31',
        '2026-02-29',
        '1900-02-29',
        '2026-04-31',
        '2026-13-45',
        '2026-00-10',
        '2026-01-00',
        '0099-05-01',
        '0000-01-01',
      ]) {
        const viOut = formatRunningVyNotesPlainText(makeVyNotesWithDue(badDate), 'vi');
        expect(viOut).toContain('- [ ] Gửi hợp đồng (Chị Lan)');
        expect(viOut).not.toContain('Hạn:');
        expect(viOut).not.toContain('31/02/2026');

        const enOut = formatRunningVyNotesPlainText(makeVyNotesWithDue(badDate), 'en');
        expect(enOut).toContain('- [ ] Gửi hợp đồng (Chị Lan)');
        expect(enOut).not.toContain('Due:');
      }

      // Falls back cleanly to free-text `when` when `whenDate` is an impossible date or invisible-only.
      expect(formatRunningVyNotesPlainText(makeVyNotesWithDue('2026-02-31', 'thứ sáu'), 'vi')).toContain(
        '- [ ] Gửi hợp đồng (Chị Lan | Hạn: thứ sáu)',
      );
      expect(formatRunningVyNotesPlainText(makeVyNotesWithDue('\u200B\u3164', 'thứ sáu'), 'vi')).toContain(
        '- [ ] Gửi hợp đồng (Chị Lan | Hạn: thứ sáu)',
      );

      // Valid leap-year dates (2024, 2000) format properly in VI and EN.
      expect(formatRunningVyNotesPlainText(makeVyNotesWithDue('2024-02-29'), 'vi')).toContain(
        '- [ ] Gửi hợp đồng (Chị Lan | Hạn: 29/02/2024)',
      );
      expect(formatRunningVyNotesPlainText(makeVyNotesWithDue('2024-02-29'), 'en')).toContain(
        '- [ ] Gửi hợp đồng (Chị Lan | Due: 2024-02-29)',
      );
      expect(formatRunningVyNotesPlainText(makeVyNotesWithDue('2000-02-29'), 'vi')).toContain(
        '- [ ] Gửi hợp đồng (Chị Lan | Hạn: 29/02/2000)',
      );
    });
  });

  describe('formatQuickTagToken and insertScratchpadQuickTag hardening', () => {
    it('uses prototype-safe lookups, normalizes locale safely, and clamps huge/non-finite elapsedMs', () => {
      // Prototype keys and unknown tags never throw or leak Object.prototype methods.
      expect(formatQuickTagToken(65_000, 'toString' as ScratchpadQuickTag, 'vi')).toBe('[01:05]');
      expect(formatQuickTagToken(65_000, 'constructor' as ScratchpadQuickTag, 'en')).toBe('[01:05]');
      expect(formatQuickTagToken(65_000, '__proto__' as ScratchpadQuickTag, 'vi')).toBe('[01:05]');
      expect(formatQuickTagToken(65_000, 'unknown' as ScratchpadQuickTag, 'en')).toBe('[01:05]');

      // Unknown or prototype-key locales fall back safely to vi; BCP-47 en variants resolve to en.
      expect(formatQuickTagToken(65_000, 'decision', '__proto__' as 'vi')).toBe('[01:05] [Quyết định]');
      expect(formatQuickTagToken(65_000, 'decision', 'constructor' as 'vi')).toBe('[01:05] [Quyết định]');
      expect(formatQuickTagToken(65_000, 'decision', 'fr-FR' as 'vi')).toBe('[01:05] [Quyết định]');
      expect(formatQuickTagToken(65_000, 'decision', 'en-US' as 'en')).toBe('[01:05] [Decision]');

      // Non-finite, negative, and huge elapsedMs values are bounded cleanly.
      expect(formatQuickTagToken(Number.NaN, 'decision', 'vi')).toBe('[00:00] [Quyết định]');
      expect(formatQuickTagToken(Number.POSITIVE_INFINITY, 'action', 'en')).toBe('[00:00] [Action]');
      expect(formatQuickTagToken(Number.NEGATIVE_INFINITY, null, 'vi')).toBe('[00:00]');
      expect(formatQuickTagToken(1e18, null, 'vi')).toBe('[99:59:59]');
      expect(formatQuickTagToken(Number.MAX_VALUE, 'pricing', 'en')).toBe('[99:59:59] [Pricing/Deal]');

      // Live transcript plain-text clock also clamps huge and non-finite seconds.
      expect(formatLiveTranscriptPlainText([{ startSeconds: 1e18, text: 'Test' }])).toBe('[99:59:59] Test');
      expect(formatLiveTranscriptPlainText([{ startSeconds: Number.NaN, text: 'Test' }])).toBe('[0:00] Test');
    });

    it('rejects non-finite and negative maxCodePoints bypass attempts and floors fractional limits', () => {
      const overMax = 'a'.repeat(NOTES_BODY_MAX);

      // NaN and +/-Infinity must fall back to NOTES_BODY_MAX, never bypass the length check.
      expect(
        insertScratchpadQuickTag(overMax, {
          elapsedMs: 10_000,
          tag: null,
          locale: 'vi',
          maxCodePoints: Number.NaN,
        }),
      ).toEqual({ ok: false, reason: 'too_long' });

      expect(
        insertScratchpadQuickTag(overMax, {
          elapsedMs: 10_000,
          tag: null,
          locale: 'vi',
          maxCodePoints: Number.POSITIVE_INFINITY,
        }),
      ).toEqual({ ok: false, reason: 'too_long' });

      expect(
        insertScratchpadQuickTag(overMax, {
          elapsedMs: 10_000,
          tag: null,
          locale: 'vi',
          maxCodePoints: Number.NEGATIVE_INFINITY,
        }),
      ).toEqual({ ok: false, reason: 'too_long' });

      // Negative finite maxCodePoints clamps to 0 and rejects non-empty insertion.
      expect(
        insertScratchpadQuickTag('', {
          elapsedMs: 10_000,
          tag: null,
          locale: 'vi',
          maxCodePoints: -5,
        }),
      ).toEqual({ ok: false, reason: 'too_long' });

      // Fractional maxCodePoints floors to integer before checking.
      // "[00:10] " is 8 code points: maxCodePoints 7.9 floors to 7 -> too_long; 8.9 floors to 8 -> ok.
      expect(
        insertScratchpadQuickTag('', {
          elapsedMs: 10_000,
          tag: null,
          locale: 'vi',
          maxCodePoints: 7.9,
        }),
      ).toEqual({ ok: false, reason: 'too_long' });

      expect(
        insertScratchpadQuickTag('', {
          elapsedMs: 10_000,
          tag: null,
          locale: 'vi',
          maxCodePoints: 8.9,
        }),
      ).toEqual({ ok: true, value: '[00:10] ', cursor: 8 });
    });

    it('guards NaN/non-finite/fractional/out-of-range selection bounds and never splits UTF-16 surrogate pairs', () => {
      // NaN / Infinity selectionStart & selectionEnd append cleanly without losing text.
      expect(
        insertScratchpadQuickTag('Ghi chú quan trọng', {
          elapsedMs: 15_000,
          tag: null,
          locale: 'vi',
          selectionStart: Number.NaN,
          selectionEnd: Number.NaN,
        }),
      ).toEqual({
        ok: true,
        value: 'Ghi chú quan trọng [00:15] ',
        cursor: 27,
      });

      expect(
        insertScratchpadQuickTag('Ghi chú', {
          elapsedMs: 15_000,
          tag: null,
          locale: 'vi',
          selectionStart: 3,
          selectionEnd: Number.NaN,
        }),
      ).toEqual({
        ok: true,
        value: 'Ghi [00:15]  chú',
        cursor: 12,
      });

      // Symmetric guard: NaN selectionStart with finite selectionEnd collapses to selectionEnd without wiping trailing text.
      expect(
        insertScratchpadQuickTag('Ghi chú quan trọng', {
          elapsedMs: 15_000,
          tag: null,
          locale: 'vi',
          selectionStart: Number.NaN,
          selectionEnd: 3,
        }),
      ).toEqual({
        ok: true,
        value: 'Ghi [00:15]  chú quan trọng',
        cursor: 12,
      });

      // Fractional and out-of-range indices floor and clamp cleanly.
      expect(
        insertScratchpadQuickTag('abc', {
          elapsedMs: 15_000,
          tag: null,
          locale: 'vi',
          selectionStart: -10,
          selectionEnd: -2,
        }),
      ).toEqual({
        ok: true,
        value: '[00:15] abc',
        cursor: 8,
      });

      expect(
        insertScratchpadQuickTag('abc', {
          elapsedMs: 15_000,
          tag: null,
          locale: 'vi',
          selectionStart: 1.9,
          selectionEnd: 1.9,
        }),
      ).toEqual({
        ok: true,
        value: 'a [00:15] bc',
        cursor: 10,
      });

      // Mid-surrogate index inside emoji '🎯' (UTF-16 indices 1..2 in 'A🎯B') snaps to code-point boundary.
      const withEmoji = 'A🎯B';
      const midCollapsed = insertScratchpadQuickTag(withEmoji, {
        elapsedMs: 15_000,
        tag: null,
        locale: 'vi',
        selectionStart: 2,
        selectionEnd: 2,
      });
      expect(midCollapsed).toEqual({
        ok: true,
        value: 'A [00:15] 🎯B',
        cursor: 10,
      });
      if (midCollapsed.ok) {
        // Verify zero lone surrogates were injected.
        expect(midCollapsed.value).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
      }

      // Range selection whose end falls mid-surrogate does not split emoji.
      const midRange = insertScratchpadQuickTag(withEmoji, {
        elapsedMs: 15_000,
        tag: null,
        locale: 'vi',
        selectionStart: 0,
        selectionEnd: 2,
      });
      expect(midRange.ok).toBe(true);
      if (midRange.ok) {
        expect(midRange.value).toBe('[00:15] 🎯B');
        expect(midRange.value).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
      }

      // Invalid runtime tag falls back to plain inline timestamp (no spurious newline).
      expect(
        insertScratchpadQuickTag('abc', {
          elapsedMs: 15_000,
          tag: 'toString' as ScratchpadQuickTag,
          locale: 'vi',
          selectionStart: 3,
          selectionEnd: 3,
        }),
      ).toEqual({
        ok: true,
        value: 'abc [00:15] ',
        cursor: 12,
      });

      // Non-string countCodePoints input safely returns 0.
      expect(countCodePoints(null as unknown as string)).toBe(0);
    });
  });

  describe('formatRecordUpcomingCountdown strict ISO-8601 + Gregorian validation', () => {
    it('rejects calendar rollovers, timezone-less timestamps, date-only strings, and loose Date.parse formats', () => {
      const nowMs = Date.UTC(2026, 1, 28, 10, 0, 0);

      // Rollover dates that Date.parse accepts must be rejected.
      expect(formatRecordUpcomingCountdown('2026-02-30T10:00:00Z', '2026-03-03T10:00:00Z', Date.UTC(2026, 2, 2, 9, 55, 0))).toBeNull();
      expect(formatRecordUpcomingCountdown('2026-02-29T10:00:00Z', '2026-03-02T10:00:00Z', Date.UTC(2026, 2, 1, 9, 55, 0))).toBeNull();
      expect(formatRecordUpcomingCountdown('2026-04-31T10:00:00Z', '2026-05-02T10:00:00Z', Date.UTC(2026, 4, 1, 9, 55, 0))).toBeNull();
      expect(formatRecordUpcomingCountdown('0099-01-01T10:00:00Z', '0099-01-01T11:00:00Z', Date.UTC(99, 0, 1, 9, 55, 0))).toBeNull();

      // Loose non-ISO or timezone-less timestamps must be rejected.
      expect(formatRecordUpcomingCountdown('1', '2026-12-18T04:00:00Z', nowMs)).toBeNull();
      expect(formatRecordUpcomingCountdown('2026-02-28T10:05:00', '2026-02-28T11:00:00', nowMs)).toBeNull();
      expect(formatRecordUpcomingCountdown('2026-02-28', '2026-03-01', nowMs)).toBeNull();
      expect(formatRecordUpcomingCountdown('Feb 28, 2026 10:05:00 GMT', 'Feb 28, 2026 11:00:00 GMT', nowMs)).toBeNull();
      expect(formatRecordUpcomingCountdown('2026-02-28T10:05:00+0700', '2026-02-28T11:00:00+0700', nowMs)).toBeNull();
      expect(formatRecordUpcomingCountdown('2026-02-28T25:00:00Z', '2026-02-28T26:00:00Z', nowMs)).toBeNull();
      expect(formatRecordUpcomingCountdown('2026-02-28T10:05:00+24:00', '2026-02-28T11:00:00+24:00', nowMs)).toBeNull();
      expect(formatRecordUpcomingCountdown(null as unknown as string, '2026-02-28T11:00:00Z', nowMs)).toBeNull();
    });

    it('accepts valid ISO-8601 timestamps with Z or +/-HH:MM offsets and valid leap years', () => {
      // 2026-12-18T10:00:00+07:00 == 2026-12-18T03:00:00Z
      const startVn = '2026-12-18T10:00:00+07:00';
      const endVn = '2026-12-18T11:00:00+07:00';
      const startUtcMs = Date.UTC(2026, 11, 18, 3, 0, 0);

      expect(formatRecordUpcomingCountdown(startVn, endVn, startUtcMs - 3 * 60_000)).toBe('starting_soon');
      expect(formatRecordUpcomingCountdown(startVn, endVn, startUtcMs - 15 * 60_000)).toEqual({
        kind: 'in_minutes',
        minutes: 15,
      });
      expect(formatRecordUpcomingCountdown(startVn, endVn, startUtcMs)).toBe('in_progress');

      // Negative offset and leap day 2024-02-29
      const leapStart = '2024-02-29T00:00:00-05:00';
      const leapEnd = '2024-02-29T01:00:00-05:00';
      const leapStartUtcMs = Date.UTC(2024, 1, 29, 5, 0, 0);
      expect(formatRecordUpcomingCountdown(leapStart, leapEnd, leapStartUtcMs - 60_000)).toBe('starting_soon');
    });
  });

  describe('getRecordingStartBlocker hardening', () => {
    it('blocks invisible-only, bidi-only, filler-only, lone-surrogate-only, and non-string titles', () => {
      for (const badTitle of [
        '\u200B\u202E',
        '\u3164\u2800\u034F\uFEFF',
        '\uD83D\u200B\uDE00',
        '\u{E0041}\u{E007F}',
        null as unknown as string,
      ]) {
        expect(getRecordingStartBlocker(makeStartInput({ title: badTitle }))).toBe('title');
      }
    });

    it('fails closed under strict consent policy for non-string, padded, or non-written consent methods and unknown policies', () => {
      for (const badMethod of [
        ' in_invite ',
        'in_invite\u200B',
        'told_at_start',
        'platform_notice',
        '',
        null as unknown as string,
        undefined as unknown as string,
        123 as unknown as string,
        { toString: () => 'in_invite' } as unknown as string,
      ]) {
        expect(
          getRecordingStartBlocker(
            makeStartInput({
              consentPolicy: 'strict',
              consentMethod: badMethod,
              consentAgreed: true,
            }),
          ),
        ).toBe('consentMethod');
      }

      // Truthy non-boolean consentAgreed still fails closed.
      expect(
        getRecordingStartBlocker(
          makeStartInput({
            consentPolicy: 'strict',
            consentMethod: 'in_writing',
            consentAgreed: 'true' as unknown as boolean,
          }),
        ),
      ).toBe('consentAgreed');

      // Valid written method + boolean true passes.
      expect(
        getRecordingStartBlocker(
          makeStartInput({
            consentPolicy: 'strict',
            consentMethod: 'in_call_chat',
            consentAgreed: true,
          }),
        ),
      ).toBeNull();

      // Unknown runtime consentPolicy fails closed as strict.
      expect(
        getRecordingStartBlocker(
          makeStartInput({
            consentPolicy: 'unknown_policy' as MeetingConsentPolicy,
            consentMethod: 'told_at_start',
            consentAgreed: false,
          }),
        ),
      ).toBe('consentMethod');
    });
  });

  describe('filterLiveTranscriptLines and matchesLiveLineQuery hardening', () => {
    it('treats invisible-only queries as empty and returns a non-aliased shallow copy', () => {
      const source = Object.freeze([
        { id: '1', seq: 0, startSeconds: 5, endSeconds: 10, text: 'Chốt báo giá quý 1' },
        { id: '2', seq: 1, startSeconds: 15, endSeconds: 20, text: 'Ký hợp đồng tuần này' },
      ]);

      for (const invisibleQuery of ['', '   ', '\u200B\uFEFF', '\u202E\u3164\u2800\u034F\uD83D\u200B\uDE00']) {
        expect(matchesLiveLineQuery(source[0]!, invisibleQuery)).toBe(true);
        const filtered = filterLiveTranscriptLines(source, invisibleQuery);
        expect(filtered).toEqual(source);
        expect(filtered).not.toBe(source);

        // Mutating the returned array must not affect or throw on the frozen source array.
        filtered.pop();
        expect(filtered).toHaveLength(1);
        expect(source).toHaveLength(2);
      }

      // Query with pasted invisible characters around real Vietnamese terms still matches.
      expect(filterLiveTranscriptLines(source, '\u200Bbao\uFEFF gia\u202E').map((l) => l.id)).toEqual(['1']);
      expect(
        matchesLiveLineQuery(
          { text: 'Báo\u200B giá quý 1'.normalize('NFD') },
          'bao gia',
        ),
      ).toBe(true);
    });
  });
});
