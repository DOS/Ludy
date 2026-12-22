// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regressions for meeting-next.ts (#11526):
// Hermes-safe word/combining-mark checks, invisible-char paperwork hygiene and runtime safety in nextMeetingWordIn,
// Gregorian today validation and safe item iteration in nextMeetingCandidates,
// finite/runtime bounds and deterministic tie-breaking in nextMeetingFreeRange/nextMeetingFreeDays/nextMeetingDefaults,
// and invisible-char/NFC/surrogate/combining-mark hygiene in nextMeetingTitle.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKING_HOURS,
  NEXT_MEETING_FREE_DAYS_AHEAD,
  NEXT_MEETING_STEP,
  NEXT_MEETING_TIME_ZONE,
  NEXT_MEETING_TITLE_FIXED,
  nextMeetingCandidates,
  nextMeetingDefaults,
  nextMeetingFreeDays,
  nextMeetingFreeRange,
  nextMeetingTitle,
  nextMeetingWordIn,
  zonedInstant,
  type Interval,
  type NextMeetingItem,
  type WorkingHours,
} from '../src/index.ts';

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= value.length) return true;
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function isCombiningMarkEnd(value: string): boolean {
  if (value.length === 0) return false;
  const last = value.charCodeAt(value.length - 1);
  return (
    (last >= 0x0300 && last <= 0x036f) ||
    (last >= 0x1ab0 && last <= 0x1aff) ||
    (last >= 0x1dc0 && last <= 0x1dff) ||
    (last >= 0x20d0 && last <= 0x20ff) ||
    (last >= 0xfe00 && last <= 0xfe0f) ||
    (last >= 0xfe20 && last <= 0xfe2f)
  );
}

describe('meeting-next.ts Hermes regex safety (#11526)', () => {
  it('contains zero Hermes-forbidden regex constructs', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(resolve(here, '../src/meeting-next.ts'), 'utf8');
    const forbidden = ['\\' + 'p{', '\\' + 'P{', '(?' + '<=', '(?' + '<!'];
    for (const token of forbidden) {
      expect(source.includes(token), `forbidden token ${token}`).toBe(false);
    }
  });
});

describe('nextMeetingWordIn hardening (#11526)', () => {
  it('returns false safely on non-string runtime inputs', () => {
    for (const bad of [null, undefined, 0, 123, true, {}, [], Symbol('hop')]) {
      expect(nextMeetingWordIn(bad as unknown as string)).toBe(false);
    }
  });

  it('rejects paperwork even when obfuscated with invisible, BiDi, control, or lone-surrogate characters', () => {
    for (const text of [
      'Gửi biên\u200B bản họp',
      'Gửi bi\u200Bên bản họp',
      'Gửi biên\u202E bản họp lại',
      'Gửi biên\u3164 bản\u2800 họp',
      'Gửi biên\u0007 bản họp',
      'Gửi biên\u009f bản họp',
      'Gửi biên\ud800 bản họp',
      'Gửi biên\udc00 bản họp',
      'Chuẩn\u200B bị họp lại với khách',
      'Send min\u200Butes for meeting',
      'Pre\u202Epare meeting notes',
      'Gửi bie\u0302\u200Bn ba\u0309n họp',
    ]) {
      expect(nextMeetingWordIn(text), text).toBe(false);
    }
  });

  it('preserves Hermes-safe dot-below and giao ban boundary semantics (#7564, #7585)', () => {
    expect(nextMeetingWordIn('Ho\u0323p lại')).toBe(true);
    expect(nextMeetingWordIn('HO\u0323P LẠI')).toBe(true);
    expect(nextMeetingWordIn('Ho\u200B\u0323p lại')).toBe(true);
    expect(nextMeetingWordIn('họp_nhóm')).toBe(true);
    expect(nextMeetingWordIn('họp2')).toBe(false);
    expect(nextMeetingWordIn('2họp')).toBe(false);
    expect(nextMeetingWordIn('đhọp')).toBe(false);
    expect(nextMeetingWordIn('họpđ')).toBe(false);
    expect(nextMeetingWordIn('họp\u0309')).toBe(false);

    expect(nextMeetingWordIn('Giao ban')).toBe(true);
    expect(nextMeetingWordIn('giao-ban tuần')).toBe(true);
    expect(nextMeetingWordIn('giao_ban')).toBe(true);
    expect(nextMeetingWordIn('Giao ban\u0309')).toBe(false);
    expect(nextMeetingWordIn('Giao ban\u0309 tuần sau')).toBe(false);
    expect(nextMeetingWordIn('Giao ban\u0309\u0323 sáng')).toBe(false);
    expect(nextMeetingWordIn('Giao\u0309 ban tuần sau')).toBe(false);
    expect(nextMeetingWordIn('Giao ba\u0309n vẽ')).toBe(false);
    expect(nextMeetingWordIn('Giao ba\u0300n ghế')).toBe(false);
    expect(nextMeetingWordIn('Giao ba\u0301n hàng')).toBe(false);
    expect(nextMeetingWordIn('Giao ban2')).toBe(false);
    expect(nextMeetingWordIn('1giao ban')).toBe(false);
    expect(nextMeetingWordIn('Giao ban sáng nay, ghi chu\u0309')).toBe(true);
  });

  it('returns false on invisible-only or lone-surrogate-only strings and keeps unaccented hop phrases working', () => {
    expect(nextMeetingWordIn('\u200B\u202E\u3164\u2800\u0000\u007f\ud800')).toBe(false);
    expect(nextMeetingWordIn('hop\u200B lai voi khach')).toBe(true);
    expect(nextMeetingWordIn('phu\u200B hop voi ngan sach')).toBe(false);
  });
});

