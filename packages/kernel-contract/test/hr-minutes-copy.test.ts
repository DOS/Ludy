// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice B, O1): verify HR_MINUTES_APPROVED_NOTICE_VERSIONS stays empty and frozen until
// a reviewed pull request links the lawyer's recorded PDPL sign-off (#5916).
import { describe, expect, it } from 'vitest';
import {
  HR_MINUTES_APPROVED_NOTICE_VERSIONS,
  HR_MINUTES_COPY_CONSENT_METHODS,
  HR_MINUTES_COPY_FEATURES,
  HR_MINUTES_COPY_KINDS,
  HR_MINUTES_COPY_LANGUAGES,
  HR_MINUTES_COPY_NOTICE_VERSION,
  isHrMinutesNoticeVersionApproved,
} from '../src/index.ts';

describe('HR minutes copy O1 legal sign-off gate (#5914)', () => {
  it('keeps HR_MINUTES_APPROVED_NOTICE_VERSIONS empty and frozen by default', () => {
    expect(HR_MINUTES_APPROVED_NOTICE_VERSIONS).toEqual([]);
    expect(Object.isFrozen(HR_MINUTES_APPROVED_NOTICE_VERSIONS)).toBe(true);
    expect(isHrMinutesNoticeVersionApproved(HR_MINUTES_COPY_NOTICE_VERSION)).toBe(false);
    expect(isHrMinutesNoticeVersionApproved('')).toBe(false);
  });

  it('approves a version only when explicitly supplied in an injected list', () => {
    expect(HR_MINUTES_COPY_NOTICE_VERSION.length).toBeLessThanOrEqual(20);
    expect(isHrMinutesNoticeVersionApproved(HR_MINUTES_COPY_NOTICE_VERSION, [HR_MINUTES_COPY_NOTICE_VERSION])).toBe(true);
    expect(isHrMinutesNoticeVersionApproved('2026-12-hrm-v2', [HR_MINUTES_COPY_NOTICE_VERSION])).toBe(false);
    expect(HR_MINUTES_COPY_KINDS).toEqual(['interview', 'one_on_one']);
    expect(HR_MINUTES_COPY_LANGUAGES).toEqual(['vi', 'en']);
    expect(HR_MINUTES_COPY_FEATURES).toEqual(['manual', 'meetings.summary', 'meetings.live_notes']);
    expect(HR_MINUTES_COPY_CONSENT_METHODS).toEqual(['told_at_start', 'in_invite', 'in_writing', 'in_call_chat']);
  });
});
