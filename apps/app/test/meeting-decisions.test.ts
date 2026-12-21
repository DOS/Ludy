// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it, vi } from 'vitest';
import {
  DECISIONS_OFFSET_MAX,
  DECISIONS_PAGE_DEFAULT,
  vietnamToday,
  zDecisionAskInput,
  zDecisionRegisterInput,
} from '@ludy/kernel-contract';
import {
  activeDecisionDatePreset,
  copyDecisionsText,
  decisionDatePresetRange,
  decisionInput,
  decisionScope,
  formatDecisionListPlainText,
  type DecisionDatePreset,
  type Filters,
  type ScopeFilters,
} from '../src/lib/decision-filters.ts';

const NONE: Filters = { q: '', seriesId: '', dealId: '', projectId: '', from: '', to: '' };

describe('what the decision register asks the server (#6257)', () => {
  it('asks for a page and no filter when none is set', () => {
    expect(decisionInput(NONE, 0)).toEqual({ limit: DECISIONS_PAGE_DEFAULT, offset: 0 });
    expect(decisionScope(NONE)).toEqual({});
  });

  it('sends only the filters that are set, and the words trimmed', () => {
    expect(decisionInput({ ...NONE, q: '  chiet khau ', seriesId: 's', from: '2026-12-01' }, 0)).toEqual({
      q: 'chiet khau',
      seriesId: 's',
      from: '2026-12-01',
      limit: DECISIONS_PAGE_DEFAULT,
      offset: 0,
    });
    expect(decisionInput({ ...NONE, q: '   ' }, 0)).toEqual({ limit: DECISIONS_PAGE_DEFAULT, offset: 0 });
    expect(
      decisionScope({ ...NONE, seriesId: 's', dealId: 'd', projectId: 'p', from: '2026-12-01', to: '2026-12-31' }),
    ).toEqual({
      seriesId: 's',
      dealId: 'd',
      projectId: 'p',
      from: '2026-12-01',
      to: '2026-12-31',
    });
  });

  it('moves the offset a page at a time', () => {
    expect(decisionInput(NONE, 3).offset).toBe(3 * DECISIONS_PAGE_DEFAULT);
  });
});

