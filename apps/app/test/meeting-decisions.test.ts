// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { DECISIONS_PAGE_DEFAULT } from '@ludy/kernel-contract';
import { decisionInput } from '../src/lib/decision-filters.ts';

const NONE = { q: '', seriesId: '', dealId: '', projectId: '', from: '', to: '' };

describe('what the decision register asks the server (#6257)', () => {
  it('asks for a page and no filter when none is set', () => {
    expect(decisionInput(NONE, 0)).toEqual({ limit: DECISIONS_PAGE_DEFAULT, offset: 0 });
  });
  it('sends only the filters that are set, and the words trimmed', () => {
    expect(decisionInput({ ...NONE, q: '  chiet khau ', seriesId: 's', from: '2026-12-01' }, 0)).toEqual({ q: 'chiet khau', seriesId: 's', from: '2026-12-01', limit: DECISIONS_PAGE_DEFAULT, offset: 0 });
    expect(decisionInput({ ...NONE, q: '   ' }, 0)).toEqual({ limit: DECISIONS_PAGE_DEFAULT, offset: 0 });
  });
  it('moves the offset a page at a time', () => {
    expect(decisionInput(NONE, 3).offset).toBe(3 * DECISIONS_PAGE_DEFAULT);
  });
});
