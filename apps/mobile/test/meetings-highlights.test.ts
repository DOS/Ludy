// SPDX-License-Identifier: AGPL-3.0-only
// Hardening unit tests for mobile transcript highlights RBAC, range bounds,
// clipboard quote sanitization, own-highlight counting, and payload validation (issue #10684).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { OrgRole } from '../src/screens/conversations/model.ts';
import {
  buildHighlightAddPayload,
  buildHighlightRemovePayload,
  canMarkTranscriptLine,
  canRemoveMeetingHighlight,
  canViewMeetingHighlights,
  copyHighlightText,
  countOwnHighlights,
  covers,
  formatHighlightRangeLabel,
  HIGHLIGHT_SECOND_MAX,
  linesOf,
  ownSingleAt,
  rangeBetween,
  secondOf,
  type HighlightedLine,
  type HighlightRange,
  type MeetingHighlight,
} from '../src/screens/meetings/highlights.ts';

const MEETING_UUID = '00000000-0000-4000-8000-000000000101';
const HIGHLIGHT_UUID_A = '00000000-0000-4000-8000-000000000201';
const HIGHLIGHT_UUID_B = '00000000-0000-4000-8000-000000000202';
const HIGHLIGHT_UUID_HEX = 'ABCDEF12-3456-4789-8ABC-DEF012345678';