describe('nextMeetingCandidates hardening (#11526)', () => {
  const validItem: NextMeetingItem = { title: 'Họp lại với khách A', when: '', whenDate: '2026-03-05' };

  it('rejects impossible Gregorian today values and non-string today', () => {
    for (const badToday of ['2026-02-31', '2026-02-29', '2026-04-31', '0000-01-01', '', 'not-a-date', null, undefined, 20260301]) {
      expect(nextMeetingCandidates([validItem], badToday as unknown as string), String(badToday)).toEqual([]);
    }
    // Leap day 2024-02-29 is valid.
    expect(nextMeetingCandidates([{ title: 'Họp lại', when: '', whenDate: '2024-03-01' }], '2024-02-29')).toEqual([
      { day: '2024-03-01', itemTitle: 'Họp lại' },
    ]);
  });

  it('safely returns [] on non-array items and skips malformed or throwing-getter item fields', () => {
    for (const badItems of [null, undefined, {}, 'items', 42]) {
      expect(nextMeetingCandidates(badItems as unknown as readonly NextMeetingItem[], '2026-03-01')).toEqual([]);
    }

    const throwingWhenDate = Object.defineProperty({ title: 'Họp lại', when: '' }, 'whenDate', {
      enumerable: true,
      get() {
        throw new Error('boom:whenDate');
      },
    });
    const throwingTitle = Object.defineProperty({ when: 'họp lại', whenDate: '2026-03-06' }, 'title', {
      enumerable: true,
      get() {
        throw new Error('boom:title');
      },
    });
    const throwingWhen = Object.defineProperty({ title: 'Chuẩn bị báo cáo', whenDate: '2026-03-07' }, 'when', {
      enumerable: true,
      get() {
        throw new Error('boom:when');
      },
    });
    const nonStringTitle = { title: 123, when: 'họp lại', whenDate: '2026-03-08' };
    const impossibleDay = { title: 'Họp lại', when: '', whenDate: '2026-02-31' };
    const good: NextMeetingItem = { title: 'Họp lại với khách B', when: '', whenDate: '2026-03-09' };

    const itemsWithThrowingIndex = new Proxy([null, undefined, 'bad', throwingWhenDate, throwingTitle, throwingWhen, nonStringTitle, impossibleDay, good], {
      get(target, prop, receiver) {
        if (prop === '1') throw new Error('boom:index1');
        return Reflect.get(target, prop, receiver);
      },
    });

    expect(nextMeetingCandidates(itemsWithThrowingIndex as unknown as readonly NextMeetingItem[], '2026-03-01')).toEqual([
      { day: '2026-03-09', itemTitle: 'Họp lại với khách B' },
    ]);
  });
});

