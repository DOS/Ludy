// SPDX-License-Identifier: AGPL-3.0-only
// What word the recorder just fixed on a line (#6190): exactly one whitespace-separated word differs between the line before and after, with the punctuation around it set aside.
import { describe, expect, it } from 'vitest';
import { changedWord, driftedSegmentIds, tickedAtSameVersion } from '../src/lib/word-fix.ts';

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

  it('offers nothing for a word the server would refuse (#7630)', () => {
    expect(changedWord('Crôp ra', 'Cro[v]e ra')).toBeNull();
    expect(changedWord('Cro[v]e ra', 'Crôp ra')).toBeNull();
    expect(changedWord('Crôp ra', 'Cro\uff3bve ra')).toBeNull();
    expect(changedWord('Crôp ra', 'Cro\u3010v\u3011e ra')).toBeNull();
    expect(changedWord('Crôp ra', 'Cro\u200bve ra')).toBeNull();
    // A bracket at the edge is punctuation around the word, set aside as before.
    expect(changedWord('Crôp ra', '[Crove] ra')).toEqual({ from: 'Crôp', to: 'Crove' });
  });

  it('offers nothing for a word longer than the contract allows', () => {
    expect(changedWord('a', 'b'.repeat(81))).toBeNull();
    expect(changedWord('a', 'b'.repeat(80))).toEqual({ from: 'a', to: 'b'.repeat(80) });
  });
});

describe('the version-drift rule of the offer (#7570)', () => {
  const offered = [
    { segmentId: 'a', version: 'v2' },
    { segmentId: 'b', version: 'v1' },
    { segmentId: 'c', version: 'v1' },
  ];

  it('flags a line whose version moved on since the recorder last saw it, and one that is new to the list', () => {
    const seen = new Map([['a', 'v1'], ['b', 'v1']]);
    expect(driftedSegmentIds(seen, offered)).toEqual(['a', 'c']);
    expect(driftedSegmentIds(new Map([['a', 'v2'], ['b', 'v1'], ['c', 'v1']]), offered)).toEqual([]);
  });

  it('flags nothing on the first look, when nothing was seen yet', () => {
    expect(driftedSegmentIds(new Map(), offered)).toEqual([]);
  });

  it('keeps a tick only while the line is offered at the version it was ticked at', () => {
    const ticked = new Map([['a', 'v1'], ['b', 'v1'], ['gone', 'v1']]);
    expect([...tickedAtSameVersion(ticked, offered)]).toEqual([['b', 'v1']]);
    expect(tickedAtSameVersion(new Map(), offered).size).toBe(0);
  });
});