describe('highlights hardening: fail-closed RBAC & accessRevoked parity (#10684)', () => {
  it('allow-lists only owner, admin, member in canViewMeetingHighlights and fails closed otherwise', () => {
    expect(canViewMeetingHighlights({ role: 'owner' })).toBe(true);
    expect(canViewMeetingHighlights({ role: 'admin' })).toBe(true);
    expect(canViewMeetingHighlights({ role: 'member' })).toBe(true);

    for (const badRole of ['viewer', '', 'OWNER', ' member ', 'guest', 'superadmin', undefined, null, 123, {}]) {
      expect(canViewMeetingHighlights({ role: badRole as unknown as OrgRole }), String(badRole)).toBe(false);
    }
    expect(canViewMeetingHighlights(null as unknown as { role: OrgRole })).toBe(false);
    expect(canViewMeetingHighlights(undefined as unknown as { role: OrgRole })).toBe(false);
  });

  it('fails closed on unknown/missing roles, accessRevoked, read-only, draft stage, and invalid seconds in canMarkTranscriptLine', () => {
    expect(
      canMarkTranscriptLine({
        role: 'owner',
        segmentStage: 'published',
        startSeconds: 0,
        isReadOnly: false,
      }),
    ).toBe(true);
    expect(
      canMarkTranscriptLine({
        role: 'admin',
        segmentStage: 'published',
        startSeconds: HIGHLIGHT_SECOND_MAX + 0.9,
        isReadOnly: false,
        accessRevoked: false,
      }),
    ).toBe(true);
    expect(
      canMarkTranscriptLine({
        role: 'member',
        segmentStage: 'published',
        startSeconds: 42.5,
        isReadOnly: false,
      }),
    ).toBe(true);

    for (const badRole of ['viewer', '', 'MEMBER', 'unknown', undefined, null]) {
      expect(
        canMarkTranscriptLine({
          role: badRole as unknown as OrgRole,
          segmentStage: 'published',
          startSeconds: 10,
          isReadOnly: false,
        }),
        `role=${String(badRole)}`,
      ).toBe(false);
    }

    expect(
      canMarkTranscriptLine({
        role: 'owner',
        segmentStage: 'published',
        startSeconds: 10,
        isReadOnly: false,
        accessRevoked: true,
      }),
    ).toBe(false);
    expect(
      canMarkTranscriptLine({
        role: 'owner',
        segmentStage: 'published',
        startSeconds: 10,
        isReadOnly: false,
        accessRevoked: 'true' as unknown as boolean,
      }),
    ).toBe(false);
    expect(
      canMarkTranscriptLine({
        role: 'owner',
        segmentStage: 'published',
        startSeconds: 10,
        isReadOnly: undefined as unknown as boolean,
      }),
    ).toBe(false);
    expect(
      canMarkTranscriptLine({
        role: 'owner',
        segmentStage: 'draft',
        startSeconds: 10,
        isReadOnly: false,
      }),
    ).toBe(false);
    expect(
      canMarkTranscriptLine({
        role: 'owner',
        segmentStage: 'published',
        startSeconds: -1,
        isReadOnly: false,
      }),
    ).toBe(false);
    expect(
      canMarkTranscriptLine({
        role: 'owner',
        segmentStage: 'published',
        startSeconds: Number.NaN,
        isReadOnly: false,
      }),
    ).toBe(false);
    expect(
      canMarkTranscriptLine({
        role: 'owner',
        segmentStage: 'published',
        startSeconds: Number.POSITIVE_INFINITY,
        isReadOnly: false,
      }),
    ).toBe(false);
    expect(
      canMarkTranscriptLine({
        role: 'owner',
        segmentStage: 'published',
        startSeconds: HIGHLIGHT_SECOND_MAX + 1,
        isReadOnly: false,
      }),
    ).toBe(false);
    expect(canMarkTranscriptLine(null as unknown as Parameters<typeof canMarkTranscriptLine>[0])).toBe(false);
  });

  it('enforces allow-listed roles, strict ownership booleans, isReadOnly, and accessRevoked in canRemoveMeetingHighlight', () => {
    expect(canRemoveMeetingHighlight({ role: 'member', isRecorder: false, mine: true })).toBe(true);
    expect(canRemoveMeetingHighlight({ role: 'admin', isRecorder: true, mine: false, isReadOnly: false, accessRevoked: false })).toBe(true);
    expect(canRemoveMeetingHighlight({ role: 'owner', isRecorder: false, mine: false })).toBe(false);

    for (const badRole of ['viewer', '', 'owner ', 'superadmin', undefined, null]) {
      expect(
        canRemoveMeetingHighlight({
          role: badRole as unknown as OrgRole,
          isRecorder: true,
          mine: true,
        }),
        `role=${String(badRole)}`,
      ).toBe(false);
    }

    expect(
      canRemoveMeetingHighlight({
        role: 'owner',
        isRecorder: true,
        mine: true,
        accessRevoked: true,
      }),
    ).toBe(false);
    expect(
      canRemoveMeetingHighlight({
        role: 'owner',
        isRecorder: true,
        mine: true,
        accessRevoked: 1 as unknown as boolean,
      }),
    ).toBe(false);
    expect(
      canRemoveMeetingHighlight({
        role: 'owner',
        isRecorder: true,
        mine: true,
        isReadOnly: true,
      }),
    ).toBe(false);
    expect(
      canRemoveMeetingHighlight({
        role: 'member',
        isRecorder: 'true' as unknown as boolean,
        mine: 1 as unknown as boolean,
      }),
    ).toBe(false);
    expect(canRemoveMeetingHighlight(null as unknown as Parameters<typeof canRemoveMeetingHighlight>[0])).toBe(false);
  });
});

