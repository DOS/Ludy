// SPDX-License-Identifier: AGPL-3.0-only
// Pure domain unit tests for staff advance settlement candidate helpers (#6927, slice 2).
import { describe, expect, it } from 'vitest';
import {
  classifyAdvanceMatchReason,
  compactAdvanceSummary,
  selectDocumentsWithinCap,
} from '../src/domain/advance-settle.ts';

describe('classifyAdvanceMatchReason', () => {
  it('prioritizes named_party over uploader and creator', () => {
    expect(classifyAdvanceMatchReason({ namedParty: true, uploader: true, creator: true })).toBe('named_party');
    expect(classifyAdvanceMatchReason({ namedParty: false, uploader: true, creator: true })).toBe('uploader');
    expect(classifyAdvanceMatchReason({ namedParty: false, uploader: false, creator: true })).toBe('creator');
    expect(classifyAdvanceMatchReason({ namedParty: false, uploader: false, creator: false })).toBeNull();
  });
});

describe('compactAdvanceSummary', () => {
  it('collapses whitespace and control characters within maxLen', () => {
    expect(compactAdvanceSummary('  Van   phong\n\tpham  thang 11  ')).toBe('Van phong pham thang 11');
    expect(compactAdvanceSummary(null)).toBe('');
    expect(compactAdvanceSummary('a'.repeat(300), 20)).toBe('a'.repeat(20));
  });
});

describe('selectDocumentsWithinCap', () => {
  const candidates = [
    { documentId: 'doc-1', total: '300000' },
    { documentId: 'doc-2', total: '500000' },
    { documentId: 'doc-3', total: '400000' },
  ];

  it('keeps valid candidates up to openBalance using decimal.js', () => {
    const res = selectDocumentsWithinCap(candidates, ['doc-1', 'doc-2', 'doc-3'], '900000');
    expect(res.selectedIds).toEqual(['doc-1', 'doc-2']);
    expect(res.total).toBe('800000');
    expect(res.droppedOverCap).toBe(1);
    expect(res.droppedUnknown).toBe(0);
  });

  it('drops unknown IDs and deduplicates repeated IDs', () => {
    const res = selectDocumentsWithinCap(candidates, ['doc-1', 'doc-1', 'unknown-id', ''], '1000000');
    expect(res.selectedIds).toEqual(['doc-1']);
    expect(res.total).toBe('300000');
    expect(res.droppedUnknown).toBe(2);
  });
});
