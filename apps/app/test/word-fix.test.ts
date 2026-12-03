// SPDX-License-Identifier: AGPL-3.0-only
// What word the recorder just fixed on a line (#6190): exactly one whitespace-separated word differs between the line before and after, with the punctuation around it set aside.
import { describe, expect, it } from 'vitest';
import { changedWord } from '../src/lib/word-fix.ts';

describe('changedWord', () => {
  it('gives the one word that differs, as it was and as it is', () => {
    expect(changedWord('Crôp ra mắt hôm nay', 'Crove ra mắt hôm nay')).toEqual({ from: 'Crôp', to: 'Crove' });
    expect(changedWord('xin chào anh', 'xin chào ạnh')).toEqual({ from: 'anh', to: 'ạnh' });
    expect(changedWord('một', 'hai')).toEqual({ from: 'một', to: 'hai' });
  });

  it('sets the punctuation around the word aside', () => {
    expect(changedWord('Gọi Crôp, nhé', 'Gọi Crove, nhé')).toEqual({ from: 'Crôp', to: 'Crove' });
    expect(changedWord('Crôp.', 'Crove!')).toEqual({ from: 'Crôp', to: 'Crove' });
  });

  it('offers nothing for more or less than one word, or for no change', () => {
    expect(changedWord('Crôp ra mắt', 'Crove ra mắt hôm nay')).toBeNull();
    expect(changedWord('a b c', 'x b y')).toBeNull();
    expect(changedWord('a b', 'a b')).toBeNull();
    expect(changedWord('a b', 'a')).toBeNull();
    expect(changedWord('...', '---')).toBeNull();
    // Only the punctuation changed.
    expect(changedWord('Crôp.', 'Crôp!')).toBeNull();
  });

  it('reads a decomposed spelling like the same word precomposed', () => {
    expect(changedWord('Crôp ra', 'Crôp ra')).toBeNull();
    expect(changedWord('Crôp ra', 'Crove ra')).toEqual({ from: 'Crôp', to: 'Crove' });
  });

  it('offers nothing for a word longer than the contract allows', () => {
    expect(changedWord('a', 'b'.repeat(81))).toBeNull();
    expect(changedWord('a', 'b'.repeat(80))).toEqual({ from: 'a', to: 'b'.repeat(80) });
  });
});
