// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for meeting-series-workbench (#10919): strict ISO-8601 and Gregorian date validation,
// trimmed case-insensitive userId matching, invisible-character scrubbing before UUID stripping,
// safe whoOf error isolation, O(N) NFC deduplication, and finite bounds / CRLF hygiene in appendNoteLines.
import { describe, expect, it } from 'vitest';
import { NOTES_BODY_MAX, type MeetingContextHistoryMeeting, type SeriesOpenItem } from '@ludy/kernel-contract';
import {
  appendNoteLines,
  foldSearchText,
  formatContextHistory,
  formatSeriesChecklist,
  isSeriesItemMine,
  isSeriesItemOverdue,
  matchesSeriesTriage,
  scrubIds,
  searchEarlierMeetings,
  seriesChecklistLines,
  seriesItemDay,
  seriesTriageCounts,
} from '../src/lib/meeting-series-workbench.ts';

const ME = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';
const NAM = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c';
const TODAY = '2026-12-18';

function makeItem(over: Partial<SeriesOpenItem> = {}): SeriesOpenItem {
  return {
    id: 'item-1',
    title: 'Gửi báo giá',
    who: 'Nam',
    whoUserId: null,
    assigneeSeat: null,
    when: '',
    whenDate: null,
    assigned: true,
    taskStatus: 'todo',
    due: null,
    ...over,
  };
}

function makeHistoryMeeting(over: Partial<MeetingContextHistoryMeeting> = {}): MeetingContextHistoryMeeting {
  return {
    meetingId: ME,
    title: 'Giao ban tuần',
    startedAt: '2026-12-10T02:00:00.000Z',
    matchedScopes: [{ kind: 'project', targetId: NAM, label: 'Dự án A' }],
    decisions: [],
    openItems: [],
    ...over,
  } as MeetingContextHistoryMeeting;
}