describe('decision-filters hardening (#11192)', () => {
  describe('date presets and safe Vietnam clock validation', () => {
    it('falls back to current valid clock on invalid or out-of-bounds Date values without throwing', () => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(new Date('2026-12-17T05:00:00.000Z'));
        const today = vietnamToday(new Date());
        const badDates: unknown[] = [
          new Date(Number.NaN),
          new Date(8.64e15),
          new Date(-8.64e15),
          new Date('9999-12-31T17:00:00.000Z'), // rolls into year 10000 in UTC+7
          new Date('0000-01-01T00:00:00.000Z'),
          new Date('0001-01-01T00:00:00.000Z'), // -29d would enter year 0000
          null,
          '2026-12-17',
          {},
          Object.create(Date.prototype),
        ];

        for (const bad of badDates) {
          const range = decisionDatePresetRange('7d', bad as Date);
          expect(range.to).toBe(today);
          expect(range.from <= range.to).toBe(true);
          expect(activeDecisionDatePreset(range.from, range.to, bad as Date)).toBe('7d');
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it('accepts safe UTC+7 4-digit year boundary Dates', () => {
      const maxSafe = new Date('9999-12-31T16:59:59.999Z');
      expect(decisionDatePresetRange('7d', maxSafe)).toEqual({ from: '9999-12-25', to: '9999-12-31' });
      expect(decisionDatePresetRange('this_quarter', maxSafe)).toEqual({ from: '9999-10-01', to: '9999-12-31' });

      const minSafe = new Date('0001-01-29T17:00:00.000Z'); // 0001-01-30 00:00+07:00
      expect(decisionDatePresetRange('30d', minSafe)).toEqual({ from: '0001-01-01', to: '0001-01-30' });
    });

    it('rejects unknown runtime preset and ignores unknown preferred instead of masquerading as this_quarter', () => {
      const now = new Date('2026-12-17T05:00:00.000Z');
      expect(decisionDatePresetRange('90d' as unknown as DecisionDatePreset, now)).toEqual({ from: '', to: '' });
      expect(decisionDatePresetRange('__proto__' as unknown as DecisionDatePreset, now)).toEqual({ from: '', to: '' });
      expect(decisionDatePresetRange('' as unknown as DecisionDatePreset, now)).toEqual({ from: '', to: '' });

      // Invalid preferred must never be returned even when from/to match this_quarter.
      expect(
        activeDecisionDatePreset('2026-10-01', '2026-12-17', now, 'bogus' as unknown as DecisionDatePreset),
      ).toBe('this_quarter');
      expect(
        activeDecisionDatePreset('2026-12-01', '2026-12-17', now, 'bogus' as unknown as DecisionDatePreset),
      ).toBeNull();
    });

    it('guards non-string or invalid from/to and accepts trimmed valid ISO days in activeDecisionDatePreset', () => {
      const now = new Date('2026-12-17T05:00:00.000Z');
      expect(activeDecisionDatePreset(' 2026-12-11 ', ' 2026-12-17 ', now)).toBe('7d');
      expect(activeDecisionDatePreset(null as unknown as string, '2026-12-17', now)).toBeNull();
      expect(activeDecisionDatePreset('2026-12-11', undefined as unknown as string, now)).toBeNull();
      expect(activeDecisionDatePreset('2026-02-31', '2026-12-17', now)).toBeNull();
      expect(activeDecisionDatePreset('2026-12-17', '2026-12-11', now)).toBeNull();
    });
  });

  describe('strict Gregorian calendar validation and decisionScope sanitization', () => {
    it('drops impossible dates and inverted ranges so zDecisionRegisterInput and zDecisionAskInput stay valid', () => {
      expect(decisionScope({ ...NONE, from: '2026-02-31', to: '2026-13-01' })).toEqual({});
      expect(decisionScope({ ...NONE, from: '2026-02-29', to: '2026-04-31' })).toEqual({});
      expect(decisionScope({ ...NONE, from: '1900-02-29', to: '0000-01-01' })).toEqual({});
      expect(decisionScope({ ...NONE, from: '2024-02-29', to: '2024-03-01' })).toEqual({
        from: '2024-02-29',
        to: '2024-03-01',
      });

      // Inverted range (from > to) drops the invalid range.
      const inverted = decisionScope({ ...NONE, from: '2026-12-31', to: '2026-12-01' });
      expect(inverted).toEqual({});
      expect(zDecisionRegisterInput.safeParse(decisionInput({ ...NONE, from: '2026-12-31', to: '2026-12-01' }, 0)).success).toBe(
        true,
      );
      expect(zDecisionAskInput.safeParse({ question: 'Chốt giá thế nào?', ...inverted }).success).toBe(true);

      // One valid bound with one impossible bound keeps only the valid bound.
      expect(decisionScope({ ...NONE, from: '2026-12-01', to: '2026-02-31' })).toEqual({ from: '2026-12-01' });
      expect(decisionScope({ ...NONE, from: '2026-12-01\u0000', to: ' 2026-12-31 ' })).toEqual({ to: '2026-12-31' });
    });

    it('guards nullish filters and scrubs/trims scope IDs while preserving short non-empty IDs', () => {
      expect(decisionScope(null as unknown as ScopeFilters)).toEqual({});
      expect(decisionScope(undefined as unknown as ScopeFilters)).toEqual({});
      expect(
        decisionScope({
          seriesId: ' \u200b\u202es\u0000 ',
          dealId: '\u200b\u0000\uFEFF   ',
          projectId: '\uD800p\u{E0041}',
          from: '2026-12-01',
          to: '2026-12-31',
        }),
      ).toEqual({
        seriesId: 's',
        projectId: 'p',
        from: '2026-12-01',
        to: '2026-12-31',
      });
    });
  });

  describe('formatDecisionListPlainText scrubbing, NFC, calendar dates, and malformed rows', () => {
    it('does not convert impossible ISO dates to DD/MM/YYYY and scrubs unsafe Unicode around valid dates', () => {
      const out = formatDecisionListPlainText(
        [
          { heldOn: '2026-02-31', meetingTitle: 'Họp quý', text: 'Giữ nguyên hạn.' },
          { heldOn: '2026-13-01', meetingTitle: 'Họp tháng', text: 'Kiểm tra lại.' },
          { heldOn: '\u202e2026-12-15\u200b\u0000', meetingTitle: 'Giao ban', text: 'Chốt kế hoạch.' },
        ],
        'vi',
      );
      expect(out).toBe(
        '- [2026-02-31] Họp quý: Giữ nguyên hạn.\n' +
          '- [2026-13-01] Họp tháng: Kiểm tra lại.\n' +
          '- [15/12/2026] Giao ban: Chốt kế hoạch.',
      );
      expect(out).not.toContain('31/02/2026');
    });

    it('strips controls/BiDi/invisibles/Tags/lone surrogates, normalizes Vietnamese NFD -> NFC, preserves multiline indentation, and skips empty rows', () => {
      const nfdTitle = 'Ho\u0323p giao ban'; // NFD for "Họp giao ban"
      const nfdBody = 'Cho\u0302\u0301t chie\u0302\u0301t kha\u0302\u0301u 5%.\r\nA\u0301p du\u0323ng Q1.';
      const rows = [
        null,
        undefined,
        'not-an-object',
        [],
        { heldOn: '2026-12-15', meetingTitle: 'Empty body', text: '   \u200b\u202e\u0000\uD800\u{E0041}\u3164  ' },
        {
          heldOn: '2026-12-15',
          meetingTitle: `\u202e${nfdTitle}\u0000\u0085\u200b\uD800`,
          text: `\uFEFF\u0000${nfdBody}\u2066\u{E007F}\uDC00`,
        },
        {
          heldOn: '\u200b   ',
          meetingTitle: '\u200b',
          text: 'Dòng 1\tchi tiết\u0085Dòng 2',
        },
        Object.defineProperty({}, 'text', {
          enumerable: true,
          get() {
            throw new Error('hostile getter');
          },
        }),
      ] as unknown as readonly { heldOn: string; meetingTitle: string; text: string }[];

      const out = formatDecisionListPlainText(rows, 'vi');
      expect(out).toBe(
        '- [15/12/2026] Họp giao ban: Chốt chiết khấu 5%.\n  Áp dụng Q1.\n- Dòng 1 chi tiết\n  Dòng 2',
      );
      expect(out).toBe(out.normalize('NFC'));
      expect(formatDecisionListPlainText(null as unknown as [], 'vi')).toBe('');
      expect(formatDecisionListPlainText(undefined as unknown as [], 'vi')).toBe('');
    });
  });

  describe('copyDecisionsText hardening', () => {
    it('rejects non-string, whitespace-only, invisible-only input, and non-function clipboard.writeText', async () => {
      let called = 0;
      const clipboard = {
        writeText: async () => {
          called += 1;
        },
      };

      expect(await copyDecisionsText(null as unknown as string, clipboard)).toBe(false);
      expect(await copyDecisionsText(123 as unknown as string, clipboard)).toBe(false);
      expect(await copyDecisionsText('   \t\r\n  ', clipboard)).toBe(false);
      expect(await copyDecisionsText('\u200b\u202e\u0000\uFEFF\u3164\uD800\u{E0001}', clipboard)).toBe(false);
      expect(await copyDecisionsText('ok', { writeText: 'not-a-fn' as unknown as Clipboard['writeText'] })).toBe(false);
      const throwingClipboard = Object.defineProperty({}, 'writeText', {
        enumerable: true,
        get() {
          throw new Error('blocked');
        },
      }) as Pick<Clipboard, 'writeText'>;
      expect(await copyDecisionsText('ok', throwingClipboard)).toBe(false);
      expect(called).toBe(0);

      // Preserves `this` binding on clipboard object.
      const boundClipboard = {
        written: '' as string,
        async writeText(this: { written: string }, value: string) {
          this.written = value;
        },
      };
      expect(await copyDecisionsText('- [15/12/2026] Chốt giá', boundClipboard)).toBe(true);
      expect(boundClipboard.written).toBe('- [15/12/2026] Chốt giá');
    });
  });

  describe('decisionInput query scrubbing, grapheme-safe cap, and pagination clamping', () => {
    it('strips NUL/controls/BiDi/invisibles/surrogates, normalizes Vietnamese NFD -> NFC, and caps q <= 200 without splitting combining marks', () => {
      const dirty = decisionInput(
        {
          ...NONE,
          q: '  \u202eCho\u0302\u0301t\u0000   gia\u0301\u200b\uD800\u{E0041}  ',
        },
        0,
      );
      expect(dirty.q).toBe('Chốt giá');
      expect(zDecisionRegisterInput.safeParse(dirty).success).toBe(true);

      // Invisible-only query is omitted.
      expect(decisionInput({ ...NONE, q: '\u0000\u200b\u202e\uFEFF\uD800   ' }, 0)).toEqual({
        limit: DECISIONS_PAGE_DEFAULT,
        offset: 0,
      });

      // 205 Vietnamese NFD letters normalize to 205 NFC chars, then cap cleanly at 200.
      const nfd205 = 'e\u0302\u0301'.repeat(205);
      const cappedNfc = decisionInput({ ...NONE, q: nfd205 }, 0);
      expect(cappedNfc.q).toBe('ế'.repeat(200));
      expect(zDecisionRegisterInput.safeParse(cappedNfc).success).toBe(true);

      // Boundary with multi-code-point grapheme cluster (does not compose in NFC): never split combining marks.
      const boundaryCluster = `${'a'.repeat(199)}x\u0301\u0302`;
      const cappedBoundary = decisionInput({ ...NONE, q: boundaryCluster }, 0);
      expect(cappedBoundary.q).toBe('a'.repeat(199));
      expect(zDecisionRegisterInput.safeParse(cappedBoundary).success).toBe(true);

      // Astral characters (2 UTF-16 code units each) never exceed zDecisionRegisterInput's max(200) or split surrogate pairs.
      const emojis = '😀'.repeat(150);
      const cappedEmoji = decisionInput({ ...NONE, q: emojis }, 0);
      expect(cappedEmoji.q?.length).toBeLessThanOrEqual(200);
      expect(cappedEmoji.q).toBe('😀'.repeat(100));
      expect(zDecisionRegisterInput.safeParse(cappedEmoji).success).toBe(true);
    });

    it('clamps negative, NaN, non-finite, fractional, and huge page values within [0, DECISIONS_OFFSET_MAX]', () => {
      expect(decisionInput(NONE, -1).offset).toBe(0);
      expect(Object.is(decisionInput(NONE, -0).offset, -0)).toBe(false);
      expect(decisionInput(NONE, Number.NaN).offset).toBe(0);
      expect(decisionInput(NONE, Number.POSITIVE_INFINITY).offset).toBe(0);
      expect(decisionInput(NONE, Number.NEGATIVE_INFINITY).offset).toBe(0);
      expect(decisionInput(NONE, '2' as unknown as number).offset).toBe(0);
      expect(decisionInput(NONE, 1.9).offset).toBe(DECISIONS_PAGE_DEFAULT);
      expect(decisionInput(NONE, 0.9).offset).toBe(0);
      expect(decisionInput(NONE, 1000).offset).toBe(DECISIONS_OFFSET_MAX);
      expect(decisionInput(NONE, Number.MAX_SAFE_INTEGER).offset).toBe(DECISIONS_OFFSET_MAX);
      expect(decisionInput(NONE, 1e308).offset).toBe(DECISIONS_OFFSET_MAX);

      for (const page of [-5, -0, Number.NaN, Number.POSITIVE_INFINITY, 0, 1.7, 34, 1e9]) {
        const input = decisionInput(NONE, page);
        expect(Number.isSafeInteger(input.offset)).toBe(true);
        expect(input.offset).toBeGreaterThanOrEqual(0);
        expect(input.offset).toBeLessThanOrEqual(DECISIONS_OFFSET_MAX);
        expect(zDecisionRegisterInput.safeParse(input).success).toBe(true);
      }
    });

    it('guards nullish and throwing-getter filters passed to decisionInput and decisionScope', () => {
      expect(decisionInput(null as unknown as Filters, 1)).toEqual({
        limit: DECISIONS_PAGE_DEFAULT,
        offset: DECISIONS_PAGE_DEFAULT,
      });
      const hostileFilters = Object.defineProperty({ ...NONE, from: '2026-12-01' }, 'seriesId', {
        enumerable: true,
        get() {
          throw new Error('hostile getter');
        },
      }) as Filters;
      expect(decisionScope(hostileFilters)).toEqual({ from: '2026-12-01' });
      expect(decisionInput(hostileFilters, 0)).toEqual({
        from: '2026-12-01',
        limit: DECISIONS_PAGE_DEFAULT,
        offset: 0,
      });
    });
  });
});
