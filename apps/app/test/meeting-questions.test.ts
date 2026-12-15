// SPDX-License-Identifier: AGPL-3.0-only
// Questions asked in a meeting (#8845): whether a transcript line is a question, by a fixed rule in code. A line ends in `?` or the full-width `？`, or stops on a word with no closing punctuation and
// its last words are one of the closed list of Vietnamese question particles (compared composed and lower case, whole words, diacritics kept). Redacted marks are left out first. An English line, a
// statement with a particle in the middle, an empty line and a line that is only a mark are not questions.
import { describe, expect, it } from 'vitest';
import { QUESTION_PARTICLES, isQuestion } from '../src/lib/talk-time.ts';

describe('isQuestion', () => {
  it('counts a line that ends in a question mark, ASCII or full-width, in any language', () => {
    expect(isQuestion('Anh gửi báo giá chưa?')).toBe(true);
    expect(isQuestion('Bao giờ anh gửi báo giá?')).toBe(true);
    expect(isQuestion('Bao giờ anh gửi báo giá？')).toBe(true);
    expect(isQuestion('When can you send the quote?')).toBe(true);
    expect(isQuestion('  Có đúng vậy không ?  ')).toBe(true);
    // The mark decides even where the last word is no particle.
    expect(isQuestion('Ngày mai nhé?')).toBe(true);
  });

  // One line per entry of the closed list: a line that stops on the particle, with no punctuation, is a question.
  it.each(QUESTION_PARTICLES.map((particle) => [particle]))('counts a line with no punctuation that ends in the particle "%s"', (particle) => {
    expect(isQuestion(`Anh nói rõ hơn ${particle}`)).toBe(true);
    // Case and composition do not matter: the capitalised and the decomposed (NFD) spelling are the same words.
    expect(isQuestion(`ANH NÓI RÕ HƠN ${particle.toUpperCase()}`)).toBe(true);
    expect(isQuestion(`Anh nói rõ hơn ${particle.normalize('NFD')}`)).toBe(true);
    // The particle alone on a line is a line that says it.
    expect(isQuestion(particle)).toBe(true);
  });

  it('keeps the list closed: every entry is tested above and this is the whole list', () => {
    expect(QUESTION_PARTICLES).toEqual(['không', 'chưa', 'à', 'hả', 'sao', 'bao nhiêu', 'mấy', 'đâu', 'gì']);
  });

  it('does not count a statement with a particle in the middle of it', () => {
    expect(isQuestion('Tôi không biết')).toBe(false);
    expect(isQuestion('Không có vấn đề gì lớn đâu mà')).toBe(false);
    expect(isQuestion('Chưa xong nhưng tuần sau sẽ xong')).toBe(false);
    expect(isQuestion('Sao chép tệp này sang máy khác')).toBe(false);
    expect(isQuestion('Mấy hôm nay tôi bận lắm')).toBe(false);
    expect(isQuestion('Bao nhiêu tiền cũng được, anh cứ gửi')).toBe(false);
  });

  it('matches whole words with the diacritics kept, never the end of a longer word', () => {
    // "a", "ạ", "bà" and "ba" are not "à"; "dạo" is not "đâu"; "chưa" needs its horn and mark.
    for (const text of ['Vâng a', 'Dạ ạ', 'Đó là nhà của bà', 'Tôi có ba', 'Anh nói chua', 'Anh đi đau', 'Hết rồi sau', 'Còn may']) expect(isQuestion(text), text).toBe(false);
    // The phrase needs both of its words in a row.
    expect(isQuestion('Tổng cộng bao')).toBe(false);
    expect(isQuestion('nhiêu')).toBe(false);
    expect(isQuestion('Tổng cộng là bao nhiêu')).toBe(true);
  });

  it('does not count a line the speaker ended with other punctuation, or a plain English statement', () => {
    expect(isQuestion('Tôi biết rồi, không.')).toBe(false);
    expect(isQuestion('Cảm ơn anh nhiều, không!')).toBe(false);
    expect(isQuestion('Thế thì không…')).toBe(false);
    expect(isQuestion('Ý anh là sao,')).toBe(false);
    expect(isQuestion('We will send the quote tomorrow.')).toBe(false);
    expect(isQuestion('I do not know what to say')).toBe(false);
    expect(isQuestion('The meeting is at nine')).toBe(false);
  });

  it('counts nothing for an empty line, a line of spaces, or a line with no word', () => {
    for (const text of ['', '   ', '\n', '?', '？', ' ? ', '...', '[đã ẩn: email]', '[đã ẩn: số điện thoại]?', '[đã ẩn: CCCD] [đã ẩn: email]']) expect(isQuestion(text), JSON.stringify(text)).toBe(false);
  });

  it('leaves redacted marks out: a mark in the middle changes nothing, a mark at the end is not a word', () => {
    expect(isQuestion('Anh gửi cho [đã ẩn: email] chưa')).toBe(true);
    expect(isQuestion('Số của anh là [đã ẩn: số điện thoại] đúng không?')).toBe(true);
    expect(isQuestion('Anh gửi hóa đơn cho [đã ẩn: email]')).toBe(false);
    // A mark that ends the line hides what came after it: the last word that is left decides ("chưa" here).
    expect(isQuestion('Anh nhận được chưa [đã ẩn: số tài khoản]')).toBe(true);
    // A mark cannot supply a particle: its own words ("mã số thuế", "CCCD") are not read.
    expect(isQuestion('Mã của anh [đã ẩn: mã số thuế]')).toBe(false);
  });

  it('reads a line packed with unclosed mark openers in a short time and leaves a real mark out', () => {
    const hostile = `${'[đã ẩn: '.repeat(450)}chưa`;
    const started = performance.now();
    expect(isQuestion(hostile)).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
    // A mark with a kind of the longest real length is still removed; text that merely starts like a mark is read as words.
    expect(isQuestion('Số của anh [đã ẩn: số điện thoại] chưa')).toBe(true);
    expect(isQuestion('Anh gửi [đã ẩn: số điện thoại]')).toBe(false);
  });

  // #8849: what may follow the last question mark, and the polite "ạ" that closes a sentence.
  it.each([
    ['Thật sao?!'],
    ['Thật sao?！'],
    ['Thật sao？！'],
    ['Thật sao?!!'],
    ['Anh bảo "đi đâu?"'],
    ['Anh bảo “đi đâu?”'],
    ["Anh bảo 'đi đâu?'"],
    ['Anh bảo ‘đi đâu?’'],
    ['(anh đi đâu?)'],
    ['[anh đi đâu?]'],
    ['（anh đi đâu？）'],
    ['Anh nói "đi đâu?!"'],
    ['Họ hỏi (có đúng không?)'],
  ])('counts a line whose last question mark is followed only by exclamation marks, closing quotes or closing brackets: %s', (text) => {
    expect(isQuestion(text)).toBe(true);
  });

  it('does not count a question mark that is followed by anything else', () => {
    for (const text of ['Anh đi đâu?.', 'Anh đi đâu?,', 'Anh đi đâu?…', 'Anh hỏi sao? Rồi', 'Anh hỏi sao? Tôi nói xong', 'Anh hỏi sao?. Rồi.', 'Đi đâu? ok.', 'Anh đi đâu?“', 'Anh đi đâu?‘', 'Anh đi đâu?}', 'Anh đi đâu?>', 'Anh đi đâu?-', '"Đi đâu?" rồi anh về.']) expect(isQuestion(text), text).toBe(false);
    // The tail alone is no question.
    for (const text of ['?!', '?"', '?)', '！', '?!"']) expect(isQuestion(text), text).toBe(false);
  });

  it.each(QUESTION_PARTICLES.map((particle) => [particle]))('drops a trailing polite "ạ" before the particle check: "%s ạ" is asked', (particle) => {
    expect(isQuestion(`Anh nói rõ hơn ${particle} ạ`)).toBe(true);
    expect(isQuestion(`ANH NÓI RÕ HƠN ${particle.toUpperCase()} Ạ`)).toBe(true);
    expect(isQuestion(`Anh nói rõ hơn ${particle} ạ`.normalize('NFD'))).toBe(true);
    expect(isQuestion(`${particle} ạ`)).toBe(true);
  });

  it('keeps "ạ" out of the list: it closes a sentence and is never a question by itself, and only one is dropped ("Anh đi đâu ạ ạ" keeps its second one, which is no particle)', () => {
    expect(isQuestion('Anh đi đâu ạ')).toBe(true);
    expect(isQuestion('Anh biết không ạ')).toBe(true);
    for (const text of ['Dạ vâng ạ', 'Dạ ạ', 'ạ', 'Cảm ơn anh ạ', 'Em xin phép ạ', 'Vâng ạ ạ', 'Anh đi đâu ạ ạ', 'Anh đi đâu ạ.', 'Anh đi đâu ạ,', 'Anh đi đâu ạ…']) expect(isQuestion(text), text).toBe(false);
    // "ạ" in the middle changes nothing; a question mark after it still decides.
    expect(isQuestion('Dạ ạ, anh đi đâu')).toBe(true);
    expect(isQuestion('Dạ vâng ạ?')).toBe(true);
    expect(isQuestion('Dạ vâng ạ?!')).toBe(true);
    // Only the polite "ạ": "a" and "à" are other words ("à" is a particle, "a" closes nothing).
    expect(isQuestion('Dạ vâng a')).toBe(false);
    expect(isQuestion('Anh biết à')).toBe(true);
  });
});