describe('strict ISO-8601 and Gregorian date validation', () => {
  it('rejects non-existent Gregorian dates and bogus V8 Date.parse strings in seriesItemDay', () => {
    const badDues = [
      '2026-02-30T00:00:00.000Z',
      '2026-02-29T12:00:00Z',
      '1900-02-29T00:00:00Z',
      '2026-04-31T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-00-10T00:00:00Z',
      '0000-01-01T00:00:00Z',
      '2026-12-18T24:00:00Z',
      '2026-12-18T12:60:00Z',
      '2026-12-18T12:00:00+25:00',
      '2026-12-18T12:00:00',
      '1',
      '12',
      'Dec 18, 2026',
      'not-a-date',
      '2026-02-30',
      '9999-12-31T23:00:00Z',
      '',
      '   ',
    ];
    for (const due of badDues) {
      expect(seriesItemDay(makeItem({ due, whenDate: null }))).toBeNull();
    }

    const badWhenDates = ['2026-02-30', '2026-02-29', '1900-02-29', '2026-04-31', '2026-1-5', '1', 'invalid', '2026-12-18T00:00:00Z', ''];
    for (const whenDate of badWhenDates) {
      expect(seriesItemDay(makeItem({ due: null, whenDate }))).toBeNull();
    }
  });

  it('accepts valid leap years, Vietnam UTC+7 rollovers, microsecond precision, and compact offsets', () => {
    expect(seriesItemDay(makeItem({ due: '2024-02-29T10:00:00Z' }))).toBe('2024-02-29');
    expect(seriesItemDay(makeItem({ due: '2024-02-29T18:00:00Z' }))).toBe('2024-03-01');
    expect(seriesItemDay(makeItem({ due: '2000-02-29T00:00:00.123456Z' }))).toBe('2000-02-29');
    expect(seriesItemDay(makeItem({ due: '2026-12-17T18:00Z' }))).toBe('2026-12-18');
    expect(seriesItemDay(makeItem({ due: '2026-12-18T00:30:00+0700' }))).toBe('2026-12-18');
    expect(seriesItemDay(makeItem({ due: '2026-12-18T00:30:00+07:00' }))).toBe('2026-12-18');
    expect(seriesItemDay(makeItem({ due: null, whenDate: '2024-02-29' }))).toBe('2024-02-29');
    expect(seriesItemDay(makeItem({ due: 'not-a-date', whenDate: '2026-12-01' }))).toBe('2026-12-01');
    expect(seriesItemDay(makeItem({ due: '2026-12-01T00:00:00Z', taskHidden: true }))).toBeNull();
  });

  it('never marks items overdue when today or item dates are malformed', () => {
    const overdueItem = makeItem({ due: '2026-12-01T00:00:00.000Z' });
    const badTodays = ['', '   ', 'invalid', 'zzz', '9999-99-99', '2026-02-30', '2026-02-29', '1', '2026-12-18T00:00:00Z'];
    for (const badToday of badTodays) {
      expect(isSeriesItemOverdue(overdueItem, badToday)).toBe(false);
      expect(matchesSeriesTriage(overdueItem, 'overdue', ME, badToday)).toBe(false);
      expect(seriesTriageCounts([overdueItem], ME, badToday).overdue).toBe(0);
    }

    const badDateItem = makeItem({ due: '2026-02-30T00:00:00Z', whenDate: '2026-02-30' });
    expect(isSeriesItemOverdue(badDateItem, TODAY)).toBe(false);
    expect(isSeriesItemOverdue(makeItem({ due: 'not-a-date' }), TODAY)).toBe(false);
    expect(isSeriesItemOverdue(overdueItem, TODAY)).toBe(true);
  });

  it('guards searchEarlierMeetings against malformed timestamps and V8 Date.parse quirks', () => {
    const meetings = [
      { id: 'bogus-one', title: 'Họp định kỳ', startedAt: '1' },
      { id: 'invalid-feb', title: 'Họp tháng hai', startedAt: '2026-02-30T00:00:00Z' },
      { id: 'garbage', title: 'Họp sản phẩm', startedAt: 'not-a-date' },
      { id: 'null-date', title: 'Họp không ngày', startedAt: null },
      { id: 'valid-iso', title: 'Giao ban tuần', startedAt: '2026-12-04T18:00:00.000Z' },
      { id: 'valid-day', title: 'Họp đối tác', startedAt: '2026-12-05' },
    ];

    // Bogus '1' must not parse as 2001-01-01; invalid Feb 30 must not roll over to 2026-03-02.
    expect(searchEarlierMeetings(meetings, '2001-01-01')).toEqual([]);
    expect(searchEarlierMeetings(meetings, '2026-03-02')).toEqual([]);
    // Raw garbage startedAt must not leak into searchable text via slice(0, 10).
    expect(searchEarlierMeetings(meetings, 'not')).toEqual([]);
    // Valid Vietnam dates still match.
    expect(searchEarlierMeetings(meetings, '2026-12-05').map((m) => m.id)).toEqual(['valid-iso', 'valid-day']);
    // Titles remain searchable even when startedAt is malformed or null.
    expect(searchEarlierMeetings(meetings, 'san pham').map((m) => m.id)).toEqual(['garbage']);
    expect(searchEarlierMeetings(meetings, 'khong ngay').map((m) => m.id)).toEqual(['null-date']);
  });

  it('omits malformed dates safely in formatSeriesChecklist without throwing', () => {
    const items = [
      makeItem({ id: 'a', title: 'Việc hợp lệ', due: '2026-12-17T18:00:00Z' }),
      makeItem({ id: 'b', title: 'Việc lỗi ngày', due: 'not-a-date', whenDate: '2026-02-30' }),
    ];
    expect(formatSeriesChecklist(items, () => '')).toBe('- Việc hợp lệ · 2026-12-18\n- Việc lỗi ngày');
  });
});

