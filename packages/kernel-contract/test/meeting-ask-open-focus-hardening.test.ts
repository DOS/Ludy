// SPDX-License-Identifier: AGPL-3.0-only
// Hardening regressions for meeting-ask.ts and meeting-open-focus.ts (#11536):
// Hermes-safe regex/code-point helpers, strict Gregorian date validation, invisible-character contact scrubbing and folding hygiene,
// bounded numeric arguments and query lengths without surrogate splitting, and getter-safe runtime guards.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MEETING_SEARCH_QUERY_MAX,
  OPEN_FOCUS_PICKS_MAX,
  askFold,
  askKeywords,
  askQueries,
  askRank,
  askWindowStartDay,
  openFocusDue,
  openFocusEligible,
  openFocusFallback,
  openFocusFlat,
  openFocusLines,
  openFocusRanked,
  type AskWindow,
  type OpenActionItemRow,
} from '../src/index.ts';

const TODAY = '2026-12-15';
const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const row = (n: number, over: Partial<OpenActionItemRow> = {}): OpenActionItemRow => ({
  id: id(n),
  meetingId: id(900 + n),
  meetingTitle: `Họp số ${n}`,
  heldAt: '2026-12-01T02:00:00.000Z',
  title: `Việc số ${n}`,
  who: '',
  whoUserId: null,
  assigneeSeat: null,
  when: '',
  whenDate: null,
  overdue: false,
  assigned: false,
  taskStatus: null,
  flags: [],
  clean: false,
  links: [],
  isRecorder: false,
  ...over,
});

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

describe('Hermes regex safety for meeting-ask.ts and meeting-open-focus.ts (#11536)', () => {
  it('contains zero Hermes-forbidden regex constructs in both modules', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const forbidden = ['\\' + 'p{', '\\' + 'P{', '(?' + '<=', '(?' + '<!'];
    for (const file of ['../src/meeting-ask.ts', '../src/meeting-open-focus.ts']) {
      const source = readFileSync(resolve(here, file), 'utf8');
      for (const token of forbidden) {
        expect(source.includes(token), `${file} contains ${token}`).toBe(false);
      }
    }
  });
});

describe('askWindowStartDay Gregorian date validation (#11536)', () => {
  it('returns null on impossible Gregorian dates, malformed strings, and invalid windows', () => {
    for (const badToday of [
      '2026-02-31',
      '2025-02-29',
      '2026-04-31',
      '2026-00-10',
      '2026-13-01',
      '0000-01-01',
      '2026-2-5',
      ' 2026-12-15 ',
      'not-a-date',
      '',
      null,
      undefined,
      20261215,
    ]) {
      expect(askWindowStartDay('days30', badToday as unknown as string), `days30 ${String(badToday)}`).toBeNull();
      expect(askWindowStartDay('days90', badToday as unknown as string), `days90 ${String(badToday)}`).toBeNull();
      expect(askWindowStartDay('quarter', badToday as unknown as string), `quarter ${String(badToday)}`).toBeNull();
    }

    // Year 0001 underflow for days30/days90 returns null instead of broken year 0 or negative ISO strings.
    expect(askWindowStartDay('days30', '0001-01-01')).toBeNull();
    expect(askWindowStartDay('days90', '0001-02-01')).toBeNull();
    expect(askWindowStartDay('quarter', '0001-01-01')).toBe('0001-01-01');

    // Valid leap day works cleanly.
    expect(askWindowStartDay('days30', '2024-02-29')).toBe('2024-01-31');
    expect(askWindowStartDay('quarter', '2024-02-29')).toBe('2024-01-01');

    // Unknown runtime window fails closed to null.
    expect(askWindowStartDay('days365' as unknown as AskWindow, TODAY)).toBeNull();
  });
});

