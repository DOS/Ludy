// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ly's finance.recurring_sales_brief validator, fallback, and output guards (Wave 5C-A1; Refs #10100).
import { describe, expect, it } from 'vitest';
import {
  checkRecurringSalesBrief,
  recurringSalesBriefFactsText,
  recurringSalesBriefFallbackText,
  recurringSalesBriefQuiet,
  type RecurringSalesBriefFacts,
} from '../src/recurring-sales-brief.ts';

const ACTIVE_FACTS: RecurringSalesBriefFacts = {
  language: 'vi',
  asOfDate: '2026-10-15',
  horizonDays: 14,
  activeScheduleCount: 5,
  dueTodayCount: 1,
  dueWithinHorizonCount: 3,
  dueWithinHorizonTotal: '15000000',
  unissuedDraftCount: 2,
  unissuedDraftTotal: '8000000',
  overdueUnissuedDraftCount: 1,
  failedRunCount: 0,
};

const QUIET_FACTS: RecurringSalesBriefFacts = {
  ...ACTIVE_FACTS,
  dueTodayCount: 0,
  dueWithinHorizonCount: 0,
  dueWithinHorizonTotal: '0',
  unissuedDraftCount: 0,
  unissuedDraftTotal: '0',
  overdueUnissuedDraftCount: 0,
  failedRunCount: 0,
};

describe('Ly finance.recurring_sales_brief validator and fallback (#10100)', () => {
  it('short-circuits quiet state with null fallback', () => {
    expect(recurringSalesBriefQuiet(QUIET_FACTS)).toBe(true);
    expect(recurringSalesBriefFallbackText(QUIET_FACTS)).toBeNull();
    expect(checkRecurringSalesBrief(QUIET_FACTS, { sentence: 'Có thể kiểm tra.' })).toEqual({
      kind: 'none',
      code: 'QUIET',
    });
  });

  it('produces deterministic Vietnamese and English fallbacks with zero AI', () => {
    expect(recurringSalesBriefFallbackText(ACTIVE_FACTS)).toContain('1 bản nháp hóa đơn định kỳ quá ngày lập');
    expect(recurringSalesBriefFallbackText({ ...ACTIVE_FACTS, language: 'en' })).toContain(
      '1 overdue unissued recurring e-invoice draft(s)',
    );
    expect(recurringSalesBriefFactsText(ACTIVE_FACTS)).toContain('Tổng hợp lịch hóa đơn bán ra định kỳ');
  });

  it('accepts clean hedged Vietnamese and English sentences without digits or dates', () => {
    const vi = checkRecurringSalesBrief(ACTIVE_FACTS, {
      sentence: 'Có dấu hiệu tồn bản nháp hóa đơn định kỳ quá ngày lập đang chờ rà soát và phát hành sớm.',
    });
    expect(vi.kind).toBe('sentence');

    const en = checkRecurringSalesBrief(
      { ...ACTIVE_FACTS, language: 'en' },
      { sentence: 'There appears to be an overdue unissued recurring e-invoice draft awaiting review before issuance.' },
    );
    expect(en.kind).toBe('sentence');
  });

  it('rejects digits, links, promises, advice, and unhedged claims', () => {
    expect(
      checkRecurringSalesBrief(ACTIVE_FACTS, { sentence: 'Có 2 bản nháp hóa đơn định kỳ đang chờ kiểm tra.' }),
    ).toEqual({ kind: 'none', code: 'FIGURES' });
    expect(
      checkRecurringSalesBrief(ACTIVE_FACTS, { sentence: 'Có thể kiểm tra tại https://evil.example ngay.' }),
    ).toEqual({ kind: 'none', code: 'LINK' });
    expect(
      checkRecurringSalesBrief(ACTIVE_FACTS, { sentence: 'Hệ thống chắc chắn sẽ hoàn tất hóa đơn định kỳ.' }),
    ).toEqual({ kind: 'none', code: 'PROMISE' });
    expect(
      checkRecurringSalesBrief(ACTIVE_FACTS, { sentence: 'Có thể tự động phát hành hóa đơn định kỳ ngay.' }),
    ).toEqual({ kind: 'none', code: 'ADVICE' });
    expect(
      checkRecurringSalesBrief(ACTIVE_FACTS, { sentence: 'Bản nháp hóa đơn định kỳ tồn đọng.' }),
    ).toEqual({ kind: 'none', code: 'UNHEDGED' });
  });
});
