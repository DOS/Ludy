// SPDX-License-Identifier: AGPL-3.0-only
// Who did the talking (#4765): the figures worked out from a meeting's transcript lines, in code. Talk time counts a speaker's overlapping lines once, a turn is a run of consecutive lines
// by one speaker, the longest monologue leaves the pauses out, and a line with no text or no length counts for nothing, so an emptied transcript has no figures.
import { describe, expect, it } from 'vitest';
import { QUESTION_RATE_MIN_SECONDS, speakerFigures, wholePercents, type TalkLine } from '../src/lib/talk-time.ts';

const line = (speakerLabel: string, startSeconds: number, endSeconds: number, text = 'Nội dung'): TalkLine => ({ speakerLabel, startSeconds, endSeconds, text });
const byName = (lines: TalkLine[]) => Object.fromEntries((speakerFigures(lines)?.speakers ?? []).map((s) => [s.speaker, s]));

describe('speakerFigures', () => {
  it('works out talk time, share, turns and the longest monologue of each speaker', () => {
    const figures = speakerFigures([line('Lan', 0, 10), line('Hùng', 10, 15), line('Lan', 15, 25)]);
    expect(figures?.totalSeconds).toBe(25);
    expect(figures?.speakers.map((s) => s.speaker)).toEqual(['Lan', 'Hùng']);
    expect(figures?.speakers[0]).toEqual({ speaker: 'Lan', seconds: 20, share: 0.8, turns: 2, longestMonologue: 10, questions: 0, questionsPer10Min: null });
    expect(figures?.speakers[1]).toEqual({ speaker: 'Hùng', seconds: 5, share: 0.2, turns: 1, longestMonologue: 5, questions: 0, questionsPer10Min: null });
  });

  it('counts a speaker\'s overlapping lines once', () => {
    const lan = byName([line('Lan', 0, 10), line('Lan', 5, 12)]).Lan;
    expect(lan?.seconds).toBe(12);
    expect(lan?.turns).toBe(1);
    expect(lan?.longestMonologue).toBe(12);
  });

  it('gives each speaker their own time when different speakers overlap', () => {
    const figures = byName([line('Lan', 0, 10), line('Hùng', 5, 8)]);
    expect(figures.Lan?.seconds).toBe(10);
    expect(figures.Hùng?.seconds).toBe(3);
  });

  it('keeps one speaker\'s consecutive lines as one turn and leaves the pause out of the monologue', () => {
    const lan = byName([line('Lan', 0, 5), line('Lan', 20, 25), line('Hùng', 30, 31)]).Lan;
    expect(lan?.turns).toBe(1);
    expect(lan?.seconds).toBe(10);
    expect(lan?.longestMonologue).toBe(10);
  });

  it('puts the lines in start order whatever order they arrive in, and ties by name', () => {
    const figures = speakerFigures([line('Lan', 15, 25), line('Hùng', 10, 15), line('Lan', 0, 10), line('An', 30, 40)]);
    expect(figures?.speakers.map((s) => [s.speaker, s.seconds])).toEqual([
      ['Lan', 20],
      ['An', 10],
      ['Hùng', 5],
    ]);
    expect(figures?.speakers[0]?.turns).toBe(2);
    const tie = speakerFigures([line('Hùng', 0, 5), line('An', 5, 10)]);
    expect(tie?.speakers.map((s) => s.speaker)).toEqual(['An', 'Hùng']);
  });

  it('counts nothing for a line with no text, no length or a broken time', () => {
    const figures = byName([line('Lan', 0, 10), line('Hùng', 10, 20, '   '), line('Hùng', 20, 20), line('Hùng', 30, 25), line('Hùng', Number.NaN, 40), line('Vy', 0, Number.POSITIVE_INFINITY)]);
    expect(Object.keys(figures)).toEqual(['Lan']);
  });

  it('has no figures for no lines, or when no line has text left', () => {
    expect(speakerFigures([])).toBeNull();
    expect(speakerFigures([line('Lan', 0, 10, ''), line('Hùng', 10, 20, ' \n')])).toBeNull();
  });

  it('works for one speaker', () => {
    const figures = speakerFigures([line('Lan', 0, 10)]);
    expect(figures?.speakers).toEqual([{ speaker: 'Lan', seconds: 10, share: 1, turns: 1, longestMonologue: 10, questions: 0, questionsPer10Min: null }]);
  });

  it('does not change the lines it is given', () => {
    const lines = [line('Lan', 15, 25), line('Hùng', 0, 10)];
    const copy = structuredClone(lines);
    speakerFigures(lines);
    expect(lines).toEqual(copy);
  });
});