describe('askFold, askKeywords, askQueries, and askRank hardening (#11536)', () => {
  it('strips invisible fillers, BiDi overrides, non-whitespace controls, and lone surrogates in askFold/askKeywords/askRank', () => {
    for (const filler of ['\u200B', '\u00AD', '\u034F', '\u115F', '\u1160', '\u180E', '\u202E', '\u2060', '\u2800', '\u3164', '\uFEFF', '\uFFA0', '\uFFF9', '\uFFFB', '\u0007', '\u009F', '\ud800', '\udc00']) {
      expect(askFold(`Chi${filler}ết kh${filler}ấu`), JSON.stringify(filler)).toBe('chiet khau');
      expect(askKeywords(`Kh${filler}ông phải chi${filler}ết kh${filler}ấu 1${filler}5?`), JSON.stringify(filler)).toEqual(['15', 'chiết', 'phải', 'khấu']);
      expect(askRank(`Khách đồng ý chi${filler}ết kh${filler}ấu`, ['chiết', 'khấu']), JSON.stringify(filler)).toBe(2);
    }

    // Decomposed Vietnamese marks separated from base letter by invisible char still compose cleanly in askKeywords.
    expect(askKeywords('Ho\u200B\u0323p chie\u0302\u200B\u0301t kha\u0302\u0301u')).toEqual(['chiết', 'khấu', 'Họp']);
    // Non-string runtime inputs fail safely.
    expect(askFold(null as unknown as string)).toBe('');
    expect(askKeywords(null as unknown as string)).toEqual([]);
    expect(askKeywords(123 as unknown as string)).toEqual([]);
  });

  it('guards negative, zero, fractional, and non-finite max in askKeywords and singles in askQueries', () => {
    for (const bad of [0, -0, -1, -100, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '3' as unknown as number]) {
      expect(askKeywords('chiết khấu báo giá hợp đồng', bad), `max ${String(bad)}`).toEqual([]);
      expect(askQueries(['chiết', 'khấu', 'báo', 'giá'], bad), `singles ${String(bad)}`).toEqual([]);
    }

    expect(askKeywords('alpha bravo charlie delta', 2.9)).toHaveLength(2);
    expect(askQueries(['alpha', 'bravo', 'charlie', 'delta'], 2.7)).toEqual(['alpha bravo charlie delta', 'alpha bravo', 'alpha', 'bravo']);
  });

  it('bounds ALL generated queries to MEETING_SEARCH_QUERY_MAX without splitting surrogate pairs and guards malformed arrays', () => {
    const longWords = ['a'.repeat(120), 'b'.repeat(120), 'c'.repeat(120), 'd'.repeat(120)];
    const queries = askQueries(longWords, 3);
    expect(queries.length).toBeGreaterThan(0);
    for (const q of queries) {
      expect(q.length).toBeLessThanOrEqual(MEETING_SEARCH_QUERY_MAX);
      expect(q.length).toBeGreaterThanOrEqual(2);
      expect(hasLoneSurrogate(q)).toBe(false);
    }

    // Single overlong word and surrogate pair straddling MEETING_SEARCH_QUERY_MAX.
    const singleLong = askQueries(['x'.repeat(260)]);
    expect(singleLong).toEqual(['x'.repeat(MEETING_SEARCH_QUERY_MAX)]);

    const emojiBoundary = askQueries([`${'a'.repeat(MEETING_SEARCH_QUERY_MAX - 1)}\u{1f600}tail`]);
    expect(emojiBoundary).toEqual(['a'.repeat(MEETING_SEARCH_QUERY_MAX - 1)]);
    expect(hasLoneSurrogate(emojiBoundary[0] ?? '')).toBe(false);

    // Non-array words and throwing index getters do not throw.
    for (const badWords of [null, undefined, {}, 'words', 42]) {
      expect(askQueries(badWords as unknown as readonly string[])).toEqual([]);
      expect(askRank('chiết khấu', badWords as unknown as readonly string[])).toBe(0);
    }

    const proxyWords = new Proxy(['chiết', 'khấu', null, 123, '\u200B'], {
      get(target, prop, receiver) {
        if (prop === '1') throw new Error('boom:word1');
        return Reflect.get(target, prop, receiver);
      },
    });
    expect(askQueries(proxyWords as unknown as readonly string[])).toEqual(['chiết']);
  });

  it('deduplicates folded terms and skips empty or invisible-only terms in askRank', () => {
    expect(askRank('Khách A đồng ý chiết khấu', ['chiết', 'CHIẾT', 'chiet', 'chi\u200Bết', 'khấu'])).toBe(2);
    expect(askRank('Khách A đồng ý chiết khấu', ['', '   ', '\u200B', '\u00AD', '\u3164', '\u202E', '\ud800'])).toBe(0);
    expect(askRank('', ['chiết', ''])).toBe(0);
    expect(askRank('\u200B\u3164   ', ['chiết'])).toBe(0);
    expect(askRank(null as unknown as string, ['chiết'])).toBe(0);
  });
});

