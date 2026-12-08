// SPDX-License-Identifier: AGPL-3.0-only
// The marks a translated segment can carry (#7167): DATE_CHANGED is the mark for a changed date or weekday, and NUMBER_DROPPED stays valid because a row stored before it says so for a changed date too.
import { describe, expect, it } from 'vitest';
import { TRANSLATION_CODES, zTranslationSegment } from '../src/meetings.ts';

describe('the marks of a translated segment (#7167)', () => {
  it('reads the new date mark and the figures mark of rows stored before it, strictly', () => {
    expect(TRANSLATION_CODES).toContain('DATE_CHANGED');
    expect(TRANSLATION_CODES).toContain('NUMBER_DROPPED');
    for (const codes of [['DATE_CHANGED'], ['NUMBER_DROPPED'], ['NUMBER_DROPPED', 'NAME_ADDED'], ['DATE_CHANGED', 'NAME_ADDED']]) {
      expect(zTranslationSegment.safeParse({ key: 'summary', text: 'Meeting on 11/5', state: 'warn', codes }).success).toBe(true);
    }
    expect(zTranslationSegment.safeParse({ key: 'summary', text: 'x', state: 'warn', codes: ['DATE_MOVED'] }).success).toBe(false);
  });
});
