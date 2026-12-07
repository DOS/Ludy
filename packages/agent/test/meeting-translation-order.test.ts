// SPDX-License-Identifier: AGPL-3.0-only
// Text that moved to another line in a translation (#7155): an answer that holds a name only another line holds, two adjacent answers that fit each other's sources better than their own (the endings and the
// lengths cross, or a name and an ending), and one `n` that holds two lines while the next comes back empty are refused as MISSING (the model's text is dropped, the original shows, and a transcript line is
// asked for again). The cases that look alike and are not (a shared name, one feature alone, answers that keep their order, a long answer with its neighbour present) stay as they were. Two short lines with no
// name, no question mark and a similar length that trade places are not seen by any of this; that is said in the module and is Plan B of the issue.
import { describe, expect, it } from 'vitest';
import { checkTranslation, type TranslationSegmentInput } from '../src/member-vy/meeting-translation.ts';
import { refuseMoved, type OrderAnswer } from '../src/member-vy/meeting-translation-order.ts';

const ok = (text: string): OrderAnswer => ({ text, state: 'ok', codes: [] });
const missing: OrderAnswer = { text: '', state: 'refused', codes: ['MISSING'] };
const refuse = (): OrderAnswer => ({ text: '', state: 'refused', codes: ['MISSING'] });
const run = (sources: string[], answers: OrderAnswer[]): string[] => refuseMoved(sources.map((text) => ({ text })), answers, refuse).map((a) => a.state);
const seg = (text: string, key = 'summary'): TranslationSegmentInput => ({ key, text });

// A long question and a short statement (the sources differ by more than 2x), and their translations (the answers differ by about 2x the other way round when they trade places).
const LONG_QUESTION = 'Anh có thể cho chúng tôi biết khi nào bộ phận kỹ thuật sẽ hoàn thành toàn bộ phần việc đã được giao không?';
const SHORT_STATEMENT = 'Bộ phận kỹ thuật sẽ xong trong tuần sau.';
const LONG_QUESTION_EN = 'Could you tell us when the technical team will finish all of the work that it was given?';
const SHORT_STATEMENT_EN = 'The technical team will be done next week.';
// A short acknowledgement and a longer line, and one answer that holds both.
const SHORT_LINE = 'Dạ vâng ạ.';
const FOLLOWING_LINE = 'Tôi sẽ gửi báo giá chi tiết cho khách hàng trước thứ Sáu tuần này nhé.';
const BOTH_LINES_EN = 'Yes. I will send the detailed quote to the customer before Friday of this week, all right.';

describe('a name that moved to another line', () => {
  const sources = ['Chúng ta chờ Hùng gửi báo giá cho khách hàng.', 'Chúng ta chờ Minh xác nhận lịch họp với đối tác.'];

  it('refuses an answer that holds a name its own source lacks and another line holds, here two answers that traded places', () => {
    expect(run(sources, [ok('We wait for Minh to confirm the meeting schedule with the partner.'), ok('We wait for Hùng to send the quote to the customer.')])).toEqual(['refused', 'refused']);
  });

  it('leaves the answers in their order, and a name both lines hold, alone', () => {
    expect(run(sources, [ok('We wait for Hùng to send the quote to the customer.'), ok('We wait for Minh to confirm the meeting schedule with the partner.')])).toEqual(['ok', 'ok']);
    const shared = ['Chờ Hùng gửi báo giá cho khách hàng nhé.', 'Lịch họp do Hùng xác nhận vào sáng mai.'];
    expect(run(shared, [ok('Waiting for Hùng to send the quote.'), ok('The meeting schedule is confirmed by Hùng tomorrow morning.')])).toEqual(['ok', 'ok']);
  });

  it('does not see a name written without its marks as another name', () => {
    expect(run(sources, [ok('We wait for Hung to send the quote to the customer.'), ok('We wait for Minh to confirm the meeting schedule with the partner.')])).toEqual(['ok', 'ok']);
  });
});

