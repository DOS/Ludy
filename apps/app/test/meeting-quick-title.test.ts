// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for hardened meeting-quick-title helpers (#10470, #11172):
// https-only join URL validation, full Unicode invisible/format/filler/tag sanitization,
// NFC/grapheme-safe title clamping, strict ISO-8601 Gregorian timestamp validation,
// bounded meetingId visibility checks, and defensive array/getter/range guards.
import { describe, expect, it } from 'vitest';
import type { AgendaEvent } from '@ludy/kernel-contract';
import {
  clampMeetingTitle,
  formatMeetingQuickStamp,
  formatQuickMeetingTitle,
  MAX_UPCOMING_QUICK_PICK,
  QUICK_TITLE_MAX_CHARS,
  resolveQuickTitleLocale,
  selectUpcomingQuickPickEvents,
} from '../src/lib/meeting-quick-title.ts';

function makeEvent(overrides: Partial<AgendaEvent> & { id: string }): AgendaEvent {
  return {
    title: 'Weekly sync',
    startsAt: '2026-12-17T09:00:00+07:00',
    endsAt: '2026-12-17T09:30:00+07:00',
    timeZone: 'Asia/Ho_Chi_Minh',
    joinUrl: 'https://meet.google.com/abc-defg-hij',
    invitees: 2,
    meetingId: null,
    ...overrides,
  };
}

describe('resolveQuickTitleLocale (#10470)', () => {
  it('resolves valid English BCP-47 tags to en and others to vi', () => {
    expect(resolveQuickTitleLocale('en')).toBe('en');
    expect(resolveQuickTitleLocale('EN')).toBe('en');
    expect(resolveQuickTitleLocale('en-US')).toBe('en');
    expect(resolveQuickTitleLocale('EN_gb')).toBe('en');
    expect(resolveQuickTitleLocale('en-Latn-US')).toBe('en');
    expect(resolveQuickTitleLocale('en-001')).toBe('en');
    expect(resolveQuickTitleLocale('  en-AU  ')).toBe('en');

    expect(resolveQuickTitleLocale('vi')).toBe('vi');
    expect(resolveQuickTitleLocale('vi-VN')).toBe('vi');
    expect(resolveQuickTitleLocale('fr-FR')).toBe('vi');
    expect(resolveQuickTitleLocale('')).toBe('vi');
    expect(resolveQuickTitleLocale('   ')).toBe('vi');
    expect(resolveQuickTitleLocale(null)).toBe('vi');
    expect(resolveQuickTitleLocale(undefined)).toBe('vi');
  });

  it('rejects malformed BCP-47 tags, control chars, bidi overrides, and non-strings', () => {
    expect(resolveQuickTitleLocale('en-')).toBe('vi');
    expect(resolveQuickTitleLocale('en_')).toBe('vi');
    expect(resolveQuickTitleLocale('en--US')).toBe('vi');
    expect(resolveQuickTitleLocale('en-!!!')).toBe('vi');
    expect(resolveQuickTitleLocale('en-\nfoo')).toBe('vi');
    expect(resolveQuickTitleLocale('en\n')).toBe('vi');
    expect(resolveQuickTitleLocale('en\r')).toBe('vi');
    expect(resolveQuickTitleLocale('\ten')).toBe('vi');
    expect(resolveQuickTitleLocale('en\x00')).toBe('vi');
    expect(resolveQuickTitleLocale('en\u202E-US')).toBe('vi');
    expect(resolveQuickTitleLocale('en\u200B')).toBe('vi');
    expect(resolveQuickTitleLocale('en\uFEFF')).toBe('vi');
    expect(resolveQuickTitleLocale('en\uD800')).toBe('vi');
    expect(resolveQuickTitleLocale('en-123456789')).toBe('vi');
    expect(resolveQuickTitleLocale('english')).toBe('vi');
    expect(resolveQuickTitleLocale(`en-${'a'.repeat(80)}`)).toBe('vi');
    expect(resolveQuickTitleLocale(123 as unknown as string)).toBe('vi');
  });

  it('rejects extended invisible, format, filler, musical, and Unicode tag characters (#11172)', () => {
    const invisibleSamples = [
      '\u00AD',
      '\u034F',
      '\u115F',
      '\u1160',
      '\u180B',
      '\u180D',
      '\u180E',
      '\u2060',
      '\u2064',
      '\u206A',
      '\u206F',
      '\u2800',
      '\u3164',
      '\uFFA0',
      '\uFFF9',
      '\uFFFB',
      '\u{1D173}',
      '\u{1D17A}',
      '\u{E0000}',
      '\u{E0020}',
      '\u{E007F}',
    ];

    for (const ch of invisibleSamples) {
      expect(resolveQuickTitleLocale(`en${ch}`)).toBe('vi');
      expect(resolveQuickTitleLocale(`en-${ch}US`)).toBe('vi');
    }
  });
});