describe('nextMeetingFreeRange, nextMeetingFreeDays, and nextMeetingDefaults hardening (#11526)', () => {
  const vn = (day: string, minute: number): number => zonedInstant(NEXT_MEETING_TIME_ZONE, day, minute);
  const monday = vn('2026-12-07', 10 * 60);
  const base = { hours: DEFAULT_WORKING_HOURS, busy: [] as readonly Interval[], now: monday, lengthMinutes: 60, preferredStartMinute: 9 * 60 };

  it('guards nextMeetingFreeRange against NaN, Infinity, non-number, and out-of-range timestamps', () => {
    const preYear100 = new Date(0);
    preYear100.setUTCFullYear(50, 0, 1);
    for (const badNow of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      8.64e15,
      -8.64e15,
      Number.MAX_SAFE_INTEGER,
      -Number.MAX_SAFE_INTEGER,
      preYear100.getTime(),
      Date.UTC(9999, 11, 20),
      '2026-12-07',
      null,
      undefined,
    ]) {
      const range = nextMeetingFreeRange(badNow as unknown as number);
      expect(Number.isFinite(range.from)).toBe(true);
      expect(Number.isFinite(range.to)).toBe(true);
      expect(range.from).toBe(0);
      expect(range.to).toBe(0);
    }
  });

  it('guards nextMeetingFreeDays against malformed input, invalid lengthMinutes, non-finite preferredStartMinute, and bad max', () => {
    for (const badInput of [null, undefined, 'bad', 123, []]) {
      expect(nextMeetingFreeDays(badInput as unknown as Parameters<typeof nextMeetingFreeDays>[0])).toEqual([]);
    }

    const throwingInput = Object.defineProperty({ ...base }, 'now', {
      enumerable: true,
      get() {
        throw new Error('boom:now');
      },
    });
    expect(nextMeetingFreeDays(throwingInput as unknown as Parameters<typeof nextMeetingFreeDays>[0])).toEqual([]);

    for (const badLength of [0, -30, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 24 * 60 + 1, '60' as unknown as number]) {
      expect(nextMeetingFreeDays({ ...base, lengthMinutes: badLength })).toEqual([]);
    }

    for (const badPreferred of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '540' as unknown as number]) {
      expect(nextMeetingFreeDays({ ...base, preferredStartMinute: badPreferred })).toEqual([]);
    }

    for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -0, 0, 0.5, '3' as unknown as number]) {
      expect(nextMeetingFreeDays(base, badMax)).toEqual([]);
    }

    // Fractional positive max floors to integer count.
    expect(nextMeetingFreeDays(base, 1.9)).toHaveLength(1);
    expect(nextMeetingFreeDays(base, 2.7)).toHaveLength(2);

    // Invalid timeZone, malformed hours, or malformed busy fail closed without throwing.
    expect(nextMeetingFreeDays({ ...base, now: Number.NaN })).toEqual([]);
    expect(nextMeetingFreeDays({ ...base, hours: { timeZone: 'Not/A_Zone', windows: DEFAULT_WORKING_HOURS.windows } })).toEqual([]);
    expect(nextMeetingFreeDays({ ...base, hours: null as unknown as WorkingHours })).toEqual([]);
    expect(nextMeetingFreeDays({ ...base, busy: null as unknown as Interval[] })).toEqual([]);
    expect(nextMeetingFreeDays({ ...base, busy: [{ start: Number.NaN, end: monday }] })).toEqual([]);
    expect(nextMeetingFreeDays({ ...base, busy: [null as unknown as Interval] })).toEqual([]);
  });

  it('breaks equal-distance slot ties strictly in favor of the earlier startMinute', () => {
    // Busy 10:00..11:00 with preferred 10:00 (600) and length 60m:
    // 09:00..10:00 (540, distance 60) and 11:00..12:00 (660, distance 60) tie -> must pick 540.
    const busy = [{ start: vn('2026-12-08', 10 * 60), end: vn('2026-12-08', 11 * 60) }];
    const result = nextMeetingFreeDays({ ...base, busy, preferredStartMinute: 10 * 60 }, 1);
    expect(result).toEqual([{ day: '2026-12-08', startMinute: 9 * 60 }]);

    // Even when working windows are supplied in descending order, earlier slot wins the tie.
    const reversedHours: WorkingHours = {
      timeZone: NEXT_MEETING_TIME_ZONE,
      windows: [
        { weekday: 2, start: 11 * 60, end: 12 * 60 },
        { weekday: 2, start: 9 * 60, end: 10 * 60 },
      ],
    };
    const reversedResult = nextMeetingFreeDays({ ...base, hours: reversedHours, preferredStartMinute: 10 * 60 }, 1);
    expect(reversedResult).toEqual([{ day: '2026-12-08', startMinute: 9 * 60 }]);

    // Range limit stays intact for valid inputs.
    expect(nextMeetingFreeDays(base, NEXT_MEETING_FREE_DAYS_AHEAD).length).toBeGreaterThan(0);
  });

  it('guards nextMeetingDefaults against non-Date, overflowed Date, NaN/Infinity, and -0', () => {
    // Non-Date runtime inputs fall back to 09:00 without throwing.
    for (const badDate of ['2026-12-03T02:03:00Z', 1796263380000, {}, [], undefined, null]) {
      expect(nextMeetingDefaults(badDate as unknown as Date | null, null)).toEqual({ startMinute: 540, lengthMinutes: 60 });
    }

    // Valid Date near JS Date max where +7h overflows must fall back cleanly instead of producing NaN.
    const nearMaxDate = new Date(8_640_000_000_000_000);
    expect(nextMeetingDefaults(nearMaxDate, null)).toEqual({ startMinute: 540, lengthMinutes: 60 });

    // Midnight in Vietnam (17:00 UTC) produces exact +0 (never -0) and stays within [0, 24*60 - NEXT_MEETING_STEP].
    const midnightVn = nextMeetingDefaults(new Date('2026-12-03T17:00:00.000Z'), 0);
    expect(Object.is(midnightVn.startMinute, 0)).toBe(true);
    expect(midnightVn.lengthMinutes).toBe(60);

    // 16:59 UTC = 23:59 VN -> clamped to 24 * 60 - NEXT_MEETING_STEP (1435).
    const lateVn = nextMeetingDefaults(new Date('2026-12-03T16:59:00.000Z'), Number.POSITIVE_INFINITY);
    expect(lateVn).toEqual({ startMinute: 24 * 60 - NEXT_MEETING_STEP, lengthMinutes: 60 });

    // Negative/NaN/non-number lengthSeconds fall back to 60; huge finite lengthSeconds clamps to 120.
    expect(nextMeetingDefaults(null, -600)).toEqual({ startMinute: 540, lengthMinutes: 60 });
    expect(nextMeetingDefaults(null, Number.NEGATIVE_INFINITY)).toEqual({ startMinute: 540, lengthMinutes: 60 });
    expect(nextMeetingDefaults(null, '3600' as unknown as number)).toEqual({ startMinute: 540, lengthMinutes: 60 });
    expect(nextMeetingDefaults(null, Number.MAX_VALUE)).toEqual({ startMinute: 540, lengthMinutes: 120 });
  });
});

