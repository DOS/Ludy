// SPDX-License-Identifier: AGPL-3.0-only
// Hardening tests for meeting-talk-time.ts and meeting-questions.ts (#11471):
// Unicode/NFC speaker & transcript hygiene, span/rate overflow & negative bounds,
// wholePercents normalization invariants, frozen QUESTION_PARTICLES, and bounded isQuestion scanning.
import { describe, expect, it } from 'vitest';
import { QUESTION_PARTICLES, isQuestion } from '../src/meeting-questions.ts';
import { coveredSeconds, speakerFigures, wholePercents, type TalkLine } from '../src/meeting-talk-time.ts';

const line = (speakerLabel: string, startSeconds: number, endSeconds: number, text = 'Nội dung'): TalkLine => ({
  speakerLabel,
  startSeconds,
  endSeconds,
  text,
});

describe('coveredSeconds hardening (#11471)', () => {
  it('returns 0 for non-array and empty inputs', () => {
    expect(coveredSeconds([])).toBe(0);
    expect(coveredSeconds(null as unknown as readonly (readonly [number, number])[])).toBe(0);
    expect(coveredSeconds(undefined as unknown as readonly (readonly [number, number])[])).toBe(0);
    expect(coveredSeconds('not-an-array' as unknown as readonly (readonly [number, number])[])).toBe(0);
    expect(coveredSeconds({} as unknown as readonly (readonly [number, number])[])).toBe(0);
  });

  it('skips malformed, non-finite, zero-length, and inverted spans while merging valid ones', () => {
    const sparse: Array<readonly [number, number]> = [];
    sparse[1] = [0, 10];
    sparse[3] = [5, 15];
    expect(coveredSeconds(sparse)).toBe(15);

    const mixed = [
      null,
      undefined,
      'bad',
      [10],
      ['0', '10'],
      [Number.NaN, 10],
      [0, Number.NaN],
      [Number.NEGATIVE_INFINITY, 10],
      [0, Number.POSITIVE_INFINITY],
      [10, 10],
      [20, 15],
      [10, 20],
      [15, 25],
      [30, 35],
    ] as unknown as readonly (readonly [number, number])[];
    expect(coveredSeconds(mixed)).toBe(20);
  });

  it('guards against overflow and always returns a finite non-negative number', () => {
    const hugeSingle = coveredSeconds([[-Number.MAX_VALUE, Number.MAX_VALUE]]);
    expect(Number.isFinite(hugeSingle)).toBe(true);
    expect(hugeSingle).toBeGreaterThan(0);

    const hugeDisjoint = coveredSeconds([
      [-Number.MAX_VALUE, -1],
      [1, Number.MAX_VALUE],
    ]);
    expect(Number.isFinite(hugeDisjoint)).toBe(true);
    expect(hugeDisjoint).toBeGreaterThan(0);

    const onlyInvalid = coveredSeconds([
      [Number.NaN, Number.NaN],
      [10, 5],
      [0, 0],
    ]);
    expect(onlyInvalid).toBe(0);
    expect(Object.is(onlyInvalid, -0)).toBe(false);
  });
});