describe('formatMeetingQuickStamp & formatQuickMeetingTitle (#10470)', () => {
  it('formats valid Date inputs deterministically for vi and en', () => {
    const fixed = new Date(2026, 11, 17, 9, 5, 0);
    expect(formatMeetingQuickStamp(fixed)).toBe('09:05 17/12');
    expect(formatQuickMeetingTitle('vi', fixed)).toBe('Cuộc họp 09:05 17/12');
    expect(formatQuickMeetingTitle('en-US', fixed)).toBe('Meeting 09:05 17/12');
    expect(formatQuickMeetingTitle('en-!!!', fixed)).toBe('Cuộc họp 09:05 17/12');
  });

  it('falls back cleanly to current time for invalid Date and non-Date runtime values', () => {
    const stampPattern = /^\d{2}:\d{2} \d{2}\/\d{2}$/;
    const viTitlePattern = /^Cuộc họp \d{2}:\d{2} \d{2}\/\d{2}$/;
    const enTitlePattern = /^Meeting \d{2}:\d{2} \d{2}\/\d{2}$/;

    const badDates: unknown[] = [
      new Date('invalid'),
      null,
      '2026-12-17T09:05:00Z',
      1797498300000,
      Number.NaN,
      {},
      { getTime: () => 0 },
      Object.create(Date.prototype),
    ];

    for (const bad of badDates) {
      expect(formatMeetingQuickStamp(bad as Date)).toMatch(stampPattern);
      expect(formatQuickMeetingTitle('vi', bad as Date)).toMatch(viTitlePattern);
      expect(formatQuickMeetingTitle('en', bad as Date)).toMatch(enTitlePattern);
    }
  });
});