describe('trimmed, non-empty, case-insensitive userId matching', () => {
  it('rejects empty or whitespace userId and whoUserId so unassigned items never match', () => {
    expect(isSeriesItemMine(makeItem({ whoUserId: '' }), '')).toBe(false);
    expect(isSeriesItemMine(makeItem({ whoUserId: '   ' }), '   ')).toBe(false);
    expect(isSeriesItemMine(makeItem({ whoUserId: null }), '')).toBe(false);
    expect(isSeriesItemMine(makeItem({ whoUserId: ME }), '')).toBe(false);
    expect(isSeriesItemMine(makeItem({ whoUserId: ME }), '   ')).toBe(false);
    expect(isSeriesItemMine(makeItem({ whoUserId: ME }), null)).toBe(false);
    expect(isSeriesItemMine(makeItem({ whoUserId: '' }), ME)).toBe(false);
    expect(isSeriesItemMine(makeItem({ whoUserId: '   ' }), ME)).toBe(false);
  });

  it('matches trimmed userId regardless of UUID hex casing', () => {
    const upper = ME.toUpperCase();
    const padded = `  ${upper} \t`;
    expect(isSeriesItemMine(makeItem({ whoUserId: ME }), upper)).toBe(true);
    expect(isSeriesItemMine(makeItem({ whoUserId: upper }), ME)).toBe(true);
    expect(isSeriesItemMine(makeItem({ whoUserId: ` ${ME} ` }), padded)).toBe(true);
    expect(isSeriesItemMine(makeItem({ whoUserId: NAM }), upper)).toBe(false);

    const items = [
      makeItem({ id: '1', whoUserId: upper }),
      makeItem({ id: '2', whoUserId: '' }),
      makeItem({ id: '3', whoUserId: '   ' }),
      makeItem({ id: '4', whoUserId: null }),
    ];
    expect(seriesTriageCounts(items, ` ${ME} `, TODAY)).toEqual({ all: 4, mine: 1, overdue: 0 });
    expect(seriesTriageCounts(items, '', TODAY)).toEqual({ all: 4, mine: 0, overdue: 0 });
  });
});

