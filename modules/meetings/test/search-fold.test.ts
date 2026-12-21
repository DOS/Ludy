// SPDX-License-Identifier: AGPL-3.0-only
// The terms the SQL search fold drops (modules/meetings/src/search-fold.ts), shared by the meeting list and the open action items search (#8815).
import { describe, expect, it } from 'vitest';
import { unfoldedMeaningfulRuns, unfoldedSearchTerms } from '../src/search-fold.ts';

describe('unfoldedMeaningfulRuns', () => {
  it('returns non-Latin and emoji runs while ignoring ASCII punctuation tokens', () => {
    expect(unfoldedMeaningfulRuns('bao gia 2027')).toEqual([]);
    expect(unfoldedMeaningfulRuns('%')).toEqual([]);
    expect(unfoldedMeaningfulRuns('_')).toEqual([]);
    expect(unfoldedMeaningfulRuns('- 10%')).toEqual([]);
    expect(unfoldedMeaningfulRuns('tri_toi')).toEqual([]);
    expect(unfoldedMeaningfulRuns('東京')).toEqual(['東京']);
    expect(unfoldedMeaningfulRuns('Москва')).toEqual(['Москва']);
    expect(unfoldedMeaningfulRuns('🚀')).toEqual(['🚀']);
    expect(unfoldedMeaningfulRuns('gia会议')).toEqual(['会议']);
  });
});

describe('unfoldedSearchTerms', () => {
  it('finds nothing in Latin text, which the fold keeps', () => {
    expect(unfoldedSearchTerms('bao gia 2027')).toEqual([]);
    expect(unfoldedSearchTerms('')).toEqual([]);
  });

  it('returns the runs of a script the fold drops, and the emoji', () => {
    expect(unfoldedSearchTerms('会议')).toEqual(['会议']);
    expect(unfoldedSearchTerms('🚀')).toEqual(['🚀']);
    expect(unfoldedSearchTerms('Привет')).toEqual(['Привет']);
  });

  it('splits mixed text at what the fold keeps and at spaces', () => {
    expect(unfoldedSearchTerms('ke 会议 hoach')).toEqual(['会议']);
    expect(unfoldedSearchTerms('gia会议')).toEqual(['会议']);
    expect(unfoldedSearchTerms('会议 日本語')).toEqual(['会议', '日本語']);
  });

  it('keeps a token with a literal percent sign or underscore, which a LIKE pattern would read as a wildcard', () => {
    expect(unfoldedSearchTerms('giam 100%')).toEqual(['100%']);
    expect(unfoldedSearchTerms('ma_so')).toEqual(['ma_so']);
  });
});