describe('clampMeetingTitle (#10470)', () => {
  it('strips C0/C1 controls, bidi overrides, invisible format chars, and lone surrogates', () => {
    expect(clampMeetingTitle('A\x00B\x07C\x1bD\x7fE\u0080F\u009fG')).toBe('ABCDEFG');
    expect(clampMeetingTitle('A\u202AB\u202EC\u2066D\u2069E\u200EF\u200FG\u061CH')).toBe('ABCDEFGH');
    expect(clampMeetingTitle('A\u200BB\u200CC\u200DD\uFEFFE')).toBe('ABCDE');
    expect(clampMeetingTitle('A\uD800B\uDC00C\uDC00\uD800D')).toBe('ABCD');
    // Separated lone surrogates must never merge into a forged surrogate pair.
    expect(clampMeetingTitle('A\uD800\u200B\uDC00B🎯C')).toBe('AB🎯C');
    expect(clampMeetingTitle('\u200B\u202E\x00\uFEFF\uD800   ')).toBe('');
    // Bounds pathological invisible-character floods cleanly.
    expect(clampMeetingTitle(`${'\u200B'.repeat(5000)}Hidden`)).toBe('');
    expect(clampMeetingTitle(`${'\u{E0020}'.repeat(5000)}Hidden`)).toBe('');
  });

  it('strips extended invisible, format, filler, musical, and Unicode tag characters (#11172)', () => {
    const contaminated =
      'A\u00ADB\u034FC\u115FD\u1160E\u180B\u180EF\u2060G\u2064\u206A\u206FH\u2800I\u3164J\uFFA0K\uFFF9L\uFFFBM\u{1D173}N\u{1D17A}O\u{E0000}P\u{E007F}Q';
    expect(clampMeetingTitle(contaminated)).toBe('ABCDEFGHIJKLMNOPQ');
    expect(clampMeetingTitle('\u00AD\u034F\u115F\u1160\u180B\u180E\u2060\u206A\u206F\u2800\u3164\uFFA0\uFFF9\u{1D173}\u{E0001}')).toBe('');
  });

  it('normalizes NFD Vietnamese titles to NFC and clamps without splitting combining marks or graphemes (#11172)', () => {
    const nfdVietnamese = 'Cuo\u0323\u0302c   ho\u0323p   Vie\u0302\u0323t Nam';
    expect(clampMeetingTitle(nfdVietnamese)).toBe('Cuộc họp Việt Nam');
    expect(clampMeetingTitle(nfdVietnamese, 4)).toBe('Cuộc');
    expect(clampMeetingTitle(nfdVietnamese, 5)).toBe('Cuộc');
    expect(clampMeetingTitle(nfdVietnamese, 8)).toBe('Cuộc họp');

    // Non-precomposable combining mark stays intact and never splits or leaves trailing space.
    expect(clampMeetingTitle('abx\u0301', 3)).toBe('ab');
    expect(clampMeetingTitle('abx\u0301', 4)).toBe('abx\u0301');
    expect(clampMeetingTitle('a x\u0301', 3)).toBe('a');
    expect(clampMeetingTitle('a x\u0301', 4)).toBe('a x\u0301');
    expect(clampMeetingTitle('x\u0301', 1)).toBe('');

    // Multi-code-point grapheme clusters and combining-mark floods stay atomic and bounded.
    expect(clampMeetingTitle('🇻🇳🇻🇳', 3)).toBe('🇻🇳');
    expect(clampMeetingTitle('👍🏽👍🏽', 3)).toBe('👍🏽');
    expect(clampMeetingTitle(`ab${'\u0301'.repeat(300)}`, 10)).toBe('a');
  });

  it('collapses whitespace runs into single spaces and avoids trailing spaces when clamping', () => {
    expect(clampMeetingTitle('  Sprint\t\tReview\r\n\nQ4\u00A0\u3000Plan\u2028End  ')).toBe('Sprint Review Q4 Plan End');
    expect(clampMeetingTitle('abc def', 4)).toBe('abc');
    expect(clampMeetingTitle('abc def', 5)).toBe('abc d');
  });

  it('sanitizes maxCodePoints bounds and preserves exact 200-code-point emoji clamping', () => {
    const emojis = '🎯'.repeat(205);
    const clamped = clampMeetingTitle(`  ${emojis}  `);
    expect(Array.from(clamped)).toHaveLength(QUICK_TITLE_MAX_CHARS);

    expect(clampMeetingTitle('Hello', Number.NaN)).toBe('');
    expect(clampMeetingTitle('Hello', 0)).toBe('');
    expect(clampMeetingTitle('Hello', -10)).toBe('');
    expect(clampMeetingTitle('Hello', Number.NEGATIVE_INFINITY)).toBe('');
    expect(clampMeetingTitle('Hello', 0.9)).toBe('');
    expect(clampMeetingTitle('Hello', 3.9)).toBe('Hel');

    const longText = 'a'.repeat(500);
    expect(clampMeetingTitle(longText, Number.POSITIVE_INFINITY)).toHaveLength(QUICK_TITLE_MAX_CHARS);
    expect(clampMeetingTitle(longText, 10_000)).toHaveLength(QUICK_TITLE_MAX_CHARS);
    expect(clampMeetingTitle(null)).toBe('');
    expect(clampMeetingTitle(undefined)).toBe('');
    expect(clampMeetingTitle(123 as unknown as string)).toBe('');
  });
});

