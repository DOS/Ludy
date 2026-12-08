// SPDX-License-Identifier: AGPL-3.0-only
// The proposed deal-update step carries the title of the action item its day comes from (#7185): action item titles go up to ITEM_TITLE_MAX characters, so the answer must take one that long.
import { describe, expect, it } from 'vitest';
import { ITEM_TITLE_MAX, zDealUpdateAnswer } from '../src/index.ts';

const ANSWER = (dueItemTitle: string | null) => ({
  ai: 'used',
  errorCode: null,
  dealId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5c',
  minutesKey: 'k1',
  nextStep: { text: 'Gửi báo giá cho chị Hoa', dueOn: '2026-12-18', dueItemTitle },
  note: null,
  dropped: 0,
});

describe('zDealUpdateAnswer', () => {
  it('takes a source item title as long as an action item title may be, and null', () => {
    expect(zDealUpdateAnswer.safeParse(ANSWER('a'.repeat(ITEM_TITLE_MAX))).success).toBe(true);
    expect(zDealUpdateAnswer.safeParse(ANSWER(null)).success).toBe(true);
  });

  it('refuses a title longer than an action item title may be', () => {
    expect(zDealUpdateAnswer.safeParse(ANSWER('a'.repeat(ITEM_TITLE_MAX + 1))).success).toBe(false);
  });
});