describe('meeting-open-focus invisible-char contact scrubbing & NFC hygiene (#11536)', () => {
  it('blocks emails, links, and phones obfuscated with invisible fillers, BiDi overrides, controls, or lone surrogates (even past char 300)', () => {
    const fillers = ['\u200B', '\u00AD', '\u034F', '\u115F', '\u1160', '\u180E', '\u202E', '\u2060', '\u2800', '\u3164', '\uFEFF', '\uFFA0', '\uFFF9', '\uFFFB', '\u0007', '\ud800', '\udc00'];
    for (const filler of fillers) {
      expect(openFocusEligible(row(1, { title: `Liên hệ user${filler}@example.com` })), `email title ${JSON.stringify(filler)}`).toBe(false);
      expect(openFocusEligible(row(1, { who: `user${filler}@example.com` })), `email who ${JSON.stringify(filler)}`).toBe(false);
      expect(openFocusEligible(row(1, { when: `ht${filler}tps://example.test` })), `link when ${JSON.stringify(filler)}`).toBe(false);
      expect(openFocusEligible(row(1, { title: `Gọi 0901${filler}234${filler}567` })), `phone title ${JSON.stringify(filler)}`).toBe(false);
    }

    // Contact detail hidden past TITLE_CHARS = 300 with invisible filler or full-width @/digits is still blocked.
    const pad = 'Gửi báo giá '.repeat(30); // 360 chars
    expect(openFocusEligible(row(1, { title: `${pad} user\u200B@example.com` }))).toBe(false);
    expect(openFocusEligible(row(1, { title: `${pad} user\uFF20example.com` }))).toBe(false);
    expect(openFocusEligible(row(1, { title: `${pad} ０９０１\u3164２３４\u200B５６７` }))).toBe(false);
  });

  it('normalizes NFC before slicing to TITLE_CHARS = 300 and strips invisible chars/lone surrogates in openFocusFlat', () => {
    // 300 decomposed 'a' + combining acute = 600 NFD code points -> 300 NFC characters, all kept after NFC-before-slice.
    const decomposed300 = 'a\u0301'.repeat(300);
    const flat300 = openFocusFlat(decomposed300);
    expect(Array.from(flat300)).toHaveLength(300);
    expect(flat300).toBe('á'.repeat(300));

    const dirty = '\u202E\u200BGửi\u0007 \u3164báo\u00AD\n\tgiá\u2800 \ud800mới\udc00';
    const cleaned = openFocusFlat(dirty);
    expect(cleaned).toBe('Gửi báo giá mới');
    expect(cleaned).toBe(cleaned.normalize('NFC'));
    expect(hasLoneSurrogate(cleaned)).toBe(false);

    // Non-string input returns '' safely.
    expect(openFocusFlat(null as unknown as string)).toBe('');
  });
});