describe('nextMeetingTitle hardening (#11526)', () => {
  it('strips C0/C1 controls, BiDi overrides, zero-width chars, invisible fillers, and lone surrogates, and normalizes NFC', () => {
    const dirty = '\u202E\u200BHo\u0323p\u0007 \u3164giao\u2800 ban\u009F\ud800 tuần\n mới\udc00';
    const title = nextMeetingTitle({ visibility: 'org', language: 'vi', title: dirty });
    expect(title).toBe('Họp tiếp: Họp giao ban tuần mới');
    expect(title).toBe(title.normalize('NFC'));
    expect(hasLoneSurrogate(title)).toBe(false);
  });

  it('returns NEXT_MEETING_TITLE_FIXED on invisible-only or malformed inputs', () => {
    for (const invisible of [
      '\u200B\u200C\u200D\u202E\u3164\u2800\u0000\u0007\u007f\u009f\ufeff',
      '\udc00\ud800',
      '\ud800',
      '\udc00',
      '\u{e0001}\u{e007f}',
      '   \t\r\n  ',
    ]) {
      expect(nextMeetingTitle({ visibility: 'org', language: 'vi', title: invisible }), JSON.stringify(invisible)).toBe(NEXT_MEETING_TITLE_FIXED.vi);
      expect(nextMeetingTitle({ visibility: 'org', language: 'en', title: invisible }), JSON.stringify(invisible)).toBe(NEXT_MEETING_TITLE_FIXED.en);
    }
    expect(nextMeetingTitle(null as unknown as { visibility: string; language: string; title: string })).toBe(NEXT_MEETING_TITLE_FIXED.vi);
    expect(nextMeetingTitle({ visibility: 'org', language: 'en', title: 123 as unknown as string })).toBe(NEXT_MEETING_TITLE_FIXED.en);

    const throwingTitle = Object.defineProperty({ visibility: 'org', language: 'en' }, 'title', {
      enumerable: true,
      get() {
        throw new Error('boom:title');
      },
    });
    expect(nextMeetingTitle(throwingTitle as unknown as { visibility: string; language: string; title: string })).toBe(NEXT_MEETING_TITLE_FIXED.en);
  });

  it('backs off surrogate pairs and combining marks when slicing at TITLE_MAX', () => {
    // Prefix 'Họp tiếp: ' is 10 UTF-16 units -> budget for title is 190 units.
    const splitSurrogate = nextMeetingTitle({ visibility: 'org', language: 'vi', title: `${'a'.repeat(189)}\u{1f600}tail` });
    expect(splitSurrogate.length).toBeLessThanOrEqual(200);
    expect(hasLoneSurrogate(splitSurrogate)).toBe(false);
    expect(splitSurrogate).toBe(`Họp tiếp: ${'a'.repeat(189)}`);

    // Uncomposable combining mark right across TITLE_MAX (base 'n' at unit 189, mark '\u0309' at unit 190).
    const splitCombining = nextMeetingTitle({ visibility: 'org', language: 'vi', title: `${'a'.repeat(189)}n\u0309tail` });
    expect(splitCombining.length).toBeLessThanOrEqual(200);
    expect(isCombiningMarkEnd(splitCombining)).toBe(false);
    expect(splitCombining).toBe(`Họp tiếp: ${'a'.repeat(189)}`);

    // Stacked combining marks that stay uncomposed under NFC across TITLE_MAX ('n' at 188, '\u0309' at 189, '\u0309' at 190).
    const stackedCombining = nextMeetingTitle({ visibility: 'org', language: 'vi', title: `${'a'.repeat(188)}n\u0309\u0309tail` });
    expect(stackedCombining.length).toBeLessThanOrEqual(200);
    expect(isCombiningMarkEnd(stackedCombining)).toBe(false);
    expect(stackedCombining).toBe(`Họp tiếp: ${'a'.repeat(188)}`);

    // Complete cluster fitting cleanly before TITLE_MAX ('n' at 188, '\u0309' at 189, 'tail' at 190) stays intact.
    const intactCluster = nextMeetingTitle({ visibility: 'org', language: 'vi', title: `${'a'.repeat(188)}n\u0309tail` });
    expect(intactCluster.length).toBeLessThanOrEqual(200);
    expect(intactCluster).toBe(`Họp tiếp: ${'a'.repeat(188)}n\u0309`);

    // Joined emoji via ZWJ stays intact in calendar titles and is never split across TITLE_MAX.
    const joinedEmoji = nextMeetingTitle({ visibility: 'org', language: 'vi', title: 'Họp nhóm \u{1f468}\u200d\u{1f469}\u200d\u{1f467}' });
    expect(joinedEmoji).toBe('Họp tiếp: Họp nhóm \u{1f468}\u200d\u{1f469}\u200d\u{1f467}');
    const splitZwjEmoji = nextMeetingTitle({ visibility: 'org', language: 'vi', title: `${'a'.repeat(188)}\u{1f468}\u200d\u{1f469}tail` });
    expect(splitZwjEmoji.length).toBeLessThanOrEqual(200);
    expect(splitZwjEmoji).toBe(`Họp tiếp: ${'a'.repeat(188)}`);

    // Combining-marks-only long string backs off completely and falls back cleanly without dangling prefix colon.
    const marksOnly = nextMeetingTitle({ visibility: 'org', language: 'vi', title: '\u0301'.repeat(250) });
    expect(marksOnly).toBe(NEXT_MEETING_TITLE_FIXED.vi);
  });
});
