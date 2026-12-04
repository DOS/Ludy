// SPDX-License-Identifier: AGPL-3.0-only
// The matcher behind "Sửa ở mọi dòng" (#6190, slice 1): whole word, exactly as typed (case and tone marks), NFC and NFD read alike, no pattern language, and linear time on hostile input.
import { describe, expect, it } from 'vitest';
import { replaceWordOccurrences, wordOccurrences } from '../src/transcript-replace.ts';

describe('wordOccurrences', () => {
  it('finds a whole word, in Vietnamese and in English, in order', () => {
    expect(wordOccurrences('Crôp ra mắt hôm nay, Crôp rất tốt', 'Crôp')).toEqual([0, 21]);
    expect(wordOccurrences('We use Crove daily; Crove is fast.', 'Crove')).toEqual([7, 20]);
    expect(wordOccurrences('Crôp', 'Crôp')).toEqual([0]);
  });

  it('is exact: another tone mark, another case and the word inside a longer word are not matches', () => {
    expect(wordOccurrences('Anh Thành duyệt', 'Thanh')).toEqual([]);
    expect(wordOccurrences('Anh Thanh duyệt', 'Thành')).toEqual([]);
    expect(wordOccurrences('crôp viết thường', 'Crôp')).toEqual([]);
    expect(wordOccurrences('Crôpx và xCrôp và Crôp2 và 2Crôp', 'Crôp')).toEqual([]);
    expect(wordOccurrences('Crôp.', 'Crôp')).toEqual([0]);
  });

  it('ends a word at a letter, a digit or a combining mark, and at nothing else (a hyphen or a slash stays inside a name)', () => {
    expect(wordOccurrences('Crove-Pro và e-Invoice', 'Crove')).toEqual([0]);
    expect(wordOccurrences('e-Invoice', 'Invoice')).toEqual([2]);
    expect(wordOccurrences('Crové lạ', 'Crove')).toEqual([]);
    expect(wordOccurrences('A/Crove/B', 'Crove')).toEqual([2]);
  });

  it('reads NFC and NFD alike', () => {
    const composed = 'Crôp';
    const decomposed = 'Crôp';
    expect(wordOccurrences(`Gọi ${decomposed} nhé`, composed)).toEqual([4]);
    expect(wordOccurrences(`Gọi ${composed} nhé`, decomposed)).toEqual([4]);
    expect(wordOccurrences('Thành'.normalize('NFD'), 'Thành')).toEqual([0]);
  });

  it('builds no pattern from the word: a pattern character is just a character', () => {
    expect(wordOccurrences('giá (50%) và giá 50%', '50%')).toEqual([5, 17]);
    expect(wordOccurrences('a.c abc', 'a.c')).toEqual([0]);
    expect(wordOccurrences('abc', '.*')).toEqual([]);
    expect(wordOccurrences('x', '')).toEqual([]);
  });

  it('does not overlap and handles an astral character next to the word', () => {
    expect(wordOccurrences('aa aa', 'aa')).toEqual([0, 3]);
    expect(wordOccurrences('😀Crove😀', 'Crove')).toEqual([2]);
    expect(wordOccurrences('𝒜Crove', 'Crove')).toEqual([]);
  });

  it('runs in linear time on hostile input', () => {
    const started = Date.now();
    expect(wordOccurrences('a'.repeat(4000), 'a'.repeat(80))).toEqual([]);
    expect(wordOccurrences('ab '.repeat(1333), 'ab').length).toBe(1333);
    expect(wordOccurrences(`${'a'.repeat(3990)} Crôp`, 'a'.repeat(79))).toEqual([]);
    expect(Date.now() - started).toBeLessThan(500);
  });
});

describe('replaceWordOccurrences', () => {
  it('writes every whole-word occurrence as the new word, as NFC, and counts them', () => {
    expect(replaceWordOccurrences('Crôp ra mắt, Crôp tốt, Crôpx lạ', 'Crôp', 'Crove')).toEqual({ text: 'Crove ra mắt, Crove tốt, Crôpx lạ', occurrences: 2 });
    expect(replaceWordOccurrences('Gọi Crôp nhé', 'Crôp', 'Crove')).toEqual({ text: 'Gọi Crove nhé', occurrences: 1 });
    expect(replaceWordOccurrences('Thành và Thanh', 'Thanh', 'Thạnh')).toEqual({ text: 'Thành và Thạnh', occurrences: 1 });
  });

  it('leaves a text with no occurrence as it is', () => {
    expect(replaceWordOccurrences('Không có từ đó', 'Crôp', 'Crove')).toEqual({ text: 'Không có từ đó', occurrences: 0 });
  });

  it('leaves words inside redaction markers untouched even when the same word also appears outside', () => {
    expect(wordOccurrences('Liên hệ [đã ẩn: email] nhé.', 'email')).toEqual([]);
    expect(replaceWordOccurrences('Liên hệ [đã ẩn: email] nhé.', 'email', 'thư')).toEqual({ text: 'Liên hệ [đã ẩn: email] nhé.', occurrences: 0 });
    expect(replaceWordOccurrences('Gửi email về [đã ẩn: email] nhé.', 'email', 'thư')).toEqual({ text: 'Gửi thư về [đã ẩn: email] nhé.', occurrences: 1 });
  });

  it('does not take $ patterns of String.replace for a replacement', () => {
    expect(replaceWordOccurrences('Crôp ra mắt', 'Crôp', '$&$1$$')).toEqual({ text: '$&$1$$ ra mắt', occurrences: 1 });
  });
});