describe('the questions each speaker asked (#8845)', () => {
  it('counts the lines of each speaker that are questions, and the questions per 10 minutes of that speaker\'s talk time', () => {
    const figures = byName([
      line('Lan', 0, 60, 'Anh gửi báo giá chưa'),
      line('Lan', 60, 120, 'Em gửi hôm qua rồi'),
      line('Hùng', 120, 180, 'Bao giờ có hàng?'),
      line('Hùng', 180, 240, 'Hôm nay tôi không biết gì'),
      line('Hùng', 240, 300, 'Còn khoản chi thì sao？'),
      line('Hùng', 300, 360, 'Vậy là xong'),
    ]);
    expect(figures.Lan).toMatchObject({ seconds: 120, questions: 1, questionsPer10Min: 5 });
    // Three of the four lines end in a question mark or a particle (the second is a statement that ends in "gì": a count of how lines end, not of meaning).
    expect(figures.Hùng).toMatchObject({ seconds: 240, questions: 3, questionsPer10Min: 7.5 });
  });

  it('rounds the rate to one decimal and gives none under a minute of talk time', () => {
    const lines = [line('Lan', 0, 70, 'Anh nghĩ sao'), line('Hùng', 70, 130, 'Đồng ý?'), line('Hùng', 130, 189, 'Tôi nói tiếp')];
    const figures = byName(lines);
    // 1 question in 70 s is 8.571... per 10 minutes.
    expect(figures.Lan?.questionsPer10Min).toBe(8.6);
    expect(figures.Hùng?.questionsPer10Min).toBe(5);
    const short = byName([line('Lan', 0, QUESTION_RATE_MIN_SECONDS - 1, 'Anh nghĩ sao'), line('Hùng', 100, 110, 'Vâng')]);
    expect(short.Lan).toMatchObject({ questions: 1, questionsPer10Min: null });
    expect(byName([line('Lan', 0, QUESTION_RATE_MIN_SECONDS, 'Anh nghĩ sao')]).Lan?.questionsPer10Min).toBe(10);
  });

  it('has zero questions and a zero rate for a speaker who asked none after a minute of talk', () => {
    expect(byName([line('Lan', 0, 90, 'Tôi báo cáo kết quả')]).Lan).toMatchObject({ questions: 0, questionsPer10Min: 0 });
  });

  it('counts only the lines that count for talk time: a question with no length or a broken time is not counted, and a redacted line says nothing', () => {
    const figures = byName([
      line('Lan', 0, 10, 'Anh nghĩ sao?'),
      line('Lan', 10, 10, 'Chưa?'),
      line('Lan', 20, 15, 'Thế nào?'),
      line('Lan', Number.NaN, 30, 'Đâu?'),
      line('Lan', 30, 40, '[đã ẩn: email]'),
      line('Hùng', 40, 50, 'Ok'),
    ]);
    expect(figures.Lan).toMatchObject({ seconds: 20, questions: 1 });
  });

  it('counts a question once however the lines of one speaker overlap or follow each other', () => {
    expect(byName([line('Lan', 0, 10, 'Sao?'), line('Lan', 5, 12, 'Sao?'), line('Hùng', 20, 30)]).Lan).toMatchObject({ seconds: 12, questions: 2 });
  });
});

describe('wholePercents', () => {
  it('adds up to 100 and gives the missing points to the largest remainders', () => {
    expect(wholePercents([1 / 3, 1 / 3, 1 / 3])).toEqual([34, 33, 33]);
    expect(wholePercents([0.5, 0.5])).toEqual([50, 50]);
    expect(wholePercents([0.8, 0.2])).toEqual([80, 20]);
    expect(wholePercents([0.666, 0.334])).toEqual([67, 33]);
  });

  it('adds up to 100 for any list of shares that adds up to 1', () => {
    for (const seconds of [[7, 11, 13], [1, 1, 1, 1, 1, 1, 1], [97, 1, 1, 1], [3, 3, 94], [5, 6, 7, 8, 9, 10, 11]]) {
      const total = seconds.reduce((a, b) => a + b, 0);
      const percents = wholePercents(seconds.map((s) => s / total));
      expect(percents.reduce((a, b) => a + b, 0)).toBe(100);
      expect(percents.every((p) => p >= 0)).toBe(true);
    }
  });
});