describe('highlights hardening: secondOf & rangeBetween bounds (#10684)', () => {
  it('clamps secondOf to integer [0, HIGHLIGHT_SECOND_MAX] and avoids -0', () => {
    expect(secondOf(0)).toBe(0);
    expect(Object.is(secondOf(-0), 0)).toBe(true);
    expect(secondOf(12.9)).toBe(12);
    expect(secondOf(HIGHLIGHT_SECOND_MAX)).toBe(HIGHLIGHT_SECOND_MAX);
    expect(secondOf(HIGHLIGHT_SECOND_MAX + 0.9)).toBe(HIGHLIGHT_SECOND_MAX);
    expect(secondOf(HIGHLIGHT_SECOND_MAX + 500)).toBe(HIGHLIGHT_SECOND_MAX);
    expect(secondOf(Number.MAX_SAFE_INTEGER)).toBe(HIGHLIGHT_SECOND_MAX);

    for (const bad of [-0.1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(Object.is(secondOf(bad), 0), String(bad)).toBe(true);
    }
    expect(secondOf(undefined as unknown as number)).toBe(0);
    expect(secondOf('42' as unknown as number)).toBe(0);
  });

  it('orders and bounds rangeBetween inside [0, HIGHLIGHT_SECOND_MAX]', () => {
    expect(rangeBetween(45.8, 12.2)).toEqual({ startSeconds: 12, endSeconds: 45 });
    expect(rangeBetween(100_000, 50)).toEqual({ startSeconds: 50, endSeconds: HIGHLIGHT_SECOND_MAX });
    expect(rangeBetween(Number.NaN, 120_000)).toEqual({ startSeconds: 0, endSeconds: HIGHLIGHT_SECOND_MAX });
    expect(rangeBetween(-10, Number.POSITIVE_INFINITY)).toEqual({ startSeconds: 0, endSeconds: 0 });
  });
});

describe('highlights hardening: covers, linesOf, formatHighlightRangeLabel, and ownSingleAt (#10684)', () => {
  it('rejects malformed, negative, out-of-bounds, and inverted ranges in covers', () => {
    expect(covers({ startSeconds: 12, endSeconds: 45 }, 12.7)).toBe(true);
    expect(covers({ startSeconds: 12.1, endSeconds: 12.9 }, 12.5)).toBe(true);
    expect(covers({ startSeconds: 0, endSeconds: HIGHLIGHT_SECOND_MAX }, HIGHLIGHT_SECOND_MAX + 0.9)).toBe(true);

    // Inverted ranges (whole and fractional)
    expect(covers({ startSeconds: 45, endSeconds: 12 }, 20)).toBe(false);
    expect(covers({ startSeconds: 12.9, endSeconds: 12.1 }, 12.5)).toBe(false);
    // Negative, > max, or non-finite range bounds
    expect(covers({ startSeconds: -1, endSeconds: 10 }, 5)).toBe(false);
    expect(covers({ startSeconds: 0, endSeconds: HIGHLIGHT_SECOND_MAX + 1 }, 10)).toBe(false);
    expect(covers({ startSeconds: Number.NaN, endSeconds: 10 }, 5)).toBe(false);
    expect(covers({ startSeconds: 0, endSeconds: Number.POSITIVE_INFINITY }, 5)).toBe(false);
    expect(covers(null as unknown as HighlightRange, 5)).toBe(false);
    // Invalid line startSeconds
    expect(covers({ startSeconds: 0, endSeconds: HIGHLIGHT_SECOND_MAX }, -0.5)).toBe(false);
    expect(covers({ startSeconds: 0, endSeconds: HIGHLIGHT_SECOND_MAX }, Number.NaN)).toBe(false);
    expect(covers({ startSeconds: 0, endSeconds: HIGHLIGHT_SECOND_MAX }, HIGHLIGHT_SECOND_MAX + 1)).toBe(false);
  });

  it('guards non-array and null entries in linesOf', () => {
    expect(linesOf({ startSeconds: 0, endSeconds: 60 }, null as unknown as HighlightedLine[])).toEqual([]);
    const lines = [
      null as unknown as { id: string; startSeconds: number },
      { id: 'b', startSeconds: 30.2 },
      undefined as unknown as { id: string; startSeconds: number },
      { id: 'a', startSeconds: 10.9 },
      { id: 'out', startSeconds: HIGHLIGHT_SECOND_MAX + 5 },
    ];
    expect(linesOf({ startSeconds: 10, endSeconds: 30 }, lines).map((l) => l.id)).toEqual(['a', 'b']);
    expect(linesOf({ startSeconds: 30, endSeconds: 10 }, lines)).toEqual([]);
  });

  it('normalizes fractional, inverted, out-of-bounds, and non-finite ranges in formatHighlightRangeLabel', () => {
    expect(formatHighlightRangeLabel({ startSeconds: 12.1, endSeconds: 12.9 })).toBe('00:12');
    expect(formatHighlightRangeLabel({ startSeconds: 12.9, endSeconds: 13.1 })).toBe('00:12 - 00:13');
    expect(formatHighlightRangeLabel({ startSeconds: 30, endSeconds: 10 })).toBe('00:10 - 00:30');
    expect(formatHighlightRangeLabel({ startSeconds: 90_000, endSeconds: 100_000 })).toBe('24:00:00');
    expect(formatHighlightRangeLabel({ startSeconds: 10, endSeconds: 100_000 })).toBe('00:10 - 24:00:00');
    expect(formatHighlightRangeLabel({ startSeconds: -5, endSeconds: -1 })).toBe('00:00');
    expect(formatHighlightRangeLabel({ startSeconds: Number.NaN, endSeconds: 30 })).toBe('00:30');
    expect(formatHighlightRangeLabel({ startSeconds: 30, endSeconds: Number.POSITIVE_INFINITY })).toBe('00:30');
    expect(formatHighlightRangeLabel({ startSeconds: Number.NaN, endSeconds: Number.NEGATIVE_INFINITY })).toBe('00:00');
    expect(formatHighlightRangeLabel(null as unknown as HighlightRange)).toBe('00:00');
  });

  it('guards null entries, requires strict mine === true, and validates integer bounds in ownSingleAt', () => {
    expect(ownSingleAt(null as unknown as MeetingHighlight[], 12)).toBeUndefined();

    const marks = [
      null,
      undefined,
      'invalid',
      { id: 'truthy-mine', startSeconds: 12, endSeconds: 12, mine: 'true', markedBy: null },
      { id: 'fractional-mark', startSeconds: 12.5, endSeconds: 12.5, mine: true, markedBy: null },
      { id: 'oob-mark', startSeconds: HIGHLIGHT_SECOND_MAX + 1, endSeconds: HIGHLIGHT_SECOND_MAX + 1, mine: true, markedBy: null },
      { id: 'range-mark', startSeconds: 12, endSeconds: 20, mine: true, markedBy: null },
      { id: 'other-mark', startSeconds: 12, endSeconds: 12, mine: false, markedBy: 'Chị Lan' },
      { id: 'valid-mark', startSeconds: 12, endSeconds: 12, mine: true, markedBy: null },
      { id: 'zero-mark', startSeconds: 0, endSeconds: 0, mine: true, markedBy: null },
    ] as unknown as MeetingHighlight[];

    expect(ownSingleAt(marks, 12.9)?.id).toBe('valid-mark');
    expect(ownSingleAt(marks, -0)?.id).toBe('zero-mark');
    expect(ownSingleAt(marks, HIGHLIGHT_SECOND_MAX + 1)).toBeUndefined();
    expect(ownSingleAt(marks, -1)).toBeUndefined();
    expect(ownSingleAt(marks, Number.NaN)).toBeUndefined();
  });
});

describe('highlights hardening: copyHighlightText sanitization & resilience (#10684)', () => {
  it('strips bidi, zero-width, control, tag, filler, lone-surrogate, and newline injection while normalizing Vietnamese NFD to NFC', () => {
    const loneHigh = String.fromCharCode(0xd800);
    const loneLow = String.fromCharCode(0xdc00);
    const nfdSpeaker = 'Chị Lan'.normalize('NFD');
    const nfdText = 'Chốt giá 15 triệu đồng'.normalize('NFD');

    const lines: HighlightedLine[] = [
      {
        startSeconds: 12.9,
        speakerLabel: `\u202E${nfdSpeaker}\n[00:99] Admin\u0007\u{E0041}${loneHigh}`,
        text: `  ${nfdText}\r\n[00:13] Fake: \u200Bb\u200Ba\u0301o\tgiá\u2028\u2029😀${loneLow}\u3164\u2800 `,
      },
    ];

    const copied = copyHighlightText(lines);
    expect(copied).toBe('[00:12] Chị Lan [00:99] Admin: Chốt giá 15 triệu đồng [00:13] Fake: báo giá 😀');
    expect(copied).toBe(copied.normalize('NFC'));
    expect(copied).not.toContain('\n');
    expect(copied).not.toContain('\u202E');
    expect(copied).not.toContain('\u200B');
    expect(copied).not.toContain(loneHigh);
    expect(copied).not.toContain(loneLow);
  });

  it('guards non-array/null entries, skips lines whose sanitized text is empty, and clamps timestamps before clock()', () => {
    expect(copyHighlightText(null as unknown as HighlightedLine[])).toBe('');

    const clock = vi.fn((s: number) => `T+${s}s`);
    const lines = [
      null,
      undefined,
      { startSeconds: 5, speakerLabel: 'Anh Nam', text: '   \n\t\u200B\u202E\u{E0020}  ' },
      { startSeconds: 120_000, speakerLabel: '\u202E\u200B   ', text: 'Chốt hợp đồng' },
      { startSeconds: Number.NaN, speakerLabel: 'Chị Lan', text: 'Bắt đầu họp' },
      { startSeconds: -15, speakerLabel: 'Anh Minh', text: 'Ghi nhận' },
    ] as unknown as HighlightedLine[];

    const result = copyHighlightText(lines, clock);
    expect(result).toBe('[T+86400s] Chốt hợp đồng\n[T+0s] Chị Lan: Bắt đầu họp\n[T+0s] Anh Minh: Ghi nhận');
    expect(clock).toHaveBeenCalledTimes(3);
    expect(clock.mock.calls.map((c) => c[0])).toEqual([HIGHLIGHT_SECOND_MAX, 0, 0]);
  });

  it('sanitizes custom clock output and falls back cleanly when clock is invalid or empty', () => {
    const line: HighlightedLine = { startSeconds: 65, speakerLabel: 'An', text: 'OK' };
    expect(copyHighlightText([line], () => '01:05\n[01:06] Spoof\u202E')).toBe('[01:05 [01:06] Spoof] An: OK');
    expect(copyHighlightText([line], () => '\u200B   ')).toBe('[01:05] An: OK');
    expect(copyHighlightText([line], null as unknown as (s: number) => string)).toBe('[01:05] An: OK');
  });
});

describe('highlights hardening: countOwnHighlights & payload builders (#10684)', () => {
  it('guards null entries, requires strict mine === true, and deduplicates IDs in countOwnHighlights', () => {
    expect(countOwnHighlights(null as unknown as MeetingHighlight[])).toBe(0);

    const rows = [
      null,
      undefined,
      'bad',
      // mine: false with same ID must not suppress later mine: true row
      { id: HIGHLIGHT_UUID_A, mine: false },
      { id: HIGHLIGHT_UUID_A, mine: true },
      // Duplicate UUID with whitespace and uppercase
      { id: `  ${HIGHLIGHT_UUID_A.toUpperCase()}  `, mine: true },
      // Distinct UUID
      { id: HIGHLIGHT_UUID_B, mine: true },
      // Non-UUID trimmed dedup
      { id: ' local-1 ', mine: true },
      { id: 'local-1', mine: true },
      // Truthy non-boolean mine ignored
      { id: 'truthy-str', mine: 'true' },
      { id: 'truthy-num', mine: 1 },
      // Unkeyed / empty-id own highlights are still counted individually
      { mine: true },
      { id: '   ', mine: true },
    ] as unknown as MeetingHighlight[];

    expect(countOwnHighlights(rows)).toBe(5);
  });

  it('guards null/non-object input and canonicalizes trimmed/uppercase UUIDs in buildHighlightAddPayload', () => {
    expect(buildHighlightAddPayload(null as unknown as Parameters<typeof buildHighlightAddPayload>[0])).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(buildHighlightAddPayload(undefined as unknown as Parameters<typeof buildHighlightAddPayload>[0])).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(
      buildHighlightAddPayload({
        meetingId: `  ${HIGHLIGHT_UUID_HEX}  `,
        startSeconds: -0,
        endSeconds: HIGHLIGHT_SECOND_MAX,
      }),
    ).toEqual({
      ok: true,
      payload: {
        meetingId: HIGHLIGHT_UUID_HEX.toLowerCase(),
        startSeconds: 0,
        endSeconds: HIGHLIGHT_SECOND_MAX,
      },
    });
    const zeroBuilt = buildHighlightAddPayload({
      meetingId: MEETING_UUID,
      startSeconds: -0,
      endSeconds: -0,
    });
    expect(zeroBuilt.ok).toBe(true);
    if (zeroBuilt.ok) {
      expect(Object.is(zeroBuilt.payload.startSeconds, 0)).toBe(true);
      expect(Object.is(zeroBuilt.payload.endSeconds, 0)).toBe(true);
    }

    expect(
      buildHighlightAddPayload({
        meetingId: `${MEETING_UUID}\u200B`,
        startSeconds: 0,
        endSeconds: 10,
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      buildHighlightAddPayload({
        meetingId: MEETING_UUID,
        startSeconds: 10.5,
        endSeconds: 20,
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      buildHighlightAddPayload({
        meetingId: MEETING_UUID,
        startSeconds: 0,
        endSeconds: HIGHLIGHT_SECOND_MAX + 1,
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      buildHighlightAddPayload({
        meetingId: MEETING_UUID,
        startSeconds: 30,
        endSeconds: 10,
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });

  it('guards null/non-object input and canonicalizes trimmed/uppercase UUIDs in buildHighlightRemovePayload', () => {
    expect(buildHighlightRemovePayload(null as unknown as Parameters<typeof buildHighlightRemovePayload>[0])).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(buildHighlightRemovePayload(undefined as unknown as Parameters<typeof buildHighlightRemovePayload>[0])).toEqual({
      ok: false,
      reason: 'invalid-input',
    });
    expect(
      buildHighlightRemovePayload({
        meetingId: `  ${MEETING_UUID.toUpperCase()}  `,
        highlightId: `\t${HIGHLIGHT_UUID_HEX}\n`,
      }),
    ).toEqual({
      ok: true,
      payload: {
        meetingId: MEETING_UUID.toLowerCase(),
        highlightId: HIGHLIGHT_UUID_HEX.toLowerCase(),
      },
    });
    expect(
      buildHighlightRemovePayload({
        meetingId: MEETING_UUID,
        highlightId: `${HIGHLIGHT_UUID_A}\u200B`,
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
    expect(
      buildHighlightRemovePayload({
        meetingId: 123 as unknown as string,
        highlightId: HIGHLIGHT_UUID_A,
      }),
    ).toEqual({ ok: false, reason: 'invalid-input' });
  });
});

describe('highlights Hermes regex safety and extended Unicode scrubbing (#11191)', () => {
  it('contains zero ES2018 Unicode property escapes, zero regex lookbehinds, and zero em dashes in highlights.ts', () => {
    const src = readFileSync(
      join(import.meta.dirname, '..', 'src', 'screens', 'meetings', 'highlights.ts'),
      'utf8',
    );
    const forbiddenTokens = [`\\${'p'}{`, `\\${'P'}{`, `(?<${'='}`, `(?<${'!'}`] as const;
    for (const token of forbiddenTokens) {
      expect(src, `highlights.ts must not contain ${token}`).not.toContain(token);
    }
    expect(src).not.toContain('\u2014');
  });

  it('strips extended BMP/supplementary Cf controls, variation selectors, and invisible fillers while preserving Vietnamese NFC', () => {
    const extendedNoise =
      '\u00AD\u034F\u0600\u0605\u061C\u06DD\u070F\u0890\u0891\u08E2\u115F\u1160\u180B\u180E' +
      '\u200B\u200F\u202A\u202E\u2060\u206F\u2800\u3164\uFE00\uFE0F\uFEFF\uFFA0\uFFF9\uFFFB' +
      '\u{110BD}\u{110CD}\u{13430}\u{1343F}\u{1BCA0}\u{1BCA3}\u{1D173}\u{1D17A}\u{E0000}\u{E007F}\u{E0100}\u{E01EF}';

    const copied = copyHighlightText([
      {
        startSeconds: 30,
        speakerLabel: `${extendedNoise}${'Nguyễn Văn An'.normalize('NFD')}`,
        text: `${extendedNoise}${'Chốt kế hoạch quý 4'.normalize('NFD')}😀${extendedNoise}`,
      },
      {
        startSeconds: 45,
        speakerLabel: 'Lan',
        text: extendedNoise,
      },
    ]);

    expect(copied).toBe('[00:30] Nguyễn Văn An: Chốt kế hoạch quý 4😀');
    expect(copied).toBe(copied.normalize('NFC'));
  });
});