describe('two adjacent answers that traded places', () => {
  it('refuses both when the endings and the lengths cross, with no name to read', () => {
    expect(run([LONG_QUESTION, SHORT_STATEMENT], [ok(SHORT_STATEMENT_EN), ok(LONG_QUESTION_EN)])).toEqual(['refused', 'refused']);
  });

  it('leaves them when they keep their order', () => {
    expect(run([LONG_QUESTION, SHORT_STATEMENT], [ok(LONG_QUESTION_EN), ok(SHORT_STATEMENT_EN)])).toEqual(['ok', 'ok']);
  });

  it('leaves them when only one feature crosses: a question translated as a statement, or the lengths alone', () => {
    // The ending alone: the sources are short, so the length feature does not read.
    expect(run(['Anh đồng ý với giá này không?', 'Tôi đồng ý với giá này.'], [ok('I agree with this price.'), ok('Do you agree with this price?')])).toEqual(['ok', 'ok']);
    // The lengths alone: both sources end the same way.
    expect(run([`${LONG_QUESTION.slice(0, -1)}.`, SHORT_STATEMENT], [ok(SHORT_STATEMENT_EN), ok(`${LONG_QUESTION_EN.slice(0, -1)}.`)])).toEqual(['ok', 'ok']);
  });

  it('leaves lines of a similar length alone, whatever their order (nothing tells them apart)', () => {
    expect(run(['Tôi đồng ý với đề xuất này.', 'Tôi không đồng ý với đề xuất.'], [ok('I do not agree with the proposal.'), ok('I agree with this proposal.')])).toEqual(['ok', 'ok']);
  });
});

describe('one number that holds two lines', () => {
  it('refuses the long answer when the next number came back empty', () => {
    expect(run([SHORT_LINE, FOLLOWING_LINE], [ok(BOTH_LINES_EN), missing])).toEqual(['refused', 'refused']);
  });

  it('leaves the same answer when the next one is there, and a shorter answer when the next one is missing', () => {
    expect(run([SHORT_LINE, FOLLOWING_LINE], [ok(BOTH_LINES_EN), ok('Sure.')])).toEqual(['ok', 'ok']);
    expect(run([SHORT_LINE, FOLLOWING_LINE], [ok('Yes. I will send the quote to the customer soon.'), missing])).toEqual(['ok', 'refused']);
  });
});

describe('an answer already refused', () => {
  it('is left as it is, and never makes its neighbour suspect', () => {
    expect(run([LONG_QUESTION, SHORT_STATEMENT], [missing, ok(LONG_QUESTION_EN)])).toEqual(['refused', 'ok']);
  });
});

describe('through checkTranslation (the summary, a transcript chunk and the titles use this one)', () => {
  // Each answer entry carries the start of its own source line as `echo` (#7168): the strict check refuses an entry without one, and these tests are about the text that moved, not the echo.
  const startOf = (text: string): string => Array.from(text).slice(0, 12).join('');
  const entry = (n: number, source: string, text: string): { n: number; echo: string; text: string } => ({ n, echo: startOf(source), text });
  it('refuses the two answers that traded places as MISSING and keeps the line that did not move', () => {
    const raw = JSON.stringify({ segments: [entry(1, LONG_QUESTION, SHORT_STATEMENT_EN), entry(2, SHORT_STATEMENT, LONG_QUESTION_EN), entry(3, 'Chốt giá cho khách A', 'Agreed on a price for customer A')] });
    const out = checkTranslation(raw, [seg(LONG_QUESTION), seg(SHORT_STATEMENT, 'decision:0'), seg('Chốt giá cho khách A', 'decision:1')]);
    expect(out.map((s) => [s.key, s.state, s.codes, s.text === ''])).toEqual([
      ['summary', 'refused', ['MISSING'], true],
      ['decision:0', 'refused', ['MISSING'], true],
      ['decision:1', 'ok', [], false],
    ]);
  });

  it('refuses a long answer next to a missing one, so the line is asked for again, and keeps the line before it', () => {
    const raw = JSON.stringify({ segments: [entry(1, 'Chốt giá cho khách A', 'Agreed on a price for customer A'), entry(2, SHORT_LINE, BOTH_LINES_EN)] });
    const out = checkTranslation(raw, [seg('Chốt giá cho khách A'), seg(SHORT_LINE, 'decision:0'), seg(FOLLOWING_LINE, 'decision:1')]);
    expect(out.map((s) => [s.key, s.state, s.codes])).toEqual([
      ['summary', 'ok', []],
      ['decision:0', 'refused', ['MISSING']],
      ['decision:1', 'refused', ['MISSING']],
    ]);
  });

  it('keeps a faithful translation as it was', () => {
    const raw = JSON.stringify({ segments: [entry(1, LONG_QUESTION, LONG_QUESTION_EN), entry(2, SHORT_STATEMENT, SHORT_STATEMENT_EN)] });
    expect(checkTranslation(raw, [seg(LONG_QUESTION), seg(SHORT_STATEMENT, 'decision:0')]).map((s) => s.state)).toEqual(['ok', 'ok']);
  });
});

describe('a whole call of long lines', () => {
  it('is read in linear time', () => {
    const line = 'Ab '.repeat(700);
    const sources = Array.from({ length: 151 }, () => ({ text: line }));
    const answers = Array.from({ length: 151 }, () => ok(line));
    const started = performance.now();
    refuseMoved(sources, answers, refuse);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