describe('selectUpcomingQuickPickEvents (#10470)', () => {
  it('validates joinUrl strictly as credential-free https URL without control or bidi chars', () => {
    const events: AgendaEvent[] = [
      makeEvent({ id: 'ok-1', joinUrl: '  HTTPS://MEET.GOOGLE.COM/abc-defg-hij?authuser=0  ' }),
      makeEvent({ id: 'bad-js', joinUrl: 'javascript:alert(1)' }),
      makeEvent({ id: 'bad-data', joinUrl: 'data:text/html,<script>alert(1)</script>' }),
      makeEvent({ id: 'bad-file', joinUrl: 'file:///etc/passwd' }),
      makeEvent({ id: 'bad-http', joinUrl: 'http://meet.google.com/abc-defg-hij' }),
      makeEvent({ id: 'bad-user', joinUrl: 'https://user@meet.example.com/abc' }),
      makeEvent({ id: 'bad-pass', joinUrl: 'https://:secret@meet.example.com/abc' }),
      makeEvent({ id: 'bad-creds', joinUrl: 'https://user:pass@meet.example.com/abc' }),
      makeEvent({ id: 'bad-lf', joinUrl: 'https://meet.google.com/abc\n' }),
      makeEvent({ id: 'bad-crlf', joinUrl: 'https://meet.google.com/a\r\nb' }),
      makeEvent({ id: 'bad-tab', joinUrl: 'https://meet.google.com/a\tb' }),
      makeEvent({ id: 'bad-nul', joinUrl: 'https://meet.google.com/abc\x00' }),
      makeEvent({ id: 'bad-bidi', joinUrl: 'https://meet.google.com/abc\u202E' }),
      makeEvent({ id: 'bad-zwsp', joinUrl: 'https://meet.google.com/abc\u200B' }),
      makeEvent({ id: 'bad-surr', joinUrl: 'https://meet.google.com/abc\uD800' }),
      makeEvent({ id: 'bad-len', joinUrl: `https://meet.google.com/${'a'.repeat(5000)}` }),
      makeEvent({ id: 'bad-raw', joinUrl: 'not a valid url' }),
    ];

    const selected = selectUpcomingQuickPickEvents(events, 50);
    const byId = new Map(selected.map((e) => [e.id, e.joinUrl]));

    expect(byId.get('ok-1')).toBe('https://meet.google.com/abc-defg-hij?authuser=0');
    for (const id of [
      'bad-js',
      'bad-data',
      'bad-file',
      'bad-http',
      'bad-user',
      'bad-pass',
      'bad-creds',
      'bad-lf',
      'bad-crlf',
      'bad-tab',
      'bad-nul',
      'bad-bidi',
      'bad-zwsp',
      'bad-surr',
      'bad-len',
      'bad-raw',
    ]) {
      expect(byId.get(id)).toBeNull();
    }
  });

  it('sanitizes limit bounds and caps input scan length', () => {
    const many = Array.from({ length: 520 }, (_, i) =>
      makeEvent({
        id: `evt-${i}`,
        startsAt:
          i === 510
            ? '2026-12-17T01:00:00+07:00'
            : `2026-12-17T${String(Math.floor(i / 60) + 2).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00+07:00`,
      }),
    );

    expect(selectUpcomingQuickPickEvents(many, Number.NaN)).toEqual([]);
    expect(selectUpcomingQuickPickEvents(many, 0)).toEqual([]);
    expect(selectUpcomingQuickPickEvents(many, -3)).toEqual([]);
    expect(selectUpcomingQuickPickEvents(many, Number.NEGATIVE_INFINITY)).toEqual([]);
    expect(selectUpcomingQuickPickEvents(many, 0.9)).toEqual([]);
    expect(selectUpcomingQuickPickEvents(many, 2.9)).toHaveLength(2);
    expect(selectUpcomingQuickPickEvents(many)).toHaveLength(MAX_UPCOMING_QUICK_PICK);

    const infSelected = selectUpcomingQuickPickEvents(many, Number.POSITIVE_INFINITY);
    expect(infSelected).toHaveLength(50);
    // Index 510 is beyond the 500-item input scan cap so it is never scanned.
    expect(infSelected.some((e) => e.id === 'evt-510')).toBe(false);

    expect(selectUpcomingQuickPickEvents(many, 9999)).toHaveLength(50);
    expect(selectUpcomingQuickPickEvents(null)).toEqual([]);
    expect(selectUpcomingQuickPickEvents(undefined)).toEqual([]);
  });

  it('strips unsafe ID chars, rejects invisible-only IDs, and deduplicates NFC/case-equivalent IDs', () => {
    const events: AgendaEvent[] = [
      makeEvent({ id: '   \u200B\u202E\x00\uFEFF\uD800  ', title: 'Ghost' }),
      makeEvent({ id: '  Cafe\u0301\u200B-1  ', title: 'First NFC', startsAt: '2026-12-17T10:00:00+07:00' }),
      makeEvent({ id: 'CAF\u00C9-1', title: 'Duplicate NFC', startsAt: '2026-12-17T08:00:00+07:00' }),
      makeEvent({ id: 'recorded-1', title: 'Already recorded', meetingId: '00000000-0000-4000-8000-000000009999' }),
      makeEvent({ id: 'ghost-meeting-id', title: 'Invisible meetingId', meetingId: ' \u200B\uFEFF ' }),
      makeEvent({ id: 'x'.repeat(1200), title: 'Overlong ID rejected' }),
    ];

    const selected = selectUpcomingQuickPickEvents(events, 10);
    expect(selected.map((e) => e.id)).toEqual(['ghost-meeting-id', 'Café-1']);
    expect(selected.find((e) => e.id === 'Café-1')?.title).toBe('First NFC');
  });

  it('trims valid timestamps and clears invalid or control-contaminated startsAt/endsAt', () => {
    const events: AgendaEvent[] = [
      makeEvent({
        id: 'bad-ctrl',
        title: 'Control timestamp',
        startsAt: '2026-12-17T08:00:00+07:00\n',
        endsAt: '2026-12-17T08:30:00+07:00\u202E',
      }),
      makeEvent({
        id: 'padded-valid',
        title: 'Padded valid',
        startsAt: '  2026-12-17T09:00:00+07:00  ',
        endsAt: '  2026-12-17T09:30:00+07:00  ',
      }),
      makeEvent({
        id: 'invalid-text',
        title: 'Unparseable',
        startsAt: 'not-a-date',
        endsAt: 'also-invalid',
      }),
    ];

    const selected = selectUpcomingQuickPickEvents(events, 10);
    expect(selected.map((e) => e.id)).toEqual(['padded-valid', 'bad-ctrl', 'invalid-text']);
    expect(selected[0]?.startsAt).toBe('2026-12-17T09:00:00+07:00');
    expect(selected[0]?.endsAt).toBe('2026-12-17T09:30:00+07:00');
    expect(selected[1]?.startsAt).toBe('');
    expect(selected[1]?.endsAt).toBe('');
    expect(selected[2]?.startsAt).toBe('');
    expect(selected[2]?.endsAt).toBe('');
  });

  it('ignores non-object entries and normalizes non-finite or negative invitees to 0', () => {
    const weirdList = [
      null,
      undefined,
      'bad',
      makeEvent({ id: 'inv-nan', invitees: Number.NaN }),
      makeEvent({ id: 'inv-inf', invitees: Number.POSITIVE_INFINITY }),
      makeEvent({ id: 'inv-neg', invitees: -4 }),
      makeEvent({ id: 'inv-frac', invitees: 3.8 }),
    ] as unknown as AgendaEvent[];

    const selected = selectUpcomingQuickPickEvents(weirdList, 10);
    expect(selected.map((e) => [e.id, e.invitees])).toEqual([
      ['inv-nan', 0],
      ['inv-inf', 0],
      ['inv-neg', 0],
      ['inv-frac', 3],
    ]);
  });

  it('rejects extended invisible/format/tag chars in joinUrl and timestamps and strips them from IDs (#11172)', () => {
    const invisibleSamples = [
      '\u00AD',
      '\u034F',
      '\u115F',
      '\u1160',
      '\u180B',
      '\u180D',
      '\u180E',
      '\u2060',
      '\u2064',
      '\u206A',
      '\u206F',
      '\u2800',
      '\u3164',
      '\uFFA0',
      '\uFFF9',
      '\uFFFB',
      '\u{1D173}',
      '\u{1D17A}',
      '\u{E0000}',
      '\u{E0020}',
      '\u{E007F}',
    ];

    const events: AgendaEvent[] = [
      makeEvent({ id: '\u2800\u3164\uFFA0\u{E0001}\u115F\u1160', title: 'Filler ghost' }),
      makeEvent({ id: 'evt\u00AD\u034F\u{1D173}\u{E0020}-dup', title: 'First stripped ID' }),
      makeEvent({ id: 'evt-dup', title: 'Duplicate stripped ID' }),
      ...invisibleSamples.map((ch, idx) =>
        makeEvent({
          id: `inv-${idx}`,
          joinUrl: `https://meet.google.com/abc${ch}def`,
          startsAt: `2026-12-17T09:00:00+07:00${ch}`,
          endsAt: `2026-12-17T09:30:00+07:00${ch}`,
        }),
      ),
    ];

    const selected = selectUpcomingQuickPickEvents(events, 50);
    const byId = new Map(selected.map((e) => [e.id, e]));

    expect(byId.size).toBe(1 + invisibleSamples.length);
    expect(byId.get('evt-dup')?.title).toBe('First stripped ID');
    for (let idx = 0; idx < invisibleSamples.length; idx += 1) {
      const ev = byId.get(`inv-${idx}`);
      expect(ev?.joinUrl).toBeNull();
      expect(ev?.startsAt).toBe('');
      expect(ev?.endsAt).toBe('');
    }
  });

  it('enforces strict ISO-8601 Gregorian timestamp validation and rejects loose V8 strings (#11172)', () => {
    const events: AgendaEvent[] = [
      makeEvent({
        id: 'valid-leap',
        startsAt: '2024-02-29T09:00:00Z',
        endsAt: '2024-02-29T09:30:00.250Z',
      }),
      makeEvent({
        id: 'valid-minute',
        startsAt: '2026-12-17t09:00+07:00',
        endsAt: '2026-12-17T09:45:00.123456+07:00',
      }),
      makeEvent({
        id: 'bad-feb-30',
        startsAt: '2026-02-30T09:00:00Z',
        endsAt: '2026-02-29T09:30:00Z',
      }),
      makeEvent({
        id: 'bad-apr-31',
        startsAt: '2026-04-31T09:00:00+07:00',
        endsAt: '2026-13-01T09:30:00Z',
      }),
      makeEvent({
        id: 'bad-time-bounds',
        startsAt: '2026-12-17T24:00:00Z',
        endsAt: '2026-12-17T09:60:00Z',
      }),
      makeEvent({
        id: 'bad-tz-bounds',
        startsAt: '2026-12-17T09:00:00+25:00',
        endsAt: '2026-12-17T09:30:00+07:60',
      }),
      makeEvent({
        id: 'bad-loose-v8',
        startsAt: '1',
        endsAt: 'meeting 5',
      }),
      makeEvent({
        id: 'bad-no-tz',
        startsAt: '2026-12-17T09:00:00',
        endsAt: '2026-12-17',
      }),
      makeEvent({
        id: 'bad-format',
        startsAt: '2026-12-17 09:00:00Z',
        endsAt: '2026-12-17T09:30:00+0700',
      }),
    ];

    const selected = selectUpcomingQuickPickEvents(events, 20);
    const byId = new Map(selected.map((e) => [e.id, e]));

    expect(selected[0]?.id).toBe('valid-leap');
    expect(selected[1]?.id).toBe('valid-minute');
    expect(byId.get('valid-leap')?.startsAt).toBe('2024-02-29T09:00:00Z');
    expect(byId.get('valid-leap')?.endsAt).toBe('2024-02-29T09:30:00.250Z');
    expect(byId.get('valid-minute')?.startsAt).toBe('2026-12-17t09:00+07:00');
    expect(byId.get('valid-minute')?.endsAt).toBe('2026-12-17T09:45:00.123456+07:00');

    for (const id of ['bad-feb-30', 'bad-apr-31', 'bad-time-bounds', 'bad-tz-bounds', 'bad-loose-v8', 'bad-no-tz', 'bad-format']) {
      expect(byId.get(id)?.startsAt).toBe('');
      expect(byId.get(id)?.endsAt).toBe('');
    }
  });

  it('does not hide unrecorded events with oversized whitespace or invisible-only meetingId (#11172)', () => {
    const events: AgendaEvent[] = [
      makeEvent({ id: 'unrecorded-spaces', meetingId: ' '.repeat(2000) }),
      makeEvent({ id: 'unrecorded-zwsp', meetingId: '\u200B'.repeat(2000) }),
      makeEvent({ id: 'unrecorded-braille', meetingId: '\u2800'.repeat(2000) }),
      makeEvent({ id: 'unrecorded-tags', meetingId: '\u{E0020}'.repeat(2000) }),
      makeEvent({ id: 'recorded-long-visible', meetingId: 'm'.repeat(2000) }),
      makeEvent({ id: 'recorded-padded', meetingId: `${' '.repeat(200)}meeting-123` }),
    ];

    const selected = selectUpcomingQuickPickEvents(events, 10);
    expect(selected.map((e) => e.id)).toEqual([
      'unrecorded-spaces',
      'unrecorded-zwsp',
      'unrecorded-braille',
      'unrecorded-tags',
    ]);
  });

  it('skips array entries and throwing property getters and clears inverted endsAt ranges (#11172)', () => {
    const arrayEntryWithId = Object.assign([], makeEvent({ id: 'array-entry' }));

    const throwingTitleSameId = {
      id: 'recovered-after-throw',
      meetingId: null,
      startsAt: '2026-12-17T09:00:00+07:00',
      endsAt: '2026-12-17T09:30:00+07:00',
      joinUrl: null,
      invitees: 1,
      get title(): string {
        throw new Error('untrusted title getter');
      },
    };

    const throwingId = {
      get id(): string {
        throw new Error('untrusted id getter');
      },
    };

    const throwingMeetingId = {
      id: 'throw-meeting-id',
      get meetingId(): string | null {
        throw new Error('untrusted meetingId getter');
      },
    };

    const list = [
      [],
      arrayEntryWithId,
      throwingId,
      throwingMeetingId,
      throwingTitleSameId,
      makeEvent({
        id: 'recovered-after-throw',
        title: 'Valid duplicate after throwing entry',
        startsAt: '2026-12-17T09:00:00+07:00',
        endsAt: '2026-12-17T09:30:00+07:00',
      }),
      makeEvent({
        id: 'inverted-same-tz',
        startsAt: '2026-12-17T10:00:00+07:00',
        endsAt: '2026-12-17T09:30:00+07:00',
      }),
      makeEvent({
        id: 'inverted-cross-tz',
        startsAt: '2026-12-17T10:00:00+07:00',
        endsAt: '2026-12-17T02:59:59Z',
      }),
      makeEvent({
        id: 'zero-duration',
        startsAt: '2026-12-17T11:00:00+07:00',
        endsAt: '2026-12-17T04:00:00Z',
      }),
      makeEvent({
        id: 'invalid-start-valid-end',
        startsAt: 'not-a-date',
        endsAt: '2026-12-17T12:00:00+07:00',
      }),
    ] as unknown as AgendaEvent[];

    // Also verify a throwing array index getter is isolated.
    Object.defineProperty(list, list.length, {
      enumerable: true,
      configurable: true,
      get() {
        throw new Error('untrusted array index getter');
      },
    });

    const selected = selectUpcomingQuickPickEvents(list, 20);
    const byId = new Map(selected.map((e) => [e.id, e]));

    expect(selected.map((e) => e.id)).toEqual([
      'recovered-after-throw',
      'inverted-same-tz',
      'inverted-cross-tz',
      'zero-duration',
      'invalid-start-valid-end',
    ]);
    expect(byId.get('recovered-after-throw')?.title).toBe('Valid duplicate after throwing entry');
    expect(byId.get('inverted-same-tz')?.endsAt).toBe('');
    expect(byId.get('inverted-cross-tz')?.endsAt).toBe('');
    expect(byId.get('zero-duration')?.endsAt).toBe('2026-12-17T04:00:00Z');
    expect(byId.get('invalid-start-valid-end')?.startsAt).toBe('');
    expect(byId.get('invalid-start-valid-end')?.endsAt).toBe('2026-12-17T12:00:00+07:00');
  });
});
