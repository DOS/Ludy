// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regressions for meeting-templates.ts, meeting-tracker-alerts.ts, and meeting-agenda.ts (#11655):
// Hermes-safe regexes, prototype safety, CRLF/CR/Unicode line breaks, NFD Vietnamese and invisible/BiDi/VS heading normalization,
// lossless escape round-tripping, strict tracker-alert encoding/parsing bounds, safe join URL guards, and fail-closed overlap windows.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AGENDA_OVERLAP_MINUTES,
  TRACKER_ALERT_TERMS_MAX,
  encodeTrackerAlertTerms,
  joinServiceFromUrl,
  meetingOverlapWindow,
  parseTrackerAlertTerms,
  safeJoinUrl,
  sectionsToText,
  templateSections,
  textToSections,
  type MeetingSummaryTemplate,
  type SectionEntry,
  type TemplateSection,
  type TrackerAlertTerm,
} from '../src/index.ts';

const UUID_1 = '11111111-aaaa-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';
const UUID_5 = '55555555-5555-4555-8555-555555555555';
const UUID_6 = '66666666-6666-4666-8666-666666666666';

describe('Hermes regex safety and zero em dashes (#11655)', () => {
  it('contains zero Hermes-incompatible regex tokens and zero em dashes across all three contract files', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const files = ['../src/meeting-templates.ts', '../src/meeting-tracker-alerts.ts', '../src/meeting-agenda.ts'];
    const forbidden = ['\\' + 'p{', '\\' + 'P{', '(?' + '<=', '(?' + '<!', '\u2014'];
    for (const rel of files) {
      const source = readFileSync(resolve(here, rel), 'utf8');
      for (const token of forbidden) {
        expect(source.includes(token), `${rel} contains forbidden token ${token}`).toBe(false);
      }
    }
  });
});