describe('speakerFigures hardening (#11471)', () => {
  it('returns null for non-array lines and skips malformed entries safely', () => {
    expect(speakerFigures(null as unknown as readonly TalkLine[])).toBeNull();
    expect(speakerFigures(undefined as unknown as readonly TalkLine[])).toBeNull();
    expect(speakerFigures({} as unknown as readonly TalkLine[])).toBeNull();

    const mixed = [
      null,
      undefined,
      42,
      'bad',
      { speakerLabel: 123, startSeconds: 0, endSeconds: 10, text: 'Ok' },
      { speakerLabel: 'Lan', startSeconds: 0, endSeconds: 10, text: 123 },
      { speakerLabel: 'Lan', startSeconds: '0', endSeconds: 10, text: 'Ok' },
      line('Lan', 0, 10, 'Xin chào'),
    ] as unknown as readonly TalkLine[];

    const figures = speakerFigures(mixed);
    expect(figures).not.toBeNull();
    expect(figures?.speakers).toHaveLength(1);
    expect(figures?.speakers[0]).toMatchObject({ speaker: 'Lan', seconds: 10, share: 1, turns: 1 });
  });

  it('merges NFD and NFC Vietnamese speaker names and strips invisible/BiDi/control noise', () => {
    const nfdName = 'Nguyễn Hùng'.normalize('NFD');
    const nfcName = 'Nguyễn Hùng'.normalize('NFC');
    expect(nfdName).not.toBe(nfcName);

    const figures = speakerFigures([
      line(nfdName, 0, 30, 'Anh gửi báo giá chưa'),
      line(`  ${nfcName}\u200B\u202E\u0007\uD800  `, 30, 60, 'Em gửi rồi ạ'),
      line('Nguyễn\t\nHùng', 60, 90, 'Còn hóa đơn thì sao?'),
      line('Lan', 90, 120, 'Tôi gửi ngay'),
    ]);

    expect(figures).not.toBeNull();
    expect(figures?.totalSeconds).toBe(120);
    expect(figures?.speakers).toHaveLength(2);
    expect(figures?.speakers[0]).toEqual({
      speaker: nfcName,
      seconds: 90,
      share: 0.75,
      turns: 1,
      longestMonologue: 90,
      questions: 2,
      questionsPer10Min: 13.3,
    });
    expect(figures?.speakers[1]).toEqual({
      speaker: 'Lan',
      seconds: 30,
      share: 0.25,
      turns: 1,
      longestMonologue: 30,
      questions: 0,
      questionsPer10Min: null,
    });
  });

  it('rejects invisible-only lines, empty cleaned speaker labels, and negative startSeconds while keeping redaction marks as talk time', () => {
    const invisibleOnly = '\u0000\u001b\u007f\u00ad\u200b\u200c\u200d\u200e\u200f\u202a\u202e\u2066\u2069\ufeff\udc00\u200b\ud800';
    expect(speakerFigures([line('Lan', 0, 10, invisibleOnly)])).toBeNull();
    expect(speakerFigures([line(invisibleOnly, 0, 10, 'Nội dung')])).toBeNull();
    expect(speakerFigures([line('   \t\n  ', 0, 10, 'Nội dung')])).toBeNull();
    expect(speakerFigures([line('Lan', -5, 10, 'Nội dung')])).toBeNull();
    expect(speakerFigures([line('Lan', -0.001, 5, 'Nội dung')])).toBeNull();

    const figures = speakerFigures([
      line('Lan', -0, 10, '[đã ẩn: email]'),
      line('Lan', 10, 20, 'Anh gửi chưa?'),
      line('Lan', -10, 5, 'Ignored negative start'),
      line('Lan', 20, 30, '\u200B\u202E\u0000\uD800'),
      line('\u202E\u200B', 30, 40, 'Ignored invisible speaker'),
    ]);
    expect(figures).not.toBeNull();
    expect(figures?.speakers).toHaveLength(1);
    expect(figures?.speakers[0]).toMatchObject({
      speaker: 'Lan',
      seconds: 20,
      share: 1,
      turns: 1,
      longestMonologue: 20,
      questions: 1,
    });
  });

  it('never emits NaN or Infinity for share, totalSeconds, or questionsPer10Min on extreme spans', () => {
    const figures = speakerFigures([
      line('Lan', 0, Number.MAX_VALUE, 'Anh đồng ý không?'),
      line('Hùng', 0, Number.MAX_VALUE, 'Đồng ý'),
    ]);
    expect(figures).not.toBeNull();
    expect(Number.isFinite(figures?.totalSeconds)).toBe(true);
    expect((figures?.totalSeconds ?? 0) > 0).toBe(true);
    for (const s of figures?.speakers ?? []) {
      expect(Number.isFinite(s.seconds)).toBe(true);
      expect(Number.isFinite(s.share)).toBe(true);
      expect(s.share).toBeGreaterThan(0);
      expect(s.share).toBeLessThanOrEqual(1);
      if (s.questionsPer10Min !== null) {
        expect(Number.isFinite(s.questionsPer10Min)).toBe(true);
        expect(s.questionsPer10Min).toBeGreaterThanOrEqual(0);
      }
    }
    const shareSum = (figures?.speakers ?? []).reduce((acc, s) => acc + s.share, 0);
    expect(shareSum).toBeCloseTo(1, 10);
  });
});

describe('wholePercents hardening (#11471)', () => {
  it('handles empty and non-array inputs safely', () => {
    expect(wholePercents([])).toEqual([]);
    expect(wholePercents(null as unknown as readonly number[])).toEqual([]);
    expect(wholePercents(undefined as unknown as readonly number[])).toEqual([]);
    expect(wholePercents({} as unknown as readonly number[])).toEqual([]);
  });

  it('returns all 0s for all-zero, negative, or non-finite lists', () => {
    expect(wholePercents([0, 0, 0])).toEqual([0, 0, 0]);
    expect(wholePercents([-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])).toEqual([0, 0, 0, 0, 0]);
    expect(wholePercents([undefined as unknown as number, '0.5' as unknown as number])).toEqual([0, 0]);
  });

  it('normalizes unnormalized, mixed-invalid, sparse, overflowing, and subnormal positive shares to sum to 100', () => {
    expect(wholePercents([0.6, 0.6])).toEqual([50, 50]);
    expect(wholePercents([0.2, 0.2])).toEqual([50, 50]);
    expect(wholePercents([Number.NaN, -2, 0.6, 0.6, Number.POSITIVE_INFINITY])).toEqual([0, 0, 50, 50, 0]);
    expect(wholePercents([Number.MAX_VALUE, Number.MAX_VALUE])).toEqual([50, 50]);
    expect(wholePercents([Number.MAX_VALUE, Number.MAX_VALUE, Number.MAX_VALUE])).toEqual([34, 33, 33]);
    expect(wholePercents([Number.MIN_VALUE, Number.MIN_VALUE, Number.MIN_VALUE])).toEqual([34, 33, 33]);
    expect(wholePercents([0, 1e-320])).toEqual([0, 100]);

    const sparse: number[] = [];
    sparse[1] = 0.5;
    sparse[2] = 0.5;
    expect(wholePercents(sparse)).toEqual([0, 50, 50]);
  });

  it('maintains integer >= 0 and sum === 100 invariants across arbitrary positive share lists', () => {
    const cases: number[][] = [
      [0.1, 0.2],
      [0.3, 0.3, 0.3],
      [1, 2, 3, 4, 5, 6, 7],
      [1e-18, 1],
      Array.from({ length: 150 }, () => 1),
      [0, 1 / 3, 1 / 3, 1 / 3],
      [999, 1, 1, 1],
    ];
    for (const shares of cases) {
      const percents = wholePercents(shares);
      expect(percents).toHaveLength(shares.length);
      expect(percents.every((p) => Number.isInteger(p) && p >= 0)).toBe(true);
      expect(percents.reduce((a, b) => a + b, 0)).toBe(100);
    }
  });
});