describe('invisible-character scrubbing before UUID stripping and safe whoOf', () => {
  it('strips Cc, Cf, bidi, zero-width, and lone surrogates before applying UUID_PATTERN and normalizes NFD to NFC', () => {
    const obfuscatedZwsp = `0198\u200Ba0b4-3c5d-\u200C7e6f-8a9b-\u200D0c1d2e3f4a5b`;
    const obfuscatedBidi = `\u202E0198a0b4-\u20663c5d-7e6f-\uFEFF8a9b-0c1d2e3f4a5b\u2069`;
    const obfuscatedCtrl = `0198\u0000a0b4-3c5d-\u00077e6f-8a9b-0c1d2e3f4a5b`;
    const obfuscatedSurrogate = `0198\uD800a0b4-3c5d-\uDC007e6f-8a9b-0c1d2e3f4a5b`;

    expect(scrubIds(`Xem lại ${obfuscatedZwsp}`)).toBe('Xem lại');
    expect(scrubIds(`Hợp đồng (${obfuscatedBidi})`)).toBe('Hợp đồng');
    expect(scrubIds(`Khách hàng ${obfuscatedCtrl}`)).toBe('Khách hàng');
    expect(scrubIds(`Mã ${obfuscatedSurrogate}`)).toBe('Mã');

    // Inline breaks separate words so a trailing UUID after a newline is still stripped cleanly.
    expect(scrubIds(`Tiêu đề\n${ME}`)).toBe('Tiêu đề');
    // Valid emoji surrogate pairs are preserved while lone surrogates and invisible controls are stripped.
    expect(scrubIds('Ghi chú 😀 \uD800\u200B\u202E xong')).toBe('Ghi chú 😀 xong');
    // Vietnamese NFD is normalized to NFC.
    const nfd = 'Gửi báo giá'.normalize('NFD');
    const nfc = 'Gửi báo giá'.normalize('NFC');
    expect(nfd).not.toBe(nfc);
    expect(scrubIds(nfd)).toBe(nfc);

    // foldSearchText ignores invisible/bidi/lone-surrogate characters inside titles.
    expect(foldSearchText('Gi\u200Bao \u202Eban\uD800 tuần')).toBe('giao ban tuan');
  });

  it('guards whoOf against throwing, non-strings, invisible-only output, and raw UUIDs without leaking whoUserId', () => {
    const items = [
      makeItem({ id: 'throw', title: 'Việc A', whoUserId: ME }),
      makeItem({ id: 'non-string', title: 'Việc B', whoUserId: NAM }),
      makeItem({ id: 'invisible', title: 'Việc C', whoUserId: ME }),
      makeItem({ id: 'uuid', title: 'Việc D', whoUserId: NAM }),
      makeItem({ id: 'valid', title: 'Việc E', whoUserId: NAM }),
    ];

    const unsafeWhoOf = (item: SeriesOpenItem): string => {
      if (item.id === 'throw') throw new Error(`boom ${ME}`);
      if (item.id === 'non-string') return 42 as unknown as string;
      if (item.id === 'invisible') return '\u200B\u202E\u0000   ';
      if (item.id === 'uuid') return `0198\u200Ba0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c`;
      return 'Anh Nam'.normalize('NFD');
    };

    const lines = seriesChecklistLines(items, unsafeWhoOf);
    expect(lines).toEqual(['- Việc A', '- Việc B', '- Việc C', '- Việc D', '- Việc E (Anh Nam)']);
    const checklist = formatSeriesChecklist(items, unsafeWhoOf);
    expect(checklist).toBe('- Việc A\n- Việc B\n- Việc C\n- Việc D\n- Việc E (Anh Nam)');
    expect(checklist).not.toContain(ME);
    expect(checklist).not.toContain(NAM);
  });

  it('handles empty scrubbed title, invalid startedAt, dirty labels, and duplicate decisions in formatContextHistory', () => {
    const nfcDecision = 'Tăng giá 5%'.normalize('NFC');
    const nfdDecision = 'Tăng giá 5%'.normalize('NFD');
    const meetings: MeetingContextHistoryMeeting[] = [
      makeHistoryMeeting({
        title: `\u200B ${ME} `,
        startedAt: '2026-12-10T02:00:00.000Z',
        decisions: [nfcDecision, nfdDecision, `\u200B${NAM}`, '   ', `Giữ giá ${ME}`],
        openItems: [
          makeItem({ id: '1', title: 'Gửi báo giá'.normalize('NFC'), who: 'Anh Nam' }),
          makeItem({ id: '2', title: 'Gửi báo giá'.normalize('NFD'), who: 'Anh Nam' }),
        ],
      }),
      makeHistoryMeeting({
        title: 'Họp lỗi ngày',
        startedAt: '2026-02-30T00:00:00Z',
        decisions: ['Chốt lịch'],
        openItems: [],
      }),
      makeHistoryMeeting({
        title: '   ',
        startedAt: 'not-a-date',
        decisions: [],
        openItems: [],
      }),
    ];

    const out = formatContextHistory(meetings, (i) => i.who, {
      decisions: `Quyết định\n${ME}:`,
      openItems: '\u200B   ',
    });

    expect(out).toBe('2026-12-10\nQuyết định:\n- Tăng giá 5%\n- Giữ giá\n- Gửi báo giá (Anh Nam)\n\nHọp lỗi ngày\nQuyết định:\n- Chốt lịch');
    expect(out).not.toContain(' (2026-12-10)');
    expect(out).not.toContain('NaN');
    expect(out).not.toContain(ME);
    expect(out).not.toContain(NAM);
  });
});

describe('O(N) NFC-normalized deduplication', () => {
  it('deduplicates NFC and NFD variants across large item lists in linear time', () => {
    const items: SeriesOpenItem[] = [];
    for (let i = 0; i < 1000; i += 1) {
      const baseTitle = `Chốt hợp đồng số ${i % 250}`;
      const baseWho = `Anh Hòa ${i % 5}`;
      const form = Math.floor(i / 250) % 2 === 0 ? 'NFC' : 'NFD';
      items.push(
        makeItem({
          id: `item-${i}`,
          title: baseTitle.normalize(form),
          who: baseWho.normalize(form),
          whenDate: '2026-12-10',
        }),
      );
    }

    const lines = seriesChecklistLines(items, (it) => it.who);
    expect(lines).toHaveLength(250);
    expect(lines[0]).toBe('- Chốt hợp đồng số 0 (Anh Hòa 0)'.normalize('NFC'));

    const checklist = formatSeriesChecklist(items, (it) => it.who);
    expect(checklist.split('\n')).toHaveLength(250);
  });
});