describe('meeting-templates.ts prototype safety, line-break/NFD normalization, and escape round-trip (#11655)', () => {
  it('blocks prototype property lookup and non-string template codes in templateSections', () => {
    for (const bad of ['toString', 'constructor', 'valueOf', '__proto__', 'hasOwnProperty', 'unknown', null, undefined, 123, {}]) {
      expect(templateSections(bad as unknown as MeetingSummaryTemplate)).toEqual([]);
      expect(sectionsToText(bad as unknown as MeetingSummaryTemplate, [{ key: 'progress', text: 'x' }])).toBe('');
      expect(textToSections(bad as unknown as MeetingSummaryTemplate, 'Kết quả công việc kỳ trước\nx')).toBeNull();
    }
  });

  it('defensively snapshots custom copy entries, ignoring non-objects, throwing getters, and blank or multiline keys/titles', () => {
    const throwingKey = Object.defineProperty({}, 'key', {
      enumerable: true,
      get() {
        throw new Error('boom key');
      },
    });
    const throwingTitle = Object.defineProperty({ key: 's_bad' }, 'title', {
      enumerable: true,
      get() {
        throw new Error('boom title');
      },
    });
    const throwingHint = Object.defineProperty({ key: 's_bad_hint', title: 'Valid' }, 'hint', {
      enumerable: true,
      get() {
        throw new Error('boom hint');
      },
    });
    const mutable: TemplateSection = { key: 's1', title: '  Mục một  ', hint: 'Gợi ý' };
    const sparse: unknown[] = [];
    sparse[1] = { key: 's2', title: 'Mục hai' };
    const copy: unknown[] = [
      null,
      undefined,
      'string',
      42,
      throwingKey,
      throwingTitle,
      throwingHint,
      { key: '   ', title: 'Blank key', hint: '' },
      { key: 's_blank_title', title: '   ', hint: '' },
      { key: 's_invis_title', title: '\u200b\u202e\ufe0f', hint: '' },
      { key: 's_multiline', title: 'Line 1\nLine 2', hint: '' },
      { key: 's_bad_hint_type', title: 'Valid', hint: 123 },
      mutable,
    ];

    const snapped = templateSections('custom', copy as unknown as TemplateSection[]);
    expect(snapped).toEqual([{ key: 's1', title: 'Mục một', hint: 'Gợi ý' }]);
    expect(templateSections('custom', sparse as unknown as TemplateSection[])).toEqual([{ key: 's2', title: 'Mục hai', hint: '' }]);

    // Mutating caller objects after snapshotting does not alter returned sections.
    mutable.title = 'Changed';
    expect(snapped[0]?.title).toBe('Mục một');

    // Non-array copy returns [].
    expect(templateSections('custom', 'not-an-array' as unknown as TemplateSection[])).toEqual([]);
  });

  it('normalizes CRLF, CR, U+2028, U+2029 line breaks and NFD/invisible/BiDi/VS Vietnamese headings', () => {
    const nfdProgress = 'Kết quả công việc kỳ trước'.normalize('NFD');
    const nfdPlan = 'Kế hoạch kỳ tới'.normalize('NFD');
    const raw =
      `\uFEFF${nfdProgress}\r\n` +
      `Đã xong bước 1.\u2028Tiếp tục bước 2.\r\n\r\n` +
      `\u200b\u202e${nfdPlan}\ufe0f\u{e0100}\r` +
      `Chốt lịch họp.\u2029Báo cáo tuần.`;

    expect(textToSections('briefing', raw)).toEqual([
      { key: 'progress', text: 'Đã xong bước 1.\nTiếp tục bước 2.' },
      { key: 'issues', text: '' },
      { key: 'plan', text: 'Chốt lịch họp.\nBáo cáo tuần.' },
      { key: 'requests', text: '' },
    ]);

    // NFD heading embedded inside section body is escaped and round-trips without splitting.
    const entries: SectionEntry[] = [
      { key: 'progress', text: `Xong việc.\r\n\r\n${nfdPlan}\r\nkhông phải mục mới` },
      { key: 'plan', text: 'Kế hoạch thật.' },
    ];
    const encoded = sectionsToText('briefing', entries);
    expect(textToSections('briefing', encoded)).toEqual([
      { key: 'progress', text: `Xong việc.\n\n${nfdPlan}\nkhông phải mục mới` },
      { key: 'issues', text: '' },
      { key: 'plan', text: 'Kế hoạch thật.' },
      { key: 'requests', text: '' },
    ]);
  });

  it('round-trips literal ESCAPE-prefixed and nested ESCAPE-prefixed heading lines losslessly', () => {
    const entries: SectionEntry[] = [
      {
        key: 'progress',
        text: [
          'Dòng mở đầu',
          '',
          'Kế hoạch kỳ tới',
          '· Kế hoạch kỳ tới',
          '· · Kế hoạch kỳ tới',
          '· Ghi chú bình thường',
          '  Kế hoạch kỳ tới',
        ].join('\n'),
      },
      { key: 'plan', text: '· Kế hoạch kỳ tới' },
    ];
    const encoded = sectionsToText('briefing', entries);
    expect(encoded).toContain('· · Kế hoạch kỳ tới');
    expect(encoded).toContain('· · · Kế hoạch kỳ tới');
    expect(textToSections('briefing', encoded)).toEqual([
      {
        key: 'progress',
        text: [
          'Dòng mở đầu',
          '',
          'Kế hoạch kỳ tới',
          '· Kế hoạch kỳ tới',
          '· · Kế hoạch kỳ tới',
          '· Ghi chú bình thường',
          '  Kế hoạch kỳ tới',
        ].join('\n'),
      },
      { key: 'issues', text: '' },
      { key: 'plan', text: '· Kế hoạch kỳ tới' },
      { key: 'requests', text: '' },
    ]);

    // Custom sections whose titles all start with ESCAPE also round-trip indented and unindented heading lines cleanly.
    const customCopy: TemplateSection[] = [
      { key: 's1', title: '· Mục đầu', hint: '' },
      { key: 's2', title: '· Mục hai', hint: '' },
    ];
    const customEncoded = sectionsToText(
      'custom',
      [
        { key: 's1', text: '· Mục đầu\n· · Mục đầu\n\n  · Mục hai\nNội dung tiếp' },
        { key: 's2', text: 'Mục hai thật' },
      ],
      customCopy,
    );
    expect(textToSections('custom', customEncoded, customCopy)).toEqual([
      { key: 's1', text: '· Mục đầu\n· · Mục đầu\n\n  · Mục hai\nNội dung tiếp' },
      { key: 's2', text: 'Mục hai thật' },
    ]);

    // Leading whitespace or BOM before an ESCAPE-prefixed heading on line 0 trims before escaping so decode never peels it.
    const leadingWsEncoded = sectionsToText('briefing', [{ key: 'progress', text: '  · Kế hoạch kỳ tới\nDòng 2' }]);
    expect(textToSections('briefing', leadingWsEncoded)?.[0]?.text).toBe('· Kế hoạch kỳ tới\nDòng 2');
    const leadingBomEncoded = sectionsToText('briefing', [{ key: 'progress', text: '\ufeff· Kế hoạch kỳ tới' }]);
    expect(textToSections('briefing', leadingBomEncoded)?.[0]?.text).toBe('· Kế hoạch kỳ tới');

    // Exact heading match takes precedence when two custom sections differ only by a variation selector.
    const vsCopy: TemplateSection[] = [
      { key: 's1', title: '☎', hint: '' },
      { key: 's2', title: '☎\ufe0f', hint: '' },
    ];
    const vsEncoded = sectionsToText('custom', [{ key: 's2', text: 'Chỉ mục hai' }], vsCopy);
    expect(textToSections('custom', vsEncoded, vsCopy)).toEqual([
      { key: 's1', text: '' },
      { key: 's2', text: 'Chỉ mục hai' },
    ]);
  });

  it('stays fast on adversarial repeated ESCAPE prefixes and handles non-string/throwing runtime inputs', () => {
    const hostileEscapes = `${'· '.repeat(25_000)}x`;
    const started = performance.now();
    const encoded = sectionsToText('briefing', [{ key: 'progress', text: hostileEscapes }]);
    expect(textToSections('briefing', encoded)?.[0]?.text).toBe(hostileEscapes);
    expect(performance.now() - started).toBeLessThan(500);

    expect(textToSections('briefing', null as unknown as string)).toBeNull();
    expect(textToSections('briefing', 123 as unknown as string)).toBeNull();
    expect(sectionsToText('briefing', null as unknown as SectionEntry[])).toBe('');
    const badEntry = Object.defineProperty({}, 'key', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(sectionsToText('briefing', [badEntry as unknown as SectionEntry, { key: 'plan', text: 'OK' }])).toBe('Kế hoạch kỳ tới\nOK');
  });
});

describe('meeting-tracker-alerts.ts strict encoding and parsing bounds (#11655)', () => {
  it('validates canonical UUIDs, deduplicates keeping first, skips non-finite/non-positive counts, and clamps at 100_000', () => {
    const throwingEntry = Object.defineProperty({}, 'termId', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    const input = [
      null,
      undefined,
      'bad',
      throwingEntry,
      { termId: 'not-a-uuid', count: 5 },
      { termId: UUID_1.toUpperCase(), count: 5 },
      { termId: `${UUID_1},extra`, count: 5 },
      { termId: UUID_1, count: Number.NaN },
      { termId: UUID_1, count: Number.POSITIVE_INFINITY },
      { termId: UUID_1, count: Number.NEGATIVE_INFINITY },
      { termId: UUID_1, count: 0 },
      { termId: UUID_1, count: -3 },
      { termId: UUID_1, count: 0.9 },
      { termId: UUID_1, count: 2.8 },
      { termId: UUID_1, count: 99 },
      { termId: UUID_2, count: 250_000 },
      { termId: UUID_3, count: 1 },
      { termId: UUID_4, count: 4 },
      { termId: UUID_5, count: 5 },
      { termId: UUID_6, count: 6 },
    ];

    const encoded = encodeTrackerAlertTerms(input as unknown as TrackerAlertTerm[]);
    expect(encoded).toEqual({
      terms: `${UUID_1}:2,${UUID_2}:100000,${UUID_3}:1,${UUID_4}:4,${UUID_5}:5`,
    });
    expect(encoded.terms).not.toContain('NaN');
    expect(parseTrackerAlertTerms(encoded)).toEqual([
      { termId: UUID_1, count: 2 },
      { termId: UUID_2, count: 100_000 },
      { termId: UUID_3, count: 1 },
      { termId: UUID_4, count: 4 },
      { termId: UUID_5, count: 5 },
    ]);
    expect(encodeTrackerAlertTerms(null as unknown as TrackerAlertTerm[])).toEqual({ terms: '' });
  });

  it('blocks prototype terms, throwing getters, over-cap payloads, duplicate termIds, and counts > 100_000', () => {
    // Inherited prototype property must not be read.
    const inherited = Object.create({ terms: `${UUID_1}:3` }) as { terms?: unknown };
    expect(parseTrackerAlertTerms(inherited)).toEqual([]);

    // Throwing own getter must return [] cleanly.
    const throwingDetail = Object.defineProperty({}, 'terms', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    }) as { terms?: unknown };
    expect(parseTrackerAlertTerms(throwingDetail)).toEqual([]);

    // Non-object / empty / malformed detail returns [].
    expect(parseTrackerAlertTerms(null)).toEqual([]);
    expect(parseTrackerAlertTerms(undefined)).toEqual([]);
    expect(parseTrackerAlertTerms('str' as unknown as { terms?: unknown })).toEqual([]);
    expect(parseTrackerAlertTerms({ terms: '' })).toEqual([]);
    expect(parseTrackerAlertTerms({ terms: `${UUID_1}:0` })).toEqual([]);
    expect(parseTrackerAlertTerms({ terms: `${UUID_1}:01` })).toEqual([]);
    expect(parseTrackerAlertTerms({ terms: `${UUID_1}:NaN` })).toEqual([]);

    // Over-cap (> TRACKER_ALERT_TERMS_MAX = 5) is rejected rather than silently truncated.
    expect(TRACKER_ALERT_TERMS_MAX).toBe(5);
    const sixEntries = [UUID_1, UUID_2, UUID_3, UUID_4, UUID_5, UUID_6].map((id, idx) => `${id}:${idx + 1}`).join(',');
    expect(parseTrackerAlertTerms({ terms: sixEntries })).toEqual([]);

    // Duplicate termId is rejected.
    expect(parseTrackerAlertTerms({ terms: `${UUID_1}:2,${UUID_1}:3` })).toEqual([]);

    // Count > 100_000 is rejected; exact 100_000 is accepted.
    expect(parseTrackerAlertTerms({ terms: `${UUID_1}:100000` })).toEqual([{ termId: UUID_1, count: 100_000 }]);
    expect(parseTrackerAlertTerms({ terms: `${UUID_1}:100001` })).toEqual([]);
    expect(parseTrackerAlertTerms({ terms: `${UUID_1}:999999` })).toEqual([]);
  });
});

describe('meeting-agenda.ts safe join URL and fail-closed overlap window guards (#11655)', () => {
  it('rejects non-strings, controls, tabs/newlines, BiDi, invisibles, variation selectors, Unicode tags, lone surrogates, and >500-char URLs', () => {
    for (const bad of [
      undefined,
      0,
      123,
      true,
      {},
      [],
      Symbol('url'),
      '\thttps://meet.google.com/abc-defg-hij',
      'https://meet.google.com/abc-defg-hij\n',
      'https://meet.google.com/abc\tdef',
      'https://meet.google.com/abc\r\ndef',
      'https://meet.google.com/abc\u0000def',
      'https://meet.google.com/abc\u0007def',
      'https://meet.google.com/abc\u007fdef',
      'https://meet.google.com/abc\u0085def',
      'https://meet.google.com/abc\u009fdef',
      'https://meet.google.com/abc\u202edef',
      'https://meet.google.com/abc\u2066def',
      'https://meet.google.com/abc\u200bdef',
      'https://meet.google.com/abc\u3164def',
      'https://meet.google.com/abc\ufeffdef',
      '\ufeffhttps://meet.google.com/abc-defg-hij',
      'https://meet.google.com/abc\ufe0fdef',
      'https://meet.google.com/abc\u{e0100}def',
      'https://meet.google.com/abc\u{e0041}def',
      'https://meet.google.com/abc\ud800def',
      'https://meet.google.com/abc\udc00def',
    ]) {
      expect(safeJoinUrl(bad as unknown as string), String(bad)).toBeNull();
      expect(joinServiceFromUrl(bad as unknown as string), String(bad)).toBeNull();
    }

    // Exact 500-char URL passes; 501-char raw URL fails; raw <= 500 that percent-encodes past 500 fails.
    const prefix = 'https://meet.google.com/';
    const exact500 = prefix + 'a'.repeat(500 - prefix.length);
    const over500 = prefix + 'a'.repeat(501 - prefix.length);
    const expandsPast500 = `${prefix}${'a'.repeat(498 - prefix.length)} b`;
    expect(exact500.length).toBe(500);
    expect(over500.length).toBe(501);
    expect(expandsPast500.length).toBe(500);

    expect(safeJoinUrl(exact500)).toBe(exact500);
    expect(joinServiceFromUrl(exact500)).toBe('meet');
    expect(safeJoinUrl(over500)).toBeNull();
    expect(joinServiceFromUrl(over500)).toBeNull();
    expect(safeJoinUrl(expandsPast500)).toBeNull();
    expect(joinServiceFromUrl(expandsPast500)).toBeNull();
  });

  it('fails closed with RangeError on invalid span/startedAt, clamps non-finite/negative bounds, ignores invalid endedAt, and clones Dates', () => {
    const throwingStartedAt = Object.defineProperty({}, 'startedAt', {
      enumerable: true,
      get() {
        throw new Error('boom startedAt');
      },
    });
    const inheritedStartedAt = Object.create({ startedAt: new Date('2026-11-20T09:00:00.000Z') });
    for (const badSpan of [
      null,
      undefined,
      '2026-11-20',
      123,
      {},
      { startedAt: null },
      { startedAt: '2026-11-20T09:00:00.000Z' },
      { startedAt: new Date(Number.NaN) },
      { startedAt: new Date('not-a-date') },
      { startedAt: Object.create(Date.prototype) },
      throwingStartedAt,
      inheritedStartedAt,
    ]) {
      expect(() => meetingOverlapWindow(badSpan as unknown as { startedAt: Date })).toThrow(RangeError);
    }

    const startedAt = new Date('2026-11-20T09:00:00.000Z');
    const endedAt = new Date('2026-11-20T09:30:00.000Z');

    // Throwing getters or spoofed Date.prototype on optional fields are ignored without crashing.
    const throwingOptionalSpan = {
      startedAt,
      get endedAt(): Date {
        throw new Error('boom endedAt');
      },
      get lengthSeconds(): number {
        throw new Error('boom lengthSeconds');
      },
    };
    expect(meetingOverlapWindow(throwingOptionalSpan).endedAt.getTime()).toBe(startedAt.getTime());
    expect(
      meetingOverlapWindow({
        startedAt,
        endedAt: Object.create(Date.prototype) as Date,
        lengthSeconds: 600,
      }).endedAt.toISOString(),
    ).toBe('2026-11-20T09:10:00.000Z');
    const cloned = meetingOverlapWindow({ startedAt, endedAt });
    expect(cloned.startedAt).not.toBe(startedAt);
    expect(cloned.endedAt).not.toBe(endedAt);
    expect(cloned.startedAt.getTime()).toBe(startedAt.getTime());
    expect(cloned.endedAt.getTime()).toBe(endedAt.getTime());

    // Mutating caller or returned Dates never leaks across instances.
    const point = meetingOverlapWindow({ startedAt });
    expect(point.startedAt).not.toBe(point.endedAt);
    point.startedAt.setUTCFullYear(2000);
    expect(point.endedAt.getUTCFullYear()).toBe(2026);
    expect(startedAt.getUTCFullYear()).toBe(2026);

    // Non-finite or negative lengthSeconds are ignored; huge finite lengthSeconds are bounded to 24h.
    for (const badLen of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -120, 0]) {
      const res = meetingOverlapWindow({ startedAt, lengthSeconds: badLen });
      expect(res.endedAt.getTime()).toBe(startedAt.getTime());
    }
    const hugeLen = meetingOverlapWindow({ startedAt, lengthSeconds: 1e12 });
    expect(hugeLen.endedAt.getTime() - startedAt.getTime()).toBe(24 * 60 * 60 * 1000);

    // Invalid endedAt Date is ignored and falls back to lengthSeconds (or startedAt).
    const invalidEndWithLen = meetingOverlapWindow({ startedAt, endedAt: new Date(Number.NaN), lengthSeconds: 1800 });
    expect(invalidEndWithLen.endedAt.toISOString()).toBe('2026-11-20T09:30:00.000Z');
    const invalidEndNoLen = meetingOverlapWindow({ startedAt, endedAt: new Date('bad') });
    expect(invalidEndNoLen.endedAt.toISOString()).toBe('2026-11-20T09:00:00.000Z');

    // Non-finite overlapMinutes defaults to AGENDA_OVERLAP_MINUTES; negative clamps to 0; huge clamps to 24h.
    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const res = meetingOverlapWindow({ startedAt }, nonFinite);
      expect(startedAt.getTime() - res.windowStart.getTime()).toBe(AGENDA_OVERLAP_MINUTES * 60_000);
      expect(res.windowEnd.getTime() - startedAt.getTime()).toBe(AGENDA_OVERLAP_MINUTES * 60_000);
    }
    const negOverlap = meetingOverlapWindow({ startedAt, endedAt }, -30);
    expect(negOverlap.windowStart.getTime()).toBe(startedAt.getTime());
    expect(negOverlap.windowEnd.getTime()).toBe(endedAt.getTime());

    const hugeOverlap = meetingOverlapWindow({ startedAt }, 1e9);
    expect(startedAt.getTime() - hugeOverlap.windowStart.getTime()).toBe(24 * 60 * 60_000);
    expect(hugeOverlap.windowEnd.getTime() - startedAt.getTime()).toBe(24 * 60 * 60_000);

    // Extreme Date boundary never produces Invalid Date.
    const maxDate = new Date(8_640_000_000_000_000);
    const atMax = meetingOverlapWindow({ startedAt: maxDate, lengthSeconds: 3600 }, 15);
    expect(Number.isFinite(atMax.endedAt.getTime())).toBe(true);
    expect(Number.isFinite(atMax.windowEnd.getTime())).toBe(true);
  });
});
