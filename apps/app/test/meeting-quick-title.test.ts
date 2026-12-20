// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for hardened meeting-quick-title helpers (#10470):
// https-only join URL validation, control/bidi/invisible/surrogate sanitization,
// safe Date/limit bounds, NFC deduplication, timestamp validation, and strict BCP-47 parsing.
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
});