describe('QUESTION_PARTICLES and isQuestion hardening (#11471)', () => {
  it('freezes QUESTION_PARTICLES against runtime mutation', () => {
    expect(Object.isFrozen(QUESTION_PARTICLES)).toBe(true);
    expect(() => {
      (QUESTION_PARTICLES as string[]).push('nhé');
    }).toThrow(TypeError);
  });

  it('returns false safely for non-string inputs', () => {
    for (const bad of [null, undefined, 0, 42, true, {}, ['không?'], Symbol('q')]) {
      expect(isQuestion(bad as unknown as string)).toBe(false);
    }
  });

  it('matches Vietnamese questions with trailing or interior zero-width, BiDi, control, or lone surrogate characters', () => {
    const questions = [
      'Anh gửi báo giá chưa\u200B',
      'Anh gửi báo giá ch\u200Bưa',
      'Anh gửi báo giá chưa\u202E',
      'Anh gửi báo giá chưa?\u202E',
      'Anh gửi báo giá\u200B?',
      'Anh gửi báo giá\u2066?\u2069',
      'Anh đi đâu ạ\u200B',
      'Anh đi đ\u200Câu ạ\u202E',
      'Anh đi đa\u0302\u200Bu',
      'Anh biết không\u0007\uD800',
      'Thật sao?!\uFEFF\u00AD',
      'Bao nhiêu tiền\u0000?',
    ];
    for (const text of questions) {
      expect(isQuestion(text), JSON.stringify(text)).toBe(true);
    }

    const nonQuestions = [
      '\u200B\u202E\u0000\uD800',
      '\u200B\u202E?',
      '\u0000\u001b\u007f?!',
      'Tôi biết rồi, không.\u200B',
      'Anh đi đâu ạ.\u202E',
    ];
    for (const text of nonQuestions) {
      expect(isQuestion(text), JSON.stringify(text)).toBe(false);
    }
  });

  it('strips [đã ẩn: ...] redaction marks case-insensitively after NFC normalization', () => {
    expect(isQuestion('[ĐÃ ẨN: email]')).toBe(false);
    expect(isQuestion('[Đã ẩn: số điện thoại]?')).toBe(false);
    expect(isQuestion(`[${'Đã ẩn'.normalize('NFD')}: CCCD]?`)).toBe(false);
    expect(isQuestion('[đ\u200Bã ẩn: email]?')).toBe(false);
    expect(isQuestion('Anh gửi cho [ĐÃ ẨN: email] chưa')).toBe(true);
    expect(isQuestion('Anh nhận được chưa [Đã Ẩn: số tài khoản]')).toBe(true);
    expect(isQuestion(`Anh nhận được chưa [${'Đã ẩn'.normalize('NFD')}: email]`)).toBe(true);
    expect(isQuestion('Mã của anh [ĐÃ ẨN: mã số thuế]')).toBe(false);
  });

  it('caps pathological input scanning safely without hanging or leaking split redaction marks', () => {
    const cases: Array<{ label: string; text: string; expected: boolean }> = [
      { label: 'massive repeated words ending in particle', text: `${'a '.repeat(100_000)}chưa`, expected: true },
      { label: 'massive unclosed redaction openers', text: `${'[đã ẩn: '.repeat(30_000)}chưa`, expected: true },
      { label: 'massive valid redaction marks only plus question mark', text: `${'[đã ẩn: email]'.repeat(10_000)}?`, expected: false },
      { label: 'massive invisible flood', text: '\u200B'.repeat(200_000), expected: false },
      { label: 'massive single word without question', text: 'a'.repeat(200_000), expected: false },
      { label: 'massive question marks with no words', text: '?'.repeat(200_000), expected: false },
    ];
    for (const { label, text, expected } of cases) {
      const started = performance.now();
      expect(isQuestion(text), label).toBe(expected);
      expect(performance.now() - started, `${label} took too long`).toBeLessThan(500);
    }
  });
});