describe('meeting-open-focus Gregorian date validation and getter-safe guards (#11536)', () => {
  it('returns none for invalid Gregorian dates in openFocusDue unless row.overdue is true', () => {
    for (const badDate of ['2026-02-31', '2025-02-29', '2026-04-31', '0000-01-01', 'not-a-date', '']) {
      expect(openFocusDue({ overdue: false, whenDate: badDate }, TODAY), `whenDate ${badDate}`).toBe('none');
      expect(openFocusDue({ overdue: true, whenDate: badDate }, TODAY), `overdue whenDate ${badDate}`).toBe('overdue');
      expect(openFocusDue({ overdue: false, whenDate: '2026-12-20' }, badDate), `today ${badDate}`).toBe('none');
      expect(openFocusDue({ overdue: true, whenDate: '2026-12-20' }, badDate), `overdue today ${badDate}`).toBe('overdue');
    }

    // Valid leap day works cleanly.
    expect(openFocusDue({ overdue: false, whenDate: '2024-02-29' }, '2024-02-28')).toBe('this_week');
  });

  it('treats invalid whenDate as none in openFocusRanked and openFocusLines', () => {
    const validLater = row(1, { whenDate: '2026-12-30' });
    const invalidDate = row(2, { whenDate: '2026-02-31' });
    const noDate = row(3, { whenDate: null });
    const overdueInvalid = row(4, { whenDate: '2026-02-31', overdue: true });

    const ranked = openFocusRanked([invalidDate, noDate, validLater, overdueInvalid], TODAY);
    expect(ranked.map((r) => r.id)).toEqual([id(4), id(1), id(2), id(3)]);

    const lines = openFocusLines([invalidDate, overdueInvalid], TODAY);
    expect(lines).toEqual([
      { n: 1, id: id(2), title: 'Việc số 2', due: null, state: 'none', assigned: false },
      { n: 2, id: id(4), title: 'Việc số 4', due: null, state: 'overdue', assigned: false },
    ]);
  });

  it('guards openFocusEligible, openFocusLines, openFocusRanked, and openFocusFallback against non-arrays and throwing getters', () => {
    for (const badRows of [null, undefined, {}, 'rows', 123]) {
      expect(openFocusLines(badRows as unknown as readonly OpenActionItemRow[], TODAY)).toEqual([]);
      expect(openFocusRanked(badRows as unknown as readonly OpenActionItemRow[], TODAY)).toEqual([]);
      expect(openFocusFallback(badRows as unknown as readonly OpenActionItemRow[], TODAY)).toEqual([]);
    }

    // Malformed row / non-array flags / throwing getters fail closed in openFocusEligible.
    expect(openFocusEligible(null as unknown as OpenActionItemRow)).toBe(false);
    expect(openFocusEligible({ ...row(1), flags: 'not-an-array' as unknown as OpenActionItemRow['flags'] })).toBe(false);

    const throwingFlags = Object.defineProperty({ ...row(1) }, 'flags', {
      enumerable: true,
      get() {
        throw new Error('boom:flags');
      },
    });
    const throwingTitle = Object.defineProperty({ ...row(2) }, 'title', {
      enumerable: true,
      get() {
        throw new Error('boom:title');
      },
    });
    const throwingWhenDate = Object.defineProperty({ ...row(3) }, 'whenDate', {
      enumerable: true,
      get() {
        throw new Error('boom:whenDate');
      },
    });
    const throwingAssigned = Object.defineProperty({ ...row(4) }, 'assigned', {
      enumerable: true,
      get() {
        throw new Error('boom:assigned');
      },
    });
    const good1 = row(5, { whenDate: '2026-12-16' });
    const good2 = row(6, { whenDate: '2026-12-10', overdue: true });

    expect(openFocusEligible(throwingFlags as unknown as OpenActionItemRow)).toBe(false);
    expect(openFocusEligible(throwingTitle as unknown as OpenActionItemRow)).toBe(false);
    expect(openFocusDue(throwingWhenDate as unknown as OpenActionItemRow, TODAY)).toBe('none');

    // Stateful getter returning clean text on read 1 and a phone number on read 2 cannot sneak PII into openFocusLines.
    let reads = 0;
    const statefulTitle = Object.defineProperty({ ...row(7) }, 'title', {
      enumerable: true,
      get() {
        reads += 1;
        return reads === 1 ? 'Việc sạch' : 'Gọi 0901234567';
      },
    });
    const linesFromStateful = openFocusLines([statefulTitle as unknown as OpenActionItemRow], TODAY);
    expect(linesFromStateful).toHaveLength(1);
    expect(linesFromStateful[0]?.title).toBe('Việc sạch');
    expect(reads).toBe(1);

    const proxyRows = new Proxy([null, undefined, throwingFlags, throwingTitle, throwingWhenDate, throwingAssigned, good1, good2], {
      get(target, prop, receiver) {
        if (prop === '1') throw new Error('boom:index1');
        return Reflect.get(target, prop, receiver);
      },
    });

    const lines = openFocusLines(proxyRows as unknown as readonly OpenActionItemRow[], TODAY);
    expect(lines.map((l) => l.id)).toEqual([id(5), id(6)]);

    const ranked = openFocusRanked(proxyRows as unknown as readonly OpenActionItemRow[], TODAY);
    // throwingFlags and throwingTitle have valid overdue/whenDate/assigned so openFocusRanked ranks them safely, while throwingWhenDate/throwingAssigned are skipped.
    expect(ranked.map((r) => r.id)).toContain(id(6));
    expect(ranked.map((r) => r.id)).toContain(id(5));
    expect(ranked.map((r) => r.id)).not.toContain(id(3));
    expect(ranked.map((r) => r.id)).not.toContain(id(4));

    const picks = openFocusFallback(proxyRows as unknown as readonly OpenActionItemRow[], TODAY);
    expect(picks.length).toBeLessThanOrEqual(OPEN_FOCUS_PICKS_MAX);
    // throwingTitle is skipped by openFocusFallback without throwing; good rows survive in priority order.
    expect(picks.map((p) => p.id)).toEqual([id(6), id(5), id(1)]);
  });
});