describe('appendNoteLines finite max bounds and line hygiene', () => {
  it('defaults invalid max values (NaN, non-finite, <= 0) safely to NOTES_BODY_MAX and floors positive decimals', () => {
    const invalidMaxes = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -0, -10, 0.5];
    for (const max of invalidMaxes) {
      expect(appendNoteLines('Ghi chú', ['- Việc mới'], max)).toEqual({
        kind: 'ok',
        body: 'Ghi chú\n- Việc mới',
        added: 1,
      });
    }

    // NaN must never bypass NOTES_BODY_MAX on oversized bodies.
    const hugeBody = 'a'.repeat(NOTES_BODY_MAX);
    expect(appendNoteLines(hugeBody, ['- Việc mới'], Number.NaN)).toEqual({ kind: 'full' });
    expect(appendNoteLines(hugeBody, ['- Việc mới'], Number.POSITIVE_INFINITY)).toEqual({ kind: 'full' });

    // Positive fractional max floors to an integer bound (5.9 -> 5).
    expect(appendNoteLines('😀', ['- a'], 5.9)).toEqual({ kind: 'ok', body: '😀\n- a', added: 1 });
    expect(appendNoteLines('😀', ['- ab'], 5.9)).toEqual({ kind: 'full' });
  });

  it('counts Unicode code points accurately without overflowing on emojis and large bodies', () => {
    // '😀🚀\n- a' is 6 code points (8 UTF-16 code units).
    expect(appendNoteLines('😀🚀', ['- a'], 6)).toEqual({ kind: 'ok', body: '😀🚀\n- a', added: 1 });
    expect(appendNoteLines('😀🚀', ['- a'], 5)).toEqual({ kind: 'full' });

    // Exact NOTES_BODY_MAX boundary succeeds; one code point past fails.
    const filler = 'x'.repeat(NOTES_BODY_MAX - 4);
    expect(appendNoteLines(filler, ['- a'])).toEqual({ kind: 'ok', body: `${filler}\n- a`, added: 1 });
    expect(appendNoteLines(filler, ['- ab'])).toEqual({ kind: 'full' });
  });

  it('normalizes CRLF, strips invisible chars, NFC-normalizes incoming lines, and drops blank or duplicate lines', () => {
    const nfdExisting = '- Gọi khách'.normalize('NFD');
    const nfcIncoming = '- Gọi khách'.normalize('NFC');
    const bodyWithCrlf = `Ghi chú\r\n${nfdExisting}\r\n`;

    const res = appendNoteLines(bodyWithCrlf, [
      '',
      '   ',
      '\u200B\u202E\r\n',
      `  ${nfcIncoming}  `,
      '  - Gửi báo giá\u200B  '.normalize('NFD'),
      '- Gửi báo giá'.normalize('NFC'),
      '- Dòng 1\r\n  Dòng 2\u0000',
    ]);

    expect(res).toEqual({
      kind: 'ok',
      body: `Ghi chú\n${nfdExisting}\n- Gửi báo giá\n- Dòng 1 Dòng 2`,
      added: 2,
    });
    if (res.kind === 'ok') {
      expect(res.body).not.toContain('\r');
    }

    // Invisible-only body is treated as empty instead of prepending invisible characters.
    expect(appendNoteLines('\u200B\u202E', ['- Việc mới'])).toEqual({
      kind: 'ok',
      body: '- Việc mới',
      added: 1,
    });

    // When all incoming lines are blank or already present, CRLF is normalized and added is 0.
    const noOp = appendNoteLines('Ghi chú\r\n- Gọi khách\r\n', ['', '   ', '- Gọi khách']);
    expect(noOp).toEqual({ kind: 'ok', body: 'Ghi chú\n- Gọi khách\n', added: 0 });
  });
});
